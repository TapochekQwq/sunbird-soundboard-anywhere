/*
 * SoundboardAnywhere, a Vencord userplugin
 * Plays soundboard sounds through your microphone, even without soundboard
 * permissions and with sounds from other servers. Works directly on
 * Vesktop/Web, and in the normal Discord desktop app either through a virtual
 * audio device (Elgato Wave Link, VB-CABLE or Voicemeeter) or, Soundpad style,
 * directly inside your real microphone via Equalizer APO + SoundboardMixer.dll
 * (Windows, see the apo folder).
 *
 * The web part is based on SoundboardPermissionsBypass by yash (GPL-3.0-or-later).
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import * as DataStore from "@api/DataStore";
import { definePluginSettings } from "@api/Settings";
import { Button } from "@components/Button";
import { Logger } from "@utils/Logger";
import definePlugin, { OptionType, PluginNative } from "@utils/types";
import {
    ChannelStore, FluxDispatcher, MediaEngineStore, PermissionsBits, PermissionStore, React,
    SelectedChannelStore, showToast, UserStore
} from "@webpack/common";

const logger = new Logger("SoundboardAnywhere");

// Node side (native.ts). Only exists in the desktop builds, so it is looked up lazily.
function getNative(): PluginNative<typeof import("./native")> {
    return VencordNative.pluginHelpers.SoundboardAnywhere as PluginNative<typeof import("./native")>;
}

/* =====================================================================
 * Push-to-talk (Discord desktop). In PTT mode Discord only transmits the mic
 * while PTT is "active", so a sound mixed into the mic would be gated away.
 * While a sound plays we therefore open the mic ourselves:
 *   1. "mode": switch Discord's input mode to Voice Activity with the
 *      threshold fully open (the AUDIO_SET_MODE action Discord's own settings
 *      use), then switch back to Push to Talk with the exact original options.
 *      No keys, no scripts. The original state is saved to disk first, so a
 *      crash or closing Discord mid-sound cannot leave you on an open mic.
 *   2. "keyboard": press the user's PTT key through native.ts (fallback).
 * Overlapping sounds share one hold: it ends after the last one finishes.
 * ===================================================================== */

const MAX_PTT_HOLD_MS = 60_000;
const PENDING_RESTORE_KEY = "SoundboardAnywhere_pendingModeRestore";

interface SavedMode { mode: string; options: Record<string, unknown>; }

let pttOn = false;
let pttVia: "mode" | "keyboard" | null = null;
let pttUntil = 0;
let pttTimer: number | null = null;
let pttStarting: Promise<void> | null = null;
let pttWarned = false;
let savedMode: SavedMode | null = null;

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function discordInputMode(): string | undefined {
    try {
        return (MediaEngineStore as any).getMode?.();
    } catch {
        return undefined;
    }
}

function wantsPtt(): boolean {
    const { pttMode } = settings.store;
    if (pttMode === "off") return false;
    if (pttMode === "always") return true;
    return discordInputMode() === "PUSH_TO_TALK";
}

/** "Press push-to-talk outside voice" is on and fully usable: needs the keyboard method with a key set. */
function pttOutsideVoiceReady(): boolean {
    const { pttOutsideVoice, pttMode, pttMethod, pttKey } = settings.store;
    return !!IS_DISCORD_DESKTOP && !!pttOutsideVoice && pttMode !== "off" && pttMethod !== "mode" && !!pttKey.trim();
}

/** Start the key helper ahead of time so the first sound is not delayed. */
function warmupKeyHelper() {
    try {
        if (settings.store.pttMethod !== "mode" && settings.store.pttKey.trim()) {
            void getNative().pttWarmup(settings.store.pttKey).catch(() => { });
        }
    } catch { }
}

function warnPttOnce(text: string) {
    logger.warn(text);
    if (pttWarned) return;
    pttWarned = true;
    showToast({ text: "SoundboardAnywhere: " + text, variant: "critical", duration: 12000 });
}

function dispatchMode(mode: string, options: Record<string, unknown>) {
    FluxDispatcher.dispatch({ type: "AUDIO_SET_MODE", context: "default", mode, options });
}

/** Put Discord's input mode back exactly as it was. Safe to call at any time and synchronous, so it also works on unload. */
function restoreSavedMode() {
    const saved = savedMode;
    savedMode = null;
    if (!saved) return;
    try {
        dispatchMode(saved.mode, saved.options);
    } catch (e) {
        logger.error("Could not restore the input mode", e);
    }
    void DataStore.del(PENDING_RESTORE_KEY);
}

/** After a crash or a closed Discord the saved mode is still on disk: restore it on the next start. */
async function restorePendingMode() {
    try {
        const pending = await DataStore.get<SavedMode>(PENDING_RESTORE_KEY);
        if (!pending) return;
        logger.warn("Restoring the input mode that was left switched", pending.mode);
        dispatchMode(pending.mode, pending.options);
        await DataStore.del(PENDING_RESTORE_KEY);
    } catch (e) {
        logger.error("Could not restore the pending input mode", e);
    }
}

