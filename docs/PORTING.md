# Соответствие оригинал → Sunbird

| Оригинал (Vencord) | Sunbird |
|---|---|
| `native.ts: apoPlay/apoStop/apoStatus/apoClose` | нативная DLL, экспорт через `phoenix.native.call` |
| `native.ts`: PowerShell+C# PTT helper | та же логика (`PttCore`) на Rust, LL keyboard hook в потоке DLL |
| `SoundboardGate` mute lease (`mix.bin`@24) | пишет DLL, как и раньше |
| `index.tsx`: патчи Discord (webpack) | не нужны/невозможны в Phoenix; вместо них `phoenix.discord.onRequest` на `send-soundboard-sound` |
| `index.tsx`: настройки | `phoenix.settings.define` |
| Хоткеи (отдельный плагин SoundboardHotkeys) | в нативной DLL (глобальные хоткеи) |
| Режимы `soundsOnly` / `mix` (виртуальный кабель) | **не переносятся** |
| Web/Vesktop mixInput | **не переносится** |
