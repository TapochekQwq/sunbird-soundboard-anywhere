// @description Plays soundboard sounds into your real microphone, Soundpad style, through Equalizer APO (Windows only). /sb <sound>, global hotkeys, push-to-talk handling. Port of SoundboardAnywhere
// @version 2.0.0
// @author MagicKey08, yash (Sunbird port by TapochekQwq)
// @platform windows
// @permissions discord hooks native

// Native library (sba_native.dll): downloads and decodes the sound, writes it into
// C:\ProgramData\SoundboardAnywhere\mix.bin, where SoundboardMixer.dll (Equalizer APO, on your microphone) mixes it
// into the mic. It also holds push-to-talk, plays the sound to you (monitor) and handles the global hotkeys.
// The URL is pinned to a commit, the hash is checked by Sunbird before the library is loaded.
const DLL_URL = "https://raw.githubusercontent.com/TapochekQwq/sunbird-soundboard-anywhere/30f184672fa4332830dde4b8524a61e2ea0184bf/bin/sba_native.dll";
const DLL_SHA256 = "055fd24b3a2a30c282112613c167d06692d9b3aaae93071b990c227b6aefd9f6";

const settings = phoenix.settings.define({
  volume: {
    type: "number", title: "Sound volume (%)", description: "Volume of the sounds for others, 0 to 100", default: 80,
    onChange(v) { void pushConfig({ volume: v }); },
  },
  setup: {
    type: "notice",
    title: "Setup",
    description:
      "Install Equalizer APO and tick your microphone, then run apo\\install.ps1 as administrator (see the README). " +
      "In Discord turn Noise Suppression off. Use /sb <sound> to play a sound, /sbstop to stop all.",
  },
  discordSoundboard: {
    type: "select",
    title: "Discord's own soundboard button",
    description:
      "What happens to a sound that you start with Discord's soundboard button. A redirected sound is not sent to Discord, " +
      "so Discord plays it for nobody, and it goes into your microphone instead.",
    options: [
      { value: "apo", label: "Redirect while the Equalizer APO mixer works (otherwise Discord plays it normally)" },
      { value: "always", label: "Always redirect through the microphone" },
      { value: "fallback", label: "Only when Discord refuses the sound (no permission, no Nitro, other server)" },
      { value: "never", label: "Leave Discord's soundboard alone" },
    ],
    default: "apo",
  },
  routeToast: {
    type: "switch", title: "Show which way a soundboard sound took",
    description: "A short notification saying whether Discord's soundboard was redirected or let through, and why.",
    default: false,
  },
  allowWithoutVoice: {
    type: "switch", title: "Play sounds when not in a voice channel",
    description:
      "Let /sb, the soundboard and the hotkeys play when you are not in a voice channel. The sound still goes into your microphone, for other apps. " +
      "Without this, sounds and hotkeys only work in a call.",
    default: false,
    onChange(v) { void applyHotkeys({ allowWithoutVoice: v }); void pushConfig({}); },
  },
  refuseMuted: {
    type: "switch", title: "Do not play while muted or deafened in Discord",
    description: "A muted or deafened Discord sends no microphone at all, so nobody would hear the sound. Turn off if this ever blocks wrongly.",
    default: true,
  },
  monitor: {
    type: "switch", title: "Play the sounds to yourself",
    description:
      "Plays each sound to the Windows default output device as well. Leave it OFF if you already hear your microphone " +
      "(Windows \"Listen to this device\"), otherwise you hear every sound twice.",
    default: false,
    onChange(v) { void pushConfig({ monitor: v }); },
  },
  monitorVolume: {
    type: "number", title: "Self-monitoring volume (%)", description: "0 to 100", default: 50,
    onChange(v) { void pushConfig({ monitorVolume: v }); },
  },
  ptt: {
    type: "switch",
    title: "Hold push-to-talk while a sound plays",
    description:
      "Turn this on if Discord is in Push to Talk mode: without it Discord only transmits your mic while the key is held, " +
      "so the sound would be cut off. The plugin presses your push-to-talk key (set below) for the length of the sound and lets go afterwards.",
    default: false,
    onChange(v) { void applyPtt({ ptt: v }); },
  },
  pttOutsideVoice: {
    type: "switch",
    title: "Also press push-to-talk when not in a voice channel",
    description:
      "For the push-to-talk of other games or apps: the key is pressed for sounds played outside a call too. Needs \"Play sounds when not in a voice channel\".",
    default: false,
    onChange(v) { void pushConfig({ pttOutside: v }); },
  },
  pttKey: {
    type: "text",
    title: "Push-to-talk key",
    description:
      "The same key as in Discord's Voice & Video settings, for example F13, Ctrl+Shift+P, Numpad0 or 0x75. Mouse buttons are not supported. " +
      "Only this key is ever looked at, nothing else you type.",
    default: "",
    onChange(v) { void applyPtt({ pttKey: v }); },
  },
  pttVirtualKey: {
    type: "text",
    title: "Discord key (recommended: your own release never cuts a sound)",
    description:
      "Optional, and the most reliable way. Set a key you do not use, for example F13, here, and bind Discord's push-to-talk to THAT key. " +
      "The plugin then turns your push-to-talk key above into this key itself: Discord only ever sees this key, held while you hold yours or while a sound plays, " +
      "so letting go of your key can never interrupt a sound. Your own key then no longer reaches other programs while the plugin runs. " +
      "Needs a single plain key above (no Ctrl+...). Empty = the plugin presses your key itself and swallows your release (works only if Discord reads keys the ordinary way).",
    default: "",
    onChange(v) { void applyPtt({ pttVirtualKey: v }); },
  },
  pttKeep: {
    type: "switch",
    title: "Keep push-to-talk held until the sound ends",
    description:
      "If you let go of the key yourself while a sound plays, push-to-talk stays held until the sound is over. " +
      "It never lets go of the key while you are holding it yourself.",
    default: true,
    onChange(v) { void pushConfig({ pttKeep: v }); },
  },
  pttMute: {
    type: "switch",
    title: "Silence my microphone while a sound plays",
    description:
      "While push-to-talk is held for a sound, your real microphone is muted (unless you are holding the key yourself), so room noise does not go out with it. " +
      "Needs SoundboardGate.dll: run apo\\install.ps1 -Device \"<mic>\" -MicGate as administrator.",
    default: false,
    onChange(v) { void pushConfig({ pttMute: v }); },
  },
  pttLead: {
    type: "number", title: "Push-to-talk lead (ms)",
    description: "Wait this long after pressing the key before the sound starts, so its first moment is not cut. 0 to 1000", default: 100,
    onChange(v) { void pushConfig({ pttLead: v }); },
  },
  pttTail: {
    type: "number", title: "Push-to-talk tail (ms)",
    description: "Keep the key held this long after the sound ends. 0 to 2000", default: 150,
    onChange(v) { void pushConfig({ pttTail: v }); },
  },
  pttTest: { type: "button", title: "Test push-to-talk (2 s)", onPress() { void testPtt(); } },
  hotkeys: {
    type: "text",
    title: "Global hotkeys",
    description:
      "One per line: <keys> = <sound name or sound id>, for example \"Ctrl+Alt+1 = airhorn\". They work in any app. " +
      "Windows knows only Ctrl, Shift, Alt and Win (no left or right), and a combination another program already owns cannot be used. " +
      "Names are looked up in the default sounds and the sounds of your servers. Lines starting with # are ignored.",
    multiline: true,
    default: "",
    onChange(v) { void applyHotkeys({ hotkeys: v, notify: true }); },
  },
  hotkeysApply: { type: "button", title: "Apply hotkeys again", onPress() { allSounds = null; void applyHotkeys({ notify: true }); } },
  check: { type: "button", title: "Check the mixer", onPress() { void checkMixer(); } },
});

