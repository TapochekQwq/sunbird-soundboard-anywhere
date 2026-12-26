// Push-to-talk state machine. Pure logic, no Win32 calls, so it can be unit tested anywhere.
// It decides which key presses to inject and which of the user's key releases to swallow.
// Ported from the C# helper of the Vencord version (PttCore).
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include <atomic>
#include <cstdint>
#include <mutex>
#include <utility>
#include <vector>

namespace sba {
namespace ptt {

// one key event to inject: virtual key code and direction
using Act = std::pair<int, bool>;
using Acts = std::vector<Act>;

// left/right variants and generic modifier codes count as the same key
inline int norm(int vk) {
    switch (vk) {
        case 0xA1: case 0x10: return 0xA0;
        case 0xA3: case 0x11: return 0xA2;
        case 0xA5: case 0x12: return 0xA4;
        case 0x5C: return 0x5B;
        default: return vk;
    }
}

class Core {
public:
    void setSpec(const std::vector<int>& vks) {
        std::lock_guard<std::mutex> lock(m_);
        for (bool& b : phys_) b = false;
        for (bool& b : ours_) b = false;
        owned_ = false;
        swallowed_ = false;
        spec_ = vks;
        lastPhys_ = false;
        physFlag_ = false;
    }

    bool hasSpec() const {
        std::lock_guard<std::mutex> lock(m_);
        return !spec_.empty();
    }

    // A sound starts: press the key unless the user already holds it.
    Acts hold(bool keep) {
        std::lock_guard<std::mutex> lock(m_);
        Acts acts;
        if (spec_.empty()) return acts;
        owned_ = true;
        keepHeld_ = keep;
        swallowed_ = false;
        for (int k : spec_) {
            const int i = norm(k) & 255;
            ours_[i] = !phys_[i];
            if (ours_[i]) acts.emplace_back(k, true);
        }
        reportPhys();
        return acts;
    }

    // The sound ended: let go, but never while the user presses the key themselves.
    Acts release() {
        std::lock_guard<std::mutex> lock(m_);
        Acts acts;
        owned_ = false;
        for (auto it = spec_.rbegin(); it != spec_.rend(); ++it) {
            const int i = norm(*it) & 255;
            if (ours_[i] && !phys_[i]) acts.emplace_back(*it, false);
            ours_[i] = false;
        }
        swallowed_ = false;
        return acts;
    }

    // A real key event (not one of ours). Returns true when it must be swallowed:
    // the user released the key while a sound still plays.
    bool onKey(int vk, bool isDown) {
        std::lock_guard<std::mutex> lock(m_);
        if (!isSpec(vk)) return false;            // keys that are not the PTT key are never looked at
        phys_[norm(vk) & 255] = isDown;
        const bool swallow = !isDown && owned_ && keepHeld_;
        ours_[norm(vk) & 255] = swallow;
        if (swallow) swallowed_ = true;
        reportPhys();
        return swallow;
    }

    // A few ms after a swallowed key-up: some apps read raw input and saw the release anyway,
    // a repeated key-down makes them active again. Harmless for apps that never saw the release.
    Acts belt() {
        std::lock_guard<std::mutex> lock(m_);
        Acts acts;
        if (owned_ && swallowed_) {
            for (int k : spec_) if (ours_[norm(k) & 255]) acts.emplace_back(k, true);
            swallowed_ = false;
        }
        return acts;
    }

    bool isKey(int vk) const {
        std::lock_guard<std::mutex> lock(m_);
        return isSpec(vk);
    }

    // the user is physically holding the whole PTT key right now
    bool physical() const { return physFlag_.load(); }

private:
    bool isSpec(int vk) const {
        const int n = norm(vk);
        for (int k : spec_) if (norm(k) == n) return true;
        return false;
    }
    bool physHeld() const {
        if (spec_.empty()) return false;
        for (int k : spec_) if (!phys_[norm(k) & 255]) return false;
        return true;
    }
    void reportPhys() {
        const bool p = physHeld();
        if (p != lastPhys_) { lastPhys_ = p; physFlag_ = p; }
    }

    mutable std::mutex m_;
    std::vector<int> spec_;
    bool phys_[256] = {};
    bool owned_ = false;      // a sound is playing and we hold push-to-talk for it
    bool ours_[256] = {};    // never release a modifier still held by the user
    bool swallowed_ = false;  // the user released while we hold: their key-up was swallowed
    bool keepHeld_ = true;
    bool lastPhys_ = false;
    std::atomic<bool> physFlag_{false};
};

}  // namespace ptt
}  // namespace sba
