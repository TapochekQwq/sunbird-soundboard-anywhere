// SoundboardAnywhere for PhoeCord (port of the Vencord plugin, Windows, Equalizer APO mode only).
//
// A PhoeCord plugin is a sandbox: it cannot write the Equalizer APO mix file, play audio or watch the keyboard.
// So this plugin only decides, and tells the helper program (sba-helper.exe) what to do by appending one line
// per order to commands.log in its own data folder. The helper does the audio, push-to-talk, hotkeys and monitor.
//
// SPDX-License-Identifier: GPL-3.0-or-later

import { appendData, channelGuild, emitDispatch, log, notify, rest, schedule, setting } from "phoecord:plugin/host@1.0.0";
import type { Kind, ManifestInfo, PluginEvent, PluginOutcome } from "phoecord:plugin/plugin@1.0.0";
import type { Tree } from "phoecord:plugin/types@1.0.0";
import { fromJs, toJs } from "./tree";

// ---- outcomes ----

const pass: PluginOutcome = { verdict: { tag: "pass" }, payload: undefined, extra: [] };
const reply204: PluginOutcome = { verdict: { tag: "reply", val: { status: 204, body: undefined } }, payload: undefined, extra: [] };
const changed = (tree: Tree): PluginOutcome => ({ verdict: { tag: "changed" }, payload: tree, extra: [] });

export function manifest(): ManifestInfo {
  return {
    id: "soundboard_anywhere",
    name: "SoundboardAnywhere",
    version: "0.1.0",
    description: "Plays soundboard sounds into your real microphone through the sba-helper program",
    authors: ["MagicKey08", "yash", "TapochekQwq"],
    vencord: undefined,
    layers: ["network"],
    api: 1,
  };
}

export function wants(_kind: Kind): boolean {
  return true; // plugin.toml already narrows the events
}

// ---- settings: [plugins.soundboard_anywhere] in config.toml ----

type Settings = {
  volume: number;
  route: string; // always | fallback | never
  notify: boolean;
  allowWithoutVoice: boolean;
  refuseMuted: boolean;
  monitor: boolean;
  monitorVolume: number;
  ptt: boolean;
  pttKey: string;
  pttVirtualKey: string;
  pttKeep: boolean;
  pttMute: boolean;
  pttLead: number;
  pttTail: number;
  pttOutsideVoice: boolean;
  hotkeys: string[];
};

function raw(key: string): unknown {
  try {
    const tree = setting(key);
    return tree === undefined ? undefined : toJs(tree);
  } catch (_e) {
    return undefined;
  }
}
const num = (key: string, fallback: number, lo: number, hi: number): number => {
  const v = Number(raw(key));
  return Number.isFinite(v) ? Math.max(lo, Math.min(hi, Math.round(v))) : fallback;
};
const bool = (key: string, fallback: boolean): boolean => {
  const v = raw(key);
  return typeof v === "boolean" ? v : fallback;
};
const str = (key: string, fallback: string): string => {
  const v = raw(key);
  return typeof v === "string" ? v.trim() : fallback;
};

function readSettings(): Settings {
  const hk = raw("hotkeys");
  const lines = Array.isArray(hk) ? hk.map(String) : typeof hk === "string" ? hk.split("\n") : [];
  const route = str("route", "always");
  return {
    volume: num("volume", 80, 0, 100),
    route: route === "fallback" || route === "never" ? route : "always",
    notify: bool("notify", true),
    allowWithoutVoice: bool("allow_without_voice", false),
    refuseMuted: bool("refuse_muted", true),
    monitor: bool("monitor", false),
    monitorVolume: num("monitor_volume", 50, 0, 100),
    ptt: bool("ptt", false),
    pttKey: str("ptt_key", ""),
    pttVirtualKey: str("ptt_virtual_key", ""),
    pttKeep: bool("ptt_keep", true),
    pttMute: bool("ptt_mute", false),
    pttLead: num("ptt_lead", 100, 0, 1000),
    pttTail: num("ptt_tail", 150, 0, 2000),
    pttOutsideVoice: bool("ptt_outside_voice", false),
    hotkeys: lines.map((l) => l.trim()).filter((l) => l && !l.startsWith("#")),
  };
}

