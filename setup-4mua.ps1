#Requires -Version 5.1
<#
.SYNOPSIS
    1-Token automated setup for voice-announcer-bot in server 4 Mua - (1557757431369703444).
    - Zero API key needed (free Vietnamese Google TTS)
    - Auto-fetches DISCORD_CLIENT_ID from token
    - Opens invite link automatically if bot is not yet in server 4 Mua -
    - Writes .env, builds dist/, registers silent auto-start watchdog, starts bot now!
#>
$ErrorActionPreference = "Stop"
$GuildId = "1557757431369703444"
$BotDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$EnvPath = Join-Path $BotDir ".env"
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

Write-Host ""
Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host "   Voice Announcer Bot - Doc ten vao kenh thoai (4 Mua -)" -ForegroundColor Cyan
Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host "Tao 1 Bot moi va chi can dan DUY NHAT 1 Bot Token:" -ForegroundColor Yellow
Write-Host "  1. Mo https://discord.com/developers/applications -> New Application" -ForegroundColor White
Write-Host "  2. Tab Bot -> Reset Token -> Copy Bot Token" -ForegroundColor White
Write-Host ""

$secToken = Read-Host -AsSecureString "Dan DISCORD_TOKEN (an khi nhap)"
function ConvertFrom-SecurePlain([Security.SecureString]$s) {
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
    try { return [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}

$plainToken = (ConvertFrom-SecurePlain $secToken).Trim()
if (-not $plainToken) {
    throw "Thieu DISCORD_TOKEN."
}

try {
    $headers = @{ Authorization = "Bot $plainToken" }
    $me = Invoke-RestMethod -Uri "https://discord.com/api/v10/users/@me" -Headers $headers -Method GET -TimeoutSec 15
    $clientId = [string]$me.id
    Write-Host "[+] Xac thuc OK: $($me.username) (Client ID: $clientId)" -ForegroundColor Green

    # Permissions: View Channels (1024) + Send Messages (2048) + Connect (1048576) + Speak (2097152) = 3148800
    $inviteUrl = "https://discord.com/oauth2/authorize?client_id=$clientId&permissions=3148800&scope=bot%20applications.commands"
    try {
        Invoke-RestMethod -Uri "https://discord.com/api/v10/guilds/$GuildId" -Headers $headers -Method GET -TimeoutSec 15 | Out-Null
        Write-Host "[+] Bot da o trong server 4 Mua - ($GuildId)." -ForegroundColor Green
    } catch {
        Write-Host "[!] Bot chua duoc moi vao server 4 Mua -!" -ForegroundColor Yellow
        Write-Host "    Mo link moi bot: $inviteUrl" -ForegroundColor Cyan
        try { Start-Process $inviteUrl } catch {}
        Read-Host "    Sau khi moi bot vao server '4 Mua -', nhan ENTER de tiep tuc" | Out-Null
    }

    $envLines = @(
        "DISCORD_TOKEN=$plainToken",
        "DISCORD_CLIENT_ID=$clientId",
        "DISCORD_GUILD_ID=$GuildId",
        "TTS_LANG=vi",
        "FFMPEG_PATH=ffmpeg",
        "IDLE_LEAVE_MS=20000",
        "DATA_FILE=data/settings.json"
    ) -join "`n"
    [System.IO.File]::WriteAllText($EnvPath, "$envLines`n", $Utf8NoBom)
    Write-Host "[+] Da ghi file .env (TTS tieng Viet 0d khong can API key)." -ForegroundColor Green

    Set-Location -LiteralPath $BotDir
    Write-Host "[+] Dang build TypeScript..." -ForegroundColor Cyan
    npm run build
    if ($LASTEXITCODE -ne 0) { throw "Build that bai." }

    & (Join-Path $BotDir "install-autostart.ps1")

    Write-Host ""
    Write-Host "XONG! Bot da chay ngam (tu bat lai khi mo may hoac crash)." -ForegroundColor Green
    Write-Host "Thu ngay trong kenh thoai server 4 Mua -: /testdoc" -ForegroundColor Cyan
} finally {
    $plainToken = $null
}
