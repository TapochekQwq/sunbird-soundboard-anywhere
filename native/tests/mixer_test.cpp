#include "../mixer_core.h"
#include <cassert>
#include <vector>

int main() {
    std::vector<uint8_t> file(sba::kFileSize);
    auto* base = file.data();
    sba::Mixer mixer;
    mixer.setBase(base, true);
    sba::Gate gate;
    gate.setBase(base);
    float mic[512], result[512];
    for (float& sample : mic) sample = 0.25f;
    auto* deadline = reinterpret_cast<std::atomic<uint64_t>*>(base + 24);
    deadline->store(1400);
    gate.process(mic, result, 512, 1000);
    assert(gate.muted());
    auto* slot = base + 4096;
    const uint32_t header[] = {0, 1024, 48000};
    std::memcpy(slot, header, sizeof(header));
    float half = 0.5f;
    std::memcpy(slot + 12, &half, 4);
    for (int i = 0; i < 1024; ++i) std::memcpy(slot + 64 + i * 4, &half, 4);
    mixer.process(result, result, 512);
    assert(result[511] == 0);
    reinterpret_cast<std::atomic<uint32_t>*>(slot)->store(1);
    mixer.process(result, result, 512);
    assert(result[511] == 0.25f);
    gate.process(mic, result, 512, 1401);
    assert(result[511] == mic[511]);
    mixer.process(result, result, 512);
    assert(result[500] == 0.5f);
}
