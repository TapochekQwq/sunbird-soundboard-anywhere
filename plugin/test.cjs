const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const source = fs.readFileSync(__dirname + "/soundboard-anywhere.js", "utf8");
const calls = [], shortcuts = new Map(), storage = new Map();
let schema, intercept, cleanup, page, board, voice, observed;
const legacy = { volume: 75, pttKey: "F23", lead: 120, tail: 175 };
const posts = [];
const channel = { id: "15", type: 2, guild_id: "20", permission_overwrites: [] };
const api = {
  "/channels/15": channel,
  "/guilds/20": { id: "20", owner_id: "3", roles: [
    { id: "20", permissions: String((1n << 42n) | (1n << 45n)) }
  ]},
  "/users/@me/guilds/20/member": { roles: [] },
  "/soundboard-default-sounds": [],
  "/users/@me/guilds?limit=200": [{ id: "20", name: "test" }],
  "/guilds/20/soundboard-sounds": { items: [{ sound_id: "111", name: "one", volume: 0.4 }] }
};
const phoenix = {
  settings: { define(s) {
    schema = s;
    return Object.fromEntries(Object.entries(s).map(([k,v]) => [k,legacy[k] ?? v.default]));
  }},
  discord: { onRequest(filter, handler) {
    assert.equal(filter.pathSuffix, "/send-soundboard-sound");
    intercept = handler;
  }, onResponse(filter, handler) {
    if (filter.pathSuffix === "/soundboard-sounds") observed = handler;
  }, async me() { return { id: "7", premium_type: 3 }; },
  async get(path) { return { ok: !!api[path], status: api[path] ? 200 : 404, json: () => api[path] }; },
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
    showFloatingPanel(p) { board = p; return { update(n) { board = n; return true; }, close() {} }; },
    openPage(p) { page = p; return { close() {} }; }
  }
};
const flush = () => new Promise(resolve => setImmediate(resolve));
function press(group, title) {
  schema[group].onPress();
  const section = page.sections.find(s => (s.title || s.buttons[0].label).startsWith(title));
  assert.ok(section, title);
  section.buttons[0].onPress();
}
function edit(group, title, text) {
  press(group, title);
  page.sections[0].onInput(text);
  page.sections[1].buttons[0].onPress();
}
const testSound = () => press("choose", "Воспроизвести");
(async () => {
  vm.runInNewContext(source, { phoenix });
  await flush();
  assert.ok(Object.values(schema).every(s => s.type === "button"));
  assert.equal(page, undefined);
  assert.deepEqual(calls.shift(), ["sba_ptt_spec", "134"]);
  const id = "1234567890123456789";
  for (const value of [id, `"${id}"`]) {
    assert.equal(intercept({ body: `{"sound_id":${value}}` }).response.status, 204);
    assert.deepEqual(calls.pop(), ["sba_play", `0.75\thttps://cdn.discordapp.com/soundboard-sounds/${id}\t1\t1\t0\t120\t175\t1`]);
    assert.deepEqual(calls.pop(), ["sba_config", "monitor\t0\nmonitorVolume\t50"]);
  }
  intercept({ body: '{"sound_id":"bad"}' });
  assert.equal(calls.length, 0);
  press("route", "Пока Sunbird");
  edit("choose", "ID звука", id);
  testSound();
  assert.equal(calls.length, 0);
  press("route", "Пока Sunbird");
  schema.bind.onPress();
  await flush();
  cleanup();
  assert.equal(shortcuts.size, 0);
  vm.runInNewContext(source, { phoenix });
  await flush();
  press("route", "Пока Sunbird");
  assert.equal(storage.get("preferences-v1").unknownVoice, "outside");
  assert.equal(storage.get("preferences-v1").tail, 175);
  press("route", "Пока Sunbird");
  shortcuts.get("f10").run();
  assert.ok(calls.pop()[1].includes(id));
  schema.list.onPress();
  page.sections[0].buttons[1].onPress();
  assert.equal(shortcuts.size, 0);
  assert.equal(storage.get("bindings-v3").length, 0);
  edit("ptt", "Клавиша", "Ctrl+Shift+P");
  assert.deepEqual(calls.pop(), ["sba_ptt_spec", "162 160 80"]);
  press("audio", "Слышать");
  edit("audio", "Громкость у себя", "31");
  edit("ptt", "Пауза", "90");
  edit("ptt", "Пауза", "900");
  assert.equal(storage.get("preferences-v1").lead, 90);
  edit("ptt", "Удерживать после", "220");
  press("ptt", "Глушить");
  press("ptt", "Удерживать PTT после");
  edit("choose", "ID звука", "111");
  // Панель: загрузка, поиск, запуск, избранное и бинд.
  schema.catalog.onPress();
  for (let i = 0; i < 10; i++) await flush();
  const all = () => board.sections.flatMap(s => s.buttons || []);
  const click = text => { const b = all().find(b => b.label.includes(text)); assert.ok(b, text); b.onPress(); };
  const search = text => board.sections[0].onInput(text);
  search("zzz");
  assert.ok(!all().some(b => b.label.includes("one")));
  search("ONE");
  click("one");
  assert.deepEqual(calls.pop(), ["sba_play", "0.3\thttps://cdn.discordapp.com/soundboard-sounds/111\t1\t0\t1\t90\t220\t0.4"]);
  assert.deepEqual(calls.pop(), ["sba_config", "monitor\t1\nmonitorVolume\t31"]);
  click("В избранное");
  click("one");
  assert.deepEqual(Array.from(storage.get("favorites-v1")), ["111"]);
  click("⌨ Бинд");
  click("one");
  board.sections[2].onInput("Ctrl+Alt+Q");
  click("Назначить");
  assert.ok(shortcuts.has("q"));
  assert.ok(all().some(b => b.label.includes("Ctrl+Alt+Q")));
  assert.equal(storage.get("catalog-v1")[0].name, "one");
  click("+10");
  assert.equal(storage.get("preferences-v1").volume, 85);
  click("−10");
  calls.length = 0;
  voice({ channel_id: null });
  calls.length = 0;
  testSound();
  assert.equal(calls.length, 0);
  press("route", "Играть через");
  testSound();
  assert.ok(calls.pop()[1].includes("\t0\t0\t0\t90\t220"));
  press("route", "Нажимать PTT");
  testSound();
  assert.ok(calls.pop()[1].includes("\t1\t0\t1\t90\t220"));
  press("route", "Маршрут звука");
  voice({ channel_id: "15", self_mute: true });
  calls.length = 0;
  testSound();
  assert.equal(calls.length, 0);
  await flush();
  voice({ channel_id: "15", self_mute: false });
  testSound();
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
  press("ptt", "Удерживать PTT для");
  press("route", "Маршрут звука");
  testSound();
  assert.ok(calls.pop()[1].includes("\t0\t0\t0\t90\t220"));
  voice({ channel_id: "15", self_deaf: true });
  calls.length = 0;
  testSound();
  assert.equal(calls.length, 0);
  cleanup();
})().catch(e => { console.error(e); process.exitCode = 1; });
