# Соответствие оригинал → Sunbird

| Оригинал (Vencord) | Sunbird |
|---|---|
| `native.ts`: apoPlay/apoStop/apoStatus/apoClose | `sba_native.dll`: `sba_play`, `sba_stop`, `sba_status` |
| `native.ts`: PowerShell+C# PTT helper | та же логика (`ptt_core.h`, `ptt.h`) в DLL, LL keyboard hook в её потоке; смотрит только на PTT-клавишу |
| `SoundboardGate` mute lease (`mix.bin`@24) | пишет DLL, как раньше |
| `index.tsx`: патчи Discord (webpack) для прав/Nitro | невозможны в Phoenix; `/sb` работает везде, кнопка soundboard перехватывается через `phoenix.discord.onRequest` |
| Перехват `SEND_SOUNDBOARD_SOUND` | `onRequest` на `/send-soundboard-sound` (ответ 204 без отправки в Discord) |
| Маршрутизация «Always» / «Only when Discord cannot» | `always` / `apo` (пока работает микшер) / `fallback` (Discord пробует сам, при отказе `onResponse` подменяет ответ и звук идёт в микрофон) / `never` |
| Настройки (`definePluginSettings`) | `phoenix.settings.define` |
| Состояние голоса (`SelectedChannelStore`) | исходящий voice state (`gateway.onSend(4)`): в канале ли ты, self mute/deaf |
| «Join a voice channel first» / allowWithoutVoice | то же, по отслеженному voice state |
| Отказ при mute/deaf | то же (настройка `refuseMuted`, по voice state) |
| `pttMode: auto` (читал режим ввода Discord) | **нельзя прочитать**: заменено переключателем «Hold push-to-talk» |
| `pttMethod: mode` (смена режима ввода Discord) | **не переносится** (нет доступа к режиму ввода), только клавиша |
| `pttOutsideVoice` | переключатель «Also press push-to-talk when not in a voice channel» |
| Тест PTT | кнопка «Test push-to-talk» |
| `monitor` / `monitorVolume` | DLL играет звук на устройство вывода Windows по умолчанию (WinMM) |
| Хоткеи (отдельный плагин SoundboardHotkeys) | глобальные хоткеи в DLL (`RegisterHotKey`), настройка «Global hotkeys»: строки `Ctrl+Alt+1 = имя или id` |
| Режимы `soundsOnly` / `mix` (виртуальный кабель) | **не переносятся** |
| Web/Vesktop mixInput | **не переносится** |

Ограничения Sunbird: плагины работают в QuickJS без файлов и процессов, `phoenix.native.call` выполняется на потоке плагина (все экспорты DLL возвращаются быстро). Клиентские проверки Phoenix (скрытая кнопка soundboard без прав) плагином не обходятся, для этого есть `/sb`.