async function setModePtt(active: boolean): Promise<boolean> {
    if (!active) {
        if (!savedMode) return true;
        restoreSavedMode();
        return true;
    }

    if (discordInputMode() !== "PUSH_TO_TALK") return true; // already open mic, nothing to hold

    const options = JSON.parse(JSON.stringify((MediaEngineStore as any).getModeOptions?.() ?? {})) as Record<string, unknown>;
    savedMode = { mode: "PUSH_TO_TALK", options };
    await DataStore.set(PENDING_RESTORE_KEY, savedMode);

    dispatchMode("VOICE_ACTIVITY", { ...options, autoThreshold: false, threshold: -100 });
    await sleep(40);

    if (discordInputMode() === "VOICE_ACTIVITY") return true;

    // the switch did not take effect (e.g. the channel forces push-to-talk): put everything back
    restoreSavedMode();
    return false;
}

async function setKeyboardPtt(active: boolean): Promise<boolean> {
    const { pttKey, pttKeepHeld, pttMuteMic } = settings.store;
    if (!pttKey.trim()) return false;
    const result = await getNative().pttKeys(active ? "down" : "up", pttKey, { keepHeld: pttKeepHeld, mute: pttMuteMic });
    if (!result.ok) logger.warn("PTT key press failed", result.error);
    if (!result.ok && active) warnPttOnce("Could not press the push-to-talk key: " + result.error);
    if (active && result.ok && pttMuteMic && result.muteAvailable === false) {
        warnPttOnce("Microphone mute is on but the shared file is missing. Run apo\\install.ps1 -MicGate (as administrator).");
    }
    return result.ok;
}

async function pttSet(active: boolean, keyboardOnly = false): Promise<boolean> {
    if (!active) {
        // release the same way we activated, so nothing stays held down
        const via = pttVia;
        pttVia = null;
        if (via === "mode") return setModePtt(false);
        if (via === "keyboard") return setKeyboardPtt(false);
        return false;
    }

    const { pttMethod, pttKey } = settings.store;
    const hasKey = !!pttKey.trim();

    // keyboard first: it keeps working with a key you hold yourself (no mode switch to undo afterwards)
    if (pttMethod !== "mode" && hasKey) {
        if (await setKeyboardPtt(true)) {
            pttVia = "keyboard";
            return true;
        }
        if (pttMethod === "keyboard" || keyboardOnly) return false; // setKeyboardPtt already said why
    }
    // outside a call there is no Discord input mode to switch, only the key can work
    if (keyboardOnly) return false;
    if (pttMethod === "keyboard") {
        warnPttOnce("Enter your Discord push-to-talk key in the plugin settings (the keyboard method needs it).");
        return false;
    }

    if (await setModePtt(true)) {
        pttVia = "mode";
        return true;
    }
    warnPttOnce("Could not hold push-to-talk. Enter your Discord push-to-talk key in the plugin settings (this channel may force push-to-talk, so switching to Voice Activity does not work).");
    return false;
}

function armPttTimer() {
    if (pttTimer !== null) clearTimeout(pttTimer);
    pttTimer = window.setTimeout(pttTick, Math.max(0, pttUntil - Date.now()));
}

function pttTick() {
    pttTimer = null;
    if (Date.now() < pttUntil) armPttTimer();
    else void pttEnd();
}

async function pttEnd() {
    if (pttTimer !== null) { clearTimeout(pttTimer); pttTimer = null; }
    if (!pttOn) return;
    pttOn = false;
    pttUntil = 0;
    await pttSet(false);
}

/** Call right before a sound starts. Resolves when push-to-talk is held and the lead time has passed. */
async function pttBegin(durationMs: number): Promise<void> {
    // Not in a call there is no Discord push-to-talk to hold, unless the user wants their key pressed anyway
    // (push-to-talk of another game or app).
    const outside = !SelectedChannelStore.getVoiceChannelId();
    if (outside ? !pttOutsideVoiceReady() : !wantsPtt()) return;
    const { pttLeadMs, pttTailMs } = settings.store;
    pttUntil = Math.max(pttUntil, Date.now() + Math.min(durationMs, MAX_PTT_HOLD_MS) + pttLeadMs + pttTailMs);

    if (pttOn) { armPttTimer(); return; }
    if (!pttStarting) {
        pttStarting = (async () => {
            if (await pttSet(true, outside)) {
                pttOn = true;
                armPttTimer();
                await sleep(pttLeadMs);
            } else {
                pttUntil = 0;
            }
        })().finally(() => { pttStarting = null; });
    }
    await pttStarting;
}

async function pttTest(): Promise<string> {
    const before = discordInputMode();
    const outside = !SelectedChannelStore.getVoiceChannelId();
    const ok = await pttSet(true, outside);
    const via = pttVia;
    let during: string | undefined;
    if (ok) {
        await sleep(300);
        during = discordInputMode();
        await sleep(1700);
        await pttSet(false);
    }
    const after = discordInputMode();
    const modeText = before ? `Input mode before: ${before}. ` : "Input mode could not be read (set \"Always hold\" if you use push-to-talk). ";
    if (!ok) return modeText + "Push-to-talk could NOT be held. See the notification for details.";
    const how = via === "mode" ? `Discord was switched to ${during ?? "?"} for 2 s and is now back on ${after ?? "?"}` : via === "keyboard" ? "the key was pressed for 2 s. Try releasing your own key during the test: it should stay on until the 2 s are over" : "nothing had to be held (Discord is not in push-to-talk mode)";
    return modeText + `Held via ${via ?? "nothing"}: ${how}. Your speaking indicator should have lit up while it was held.`;
}

