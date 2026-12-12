# SoundboardAnywhere для PhoeCord

Порт плагина под клиент [PhoeCord](https://github.com/Nanda070/phoecord). Только Windows, только режим Equalizer APO: звук подмешивается в твой реальный микрофон (как Soundpad).

## Почему две части

Плагин PhoeCord (WASM) работает в песочнице: у него нет файлов, звука и доступа к клавиатуре. Поэтому:

| Часть | Что делает |
|---|---|
| `plugin/` (WASM-плагин `soundboard_anywhere`) | перехватывает кнопку soundboard, добавляет `/sb` и `/sbstop`, следит за голосовым состоянием (в канале ли ты, mute/deaf), читает настройки и пишет команды в `commands.log` своей папки данных |
| `helper/` (`sba-helper.exe`, иконка в трее) | читает `commands.log` и делает всё остальное: скачивает и декодирует звук, пишет в Equalizer APO, держит PTT, глобальные хоткеи, «слышать себя» |

Код помощника тот же, что у `sba_native.dll` (`native/`), поэтому поведение одинаковое.

## Установка

1. Equalizer APO и `apo\install.ps1` из корня репозитория: так же, как для Sunbird-версии (см. [корневой README](../README.md)). Noise Suppression в Discord выключи.
2. Скопируй папку `bin/phoecord/soundboard_anywhere/` (там `plugin.toml` и `plugin.wasm`) в папку плагинов PhoeCord: `phoecord paths` покажет папку данных, плагины лежат в `plugins/`. Остальные плагины PhoeCord трогать не нужно.
3. Добавь в `config.toml` блок из [`config.example.toml`](config.example.toml) (минимум `[plugins.soundboard_anywhere]` и `enabled = true`). Плагин подхватится без перезапуска (~20 с на загрузку, это TypeScript).
4. Запусти `bin/sba-helper.exe`. Появится иконка в трее: «Start with Windows» включает автозапуск, «Test push-to-talk» проверяет PTT, «Open the log folder» открывает папку с `helper.log`. Помощник сам находит папку плагина; если не нашёл: `sba-helper.exe --dir "<папка плагина>"`.

## Как пользоваться

- Кнопка soundboard в Discord (при `route = "always"`): звук идёт в микрофон, Discord сам его никому не играет.
- `/sb sound:<имя или id>` и `/sbstop`. Подсказок (autocomplete) у `/sb` нет: PhoeCord даёт плагинам только простые команды.
- Хоткеи: список `hotkeys` в `config.toml`. Помощник должен быть запущен.
- PTT: `ptt = true`, `ptt_key`, и **`ptt_virtual_key = "F13"`** с привязкой push-to-talk в Discord на F13: тогда твоё отпускание кнопки не может оборвать звук (плагин сам превращает твою кнопку в F13).

## Чего нет по сравнению с Sunbird-версией

- Настроек в окне нет: PhoeCord не даёт плагинам объявлять настройки, только `config.toml`.
- Нет ответа от помощника плагину: плагин не знает, работает ли микшер, поэтому нет режима «пока работает микшер» (есть `always`, `fallback`, `never`). Ошибки показывает помощник (уведомление из трея и `helper.log`).
- Режим `fallback` не подменяет ответ Discord (плагины PhoeCord не могут менять статус ответа), он только добавляет звук в микрофон, если Discord отказал.

## Не проверено

Ничего из этого не запускалось в живом PhoeCord на Windows. Логика плагина проверена на подставном хосте (тест в `phoecord/plugin/test/`), форматы `/sb` взяты у встроенного плагина `commands` PhoeCord. Если `/sb` не появляется в подсказках или Discord пишет «приложение не ответило», пришли `helper.log` и лог `phoecord`.

## Сборка

```bash
cd phoecord/plugin && npm ci && npm run build        # plugin.wasm
# helper: см. .github/workflows/build.yml (mingw-w64, статический libopus)
```
