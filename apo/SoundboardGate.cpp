// SoundboardGate: optional 64-bit VST2 effect for Equalizer APO.
// Silences the microphone while the Vencord plugin asks for it (a sound is playing and you are
// not physically holding push-to-talk). Put it BEFORE SoundboardMixer.dll in config.txt, so the
// sound that the mixer adds afterwards is not silenced.
// Fail-open: if the shared file is missing, unreadable or the lease expired, audio passes through.
#include "vst2_min.h"
#include "mixer_core.h"
#include "shared_file.h"

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <new>

#ifdef _WIN32
#include <windows.h>
#endif

using namespace vst2;

namespace {

uint64_t nowEpochMs() {
#ifdef _WIN32
    FILETIME ft;
    GetSystemTimeAsFileTime(&ft);
    const uint64_t t = (static_cast<uint64_t>(ft.dwHighDateTime) << 32) | ft.dwLowDateTime;  // 100 ns since 1601
    return (t - 116444736000000000ULL) / 10000ULL;
#else
    return 0;
#endif
}

struct Plugin {
    AEffect effect;
    HostCallback host = nullptr;
    sba::Gate gate;
    sba::SharedFile shared;
    float manual = 0.0f;  // parameter "Mute": above 0.5 the mic is silenced (handy to test the gate)
    int blocksSinceTry = 0;
    int retryBlocks = 100;

    void tryMap() {
        if (shared.view) return;
        if (shared.open()) gate.setBase(shared.view);
    }
    void unmap() {
        gate.setBase(nullptr);
        shared.close();
    }
};

Plugin* self(AEffect* e) { return static_cast<Plugin*>(e->object); }

void copyStr(void* dst, const char* src, size_t max) {
    char* d = static_cast<char*>(dst);
    std::strncpy(d, src, max - 1);
    d[max - 1] = 0;
}

intptr_t dispatcher(AEffect* e, int32_t opcode, int32_t index, intptr_t value, void* ptr, float opt) {
    (void)index;
    Plugin* p = self(e);
    switch (opcode) {
        case effOpen: p->tryMap(); return 0;
        case effClose: p->unmap(); delete p; return 0;
        case effSetSampleRate: p->gate.setSampleRate(static_cast<double>(opt)); return 0;
        case effMainsChanged: if (value) p->tryMap(); return 0;
        case effGetProgramName: copyStr(ptr, "Default", 24); return 0;
        case effGetParamName: copyStr(ptr, "Mute", 8); return 0;
        case effGetParamLabel: copyStr(ptr, "", 8); return 0;
        case effGetParamDisplay: copyStr(ptr, p->manual > 0.5f ? "on" : "off", 8); return 0;
        case effGetEffectName: copyStr(ptr, "SoundboardGate", 32); return 1;
        case effGetProductString: copyStr(ptr, "SoundboardGate", 32); return 1;
        case effGetVendorString: copyStr(ptr, "SoundboardAnywhere", 32); return 1;
        case effGetVendorVersion: return 1000;
        case effGetVstVersion: return 2400;
        case effGetPlugCategory: return 1;  // kPlugCategEffect
        case effCanDo:
            if (ptr && (!std::strcmp(static_cast<char*>(ptr), "1in1out") || !std::strcmp(static_cast<char*>(ptr), "plugAsChannelInsert"))) return 1;
            return 0;
        default: return 0;
    }
}

void processReplacing(AEffect* e, float** in, float** out, int32_t n) {
    Plugin* p = self(e);
    if (!p->shared.view && ++p->blocksSinceTry >= p->retryBlocks) {
        p->blocksSinceTry = 0;
        p->retryBlocks = 200;
        p->tryMap();
    }
    p->gate.setManualMute(p->manual > 0.5f);
    p->gate.process(in[0], out[0], n, nowEpochMs());
}

void processLegacy(AEffect* e, float** in, float** out, int32_t n) {
    Plugin* p = self(e);
    static thread_local float tmp[8192];
    int32_t done = 0;
    while (done < n) {
        const int32_t c = (n - done) > 8192 ? 8192 : (n - done);
        p->gate.setManualMute(p->manual > 0.5f);
        p->gate.process(in[0] + done, tmp, c, nowEpochMs());
        for (int32_t i = 0; i < c; ++i) out[0][done + i] += tmp[i];
        done += c;
    }
}

void setParameter(AEffect* e, int32_t index, float v) {
    if (index == 0) self(e)->manual = v;
}

float getParameter(AEffect* e, int32_t index) { return index == 0 ? self(e)->manual : 0.f; }

}  // namespace

static AEffect* createEffect(HostCallback host) {
    Plugin* p = new (std::nothrow) Plugin();
    if (!p) return nullptr;
    p->host = host;
    AEffect& e = p->effect;
    std::memset(&e, 0, sizeof e);
    e.magic = kEffectMagic;
    e.dispatcher = dispatcher;
    e.process = processLegacy;
    e.processReplacing = processReplacing;
    e.setParameter = setParameter;
    e.getParameter = getParameter;
    e.numPrograms = 1;
    e.numParams = 1;
    e.numInputs = 1;
    e.numOutputs = 1;
    e.flags = effFlagsCanReplacing;
    e.uniqueID = 0x53424754;  // 'SBGT'
    e.version = 1000;
    e.object = p;
    return &e;
}

VST_EXPORT AEffect* VSTPluginMain(HostCallback host) { return createEffect(host); }
