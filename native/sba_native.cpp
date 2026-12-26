// SoundboardAnywhere for Sunbird, native part (Windows x64).
// Loaded by the plugin through phoenix.native.load(). It downloads a soundboard sound,
// decodes it to mono float32 and writes it into C:\ProgramData\SoundboardAnywhere\mix.bin,
// where SoundboardMixer.dll (VST2 inside Equalizer APO) mixes it into the microphone.
//
// Exports (phoenix.native.call): sba_play("<gain>\t<url>[\t<ptt options>[\t<own volume>]]"), sba_status(), sba_stop(),
// sba_ptt_spec("<virtual-key codes>"), sba_ptt_hold("<keep>\t<mute>\t<ms>"), sba_ptt_release(),
// sba_config("<key>\t<value>\n..."), sba_hotkeys("<virtual-key codes>\t<sound id>\t<own volume>\n...").
// Every export returns quickly: phoenix.native.call runs on the plugin's thread.
// Push-to-talk (ptt.h): while a sound plays the plugin holds the user's push-to-talk key.
// SPDX-License-Identifier: GPL-3.0-or-later

#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <winhttp.h>

#include <algorithm>
#include <atomic>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include "hotkeys.h"
#include "monitor.h"
#include "ptt.h"
#include "shared_file.h"

#define DR_MP3_IMPLEMENTATION
#define DRMP3_NO_STDIO
#include "dr_mp3.h"

#include <opus.h>

extern "C" int stb_vorbis_decode_memory(const unsigned char* mem, int len, int* channels, int* sample_rate, short** output);