function PttTest() {
    const [busy, setBusy] = React.useState(false);
    const [result, setResult] = React.useState("");
    return (
        <div style={{ display: "flex", flexDirection: "column", gap: "8px", alignItems: "flex-start" }}>
            <Button
                disabled={busy}
                onClick={async () => {
                    setBusy(true);
                    setResult("Holding push-to-talk for 2 seconds. Be in a voice channel and watch your speaking indicator...");
                    try { setResult(await pttTest()); } catch (e: any) { setResult("Error: " + (e?.message ?? e)); }
                    setBusy(false);
                }}
            >
                Test push-to-talk (2 s)
            </Button>
            {result && <div>{result}</div>}
        </div>
    );
}

/* =====================================================================
 * Routing: Discord's own soundboard or redirect through the microphone?
 * The permission patches below make Discord's UI treat every sound as usable,
 * so the real situation is read from the stores here, never from the patched
 * call sites. When anything is uncertain we redirect: that path always works.
 * ===================================================================== */

const STAGE_VOICE_CHANNEL = 13;

interface Verdict { native: boolean; reason: string; }

/** Nitro as far as soundboard sounds from other servers go (Nitro Basic does not include it). */
function hasRealNitro(): boolean {
    const type = (UserStore.getCurrentUser() as any)?.premiumType;
    return type === 1 || type === 2;
}

/** Can Discord's own soundboard play this sound in the voice channel you are in right now? */
function soundboardVerdict(sound: SoundboardSound): Verdict {
    const channelId = SelectedChannelStore.getVoiceChannelId();
    if (!channelId) return { native: false, reason: "you are not in a voice channel" };
    const channel: any = ChannelStore.getChannel(channelId);
    if (!channel) return { native: false, reason: "the voice channel is unknown" };
    if (channel.type === STAGE_VOICE_CHANNEL) return { native: false, reason: "stage channels do not take soundboard sounds" };

    const bits = PermissionsBits as any;
    const inGuild = !!channel.guild_id;

    if (inGuild) {
        if (bits?.USE_SOUNDBOARD === undefined) return { native: false, reason: "the permission list is not available" };
        if (!PermissionStore.can(bits.USE_SOUNDBOARD, channel)) return { native: false, reason: "you have no Use Soundboard permission in this channel" };
    }

    const soundGuild = (sound as any).guildId;
    const isDefault = !soundGuild || soundGuild === "0";
    const isExternal = !isDefault && soundGuild !== channel.guild_id;
    if (isExternal) {
        if (!hasRealNitro()) return { native: false, reason: "the sound is from another server and you have no Nitro" };
        if (inGuild) {
            if (bits?.USE_EXTERNAL_SOUNDS === undefined) return { native: false, reason: "the permission list is not available" };
            if (!PermissionStore.can(bits.USE_EXTERNAL_SOUNDS, channel)) return { native: false, reason: "this server does not allow sounds from other servers" };
        }
    }
    return { native: true, reason: "Discord's soundboard can play it" };
}

let lastRouting = "none yet";

/** Playing without being in a voice channel only makes sense when the mic is mixed at system level (Equalizer APO). */
function allowsWithoutVoice(): boolean {
    return !!IS_DISCORD_DESKTOP && !!settings.store.allowWithoutVoice && settings.store.desktopMode === "apo";
}

