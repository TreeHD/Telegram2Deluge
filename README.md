# TGTransmission

Telegram Bot 串接 qBittorrent，自動下載種子並上傳到 Telegram + Cloudflare R2 + Filebin + Stream 直鏈。

## 功能

- 傳送 `.torrent` 檔案、磁力鏈結或 URL 給 Bot，自動加入 qBittorrent 下載
- 下載進度即時更新（每 15 秒編輯訊息 + 進度條）
- 僅在選擇 Stream 直鏈時，超過上傳上限的影片用 ffmpeg 分片，其餘檔案以 LZMA2 極致壓縮（`-mx=9`）建立 7z 分卷；下載全部分卷後開啟 `.7z.001` 解壓
- R2 不做 2GB 分割
- 上傳到指定群組，原訊息顯示檔案超連結清單
- 可選上傳到 Cloudflare R2（24hr presigned URL）
- 完成通知及 `/status` 任務詳情可選「7z → R2」或「7z → TG (STREAM)」，將同一任務處理後的檔案（含已封裝字幕的影片）以 LZMA2 極致壓縮（`-mx=9`）一起打包；保留下載目錄結構，不更動原始檔案
- 7z → R2 上傳單一完整 `.7z`；7z → TG 依 `SPLIT_TARGET_SIZE_MB` 分卷（最多 1950 MiB），所有分卷成功後才提供 Stream 下載連結。下載全部 `.7z.001`、`.7z.002`… 至同一資料夾，用 7-Zip 開啟 `.7z.001` 解壓；7z 連結供下載，不能直接串流播放影片
- 7z → TG 需設定 `STREAM_HOST`；失敗可再次點選同一選項重試，成功後再次點選會取得已有連結。打包缺檔時會回報錯誤，不會靜默省略；R2、TG 上傳與 7z 暫存檔在作業結束後預設 5 分鐘清除；Bot 重啟時清空 `/processing`，並重新排入依賴該目錄的待操作任務
- 可選上傳到 Filebin（免費空間）
- 可選 Stream 直鏈（MTProto 即時串流，零本地快取）
- 多影片自動產生 m3u8 播放列表
- 平行上傳（6 concurrent）
- `/status` 查看下載進度
- `/list` 互動式任務列表（點按查看詳情/操作）
- `/disk` 查看磁碟剩餘空間
- 每日自動更新 tracker 列表
- 下載檔案 / qB 任務預設超過 3 天自動清理；上傳暫存檔在作業結束後預設 5 分鐘清理，重啟時清空 `/processing`
- 入庫：將 Stream 直鏈 m3u8 上傳到 Netoro（需設定 `NETORO_URL`、`NETORO_TOKEN` 與 `STREAM_HOST`）
- 可選 WireGuard 或 IKEv2/IPsec VPN（僅 qB 流量走 VPN tunnel）

## 架構

```
User (Telegram)
    │
    ▼
[Telegram Bot API Server] ← 支援 2GB 上傳
    │
    ▼
[Bot Container (TypeScript + ffmpeg)]
    ├──► [qBittorrent] → 下載
    ├──► Monitor (輪詢進度)
    ├──► Pipeline（保留原始檔案）
    ├──► Upload → Telegram (群組 + 訊息連結)
    ├──► Upload → R2 / Filebin (背景上傳)
    └──► Stream URL → 直接從 TG 雲端串流

[Stream Server (Go + MTProto)]
    ├──► 收到 HTTP 請求
    ├──► MTProto → Telegram DC → upload.getFile
    └──► Block-by-block 串流到客戶端（支援 Range）
```

## 快速開始

```bash
cp .env.example .env
# 編輯 .env 填入設定
docker compose up -d
```

## Stream Server

Stream server 是獨立的 Go 容器，透過 MTProto 直接從 Telegram 雲端串流檔案。完全無狀態、零本地快取。

URL 格式：`/stream/{chat_id}/{message_id}/{filename}?hash=xxx`

所有資訊編碼在 URL 裡，HMAC-SHA256 防篡改。stream server 只需要：
- Telegram Bot Token + API credentials（連接 MTProto）
- 與 bot 共用的 `STREAM_SECRET`

