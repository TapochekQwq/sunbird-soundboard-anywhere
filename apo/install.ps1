# Run in an elevated PowerShell:  .\install.ps1 -Device "Microphone (Realtek Audio)" [-MicGate]
# Needs Equalizer APO already installed, with your real microphone ticked in Configurator.
# -MicGate also installs SoundboardGate.dll (silences the mic while a sound plays, see README).
param(
    [string]$Device = "",
    [switch]$MicGate
)
$ErrorActionPreference = "Stop"

# the DLLs sit next to this script, or in ..\bin when you run it from a clone of the repository
function Find-Dll($name) {
    foreach ($dir in @($PSScriptRoot, (Join-Path $PSScriptRoot "..\bin"))) {
        $path = Join-Path $dir $name
        if (Test-Path $path) { return (Resolve-Path $path).Path }
    }
    return (Join-Path $PSScriptRoot $name)
}
$mixerSrc = Find-Dll "SoundboardMixer.dll"
$gateSrc = Find-Dll "SoundboardGate.dll"
if (-not (Test-Path $mixerSrc)) { throw "SoundboardMixer.dll not found next to install.ps1 (build it first: build.bat, or use ..\bin)" }
if ($MicGate -and -not (Test-Path $gateSrc)) { throw "SoundboardGate.dll not found next to install.ps1 (build it first: build.bat, or use ..\bin)" }

$eapo = (Get-ItemProperty "HKLM:\SOFTWARE\EqualizerAPO" -ErrorAction SilentlyContinue).InstallPath
if (-not $eapo) { $eapo = "C:\Program Files\EqualizerAPO" }
if (-not (Test-Path (Join-Path $eapo "config"))) { throw "Equalizer APO not found in $eapo. Install it first." }

if (-not $Device) {
    Write-Host "Pass your microphone with -Device. Capture devices on this PC:" -ForegroundColor Yellow
    Get-CimInstance Win32_PnPEntity | Where-Object { $_.PNPClass -eq "AudioEndpoint" } | ForEach-Object { "  " + $_.Name }
    Write-Host "Use the name exactly as Equalizer APO's Configurator shows it."
    exit 1
}

# 1) shared file between the Sunbird plugin and the VSTs inside the Windows audio service
$dir = Join-Path $env:ProgramData "SoundboardAnywhere"
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$mix = Join-Path $dir "mix.bin"
$size = 4096 + 4 * 4MB
$fs = [IO.File]::Open($mix, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::ReadWrite)
try {
    if ($fs.Length -lt $size) { $fs.SetLength($size) }
    $fs.Position = 0
    $fs.Write([BitConverter]::GetBytes([uint32]0x4D414253), 0, 4)
    $fs.Write([BitConverter]::GetBytes([uint32]1), 0, 4)
} finally { $fs.Close() }

# the audio service runs as LocalService with a restricted token: grant by SID
icacls $dir /grant "*S-1-1-0:(OI)(CI)M" "*S-1-5-19:(OI)(CI)M" "*S-1-15-2-1:(OI)(CI)M" "*S-1-15-2-2:(OI)(CI)M" | Out-Null

# 2) the VST plugins
$vstDir = Join-Path $eapo "VSTPlugins"
New-Item -ItemType Directory -Force -Path $vstDir | Out-Null
$mixer = Join-Path $vstDir "SoundboardMixer.dll"
$gate = Join-Path $vstDir "SoundboardGate.dll"
function Copy-Dll($src, $dst) {
    try { Copy-Item $src $dst -Force } catch {
        Write-Host "Could not overwrite $dst (in use by the audio service). Restarting it..." -ForegroundColor Yellow
        Restart-Service audiosrv -Force
        Copy-Item $src $dst -Force
    }
}
Copy-Dll $mixerSrc $mixer
if ($MicGate) { Copy-Dll $gateSrc $gate }

# 3) Equalizer APO config (appended at the end so other devices are not affected).
# The gate must come BEFORE the mixer: it silences the mic, the mixer then adds the sound.
$cfg = Join-Path $eapo "config\config.txt"
$utf8 = New-Object System.Text.UTF8Encoding($false)
$content = [IO.File]::ReadAllText($cfg)
$mixerLine = "VSTPlugin: Library `"$mixer`""
$gateLine = "VSTPlugin: Library `"$gate`""
if ($content -notmatch "SoundboardMixer\.dll") {
    $block = "`r`n# SoundboardAnywhere`r`nDevice: $Device`r`n"
    if ($MicGate) { $block += "$gateLine`r`n" }
    $block += "$mixerLine`r`n"
    [IO.File]::AppendAllText($cfg, $block, $utf8)
    Write-Host "Added to $cfg"
} elseif ($MicGate -and $content -notmatch "SoundboardGate\.dll") {
    $content = [regex]::Replace($content, '(?m)^(VSTPlugin:\s*Library\s*"[^"]*SoundboardMixer\.dll".*)$', "$gateLine`r`n`$1")
    [IO.File]::WriteAllText($cfg, $content, $utf8)
    Write-Host "Added the gate before the mixer in $cfg"
} else {
    Write-Host "config.txt already references the plugins, left unchanged"
}

Write-Host "Done. Restart the audio service if the mic was already open:  Restart-Service audiosrv -Force" -ForegroundColor Green
Write-Host "Then install the Sunbird plugin (see the README) and keep Discord's input on your real microphone."