const say = (text) => phoenix.ui.toast("SoundboardAnywhere: " + text);
const errText = (e) => String(e?.message ?? e);

// ---- native library ----

let lib = null;
let libLoading = null;

async function native() {
  if (lib !== null) return lib;
  if (!phoenix.native) throw new Error("Accept the native library of this plugin first (plugin page in Settings > Sunbird).");
  libLoading ??= phoenix.native.load(DLL_URL, DLL_SHA256).then(
    (id) => (lib = id),
    (e) => { libLoading = null; throw e; },
  );
  return libLoading;
}

async function call(name, arg) {
  const id = await native();
  return phoenix.native.call(id, name, arg) ?? "";
}

async function checkMixer() {
  try {
    const answer = await call("sba_status");
    if (answer.startsWith("error")) say(answer.slice(6).trim());
    else if (answer.includes("mixer=1")) say("mixer is running");
    else say("the mixer is not running. It only runs while the microphone is open (be in a voice channel).");
    phoenix.log.info("status:", answer);
  } catch (e) {
    say(errText(e));
  }
}

// ---- voice state (outgoing voice state updates) ----
// null = unknown (plugin started while already in a call): nothing is refused until the state is known.

let inVoice = null;
let selfMute = false;
let selfDeaf = false;
let lastChannel = null;