### 同機部署

已包含在 `docker-compose.yml` 中，設定 `STREAM_HOST` 即啟用。

### 獨立部署（任意主機）

```bash
docker compose -f docker-compose.stream.yml up -d
```

#### 搭配 Cloudflare Tunnel

```bash
CLOUDFLARED_TOKEN=your-token docker compose -f docker-compose.stream.yml --profile tunnel up -d
```

`STREAM_HOST` 設為 tunnel domain（如 `https://stream.yourdomain.com`）。

### Stream CORS（跨網域播放）

如需從不同網域的網頁播放器存取 Stream，請在根目錄的 `.env` 設定：

```dotenv
STREAM_CORS_ORIGINS=https://player.example.com,http://localhost:3000
```

可使用逗號分隔多個 Origin（包含協定與埠號，不加結尾斜線）。伺服器僅對清單中的 Origin 回傳 `Access-Control-Allow-Origin`，支援 `GET`、`HEAD` 及 `OPTIONS` 預檢、`Range` 請求，並讓前端讀取 `Content-Range` 等串流回應標頭。

未設定或留空時不啟用 CORS；設為 `*` 可允許任何 Origin（不支援 Credentialed CORS），但建議優先指定可信任的網域。**CORS 不取代 Stream URL 的 HMAC 簽章驗證**。

一般部署的 stream 服務會透過 `env_file: .env` 讀取此變數；獨立部署使用 `docker-compose.stream.yml` 時也會從 `.env` 傳入。

## VPN 模式（可選）

只讓 qBittorrent 走 WireGuard VPN tunnel，bot 和 telegram-bot-api 走正常網路。

```
┌─────────────────────────────────────┐
│ wireguard (VPN tunnel)              │
│   └── qbittorrent (network_mode)   │  ← 只有 torrent 流量走 VPN
│       port 6891 exposed via wg      │
└────────────┬────────────────────────┘
             │ Docker internal network
┌────────────┴────────────────────────┐
│ bot ──→ wireguard:8080 (qB WebUI)   │  ← 正常網路
│ telegram-bot-api ──→ Telegram API   │
│ stream ──→ Telegram DC (MTProto)    │
│ qb-proxy ──→ 8080 (外部 WebUI)     │
│ stream-proxy ──→ 8082 (外部串流)    │
└─────────────────────────────────────┘
```

```bash
# 1. 複製並編輯 WireGuard 設定
cp data/wireguard/wg0.conf.example data/wireguard/wg0.conf

# 2. 啟動
docker compose -f docker-compose.yml -f docker-compose.vpn.yml up -d
```

### IKEv2/IPsec（帳號密碼）

若 VPN 供應商提供 IKEv2 與 EAP-MSCHAPv2 帳號密碼，可改用獨立的 IKEv2 overlay；不要同時載入 WireGuard overlay。和上方模式相同，只有 qBittorrent 共用 VPN 容器的網路，bot、Telegram API 和 stream 使用一般網路。qB WebUI 仍經 `qb-proxy` 開在主機的 8080 埠。

在 `.env` 設定：

```dotenv
IKEV2_SERVER=203.0.113.10
IKEV2_REMOTE_ID=vpn.example.com
IKEV2_USERNAME=your-username
IKEV2_PASSWORD=your-password
```

`IKEV2_SERVER` 必須是 VPN 伺服器的 IPv4 位址；`IKEV2_REMOTE_ID` 必須與伺服器憑證中的名稱一致。伺服器須提供有效且受信任的憑證；若使用私有 CA，將 CA 憑證放在 `data/ikev2/ca.crt`。不要關閉伺服器憑證驗證。DNS 可在 `ikev2/resolv.conf` 設定，qBittorrent 的 DNS 查詢會走 IPsec 隧道。
若密碼含有 `$` 或 `#` 等特殊字元，請依 Docker Compose `.env` 語法用單引號包住值。

```bash
docker compose -f docker-compose.yml -f docker-compose.ikev2.yml up -d --build
docker compose -f docker-compose.yml -f docker-compose.ikev2.yml ps
```

