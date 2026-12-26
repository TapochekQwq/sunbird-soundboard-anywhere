// @description SoundboardAnywhere: моно через Equalizer APO, PTT на F23 и глобальные клавиши
// @version 3.0.0
// @author MagicKey08, yash, TapochekQwq
// @platform windows-x86_64
// @permissions discord-write native global-shortcuts

(() => {
  const hash = "f34147317cb98a53d2e91c9f5c7c3416982057c264d5119b5447d26e531cf6f9";
  const url = "https://github.com/TapochekQwq/sunbird-soundboard-anywhere/releases/download/v3.0.0-prototype/sba_native.dll";
  const report = text => phoenix.log.info("[SBA]", text);
  const show = text => phoenix.ui.toast("SBA: " + text);
  let library, lastSound, closed = false, run = 0;
  const registrations = new Map();
  const valid = id => typeof id === "string" && /^\d{1,20}$/.test(id);

  function call(name, arg = "") {
    if (closed || library === undefined) return "error: DLL не загружена";
    try {
      return phoenix.native.call(library, name, arg) || "error: нет ответа DLL";
    } catch {
      return "error: вызов DLL";
    }
  }

  function status() {
    const result = call("sba_status");
    report(result);
    show(result);
  }

  const settings = phoenix.settings.define({
    mixer: { type: "button", title: "Проверить микшер и F23", onPress: status },
    tone: { type: "button", title: "Тест mix.bin: 0,5 с без PTT", onPress: () => show(call("sba_tone")) },
    hold: { type: "button", title: "Тест F23: 3 с без звука", onPress() {
      show(call("sba_ptt_hold", `1\t${settings.gate ? 1 : 0}\t3000`));
    }},
    stop: { type: "button", title: "Остановить звук и программное PTT", onPress() {
      ++run;
      show(call("sba_stop"));
    }},
    gate: { type: "switch", title: "Глушить микрофон, пока я не держу F23",
      description: "Требуется SoundboardGate перед SoundboardMixer.", default: false },
    volume: { type: "slider", title: "Громкость звука, %", min: 0, max: 100, step: 1, default: 75 },
    sound: { type: "text", title: "ID звука для привязки",
      description: "Оставь пустым для последнего нажатого звука. Для ID нажми Enter.", default: "" },
    test: { type: "button", title: "Воспроизвести выбранный звук", onPress: () => play(selected()) },
    bind: { type: "button", title: "Записать глобальный бинд для звука", onPress: () => void record() },
    list: { type: "button", title: "Глобальные бинды: проверить или удалить", onPress: menu }
  });

  function selected() {
    return (settings.sound || "").trim() || lastSound;
  }

  function play(id) {
    if (!valid(id)) return show("Выбери звук в саундборде или введи его ID");
    const cdn = "https://cdn.discordapp.com/soundboard-sounds/" + id;
    const result = call("sba_play", [settings.volume / 100, cdn, 1, 1, +settings.gate, 120, 150].join("\t"));
    if (result !== "ok") return show(result);
    void check(++run);
  }

  async function check(ticket) {
    for (let i = 0; i < 40; i++) {
      await phoenix.sleep(300);
      if (closed || ticket !== run) return;
      const state = call("sba_status");
      if (state.endsWith("last=loading")) continue;
      report(state);
      if (state.includes("error")) show(state);
      return;
    }
    show("Нет подтверждения записи в mix.bin");
  }

  // Never convert a snowflake through a JS number, even if Phoenix omitted quotes.
  phoenix.discord.onRequest({ method: "POST", pathPrefix: "/channels/", pathSuffix: "/send-soundboard-sound" },
    req => {
      const match = /"sound_id"\s*:\s*(?:"(\d{1,20})"|(\d{1,20}))\s*[,}]/.exec(req.body);
      report(match ? "sound-request" : "unknown-sound-format");
      if (match) {
        lastSound = match[1] || match[2];
        play(lastSound);
      } else show("Не распознан ID звука");
      return { response: { status: 204, body: "" } };
    }, { cancelOnError: true });

  function label(k) {
    return [k.ctrl && "Ctrl", k.shift && "Shift", k.alt && "Alt", k.key.toUpperCase()].filter(Boolean).join("+");
  }

  function register(entry) {
    const { shortcut, id } = entry;
    const name = label(shortcut);
    if (!valid(id) || shortcut.key.toLowerCase() === "f23") return;
    const current = registrations.get(name);
    if (current) {
      current.entry = entry;
      return;
    }
    const item = { entry };
    item.remove = phoenix.ui.addGlobalShortcut({ ...shortcut, run() {
      report("global-press");
      play(item.entry.id);
    }});
    registrations.set(name, item);
  }

  function save() {
    phoenix.storage.set("bindings-v3", Array.from(registrations.values(), v => v.entry));
  }

  async function record() {
    const id = selected();
    if (!valid(id)) return show("Сначала выбери звук или введи ID");
    try {
      const shortcut = await phoenix.ui.recordShortcut();
      if (closed || !shortcut) return;
      if (shortcut.key.toLowerCase() === "f23") return show("F23 занята PTT");
      register({ shortcut, id });
      save();
      show(`${label(shortcut)} → ${id}`);
    } catch {
      show("Sunbird не смог записать или назначить сочетание");
    }
  }

  function menu() {
    const sections = Array.from(registrations, ([name, item]) => ({
      type: "buttons", title: `${name} → ${item.entry.id}`,
      buttons: [
        { label: "Воспроизвести", onPress: () => play(item.entry.id) },
        { label: "Удалить", danger: true, onPress() {
          item.remove();
          registrations.delete(name);
          save();
          page.close();
        }}
      ]
    }));
    if (!sections.length) sections.push({ type: "text", text: "Запиши сочетание на странице настроек плагина." });
    const page = phoenix.ui.openPage({ title: "Глобальные бинды", sections });
  }

  phoenix.onUnload(() => {
    for (const item of registrations.values()) item.remove();
    closed = true;
  });
  if (!phoenix.native) return report("native-pending");
  phoenix.native.load(url, hash).then(id => {
    if (closed) return;
    library = id;
    if (call("sba_ptt_spec", "134") !== "ok") {
      library = undefined;
      return report("f23-hook-error");
    }
    report("native-ready");
    for (const entry of phoenix.storage.get("bindings-v3") || []) {
      try { register(entry); } catch { report("shortcut-unavailable"); }
    }
  }).catch(() => report("native-pending-or-load-error"));
})();
