// Push-to-talk for the Sunbird plugin (Windows). While a sound plays, the user's push-to-talk key is held:
//  - a low-level keyboard hook (own thread) watches ONLY the push-to-talk key, to tell the user's real
//    presses from the plugin's own (tagged with kMagic) and to swallow the user's release while a sound
//    still plays (see ptt_core.h),
//  - the worker thread releases the key when the sound is over and keeps the optional microphone mute
//    lease in mix.bin alive (SoundboardGate.dll silences the mic while the lease is valid; the lease is
//    renewed every 100 ms and ends by itself within 0.4 s if this library or Discord dies).
// Nothing but the push-to-talk key is ever looked at. Everything is released on unload.
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include "ptt_core.h"

namespace sba {
namespace ptt {

constexpr ULONG_PTR kMagic = 0x53424158;          // 'SBAX': marks key events the plugin injected itself
constexpr uint64_t kMuteLeaseMs = 400;
constexpr uint64_t kMuteRenewMs = 100;
constexpr uint64_t kMuteAfterReleaseMs = 400;     // covers Discord's own push-to-talk release delay
constexpr uint64_t kMaxHoldMs = 70000;
constexpr uint64_t kBeltDelayMs = 3;

inline uint64_t tickMs() { return GetTickCount64(); }

inline uint64_t epochMs() {
    FILETIME ft;
    GetSystemTimeAsFileTime(&ft);
    const uint64_t t = (static_cast<uint64_t>(ft.dwHighDateTime) << 32) | ft.dwLowDateTime;  // 100 ns since 1601
    return (t - 116444736000000000ULL) / 10000ULL;
}

inline bool isExtended(int vk) {
    return (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E || vk == 0x6F || vk == 0xA3 || vk == 0xA5 || vk == 0x5B || vk == 0x5C;
}

inline bool inject(const Acts& acts) {
    for (const Act& a : acts) {
        DWORD flags = a.second ? 0 : KEYEVENTF_KEYUP;
        if (isExtended(a.first)) flags |= KEYEVENTF_EXTENDEDKEY;
        INPUT input{};
        input.type = INPUT_KEYBOARD;
        input.ki.wVk = static_cast<WORD>(a.first);
        input.ki.wScan = static_cast<WORD>(MapVirtualKeyW(input.ki.wVk, MAPVK_VK_TO_VSC));
        input.ki.dwFlags = flags;
        input.ki.dwExtraInfo = kMagic;
        if (SendInput(1, &input, sizeof(input)) != 1) return false;
    }
    return true;
}

inline void injectOne(int vk, bool down) { inject(Acts{{vk, down}}); }

class Manager {
public:
    // writes the microphone mute deadline (epoch ms, 0 = not muted) into mix.bin; false when it is not possible
    using MuteWriter = bool (*)(uint64_t deadlineEpochMs);

    void setMuteWriter(MuteWriter w) { writeMute_ = w; }

    // At process exit the loader lock is held, so threads cannot be joined here: let them go.
    // (shutdown() joins them properly when the library is unloaded.)
    ~Manager() {
        if (worker_.joinable()) worker_.detach();
        if (hookThread_.joinable()) hookThread_.detach();
    }

    // Sets the key (virtual-key codes, modifiers first). Starts the keyboard hook when needed. "" = ok.
    std::string setSpec(const std::vector<int>& vks) {
        core_.setSpec(vks);
        keys_ = vks;
        physVk_ = vks.size() == 1 ? vks[0] : 0;
        if (vks.empty()) remapVk_ = 0;
        if (vks.empty()) return "";
        return ensureHook();
    }

    // Remap mode: the user's physical key (one plain key, set with setSpec) is swallowed completely and turned
    // into virtualVk, a key Discord listens to. virtualVk is down while the user holds the key OR a sound plays,
    // so the user's own release can never cut a sound, however Discord reads the keyboard. 0 = off. "" = ok.
    std::string setRemap(int virtualVk) {
        if (virtualVk == 0) { remapVk_ = 0; cv_.notify_all(); return ""; }
        if (physVk_ == 0) return "remap mode needs a single plain push-to-talk key (no combination)";
        if (physVk_ == 0x10 || physVk_ == 0x11 || physVk_ == 0x12 || (physVk_ >= 0xA0 && physVk_ <= 0xA5) || physVk_ == 0x5B || physVk_ == 0x5C)
            return "remap mode needs a plain key, not Ctrl, Shift, Alt or Win";
        if (norm(virtualVk) == norm(physVk_)) return "the Discord key must be a different key than your push-to-talk key";
        std::string err = ensureHook();
        if (!err.empty()) return err;
        remapVk_ = virtualVk;
        startWorker();
        cv_.notify_all();
        return "";
    }

    bool remapping() const { return remapVk_ != 0; }

    // diagnostics: key-downs and key-ups of the push-to-talk key the hook saw (not ours), releases it swallowed
    std::string diag() const {
        return std::to_string(seenDown_.load()) + "/" + std::to_string(seenUp_.load()) + "/" + std::to_string(swallowed_.load()) +
               " externalInjected=" + std::to_string(externalInjected_.load()) + " inputErrors=" + std::to_string(inputErrors_.load());
    }

    // Takes the keyboard hook off and puts it back. Hooks run newest first, so a hook installed after Discord's
    // own sees the user's key before Discord does (the Vencord version's helper got this by starting on joining a call).
    std::string rehook() {
        if (!core_.hasSpec()) return "";
        if (hookState_ == 2 && hookThreadId_) PostThreadMessageW(hookThreadId_, WM_QUIT, 0, 0);
        if (hookThread_.joinable()) hookThread_.join();
        hookState_ = 0;
        hookThreadId_ = 0;
        return ensureHook();
    }

    bool hasSpec() const { return core_.hasSpec(); }
    bool physical() const { return core_.physical(); }
    bool hookRunning() const { return hookState_ == 2; }
    bool holding() {
        std::lock_guard<std::mutex> lock(m_);
        return holding_;
    }
    // the last hold wanted the microphone mute but mix.bin could not be written
    bool muteFailed() const { return muteFailed_; }

    // Presses the key (unless it is already held for another sound) and keeps it for forMs.
    // started = true when this call pressed the key, so the caller waits the lead time. "" = ok.
    std::string hold(bool keep, bool mute, uint64_t forMs, bool& started) {
        started = false;
        if (!core_.hasSpec()) return "no push-to-talk key is set";
        std::lock_guard<std::mutex> op(op_);
        // Phoenix can install its own hook when joining a call. Refresh only
        // before taking ownership, never while our injected down is active.
        const bool refresh = !remapVk_ && !holding();
        std::string err = refresh ? rehook() : ensureHook();
        if (!err.empty()) return err;
        startWorker();
        const uint64_t now = tickMs();
        forMs = std::min<uint64_t>(forMs, kMaxHoldMs);
        {
            std::lock_guard<std::mutex> lock(m_);
            mute_ = mute;
            if (holding_) {
                until_ = std::max(until_, now + forMs);
            } else {
                holding_ = true;
                started = true;
                until_ = now + forMs;
                lastLease_ = 0;
            }
        }
        if (started) {
            muteFailed_ = false;
            // silence the mic first, then open push-to-talk, so no room noise slips through
            if (mute && !core_.physical()) {
                if (writeMute_ && writeMute_(epochMs() + kMuteLeaseMs)) muteWritten_ = true;
                else muteFailed_ = true;
            }
            if (!remapVk_ && !inject(core_.hold(keep))) {
                ++inputErrors_;
                releaseLocked();
                return "SendInput failed";
            }
        }
        cv_.notify_all();
        return "";
    }

    // Lets go now (the user's own hold is never released, see Core::release).
    void release() {
        std::lock_guard<std::mutex> op(op_);
        releaseLocked();
    }

    void shutdown() {
        {
            std::lock_guard<std::mutex> lock(m_);
            quit_ = true;
        }
        cv_.notify_all();
        if (worker_.joinable()) worker_.join();
        {
            std::lock_guard<std::mutex> op(op_);
            releaseLocked();
        }
        if (hookState_ == 2 && hookThreadId_) PostThreadMessageW(hookThreadId_, WM_QUIT, 0, 0);
        if (hookThread_.joinable()) hookThread_.join();
        hookState_ = 0;
        hookThreadId_ = 0;
        core_.setSpec({});
        if (outDown_) { injectOne(outVk_, false); outDown_ = false; }
        remapVk_ = 0;
        physVk_ = 0;
        if (writeMute_ && muteWritten_) writeMute_(0);
        muteWritten_ = false;
        std::lock_guard<std::mutex> lock(m_);
        quit_ = false;
        holding_ = false;
        mute_ = false;
        muteUntil_ = beltAt_ = lastLease_ = 0;
        workerOn_ = false;
    }

    // called by the keyboard hook after it swallowed a key-up
    void scheduleBelt() {
        {
            std::lock_guard<std::mutex> lock(m_);
            beltAt_ = tickMs() + kBeltDelayMs;
        }
        cv_.notify_all();
    }

    Core& core() { return core_; }

    static Manager*& self() {
        static Manager* p = nullptr;
        return p;
    }

private:
    void releaseLocked() {
        {
            std::lock_guard<std::mutex> lock(m_);
            if (!holding_) return;
            holding_ = false;
            until_ = 0;
            muteUntil_ = tickMs() + kMuteAfterReleaseMs;
        }
        if (!remapVk_) {
            const auto up = core_.release();
            if (!inject(up)) {
                ++inputErrors_;
                if (!core_.physical()) inject(up);
            }
        }
        cv_.notify_all();
    }

    static LRESULT CALLBACK hookProc(int code, WPARAM wParam, LPARAM lParam) {
        if (code == HC_ACTION) {
            const auto* k = reinterpret_cast<const KBDLLHOOKSTRUCT*>(lParam);
            const bool down = wParam == WM_KEYDOWN || wParam == WM_SYSKEYDOWN;
            const bool up = wParam == WM_KEYUP || wParam == WM_SYSKEYUP;
            // our own injected events return before anything is locked: injecting waits for this hook
            if ((down || up) && k->dwExtraInfo != kMagic) {
                Manager* m = self();
                if (m && m->core_.isKey(static_cast<int>(k->vkCode))) {
                    (down ? m->seenDown_ : m->seenUp_)++;
                    // A mouse driver may generate F23. Only our private tag identifies our events.
                    if (k->flags & LLKHF_INJECTED) ++m->externalInjected_;
                    m->cv_.notify_all();
                }
                if (m && m->remapVk_ && norm(static_cast<int>(k->vkCode)) == norm(m->physVk_)) {
                    m->core_.onKey(static_cast<int>(k->vkCode), down);   // only tracks the physical state
                    m->cv_.notify_all();
                    return 1;   // Discord never sees the real key, only the remapped one
                }
                if (m && m->core_.onKey(static_cast<int>(k->vkCode), down)) {
                    m->swallowed_++;
                    m->scheduleBelt();
                    return 1;  // swallow the user's release while a sound still plays
                }
            }
        }
        return CallNextHookEx(nullptr, code, wParam, lParam);
    }

    std::string ensureHook() {
        std::unique_lock<std::mutex> lock(hookM_);
        if (hookState_ == 2) return "";
        if (hookState_ == 0 || hookState_ == 3) {
            if (hookThread_.joinable()) hookThread_.join();
            hookState_ = 1;
            self() = this;
            try {
                hookThread_ = std::thread([this] { hookMain(); });
            } catch (...) {
                hookState_ = 3;
                return "could not start the keyboard hook thread";
            }
        }
        hookCv_.wait_for(lock, std::chrono::seconds(3), [this] { return hookState_ != 1; });
        if (hookState_ == 2) return "";
        return hookState_ == 3 ? "the keyboard hook could not be installed (blocked by security software?)" : "the keyboard hook did not start";
    }

    void hookMain() {
        HMODULE mod = nullptr;
        GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                           reinterpret_cast<LPCWSTR>(&Manager::hookProc), &mod);
        MSG msg;
        PeekMessageW(&msg, nullptr, WM_USER, WM_USER, PM_NOREMOVE);  // create this thread's message queue first
        HHOOK hook = SetWindowsHookExW(WH_KEYBOARD_LL, &Manager::hookProc, mod, 0);
        if (hook && !remapVk_ && !holding()) {
            for (int key : keys_) core_.onKey(key, (GetAsyncKeyState(key) & 0x8000) != 0);
        }
        {
            std::lock_guard<std::mutex> lock(hookM_);
            hookThreadId_ = GetCurrentThreadId();
            hookState_ = hook ? 2 : 3;
        }
        hookCv_.notify_all();
        if (!hook) return;
        while (GetMessageW(&msg, nullptr, 0, 0) > 0) {}
        UnhookWindowsHookEx(hook);
    }

    void startWorker() {
        std::lock_guard<std::mutex> lock(m_);
        if (workerOn_) return;
        workerOn_ = true;
        worker_ = std::thread([this] { workerLoop(); });
    }

    void workerLoop() {
        std::unique_lock<std::mutex> lk(m_);
        while (!quit_) {
            uint64_t now = tickMs();
            if (beltAt_ && now >= beltAt_) {
                beltAt_ = 0;
                lk.unlock();
                {
                    std::lock_guard<std::mutex> op(op_);
                    inject(core_.belt());
                }
                lk.lock();
                now = tickMs();
            }
            if (holding_ && now >= until_) {
                lk.unlock();
                {
                    std::lock_guard<std::mutex> op(op_);
                    // Another sound may have extended the deadline while we waited.
                    if (holding_ && tickMs() >= until_) releaseLocked();
                }
                lk.lock();
                now = tickMs();
            }

            {   // remap mode: the virtual key follows "user holds the key" OR "a sound plays"
                const int rv = remapVk_;
                const bool want = rv != 0 && (holding_ || core_.physical());
                if (rv != 0 && want != outDown_) {
                    lk.unlock();
                    outVk_ = rv;
                    injectOne(rv, want);
                    lk.lock();
                    outDown_ = want;
                } else if (rv == 0 && outDown_) {
                    lk.unlock();
                    injectOne(outVk_, false);
                    lk.lock();
                    outDown_ = false;
                }
                now = tickMs();
            }

            const bool should = mute_ && (holding_ || now < muteUntil_) && !core_.physical();
            if (should) {
                if (now - lastLease_ >= kMuteRenewMs || lastLease_ == 0) {
                    lastLease_ = now;
                    if (writeMute_ && writeMute_(epochMs() + kMuteLeaseMs)) muteWritten_ = true;
                    else muteFailed_ = true;
                }
            } else if (muteWritten_) {
                if (writeMute_) writeMute_(0);
                lastLease_ = 0;
                muteWritten_ = false;
            }

            const bool active = holding_ || beltAt_ != 0 || muteWritten_ || (mute_ && now < muteUntil_);
            if (active || remapVk_) cv_.wait_for(lk, std::chrono::milliseconds(20));
            else cv_.wait(lk);
        }
        lk.unlock();
        if (writeMute_ && muteWritten_) writeMute_(0);
        muteWritten_ = false;
    }

    Core core_;
    std::vector<int> keys_;
    MuteWriter writeMute_ = nullptr;

    std::atomic<int> seenDown_{0}, seenUp_{0}, swallowed_{0};
    std::atomic<int> externalInjected_{0}, inputErrors_{0};
    std::atomic<int> remapVk_{0};   // 0 = off
    int physVk_ = 0;                // the user's physical key when it is a single key
    bool outDown_ = false;          // remap mode: the virtual key is down right now
    int outVk_ = 0;

    std::mutex op_;       // serializes press/release so a late release never undoes a new hold
    std::mutex m_;        // state below
    std::condition_variable cv_;
    std::thread worker_;
    bool workerOn_ = false;
    bool quit_ = false;
    bool holding_ = false;
    bool mute_ = false;
    uint64_t until_ = 0;
    uint64_t muteUntil_ = 0;
    uint64_t beltAt_ = 0;
    uint64_t lastLease_ = 0;
    std::atomic<bool> muteWritten_{false};
    std::atomic<bool> muteFailed_{false};

    std::mutex hookM_;
    std::condition_variable hookCv_;
    std::thread hookThread_;
    DWORD hookThreadId_ = 0;
    std::atomic<int> hookState_{0};   // 0 none, 1 starting, 2 running, 3 failed
};

}  // namespace ptt
}  // namespace sba
