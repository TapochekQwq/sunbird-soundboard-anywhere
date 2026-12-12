# Прогресс

- [x] Этап 1: репозиторий, исходники APO, оригинал для сверки
- [x] Этап 2: нативная библиотека (C++): mix.bin, загрузка и декодирование звука, `sba_play/stop/status`
- [x] Этап 3: PTT (keyboard hook, keep-held, lead/tail), mic gate, монитор, глобальные хоткеи, `sba_config`
- [x] Этап 4: плагин Sunbird: настройки, `/sb`, `/sbstop`, перехват кнопки soundboard, маршрутизация, хоткеи, voice state
- [x] Этап 5 (частично): CI сборки DLL, DLL в `bin/`, инструкция
- [ ] Проверка на живом Windows + Sunbird (ничего из этого не запускалось на Windows при написании)
- [ ] Релиз и запись в `external.json` каталога плагинов (по желанию)
- [x] PhoeCord: WASM-плагин `soundboard_anywhere` + `sba-helper.exe` (трей), см. `phoecord/README.md` (на живом PhoeCord не проверено)