// Hooks run newest first: put ours back after Discord has set up its own on joining a call, so it sees the key first.
let rehookRun = 0;
async function rehookAfterJoin() {
  const run = ++rehookRun;
  for (const wait of [1500, 3000]) {
    await phoenix.sleep(wait);
    if (run !== rehookRun || !pttReady || lib === null) return;
    try {
      const answer = await call("sba_ptt_rehook");
      if (answer !== "ok") phoenix.log.warn("rehook:", answer);
    } catch (e) {
      phoenix.log.warn("rehook:", errText(e));
    }
  }
}

function onVoiceState(payload) {
  try {
    const wasIn = inVoice === true && lastChannel === (payload?.channel_id ?? null);
    lastChannel = payload?.channel_id ?? null;
    inVoice = !!payload?.channel_id;
    if (inVoice && !wasIn) void rehookAfterJoin();
    selfMute = !!payload?.self_mute;
    selfDeaf = !!payload?.self_deaf;
    mixerKnownGood = false;
    void pushConfig({});
    void applyHotkeys({});
  } catch (e) {
    phoenix.log.warn("voice state:", errText(e));
  }
}

let removeVoiceHook = null;
try {
  removeVoiceHook = phoenix.gateway?.onSend?.(4, (payload) => { onVoiceState(payload); }) ?? null;
} catch (e) {
  phoenix.log.warn("voice state tracking is not available:", errText(e));
}

// ---- push-to-talk keys ----

const MODIFIERS = {
  ctrl: 0xa2, control: 0xa2, lctrl: 0xa2, rctrl: 0xa3,
  shift: 0xa0, lshift: 0xa0, rshift: 0xa1,
  alt: 0xa4, lalt: 0xa4, ralt: 0xa5, altgr: 0xa5,
  win: 0x5b, meta: 0x5b, super: 0x5b, cmd: 0x5b,
};

const NAMED_KEYS = {
  space: 0x20, tab: 0x09, enter: 0x0d, return: 0x0d, backspace: 0x08, escape: 0x1b, esc: 0x1b,
  capslock: 0x14, insert: 0x2d, delete: 0x2e, home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22,
  up: 0x26, down: 0x28, left: 0x25, right: 0x27,
  numpadmultiply: 0x6a, numpadadd: 0x6b, numpadsubtract: 0x6d, numpaddecimal: 0x6e, numpaddivide: 0x6f,
  scrolllock: 0x91, pause: 0x13, printscreen: 0x2c, numlock: 0x90,
  backquote: 0xc0, tilde: 0xc0, minus: 0xbd, equal: 0xbb, plus: 0xbb,
  bracketleft: 0xdb, bracketright: 0xdd, backslash: 0xdc, semicolon: 0xba, quote: 0xde, comma: 0xbc, period: 0xbe, slash: 0xbf,
};