namespace {

constexpr size_t kMaxDownload = 4u * 1024u * 1024u;

using Reply = void (*)(void* slot, const uint8_t* bytes, size_t len);

std::mutex g_mutex;
std::mutex g_playback;
std::atomic<uint64_t> g_generation{0};
sba::SharedFile g_file;
uint64_t g_slotEndsAt[sba::kSlots] = {};
std::string g_last = "nothing played yet";
sba::ptt::Manager g_ptt;

// Push-to-talk options that the plugin sends along with a sound.
struct PttOpts {
    bool on = false;
    bool keep = true;
    bool mute = false;
    int lead = 100;   // ms between pressing the key and the start of the sound
    int tail = 150;   // ms the key stays held after the sound ends
};

// Settings the plugin pushes with sba_config. Hotkeys (which the library handles on its own) use them.
struct Config {
    float volume = 0.8f;          // sound volume for others, 0..1
    bool monitor = false;         // play the sound to yourself too
    float monitorVolume = 0.5f;
    PttOpts ptt;
};
Config g_cfg;
sba::hotkeys::Manager g_hotkeys;

Config getConfig() {
    std::lock_guard<std::mutex> lock(g_mutex);
    return g_cfg;
}

// Mixer heartbeat watcher: the VST counts audio blocks at offset 16 of mix.bin. Watching it on a thread keeps
// sba_status from having to wait.
std::atomic<uint64_t> g_lastBeat{0};
std::atomic<uint64_t> g_watchStarted{0};
std::atomic<bool> g_watchQuit{false};
std::atomic<bool> g_watchOn{false};
std::thread g_watcher;

void setLast(const std::string& s) {
    std::lock_guard<std::mutex> lock(g_mutex);
    g_last = s;
}

void say(Reply reply, void* slot, const std::string& s) {
    if (reply) reply(slot, reinterpret_cast<const uint8_t*>(s.data()), s.size());
}

// ---------------------------------------------------------------- download

bool download(const std::wstring& url, std::vector<uint8_t>& out, std::string& err) {
    URL_COMPONENTSW uc{};
    uc.dwStructSize = sizeof(uc);
    wchar_t host[256], path[2048];
    uc.lpszHostName = host;      uc.dwHostNameLength = 256;
    uc.lpszUrlPath = path;       uc.dwUrlPathLength = 2048;
    if (!WinHttpCrackUrl(url.c_str(), 0, 0, &uc)) { err = "bad url"; return false; }

    HINTERNET session = WinHttpOpen(L"SoundboardAnywhere/1.0", WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, nullptr, nullptr, 0);
    if (!session) session = WinHttpOpen(L"SoundboardAnywhere/1.0", WINHTTP_ACCESS_TYPE_DEFAULT_PROXY, nullptr, nullptr, 0);
    if (!session) { err = "WinHttpOpen failed"; return false; }
    WinHttpSetTimeouts(session, 8000, 8000, 8000, 15000);

    bool ok = false;
    HINTERNET connect = WinHttpConnect(session, host, uc.nPort, 0);
    HINTERNET request = connect ? WinHttpOpenRequest(connect, L"GET", path, nullptr, WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES,
                                                     uc.nScheme == INTERNET_SCHEME_HTTPS ? WINHTTP_FLAG_SECURE : 0) : nullptr;
    if (request && WinHttpSendRequest(request, WINHTTP_NO_ADDITIONAL_HEADERS, 0, WINHTTP_NO_REQUEST_DATA, 0, 0, 0) && WinHttpReceiveResponse(request, nullptr)) {
        DWORD status = 0, size = sizeof(status);
        WinHttpQueryHeaders(request, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_HEADER_NAME_BY_INDEX, &status, &size, WINHTTP_NO_HEADER_INDEX);
        if (status != 200) {
            err = "download failed, HTTP " + std::to_string(status);
        } else {
            ok = true;
            for (;;) {
                DWORD avail = 0;
                if (!WinHttpQueryDataAvailable(request, &avail)) { ok = false; err = "download interrupted"; break; }
                if (avail == 0) break;
                if (out.size() + avail > kMaxDownload) { ok = false; err = "sound is too big"; break; }
                size_t at = out.size();
                out.resize(at + avail);
                DWORD got = 0;
                if (!WinHttpReadData(request, out.data() + at, avail, &got)) { ok = false; err = "download interrupted"; break; }
                out.resize(at + got);
            }
        }
    } else if (err.empty()) {
        err = "could not reach the server (error " + std::to_string(GetLastError()) + ")";
    }
    if (request) WinHttpCloseHandle(request);
    if (connect) WinHttpCloseHandle(connect);
    WinHttpCloseHandle(session);
    return ok;
}

// ---------------------------------------------------------------- decoding

struct Pcm {
    std::vector<float> mono;
    uint32_t rate = 0;
};

void downmix(const float* interleaved, size_t frames, int channels, Pcm& pcm) {
    pcm.mono.resize(frames);
    for (size_t i = 0; i < frames; ++i) {
        float sum = 0.0f;
        for (int c = 0; c < channels; ++c) sum += interleaved[i * channels + c];
        pcm.mono[i] = sum / static_cast<float>(channels);
    }
}

bool decodeMp3(const std::vector<uint8_t>& data, Pcm& pcm, std::string& err) {
    drmp3_config cfg{};
    drmp3_uint64 frames = 0;
    float* samples = drmp3_open_memory_and_read_pcm_frames_f32(data.data(), data.size(), &cfg, &frames, nullptr);
    if (!samples || frames == 0 || cfg.channels == 0) { err = "mp3 could not be decoded"; if (samples) drmp3_free(samples, nullptr); return false; }
    downmix(samples, static_cast<size_t>(frames), static_cast<int>(cfg.channels), pcm);
    pcm.rate = cfg.sampleRate;
    drmp3_free(samples, nullptr);
    return true;
}

bool decodeVorbis(const std::vector<uint8_t>& data, Pcm& pcm, std::string& err) {
    int channels = 0, rate = 0;
    short* out = nullptr;
    int frames = stb_vorbis_decode_memory(data.data(), static_cast<int>(data.size()), &channels, &rate, &out);
    if (frames <= 0 || !out || channels <= 0) { err = "ogg vorbis could not be decoded"; if (out) free(out); return false; }
    std::vector<float> tmp(static_cast<size_t>(frames) * channels);
    for (size_t i = 0; i < tmp.size(); ++i) tmp[i] = out[i] / 32768.0f;
    free(out);
    downmix(tmp.data(), static_cast<size_t>(frames), channels, pcm);
    pcm.rate = static_cast<uint32_t>(rate);
    return true;
}

// Splits a single-stream Ogg file into packets.
bool oggPackets(const std::vector<uint8_t>& d, std::vector<std::vector<uint8_t>>& packets) {
    size_t pos = 0;
    std::vector<uint8_t> cur;
    while (pos + 27 <= d.size()) {
        if (std::memcmp(&d[pos], "OggS", 4) != 0) return false;
        const size_t nseg = d[pos + 26];
        if (pos + 27 + nseg > d.size()) return false;
        size_t body = pos + 27 + nseg;
        for (size_t s = 0; s < nseg; ++s) {
            const size_t lace = d[pos + 27 + s];
            if (body + lace > d.size()) return false;
            cur.insert(cur.end(), d.begin() + body, d.begin() + body + lace);
            body += lace;
            if (lace < 255) { packets.push_back(std::move(cur)); cur.clear(); }
        }
        pos = body;
    }
    return !packets.empty();
}

bool decodeOpus(const std::vector<uint8_t>& data, Pcm& pcm, std::string& err) {
    std::vector<std::vector<uint8_t>> packets;
    if (!oggPackets(data, packets) || packets.size() < 3 || packets[0].size() < 19 || std::memcmp(packets[0].data(), "OpusHead", 8) != 0) {
        err = "ogg opus could not be read";
        return false;
    }
    const int channels = packets[0][9];
    const size_t preSkip = packets[0][10] | (packets[0][11] << 8);
    if (channels < 1 || channels > 2 || packets[0][18] != 0) { err = "ogg opus with this channel layout is not supported"; return false; }

    int rc = 0;
    OpusDecoder* dec = opus_decoder_create(48000, channels, &rc);
    if (!dec) { err = "opus decoder failed"; return false; }

    std::vector<float> all;
    std::vector<float> buf(5760 * 2);
    for (size_t i = 2; i < packets.size(); ++i) {
        const int n = opus_decode_float(dec, packets[i].data(), static_cast<opus_int32>(packets[i].size()), buf.data(), 5760, 0);
        if (n < 0) continue;
        all.insert(all.end(), buf.begin(), buf.begin() + static_cast<size_t>(n) * channels);
    }
    opus_decoder_destroy(dec);

    const size_t frames = all.size() / channels;
    if (frames <= preSkip + 1) { err = "ogg opus is empty"; return false; }
    downmix(all.data() + preSkip * channels, frames - preSkip, channels, pcm);
    pcm.rate = 48000;
    return true;
}

bool decode(const std::vector<uint8_t>& data, Pcm& pcm, std::string& err) {
    if (data.size() < 16) { err = "sound is empty"; return false; }
    if (std::memcmp(data.data(), "OggS", 4) == 0) {
        const size_t scan = data.size() < 256 ? data.size() : 256;
        const bool opus = std::search(data.begin(), data.begin() + scan, "OpusHead", "OpusHead" + 8) != data.begin() + scan;
        return opus ? decodeOpus(data, pcm, err) : decodeVorbis(data, pcm, err);
    }
    return decodeMp3(data, pcm, err);
}

// ---------------------------------------------------------------- mix.bin

// returns the slot used, or -1 and an error text
int writeSlot(const Pcm& pcm, float gain, std::string& err) {
    std::lock_guard<std::mutex> lock(g_mutex);
    if (!g_file.view) {
        if (!g_file.open()) { err = "mix.bin not found or not writable. Run apo\\install.ps1 as administrator."; return -1; }
    }
    if (!g_file.writable || reinterpret_cast<uint32_t*>(g_file.view)[1] != sba::kVersion) {
        err = "mix.bin read-only or wrong version"; return -1;
    }
    const size_t frames = pcm.mono.size() < sba::kSlotCapacity ? pcm.mono.size() : sba::kSlotCapacity;
    if (frames < 2) { err = "sound is empty"; return -1; }

    const uint64_t now = GetTickCount64();
    int slot = -1;
    for (int i = 0; i < sba::kSlots; ++i) if (g_slotEndsAt[i] <= now) { slot = i; break; }
    if (slot < 0) {
        slot = 0;
        for (int i = 1; i < sba::kSlots; ++i) if (g_slotEndsAt[i] < g_slotEndsAt[slot]) slot = i;
    }

    uint8_t* base = g_file.view + sba::kGlobalHeader + static_cast<size_t>(slot) * sba::kSlotSize;
    auto* seq = reinterpret_cast<std::atomic<uint32_t>*>(base);
    seq->store(0, std::memory_order_release);                       // the mixer stops this slot while we write
    std::memcpy(base + sba::kSlotHeader, pcm.mono.data(), frames * sizeof(float));
    reinterpret_cast<uint32_t*>(base)[1] = static_cast<uint32_t>(frames);
    reinterpret_cast<uint32_t*>(base)[2] = pcm.rate;
    std::memcpy(base + 12, &gain, sizeof(float));

    static uint32_t counter = 0;
    uint32_t value = static_cast<uint32_t>(((now & 0x3FFFFFFF) + (++counter)) & 0xFFFFFFFFu);
    if (value == 0) value = 1;
    seq->store(value, std::memory_order_release);                   // seq last: this is the "start" signal

    g_slotEndsAt[slot] = now + static_cast<uint64_t>(static_cast<double>(frames) / pcm.rate * 1000.0) + 50;
    return slot;
}

// Microphone mute lease for SoundboardGate.dll (epoch ms deadline at offset 24 of mix.bin, 0 = not muted).
bool writeMuteDeadline(uint64_t deadlineMs) {
    std::lock_guard<std::mutex> lock(g_mutex);
    if (!g_file.view) {
        if (!g_file.open()) return false;
    }
    if (!g_file.writable) return false;
    reinterpret_cast<std::atomic<uint64_t>*>(g_file.view + sba::kMuteDeadlineOffset)->store(deadlineMs, std::memory_order_release);
    return true;
}

void watchMain() {
    uint32_t last = 0;
    bool have = false;
    while (!g_watchQuit.load()) {
        {
            std::lock_guard<std::mutex> lock(g_mutex);
            if (!g_file.view) g_file.open();
            if (g_file.view) {
                const uint32_t now = reinterpret_cast<std::atomic<uint32_t>*>(g_file.view + 16)->load();
                if (have && now != last) g_lastBeat.store(GetTickCount64());
                last = now;
                have = true;
            } else {
                have = false;
            }
        }
        Sleep(100);
    }
}

void startWatcher() {
    bool expected = false;
    if (!g_watchOn.compare_exchange_strong(expected, true)) return;
    g_watchQuit = false;
    g_watchStarted = GetTickCount64();
    try { g_watcher = std::thread(watchMain); } catch (...) { g_watchOn = false; }
}

void stopWatcher() {
    if (!g_watchOn.load()) return;
    g_watchQuit = true;
    if (g_watcher.joinable()) g_watcher.join();
    g_watchOn = false;
    g_lastBeat = 0;
}

void playWorker(uint64_t generation, std::wstring url, float gain, PttOpts ptt, float ownVolume) {
    std::vector<uint8_t> data;
    std::string err;
    Pcm pcm;
    const bool decoded = download(url, data, err) && decode(data, pcm, err);
    std::unique_lock<std::mutex> playback(g_playback);
    if (generation != g_generation) return;
    if (!decoded || pcm.rate < 1000 || pcm.mono.size() < 2) { setLast("error: " + err); return; }
    {
        std::lock_guard<std::mutex> lock(g_mutex);
        if ((!g_file.view && !g_file.open()) || !g_file.writable ||
            reinterpret_cast<uint32_t*>(g_file.view)[1] != sba::kVersion) {
            g_last = "error: mix.bin unavailable";
            return;
        }
    }

    // hold push-to-talk for the whole sound, and wait the lead time so its first moment is not cut
    std::string pttNote;
    if (ptt.on && g_ptt.hasSpec()) {
        const size_t frames = pcm.mono.size() < sba::kSlotCapacity ? pcm.mono.size() : sba::kSlotCapacity;
        const uint64_t soundMs = pcm.rate ? static_cast<uint64_t>(static_cast<double>(frames) / pcm.rate * 1000.0) : 0;
        bool started = false;
        const std::string perr = g_ptt.hold(ptt.keep, ptt.mute, soundMs + static_cast<uint64_t>(ptt.lead + ptt.tail), started);
        if (!perr.empty()) { setLast("error: PTT " + perr); return; }
        else if (started && ptt.lead > 0) Sleep(static_cast<DWORD>(ptt.lead));
        if (perr.empty() && ptt.mute && g_ptt.muteFailed()) pttNote = " ptt-error=the microphone mute needs a writable mix.bin (run apo\\install.ps1 -MicGate as administrator)";
    }

    if (generation != g_generation) return;
    const int slot = writeSlot(pcm, gain, err);
    if (slot < 0) {
        g_ptt.release();
        setLast("error: " + err);
        return;
    }
    setLast("played, slot " + std::to_string(slot) + ", " + std::to_string(pcm.mono.size()) + " samples" + pttNote);
    playback.unlock();
    {
        const Config cfg = getConfig();
        if (cfg.monitor) sba::monitor::play(pcm.mono, pcm.rate, ownVolume * cfg.monitorVolume);   // returns when it is over
    }
}

std::vector<std::string> splitTabs(const std::string& text) {
    std::vector<std::string> parts;
    size_t from = 0;
    for (;;) {
        const size_t tab = text.find('\t', from);
        if (tab == std::string::npos) { parts.push_back(text.substr(from)); break; }
        parts.push_back(text.substr(from, tab - from));
        from = tab + 1;
    }
    return parts;
}

int clampInt(const std::string& s, int lo, int hi, int fallback) {
    if (s.empty()) return fallback;
    const long v = std::strtol(s.c_str(), nullptr, 10);
    return v < lo ? lo : (v > hi ? hi : static_cast<int>(v));
}

std::wstring widen(const std::string& s) {
    if (s.empty()) return L"";
    const int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0);
    std::wstring w(static_cast<size_t>(n), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), &w[0], n);
    return w;
}

