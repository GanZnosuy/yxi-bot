#Requires -Version 5.1
# Stops YxiLocalAiWorker background processes and optionally removes the Scheduled Task.
param(
    [switch]$KeepTaskRegistration
)
$ErrorActionPreference = "Continue"
$TaskName = "YxiLocalAiWorker"
$BotDir = Split-Path -Parent $MyInvocation.MyCommand.Path

try {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
} catch {}

$escapedDir = [regex]::Escape($BotDir)
Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
    Where-Object {
        ($_.ProcessId -ne $PID) -and
        ($_.CommandLine -notmatch 'install-ai-worker-autostart\.ps1|uninstall-ai-worker-autostart\.ps1') -and
        (
            ($_.Name -match '^(powershell|pwsh)\.exe$' -and $_.CommandLine -match 'watchdog-ai-worker\.ps1' -and $_.CommandLine -match $escapedDir) -or
            ($_.Name -eq 'cmd.exe' -and $_.CommandLine -match 'ai-worker\.log' -and $_.CommandLine -match $escapedDir) -or
            ($_.Name -eq 'node.exe' -and $_.CommandLine -match 'dist\\localAiWorker\.js')
        )
    } |
    ForEach-Object {
        Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    }

if (-not $KeepTaskRegistration) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    Write-Host "[+] Da dung Local AI Worker va go tu khoi dong ($TaskName)." -ForegroundColor Green
}
