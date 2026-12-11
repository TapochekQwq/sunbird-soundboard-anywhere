@echo off
rem Visual Studio x64 Native Tools prompt. Static runtime: the DLLs only need KERNEL32.
cl /nologo /LD /O2 /EHsc /std:c++17 /MT SoundboardMixer.cpp /FeSoundboardMixer.dll /link /MACHINE:X64
cl /nologo /LD /O2 /EHsc /std:c++17 /MT SoundboardGate.cpp /FeSoundboardGate.dll /link /MACHINE:X64