float clampFloat(const std::string& s, float lo, float hi, float fallback) {
    if (s.empty()) return fallback;
    const float v = static_cast<float>(std::atof(s.c_str()));
    return v < lo ? lo : (v > hi ? hi : v);
}

bool parseVks(const std::string& text, std::vector<int>& out) {
    size_t i = 0;
    while (i < text.size()) {
        while (i < text.size() && text[i] == ' ') ++i;
        if (i >= text.size()) break;
        char* end = nullptr;
        const long v = std::strtol(text.c_str() + i, &end, 10);
        if (end == text.c_str() + i || v < 1 || v > 254) return false;
        out.push_back(static_cast<int>(v));
        i = static_cast<size_t>(end - text.c_str());
    }
    return true;
}

// a hotkey went off: play that sound with the settings the plugin pushed
void onHotkey(const std::string& soundId, float ownVolume) {
    const Config cfg = getConfig();
    float gain = ownVolume * cfg.volume;
    if (gain > 1.0f) gain = 1.0f;
    std::wstring url = L"https://cdn.discordapp.com/soundboard-sounds/" + widen(soundId);
    try { std::thread(playWorker, g_generation.load(), std::move(url), gain, cfg.ptt, ownVolume).detach(); } catch (...) { setLast("error: could not start (hotkey)"); }
}

}  // namespace

