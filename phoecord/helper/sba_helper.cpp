// SoundboardAnywhere helper for PhoeCord (Windows). A PhoeCord plugin is a WASM sandbox without files, audio or
// keyboard access, so this small background program does that part. It runs the same code as sba_native.dll
// (decode, Equalizer APO mix.bin, push-to-talk, hotkeys, monitor) and takes its orders from the plugin, which
// appends one line per order to <PhoeCord data>\plugins\soundboard_anywhere\commands.log (Host::append_data).
//
// Line format: "<command>\t<argument>", a newline inside an argument is written as byte 0x1E.
// Commands: play, stop, config, hotkeys, ptt_spec, ptt_remap, ptt_hold, ptt_release, ptt_rehook
// (the arguments are those of the sba_* exports in native/sba_native.cpp).
// SPDX-License-Identifier: GPL-3.0-or-later
#include "../../native/sba_native.cpp"

#include <shellapi.h>

#include <filesystem>
#include <fstream>
#include <map>

namespace fs = std::filesystem;

namespace {

constexpr UINT kTrayMsg = WM_USER + 1;
constexpr UINT_PTR kTimer = 1;
constexpr wchar_t kRunKey[] = L"Software\\Microsoft\\Windows\\CurrentVersion\\Run";
constexpr wchar_t kRunName[] = L"SoundboardAnywhereHelper";

fs::path g_dir;                 // the plugin's data folder
std::mutex g_dirMutex;
std::atomic<bool> g_quit{false};
HWND g_hwnd = nullptr;
NOTIFYICONDATAW g_nid{};

using NativeFn = void (*)(const uint8_t*, size_t, Reply, void*);

struct Cmd { const char* name; NativeFn fn; bool state; };
const Cmd kCmds[] = {
    {"play", sba_play, false},           {"stop", sba_stop, false},
    {"config", sba_config, true},        {"hotkeys", sba_hotkeys, true},
    {"ptt_spec", sba_ptt_spec, true},    {"ptt_remap", sba_ptt_remap, true},
    {"ptt_hold", sba_ptt_hold, false},   {"ptt_release", sba_ptt_release, false},
    {"ptt_rehook", sba_ptt_rehook, false},
};

fs::path getDir() {
    std::lock_guard<std::mutex> lock(g_dirMutex);
    return g_dir;
}

void logLine(const std::string& text) {
    const fs::path dir = getDir();
    if (dir.empty()) return;
    try {
        const fs::path log = dir / "helper.log";
        std::error_code ec;
        if (fs::exists(log, ec) && fs::file_size(log, ec) > 256 * 1024) fs::remove(log, ec);
        SYSTEMTIME t;
        GetLocalTime(&t);
        char stamp[32];
        std::snprintf(stamp, sizeof stamp, "%02d:%02d:%02d ", t.wHour, t.wMinute, t.wSecond);
        std::ofstream out(log, std::ios::app | std::ios::binary);
        out << stamp << text << "\n";
    } catch (...) {
    }
}

std::string callNative(NativeFn fn, const std::string& arg) {
    std::string out;
    fn(reinterpret_cast<const uint8_t*>(arg.data()), arg.size(),
       [](void* slot, const uint8_t* bytes, size_t len) { static_cast<std::string*>(slot)->assign(reinterpret_cast<const char*>(bytes), len); },
       &out);
    return out;
}

const Cmd* findCmd(const std::string& name) {
    for (const Cmd& c : kCmds) if (name == c.name) return &c;
    return nullptr;
}

// state commands: the last line of each is kept, so a restart (or a compaction of the log) loses nothing
std::map<std::string, std::string> g_state;
std::vector<std::string> g_stateOrder;

void remember(const std::string& name, const std::string& line) {
    for (size_t i = 0; i < g_stateOrder.size(); ++i) {
        if (g_stateOrder[i] == name) { g_stateOrder.erase(g_stateOrder.begin() + static_cast<long>(i)); break; }
    }
    g_stateOrder.push_back(name);
    g_state[name] = line;
}

void process(std::string line, bool replay) {
    if (!line.empty() && line.back() == '\r') line.pop_back();
    if (line.empty()) return;
    const size_t tab = line.find('\t');
    const std::string name = line.substr(0, tab);
    std::string arg = tab == std::string::npos ? "" : line.substr(tab + 1);
    for (char& c : arg) if (c == '\x1e') c = '\n';
    const Cmd* cmd = findCmd(name);
    if (!cmd) { logLine("unknown command: " + name); return; }
    if (cmd->state) remember(name, line);
    else if (replay) return;   // an old play or stop is history
    const std::string answer = callNative(cmd->fn, arg);
    if (cmd->state || answer != "ok") logLine(name + " -> " + answer);
}

fs::path findDir() {
    const wchar_t* roots[] = {L"LOCALAPPDATA", L"APPDATA", L"USERPROFILE"};
    for (const wchar_t* var : roots) {
        wchar_t buf[MAX_PATH * 2];
        const DWORD n = GetEnvironmentVariableW(var, buf, MAX_PATH * 2);
        if (n == 0 || n >= MAX_PATH * 2) continue;
        std::error_code ec;
        for (const wchar_t* sub : {L"PhoeCord", L"phoecord", L"Phoecord"}) {
            const fs::path base = fs::path(buf) / sub;
            if (!fs::is_directory(base, ec)) continue;
            fs::recursive_directory_iterator it(base, fs::directory_options::skip_permission_denied, ec), end;
            for (; !ec && it != end; it.increment(ec)) {
                if (it.depth() > 5) { it.disable_recursion_pending(); continue; }
                if (it->is_directory(ec) && it->path().filename() == "soundboard_anywhere" && it->path().parent_path().filename() == "plugins")
                    return it->path();
            }
        }
    }
    return {};
}

std::string readAll(HANDLE h, uint64_t from, uint64_t to) {
    std::string data;
    if (to <= from) return data;
    data.resize(static_cast<size_t>(to - from));
    LARGE_INTEGER pos;
    pos.QuadPart = static_cast<LONGLONG>(from);
    SetFilePointerEx(h, pos, nullptr, FILE_BEGIN);
    size_t got = 0;
    while (got < data.size()) {
        DWORD n = 0;
        if (!ReadFile(h, &data[got], static_cast<DWORD>(data.size() - got), &n, nullptr) || n == 0) break;
        got += n;
    }
    data.resize(got);
    return data;
}

void compact(const fs::path& file) {
    try {
        std::ofstream out(file, std::ios::trunc | std::ios::binary);
        for (const std::string& name : g_stateOrder) out << g_state[name] << "\n";
    } catch (...) {
    }
}

void tailMain() {
    HANDLE h = INVALID_HANDLE_VALUE;
    uint64_t off = 0;
    std::string partial;
    while (!g_quit.load()) {
        if (getDir().empty()) {
            const fs::path found = findDir();
            if (found.empty()) { Sleep(2000); continue; }
            { std::lock_guard<std::mutex> lock(g_dirMutex); g_dir = found; }
            logLine("data folder: " + found.string());
        }
        const fs::path file = getDir() / "commands.log";
        if (h == INVALID_HANDLE_VALUE) {
            h = CreateFileW(file.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
                            FILE_ATTRIBUTE_NORMAL, nullptr);
            if (h == INVALID_HANDLE_VALUE) { Sleep(300); continue; }
            LARGE_INTEGER size{};
            GetFileSizeEx(h, &size);
            const std::string old = readAll(h, 0, static_cast<uint64_t>(size.QuadPart));
            size_t start = 0;
            for (size_t nl; (nl = old.find('\n', start)) != std::string::npos; start = nl + 1) process(old.substr(start, nl - start), true);
            off = start;   // an unfinished last line is picked up below
            partial.clear();
        }
        LARGE_INTEGER size{};
        if (!GetFileSizeEx(h, &size)) { CloseHandle(h); h = INVALID_HANDLE_VALUE; Sleep(300); continue; }
        const uint64_t end = static_cast<uint64_t>(size.QuadPart);
        if (end < off) off = 0;   // somebody emptied the file
        if (end > off) {
            std::string chunk = readAll(h, off, end);
            off += chunk.size();
            chunk = partial + chunk;
            partial.clear();
            size_t start = 0;
            for (size_t nl; (nl = chunk.find('\n', start)) != std::string::npos; start = nl + 1) process(chunk.substr(start, nl - start), false);
            partial = chunk.substr(start);
        } else if (end > 128 * 1024 && partial.empty()) {
            CloseHandle(h);
            h = INVALID_HANDLE_VALUE;
            compact(file);
            continue;
        }
        Sleep(40);
    }
    if (h != INVALID_HANDLE_VALUE) CloseHandle(h);
}

// ---- tray ----

bool autostartOn() {
    HKEY key;
    if (RegOpenKeyExW(HKEY_CURRENT_USER, kRunKey, 0, KEY_QUERY_VALUE, &key) != ERROR_SUCCESS) return false;
    const bool on = RegQueryValueExW(key, kRunName, nullptr, nullptr, nullptr, nullptr) == ERROR_SUCCESS;
    RegCloseKey(key);
    return on;
}

void setAutostart(bool on) {
    HKEY key;
    if (RegOpenKeyExW(HKEY_CURRENT_USER, kRunKey, 0, KEY_SET_VALUE, &key) != ERROR_SUCCESS) return;
    if (on) {
        wchar_t exe[MAX_PATH];
        GetModuleFileNameW(nullptr, exe, MAX_PATH);
        const std::wstring value = L"\"" + std::wstring(exe) + L"\"";
        RegSetValueExW(key, kRunName, 0, REG_SZ, reinterpret_cast<const BYTE*>(value.c_str()), static_cast<DWORD>((value.size() + 1) * sizeof(wchar_t)));
    } else {
        RegDeleteValueW(key, kRunName);
    }
    RegCloseKey(key);
}

void balloon(const std::string& text) {
    NOTIFYICONDATAW n = g_nid;
    n.uFlags = NIF_INFO;
    n.dwInfoFlags = NIIF_WARNING;
    wcsncpy(n.szInfoTitle, L"SoundboardAnywhere", 63);
    const std::wstring w = widen(text);
    wcsncpy(n.szInfo, w.c_str(), 255);
    n.szInfo[255] = 0;
    Shell_NotifyIconW(NIM_MODIFY, &n);
}

void setTip(const std::wstring& tip) {
    NOTIFYICONDATAW n = g_nid;
    n.uFlags = NIF_TIP;
    wcsncpy(n.szTip, tip.c_str(), 127);
    n.szTip[127] = 0;
    Shell_NotifyIconW(NIM_MODIFY, &n);
}

std::string g_lastShown;
std::wstring g_tip;

void onTimer() {
    std::string last;
    {
        std::lock_guard<std::mutex> lock(g_mutex);
        last = g_last;
    }
    if (last != g_lastShown) {
        g_lastShown = last;
        if (last.rfind("error", 0) == 0) { logLine(last); balloon(last.substr(last.find(' ') == std::string::npos ? 0 : last.find(' ') + 1)); }
        else if (last.find("ptt-error=") != std::string::npos) { logLine(last); balloon("push-to-talk: " + last.substr(last.find("ptt-error=") + 10)); }
    }
    const uint64_t beat = g_lastBeat.load();
    const bool alive = beat != 0 && GetTickCount64() - beat < 700;
    const std::wstring tip = std::wstring(L"SoundboardAnywhere: mixer ") + (alive ? L"running" : L"idle (opens with the microphone)");
    if (tip != g_tip) { g_tip = tip; setTip(tip); }
}

LRESULT CALLBACK wndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    switch (msg) {
        case WM_TIMER:
            if (wp == kTimer) onTimer();
            return 0;
        case kTrayMsg:
            if (lp == WM_RBUTTONUP || lp == WM_LBUTTONUP) {
                HMENU menu = CreatePopupMenu();
                AppendMenuW(menu, MF_STRING, 1, L"Open the log folder");
                AppendMenuW(menu, MF_STRING, 4, L"Test push-to-talk (2 s)");
                AppendMenuW(menu, MF_STRING | (autostartOn() ? MF_CHECKED : 0), 2, L"Start with Windows");
                AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
                AppendMenuW(menu, MF_STRING, 3, L"Quit");
                POINT p;
                GetCursorPos(&p);
                SetForegroundWindow(hwnd);
                const int pick = TrackPopupMenu(menu, TPM_RETURNCMD | TPM_RIGHTBUTTON, p.x, p.y, 0, hwnd, nullptr);
                DestroyMenu(menu);
                if (pick == 1) { const fs::path d = getDir(); if (!d.empty()) ShellExecuteW(nullptr, L"open", d.c_str(), nullptr, nullptr, SW_SHOWNORMAL); }
                else if (pick == 2) setAutostart(!autostartOn());
                else if (pick == 4) {
                    const std::string answer = callNative(sba_ptt_hold, "1\t0\t2000");
                    balloon(answer == "ok" || answer.rfind("ok", 0) == 0 ? "Holding push-to-talk for 2 s. Your speaking indicator should light up."
                                                                       : "Push-to-talk: " + answer + " (set ptt = true and ptt_key in config.toml)");
                }
                else if (pick == 3) DestroyWindow(hwnd);
            }
            return 0;
        case WM_DESTROY:
            PostQuitMessage(0);
            return 0;
    }
    return DefWindowProcW(hwnd, msg, wp, lp);
}

}  // namespace

