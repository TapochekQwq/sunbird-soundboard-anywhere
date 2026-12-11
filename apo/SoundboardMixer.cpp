// SoundboardMixer: 64-bit VST2 effect for Equalizer APO.
// Adds sounds from C:\ProgramData\SoundboardAnywhere\mix.bin to the microphone signal.
#include "vst2_min.h"
#include "mixer_core.h"
#include "shared_file.h"

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <new>

using namespace vst2;

namespace {

constexpr float kMaxGain = 2.0f;

struct Plugin {
    AEffect effect;
    HostCallback host = nullptr;
    sba::Mixer mixer;
    float gainParam = 0.5f;  // 0.5 -> x1.0, 1.0 -> x2.0
    int blocksSinceTry = 0;
    int retryBlocks = 100;
    sba::SharedFile shared;

    void applyGain() { mixer.setMasterGain(gainParam * kMaxGain); }

    void tryMap() {
        if (shared.view) return;
        if (shared.open()) mixer.setBase(shared.view, shared.writable);
    }

    void unmap() {
        mixer.setBase(nullptr, false);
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
    (void)index; (void)opt;
    Plugin* p = self(e);
    switch (opcode) {
        case effOpen: p->tryMap(); return 0;
        case effClose: p->unmap(); delete p; return 0;
        case effSetSampleRate: p->mixer.setSampleRate(static_cast<double>(opt)); return 0;
        case effMainsChanged: if (value) p->tryMap(); return 0;
        case effGetProgramName: copyStr(ptr, "Default", 24); return 0;
        case effGetParamName: copyStr(ptr, "Sounds", 8); return 0;
        case effGetParamLabel: copyStr(ptr, "x", 8); return 0;
        case effGetParamDisplay: {
            char buf[16];
            std::snprintf(buf, sizeof buf, "%.2f", p->gainParam * kMaxGain);
            copyStr(ptr, buf, 8);
            return 0;
        }
        case effGetEffectName: copyStr(ptr, "SoundboardMixer", 32); return 1;
        case effGetProductString: copyStr(ptr, "SoundboardMixer", 32); return 1;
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
    if (!p->mixer.hasBase() && ++p->blocksSinceTry >= p->retryBlocks) {
        p->blocksSinceTry = 0;
        p->retryBlocks = 200;
        p->tryMap();  // file did not exist yet (rare, only until installed)
    }
    p->mixer.process(in[0], out[0], n);
}

void processLegacy(AEffect* e, float** in, float** out, int32_t n) {
    // deprecated "accumulating" variant: add to the output buffer
    Plugin* p = self(e);
    static thread_local float tmp[8192];
    int32_t done = 0;
    while (done < n) {
        const int32_t c = (n - done) > 8192 ? 8192 : (n - done);
        p->mixer.process(in[0] + done, tmp, c);
        for (int32_t i = 0; i < c; ++i) out[0][done + i] += tmp[i];
        done += c;
    }
}

void setParameter(AEffect* e, int32_t index, float v) {
    if (index != 0) return;
    Plugin* p = self(e);
    p->gainParam = v < 0.f ? 0.f : (v > 1.f ? 1.f : v);
    p->applyGain();
}

float getParameter(AEffect* e, int32_t index) { return index == 0 ? self(e)->gainParam : 0.f; }

}  // namespace

static AEffect* createEffect(HostCallback host) {
    Plugin* p = new (std::nothrow) Plugin();
    if (!p) return nullptr;
    p->host = host;
    p->applyGain();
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
    e.uniqueID = 0x53424D58;  // 'SBMX'
    e.version = 1000;
    e.object = p;
    return &e;
}

VST_EXPORT AEffect* VSTPluginMain(HostCallback host) { return createEffect(host); }