extern "C" {

__declspec(dllexport) int sunbird_native_init(const void*) {
    g_ptt.setMuteWriter(writeMuteDeadline);
    g_hotkeys.setTrigger(onHotkey);
    startWatcher();
    return 0;
}

__declspec(dllexport) void sba_stop(const uint8_t*, size_t, Reply, void*);

__declspec(dllexport) void sunbird_native_unload(void) {
    g_hotkeys.shutdown();
    sba_stop(nullptr, 0, nullptr, nullptr);
    g_ptt.shutdown();   // lets go of the key, ends the mic mute and removes the keyboard hook
    stopWatcher();
    std::lock_guard<std::mutex> lock(g_mutex);
    g_file.close();
}

// arg: "<gain 0..1>\t<https url>[\t<ptt 0|1>\t<keep 0|1>\t<mute 0|1>\t<lead ms>\t<tail ms>]".
// Answers at once, the work runs on its own thread.
__declspec(dllexport) void sba_play(const uint8_t* arg, size_t len, Reply reply, void* slot) {
    const std::string text(reinterpret_cast<const char*>(arg), len);
    const std::vector<std::string> parts = splitTabs(text);
    if (parts.size() < 2) { say(reply, slot, "error: bad argument"); return; }
    float gain = static_cast<float>(std::atof(parts[0].c_str()));
    if (!(gain >= 0.0f)) gain = 0.0f;
    if (gain > 1.0f) gain = 1.0f;
    std::wstring url = widen(parts[1]);
    if (url.rfind(L"https://", 0) != 0) { say(reply, slot, "error: only https urls"); return; }

    PttOpts ptt;
    if (parts.size() >= 7) {
        ptt.on = parts[2] == "1";
        ptt.keep = parts[3] != "0";
        ptt.mute = parts[4] == "1";
        ptt.lead = clampInt(parts[5], 0, 1000, 100);
        ptt.tail = clampInt(parts[6], 0, 2000, 150);
    }
    const float own = parts.size() >= 8 ? clampFloat(parts[7], 0.0f, 1.0f, gain) : gain;
    setLast("loading");
    try { std::thread(playWorker, g_generation.load(), std::move(url), gain, ptt, own).detach(); } catch (...) { say(reply, slot, "error: could not start"); return; }
    say(reply, slot, "ok");
}

// Independent APO probe: a quiet 0.5 s tone with short fades, no network or PTT.
__declspec(dllexport) void sba_tone(const uint8_t*, size_t, Reply reply, void* slot) {
    Pcm pcm;
    pcm.rate = 48000;
    for (int i = 0; i < 24000; ++i) {
        const float fade = std::min({i, 23999 - i, 480}) / 480.0f;
        pcm.mono.push_back(fade * std::sin(6.2831853f * 650 * i / pcm.rate));
    }
    std::string err;
    const int index = writeSlot(pcm, 0.12f, err);
    say(reply, slot, index < 0 ? "error: " + err : "mono 48000 slot=" + std::to_string(index));
}

// arg: virtual-key codes separated by spaces, modifiers first ("162 160 80"). Empty = no key.
__declspec(dllexport) void sba_ptt_spec(const uint8_t* arg, size_t len, Reply reply, void* slot) {
    std::vector<int> vks;
    const std::string text(reinterpret_cast<const char*>(arg), len);
    size_t i = 0;
    while (i < text.size()) {
        while (i < text.size() && text[i] == ' ') ++i;
        if (i >= text.size()) break;
        char* end = nullptr;
        const long v = std::strtol(text.c_str() + i, &end, 10);
        if (end == text.c_str() + i || v < 1 || v > 254) { say(reply, slot, "error: bad key code"); return; }
        vks.push_back(static_cast<int>(v));
        i = static_cast<size_t>(end - text.c_str());
    }
    // Finish ownership using the old key and cancel pending downloads before
    // replacing the hook. Otherwise the old key could remain pressed.
    ++g_generation;
    std::lock_guard<std::mutex> playback(g_playback);
    if (g_ptt.hasSpec()) g_ptt.shutdown();
    const std::string err = g_ptt.setSpec(vks);
    say(reply, slot, err.empty() ? "ok" : "error: " + err);
}

// Reinstalls the keyboard hook (call it after joining a call, so it sits in front of Discord's own hook).
__declspec(dllexport) void sba_ptt_rehook(const uint8_t*, size_t, Reply reply, void* slot) {
    const std::string err = g_ptt.rehook();
    say(reply, slot, err.empty() ? "ok" : "error: " + err);
}

// arg: virtual-key code of the key Discord listens to ("remap mode", see ptt.h), or "" / "0" = off.
// Needs sba_ptt_spec with one plain key first.
__declspec(dllexport) void sba_ptt_remap(const uint8_t* arg, size_t len, Reply reply, void* slot) {
    const std::string text(reinterpret_cast<const char*>(arg), len);
    const long v = text.empty() ? 0 : std::strtol(text.c_str(), nullptr, 10);
    if (v < 0 || v > 254) { say(reply, slot, "error: bad key code"); return; }
    const std::string err = g_ptt.setRemap(static_cast<int>(v));
    say(reply, slot, err.empty() ? "ok" : "error: " + err);
}

// arg: "<keep 0|1>\t<mute 0|1>\t<ms>": holds the key for ms (used by the test button).
__declspec(dllexport) void sba_ptt_hold(const uint8_t* arg, size_t len, Reply reply, void* slot) {
    const std::vector<std::string> parts = splitTabs(std::string(reinterpret_cast<const char*>(arg), len));
    if (parts.size() < 3) { say(reply, slot, "error: bad argument"); return; }
    bool started = false;
    const std::string err = g_ptt.hold(parts[0] != "0", parts[1] == "1", static_cast<uint64_t>(clampInt(parts[2], 0, 70000, 2000)), started);
    if (!err.empty()) { say(reply, slot, "error: " + err); return; }
    if (parts[1] == "1" && g_ptt.muteFailed()) { say(reply, slot, "ok nomute"); return; }
    say(reply, slot, "ok");
}

__declspec(dllexport) void sba_ptt_release(const uint8_t*, size_t, Reply reply, void* slot) {
    g_ptt.release();
    say(reply, slot, "ok");
}

// "ok mixer=<0|1> rate=<hz> hook=.. held=.. phys=.. hotkeys=<n> last=<text>" or "error: <text>". Never waits long.
__declspec(dllexport) void sba_status(const uint8_t*, size_t, Reply reply, void* slot) {
    startWatcher();
    // right after the watcher started it has not seen a heartbeat change yet
    const uint64_t since = GetTickCount64() - g_watchStarted.load();
    if (since < 300) Sleep(static_cast<DWORD>(300 - since));
    uint32_t rate = 0;
    std::string last;
    {
        std::lock_guard<std::mutex> lock(g_mutex);
        if (!g_file.view && !g_file.open()) { say(reply, slot, "error: mix.bin not found. Run apo\\install.ps1 as administrator."); return; }
        rate = reinterpret_cast<uint32_t*>(g_file.view)[2];
        last = g_last;
    }
    const uint64_t beat = g_lastBeat.load();
    const bool alive = beat != 0 && GetTickCount64() - beat < 700;
    say(reply, slot, std::string("ok mixer=") + (alive ? "1" : "0") + " rate=" + std::to_string(rate) +
                     " keys=" + g_ptt.diag() + " remap=" + (g_ptt.remapping() ? "1" : "0") + " hook=" + (g_ptt.hookRunning() ? "1" : "0") + " held=" + (g_ptt.holding() ? "1" : "0") +
                     " phys=" + (g_ptt.physical() ? "1" : "0") + " hotkeys=" + std::to_string(g_hotkeys.count()) + " last=" + last);
}

// arg: lines "<key>\t<value>". Keys: volume (0..100), monitor (0|1), monitorVolume (0..100),
// ptt (0|1), pttKeep (0|1), pttMute (0|1), pttLead (ms), pttTail (ms). Used by hotkeys; sba_play brings its own.
__declspec(dllexport) void sba_config(const uint8_t* arg, size_t len, Reply reply, void* slot) {
    const std::string text(reinterpret_cast<const char*>(arg), len);
    Config next = getConfig();
    size_t from = 0;
    while (from <= text.size()) {
        size_t nl = text.find('\n', from);
        if (nl == std::string::npos) nl = text.size();
        std::string line = text.substr(from, nl - from);
        from = nl + 1;
        if (!line.empty() && line.back() == '\r') line.pop_back();
        const size_t tab = line.find('\t');
        if (tab == std::string::npos) continue;
        const std::string key = line.substr(0, tab), val = line.substr(tab + 1);
        if (key == "volume") next.volume = clampFloat(val, 0.0f, 100.0f, 80.0f) / 100.0f;
        else if (key == "monitor") next.monitor = val == "1";
        else if (key == "monitorVolume") next.monitorVolume = clampFloat(val, 0.0f, 100.0f, 50.0f) / 100.0f;
        else if (key == "ptt") next.ptt.on = val == "1";
        else if (key == "pttKeep") next.ptt.keep = val != "0";
        else if (key == "pttMute") next.ptt.mute = val == "1";
        else if (key == "pttLead") next.ptt.lead = clampInt(val, 0, 1000, 100);
        else if (key == "pttTail") next.ptt.tail = clampInt(val, 0, 2000, 150);
    }
    {
        std::lock_guard<std::mutex> lock(g_mutex);
        g_cfg = next;
    }
    say(reply, slot, "ok");
}

// arg: lines "<virtual-key codes>\t<sound id>\t<own volume 0..1>", modifiers first. Replaces all hotkeys.
// Answer: "ok registered=<n> failed=<line index,...>" (indexes count the valid lines from 0).
__declspec(dllexport) void sba_hotkeys(const uint8_t* arg, size_t len, Reply reply, void* slot) {
    const std::string text(reinterpret_cast<const char*>(arg), len);
    std::vector<sba::hotkeys::Entry> entries;
    size_t from = 0;
    while (from <= text.size()) {
        size_t nl = text.find('\n', from);
        if (nl == std::string::npos) nl = text.size();
        std::string line = text.substr(from, nl - from);
        from = nl + 1;
        if (!line.empty() && line.back() == '\r') line.pop_back();
        if (line.empty()) continue;
        const std::vector<std::string> p = splitTabs(line);
        if (p.size() < 2) { say(reply, slot, "error: bad hotkey line"); return; }
        sba::hotkeys::Entry e;
        if (!parseVks(p[0], e.vks) || e.vks.empty()) { say(reply, slot, "error: bad key code"); return; }
        e.soundId = p[1];
        if (e.soundId.empty() || e.soundId.size() > 24 || e.soundId.find_first_not_of("0123456789") != std::string::npos) { say(reply, slot, "error: bad sound id"); return; }
        e.ownVolume = p.size() >= 3 ? clampFloat(p[2], 0.0f, 1.0f, 1.0f) : 1.0f;
        entries.push_back(std::move(e));
        if (entries.size() > 64) { say(reply, slot, "error: too many hotkeys"); return; }
    }
    std::vector<int> failed;
    const std::string err = g_hotkeys.set(entries, failed);
    if (!err.empty()) { say(reply, slot, "error: " + err); return; }
    std::string out = "ok registered=" + std::to_string(entries.size() - failed.size()) + " failed=";
    for (size_t i = 0; i < failed.size(); ++i) out += (i ? "," : "") + std::to_string(failed[i]);
    say(reply, slot, out);
}

__declspec(dllexport) void sba_stop(const uint8_t*, size_t, Reply reply, void* slot) {
    ++g_generation;
    std::lock_guard<std::mutex> playback(g_playback);
    g_ptt.release();
    sba::monitor::stopAll();
    std::lock_guard<std::mutex> lock(g_mutex);
    if (g_file.view && g_file.writable) {
        for (int i = 0; i < sba::kSlots; ++i) {
            if (!g_slotEndsAt[i]) continue;
            reinterpret_cast<std::atomic<uint32_t>*>(g_file.view + sba::kGlobalHeader + static_cast<size_t>(i) * sba::kSlotSize)->store(0);
            g_slotEndsAt[i] = 0;
        }
    }
    say(reply, slot, "ok");
}

}  // extern "C"
