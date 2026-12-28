#Requires -Version 5.1
# Registers YxiLocalAiWorker user-level Scheduled Task (no Admin/UAC needed) and starts it immediately.
$ErrorActionPreference = "Stop"
$TaskName = "YxiLocalAiWorker"
$BotDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$VbsPath = Join-Path $BotDir "run-ai-worker-hidden.vbs"

if (-not (Test-Path -LiteralPath (Join-Path $BotDir ".env"))) {
    throw "Chua co file .env! Hay chay .\setup-4mua.ps1 truoc."
}
if (-not (Test-Path -LiteralPath (Join-Path $BotDir "dist\localAiWorker.js"))) {
    Write-Host "[+] Dang build TypeScript..." -ForegroundColor Cyan
    Set-Location -LiteralPath $BotDir
    npm run build
    if ($LASTEXITCODE -ne 0) { throw "Build that bai." }
}

& (Join-Path $BotDir "uninstall-ai-worker-autostart.ps1") -KeepTaskRegistration | Out-Null

$action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "//B `"$VbsPath`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit ([TimeSpan]::Zero)

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName

Write-Host "[+] Da cai tu khoi dong + chay ngam Local AI Worker ($TaskName)!" -ForegroundColor Green
Write-Host "    Log: $(Join-Path $BotDir 'ai-worker.log')" -ForegroundColor Cyan
Write-Host "    Go bo: .\uninstall-ai-worker-autostart.ps1" -ForegroundColor Cyan
