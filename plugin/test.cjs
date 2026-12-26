const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const source = fs.readFileSync(__dirname + "/soundboard-anywhere.js", "utf8");
const calls = [], shortcuts = new Map(), storage = new Map();
let schema, intercept, cleanup, page, settings, voice, observed;
const posts = [];
const channel = { id: "15", type: 2, guild_id: "20", permission_overwrites: [] };
const api = {
  "/channels/15": channel,
  "/guilds/20": { id: "20", owner_id: "3", roles: [
    { id: "20", permissions: String((1n << 42n) | (1n << 45n)) }
  ]},
  "/users/@me/guilds/20/member": { roles: [] },
  "/users/@me/guilds?limit=200": [{ id: "20", name: "test" }],
  "/guilds/20/soundboard-sounds": { items: [{ sound_id: "111", name: "one", volume: 0.4 }] }
};
const phoenix = {
  settings: { define(s) {
    schema = s;
    return settings = Object.fromEntries(Object.entries(s).map(([k,v]) => [k,v.default]));
  }},
  discord: { onRequest(filter, handler) {
    assert.equal(filter.pathSuffix, "/send-soundboard-sound");
    intercept = handler;
  }, onResponse(filter, handler) {
    if (filter.pathSuffix === "/soundboard-sounds") observed = handler;
  }, async me() { return { id: "7", premium_type: 3 }; },
  async get(path) { return { ok: !!api[path], json: () => api[path] }; },
  async post(path, body) { posts.push([path, body.sound_id]); return { ok: true }; }},
  gateway: { onSend(op, fn) { assert.equal(op, 4); voice = fn; } },
  native: { load: async () => 0, call(id, name, arg) {
    assert.equal(id, 0);
    calls.push([name, arg]);
    return "ok";
  }},
  log: { info() {} }, sleep: async () => {}, onUnload(fn) { cleanup = fn; },
  storage: { get: k => storage.get(k), set: (k,v) => storage.set(k,v) },
  ui: {
    toast() {}, recordShortcut: async () => ({ key: "f10", ctrl: true }),
    addGlobalShortcut(s) { shortcuts.set(s.key, s); return () => shortcuts.delete(s.key); },
    openPage(p) { page = p; return { close() {} }; }
  }
};
const flush = () => new Promise(resolve => setImmediate(resolve));
(async () => {
  vm.runInNewContext(source, { phoenix });
  await flush();
  assert.deepEqual(calls.shift(), ["sba_ptt_spec", "134"]);
  const id = "1234567890123456789";
  for (const value of [id, `"${id}"`]) {
    assert.equal(intercept({ body: `{"sound_id":${value}}` }).response.status, 204);
    assert.deepEqual(calls.pop(), ["sba_play", `0.75\thttps://cdn.discordapp.com/soundboard-sounds/${id}\t1\t1\t0\t120\t150\t1`]);
    assert.deepEqual(calls.pop(), ["sba_config", "monitor\t0\nmonitorVolume\t50"]);
  }
  intercept({ body: '{"sound_id":"bad"}' });
  assert.equal(calls.length, 0);
  settings.unknownVoice = "outside";
  settings.sound = id;
  schema.test.onPress();
  assert.equal(calls.length, 0);
  settings.unknownVoice = "legacy";
  schema.bind.onPress();
  await flush();
  cleanup();
  assert.equal(shortcuts.size, 0);
  vm.runInNewContext(source, { phoenix });
  await flush();
  shortcuts.get("f10").run();
  assert.ok(calls.pop()[1].includes(id));
  schema.list.onPress();
  page.sections[0].buttons[1].onPress();
  assert.equal(shortcuts.size, 0);
  assert.equal(storage.get("bindings-v3").length, 0);
  settings.pttKey = "Ctrl+Shift+P";
  schema.pttKey.onChange(settings.pttKey);
  assert.deepEqual(calls.pop(), ["sba_ptt_spec", "162 160 80"]);
  settings.monitor = true;
  settings.monitorVolume = 31;
  settings.lead = 90;
  settings.tail = 220;
  settings.gate = true;
  settings.keep = false;
  settings.sound = "111";
  schema.catalog.onPress();
  await flush();
  page.sections[0].onChange("20");
  page.sections[1].buttons[0].onPress();
  await flush();
  assert.equal(page.sections[0].options[0].label, "one");
  page.sections[1].buttons[0].onPress();
  assert.deepEqual(calls.pop(), ["sba_play", "0.3\thttps://cdn.discordapp.com/soundboard-sounds/111\t1\t0\t1\t90\t220\t0.4"]);
  assert.deepEqual(calls.pop(), ["sba_config", "monitor\t1\nmonitorVolume\t31"]);
  voice({ channel_id: null });
  calls.length = 0;
  schema.test.onPress();
  assert.equal(calls.length, 0);
  settings.outside = true;
  schema.test.onPress();
  assert.ok(calls.pop()[1].includes("\t0\t0\t0\t90\t220"));
  settings.outsidePtt = true;
  schema.test.onPress();
  assert.ok(calls.pop()[1].includes("\t1\t0\t1\t90\t220"));
  settings.routing = "fallback";
  voice({ channel_id: "15", self_mute: true });
  calls.length = 0;
  schema.test.onPress();
  assert.equal(calls.length, 0);
  await flush();
  voice({ channel_id: "15", self_mute: false });
  schema.test.onPress();
  assert.deepEqual(posts, [["/channels/15/send-soundboard-sound","111"]]);
  const request = { path: "/channels/15/send-soundboard-sound", body: '{"sound_id":"111"}' };
  assert.equal(intercept(request), undefined);
  observed({ status: 200, path: "/guilds/30/soundboard-sounds", json: () => [{ sound_id: "222", volume: 1 }] });
  assert.equal(intercept({ ...request, body: '{"sound_id":"222"}' }).response.status, 204);
  channel.permission_overwrites = [{ type: 1, id: "7", allow: "0", deny: String(1n << 42n) }];
  voice({ channel_id: null });
  voice({ channel_id: "15" });
  await flush();
  assert.equal(intercept(request).response.status, 204);
  assert.equal(posts.length, 1);
  channel.type = 13;
  channel.permission_overwrites = [];
  voice({ channel_id: null });
  voice({ channel_id: "15" });
  await flush();
  assert.equal(intercept(request).response.status, 204);
  assert.equal(posts.length, 1);
  settings.pttEnabled = false;
  settings.routing = "always";
  schema.test.onPress();
  assert.ok(calls.pop()[1].includes("\t0\t0\t0\t90\t220"));
  voice({ channel_id: "15", self_deaf: true });
  calls.length = 0;
  schema.test.onPress();
  assert.equal(calls.length, 0);
  cleanup();
})().catch(e => { console.error(e); process.exitCode = 1; });
