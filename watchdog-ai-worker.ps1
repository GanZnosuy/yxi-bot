#Requires -Version 5.1
# Keeps Yxi local AI worker (Muse2API only, no voice) running continuously with log rotation.
$ErrorActionPreference = "Continue"
$BotDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$LogPath = Join-Path $BotDir "ai-worker.log"
$MaxLogBytes = 5 * 1024 * 1024

Set-Location -LiteralPath $BotDir

function Rotate-LogIfNeeded {
    if ((Test-Path -LiteralPath $LogPath) -and ((Get-Item -LiteralPath $LogPath).Length -gt $MaxLogBytes)) {
        $bak = "$LogPath.1"
        if (Test-Path -LiteralPath $bak) { Remove-Item -Force -LiteralPath $bak }
        Move-Item -Force -LiteralPath $LogPath -Destination $bak
    }
}

while ($true) {
    Rotate-LogIfNeeded
    $stamp = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
    Add-Content -Path $LogPath -Value "[$stamp] [ai-watchdog] Starting node dist/localAiWorker.js" -Encoding UTF8
    try {
        & cmd.exe /c "node dist\localAiWorker.js >> `"$LogPath`" 2>&1"
        $exitCode = $LASTEXITCODE
    } catch {
        $exitCode = -1
        Add-Content -Path $LogPath -Value "[$stamp] [ai-watchdog] Launch error: $_" -Encoding UTF8
    }
    $stamp2 = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
    Add-Content -Path $LogPath -Value "[$stamp2] [ai-watchdog] Worker exited (code $exitCode). Restarting in 5s..." -Encoding UTF8
    Start-Sleep -Seconds 5
}