// ---- keys ----

const MODIFIERS: Record<string, number> = {
  ctrl: 0xa2, control: 0xa2, lctrl: 0xa2, rctrl: 0xa3,
  shift: 0xa0, lshift: 0xa0, rshift: 0xa1,
  alt: 0xa4, lalt: 0xa4, ralt: 0xa5, altgr: 0xa5,
  win: 0x5b, meta: 0x5b, super: 0x5b, cmd: 0x5b,
};
const NAMED_KEYS: Record<string, number> = {
  space: 0x20, tab: 0x09, enter: 0x0d, return: 0x0d, backspace: 0x08, escape: 0x1b, esc: 0x1b,
  capslock: 0x14, insert: 0x2d, delete: 0x2e, home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22,
  up: 0x26, down: 0x28, left: 0x25, right: 0x27,
  numpadmultiply: 0x6a, numpadadd: 0x6b, numpadsubtract: 0x6d, numpaddecimal: 0x6e, numpaddivide: 0x6f,
  scrolllock: 0x91, pause: 0x13, printscreen: 0x2c, numlock: 0x90,
  backquote: 0xc0, tilde: 0xc0, minus: 0xbd, equal: 0xbb, plus: 0xbb,
  bracketleft: 0xdb, bracketright: 0xdd, backslash: 0xdc, semicolon: 0xba, quote: 0xde, comma: 0xbc, period: 0xbe, slash: 0xbf,
};
const MOD_VALUES = Object.values(MODIFIERS);

// "Ctrl+Shift+F13" -> [0xa2, 0xa0, 0x7c], modifiers first; null for an unknown key.
function parseKeys(text: string): number[] | null {
  const parts = String(text ?? "").split("+").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  const mods: number[] = [];
  let key: number | null = null;
  for (const rawPart of parts) {
    const p = rawPart.toLowerCase();
    let vk: number | undefined;
    if (p in MODIFIERS) vk = MODIFIERS[p];
    else if (/^0x[0-9a-f]{1,2}$/.test(p)) vk = parseInt(p, 16);
    else if (/^[a-z]$/.test(p)) vk = p.toUpperCase().charCodeAt(0);
    else if (/^[0-9]$/.test(p)) vk = p.charCodeAt(0);
    else if (/^f([1-9]|1[0-9]|2[0-4])$/.test(p)) vk = 0x6f + parseInt(p.slice(1), 10);
    else if (/^(numpad|num)[0-9]$/.test(p)) vk = 0x60 + parseInt(p.slice(-1), 10);
    else if (p in NAMED_KEYS) vk = NAMED_KEYS[p];
    if (vk === undefined || !(vk >= 1 && vk <= 254)) return null;
    if (MOD_VALUES.includes(vk) && !/^0x/.test(p)) mods.push(vk);
    else if (key === null) key = vk;
    else return null; // two real keys
  }
  return key === null ? mods : [...mods, key];
}

// ---- orders for the helper ----

let helperWrites = 0;
function order(name: string, arg: string): void {
  try {
    appendData("commands.log", `${name}\t${arg.replace(/\r/g, "").replace(/\n/g, "\x1e")}`);
    helperWrites += 1;
  } catch (e) {
    if (helperWrites === 0) log(`cannot write commands.log: ${String(e)}`);
    helperWrites += 1;
  }
}

function say(s: Settings, title: string, body: string): void {
  log(`${title}: ${body}`);
  if (!s.notify) return;
  try {
    notify(title, body);
  } catch (_e) {
    /* rate limited or no right */
  }
}

