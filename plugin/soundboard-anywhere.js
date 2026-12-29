// @description SoundboardAnywhere: моно через Equalizer APO, PTT, звуки серверов и глобальные клавиши
// @version 3.2.0
// @author MagicKey08, yash, TapochekQwq
// @platform windows-x86_64
// @permissions discord-read discord-write gateway-send native global-shortcuts

(() => {
  const hash = "fba96617a019a4dc27aa03efd2c0e0b96410d51e301d30a6c70f999c5de7a706";
  const url = "https://github.com/TapochekQwq/sunbird-soundboard-anywhere/releases/download/v3.1.0/sba_native.dll";
  const report = text => phoenix.log.info("[SBA]", text);
  const show = text => phoenix.ui.toast("SBA: " + text);
  let library, lastSound, closed = false, run = 0;
  const registrations = new Map();
  const sounds = new Map();
  let warnedAt = 0;
  const valid = id => typeof id === "string" && /^\d{1,20}$/.test(id);
  let voice, activeSpec = "", routeInfo, voiceEpoch = 0, account = 0;
  const loaded = new Set();
  const modifiers = { ctrl:162, control:162, lctrl:162, rctrl:163, shift:160, lshift:160,
    rshift:161, alt:164, lalt:164, ralt:165, altgr:165, win:91, meta:91, super:91, cmd:91 };
  const named = { space:32, tab:9, enter:13, return:13, backspace:8, escape:27, esc:27,
    capslock:20, insert:45, delete:46, home:36, end:35, pageup:33, pagedown:34,
    up:38, down:40, left:37, right:39, numpadmultiply:106, numpadadd:107,
    numpadsubtract:109, numpaddecimal:110, numpaddivide:111, scrolllock:145,
    pause:19, printscreen:44, numlock:144, backquote:192, tilde:192, minus:189,
    equal:187, plus:187, bracketleft:219, bracketright:221, backslash:220,
    semicolon:186, quote:222, comma:188, period:190, slash:191 };

  function vk(text) {
    const key = text.trim().toLowerCase();
    if (/^0x[0-9a-f]{1,2}$/.test(key)) return Number(key);
    if (/^[a-z0-9]$/.test(key)) return key.toUpperCase().charCodeAt(0);
    if (/^f([1-9]|1\d|2[0-4])$/.test(key)) return 111 + Number(key.slice(1));
    if (/^(numpad|num)\d$/.test(key)) return 96 + Number(key.slice(-1));
    return modifiers[key] ?? named[key];
  }

  function keySpec(text) {
    const keys = text.split("+").map(vk);
    const mod = key => [16,17,18,91,92,160,161,162,163,164,165].includes(key);
    if (keys.some(k => !Number.isInteger(k) || k < 7 || k > 254) ||
        keys.filter(k => !mod(k)).length > 1 || new Set(keys).size !== keys.length) return "";
    return keys.sort((a,b) => Number(mod(b)) - Number(mod(a))).join(" ");
  }

  function setKey(key) {
    if (library === undefined) return false;
    const spec = keySpec(key);
    if (!spec) { show("Неизвестная клавиша PTT"); return false; }
    if (spec === activeSpec) return true;
    const result = call("sba_ptt_spec", spec);
    activeSpec = result === "ok" ? spec : "";
    if (!activeSpec) show(result);
    return !!activeSpec;
  }

  function conflicts(key) {
    return keySpec(settings.pttKey).split(" ").includes(String(vk(key)));
  }

  function stop() {
    ++run;
    return call("sba_stop");
  }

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
    report(voice === undefined ? "voice-unknown" : !voice.channel ? "voice-out" :
      voice.blocked ? "voice-muted" : "voice-in");
    show(result);
  }

  /** @satisfies {Record<string, Phoenix.SettingSpec>} */
  const controls = {
    mixer: { type: "button", title: "Проверить микшер и PTT", onPress: status },
    tone: { type: "button", title: "Тест mix.bin: 0,5 с без PTT", onPress: () => show(call("sba_tone")) },
    pttKey: { type: "text", title: "Клавиша PTT в Discord", default: "F23",
      description: "F23, Ctrl+Shift+P, Numpad0 или 0x75. Enter для сохранения.",
      onChange(key) { stop(); setKey(key); } },
    pttEnabled: { type: "switch", title: "Удерживать PTT для звуков в звонке", default: true,
      description: "При голосовой активации выключи. Вне звонка действует отдельный переключатель." },
    keep: { type: "switch", title: "Удерживать PTT после моего отпускания до конца звука", default: true },
    lead: { type: "slider", title: "Пауза после нажатия PTT, мс", min: 0, max: 300, step: 5, default: 120 },
    tail: { type: "slider", title: "Удерживать после звука, мс", min: 0, max: 500, step: 5, default: 150 },
    hold: { type: "button", title: "Тест PTT: 3 с без звука", onPress() {
      if (setKey(settings.pttKey)) show(call("sba_ptt_hold", `${+settings.keep}\t${+settings.gate}\t3000`));
    }},
    stop: { type: "button", title: "Остановить звук и программное PTT", onPress() {
      show(stop());
    }},
    gate: { type: "switch", title: "Глушить микрофон, пока я не держу PTT",
      description: "Требуется SoundboardGate перед SoundboardMixer.", default: false },
    volume: { type: "slider", title: "Громкость звука, %", min: 0, max: 100, step: 1, default: 75 },
    monitor: { type: "switch", title: "Слышать звук у себя", default: false,
      description: "Выход Windows по умолчанию. Отключи, если уже слушаешь свой микрофон." },
    monitorVolume: { type: "slider", title: "Громкость у себя, %", min: 0, max: 100, step: 1, default: 50 },
    outside: { type: "switch", title: "Играть через микрофон вне звонка", default: false },
    outsidePtt: { type: "switch", title: "Нажимать PTT и вне звонка", default: false,
      description: "Для других игр и программ. Требует разрешить звуки вне звонка." },
    unknownVoice: { type: "select", title: "Пока Sunbird не видел изменения звонка", default: "legacy",
      options: [{ value: "legacy", label: "Как 3.0: использовать настройки звонка" },
        { value: "outside", label: "Считать, что я вне звонка" }] },
    routing: { type: "select", title: "Маршрут звука", default: "always", options: [
      { value: "always", label: "Всегда микрофон" },
      { value: "fallback", label: "Discord, если доступен, иначе микрофон" }
    ], onChange(value) { if (value === "fallback") void refreshRoute(); } },
    notify: { type: "switch", title: "Показывать маршрут и причину", default: false },
    catalog: { type: "button", title: "Открыть саундборд", onPress: () => openBoard() },
    sound: { type: "text", title: "ID звука для привязки",
      description: "Оставь пустым для последнего нажатого звука. Для ID нажми Enter.", default: "" },
    test: { type: "button", title: "Воспроизвести выбранный звук", onPress() { trigger(selected()); } },
    bind: { type: "button", title: "Записать глобальный бинд для звука", onPress: () => void record() },
    list: { type: "button", title: "Глобальные бинды: проверить или удалить", onPress: menu }
  };

  // define() replaces a plugin's schema. Its getters look up the current
  // definition by key, so take a snapshot before installing the compact page.
  const storageKey = "preferences-v1";
  function readPreferences() {
    const preferences = Object.entries(controls).filter(([, spec]) => spec.type !== "button");
    const saved = phoenix.storage.get(storageKey);
    const values = saved && typeof saved === "object" ? saved :
      phoenix.settings.define(Object.fromEntries(preferences));
    const result = {};
    for (const [key, spec] of preferences) {
      const value = values[key];
      if ("default" in spec) result[key] = typeof value === typeof spec.default ? value : spec.default;
    }
    return result;
  }
  const settings = readPreferences();
  const groups = {
    audio: ["Звук", "volume", "monitor", "monitorVolume", "tone", "mixer"],
    ptt: ["PTT", "pttKey", "pttEnabled", "keep", "lead", "tail", "gate", "hold"],
    route: ["Маршрут и звонки", "outside", "outsidePtt", "unknownVoice", "routing", "notify"],
    sound: ["Выбор звука", "sound", "test"]
  };

  function commitValue(key, value) {
    phoenix.storage.set(storageKey, { ...settings, [key]: value });
    settings[key] = value;
    controls[key].onChange?.(value);
  }

  function editValue(group, key) {
    const spec = controls[key];
    const numeric = spec.type === "slider";
    let draft = String(settings[key]);
    report(`ui:edit:${key}`);
    phoenix.ui.openPage({ title: spec.title, sections: [
      { type: "field", title: numeric ? `${spec.min}–${spec.max}` : spec.title,
        description: spec.description, value: draft, onInput(text) { draft = text; } },
      { type: "buttons", buttons: [
        { label: "Сохранить", onPress() {
          const text = draft.trim();
          if (numeric && (!/^\d+$/.test(text) || Number(text) < spec.min || Number(text) > spec.max))
            return show(`Введи целое число от ${spec.min} до ${spec.max}`);
          if (key === "pttKey" && !keySpec(text)) return show("Неизвестная клавиша PTT");
          if (key === "sound" && text && !valid(text)) return show("Введи ID или оставь поле пустым");
          commitValue(key, numeric ? Number(text) : text);
          openGroup(group);
        }},
        { label: "Отмена", onPress: () => openGroup(group) }
      ]}
    ]});
  }

  function openGroup(group) {
    const [title, ...keys] = groups[group];
    report(`ui:group:${group}`);
    /** @type {Phoenix.PageSection[]} */
    const sections = [];
    for (const key of keys) {
      const spec = controls[key];
      if (spec.type === "button") {
        sections.push({ type: "buttons", buttons: [{ label: spec.title, onPress: spec.onPress }] });
        continue;
      }
      const value = settings[key];
      const toggle = spec.type === "switch";
      const choices = spec.options;
      const label = toggle ? (value ? "Вкл." : "Выкл.") :
        choices?.find(option => option.value === value)?.label ?? (String(value) || "Последний звук");
      sections.push({ type: "buttons", title: spec.title, buttons: [{ label, onPress() {
        if (!toggle && !choices) return editValue(group, key);
        const next = toggle ? !value : choices[(choices.findIndex(o => o.value === value) + 1) % choices.length].value;
        commitValue(key, next);
        openGroup(group);
      }}] });
    }
    phoenix.ui.openPage({ title, sections });
  }

  // Only a direct settings button arms recordShortcut on Windows.
  phoenix.settings.define({
    audio: { type: "button", title: "Звук и микшер", onPress: () => openGroup("audio") },
    ptt: { type: "button", title: "Push-to-talk", onPress: () => openGroup("ptt") },
    route: { type: "button", title: "Маршрут и звонки", onPress: () => openGroup("route") },
    choose: { type: "button", title: "ID звука и проверка", onPress: () => openGroup("sound") },
    catalog: controls.catalog, bind: controls.bind, list: controls.list, stop: controls.stop
  });
  report("ui:compact-ready");

  function selected() {
    return (settings.sound || "").trim() || lastSound;
  }

  async function get(path) {
    const res = await phoenix.discord.get(path);
    if (!res.ok) throw Error("discord-read");
    return res.json();
  }

  function remember(data, guild) {
    loaded.add(guild);
    const ids = [];
    // Удалённые на сервере звуки не должны оставаться из кэша.
    for (const [id, s] of sounds) if (s.guild === guild) sounds.delete(id);
    for (const s of Array.isArray(data) ? data : data?.items || []) {
      if (!valid(s.sound_id)) continue;
      const volume = Number.isFinite(s.volume) ? Math.max(0, Math.min(1, s.volume)) : 1;
      sounds.set(s.sound_id, { guild, volume, name: String(s.name || s.sound_id),
        emoji: typeof s.emoji_name === "string" ? s.emoji_name : "", available: s.available !== false });
      ids.push(s.sound_id);
    }
    return ids;
  }

  async function loadSounds(guild) {
    const owner = account;
    const data = await get(guild === "0" ? "/soundboard-default-sounds" : `/guilds/${guild}/soundboard-sounds`);
    if (closed || owner !== account) return [];
    return remember(data, guild);
  }

  // Keep only sound metadata, never an entire API response.
  phoenix.discord.onResponse({ method: "GET", pathSuffix: "/soundboard-sounds" }, res => {
    const match = /^\/guilds\/(\d+)\/soundboard-sounds$/.exec(res.path);
    if (match && res.status === 200) remember(res.json(), match[1]);
  });
  phoenix.discord.onResponse({ method: "GET", pathSuffix: "/soundboard-default-sounds" }, res => {
    if (res.status === 200) remember(res.json(), "0");
  });

  // ---------- Мини-саундборд в плавающей панели ----------
  const CACHE = "catalog-v1", FAVS = "favorites-v1", POS = "panel-pos-v1";
  const PAGE_SIZE = 60;
  const stored = key => { const v = phoenix.storage.get(key); return Array.isArray(v) ? v : []; };
  const favorites = new Set(stored(FAVS));
  let guildNames = new Map([["0", "Стандартные звуки"]]);
  let panel, loading = "", loadedAll = false, loadRun = 0;
  const ui = { view: "board", query: "", source: "all", mode: "play", limit: PAGE_SIZE, sound: "", draft: "" };

  for (const s of stored(CACHE)) {
    if (!valid(s.id)) continue;
    sounds.set(s.id, { guild: s.guild, volume: s.volume, name: s.name, emoji: s.emoji, available: s.available });
    if (s.guildName) guildNames.set(s.guild, s.guildName);
  }

  function saveCache() {
    phoenix.storage.set(CACHE, Array.from(sounds, ([id, s]) =>
      s.name && { id, ...s, guildName: guildNames.get(s.guild) }).filter(Boolean));
  }

  const soundName = id => sounds.get(id)?.name || id;
  const norm = text => String(text).toLowerCase().replace(/ё/g, "е");
  const short = text => text.length > 24 ? text.slice(0, 23) + "…" : text;
  const bindsOf = id => Array.from(registrations).filter(([, item]) => item.entry.id === id);

  async function loadAll(force) {
    if (loading || (loadedAll && !force)) return;
    const owner = account, ticket = ++loadRun;
    const stale = () => closed || owner !== account || ticket !== loadRun;
    loading = "Загружаю список серверов…";
    render();
    let failed = 0;
    try {
      const guilds = await get("/users/@me/guilds?limit=200");
      if (!Array.isArray(guilds)) throw Error("guild-list");
      if (stale()) return;
      for (const g of guilds) if (valid(g.id)) guildNames.set(g.id, String(g.name));
      const ids = ["0", ...guilds.map(g => g.id).filter(valid)];
      for (let i = 0; i < ids.length; i++) {
        const guild = ids[i];
        if (!force && loaded.has(guild)) continue;
        const path = guild === "0" ? "/soundboard-default-sounds" : `/guilds/${guild}/soundboard-sounds`;
        try {
          let res = await phoenix.discord.get(path);
          if (res.status === 429) {
            await phoenix.sleep(Math.ceil((Number(res.json().retry_after) || 1) * 1000));
            res = await phoenix.discord.get(path);
          }
          if (stale()) return;
          if (res.ok) remember(res.json(), guild); else ++failed;
        } catch { ++failed; }
        loading = `Загружаю звуки: ${i + 1} из ${ids.length}`;
        if (i % 5 === 0) render();
        await phoenix.sleep(250);
        if (stale()) return;
      }
      loadedAll = !failed;
      if (failed) show(`Не загрузились серверы: ${failed}. Нажми «Обновить»`);
    } catch {
      if (!stale()) show("Не удалось загрузить список серверов");
    } finally {
      if (ticket === loadRun) {
        loading = "";
        saveCache();
        render();
      }
    }
  }

  function matching() {
    const words = norm(ui.query).split(/\s+/).filter(Boolean);
    const here = phoenix.here?.()?.guildId;
    const rank = guild => guild === here ? 0 : guild === "0" ? 2 : 1;
    return Array.from(sounds).filter(([id, s]) => {
      if (!s.name) return false;
      if (ui.source === "fav" && !favorites.has(id)) return false;
      if (ui.source === "bound" && !bindsOf(id).length) return false;
      if (!["all", "fav", "bound"].includes(ui.source) && s.guild !== ui.source) return false;
      const text = norm(`${s.name} ${guildNames.get(s.guild) || ""}`);
      return words.every(word => text.includes(word));
    }).sort(([a, x], [b, y]) =>
      Number(favorites.has(b)) - Number(favorites.has(a)) ||
      rank(x.guild) - rank(y.guild) ||
      String(guildNames.get(x.guild)).localeCompare(String(guildNames.get(y.guild))) ||
      x.name.localeCompare(y.name));
  }

  function press(id) {
    if (ui.mode === "fav") {
      if (!favorites.delete(id)) favorites.add(id);
      phoenix.storage.set(FAVS, Array.from(favorites));
    } else if (ui.mode === "bind") {
      lastSound = id;
      if (settings.sound) commitValue("sound", "");
      Object.assign(ui, { view: "bind", sound: id, draft: "" });
    } else {
      lastSound = id;
      return trigger(id);
    }
    render();
  }

  function setVolume(step) {
    commitValue("volume", Math.max(0, Math.min(100, settings.volume + step)));
    render();
  }

  function boardSections() {
    const sources = [
      { value: "all", label: "Все звуки" },
      { value: "fav", label: "★ Избранное" },
      { value: "bound", label: "⌨ С биндами" },
      ...Array.from(new Set(Array.from(sounds.values(), s => s.guild)))
        .filter(guild => guildNames.has(guild))
        .map(guild => ({ value: guild, label: guildNames.get(guild) }))
    ];
    const mode = (value, label) => ({ label, primary: ui.mode === value,
      onPress() { ui.mode = value; render(); } });
    // Поле поиска всегда первое: иначе панель пересоздаст его и потеряет фокус.
    /** @type {Phoenix.PageSection[]} */
    const sections = [
      { type: "field", title: "Поиск", value: ui.query,
        onInput(text) { ui.query = text; ui.limit = PAGE_SIZE; render(); } },
      { type: "select", title: "Откуда", options: sources, value: ui.source,
        onChange(value) { ui.source = value; ui.limit = PAGE_SIZE; render(); } },
      { type: "buttons", title: "Нажатие на звук", buttons: [
        mode("play", "▶ Играть"), mode("bind", "⌨ Бинд"), mode("fav", "★ В избранное")
      ]},
      { type: "buttons", title: `Громкость: ${settings.volume}%`, buttons: [
        { label: "−10", onPress: () => setVolume(-10) },
        { label: "+10", onPress: () => setVolume(10) },
        { label: "■ Стоп", danger: true, onPress() { stop(); } },
        { label: "↻ Обновить", onPress: () => void loadAll(true) }
      ]}
    ];
    if (loading) sections.push({ type: "text", text: loading });

    const found = matching();
    let group, buttons;
    for (const [id, s] of found.slice(0, ui.limit)) {
      const title = favorites.has(id) ? "★ Избранное" : guildNames.get(s.guild) || "Другой сервер";
      if (title !== group) {
        group = title;
        buttons = [];
        sections.push({ type: "buttons", title, buttons });
      }
      const bind = bindsOf(id)[0]?.[0];
      buttons.push({ label: `${s.emoji || "🔊"} ${short(s.name)}${bind ? ` · ${bind}` : ""}`,
        onPress: () => press(id) });
    }
    if (!found.length && !loading) {
      sections.push({ type: "text", text: ui.query ? "Ничего не найдено. Попробуй другое название."
        : ui.source === "fav" ? "Пусто. Выбери «★ В избранное» и нажми на звук."
        : ui.source === "bound" ? "Пусто. Выбери «⌨ Бинд» и нажми на звук."
        : "Звуков пока нет. Нажми «Обновить»." });
    }
    if (found.length > ui.limit) {
      sections.push({ type: "buttons", buttons: [{ label: `Показать ещё (${found.length - ui.limit})`,
        onPress() { ui.limit += PAGE_SIZE; render(); } }] });
    }
    return sections;
  }

  function parseCombo(text) {
    let value = text.toLowerCase().replace(/\s+/g, "");
    let key = "";
    const plus = /(^|\+)(numpad\+|num\+)$/.exec(value);
    if (plus) {
      key = "numpad+";
      value = value.slice(0, plus.index);
    }
    const shortcut = { key, ctrl: false, shift: false, alt: false };
    for (const part of value.split("+").filter(Boolean)) {
      if (part === "ctrl" || part === "shift" || part === "alt") shortcut[part] = true;
      else if (shortcut.key) return null;
      else shortcut.key = part.replace(/^num(?=\d$)/, "numpad");
    }
    return shortcut.key && !["win", "meta", "super", "cmd", "control"].includes(shortcut.key)
      ? shortcut : null;
  }

  function assign(shortcut) {
    if (!shortcut) return show("Не понял сочетание. Пример: Ctrl+Alt+1 или Numpad5");
    if (conflicts(shortcut.key)) return show("Клавиша занята PTT");
    const id = ui.sound, sound = sounds.get(id);
    try {
      register({ shortcut, id, guild: sound?.guild, volume: sound?.volume });
      save();
      show(`${label(shortcut)} → ${soundName(id)}`);
      ui.view = "board";
      render();
    } catch { show("Такую клавишу назначить не получилось"); }
  }

  function bindSections() {
    const id = ui.sound;
    const free = list => list.map(parseCombo).filter(s => !registrations.has(label(s)) && !conflicts(s.key))
      .map(s => ({ label: label(s), onPress: () => assign(s) }));
    const digits = [1, 2, 3, 4, 5, 6, 7, 8, 9];
    /** @type {Phoenix.PageSection[]} */
    const sections = [
      { type: "text", title: soundName(id), text: "Выбери свободное сочетание или впиши своё." },
      { type: "buttons", buttons: [
        { label: "← Назад", onPress() { ui.view = "board"; render(); } },
        { label: "▶ Прослушать", onPress: () => trigger(id) }
      ]},
      { type: "field", title: "Своё сочетание", value: ui.draft,
        description: "Например: Ctrl+Alt+Q, F10, Numpad5", onInput(text) { ui.draft = text; } },
      { type: "buttons", buttons: [{ label: "Назначить", primary: true,
        onPress: () => assign(parseCombo(ui.draft)) }] },
      { type: "buttons", title: "Numpad", buttons: free(digits.map(n => `numpad${n}`)) },
      { type: "buttons", title: "Ctrl+Alt", buttons: free(digits.map(n => `ctrl+alt+${n}`)) }
    ];
    for (const [name, item] of bindsOf(id)) {
      sections.push({ type: "buttons", title: `Сейчас: ${name}`, buttons: [
        { label: "Удалить бинд", danger: true, onPress() {
          item.remove();
          registrations.delete(name);
          save();
          render();
        }}
      ]});
    }
    return sections;
  }

  function panelContent() {
    return ui.view === "bind"
      ? { title: "Бинд для звука", sections: bindSections() }
      : { title: "Soundboard Anywhere", sections: boardSections() };
  }

  function render() {
    if (!closed && panel && !panel.update(panelContent())) panel = undefined;
  }

  function openBoard() {
    if (!phoenix.ui.showFloatingPanel) return show("Обнови Sunbird: в этой версии нет плавающих панелей");
    if (panel) {
      panel.close();
      panel = undefined;
      return;
    }
    ui.view = "board";
    const [x = 80, y = 160] = stored(POS);
    panel = phoenix.ui.showFloatingPanel({
      ...panelContent(), x, y, width: 460, maxHeight: 520,
      onClose() { panel = undefined; },
      onMove(left, top) { phoenix.storage.set(POS, [left, top]); }
    });
    void loadAll(false);
  }

  try {
    phoenix.ui.addAccountButton?.({
      label: "SoundboardAnywhere",
      icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24"><path fill="currentColor" d="M2 9h3v6H2zM7 5h3v14H7zM12 2h3v20h-3zM17 7h3v10h-3z"/></svg>',
      onPress: openBoard
    });
  } catch { report("account-button-unavailable"); }

  // Resolve @everyone, role union, then explicit member overrides. QuickJS
  // numbers cannot combine permission masks above bit 31 with bitwise operators.
  function permissions(guild, member, channel, user) {
    if (guild.owner_id === user) return -1n;
    const roles = new Set([guild.id, ...member.roles]);
    let bits = 0n;
    for (const id of roles) bits |= BigInt(guild.roles.find(r => r.id === id).permissions);
    if (bits & 8n) return -1n;
    const overwrites = channel.permission_overwrites;
    for (const matches of [
      o => o.type === 0 && o.id === guild.id,
      o => o.type === 0 && o.id !== guild.id && roles.has(o.id),
      o => o.type === 1 && o.id === user
    ]) {
      let allow = 0n, deny = 0n;
      for (const o of overwrites) {
        if (matches(o)) { allow |= BigInt(o.allow); deny |= BigInt(o.deny); }
      }
      bits = (bits & ~deny) | allow;
    }
    return bits;
  }

  // Never wait for another Discord request inside the POST interceptor.
  let refreshing;
  async function refreshRoute() {
    const epoch = voiceEpoch;
    const channel = voice?.channel;
    if (!valid(channel) || refreshing === epoch) return;
    refreshing = epoch;
    try {
      const ch = /** @type {Phoenix.Channel} */ (await get(`/channels/${channel}`));
      const me = await phoenix.discord.me();
      if (!valid(me?.id) || ch.id !== channel) return;
      let bits = -1n;
      const guild = ch.guild_id;
      if (epoch !== voiceEpoch || closed) return;
      for (const source of ["0", guild]) {
        if (valid(source) && !loaded.has(source)) void loadSounds(source).catch(() => {});
      }
      if (valid(guild) && ch.type !== 13) {
        const [info, member] = await Promise.all([
          get(`/guilds/${guild}`), get(`/users/@me/guilds/${guild}/member`)
        ]);
        bits = permissions(info, member, ch, me.id);
      } else if (![1,3,13].includes(ch.type)) return;
      if (epoch === voiceEpoch && !closed) routeInfo = {
        channel, guild, stage: ch.type === 13, nitro: [1,2].includes(me.premium_type),
        board: !!(bits & (1n << 42n)), external: !!(bits & (1n << 45n)), at: Date.now()
      };
    } catch { report("route-unknown"); }
    finally { if (refreshing === epoch) refreshing = undefined; }
  }

  function updateVoice(state) {
    if (state.channel_id !== null && !valid(state.channel_id)) return;
    const next = { channel: state.channel_id, blocked: !!(state.self_mute || state.self_deaf) };
    const changed = next.channel !== voice?.channel;
    voice = next;
    if (changed) {
      ++voiceEpoch;
      routeInfo = undefined;
      warnedAt = 0;
      if (!next.channel || run) stop();
      if (!next.channel && !settings.outsidePtt && activeSpec) {
        call("sba_ptt_spec", "");
        activeSpec = "";
      }
      if (next.channel && settings.pttEnabled) setKey(settings.pttKey);
      if (settings.routing === "fallback") void refreshRoute();
    } else if (next.blocked) stop();
  }

  try { phoenix.gateway.onSend(4, payload => { updateVoice(payload); }); }
  catch { report("voice-unavailable"); }
  phoenix.onAccountSwitch?.(() => {
    ++account;
    ++voiceEpoch;
    stop();
    sounds.clear();
    loaded.clear();
    voice = routeInfo = lastSound = undefined;
    ++loadRun;
    loading = "";
    loadedAll = false;
    guildNames = new Map([["0", "Стандартные звуки"]]);
    phoenix.storage.set(CACHE, []);
    panel?.close();
    panel = undefined;
  });

  function reason(id, channel) {
    if (settings.routing !== "fallback") return "выбран микрофон";
    if (!channel) return "нет подтверждённого звонка";
    const r = routeInfo;
    if (!r || r.channel !== channel || Date.now() - r.at > 60000) {
      void refreshRoute();
      return "права пока неизвестны";
    }
    if (r.stage) return "сцена";
    if (!r.board) return "нет права на саундборд";
    const sound = sounds.get(id);
    if (!valid(sound?.guild)) return "источник неизвестен";
    if (sound.available === false) return "звук недоступен в Discord";
    if (sound.guild !== "0" && sound.guild !== r.guild) {
      if (!r.nitro) return "нет подтверждённого Nitro";
      if (!r.external) return "запрещены внешние звуки";
    }
    return "";
  }

  function route(why) {
    if (settings.notify) show(why ? `Микрофон: ${why}` : "Discord: звук разрешён");
  }

  function trigger(id, entry) {
    if (!valid(id)) return show("Выбери звук в саундборде или введи его ID");
    if (!sounds.has(id) && entry) sounds.set(id, { guild: entry.guild, volume: entry.volume });
    const channel = voice?.channel;
    const why = reason(id, channel);
    route(why);
    if (why) return play(id);
    const body = { sound_id: id };
    const guild = sounds.get(id).guild;
    if (guild !== "0" && guild !== routeInfo.guild) body.source_guild_id = guild;
    const epoch = voiceEpoch;
    const ticket = run;
    phoenix.discord.post(`/channels/${channel}/send-soundboard-sound`, body).then(res => {
      if (closed || epoch !== voiceEpoch || ticket !== run || res.ok) return;
      if ([403,404].includes(res.status)) {
        route(`Discord отказал (${res.status})`);
        play(id);
      } else show(`Discord: ошибка ${res.status}`);
    }).catch(() => show("Нет подтверждения от Discord"));
  }

  function play(id) {
    if (!valid(id)) return show("Выбери звук в саундборде или введи его ID");
    const outside = voice ? !voice.channel : settings.unknownVoice === "outside";
    if (outside && !settings.outside) return show("Сначала подключись к голосовому каналу");
    if (voice?.channel && voice.blocked) return show("В Discord включён mute или deaf");
    const ptt = outside ? settings.outsidePtt : settings.pttEnabled;
    if (ptt && !setKey(settings.pttKey)) return;
    const cdn = "https://cdn.discordapp.com/soundboard-sounds/" + id;
    const own = sounds.get(id)?.volume ?? 1;
    const config = call("sba_config", `monitor\t${+settings.monitor}\nmonitorVolume\t${settings.monitorVolume}`);
    if (config !== "ok") return show(config);
    const result = call("sba_play", [own * settings.volume / 100, cdn, +ptt, +settings.keep,
      +(ptt && settings.gate), settings.lead, settings.tail, own].join("\t"));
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
      else if (state.includes("mixer=0") && Date.now() - warnedAt > 60000) {
        warnedAt = Date.now();
        show("Нет сигнала от Mixer. Проверь, открыт ли микрофон и включён ли Equalizer APO.");
      }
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
        const guild = /"source_guild_id"\s*:\s*"?(\d{1,20})"?\s*[,}]/.exec(req.body)?.[1];
        if (guild && !sounds.has(lastSound)) sounds.set(lastSound, { guild });
        const why = reason(lastSound, req.path?.split("/")[2]);
        route(why);
        if (!why) return;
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
    if (!valid(id)) return;
    const current = registrations.get(name);
    if (current) {
      current.entry = entry;
      return;
    }
    const item = { entry };
    item.remove = phoenix.ui.addGlobalShortcut({ ...shortcut, run() {
      if (conflicts(shortcut.key)) return;
      report("global-press");
      trigger(item.entry.id, item.entry);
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
      if (conflicts(shortcut.key)) return show("Клавиша занята PTT");
      const sound = sounds.get(id);
      register({ shortcut, id, guild: sound?.guild, volume: sound?.volume });
      save();
      show(`${label(shortcut)} → ${soundName(id)}`);
      render();
    } catch {
      show("Sunbird не смог записать или назначить сочетание");
    }
  }

  function menu() {
    /** @type {Phoenix.PageSection[]} */
    const sections = Array.from(registrations, ([name, item]) => ({
      type: /** @type {const} */ ("buttons"), title: `${name} → ${soundName(item.entry.id)}`,
      buttons: [
        { label: "Воспроизвести", onPress: () => trigger(item.entry.id, item.entry) },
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
    panel?.close();
    closed = true;
  });
  if (!phoenix.native) return report("native-pending");
  phoenix.native.load(url, hash).then(id => {
    if (closed) return;
    library = id;
    if (!setKey(settings.pttKey)) report("ptt-hook-error");
    report("native-ready");
    const entries = phoenix.storage.get("bindings-v3");
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      try { register(entry); } catch { report("shortcut-unavailable"); }
    }
  }).catch(() => report("native-pending-or-load-error"));
})();