隧道連線成功後 qBittorrent 才會啟動；中斷時 VPN 容器的出站防火牆會封鎖 qBittorrent 的一般網路流量。IKEv2 模式不在主機公開 torrent 的 6891 埠；若需入站連線，請在 VPN 供應商設定轉送埠，並同步修改 qBittorrent 的監聽埠。

## 環境變數

| 變數 | 說明 |
|------|------|
| `BOT_TOKEN` | Telegram Bot Token |
| `TELEGRAM_API_ID` | 從 https://my.telegram.org 取得 |
| `TELEGRAM_API_HASH` | 從 https://my.telegram.org 取得 |
| `ALLOWED_USER_IDS` | 允許使用的 Telegram User ID（逗號分隔） |
| `ALLOWED_CHAT_IDS` | 允許使用的群組 Chat ID（逗號分隔） |
| `UPLOAD_CHAT_ID` | 檔案上傳目標群組 ID |
| `QB_HOST` | qBittorrent 主機（預設 `localhost`） |
| `QB_PORT` | qBittorrent Web UI 埠（預設 `8080`） |
| `QB_USERNAME` | qBittorrent 帳號（預設 `admin`） |
| `QB_PASSWORD` | qBittorrent 密碼 |
| `R2_ACCOUNT_ID` | Cloudflare Account ID |
| `R2_ACCESS_KEY_ID` | R2 Access Key |
| `R2_SECRET_ACCESS_KEY` | R2 Secret Key |
| `R2_BUCKET_NAME` | R2 Bucket 名稱 |
| `R2_PUBLIC_URL` | R2 公開 URL（選填） |
| `NETORO_URL` | Netoro 網址（如 `https://netoro.treexhd.workers.dev`），設定後啟用「入庫」按鈕 |
| `NETORO_TOKEN` | Netoro `UPLOAD_TOKEN` |
| `STREAM_HOST` | Stream server 公開 URL（如 `http://ip:8082`） |
| `STREAM_SECRET` | Stream URL 簽名密鑰（bot 與 stream 共用） |
| `STREAM_CORS_ORIGINS` | Stream 允許跨域的 Origin，逗號分隔多筆；預設不啟用，`*` 表示允許全部 |
| `STREAM_API_KEY` | Stream API key（選填） |
| `SPLIT_TARGET_SIZE_MB` | Stream 直鏈上傳分割大小上限（預設 `1950` MiB） |
| `CLEANUP_MAX_AGE_HOURS` | 下載與處理目錄檔案自動清理時間（預設 `72` 小時／3 天） |
| `CLEANUP_INTERVAL_MINUTES` | 清理檢查間隔（預設 `5` 分鐘） |
| `PROCESSING_CLEANUP_DELAY_MINUTES` | 上傳暫存檔延遲清除時間（預設 `5` 分鐘）；Bot 重啟時立即清空 `/processing` |

## R2 設定

在 Cloudflare Dashboard 的 R2 Bucket 設定 Lifecycle Rule：

- 條件：所有物件
- 動作：1 天後刪除

## 開發

```bash
cd bot
npm install
npm run dev
```

## License

MIT

### 7z 打包測試

本機需安裝 `7z`（Docker 映像已包含）。在 `bot/` 執行 `node --import tsx --test tests/zipper.test.ts`，驗證 7z／分卷解壓、路徑保留與錯誤處理。

### HTTP 直鏈下載

HTTP／HTTPS 連結在背景處理，下載期間 Bot 仍可接收指令。最多同時處理 3 個連結，額滿時會提示稍後重試。每次 HTTP 傳輸上限為 30 分鐘；失敗時清除未完成的檔案。一般檔案使用獨立任務目錄，完成後接入既有上傳流程。背景下載不會在 Bot 重啟後自動續傳。

qBittorrent 處理 torrent／magnet；一般 HTTP 檔案直鏈由 Bot 下載。測試：在 `bot/` 執行 `node --import tsx --test tests/url.test.ts`。


## Optional Netoro Orchestrator integration

See [Orchestrator bridge](docs/orchestrator-bridge.md). Disabled by default; existing bot workflow is unchanged.