// ---- voice state (outgoing voice state updates, op 4) ----
// null = unknown (the plugin started while you were already in a call): nothing is refused until the state is known.

let inVoice: boolean | null = null;
let selfMute = false;
let selfDeaf = false;

function onVoiceState(payload: Tree): void {
  const d = (toJs(payload) as { d?: Record<string, unknown> } | null)?.d ?? {};
  const was = inVoice;
  inVoice = d.channel_id !== null && d.channel_id !== undefined;
  selfMute = d.self_mute === true;
  selfDeaf = d.self_deaf === true;
  if (inVoice && was !== true) {
    // hooks run newest first: have the helper put its keyboard hook back after Discord has set up its own
    try { schedule(1500n, "rehook1"); schedule(4000n, "rehook2"); } catch (_e) { /* timers are optional */ }
  }
}

function refusal(s: Settings): string {
  if (inVoice === false && !s.allowWithoutVoice) return "join a voice channel first.";
  if (inVoice === true && s.refuseMuted && (selfMute || selfDeaf)) return "you are muted or deafened in Discord, so nobody would hear the sound.";
  return "";
}

// ---- push the settings to the helper (only what changed) ----

let sentConfig = "";
let sentPtt = "";
let sentHotkeys = "";

function pttKeys(s: Settings): { spec: number[]; remap: number | null; ok: boolean } {
  if (!s.ptt || !s.pttKey) return { spec: [], remap: null, ok: false };
  const spec = parseKeys(s.pttKey);
  if (!spec) return { spec: [], remap: null, ok: false };
  let remap: number | null = null;
  if (s.pttVirtualKey) {
    const v = parseKeys(s.pttVirtualKey);
    if (v && v.length === 1) remap = v[0];
  }
  return { spec, remap, ok: true };
}

const pttActive = (s: Settings): boolean => pttKeys(s).ok && (inVoice !== false || s.pttOutsideVoice);

function sync(s: Settings): void {
  const lines: Array<[string, number]> = [
    ["volume", s.volume],
    ["monitor", s.monitor ? 1 : 0],
    ["monitorVolume", s.monitorVolume],
    ["ptt", pttActive(s) ? 1 : 0],
    ["pttKeep", s.pttKeep ? 1 : 0],
    ["pttMute", s.pttMute ? 1 : 0],
    ["pttLead", s.pttLead],
    ["pttTail", s.pttTail],
  ];
  const config = lines.map(([k, v]) => `${k}\t${v}`).join("\n");
  const keys = pttKeys(s);
  const ptt = `${keys.spec.join(" ")}|${keys.remap ?? ""}`;
  // the helper wants ptt_spec before ptt_remap, and both before config
  if (ptt !== sentPtt) {
    order("ptt_spec", keys.spec.join(" "));
    order("ptt_remap", keys.remap === null ? "" : String(keys.remap));
    sentPtt = ptt;
  }
  if (config !== sentConfig) {
    order("config", config);
    sentConfig = config;
  }
}

// ---- sound lists ----

type Sound = { sound_id: string; name: string; volume: number };
let defaults: Sound[] | null = null;
let guildIds: string[] | null = null;
const guildSounds = new Map<string, Sound[]>();
const failedGuilds = new Set<string>();

function getJson(route: string): unknown {
  try {
    const res = rest("GET", route, undefined);
    if (res.status < 200 || res.status > 299 || !res.body) return null;
    return toJs(res.body);
  } catch (e) {
    log(`GET ${route}: ${String(e)}`);
    return null;
  }
}

const asSound = (x: unknown): Sound | null => {
  const o = x as Record<string, unknown> | null;
  if (!o || o.sound_id === undefined || o.sound_id === null) return null;
  const v = Number(o.volume);
  return { sound_id: String(o.sound_id), name: String(o.name ?? ""), volume: Number.isFinite(v) ? v : 1 };
};
const asSounds = (data: unknown): Sound[] => {
  const list = Array.isArray(data) ? data : Array.isArray((data as { items?: unknown })?.items) ? (data as { items: unknown[] }).items : [];
  return list.map(asSound).filter((x): x is Sound => x !== null);
};

