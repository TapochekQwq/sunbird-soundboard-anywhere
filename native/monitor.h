// Self-monitoring: plays a decoded sound to the Windows default output device (WinMM), so you hear what you send.
// Blocks the calling thread until the sound ends or stopAll() is called, so call it from a worker thread.
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <mmsystem.h>

#include <atomic>
#include <cstdint>
#include <vector>

namespace sba {
namespace monitor {

inline std::atomic<uint32_t>& epoch() { static std::atomic<uint32_t> e{0}; return e; }
inline std::atomic<int>& active() { static std::atomic<int> a{0}; return a; }

constexpr int kMaxConcurrent = 8;

inline void stopAll() { epoch().fetch_add(1); }

inline void play(const std::vector<float>& mono, uint32_t rate, float gain) {
    if (mono.size() < 2 || rate < 8000 || rate > 192000 || !(gain > 0.0f)) return;
    if (active().fetch_add(1) >= kMaxConcurrent) { active().fetch_sub(1); return; }
    const uint32_t my = epoch().load();

    std::vector<int16_t> pcm(mono.size());
    for (size_t i = 0; i < mono.size(); ++i) {
        float x = mono[i] * gain;
        x = x > 1.0f ? 1.0f : (x < -1.0f ? -1.0f : x);
        pcm[i] = static_cast<int16_t>(x * 32767.0f);
    }

    WAVEFORMATEX wf{};
    wf.wFormatTag = WAVE_FORMAT_PCM;
    wf.nChannels = 1;
    wf.nSamplesPerSec = rate;
    wf.wBitsPerSample = 16;
    wf.nBlockAlign = 2;
    wf.nAvgBytesPerSec = rate * 2;

    HWAVEOUT h = nullptr;
    if (waveOutOpen(&h, WAVE_MAPPER, &wf, 0, 0, CALLBACK_NULL) == MMSYSERR_NOERROR) {
        WAVEHDR hdr{};
        hdr.lpData = reinterpret_cast<LPSTR>(pcm.data());
        hdr.dwBufferLength = static_cast<DWORD>(pcm.size() * sizeof(int16_t));
        if (waveOutPrepareHeader(h, &hdr, sizeof hdr) == MMSYSERR_NOERROR) {
            if (waveOutWrite(h, &hdr, sizeof hdr) == MMSYSERR_NOERROR) {
                bool reset = false;
                while (!(*reinterpret_cast<volatile DWORD*>(&hdr.dwFlags) & WHDR_DONE)) {
                    if (!reset && epoch().load() != my) { waveOutReset(h); reset = true; }
                    Sleep(20);
                }
            }
            waveOutUnprepareHeader(h, &hdr, sizeof hdr);
        }
        waveOutClose(h);
    }
    active().fetch_sub(1);
}

}  // namespace monitor
}  // namespace sba