const settings = definePluginSettings({
    desktopMode: {
        type: OptionType.SELECT,
        description: "Discord desktop app only: how your mic and the sounds are combined",
        options: [
            { label: "Sounds only into the output device (Elgato Wave Link, Voicemeeter, VB-CABLE with Windows \"Listen to this device\")", value: "soundsOnly", default: true },
            { label: "Plugin mixes mic + sounds into the virtual device (plain VB-CABLE without mixer software)", value: "mix" },
            { label: "Soundpad style: sounds are mixed into your real mic by Equalizer APO + SoundboardMixer.dll (Windows, no virtual device, no input switching)", value: "apo" }
        ]
    },
    outputDevice: {
        type: OptionType.STRING,
        description: "Output device the sounds are played into, e.g. a Wave Link channel like \"SFX\" or \"CABLE Input\" (part of the name is enough)",
        default: "CABLE Input"
    },
    microphone: {
        type: OptionType.STRING,
        description: "Your real microphone (part of the name). Leave empty for the Windows default microphone",
        default: ""
    },
    micVolume: {
        type: OptionType.SLIDER,
        description: "Microphone volume in the mix (%)",
        markers: [0, 50, 100, 150, 200],
        default: 100,
        stickToMarkers: false
    },
    soundVolume: {
        type: OptionType.SLIDER,
        description: "Sound volume for others (%)",
        markers: [0, 25, 50, 75, 100],
        default: 80,
        stickToMarkers: false
    },
    monitor: {
        type: OptionType.BOOLEAN,
        description: "Play the sounds to yourself through Discord's audio output. Turn this OFF if you already hear your microphone another way (e.g. Windows \"Listen to this device\"), otherwise you hear every sound twice",
        default: false
    },
    monitorVolume: {
        type: OptionType.SLIDER,
        description: "Self-monitoring volume (%)",
        markers: [0, 25, 50, 75, 100],
        default: 50,
        stickToMarkers: false
    },
    routing: {
        type: OptionType.SELECT,
        description: "When to redirect sounds through your microphone instead of using Discord's own soundboard",
        options: [
            { label: "Always redirect through the microphone", value: "always", default: true },
            { label: "Only when Discord's own soundboard cannot play the sound: no soundboard permission in this channel, the sound is from another server and the server does not allow it, or you have no Nitro. Otherwise Discord's normal soundboard is used", value: "fallback" }
        ]
    },
    allowWithoutVoice: {
        type: OptionType.BOOLEAN,
        description: "Let soundboard hotkeys and the soundboard play sounds when you are not in a voice channel (Equalizer APO mode only). The sound still goes into your microphone, for other apps",
        default: false
    },
    routingNotify: {
        type: OptionType.BOOLEAN,
        description: "Show a short notification saying which route a sound took and why (useful to check the rule above)",
        default: false
    },
    pttMode: {
        type: OptionType.SELECT,
        description: "Discord desktop app: push-to-talk. In push-to-talk mode Discord only transmits your mic while the PTT key is held, so a sound mixed into the mic would be cut off",
        options: [
            { label: "Auto: hold push-to-talk while a sound plays, only if Discord's input mode is Push to Talk", value: "auto", default: true },
            { label: "Always hold push-to-talk while a sound plays (use if auto-detection does not work)", value: "always" },
            { label: "Never touch push-to-talk", value: "off" }
        ]
    },
    pttOutsideVoice: {
        type: OptionType.BOOLEAN,
        description: "Also press the push-to-talk key below when a sound plays while you are NOT in a voice channel, for the push-to-talk of other games or apps. Needs a key set below, the keyboard method (not \"Only switch Discord to Voice Activity\") and \"Let soundboard hotkeys ... play sounds when you are not in a voice channel\" (Equalizer APO mode). The key helper then runs for as long as the plugin is on, not only in calls",
        default: false,
        onChange: (value: boolean) => {
            if (!IS_DISCORD_DESKTOP) return;
            if (value) warmupKeyHelper();
            else if (!SelectedChannelStore.getVoiceChannelId()) void pttEnd().then(() => getNative().pttShutdown()).catch(() => { });
        }
    },
    pttMethod: {
        type: OptionType.SELECT,
        description: "How push-to-talk is held while a sound plays",
        options: [
            { label: "Auto: press your push-to-talk key (set below), or switch Discord to Voice Activity if no key is set", value: "auto", default: true },
            { label: "Only press the key below (Windows, uses a small PowerShell helper). Recommended: works with a key you hold yourself", value: "keyboard" },
            { label: "Only switch Discord to Voice Activity during the sound. No key needed, but a push-to-talk key you are holding stops working afterwards", value: "mode" }
        ]
    },
    pttKey: {
        type: OptionType.STRING,
        description: "Your Discord push-to-talk key (the same one set in Discord), e.g. F13, Ctrl+Shift+P, Numpad0, 0x75. Mouse buttons are not supported",
        default: ""
    },
    pttKeepHeld: {
        type: OptionType.BOOLEAN,
        description: "Keyboard method: while a sound plays, keep push-to-talk held even if you release the key yourself, until the sound ends. It never lets go while you are holding the key",
        default: true
    },
    pttMuteMic: {
        type: OptionType.BOOLEAN,
        description: "Keyboard method: silence your microphone while a sound plays, unless you are physically holding the push-to-talk key (so room noise does not go out while push-to-talk is held for the sound). Needs SoundboardGate.dll in Equalizer APO: run apo\\install.ps1 -MicGate",
        default: false
    },
    pttLeadMs: {
        type: OptionType.SLIDER,
        description: "Wait this long (ms) after pressing push-to-talk before the sound starts, so its first moment is not cut",
        markers: [0, 50, 100, 150, 200, 300],
        default: 100,
        stickToMarkers: false
    },
    pttTailMs: {
        type: OptionType.SLIDER,
        description: "Keep push-to-talk held this long (ms) after the sound ends",
        markers: [0, 50, 100, 200, 300, 500],
        default: 150,
        stickToMarkers: false
    },
    pttTest: {
        type: OptionType.COMPONENT,
        description: "Test push-to-talk",
        component: () => <PttTest />
    }
});

interface SoundboardSound {
    soundId: string;
    volume?: number;
}

/* =====================================================================
 * Web / Vesktop: Discord uses WebRTC here, so we mix straight into the mic stream
 * ===================================================================== */

interface AudioInput {
    context: AudioContext;
    mute: boolean;
    setPTTActive(active: boolean): void;
    setSpeaking(active: boolean): void;
}

interface MixedInput {
    input: AudioInput;
    sourceStream: MediaStream;
    source: MediaStreamAudioSourceNode;
    microphoneGain: GainNode;
    destination: MediaStreamAudioDestinationNode;
}

interface PlaybackSource {
    input: AudioInput;
    source: AudioBufferSourceNode;
    gain: GainNode;
}

interface Playback {
    controller: AbortController;
    sources: PlaybackSource[];
    onStop?: () => void;
}

const mixedInputs = new Map<MediaStream, MixedInput>();
const playbacks = new Set<Playback>();