int WINAPI WinMain(HINSTANCE inst, HINSTANCE, LPSTR, int) {
    HANDLE once = CreateMutexW(nullptr, TRUE, L"Local\\SoundboardAnywhereHelper");
    if (GetLastError() == ERROR_ALREADY_EXISTS) return 0;

    int argc = 0;
    wchar_t** argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    for (int i = 1; argv && i + 1 < argc; ++i) {
        if (std::wstring(argv[i]) == L"--dir") g_dir = argv[i + 1];
    }
    if (g_dir.empty()) {
        wchar_t env[MAX_PATH];
        if (GetEnvironmentVariableW(L"SBA_DIR", env, MAX_PATH) > 0) g_dir = env;
    }

    sunbird_native_init(nullptr);
    std::thread tail(tailMain);

    WNDCLASSW wc{};
    wc.lpfnWndProc = wndProc;
    wc.hInstance = inst;
    wc.lpszClassName = L"SoundboardAnywhereHelperWnd";
    RegisterClassW(&wc);
    g_hwnd = CreateWindowExW(0, wc.lpszClassName, L"SoundboardAnywhereHelper", 0, 0, 0, 0, 0, nullptr, nullptr, inst, nullptr);
    g_nid.cbSize = sizeof g_nid;
    g_nid.hWnd = g_hwnd;
    g_nid.uID = 1;
    g_nid.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP;
    g_nid.uCallbackMessage = kTrayMsg;
    g_nid.hIcon = LoadIcon(nullptr, IDI_APPLICATION);
    wcsncpy(g_nid.szTip, L"SoundboardAnywhere helper", 127);
    Shell_NotifyIconW(NIM_ADD, &g_nid);
    SetTimer(g_hwnd, kTimer, 400, nullptr);

    MSG msg;
    while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }

    g_quit = true;
    Shell_NotifyIconW(NIM_DELETE, &g_nid);
    if (tail.joinable()) tail.join();
    sunbird_native_unload();   // lets go of push-to-talk, removes hooks and hotkeys
    if (once) CloseHandle(once);
    return 0;
}
