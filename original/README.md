# SoundboardAnywhere: Soundpad-style mode (Equalizer APO)

How it works: Vencord plugin → `native.ts` writes the decoded sound into `C:\ProgramData\SoundboardAnywhere\mix.bin`
→ `SoundboardMixer.dll` (64-bit VST2 inside Equalizer APO, on your real mic) adds it to the mic signal in the
Windows audio engine → Discord just hears your normal microphone.

## Install
1. Install Equalizer APO, tick your real microphone in Configurator (Capture devices), reboot.
2. Copy `index.tsx` and `native.ts` into `src/userplugins/SoundboardAnywhere/`, rebuild Vencord, restart Discord.
3. Elevated PowerShell in `apo`: `.\install.ps1 -Device "<mic name as in Configurator>"` (add `-MicGate` for the optional mic mute).
4. Plugin settings → "Soundpad style". Discord input stays on the real microphone.
5. Discord Voice & Video: turn **Noise Suppression off** (Krisp treats sounds as noise) and Automatic Input Sensitivity off.

## Check before relying on it
- Equalizer APO on the mic: add `Preamp: -30 dB` for the mic's `Device:` block; if Discord's input meter drops, Discord receives the APO signal.
- The DLLs only run while the mic is open (you are in a voice channel or another app uses it). The plugin warns if it does not see the mixer.
- Mono mic: the DLL is a 1-in/1-out VST. Stereo mic: check in Configurator that both channels get sound.

Build the DLL yourself (recommended, the included one is an unsigned mingw build): `apo\build.bat` (MSVC) or `make` (mingw).

## Hotkeys (SoundboardHotkeys plugin)
Use the patched `soundboardHotkeys/index.tsx` from this package. While SoundboardAnywhere is running it plays the sound
(into the mic, with your PTT / monitor settings) and the hotkeys plugin skips Discord's own local playback and the REST
call. Without SoundboardAnywhere the hotkeys plugin behaves as before. Manual patch: see `getSoundboardAnywhere()` in it.

## Hearing yourself
"Play the sounds to yourself through Discord" is now OFF by default. Leave it off if you already hear your mic
(Windows "Listen to this device"), otherwise every sound plays twice.

## Push-to-talk (Discord desktop)
In PTT mode Discord only transmits while PTT is active, so while a sound plays the plugin holds PTT itself.
Set your Discord push-to-talk key in the plugin settings (`F13`, `Ctrl+Shift+P`, `Numpad0`, `0x75`; no mouse buttons).
Keyboard method (default when a key is set), done by a small helper started with the plugin (PowerShell + C#, Windows):
- It presses your PTT key for the sound and releases it afterwards. It tells its own key presses from yours and from other
  programs'. It only ever looks at the PTT key itself, nothing else you type.
- If you hold the key yourself, it never lets go of it: at the end of the sound nothing is released while you still hold it.
- If you release the key yourself while a sound plays, PTT stays held until the sound ends (setting "keep push-to-talk held").
  Your release is swallowed and replaced by the plugin's own release at the end.
- Optional "silence your microphone while a sound plays": the Equalizer APO plugin SoundboardGate.dll, placed before the mixer,
  mutes the mic while a sound plays unless you physically hold the PTT key. It unmutes the moment you press the key and mutes again
  when you let go while the sound still plays. Install it with `apo\install.ps1 -Device "..." -MicGate` (the DLL list order matters:
  gate first, mixer second). The mute is a lease renewed every 100 ms: if Discord or the plugin dies it ends by itself within 0.4 s,
  and without the file or on any error the gate passes audio through.
- Because the helper uses a keyboard hook, some antivirus tools may warn. It is started when you join a voice channel and stopped
  when you leave. If a hook is blocked you can use the "mode" method instead.
Mode method (no key needed): Discord is switched to Voice Activity for the sound and back to Push to Talk afterwards. Downside: a PTT
key you are holding stops working until you press it again. Only used when no key is set, or when selected.
Use "Test push-to-talk (2 s)" in the plugin settings first (it also exercises the mic mute if enabled): the speaking indicator must light
up, and releasing your own key during the test must not end it early.

## Hotkeys without a voice channel
Setting "Let soundboard hotkeys ... play sounds when you are not in a voice channel" (Equalizer APO mode only). The sound goes into your
microphone for any other app. By default no push-to-talk or mute handling happens when you are not in a call.
Setting "Also press the push-to-talk key ... NOT in a voice channel" changes that for the push-to-talk of other games/apps: the sound
presses your PTT key (keyboard method with a key set; never the Discord mode switch) exactly as in a call, including "keep held", lead/tail
time and the optional mic mute. The key helper then runs as long as the plugin is on, not only while you are in a call. The hotkeys plugin asks
SoundboardAnywhere before it shows "join a voice channel".

## Routing: Discord's soundboard or the microphone
Setting "When to redirect sounds through your microphone":
- Always (default, as before).
- Only when Discord's own soundboard cannot play the sound. Otherwise Discord's normal soundboard is used (it plays and
  sends the sound itself, so the "Play to yourself" and push-to-talk settings of this plugin do not apply to those sounds).
The check reads the real state, not the permission patches of this plugin. It redirects when:
- you have no Use Soundboard permission in the voice channel you are in,
- the sound is from another server and you have no Nitro (Nitro Basic does not count),
- the sound is from another server and your roles lack Use External Sounds there (the server does not allow it),
- you are in a stage channel, or anything could not be determined (redirecting always works).
"Show which route a sound took" shows a notification with the reason, to verify the rule.
Not detectable: a sound from a server that lost its soundboard slot (boost level). Use "Always" if you hit that.
The hotkeys plugin follows the same rule.
