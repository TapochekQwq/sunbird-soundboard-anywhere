const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const source = fs.readFileSync(__dirname + "/soundboard-anywhere.js", "utf8");
const calls = [], shortcuts = new Map(), storage = new Map();
let schema, intercept, cleanup, page;
const phoenix = {
  settings: { define(s) {
    schema = s;
    return Object.fromEntries(Object.entries(s).map(([k,v]) => [k,v.default]));
  }},
  discord: { onRequest(filter, handler) {
    assert.equal(filter.pathSuffix, "/send-soundboard-sound");
    intercept = handler;
  }},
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
    assert.deepEqual(calls.pop(), ["sba_play", `0.75\thttps://cdn.discordapp.com/soundboard-sounds/${id}\t1\t1\t0\t120\t150`]);
  }
  intercept({ body: '{"sound_id":"bad"}' });
  assert.equal(calls.length, 0);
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
  cleanup();
})().catch(e => { console.error(e); process.exitCode = 1; });
