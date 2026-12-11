# Cross-compile on Linux/MSYS2: needs mingw-w64 (g++-mingw-w64-x86-64)
CXX = x86_64-w64-mingw32-g++
FLAGS = -std=c++17 -O2 -Wall -Wextra -shared -static -static-libgcc -static-libstdc++ -s

all: SoundboardMixer.dll SoundboardGate.dll

SoundboardMixer.dll: SoundboardMixer.cpp mixer_core.h shared_file.h vst2_min.h
	$(CXX) $(FLAGS) -o $@ SoundboardMixer.cpp

SoundboardGate.dll: SoundboardGate.cpp mixer_core.h shared_file.h vst2_min.h
	$(CXX) $(FLAGS) -o $@ SoundboardGate.cpp
