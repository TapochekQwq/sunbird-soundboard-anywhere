# Elevated PowerShell. Removes both VSTs and the shared file.
$ErrorActionPreference = "Stop"
$eapo = (Get-ItemProperty "HKLM:\SOFTWARE\EqualizerAPO" -ErrorAction SilentlyContinue).InstallPath
if (-not $eapo) { $eapo = "C:\Program Files\EqualizerAPO" }
$cfg = Join-Path $eapo "config\config.txt"
if (Test-Path $cfg) {
    $lines = Get-Content $cfg | Where-Object { $_ -notmatch "Soundboard(Mixer|Gate)\.dll" -and $_ -ne "# SoundboardAnywhere" }
    Set-Content $cfg $lines
}
Restart-Service audiosrv -Force
Remove-Item (Join-Path $eapo "VSTPlugins\SoundboardMixer.dll") -Force -ErrorAction SilentlyContinue
Remove-Item (Join-Path $eapo "VSTPlugins\SoundboardGate.dll") -Force -ErrorAction SilentlyContinue
Remove-Item (Join-Path $env:ProgramData "SoundboardAnywhere") -Recurse -Force -ErrorAction SilentlyContinue
Write-Host "Removed. (A leftover 'Device:' line in config.txt is harmless.)"