// "Ctrl+Shift+F13" -> [0xa2, 0xa0, 0x7c], modifiers first. null for an unknown key.
function parseKeys(text) {
  const parts = String(text ?? "").split("+").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  const mods = [];
  let key = null;
  for (const raw of parts) {
    const p = raw.toLowerCase();
    let vk;
    if (p in MODIFIERS) vk = MODIFIERS[p];
    else if (/^0x[0-9a-f]{1,2}$/.test(p)) vk = parseInt(p, 16);
    else if (/^[a-z]$/.test(p)) vk = p.toUpperCase().charCodeAt(0);
    else if (/^[0-9]$/.test(p)) vk = p.charCodeAt(0);
    else if (/^f([1-9]|1[0-9]|2[0-4])$/.test(p)) vk = 0x6f + parseInt(p.slice(1), 10);
    else if (/^(numpad|num)[0-9]$/.test(p)) vk = 0x60 + parseInt(p.slice(-1), 10);
    else if (p in NAMED_KEYS) vk = NAMED_KEYS[p];
    if (vk === undefined || !(vk >= 1 && vk <= 254)) return null;
    if (Object.values(MODIFIERS).includes(vk) && !/^0x/.test(p)) mods.push(vk);
    else if (key === null) key = vk;
    else return null; // two real keys
  }
  return key === null ? mods : [...mods, key];
}

const clampMs = (value, max, fallback) => {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.max(0, Math.min(max, n)) : fallback;
};

let pttReady = false; // the native library knows a valid key
let pttWarned = false;

function pttActive() {
  return !!settings.ptt && pttReady && (inVoice !== false || !!settings.pttOutsideVoice);
}

// Gives the native library the key (or removes it). Values that a setting's onChange passes in
// override what the settings object still shows.
async function applyPtt(over = {}) {
  const on = over.ptt ?? settings.ptt;
  const keyText = String(over.pttKey ?? settings.pttKey ?? "").trim();
  const virtualText = String(over.pttVirtualKey ?? settings.pttVirtualKey ?? "").trim();
  pttReady = false;
  try {
    if (!on || !keyText) {
      if (lib !== null) { await call("sba_ptt_remap", ""); await call("sba_ptt_spec", ""); } // removes the keyboard hook
      return;
    }
    const keys = parseKeys(keyText);
    if (!keys) {
      say(`unknown push-to-talk key "${keyText}". Examples: F13, Ctrl+Shift+P, Numpad0, 0x75`);
      await call("sba_ptt_spec", "");
      return;
    }
    const answer = await call("sba_ptt_spec", keys.join(" "));
    if (answer !== "ok") {
      say("push-to-talk: " + answer.replace(/^error:\s*/, ""));
      return;
    }
    pttReady = true;
    // remap mode (see the setting): the native library swallows the real key and presses the Discord key itself
    let remapVk = "";
    if (virtualText) {
      const vk = parseKeys(virtualText);
      if (!vk || vk.length !== 1) say(`unknown Discord key "${virtualText}", remap mode is off. Examples: F13, F14`);
      else remapVk = String(vk[0]);
    }
    const remapAnswer = await call("sba_ptt_remap", remapVk);
    if (remapAnswer !== "ok") say("remap mode is off: " + remapAnswer.replace(/^error:\s*/, ""));
  } catch (e) {
    phoenix.log.warn("push-to-talk:", errText(e));
    if (!pttWarned) {
      pttWarned = true;
      say("push-to-talk: " + errText(e));
    }
  } finally {
    void pushConfig({ ptt: on });
  }
}

