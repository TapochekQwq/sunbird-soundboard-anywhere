export const out = { lines: [], emitted: [], notes: [], logs: [], timers: [] };
export let settings = {};
export const setSettings = (s) => { settings = s; };
export function fromJs(value) {
  const nodes = [];
  const add = (v) => {
    const i = nodes.length; nodes.push({ tag: "null" });
    let n;
    if (v === null || v === undefined) n = { tag: "null" };
    else if (typeof v === "boolean") n = { tag: "bool", val: v };
    else if (typeof v === "bigint") n = { tag: "int", val: v };
    else if (typeof v === "number") n = Number.isInteger(v) ? { tag: "int", val: BigInt(v) } : { tag: "float", val: v };
    else if (typeof v === "string") n = { tag: "string", val: v };
    else if (Array.isArray(v)) n = { tag: "list", val: Uint32Array.from(v.map(add)) };
    else n = { tag: "map", val: Object.entries(v).map(([k, x]) => [add(k), add(x)]) };
    nodes[i] = n; return i;
  };
  add(value); return { nodes };
}
export const setting = (k) => (k in settings ? fromJs(settings[k]) : undefined);
export const appendData = (f, l) => { out.lines.push(l); };
export const log = (m) => out.logs.push(m);
export const notify = (t, b) => out.notes.push(t + ": " + b);
export const schedule = (ms, tag) => out.timers.push(tag);
export const emitDispatch = (t) => out.emitted.push(t);
export const channelGuild = () => undefined;
export const rest = (method, route) => {
  const body = route === "/soundboard-default-sounds" ? [{ sound_id: "111111111111111111", name: "airhorn", volume: 0.5 }]
    : route === "/users/@me/guilds" ? [] : null;
  if (!body) throw new Error("404 " + route);
  return { status: 200, body: fromJs(body), headers: [] };
};
export const cancelSchedule = () => {}; export const emitSend = () => {}; const f = () => {};
export { f as fetch, f as fetchWith, f as guildEmojis, f as kvGet, f as kvSet, f as pluginEnabled, f as requestQuery, f as restFiles, f as selfId, f as setPluginEnabled, f as t };
