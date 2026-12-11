// Platform-independent mixing core. Reads sounds from a shared memory block
// that the Vencord plugin (native.ts) fills, and adds them to the mic signal.
//
// Layout of mix.bin (little endian):
//   0x0000  global header (4096 bytes)
//             u32 magic 'SBAM' (0x4D414253), u32 version = 1,
//             u32 hostRate, u32 hostChannels (written by the VST, informational),
//             u32 heartbeat (incremented by the VST on every audio block)
//             u64 @24 muteDeadlineMs: epoch milliseconds; while now < deadline the optional
//                 SoundboardGate VST silences the microphone. 0 = not muted. The writer renews
//                 it every 100 ms, so a crashed writer can never leave the mic muted.
//   0x1000  4 slots of 4 MiB each. Slot:
//             u32 seq    0 = empty / being written, otherwise a new value = "start playing"
//             u32 frames number of mono float32 samples
//             u32 rate   sample rate of the data
//             f32 gain
//             ... 64 byte header, then float32 mono samples
#pragma once
#include <atomic>
#include <cmath>
#include <cstdint>
#include <cstring>

namespace sba {

constexpr uint32_t kMagic = 0x4D414253;
constexpr uint32_t kVersion = 1;
constexpr size_t kGlobalHeader = 4096;
constexpr size_t kSlotSize = 4u * 1024u * 1024u;
constexpr int kSlots = 4;
constexpr size_t kSlotHeader = 64;
constexpr size_t kSlotCapacity = (kSlotSize - kSlotHeader) / sizeof(float);
constexpr size_t kFileSize = kGlobalHeader + kSlots * kSlotSize;
constexpr size_t kMuteDeadlineOffset = 24;
constexpr uint64_t kMaxMuteLeaseMs = 5000;  // a deadline further away than this is treated as garbage

struct Voice {
    bool active = false;
    uint32_t seq = 0;
    uint32_t frames = 0;
    double pos = 0.0;
    double step = 1.0;
    float gain = 1.0f;
};

class Mixer {
public:
    // base = start of the mapped file (kFileSize bytes), or nullptr when not available
    void setBase(uint8_t* base, bool writable) {
        writable_ = writable;
        base_ = base;
        if (base_ && writable_) {
            auto* h = reinterpret_cast<uint32_t*>(base_);
            h[2] = static_cast<uint32_t>(hostRate_);
            h[3] = 1;
        }
        for (auto& v : voices_) v = Voice();
        // sounds that are already in the file when we attach are old: do not replay them
        if (base_) {
            for (int s = 0; s < kSlots; ++s) {
                auto* seqp = reinterpret_cast<std::atomic<uint32_t>*>(base_ + kGlobalHeader + static_cast<size_t>(s) * kSlotSize);
                voices_[s].seq = seqp->load(std::memory_order_acquire);
            }
        }
    }
    bool hasBase() const { return base_ != nullptr; }

    void setSampleRate(double sr) {
        hostRate_ = sr > 1000.0 ? sr : 48000.0;
        if (base_ && writable_) reinterpret_cast<uint32_t*>(base_)[2] = static_cast<uint32_t>(hostRate_);
    }
    void setMasterGain(float g) { master_ = g; }

    void process(const float* in, float* out, int n) {
        if (in != out) std::memcpy(out, in, sizeof(float) * static_cast<size_t>(n));
        if (!base_) return;

        if (writable_) {
            auto* hb = reinterpret_cast<std::atomic<uint32_t>*>(base_ + 16);
            hb->fetch_add(1, std::memory_order_relaxed);
        }

        for (int s = 0; s < kSlots; ++s) {
            uint8_t* slot = base_ + kGlobalHeader + static_cast<size_t>(s) * kSlotSize;
            auto* seqp = reinterpret_cast<std::atomic<uint32_t>*>(slot);
            const uint32_t seq = seqp->load(std::memory_order_acquire);
            Voice& v = voices_[s];

            if (seq == 0) { v.active = false; v.seq = 0; continue; }
            if (seq != v.seq) {
                const uint32_t frames = reinterpret_cast<const uint32_t*>(slot)[1];
                const uint32_t rate = reinterpret_cast<const uint32_t*>(slot)[2];
                float gain;
                std::memcpy(&gain, slot + 12, sizeof(float));
                v.seq = seq;
                v.frames = frames > kSlotCapacity ? static_cast<uint32_t>(kSlotCapacity) : frames;
                v.step = (rate >= 1000 && rate <= 384000) ? static_cast<double>(rate) / hostRate_ : 1.0;
                v.gain = std::isfinite(gain) ? gain : 1.0f;
                v.pos = 0.0;
                v.active = v.frames > 1;
            }
            if (!v.active) continue;

            const float* data = reinterpret_cast<const float*>(slot + kSlotHeader);
            const double last = static_cast<double>(v.frames - 1);
            const float g = v.gain * master_;
            for (int i = 0; i < n; ++i) {
                if (v.pos >= last) { v.active = false; break; }
                const uint32_t i0 = static_cast<uint32_t>(v.pos);
                const float frac = static_cast<float>(v.pos - i0);
                const float x = data[i0] + (data[i0 + 1] - data[i0]) * frac;
                out[i] += x * g;
                v.pos += v.step;
            }
        }

        for (int i = 0; i < n; ++i) {
            float x = out[i];
            out[i] = x > 1.0f ? 1.0f : (x < -1.0f ? -1.0f : x);
        }
    }

private:
    uint8_t* base_ = nullptr;
    bool writable_ = false;
    double hostRate_ = 48000.0;
    float master_ = 1.0f;
    Voice voices_[kSlots];
};

// Optional microphone gate (SoundboardGate.dll). Fail-open: anything unexpected means "do not mute".
class Gate {
public:
    void setBase(const uint8_t* base) { base_ = base; }
    void setSampleRate(double sr) {
        const double rate = sr > 1000.0 ? sr : 48000.0;
        step_ = static_cast<float>(1.0 / (rate * 0.008));  // 8 ms fade, no clicks
    }
    void setManualMute(bool on) { manual_ = on; }

    // nowMs: current time in epoch milliseconds
    void process(const float* in, float* out, int n, uint64_t nowMs) {
        float target = manual_ ? 0.0f : 1.0f;
        if (base_ && target > 0.0f) {
            const auto* p = reinterpret_cast<const std::atomic<uint64_t>*>(base_ + kMuteDeadlineOffset);
            const uint64_t deadline = p->load(std::memory_order_acquire);
            if (deadline > nowMs && deadline - nowMs <= kMaxMuteLeaseMs) target = 0.0f;
        }
        for (int i = 0; i < n; ++i) {
            if (gain_ < target) { gain_ += step_; if (gain_ > target) gain_ = target; }
            else if (gain_ > target) { gain_ -= step_; if (gain_ < target) gain_ = target; }
            out[i] = in[i] * gain_;
        }
    }
    bool muted() const { return gain_ < 0.5f; }

private:
    const uint8_t* base_ = nullptr;
    float gain_ = 1.0f;
    float step_ = 1.0f / (48000.0f * 0.008f);
    bool manual_ = false;
};

}  // namespace sba