function stopPlayback(active: Playback): void {
    if (!playbacks.delete(active)) return;

    active.controller.abort();
    for (const { input, source, gain } of active.sources) {
        source.onended = null;
        try { source.stop(); } catch { }
        source.disconnect();
        gain.disconnect();
        const isStillPlaying = [...playbacks].some(p => p.sources.some(s => s.input === input));
        if (input.mute) input.setSpeaking(isStillPlaying);
        else input.setPTTActive(isStillPlaying);

        for (const mixed of mixedInputs.values()) {
            if (mixed.input !== input) continue;
            mixed.microphoneGain.gain.value = input.mute ? 0 : 1;
            for (const track of mixed.destination.stream.getAudioTracks()) track.enabled = !input.mute || isStillPlaying;
        }
    }
    active.onStop?.();
}

function startWebPlayback(buffer: AudioBuffer, volume: number, active: Playback, inputs: MixedInput[]): void {
    for (const [index, { input, microphoneGain, destination }] of inputs.entries()) {
        const source = input.context.createBufferSource();
        const gain = input.context.createGain();
        source.buffer = buffer;
        gain.gain.value = volume;
        source.connect(gain).connect(destination);
        if (index === 0 && settings.store.monitor) {
            const mon = input.context.createGain();
            mon.gain.value = settings.store.monitorVolume / 100;
            gain.connect(mon).connect(input.context.destination);
        }
        source.onended = () => stopPlayback(active);
        active.sources.push({ input, source, gain });
        microphoneGain.gain.value = input.mute ? 0 : 1;
        for (const track of destination.stream.getAudioTracks()) track.enabled = true;
        if (input.mute) input.setSpeaking(true);
        else input.setPTTActive(true);
        source.start();
    }
}

/* =====================================================================
 * Discord desktop: audio goes through Discord's native voice engine, which
 * JavaScript cannot reach. So the sounds are played into a virtual audio
 * device that is part of the mic mix Discord uses.
 * ===================================================================== */

interface DesktopMixer {
    ctx: AudioContext;
    bus: GainNode;
    micStream: MediaStream | null;
    micGain: GainNode | null;
}

let mixer: DesktopMixer | null = null;
let mixerStarting: Promise<DesktopMixer | null> | null = null;
let monitorCtx: AudioContext | null = null;
let warnedInputDevice = false;
let lastStatus = "idle";

async function findDevice(kind: MediaDeviceKind, nameIncludes: string): Promise<MediaDeviceInfo | undefined> {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const needle = nameIncludes.trim().toLowerCase();
    return devices.find(d => d.kind === kind && d.label.toLowerCase().includes(needle) && d.deviceId !== "default" && d.deviceId !== "communications")
        ?? devices.find(d => d.kind === kind && d.label.toLowerCase().includes(needle));
}

async function createMixer(): Promise<DesktopMixer | null> {
    const { desktopMode, outputDevice, microphone, micVolume } = settings.store;

    let micStream: MediaStream | null = null;
    if (desktopMode === "mix") {
        // ask without a device ID first so the device names become readable
        const constraints: MediaTrackConstraints = {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
            channelCount: 1
        };
        micStream = await navigator.mediaDevices.getUserMedia({ audio: constraints });
        if (microphone.trim()) {
            const mic = await findDevice("audioinput", microphone);
            if (mic) {
                micStream.getTracks().forEach(t => t.stop());
                micStream = await navigator.mediaDevices.getUserMedia({ audio: { ...constraints, deviceId: { exact: mic.deviceId } } });
            } else {
                showToast({ text: `Microphone "${microphone}" not found, using the default microphone`, variant: "critical" });
            }
        }
    }

    const cable = await findDevice("audiooutput", outputDevice);
    if (!cable) {
        micStream?.getTracks().forEach(t => t.stop());
        lastStatus = "output device not found: " + outputDevice;
        showToast({ text: `Output device "${outputDevice}" not found. Check the name in the plugin settings.`, variant: "critical", duration: 8000 });
        return null;
    }

    const ctx = new AudioContext({ latencyHint: "interactive", sampleRate: 48000 });
    await (ctx as any).setSinkId(cable.deviceId);

    const bus = ctx.createGain();
    bus.connect(ctx.destination);

    let micGain: GainNode | null = null;
    if (micStream) {
        const src = ctx.createMediaStreamSource(micStream);
        micGain = ctx.createGain();
        micGain.gain.value = micVolume / 100;
        src.connect(micGain).connect(bus);
    }

    await ctx.resume();
    logger.info("Desktop mixer running", { cable: cable.label, mic: micStream?.getAudioTracks()[0]?.label });
    return { ctx, bus, micStream, micGain };
}

function ensureMixer(): Promise<DesktopMixer | null> {
    if (mixer) return Promise.resolve(mixer);
    if (mixerStarting) return mixerStarting;
    mixerStarting = createMixer()
        .then(m => (mixer = m))
        .catch(e => {
            logger.error("Could not start desktop mixer", e);
            showToast({ text: "SoundboardAnywhere: audio mixer could not start (" + (e?.message ?? e) + ")", variant: "critical", duration: 8000 });
            return null;
        })
        .finally(() => { mixerStarting = null; });
    return mixerStarting;
}

