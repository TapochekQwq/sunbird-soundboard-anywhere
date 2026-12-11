# sunbird-soundboard-anywhere

Порт плагина **SoundboardAnywhere** (Vencord) под **Sunbird / Discord Phoenix**. Только Windows, только режим **Equalizer APO** (стиль Soundpad): звук подмешивается прямо в твой реальный микрофон внутри аудиодвижка Windows, Discord слышит просто «громкий микрофон». Режимы с виртуальным кабелем не портируются.

> Статус: **в разработке**, заливается поэтапно. Актуальный список этапов — в [`docs/PROGRESS.md`](docs/PROGRESS.md).

## Как это работает

```
Sunbird-плагин (JS, QuickJS)  ──phoenix.native.call──▶  нативная DLL (Rust, внутри Discord)
                                                          │ скачивает и декодирует звук
                                                          │ пишет в C:\ProgramData\SoundboardAnywhere\mix.bin
                                                          ▼
Equalizer APO (audiosrv) ── SoundboardMixer.dll (VST2) ── подмешивает звук в микрофон
```

Плагины Sunbird запускаются в QuickJS без доступа к файлам и процессам, поэтому всё, что в оригинале делал `native.ts` (запись в `mix.bin`, helper для PTT), перенесено в нативную библиотеку, которую плагин подгружает через `phoenix.native`.

## Что переносится из оригинала

См. таблицу соответствия в [`docs/PORTING.md`](docs/PORTING.md).

## Структура

| Путь | Что |
|---|---|
| `apo/` | VST2-плагины для Equalizer APO (`SoundboardMixer`, `SoundboardGate`) и скрипты установки |
| `original/` | исходники оригинала (Vencord), только для сверки при портировании |
| `docs/` | заметки по портированию и прогресс |

## Лицензия

GPL-3.0-or-later (как и оригинал, основанный на SoundboardPermissionsBypass от yash). Авторы оригинала: MagicKey08, yash.
