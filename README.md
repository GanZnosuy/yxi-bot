# Voice Announcer Bot — Đọc tên người vào kênh thoại (Tiếng Việt, 0đ)

Bot Discord riêng biệt tự vào kênh thoại và **đọc tên bằng giọng tiếng Việt** khi có người bước vào kênh thoại **đã có người ngồi sẵn bên trong** (không cần API key TTS).

## Tính năng
- Chỉ đọc khi kênh thoại **có sẵn ít nhất 1 người** (không tự vào đọc một mình).
- Tự lọc emoji/ký tự trang trí trong nickname (`★ [VIP] Minh ★` → `Minh`).
- Xếp hàng đọc tuần tự nếu nhiều người vào cùng lúc, chống lặp khi rớt mạng (3 giây).
- Tự rời kênh sau **20 giây** im lặng hoặc ngay khi kênh không còn ai.
- Slash commands (đăng ký Global sạch, không x2):
  - `/thongbao bat` / `tat` / `roi_kenh` / `mau` / `trang_thai`
  - `/ten [ten_doc]` — đặt biệt danh đọc riêng cho bạn (bỏ trống để reset)
  - `/testdoc [noi_dung]` — vào kênh thoại đọc thử ngay
  - `/leave` — rời kênh ngay

## Cài đặt nhanh trên Windows (chỉ dán 1 Bot Token)
1. Vào [Discord Developer Portal](https://discord.com/developers/applications) → **New Application** → tab **Bot** → **Reset Token** → copy **Bot Token**.
   - *(Dùng bot mới riêng, không dùng chung token với `IDQH Admin`.)*
2. Chạy:
   ```powershell
   cd c:\Users\vuong\OneDrive\Desktop\CAIDATHETTHONG\freecode\voice-announcer-bot
   .\setup-4mua.ps1
   ```
   Script tự xác thực token, tự lấy `Client ID`, tự mở link mời vào server **4 Mùa -**, tự build và cài **tự khởi động ngầm cùng Windows** (`VoiceAnnouncerBot`).

## Quản lý chạy ngầm / Gỡ bỏ
- Log: `bot.log`
- Gỡ tự khởi động & dừng bot: `.\uninstall-autostart.ps1`

## Treo 24/7 trên VPS / Cloud (tắt PC vẫn chạy)
Đã có sẵn [Dockerfile](Dockerfile) và [docker-compose.yml](docker-compose.yml):
```bash
docker compose up -d --build
```
Hỗ trợ healthcheck `GET /health` khi đặt biến môi trường `PORT=8000`.
