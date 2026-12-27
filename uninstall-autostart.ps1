#Requires -Version 5.1
# Stops VoiceAnnouncerBot background processes and optionally removes the Scheduled Task.
param(
    [switch]$KeepTaskRegistration
)
$ErrorActionPreference = "Continue"
$TaskName = "VoiceAnnouncerBot"
$BotDir = Split-Path -Parent $MyInvocation.MyCommand.Path

try {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
} catch {}

$escapedDir = [regex]::Escape($BotDir)
Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
    Where-Object {
        ($_.ProcessId -ne $PID) -and
        ($_.CommandLine -notmatch 'install-autostart\.ps1|uninstall-autostart\.ps1') -and
        (
            ($_.Name -match '^(powershell|pwsh)\.exe$' -and $_.CommandLine -match 'watchdog\.ps1' -and $_.CommandLine -match $escapedDir) -or
            ($_.Name -eq 'node.exe' -and $_.CommandLine -match 'dist\\index\.js' -and $_.CommandLine -match $escapedDir)
        )
    } |
    ForEach-Object {
        Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    }

if (-not $KeepTaskRegistration) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    Write-Host "[+] Da dung bot va go tu khoi dong ($TaskName)." -ForegroundColor Green
}