function loadDefaults(): Sound[] {
  if (defaults === null) {
    const data = getJson("/soundboard-default-sounds");
    if (data === null) return [];
    defaults = asSounds(data);
  }
  return defaults;
}

function loadGuild(guildId: string): Sound[] {
  const have = guildSounds.get(guildId);
  if (have) return have;
  if (failedGuilds.has(guildId)) return [];
  const data = getJson(`/guilds/${guildId}/soundboard-sounds`);
  if (data === null) { failedGuilds.add(guildId); return []; }
  const list = asSounds(data);
  guildSounds.set(guildId, list);
  return list;
}

function soundsFor(channelId: string | null): Sound[] {
  const all = [...loadDefaults()];
  if (channelId) {
    try {
      const guild = channelGuild(BigInt(channelId));
      if (guild !== undefined) all.push(...loadGuild(String(guild)));
    } catch (_e) {
      /* a DM or an unknown channel */
    }
  }
  return all;
}

function findSound(sounds: Sound[], text: string): Sound | undefined {
  const lower = text.toLowerCase();
  return (
    sounds.find((s) => s.sound_id === text) ??
    sounds.find((s) => s.name.toLowerCase() === lower) ??
    sounds.find((s) => s.name.toLowerCase().includes(lower))
  );
}

function knownVolume(soundId: string): number {
  const all: Sound[] = [...(defaults ?? [])];
  for (const list of guildSounds.values()) all.push(...list);
  return all.find((s) => s.sound_id === soundId)?.volume ?? 1;
}

// Hotkey names need every server's sounds. At most 4 requests per call (Discord API limit of the host).
let hotkeyResolveDone = false;
function resolveStep(): void {
  let budget = 4;
  if (defaults === null && budget > 0) { loadDefaults(); budget -= 1; }
  if (guildIds === null && budget > 0) {
    const data = getJson("/users/@me/guilds");
    guildIds = Array.isArray(data) ? data.map((g) => String((g as { id?: unknown }).id)) : [];
    budget -= 1;
  }
  for (const id of guildIds ?? []) {
    if (budget <= 0) return;
    if (guildSounds.has(id) || failedGuilds.has(id)) continue;
    loadGuild(id);
    budget -= 1;
  }
  hotkeyResolveDone = true;
}

function syncHotkeys(s: Settings): void {
  const active = s.hotkeys.length > 0 && !(inVoice === false && !s.allowWithoutVoice);
  const lines: string[] = [];
  if (active) {
    if (!hotkeyResolveDone) resolveStep();
    const all: Sound[] = [...(defaults ?? [])];
    for (const list of guildSounds.values()) all.push(...list);
    for (const entry of s.hotkeys) {
      const eq = entry.indexOf("=");
      if (eq < 0) continue;
      const keys = parseKeys(entry.slice(0, eq).trim());
      const target = entry.slice(eq + 1).trim();
      if (!keys || !target || keys.every((k) => MOD_VALUES.includes(k))) continue;
      let id: string | null = null;
      let own = 1;
      if (/^\d{15,22}$/.test(target)) { id = target; own = knownVolume(target); }
      else {
        const sound = findSound(all, target);
        if (sound) { id = sound.sound_id; own = sound.volume; }
      }
      if (id) lines.push(`${keys.join(" ")}\t${id}\t${own}`);
    }
  }
  const text = lines.join("\n");
  if (text !== sentHotkeys) {
    order("hotkeys", text);
    sentHotkeys = text;
  }
}

// ---- playing ----