function stopMixer() {
    if (!mixer) return;
    mixer.micStream?.getTracks().forEach(t => t.stop());
    mixer.ctx.close().catch(() => { });
    mixer = null;
}

function syncMixerToVoice() {
    if (!IS_DISCORD_DESKTOP) return;
    const inVoice = !!SelectedChannelStore.getVoiceChannelId();
    if (inVoice && settings.store.desktopMode === "mix") void ensureMixer();
    else if (!inVoice) stopMixer();
}

function checkDiscordInputDevice() {
    if (warnedInputDevice || !/cable/i.test(settings.store.outputDevice)) return;
    try {
        const id = MediaEngineStore.getInputDeviceId();
        const device = MediaEngineStore.getInputDevices()[id];
        if (device && !/cable output/i.test(device.name)) {
            warnedInputDevice = true;
            showToast({ text: "Tip: set the input device in Discord under Voice & Video to \"CABLE Output\", otherwise others will not hear the sounds.", duration: 10000 });
        }
    } catch { }
}

async function playDesktop(sound: SoundboardSound, data: ArrayBuffer) {
    const m = await ensureMixer();
    if (!m) return;
    checkDiscordInputDevice();

    const volume = Math.max(0, Math.min(1, sound.volume ?? 1)) * (settings.store.soundVolume / 100);
    const buffer = await m.ctx.decodeAudioData(data.slice(0));
    const src = m.ctx.createBufferSource();
    const gain = m.ctx.createGain();
    src.buffer = buffer;
    gain.gain.value = volume;
    src.connect(gain).connect(m.bus);
    await pttBegin(buffer.duration * 1000);
    src.start();
    lastStatus = `played ${sound.soundId} -> ${(m.ctx as any).sinkId} at ${new Date().toISOString()}`;

    if (settings.store.monitor) await playMonitor(sound, data);

    // if the mixer was only started for this sound ("soundsOnly" mode), close it again afterwards
    if (settings.store.desktopMode === "soundsOnly") {
        src.onended = () => {
            if (!SelectedChannelStore.getVoiceChannelId()) stopMixer();
        };
    }
}

async function playMonitor(sound: SoundboardSound, data: ArrayBuffer) {
    monitorCtx ??= new AudioContext();
    await monitorCtx.resume();
    const monBuffer = await monitorCtx.decodeAudioData(data.slice(0));
    const monSrc = monitorCtx.createBufferSource();
    const monGain = monitorCtx.createGain();
    monSrc.buffer = monBuffer;
    monGain.gain.value = Math.max(0, Math.min(1, sound.volume ?? 1)) * (settings.store.monitorVolume / 100);
    monSrc.connect(monGain).connect(monitorCtx.destination);
    monSrc.start();
}

/* =====================================================================
 * "apo" mode: the sound is decoded here, handed to native.ts, which writes it
 * into a shared file. SoundboardMixer.dll (VST2 inside Equalizer APO, on the real
 * microphone) mixes it into the mic signal in the Windows audio engine, so the
 * Discord desktop app simply hears a louder mic.
 * ===================================================================== */

const APO_RATE = 48000;
let apoCtx: AudioContext | null = null;
let apoAlive = false;
let apoLastCheck = 0;

async function playApo(sound: SoundboardSound, data: ArrayBuffer) {
    const native = getNative();

    // re-check at most once a minute while the mixer is not reachable, so there is no toast spam
    if (!apoAlive && Date.now() - apoLastCheck > 60_000) {
        apoLastCheck = Date.now();
        const status = await native.apoStatus();
        if (!status.ok) {
            showToast({ text: "SoundboardAnywhere: " + status.error, variant: "critical", duration: 10000 });
            lastStatus = "apo error: " + status.error;
            return;
        }
        apoAlive = status.mixerAlive === true;
        if (!apoAlive) {
            showToast({
                text: "SoundboardAnywhere: SoundboardMixer.dll is not running in Windows right now. It only runs while the microphone is open (be in a voice channel) and when Equalizer APO is set up for this microphone. The sound is sent anyway.",
                duration: 12000
            });
        }
    }

    // decode to mono float32 at a fixed rate; the VST resamples to the device rate itself
    apoCtx ??= new AudioContext({ sampleRate: APO_RATE });
    const decoded = await apoCtx.decodeAudioData(data.slice(0));
    const mono = new Float32Array(decoded.length);
    for (let c = 0; c < decoded.numberOfChannels; c++) {
        const ch = decoded.getChannelData(c);
        for (let i = 0; i < mono.length; i++) mono[i] += ch[i] / decoded.numberOfChannels;
    }

    const gain = Math.max(0, Math.min(1, sound.volume ?? 1)) * (settings.store.soundVolume / 100);
    await pttBegin(decoded.duration * 1000);
    const slot = await native.apoPlay(mono, decoded.sampleRate, gain);
    lastStatus = `apo: slot ${slot}, ${mono.length} samples at ${new Date().toISOString()}`;

    if (settings.store.monitor) await playMonitor(sound, data);
}

async function fetchSound(soundId: string, signal?: AbortSignal) {
    const res = await fetch(`https://${window.GLOBAL_ENV.CDN_HOST}/soundboard-sounds/${encodeURIComponent(soundId)}`, { signal });
    if (!res.ok) throw new Error(`Soundboard request failed with status ${res.status}`);
    return res.arrayBuffer();
}

