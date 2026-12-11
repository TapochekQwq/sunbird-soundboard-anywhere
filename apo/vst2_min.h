// Minimal VST 2.x ABI definitions, written from the public binary interface
// (no Steinberg SDK code or headers). Only what a simple effect needs.
#pragma once
#include <stdint.h>

#if defined(_WIN32)
#define VST_EXPORT extern "C" __declspec(dllexport)
#else
#define VST_EXPORT extern "C" __attribute__((visibility("default")))
#endif

namespace vst2 {

constexpr int32_t kEffectMagic = 0x56737450;  // 'VstP'

enum Opcode : int32_t {
    effOpen = 0, effClose = 1, effSetProgram = 2, effGetProgram = 3,
    effSetProgramName = 4, effGetProgramName = 5,
    effGetParamLabel = 6, effGetParamDisplay = 7, effGetParamName = 8,
    effSetSampleRate = 10, effSetBlockSize = 11, effMainsChanged = 12,
    effGetEffectName = 45, effGetVendorString = 47, effGetProductString = 48,
    effGetVendorVersion = 49, effCanDo = 51, effGetVstVersion = 58,
    effGetPlugCategory = 35, effStartProcess = 71, effStopProcess = 72,
};

enum Flags : int32_t { effFlagsCanReplacing = 1 << 4 };
enum HostOpcode : int32_t { audioMasterVersion = 1 };

struct AEffect;
typedef intptr_t (*HostCallback)(AEffect*, int32_t opcode, int32_t index, intptr_t value, void* ptr, float opt);
typedef intptr_t (*DispatcherProc)(AEffect*, int32_t opcode, int32_t index, intptr_t value, void* ptr, float opt);
typedef void (*ProcessProc)(AEffect*, float** inputs, float** outputs, int32_t sampleFrames);
typedef void (*SetParameterProc)(AEffect*, int32_t index, float parameter);
typedef float (*GetParameterProc)(AEffect*, int32_t index);

struct AEffect {
    int32_t magic;
    DispatcherProc dispatcher;
    ProcessProc process;  // deprecated accumulating process
    SetParameterProc setParameter;
    GetParameterProc getParameter;
    int32_t numPrograms;
    int32_t numParams;
    int32_t numInputs;
    int32_t numOutputs;
    int32_t flags;
    intptr_t resvd1;
    intptr_t resvd2;
    int32_t initialDelay;
    int32_t realQualities;
    int32_t offQualities;
    float ioRatio;
    void* object;
    void* user;
    int32_t uniqueID;
    int32_t version;
    ProcessProc processReplacing;
    void* processDoubleReplacing;
    char future[56];
};

#include <stddef.h>
static_assert(sizeof(void*) != 8 || (sizeof(AEffect) == 192 && offsetof(AEffect, flags) == 56 && offsetof(AEffect, resvd1) == 64 &&
              offsetof(AEffect, object) == 96 && offsetof(AEffect, uniqueID) == 112 && offsetof(AEffect, processReplacing) == 120),
              "AEffect layout must match the VST2 ABI on x64");

}  // namespace vst2