function play(s: Settings, soundId: string, own: number): void {
  const o = Math.max(0, Math.min(1, own));
  const gain = o * (s.volume / 100);
  const url = `https://cdn.discordapp.com/soundboard-sounds/${soundId}`;
  sync(s);
  const on = pttActive(s);
  order("play", `${gain}\t${url}\t${on ? 1 : 0}\t${s.pttKeep ? 1 : 0}\t${s.pttMute ? 1 : 0}\t${s.pttLead}\t${s.pttTail}\t${o}`);
}

// ---- the /sb and /sbstop commands ----

const APP_ID = "1000000000000000011";
const SB_ID = "1000000000000000012";
const STOP_ID = "1000000000000000013";

const command = (id: string, name: string, description: string, options: unknown[]) => ({
  id, application_id: APP_ID, version: id, type: 1, name, description,
  dm_permission: true, integration_types: [0, 1], contexts: [0, 1, 2], global_popularity_rank: 1, nsfw: false, options,
});

function addCommands(payload: Tree): PluginOutcome {
  const body = toJs(payload) as { application_commands?: Array<{ id?: unknown }>; applications?: Array<Record<string, unknown>> } | null;
  if (!body || !Array.isArray(body.application_commands)) return pass;
  if (body.application_commands.some((c) => String(c.id) === SB_ID)) return pass;
  body.application_commands.push(
    command(SB_ID, "sb", "Play a soundboard sound into your microphone", [
      { type: 3, name: "sound", description: "Sound name or id", required: true },
    ]),
    command(STOP_ID, "sbstop", "Stop the sounds SoundboardAnywhere is playing", []),
  );
  if (!Array.isArray(body.applications)) body.applications = [];
  if (!body.applications.some((a) => String(a.id) === APP_ID)) {
    body.applications.push({ id: APP_ID, name: "SoundboardAnywhere", icon: null, description: "Local to your client", bot_id: APP_ID, flags: 0 });
  }
  return changed(fromJs(body));
}

function localAnswer(interaction: Record<string, unknown>, text: string): void {
  const nonce = interaction.nonce !== undefined && /^\d+$/.test(String(interaction.nonce)) ? BigInt(String(interaction.nonce)) : null;
  try {
    if (nonce !== null) {
      // the client waits for this, without it the command ends in "did not respond"
      emitDispatch(fromJs({ op: 0, s: null, t: "INTERACTION_SUCCESS", d: { nonce: String(nonce), id: String(nonce + 2n) } }));
    }
    if (!text || nonce === null) return;
    const ms = Number((nonce >> 22n) + 1420070400000n);
    const msg: Record<string, unknown> = {
      id: String(nonce + 1n), type: 0, content: text, flags: 64, tts: false, pinned: false, mention_everyone: false,
      mentions: [], mention_roles: [], attachments: [], embeds: [], components: [],
      timestamp: new Date(ms).toISOString(), edited_timestamp: null,
      author: { id: APP_ID, username: "SoundboardAnywhere", discriminator: "0000", avatar: null, bot: true },
    };
    if (interaction.channel_id !== undefined) msg.channel_id = String(interaction.channel_id);
    if (interaction.guild_id !== undefined) msg.guild_id = String(interaction.guild_id);
    emitDispatch(fromJs({ op: 0, s: null, t: "MESSAGE_CREATE", d: msg }));
  } catch (e) {
    log(`local answer: ${String(e)}`);
  }
}

function onInteraction(s: Settings, payload: Tree): PluginOutcome {
  const body = toJs(payload) as Record<string, unknown> | null;
  const data = body?.data as { name?: unknown; options?: Array<{ name?: unknown; value?: unknown }> } | undefined;
  if (!body || !data || (data.name !== "sb" && data.name !== "sbstop")) return pass;
  if (body.application_id !== undefined && String(body.application_id) !== APP_ID) return pass;
  if (body.type !== undefined && Number(body.type) !== 2) return pass; // autocomplete and others are not ours
  if (data.name === "sbstop") {
    order("stop", "");
    localAnswer(body, "");
    return reply204;
  }
  const text = String(data.options?.find((o) => o.name === "sound")?.value ?? "").trim();
  const why = refusal(s);
  if (why) { localAnswer(body, `SoundboardAnywhere: ${why}`); return reply204; }
  const channel = body.channel_id !== undefined ? String(body.channel_id) : null;
  const sound = text ? findSound(soundsFor(channel), text) : undefined;
  if (sound) { play(s, sound.sound_id, sound.volume); localAnswer(body, ""); }
  else if (/^\d{15,22}$/.test(text)) { play(s, text, 1); localAnswer(body, ""); }
  else localAnswer(body, `SoundboardAnywhere: no sound named "${text}".`);
  return reply204;
}