/* ===================================================================== */

export default definePlugin({
    name: "SoundboardAnywhere",
    description: "Play soundboard sounds through your mic, even without soundboard permissions and with sounds from other servers. The desktop app needs a virtual audio device (Wave Link, VB-CABLE or Voicemeeter) or, on Windows, Equalizer APO with SoundboardMixer.dll.",
    authors: [{ name: "MagicKey08", id: 1103681094089449565n }, { name: "yash", id: 889150838658977874n }],
    tags: ["Fun", "Voice"],
    settings,

    patches: [
        // soundboard usable everywhere (like with Nitro). The actual sending is intercepted below.
        {
            find: "canUseCustomStickersEverywhere:",
            replacement: {
                match: /(?<=canUseSoundboardEverywhere:function\(\i\)\{)/,
                replace: "return true;"
            }
        },
        // sounds from other servers even without the "Use External Sounds" permission
        {
            find: /guildId==="0"\|\|\i\?\.guildId===\i\?\.guild_id\|\|\i\?\.guildId===\i\)return!0/,
            replacement: {
                match: /\i\.\i\.can\(\i\.\i\.USE_EXTERNAL_SOUNDS,\i\)/,
                replace: "!0"
            }
        },
        // mark all sounds as available (FakeNitro does this too, hence noWarn)
        {
            find: 'type:"GUILD_SOUNDBOARD_SOUND_CREATE"',
            noWarn: true,
            replacement: {
                match: /(?<=type:"(?:SOUNDBOARD_SOUNDS_RECEIVED|GUILD_SOUNDBOARD_SOUND_CREATE|GUILD_SOUNDBOARD_SOUND_UPDATE|GUILD_SOUNDBOARD_SOUNDS_UPDATE)".{0,200}?available:)\i\.available/g,
                replace: "!0",
            },
        },
        // allow sounds from other servers
        {
            find: /getFlattenedGuildIds\(\).{0,100}USE_EXTERNAL_SOUNDS.{0,100}canUseSoundboardEverywhere/,
            replacement: {
                match: /\i\.\i\.can\(\i\.\i\.USE_EXTERNAL_SOUNDS,\i\)/,
                replace: "!0",
            },
        },
        // show the soundboard button even without permissions
        {
            find: "CALLABLE.has(e.type))return!0;let",
            replacement: {
                match: /(?<=return \i\.isGuildVoiceOrThread\(\))&&\i&&(\i)/,
                replace: "&&$1",
            },
        },
        // intercept playback: play through our mic instead of sending it to Discord (unless the routing setting says Discord can do it)
        {
            find: ".SEND_SOUNDBOARD_SOUND(",
            replacement: {
                match: /function \i\((\i),(\i),\i,\i\)\{(?=\(0,\i\.\i\)\(\2,\1\))/,
                replace: "$&if($self.shouldRedirect($1))return $self.playSound($1);",
            },
        },
        {
            find: ".SEND_SOUNDBOARD_SOUND(",
            replacement: [
                {
                    match: /\(\i\.\i\.canUseSoundboardEverywhere\(\i\)\|\|\i\.guildId===\i\?\.guild_id\|\|"0"===\i\.guildId\)/,
                    replace: "!0",
                },
                {
                    match: /\i\.\i\.can\(\i\.\i\.USE_EXTERNAL_SOUNDS,\i\)/,
                    replace: "!0",
                },
            ],
        },
        // Web/Vesktop only: mix into the WebRTC mic stream
        {
            find: "AudioInput: No MediaStream",
            predicate: () => !IS_DISCORD_DESKTOP,
            group: true,
            replacement: [
                {
                    match: /(?<=}else this\.stream=\i;)return this\.updateMode\(\)/,
                    replace: "this.stream=$self.mixInput(this,this.stream);return this.updateMode()",
                },
                {
                    match: /release\((\i)\)\{\1\.getTracks\(\)/,
                    replace: "release($1){$self.releaseInput($1);$1.getTracks()",
                },
                {
                    match: /(?<=\.enabled=)!this\._mute/,
                    replace: "$self.shouldEnableInput(this)",
                },
                {
                    match: /set mute\((\i)\)\{this\._mute=\1,this\.updateAudioTracks\(\),this\.setSpeaking\(!1\)/,
                    replace: "set mute($1){this._mute=$1,this.updateAudioTracks(),this.setSpeaking($self.isInputPlaying(this))",
                },
            ],
        },
    ],

    mixInput(input: AudioInput, stream: MediaStream): MediaStream {
        const source = input.context.createMediaStreamSource(stream);
        const microphoneGain = input.context.createGain();
        const destination = input.context.createMediaStreamDestination();
        source.connect(microphoneGain).connect(destination);
        mixedInputs.set(destination.stream, { input, sourceStream: stream, source, microphoneGain, destination });
        return destination.stream;
    },

    releaseInput(stream: MediaStream): void {
        const mixed = mixedInputs.get(stream);
        if (mixed == null) return;
        mixedInputs.delete(stream);
        mixed.source.disconnect();
        mixed.microphoneGain.disconnect();
        for (const track of mixed.sourceStream.getTracks()) track.stop();
    },

    shouldEnableInput(input: AudioInput): boolean {
        for (const mixed of mixedInputs.values()) {
            if (mixed.input === input) mixed.microphoneGain.gain.value = input.mute ? 0 : 1;
        }
        return !input.mute || this.isInputPlaying(input);
    },

    isInputPlaying(input: AudioInput): boolean {
        for (const playback of playbacks) {
            if (playback.sources.some(s => s.input === input)) return true;
        }
        return false;
    },

    get lastStatus() {
        return lastStatus;
    },

    /** true = play through the mic (this plugin), false = let Discord's own soundboard handle it */
    shouldRedirect(sound: SoundboardSound): boolean {
        if (settings.store.routing !== "fallback") return true;
        let verdict: Verdict;
        try {
            verdict = soundboardVerdict(sound);
        } catch (e) {
            logger.warn("Routing check failed, redirecting", e);
            verdict = { native: false, reason: "the routing check failed" };
        }
        lastRouting = `${verdict.native ? "Discord" : "mic"}: ${verdict.reason}`;
        logger.info("Routing", lastRouting);
        if (settings.store.routingNotify) showToast({ text: "SoundboardAnywhere: " + lastRouting });
        return !verdict.native;
    },

    /** for the hotkeys plugin: may a sound be played while you are not in a voice channel? */
    allowsWithoutVoice(): boolean {
        return allowsWithoutVoice();
    },

    get lastRouting() {
        return lastRouting;
    },

    async playSound(sound: SoundboardSound): Promise<void> {
        lastStatus = "playSound called " + sound?.soundId;
        const webInputs = [...mixedInputs.values()];

        try {
            // Web / Vesktop
            if (webInputs.length > 0) {
                const controller = new AbortController();
                const active: Playback = { controller, sources: [] };
                playbacks.add(active);
                try {
                    const { context } = webInputs[0].input;
                    await context.resume();
                    const data = await fetchSound(sound.soundId, controller.signal);
                    const buffer = await context.decodeAudioData(data);
                    if (!playbacks.has(active)) return;
                    const volume = Math.max(0, Math.min(1, sound.volume ?? 1)) * (settings.store.soundVolume / 100);
                    startWebPlayback(buffer, volume, active, webInputs);
                } catch (e) {
                    const { aborted } = controller.signal;
                    stopPlayback(active);
                    if (!aborted) throw e;
                }
                return;
            }

            const inVoice = !!SelectedChannelStore.getVoiceChannelId();
            if (!inVoice && !allowsWithoutVoice()) {
                showToast({ text: "Join a voice channel first.", variant: "critical" });
                return;
            }

            if (IS_DISCORD_DESKTOP) {
                // a muted or deafened Discord does not transmit the mic at all, so the sound would never reach anyone
                if (inVoice && (MediaEngineStore.isSelfMute() || MediaEngineStore.isSelfDeaf())) {
                    showToast({ text: "You are muted or deafened in Discord, so nobody would hear the sound.", variant: "critical" });
                    return;
                }
                const data = await fetchSound(sound.soundId);
                if (settings.store.desktopMode === "apo") await playApo(sound, data);
                else await playDesktop(sound, data);
                return;
            }

            showToast({ text: "No microphone stream found. Are you in a voice channel?", variant: "critical" });
        } catch (error) {
            logger.error("Failed to play soundboard sound", error);
            lastStatus = "error: " + error;
            showToast({ text: "Sound could not be played.", variant: "critical" });
        }
    },

    flux: {
        VOICE_CHANNEL_SELECT() {
            apoAlive = false;
            apoLastCheck = 0;
            if (!SelectedChannelStore.getVoiceChannelId()) {
                // left the call: let go of push-to-talk and remove the keyboard hook
                void pttEnd().then(() => {
                    // keep the helper when the key is also pressed outside calls, otherwise remove the keyboard hook
                    if (IS_DISCORD_DESKTOP && !pttOutsideVoiceReady()) void getNative().pttShutdown().catch(() => { });
                });
            } else if (IS_DISCORD_DESKTOP && settings.store.pttMethod !== "mode" && settings.store.pttKey.trim()) {
                // start the key helper now so the first sound is not delayed by its startup
                void getNative().pttWarmup(settings.store.pttKey).catch(() => { });
            }
            setTimeout(syncMixerToVoice, 0);
        }
    },

    start() {
        syncMixerToVoice();
        if (pttOutsideVoiceReady()) warmupKeyHelper();
        window.addEventListener("beforeunload", restoreSavedMode);
        setTimeout(() => void restorePendingMode(), 3000);
    },

    stop() {
        for (const playback of playbacks) stopPlayback(playback);
        for (const [stream] of mixedInputs) {
            this.releaseInput(stream);
            for (const track of stream.getTracks()) track.stop();
        }
        stopMixer();
        monitorCtx?.close().catch(() => { });
        monitorCtx = null;
        apoCtx?.close().catch(() => { });
        apoCtx = null;
        apoAlive = false;
        apoLastCheck = 0;
        window.removeEventListener("beforeunload", restoreSavedMode);
        void pttEnd().then(restoreSavedMode);
        if (IS_DISCORD_DESKTOP) {
            try {
                void getNative().apoStop().then(() => getNative().apoClose());
                void getNative().pttShutdown();
            } catch { }
        }
    },
});
