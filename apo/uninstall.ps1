# Elevated PowerShell. Removes the mixer, the optional gate and the shared file.
$ErrorActionPreference = "Stop"
$eapo = (Get-ItemProperty "HKLM:\SOFTWARE\EqualizerAPO" -ErrorAction SilentlyContinue).InstallPath
if (-not $eapo) { $eapo = "C:\Program Files\EqualizerAPO" }
$cfg = Join-Path $eapo "config\config.txt"
if (Test-Path $cfg) {
    # Read and write as UTF-8 so device names in other languages (e.g. Cyrillic ones) stay intact.
    # Get-Content/Set-Content in Windows PowerShell 5.1 would use the ANSI code page instead.
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    $lines = [IO.File]::ReadAllText($cfg) -split "`r?`n"
    $out = New-Object System.Collections.Generic.List[string]
    $inBlock = $false
    foreach ($line in $lines) {
        if ($line -eq "# SoundboardAnywhere") { $inBlock = $true; continue }
        if ($line -match "SoundboardGate\.dll") { continue }           # optional mic gate line (-MicGate)
        if ($line -match "SoundboardMixer\.dll") { $inBlock = $false; continue }
        if ($inBlock -and $line -match "^\s*Device:") { continue }  # the Device line install.ps1 added
        $inBlock = $false
        $out.Add($line)
    }
    while ($out.Count -gt 0 -and $out[$out.Count - 1] -eq "") { $out.RemoveAt($out.Count - 1) }
    [IO.File]::WriteAllText($cfg, ($out -join "`r`n") + "`r`n", $utf8)
}
Restart-Service audiosrv -Force
Remove-Item (Join-Path $eapo "VSTPlugins\SoundboardMixer.dll") -Force -ErrorAction SilentlyContinue
Remove-Item (Join-Path $eapo "VSTPlugins\SoundboardGate.dll") -Force -ErrorAction SilentlyContinue
Remove-Item (Join-Path $env:ProgramData "SoundboardAnywhere") -Recurse -Force -ErrorAction SilentlyContinue
Write-Host "Removed."