// ---- Discord's own soundboard button ----
// POST /channels/<id>/send-soundboard-sound: "always" answers it here (nothing reaches Discord, so Discord plays it for
// nobody) and the sound goes into your microphone instead. "fallback" lets Discord try first and only plays the sound
// through the microphone when Discord refuses it. "never" leaves the button alone.

let lastRequested: string | null = null;

function onSoundboardRequest(s: Settings, payload: Tree | undefined): PluginOutcome {
  if (s.route === "never" || !payload) return pass;
  const body = toJs(payload) as { sound_id?: unknown } | null;
  if (!body || body.sound_id === undefined || body.sound_id === null) return pass;
  const soundId = String(body.sound_id);
  if (s.route === "fallback") { lastRequested = soundId; return pass; }
  const why = refusal(s);
  if (why) { say(s, "SoundboardAnywhere", why); return reply204; }
  play(s, soundId, knownVolume(soundId));
  return reply204;
}

function onSoundboardResponse(s: Settings, status: number): PluginOutcome {
  if (s.route !== "fallback" || status < 400 || lastRequested === null) return pass;
  const soundId = lastRequested;
  lastRequested = null;
  const why = refusal(s);
  if (why) { say(s, "SoundboardAnywhere", why); return pass; }
  play(s, soundId, knownVolume(soundId));
  return pass;
}

// ---- events ----

let timerArmed = false;
function armTimer(): void {
  if (timerArmed) return;
  try { schedule(5000n, "sync"); timerArmed = true; } catch (_e) { /* timers are optional */ }
}

const isCommandList = (route: string): boolean =>
  /\/application-commands\/search$/.test(route) || /\/application-command-index$/.test(route);

export function onEvent(event: PluginEvent): PluginOutcome {
  const s = readSettings();
  try {
    switch (event.tag) {
      case "send":
        if (event.val.op === 4n) { onVoiceState(event.val.payload); sync(s); syncHotkeys(s); armTimer(); }
        return pass;
      case "dispatch": {
        if (event.val.name === "READY") { sync(s); syncHotkeys(s); armTimer(); return pass; }
        if (event.val.name === "PHOECORD_TIMER") {
          const tag = String((toJs(event.val.payload) as { d?: { tag?: unknown } } | null)?.d?.tag ?? "");
          timerArmed = false;
          if (tag === "rehook1" || tag === "rehook2") order("ptt_rehook", "");
          sync(s);
          syncHotkeys(s);
          armTimer();
        }
        return pass;
      }
      case "rest-request": {
        const { method, route, body } = event.val;
        if (method === "POST" && route.endsWith("/send-soundboard-sound")) { sync(s); return onSoundboardRequest(s, body); }
        if (method === "POST" && route.replace(/\/$/, "") === "/interactions" && body) { sync(s); return onInteraction(s, body); }
        return pass;
      }
      case "rest-response": {
        const { method, route, status, body } = event.val;
        if (method === "POST" && route.endsWith("/send-soundboard-sound")) return onSoundboardResponse(s, status);
        if (method === "GET" && status === 200 && isCommandList(route)) return addCommands(body);
        return pass;
      }
      default:
        return pass;
    }
  } catch (e) {
    log(`error: ${String(e)}`);
    return pass;
  }
}
