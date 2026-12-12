# sunbird-soundboard-anywhere

Порт плагина **SoundboardAnywhere** (Vencord) под **Sunbird / Discord Phoenix**. Только Windows, только режим **Equalizer APO** (стиль Soundpad): звук подмешивается прямо в твой реальный микрофон внутри аудиодвижка Windows, Discord слышит просто «громкий микрофон». Режимы с виртуальным кабелем не портируются.

## Как это работает

```
Sunbird-плагин (JS, QuickJS)  ──phoenix.native.call──▶  sba_native.dll (C++, внутри Discord)
                                                          │ скачивает и декодирует звук (mp3 / ogg vorbis / ogg opus)
                                                          │ пишет в C:\ProgramData\SoundboardAnywhere\mix.bin
                                                          ▼
Equalizer APO (audiosrv) ── SoundboardMixer.dll (VST2) ── подмешивает звук в микрофон
```

Плагины Sunbird не имеют доступа к файлам и процессам, поэтому всё, что в оригинале делал `native.ts` (запись в `mix.bin`, PTT-helper), перенесено в `sba_native.dll`. Туда же перенесены глобальные хоткеи и воспроизведение «себе».

## Установка

1. Установи [Equalizer APO](https://sourceforge.net/projects/equalizerapo/), в Configurator отметь свой реальный микрофон (Capture devices), перезагрузись.
2. Скачай репозиторий (или папки `apo` и `bin`). В PowerShell **от администратора** в папке `apo`:
   `.\install.ps1 -Device "<имя микрофона как в Configurator>"` (добавь `-MicGate`, если нужен мут микрофона на время звука).
3. Sunbird: Settings → Sunbird → установить плагин по ссылке:
   `https://raw.githubusercontent.com/TapochekQwq/sunbird-soundboard-anywhere/main/plugin/soundboard-anywhere.js`
   На странице плагина прими диалог про нативную библиотеку.
4. В Discord (Voice & Video) выключи Noise Suppression. Вход оставь на реальном микрофоне.

Проверка: в настройках плагина «Check the mixer». Микшер работает только пока микрофон открыт (ты в голосовом канале или микрофон держит другое приложение).

## Чтобы твоё отпускание кнопки не обрывало звук (режим remap)

В настройках плагина: «Push-to-talk key» = твоя реальная кнопка, «Discord key» = любая кнопка, которой у тебя нет (например `F13`), и в самом Discord повесь push-to-talk именно на эту кнопку. Плагин сам превращает твою кнопку в `F13`: Discord видит только `F13`, она зажата, пока ты держишь свою кнопку или играет звук. Твоё отпускание ничего не обрывает, как бы Discord ни читал клавиатуру. Минусы: твоя реальная кнопка не доходит до других программ, пока плагин работает, и работает только одиночная кнопка (без Ctrl+...). Если «Discord key» пусто, плагин нажимает твою кнопку сам и глотает твоё отпускание (работает, только если Discord читает клавиши обычным способом).

## PhoeCord

Версия под клиент PhoeCord (WASM-плагин + программа-помощник в трее): [`phoecord/README.md`](phoecord/README.md). Готовые файлы в `bin/phoecord/` и `bin/sba-helper.exe`.

## Что есть (соответствие оригиналу)

См. [`docs/PORTING.md`](docs/PORTING.md). Коротко: `/sb`, `/sbstop`, кнопка soundboard в Discord (перехват запроса), маршрутизация (always / только пока работает микшер / только если Discord отказал / выключено), PTT (клавиша, keep-held, lead/tail, мут микрофона через SoundboardGate, PTT вне голоса), монитор «слышать себя», глобальные хоткеи, проверка mute/deaf, запрет вне голосового канала с переключателем.

## Структура

| Путь | Что |
|---|---|
| `plugin/soundboard-anywhere.js` | плагин Sunbird (готовый бандл) |
| `native/` | исходники `sba_native.dll` |
| `apo/` | VST2 для Equalizer APO (`SoundboardMixer`, `SoundboardGate`) и скрипты установки |
| `bin/` | собранные DLL (плагин грузит `sba_native.dll` отсюда по хэшу) |
| `original/` | исходники оригинала, для сверки |
| `docs/` | заметки по портированию |

## Сборка

CI (`.github/workflows/build.yml`) кросс-компилирует все три DLL под mingw-w64 (libopus 1.5.2 статически). Локально то же самое: см. шаги в workflow. После пересборки `sba_native.dll` положи её в `bin/`, закоммить, и впиши в плагин новый коммит и SHA-256 (`DLL_URL`, `DLL_SHA256`): плагин грузит DLL по ссылке на коммит и Sunbird сверяет хэш.

Текущая `bin/sba_native.dll`: коммит `30f184672fa4332830dde4b8524a61e2ea0184bf`, SHA-256 `055fd24b3a2a30c282112613c167d06692d9b3aaae93071b990c227b6aefd9f6`.

## Лицензия

GPL-3.0-or-later (как и оригинал, основанный на SoundboardPermissionsBypass от yash). Авторы оригинала: MagicKey08, yash. В сборке: dr_mp3 (public domain), stb_vorbis (public domain), libopus (BSD-3-Clause).
