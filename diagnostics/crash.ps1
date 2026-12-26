# Only allowlisted fields from Application Error 1000. No message, XML, file path or dump is returned.
$ErrorActionPreference = 'Stop'
function NumberField([string]$value) {
    if ($value -match '^(?:0x)?[0-9a-fA-F]{1,16}$') { return $value }
    return 'unknown'
}
function VersionField([string]$value) {
    if ($value -match '^[0-9]{1,10}(\.[0-9]{1,10}){1,4}$') { return $value }
    return 'unknown'
}
try {
    $filter = @{LogName='Application'; ProviderName='Application Error'; Id=1000; StartTime=(Get-Date).AddHours(-24)}
    $events = Get-WinEvent -FilterHashtable $filter -MaxEvents 100 -ErrorAction SilentlyContinue
    foreach ($e in $events) {
        $data = @{}
        foreach ($item in ([xml]$e.ToXml()).Event.EventData.Data) {
            $data[$item.Name] = [string]$item.'#text'
        }
        if ($data.AppName -notmatch '^Discord(?:Development|Canary|PTB|Phoenix)?\.exe$') { continue }
        $module = $data.ModuleName
        if ($module -ieq 'fba96617a019a4dc27aa03efd2c0e0b96410d51e301d30a6c70f999c5de7a706.dll') {
            $module = 'sba_native-3.1'
        } elseif ($module -notmatch '^(?:Discord(?:Development|Canary|PTB|Phoenix)?\.exe|(?:phoenix|ntdll|KERNELBASE|ucrtbase|sba_native|discord_media_core)\.dll)$') {
            $module = 'other'
        }
        'SBA-CRASH app={0} module={1} version={2} exception={3} offset={4}' -f (VersionField $data.AppVersion),$module,(VersionField $data.ModuleVersion),(NumberField $data.ExceptionCode),(NumberField $data.FaultingOffset)
        return
    }
    'SBA-CRASH no-event'
} catch {
    'SBA-CRASH unavailable'
}