// Pushes the settings that the library needs for sounds it plays on its own (hotkeys).
async function pushConfig(over = {}) {
  if (lib === null) return;
  const pick = (k) => over[k] ?? settings[k];
  const outside = over.pttOutside ?? settings.pttOutsideVoice;
  const pttOn = !!pick("ptt") && pttReady && (inVoice !== false || !!outside);
  const lines = [
    ["volume", clampMs(pick("volume"), 100, 80)],
    ["monitor", pick("monitor") ? 1 : 0],
    ["monitorVolume", clampMs(pick("monitorVolume"), 100, 50)],
    ["ptt", pttOn ? 1 : 0],
    ["pttKeep", pick("pttKeep") ? 1 : 0],
    ["pttMute", pick("pttMute") ? 1 : 0],
    ["pttLead", clampMs(pick("pttLead"), 1000, 100)],
    ["pttTail", clampMs(pick("pttTail"), 2000, 150)],
  ];
  try {
    await call("sba_config", lines.map(([k, v]) => `${k}\t${v}`).join("\n"));
  } catch (e) {
    phoenix.log.warn("config:", errText(e));
  }
}

async function testPtt() {
  try {
    if (!settings.ptt) { say("turn on \"Hold push-to-talk while a sound plays\" first."); return; }
    if (!String(settings.pttKey ?? "").trim()) { say("enter your push-to-talk key first."); return; }
    await applyPtt();
    if (!pttReady) return; // applyPtt already said why
    const answer = await call("sba_ptt_hold", `${settings.pttKeep ? 1 : 0}\t${settings.pttMute ? 1 : 0}\t2000`);
    if (!answer.startsWith("ok")) {
      say("push-to-talk: " + answer.replace(/^error:\s*/, ""));
      return;
    }
    say(
      "holding push-to-talk for 2 s. Your speaking indicator should light up" +
        (answer.includes("nomute")
          ? ". Microphone mute is on, but mix.bin cannot be written: run apo\\install.ps1 -MicGate again."
          : ". Try letting go of your own key during the test: it should stay on until the 2 s are over."),
    );
    await phoenix.sleep(2300);
    const status = await call("sba_status");
    phoenix.log.info("ptt test:", status);
    const keys = /keys=(\S+)/.exec(status)?.[1] ?? "?";
    say(
      (status.includes("held=0") ? "push-to-talk test done, the key was released." : "push-to-talk is still held, press your key once to let go.") +
        ` Debug: hook=${/hook=(\d)/.exec(status)?.[1] ?? "?"} remap=${/remap=(\d)/.exec(status)?.[1] ?? "?"} your key down/up/swallowed=${keys}`,
    );
  } catch (e) {
    say(errText(e));
  }
}

// ---- playing ----

// Why a sound may not be played right now ("" = it may).
function refusal() {
  if (inVoice === false && !settings.allowWithoutVoice) return "join a voice channel first.";
  if (inVoice === true && settings.refuseMuted && (selfMute || selfDeaf)) return "you are muted or deafened in Discord, so nobody would hear the sound.";
  return "";
}

// extra arguments of sba_play: "<ptt>\t<keep>\t<mute>\t<lead ms>\t<tail ms>\t<own volume>"
function playArgs(own) {
  const on = pttActive();
  const lead = clampMs(settings.pttLead, 1000, 100);
  const tail = clampMs(settings.pttTail, 2000, 150);
  return `\t${on ? 1 : 0}\t${settings.pttKeep ? 1 : 0}\t${settings.pttMute ? 1 : 0}\t${lead}\t${tail}\t${own}`;
}

async function play(soundId, soundVolume) {
  const own = Math.max(0, Math.min(1, soundVolume ?? 1));
  const volume = own * (Math.max(0, Math.min(100, settings.volume)) / 100);
  const url = `https://cdn.discordapp.com/soundboard-sounds/${encodeURIComponent(soundId)}`;
  await native();
  await pushConfig({});
  const answer = await call("sba_play", `${volume}\t${url}${playArgs(own)}`);
  if (answer !== "ok") throw new Error(answer.replace(/^error:\s*/, "") || "native library did not answer");
  void reportResult();
}

