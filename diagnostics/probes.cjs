// Generate isolated, permission-free settings profiles from the affected version.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { execFileSync } = require("node:child_process");
const destination = process.argv[2];
if (!destination) throw Error("Usage: node diagnostics/probes.cjs OUTPUT_DIRECTORY");
const original = execFileSync("git", ["show", "v3.1.0:plugin/soundboard-anywhere.js"],
  { cwd: __dirname, encoding: "utf8" });
let rows;
const stop = {};
try {
  vm.runInNewContext(original, { phoenix: { settings: { define(schema) {
    rows = Object.entries(schema);
    throw stop;
  }}}}, { timeout: 1000 });
} catch (error) {
  if (error !== stop) throw error;
}
if (rows.length !== 23) throw Error("Unexpected settings schema");
fs.mkdirSync(destination, { recursive: true });
for (const [id, items] of [
  ["00-empty", []],
  ["01-button", rows.slice(0, 1)],
  ["02-switch", rows.filter(([, s]) => s.type === "switch")],
  ["03-text", rows.filter(([, s]) => s.type === "text")],
  ["04-slider", rows.filter(([, s]) => s.type === "slider")],
  ["05-select", rows.filter(([, s]) => s.type === "select")],
  ["06-buttons", rows.filter(([, s]) => s.type === "button")],
  ["07-no-sliders", rows.filter(([, s]) => s.type !== "slider")],
  ["08-full", rows]
]) {
  // JSON drops every original callback. The only executable handler is a no-op.
  const schema = JSON.stringify(Object.fromEntries(items), null, 2);
  const source = `// @description SBA UI probe ${id}
// @version 1.0.0
// @platform windows-x86_64
(() => {
  const rows = ${schema};
  for (const row of Object.values(rows)) if (row.type === "button") row.onPress = () => {};
  phoenix.settings.define(rows);
  phoenix.log.info("[SBA-UI] ${id} registered");
})();
`;
  vm.runInNewContext(source, { phoenix: { log: { info() {} }, settings: { define(s) {
    if (Object.keys(s).length !== items.length) throw Error(id);
  }}}});
  fs.writeFileSync(path.join(destination, `sba-ui-${id}.js`), source);
}
for (const file of ["crash.ps1", "README.md"]) {
  fs.copyFileSync(path.join(__dirname, file), path.join(destination, file));
}
