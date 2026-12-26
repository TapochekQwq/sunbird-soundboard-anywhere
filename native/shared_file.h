// Maps C:\ProgramData\SoundboardAnywhere\mix.bin. Used by both VST plugins.
#pragma once
#include "mixer_core.h"
#include <cstring>
#ifdef _WIN32
#include <windows.h>
#endif

namespace sba {

struct SharedFile {
    uint8_t* view = nullptr;
    bool writable = false;
#ifdef _WIN32
    HANDLE file = INVALID_HANDLE_VALUE;
    HANDLE mapping = nullptr;
#endif

    bool open() {
#ifdef _WIN32
        if (view) return true;
        wchar_t path[MAX_PATH];
        DWORD n = GetEnvironmentVariableW(L"SBA_MIX_FILE", path, MAX_PATH);
        if (n >= MAX_PATH) return false;
        if (!n) {
            n = GetEnvironmentVariableW(L"ProgramData", path, MAX_PATH);
            if (n == 0 || n >= MAX_PATH - 40) wcscpy_s(path, L"C:\\ProgramData");
            wcscat_s(path, L"\\SoundboardAnywhere\\mix.bin");
        }

        writable = true;
        file = CreateFileW(path, GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
        if (file == INVALID_HANDLE_VALUE) {
            // the audio service account may lack write access: read-only still plays sounds
            writable = false;
            file = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
        }
        if (file == INVALID_HANDLE_VALUE) return false;

        LARGE_INTEGER size{};
        if (!GetFileSizeEx(file, &size) || static_cast<size_t>(size.QuadPart) < kFileSize) { close(); return false; }
        mapping = CreateFileMappingW(file, nullptr, writable ? PAGE_READWRITE : PAGE_READONLY, 0, 0, nullptr);
        if (!mapping) { close(); return false; }
        view = static_cast<uint8_t*>(MapViewOfFile(mapping, writable ? FILE_MAP_WRITE : FILE_MAP_READ, 0, 0, kFileSize));
        if (!view) { close(); return false; }
        const auto* header = reinterpret_cast<const uint32_t*>(view);
        if (header[0] != kMagic || header[1] != kVersion) { close(); return false; }
        return true;
#else
        return false;
#endif
    }

    void close() {
#ifdef _WIN32
        if (view) UnmapViewOfFile(view);
        if (mapping) CloseHandle(mapping);
        if (file != INVALID_HANDLE_VALUE) CloseHandle(file);
        view = nullptr; mapping = nullptr; file = INVALID_HANDLE_VALUE;
#endif
        view = nullptr;
    }
};

}  // namespace sba