// sba_play answers at once and downloads/decodes in the background, so its errors only show up in
// sba_status. Wait until the result changes (or 5 s pass) and tell the user if it failed.
let reportId = 0;
function lastOf(status) {
  const at = status.indexOf(" last=");
  return at < 0 ? "" : status.slice(at + 6);
}
async function reportResult() {
  const id = ++reportId;
  try {
    const before = lastOf(await call("sba_status"));
    let status = "";
    for (let waited = 0; waited < 5000; waited += 400) {
      await phoenix.sleep(400);
      if (id !== reportId) return; // a newer sound took over the reporting
      status = await call("sba_status");
      if (status.startsWith("error") || lastOf(status) !== before) break;
    }
    if (id !== reportId || !status) return;
    if (status.startsWith("error")) { say(status.replace(/^error:\s*/, "")); return; }
    const last = lastOf(status);
    const pttAt = last.indexOf("ptt-error=");
    if (pttAt >= 0) say("push-to-talk: " + last.slice(pttAt + 10).trim());
    if (last.startsWith("error")) say(last.replace(/^error:\s*/, ""));
    else if (status.includes("mixer=0")) say("sound sent, but the mixer is not running (be in a voice channel, check Equalizer APO).");
    phoenix.log.info("result:", status);
  } catch (e) {
    phoenix.log.warn("result check:", errText(e));
  }
}

// ---- sound lists ----

let defaults = null;
const guildSounds = new Map(); // guild id -> sounds
const channelGuild = new Map(); // channel id -> guild id

async function getJson(path) {
  const res = await phoenix.discord.get(path);
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return res.json();
}

async function loadDefaults() {
  try {
    defaults ??= await getJson("/soundboard-default-sounds");
  } catch (e) {
    phoenix.log.warn("default sounds:", errText(e));
  }
  return defaults ?? [];
}

async function loadGuild(guildId) {
  if (!guildSounds.has(guildId)) {
    const data = await getJson(`/guilds/${guildId}/soundboard-sounds`);
    guildSounds.set(guildId, Array.isArray(data) ? data : data.items ?? []);
  }
  return guildSounds.get(guildId);
}

async function soundsFor(channelId) {
  const all = [...(await loadDefaults())];
  if (channelId) {
    try {
      let guildId = channelGuild.get(channelId);
      if (guildId === undefined) {
        guildId = (await getJson(`/channels/${channelId}`)).guild_id ?? null;
        channelGuild.set(channelId, guildId);
      }
      if (guildId) all.push(...(await loadGuild(guildId)));
    } catch (e) {
      phoenix.log.warn("server sounds:", errText(e));
    }
  }
  return all;
}

// default sounds + the sounds of every server you are in (for hotkey names)
let allSounds = null;
async function loadAllSounds() {
  if (allSounds) return allSounds;
  const all = [...(await loadDefaults())];
  try {
    const guilds = await getJson("/users/@me/guilds");
    for (const g of Array.isArray(guilds) ? guilds : []) {
      try { all.push(...(await loadGuild(g.id))); } catch (e) { phoenix.log.warn(`sounds of ${g.id}:`, errText(e)); }
    }
  } catch (e) {
    phoenix.log.warn("server list:", errText(e));
  }
  allSounds = all;
  return all;
}

function findSound(sounds, text) {
  const lower = text.toLowerCase();
  return (
    sounds.find((s) => String(s.sound_id) === text) ??
    sounds.find((s) => String(s.name).toLowerCase() === lower) ??
    sounds.find((s) => String(s.name).toLowerCase().includes(lower))
  );
}

// sound volume of a sound whose lists were already loaded (the request itself only has the id)
function knownVolume(soundId) {
  const id = String(soundId);
  const all = [...(defaults ?? [])];
  for (const list of guildSounds.values()) all.push(...list);
  const v = Number(all.find((s) => String(s.sound_id) === id)?.volume);
  return Number.isFinite(v) ? v : 1;
}

// ---- global hotkeys (handled by the native library) ----

