// Global hotkeys for sounds (system wide, work while Discord is not focused). RegisterHotKey on its own
// message thread: no keyboard hook, the key combination is consumed by the plugin only while registered.
// Windows only knows generic modifiers (Ctrl/Shift/Alt/Win), not left or right ones.
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

namespace sba {
namespace hotkeys {

struct Entry {
    std::vector<int> vks;   // modifiers first, the real key last
    std::string soundId;
    float ownVolume = 1.0f;
};

class Manager {
public:
    using Trigger = void (*)(const std::string& soundId, float ownVolume);
    void setTrigger(Trigger t) { trigger_ = t; }

    ~Manager() { if (thread_.joinable()) thread_.detach(); }

    // Replaces all hotkeys. Returns "" and fills failed with the indexes (into entries) that Windows refused.
    std::string set(const std::vector<Entry>& entries, std::vector<int>& failed) {
        failed.clear();
        if (entries.empty() && !running_) return "";
        std::string err = ensureThread();
        if (!err.empty()) return err;
        Request req;
        req.entries = &entries;
        req.failed = &failed;
        {
            std::lock_guard<std::mutex> lock(m_);
            req.done = false;
        }
        if (!PostThreadMessageW(threadId_, WM_APP, 0, reinterpret_cast<LPARAM>(&req))) return "could not reach the hotkey thread";
        std::unique_lock<std::mutex> lock(m_);
        if (!cv_.wait_for(lock, std::chrono::seconds(3), [&] { return req.done; })) {
            // the thread never answered: leave the request alive by detaching its pointers is not safe, so stop it
            return "the hotkey thread did not answer";
        }
        return "";
    }

    int count() const { return count_; }

    void shutdown() {
        if (running_ && threadId_) PostThreadMessageW(threadId_, WM_QUIT, 0, 0);
        if (thread_.joinable()) thread_.join();
        running_ = false;
        threadId_ = 0;
        count_ = 0;
    }

private:
    struct Request {
        const std::vector<Entry>* entries = nullptr;
        std::vector<int>* failed = nullptr;
        bool done = false;
    };

    static bool isModifier(int vk) {
        return vk == 0x10 || vk == 0x11 || vk == 0x12 || (vk >= 0xA0 && vk <= 0xA5) || vk == 0x5B || vk == 0x5C;
    }
    static UINT modBit(int vk) {
        switch (vk) {
            case 0x10: case 0xA0: case 0xA1: return MOD_SHIFT;
            case 0x11: case 0xA2: case 0xA3: return MOD_CONTROL;
            case 0x12: case 0xA4: case 0xA5: return MOD_ALT;
            default: return MOD_WIN;
        }
    }

    std::string ensureThread() {
        std::unique_lock<std::mutex> lock(m_);
        if (running_) return "";
        if (thread_.joinable()) thread_.join();
        started_ = false;
        try {
            thread_ = std::thread([this] { threadMain(); });
        } catch (...) {
            return "could not start the hotkey thread";
        }
        if (!cv_.wait_for(lock, std::chrono::seconds(3), [this] { return started_; })) return "the hotkey thread did not start";
        return running_ ? "" : "the hotkey thread failed";
    }

    void apply(Request* req) {
        for (int id : ids_) UnregisterHotKey(nullptr, id);
        ids_.clear();
        table_.clear();
        const std::vector<Entry>& entries = *req->entries;
        for (size_t i = 0; i < entries.size(); ++i) {
            const Entry& e = entries[i];
            UINT mods = 0;
            int key = 0;
            for (int vk : e.vks) {
                if (isModifier(vk)) mods |= modBit(vk);
                else key = vk;
            }
            const int id = static_cast<int>(i) + 1;
            if (key == 0 || !RegisterHotKey(nullptr, id, mods | MOD_NOREPEAT, static_cast<UINT>(key))) {
                req->failed->push_back(static_cast<int>(i));
                continue;
            }
            ids_.push_back(id);
            table_.push_back({id, e.soundId, e.ownVolume});
        }
        count_ = static_cast<int>(ids_.size());
    }

    void threadMain() {
        MSG msg;
        PeekMessageW(&msg, nullptr, WM_USER, WM_USER, PM_NOREMOVE);
        {
            std::lock_guard<std::mutex> lock(m_);
            threadId_ = GetCurrentThreadId();
            running_ = true;
            started_ = true;
        }
        cv_.notify_all();
        while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
            if (msg.message == WM_APP) {
                auto* req = reinterpret_cast<Request*>(msg.lParam);
                apply(req);
                {
                    std::lock_guard<std::mutex> lock(m_);
                    req->done = true;
                }
                cv_.notify_all();
            } else if (msg.message == WM_HOTKEY) {
                const int id = static_cast<int>(msg.wParam);
                for (const Slot& s : table_) {
                    if (s.id == id && trigger_) { trigger_(s.soundId, s.ownVolume); break; }
                }
            }
        }
        for (int id : ids_) UnregisterHotKey(nullptr, id);
        ids_.clear();
        table_.clear();
        count_ = 0;
    }

    struct Slot { int id; std::string soundId; float ownVolume; };

    Trigger trigger_ = nullptr;
    std::mutex m_;
    std::condition_variable cv_;
    std::thread thread_;
    DWORD threadId_ = 0;
    bool running_ = false;
    bool started_ = false;
    int count_ = 0;
    std::vector<int> ids_;      // only touched by the hotkey thread
    std::vector<Slot> table_;   // only touched by the hotkey thread
};

}  // namespace hotkeys
}  // namespace sba