let hotkeyRun = 0;
// Values that a setting's onChange passes in override what the settings object still shows.
async function applyHotkeys(over = {}) {
  if (lib === null && !over.hotkeys && !String(settings.hotkeys ?? "").trim()) return;
  const run = ++hotkeyRun;
  const text = String(over.hotkeys ?? settings.hotkeys ?? "");
  const allow = over.allowWithoutVoice ?? settings.allowWithoutVoice;
  try {
    await native();
    const lines = text.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    // outside a call the keys are not taken from other programs, unless sounds may play there
    if (lines.length === 0 || (inVoice === false && !allow)) {
      await call("sba_hotkeys", "");
      return;
    }
    const entries = [];
    let sounds = null;
    for (const line of lines) {
      const eq = line.indexOf("=");
      if (eq < 0) { say(`hotkey line without "=": ${line}`); continue; }
      const keyText = line.slice(0, eq).trim();
      const soundText = line.slice(eq + 1).trim();
      const keys = parseKeys(keyText);
      if (!keys || !keys.some((k) => !Object.values(MODIFIERS).includes(k))) { say(`unknown hotkey "${keyText}"`); continue; }
      let soundId = null;
      let own = 1;
      if (/^\d{15,22}$/.test(soundText)) {
        soundId = soundText;
        own = knownVolume(soundText);
      } else {
        sounds ??= await loadAllSounds();
        const sound = findSound(sounds, soundText);
        if (!sound) { say(`no sound named "${soundText}" (hotkey ${keyText})`); continue; }
        soundId = String(sound.sound_id);
        own = Number.isFinite(Number(sound.volume)) ? Number(sound.volume) : 1;
      }
      entries.push({ keyText, line: `${keys.join(" ")}\t${soundId}\t${own}` });
    }
    if (run !== hotkeyRun) return; // newer settings took over
    await pushConfig({});
    const answer = await call("sba_hotkeys", entries.map((e) => e.line).join("\n"));
    if (!answer.startsWith("ok")) { say("hotkeys: " + answer.replace(/^error:\s*/, "")); return; }
    const failed = (/failed=([\d,]*)/.exec(answer)?.[1] ?? "").split(",").filter(Boolean).map(Number);
    if (failed.length > 0) say("these hotkeys are taken by another program: " + failed.map((i) => entries[i]?.keyText).join(", "));
    else if (over.notify) say(`${entries.length} hotkey${entries.length === 1 ? "" : "s"} active`);
    phoenix.log.info("hotkeys:", answer);
  } catch (e) {
    phoenix.log.warn("hotkeys:", errText(e));
    if (over.notify) say("hotkeys: " + errText(e));
  }
}

// ---- commands ----

const removeCommand = phoenix.commands.register({
  name: "sb",
  description: "Play a soundboard sound into your microphone",
  options: [
    {
      name: "sound",
      description: "Sound name",
      type: "text",
      required: true,
      async autocomplete(typed, ctx) {
        const needle = typed.trim().toLowerCase();
        const sounds = await soundsFor(ctx.channelId);
        return sounds
          .filter((s) => String(s.name).toLowerCase().includes(needle))
          .slice(0, 25)
          .map((s) => ({ name: s.name, value: s.sound_id }));
      },
    },
  ],
  async execute(args, ctx) {
    const text = (ctx.options?.sound ?? args ?? "").toString().trim();
    if (!text) return;
    const why = refusal();
    if (why) { ctx.reply("SoundboardAnywhere: " + why); return; }
    try {
      const sound = findSound(await soundsFor(ctx.channelId), text);
      if (sound) await play(String(sound.sound_id), sound.volume);
      else if (/^\d{15,22}$/.test(text)) await play(text, 1);
      else ctx.reply(`SoundboardAnywhere: no sound named "${text}".`);
    } catch (e) {
      ctx.reply("SoundboardAnywhere: " + errText(e));
    }
  },
});

const removeStopCommand = phoenix.commands.register({
  name: "sbstop",
  description: "Stop all sounds that SoundboardAnywhere is playing",
  async execute(args, ctx) {
    try { await call("sba_stop"); } catch (e) { ctx.reply("SoundboardAnywhere: " + errText(e)); }
  },
});

// ---- Discord's own soundboard button ----
// The button sends POST /channels/<id>/send-soundboard-sound, and Discord then plays the sound for everyone in the
// call. Answering that request ourselves (204) means it never leaves this device: only the copy that goes through
// Equalizer APO is heard. In "fallback" mode the request goes out and only a refusal by Discord is taken over.

let mixerKnownGood = false;
let mixerCheckedAt = 0;

// true when the sound would really reach the microphone: library loaded, mix.bin found and the mixer
// runs inside the Windows audio engine right now (it only runs while the microphone is open)
async function apoWorks() {
  try {
    const status = await call("sba_status");
    mixerKnownGood = status.startsWith("ok") && status.includes("mixer=1");
    mixerCheckedAt = Date.now();
    return mixerKnownGood;
  } catch (e) {
    return false;
  }
}

function routeNote(text) {
  phoenix.log.info("soundboard:", text);
  if (settings.routeToast) say(text);
}

let lastRequested = null; // { id, at } of the last button press, for "fallback"

const removeIntercept = phoenix.discord.onRequest({ method: "POST", pathSuffix: "/send-soundboard-sound" }, async (req) => {
  const mode = settings.discordSoundboard;
  if (mode === "never") return;
  const body = req.json();
  if (!body?.sound_id) return;
  const soundId = String(body.sound_id);

  if (mode === "fallback") {
    lastRequested = { id: soundId, at: Date.now() };
    return; // let Discord try first, see onResponse below
  }

  try {
    await native(); // waits for the library; throws if it is missing or not accepted
  } catch (e) {
    say(errText(e));
    return; // let Discord play it the normal way
  }
  if (mode === "apo" && !(await apoWorks())) {
    routeNote("the Equalizer APO mixer is not running, Discord plays the sound itself");
    return;
  }
  const why = refusal();
  if (why) { say(why); return { response: { status: 204, body: "" } }; }
  try {
    await play(soundId, knownVolume(soundId));
  } catch (e) {
    say(errText(e));
    if (mode === "apo") return; // it did not reach the microphone: let Discord play it
  }
  routeNote("Discord's soundboard redirected, the sound goes into your microphone");
  return { response: { status: 204, body: "" } };
});

const removeResponseHook = phoenix.discord.onResponse({ method: "POST", pathSuffix: "/send-soundboard-sound" }, async (res) => {
  if (settings.discordSoundboard !== "fallback") return;
  if (res.status < 400) { routeNote("Discord's soundboard played the sound"); return; }
  const wanted = lastRequested;
  lastRequested = null;
  if (!wanted || Date.now() - wanted.at > 15000) return;
  const why = refusal();
  if (why) { say(why); return; }
  try {
    await play(wanted.id, knownVolume(wanted.id));
    routeNote(`Discord refused the sound (HTTP ${res.status}), it goes into your microphone`);
    return { status: 204, body: "" };
  } catch (e) {
    say(errText(e));
  }
});

// load the library right away so the first sound is not delayed
if (phoenix.native) {
  native().then(
    async () => {
      await applyPtt();
      await pushConfig({});
      await applyHotkeys({});
    },
    (e) => phoenix.log.warn("native library:", errText(e)),
  );
}

phoenix.onUnload(() => {
  removeCommand();
  removeStopCommand();
  removeIntercept();
  removeResponseHook();
  try { removeVoiceHook?.(); } catch (e) { /* ignore */ }
  if (lib !== null) {
    // sba_stop also lets go of push-to-talk; unloading the library removes the keyboard hook and the hotkeys
    try { phoenix.native.call(lib, "sba_hotkeys", ""); } catch (e) { /* ignore */ }
    try { phoenix.native.call(lib, "sba_stop"); } catch (e) { /* ignore */ }
  }
});
