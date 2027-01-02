# 部署与发布指南

本文档记录 `yoshiyoshi`（日语生成式 ASMR 哄睡应用）的生产部署拓扑、单容器 Docker 运行方式、反向代理安全配置、可选 Cloudflare R2 对象存储与 Range CORS 设置、首次上线数据初始化、三端（Web / macOS / Android）生产打包脚本及发布后验收清单。日常本地开发与离线测试命令见 [./development.md](./development.md)。

## 章节概览

1. [生产架构与环境变量矩阵](#1-生产架构与环境变量矩阵)
2. [单容器 Docker 部署（VPS / Fly.io / Railway）](#2-单容器-docker-部署vps--flyio--railway)
3. [反向代理配置（Nginx / Caddy）](#3-反向代理配置nginx--caddy)
4. [Cloudflare R2 对象存储与 Range CORS 配置](#4-cloudflare-r2-对象存储与-range-cors-配置)
5. [首次上线初始化（底噪、精选 Seed 与邀请码）](#5-首次上线初始化底噪精选-seed-与邀请码)
6. [跨端生产打包（Web / macOS / Android）](#6-跨端生产打包web--macos--android)
7. [发布后验收清单](#7-发布后验收清单)

---

## 1. 生产架构与环境变量矩阵

生产环境采用**单容器同源架构**：Hono 服务端（Node 26 + `node:sqlite` + `ffmpeg`）同时承载 `/api/*` JSON/流媒体接口与 `YOSHI_WEB_DIR` 下的 NSH WebAssembly 静态站点，彻底消除 Web 端跨源预检开销。

- **单实例约束**：由于状态层使用嵌入式 SQLite（WAL 模式）与进程内令牌桶/混音信号量，生产部署必须保持**单活跃实例（`1` replica）+ 持久化块存储卷（`/data`）**，不可在共享网络文件系统（NFS/SMB）或多副本并发写同一 SQLite 文件。
- **配置模板**：根目录 [../.env.example](../.env.example) 列出了全部生产环境变量与说明。上线前至少确认以下必填项：

| 环境变量 | 生产要求 | 说明 |
|---|---|---|
| `YOSHI_HOST` | `0.0.0.0`（容器内）或 `127.0.0.1`（宿主机反代后） | 非回环绑定自动强制启用严格 `invite` 模式 |
| `YOSHI_AUTH_MODE` | `invite` | 生产强制使用邀请码 SHA-256 鉴权，禁用 `dev` 模式 |
| `YOSHI_SIGNING_SECRET` | **必填（`>= 32` 字符）** | 通过 `openssl rand -base64 32` 生成；未满足长度或使用示例占位符（`replace-with-*`）时服务直接 Fail-Closed 拒绝启动 |
| `GEMINI_API_KEY` | 在线生成必填 | Gemini 3.8 Flash / TTS `v1beta` 标准密钥（仅通过运行期环境变量或平台 Secret 注入） |
| `YOSHI_DATA_DIR` | `/data` | 持久化挂载点（含 `yoshiyoshi.sqlite`、`ambient/`、`mix-cache/` 及本地 `episodes/`） |
| `YOSHI_WEB_DIR` | `/app/web` | 启用 Hono 同源静态 Web 托管（精确返回 `.wasm` `application/wasm` 与 WASM CSP） |
| `YOSHI_TRUST_PROXY` | 反代后设为 `1` | 启用后优先 O(1) 提取 `X-Forwarded-For` 最右端追加 IP，防止客户端伪造 `X-Real-IP` 绕过鉴权失败限流 |
| `YOSHI_AUDIO_STORE` | `local`（默认）或 `r2` | 设为 `r2` 时主音频与自定义音色试听样本（`voices/<id>/sample.mp3`）直传 Cloudflare R2，`/api/audio/:id` 与 `/api/voices/:id/sample` 验签后返回 `302` 预签名短链重定向 |
| `YOSHI_MAX_VOICES_PER_USER` / `YOSHI_MAX_VOICES_GLOBAL` | 默认 `5` / `180` | 自定义捏声音（Voice Design Studio）单用户与全局音色上限（`YOSHI_MAX_VOICES_GLOBAL` 硬上限 `<= 195`，保护 Google 200-voice 项目配额） |
| `YOSHI_MAX_PRIVATE_EPISODES_PER_USER` | 默认 `20`（`1..500`） | 单用户私有剧集保有上限（托管与 BYOK 统一计数，达上限返回 `409 PRIVATE_EPISODE_LIMIT_EXCEEDED`） |
| `YOSHI_ALLOW_BYOK` / `YOSHI_BYOK_CONCURRENCY` | 默认 `false` / `2`（`1..8`） | Opt-in 鉴权 BYOK 开关与独立 BYOK 并发信号量上限；生产默认关闭（`403 BYOK_DISABLED` 且 CORS 不放行 `X-Gemini-Api-Key`）；开启后严禁匿名 BYOK（`401 BYOK_AUTH_REQUIRED`）、纯内存零落盘透传、仅限预置音色，并向用户披露 Google AI Studio 免费层 Key 数据条款 |

---

## 2. 单容器 Docker 部署（VPS / Fly.io / Railway）

仓库根目录的 [../Dockerfile](../Dockerfile) 采用两阶段构建：
1. **Builder 阶段**：基于 `node:26-slim` 安装 `pnpm` 与 `nsh 0.10.1`（`web` 组件），编译 `@yoshiyoshi/shared` 与 `@yoshiyoshi/server`，并调用 `scripts/package-app.sh --target web --same-origin` 生成剔除所有回环/明文 HTTP 权限的生产 Web 静态包。
2. **Runtime 阶段**：基于 `node:26-slim` 仅安装 `ffmpeg` 与 `ca-certificates`，以非 root 用户 `node` 运行，暴露 `8787` 端口并内置 `/api/health` `HEALTHCHECK`。

### 2.1 VPS / 自托管 Docker 构建与启动

若启用 Cloudflare R2 重定向，建议在构建镜像时通过 `--build-arg R2_ORIGIN` 同步将 R2 域名注入 NSH Web 端构建期网络白名单：

```bash
# 1. 构建镜像（本地磁盘存储模式）
docker build -t yoshiyoshi:latest .

# （可选）若启用 Cloudflare R2，将 R2 域名（支持逗号分隔同时传入 R2_ENDPOINT 与 R2_PUBLIC_BASE_URL）传入构建参数：
docker build \
  --build-arg R2_ORIGIN="https://<account-id>.r2.cloudflarestorage.com,https://media.yoshi.example.com" \
  -t yoshiyoshi:latest .

# 2. 创建持久化卷并启动容器（仅向宿主机回环暴露 8787，由宿主机 Nginx/Caddy 提供 HTTPS）
docker volume create yoshiyoshi-data

docker run -d \
  --name yoshiyoshi \
  --restart unless-stopped \
  -p 127.0.0.1:8787:8787 \
  -v yoshiyoshi-data:/data \
  -e GEMINI_API_KEY="${GEMINI_API_KEY}" \
  -e YOSHI_SIGNING_SECRET="${YOSHI_SIGNING_SECRET}" \
  -e YOSHI_TRUST_PROXY="1" \
  -e YOSHI_QUOTA_TIMEZONE="Asia/Tokyo" \
  -e YOSHI_DAILY_GLOBAL_MINUTES="60" \
  yoshiyoshi:latest
```

### 2.2 Fly.io 与 Railway 部署要点

- **Fly.io**：
  1. 创建单区域持久化卷（如东京 `nrt`）：`fly volumes create yoshi_data --region nrt --size 10`，在 `fly.toml` 中挂载 `[mounts] source = "yoshi_data" destination = "/data"`。
  2. 固定单实例：`fly scale count 1`（防止多实例分裂 SQLite）。
  3. 通过 `fly secrets set GEMINI_API_KEY=... YOSHI_SIGNING_SECRET=...` 注入机密，并设置 `env.YOSHI_TRUST_PROXY = "1"`（Fly Proxy 自动在 `X-Forwarded-For` 末尾追加真实客户端 IP）。
  4. 健康检查对齐 `GET /api/health`（端口 `8787`）。
- **Railway**：
  1. 选择仓库根目录 `Dockerfile` 构建，添加 Volume 挂载至 `/data`（注意确认卷针对 UID `1000` `node` 用户可写，或启用 `RAILWAY_RUN_UID=0` 仅做首次目录授权后切回 `node`）。
  2. 在 Variables 中注入 `GEMINI_API_KEY`、`YOSHI_SIGNING_SECRET`、`YOSHI_TRUST_PROXY=1`（及可选 `R2_*` 变量），副本数保持 `1`。

---

## 3. 反向代理配置（Nginx / Caddy）

当容器位于反向代理之后且设置了 `YOSHI_TRUST_PROXY=1` 时，服务端按以下优先级提取限流客户端 IP：
1. 若存在 `X-Forwarded-For`，以 O(1) 提取最右端逗号分隔字段并经 `node:net` `isIP()` 校验（若最右端非法则直接回退底层 Socket IP，**绝不回退可能被客户端伪造的 `X-Real-IP`**）；
2. 仅当请求完全不含 `X-Forwarded-For` 时，才读取合法 `X-Real-IP`。

### 3.1 Caddy（推荐，自动管理 HTTPS 并安全追加 `X-Forwarded-For`）

```caddyfile
yoshi.example.com {
    encode zstd gzip

    reverse_proxy 127.0.0.1:8787 {
        # 显式剥离客户端传入的 X-Real-IP，统一由 Caddy 追加可信 X-Forwarded-For
        header_up -X-Real-IP
    }
}
```

### 3.2 Nginx

```nginx
server {
    listen 443 ssl http2;
    server_name yoshi.example.com;

    # SSL 证书配置略 ...

    # 延长混音导出 (/mix) 与音频流读取超时
    proxy_read_timeout 180s;
    proxy_send_timeout 180s;

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;

        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        # 使用 $proxy_add_x_forwarded_for 在最右端追加真实 $remote_addr
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        # 覆盖（或清空）客户端自带的 X-Real-IP，杜绝伪造
        proxy_set_header X-Real-IP $remote_addr;

        # 关闭代理缓冲以保证 Range 206 音频拖拽首包低延迟
        proxy_buffering off;
    }
}
```

---

## 4. Cloudflare R2 对象存储与 Range CORS 配置

当朋友内测并发试听增多、希望免除单容器出口带宽压力时，可开启 `YOSHI_AUDIO_STORE=r2`：
- 生成管线与 `seed:curated` 完成双耳母带后，通过零额外 SDK 的内置 **AWS Signature V4** 将 MP3 上传至私有 R2 桶；
- 客户端请求 `GET` / `HEAD /api/audio/:id` 时，Hono 完成私有集 HMAC 验签后直接返回 **`302 Found`** + `Cache-Control: private, no-store` + 短时效（默认 `900s`）对应 HTTP 方法的 R2 预签名 URL；
- 若调用 `/api/episodes/:id/mix` 预混或导出完整 MP3，服务端按需将主音频安全拉取至 `/data/tmp` 受控临时文件交由 `AudioMixer` 混音（命中 500 MiB LRU 缓存后无需重复混音），并在 `finally`（或直通流结束时）自动清理临时文件。

### 4.1 R2 环境变量配置

在容器环境中设置（缺一启动时立即 Fail-Closed 报错退出）：

```bash
YOSHI_AUDIO_STORE=r2
R2_BUCKET=yoshiyoshi-audio
R2_ACCOUNT_ID=<your-cloudflare-account-id>
# 或显式指定 R2_ENDPOINT=https://<your-cloudflare-account-id>.r2.cloudflarestorage.com
R2_ACCESS_KEY_ID=<r2-s3-api-token-access-key-id>
R2_SECRET_ACCESS_KEY=<r2-s3-api-token-secret-access-key>
R2_KEY_PREFIX=episodes
R2_PRESIGN_TTL_SEC=900
```

> 隐私保护说明：可选变量 `R2_PUBLIC_BASE_URL` 仅对 `public_curated` 公共精选集生效；用户生成的 `private` 私有剧集**始终**强制走 `R2_ENDPOINT` 短时效 SigV4 预签名链接，因此请将 R2 桶保持为**私有访问**（除非你专门将精选前缀暴露于只读 CDN）。

### 4.2 R2 桶 CORS 规则（Web 端 `GainNode` 与拖拽进度条必需）

因为 Web 端 `web/audio-host.js` 为 `<audio>` 设置了 `crossOrigin = "anonymous"` 以驱动 iOS Safari `GainNode` 音量/10 秒睡眠淡出，当 `/api/audio/:id` `302` 重定向至 R2 域名时，R2 桶**必须配置支持 `Range` 的 CORS 策略**：

```json
[
  {
    "AllowedOrigins": [
      "https://yoshi.example.com"
    ],
    "AllowedMethods": [
      "GET",
      "HEAD"
    ],
    "AllowedHeaders": [
      "Range",
      "If-Range"
    ],
    "ExposeHeaders": [
      "Accept-Ranges",
      "Content-Range",
      "Content-Length",
      "ETag"
    ],
    "MaxAgeSeconds": 86400
  }
]
```

同时，Hono 静态 Web 中间件在检测到 `R2AudioStore` 启用时，会自动将 R2 源域名追加进 HTML 响应头 `Content-Security-Policy` 的 `media-src` 与 `connect-src`。

---

## 5. 首次上线初始化（底噪、精选 Seed 与邀请码）

容器首次挂载空 `/data` 卷启动后，按顺序执行以下三步初始化：

### 5.1 准备 3 款长循环环境音底噪（`/data/ambient`）

将符合 [../assets/ambient/LICENSES.md](../assets/ambient/LICENSES.md) 规范（立体声 44.1kHz、`-28 ~ -30 LUFS`、首尾 `1.5s` 包络、`.mp3` 或 `.m4a`，**严禁 `.ogg`**）的 `rain`、`fireplace`、`night_breeze` 拷入 `/data/ambient/`；若需先使用确定性合成底噪快速验证链路，可直接在容器内执行：

```bash
docker exec yoshiyoshi bash -c 'AMBIENT_OUT_DIR=/data/ambient bash /app/scripts/generate-dev-ambient.sh'
```

### 5.2 初始化日语精选哄睡库（幂等 `seed-curated`）

```bash
# 方式 A：离线零 API 成本快速写入 3 条演示精选集（适合连通性验收）
docker exec yoshiyoshi node /app/apps/server/dist/cli/seed-curated.js

# 方式 B：调用真实 Gemini 3.8 Flash + TTS + 双耳母带生成正式日语精选集（推荐正式开放前执行一次）
docker exec yoshiyoshi node /app/apps/server/dist/cli/seed-curated.js --live --force
```

### 5.3 创建管理员与朋友内测邀请码

邀请码明文（192-bit 随机 `base64url`）**仅在创建时回显一次**，数据库仅保存 SHA-256 哈希：

```bash
# 创建管理员邀请码（每日 30 分钟配额）
docker exec yoshiyoshi node /app/apps/server/dist/cli/invite.js create --label "管理者" --daily-minutes 30 --admin

# 创建朋友内测邀请码（默认每日 10 分钟，可按需指定 --daily-minutes）
docker exec yoshiyoshi node /app/apps/server/dist/cli/invite.js create --label "友人A" --daily-minutes 15

# 查看已有邀请码状态或吊销指定邀请码
docker exec yoshiyoshi node /app/apps/server/dist/cli/invite.js list
docker exec yoshiyoshi node /app/apps/server/dist/cli/invite.js revoke <invite-id>
```

---

## 6. 跨端生产打包（Web / macOS / Android）

所有客户端生产打包统一通过 [../scripts/package-app.sh](../scripts/package-app.sh)（兼容 macOS `/bin/bash` 3.2）执行。该脚本在隔离临时目录中生成生产收敛版 `nsh.json` 与 `src/build-config.ts`（**绝不改动 Git 跟踪的 `apps/app/nsh.json` 与源码**，退出时通过 `trap EXIT` 清理）：
- 彻底移除 `127.0.0.1`、`localhost`、`10.0.2.2` 与全部 `capabilities.network.http` 明文规则；
- 将 `capabilities.openUrl.schemes` 严格收敛为 `["https"]`；
- 将 `capabilities.network.hosts` 严格收敛为 `--api-origin`（及可选 `--r2-origin`，支持重复传入或逗号分隔多个 HTTPS Origin 并自动去重）对应的 HTTPS 域名。

默认输出目录为 `dist/packages`（可通过 `--out <dir>` 覆盖）。

### 6.1 Web 静态站点打包

```bash
# 同源单容器部署（客户端发起相对路径 /api/* 请求）
pnpm package:web -- --same-origin

# 若启用了 R2 302 重定向，同时声明 R2 域名（支持逗号分隔或重复传入 --r2-origin，以同时覆盖 R2_ENDPOINT 与 R2_PUBLIC_BASE_URL）：
pnpm package:web -- --same-origin \
  --r2-origin https://<account-id>.r2.cloudflarestorage.com,https://media.yoshi.example.com

# 若前后端分离部署在不同 HTTPS 域名（亦可重复传入 --r2-origin）：
pnpm package:web -- --api-origin https://api.yoshi.example.com \
  --r2-origin https://<account-id>.r2.cloudflarestorage.com \
  --r2-origin https://media.yoshi.example.com
```

脚本会自动校验 `dist/packages/yoshiyoshi/` 下 `index.html`、`*.wasm`、`host.*.js` 齐全，提取并写出 `capabilities.json`，同时校验产物内零回环地址与零明文 `http` 规则。

### 6.2 macOS 原生应用打包（Apple Silicon ad-hoc 签名）

前置条件：宿主机需为 macOS 且已安装 NSH `macos-linker` 组件（若未安装，脚本不会静默修改宿主机，而是打印指引并以非零退出）：

```bash
# 首次在本机按需安装 macos-linker 组件
nsh component add macos-linker

# 打包生产 macOS .app（脚本固定传入 Apple Silicon 必需的 `--sign -` ad-hoc 签名）
pnpm package:macos -- --api-origin https://yoshi.example.com
```

### 6.3 Android APK 打包（`targetSdk: 36` + `arm64-v8a`）

前置条件：已安装 NSH `android` 运行时组件（`nsh component add android`），且已安装 Android SDK（含 Platform 36 与 Build-Tools）并导出 `ANDROID_HOME`（或 `ANDROID_SDK_ROOT`）：

```bash
export ANDROID_HOME="$HOME/Library/Android/sdk"
export ANDROID_SDK_ROOT="$ANDROID_HOME"

# 自动注入 android.targetSdk = 36 并固定构建 arm64-v8a 架构
pnpm package:android -- --api-origin https://yoshi.example.com
```

> 正式分发签名补充：默认 `nsh package --target android` 使用本机调试密钥便于真机侧载验证；对外内测分发固定升级链路时，建议通过 `nsh package` 的 `--keystore <path> --key-alias <alias>`（配合环境变量 `NSH_KEYSTORE_PASSWORD`）使用独立 Release Keystore 签名。

---

## 7. 发布后验收清单

每次部署或更新镜像后，按以下清单逐项核验：

1. **健康检查与依赖就绪**：
   ```bash
   curl -fsS https://yoshi.example.com/api/health
   ```
   确认返回 `200 OK`、`ok: true`、`capabilities.ffmpeg.available: true` 且 `geminiApiKeyConfigured: true`。
2. **Web 同源静态托管、WASM MIME 与 CSP**：
   - `curl -fsSI https://yoshi.example.com/` 返回 `200`、`Content-Type: text/html; charset=utf-8`、`X-Content-Type-Options: nosniff`，且 `Content-Security-Policy` 包含 `script-src 'self' 'wasm-unsafe-eval'; img-src 'self' blob: data:`（启用 R2 时 `media-src` 与 `connect-src` 含 R2 域名）；
   - 请求站点中的 `/<nsh>.wasm` 返回精确 `Content-Type: application/wasm`（不含 `; charset=utf-8`，浏览器控制台无 `WebAssembly.compileStreaming` 降级警告）；
   - `curl -i https://yoshi.example.com/api/unknown` 返回 `404` `application/json`（`NOT_FOUND`），不回退 `index.html`。
3. **公共精选集免登试听与 Range `206` 流播**：
   - 未填邀请码打开首页即可看到 3 条 `【厳選】` 日语剧集；
   - 点击播放验证双轨（耳语人声 + 环境底噪循环）正常起播，拖拽进度条在 `local` 模式下返回 `206 Partial Content`，在 `r2` 模式下 `/api/audio/:id` 返回 `302` 且 R2 响应 `206` 并暴露 `Content-Range` 头。
4. **邀请码鉴权、日配额与私有集隔离**：
   - 在「設定」页输入有效邀请码，核对 `/api/me` 显示正确的剩余分钟数与 `Asia/Tokyo` 日切日期；
   - 生成 1 分钟测试剧集，确认完成后私有集 `audioUrl` 携带 `exp` 与 `sig` HMAC 签名，去除 `sig` 直接访问 `/api/audio/:id` 返回 `403 INVALID_MEDIA_SIGNATURE`；
   - 点击「完全版 MP3 を書き出す」确认可正常下载合成后的 96kbps CBR MP3。
5. **反代限流隔离（`YOSHI_TRUST_PROXY=1`）**：
   - 从单一客户端连续发送错误 Bearer 令牌触发 `429 TOO_MANY_AUTH_FAILURES` 时，另一网络 IP 的正常邀请码用户不受影响。
6. **BYOK 默认关闭与单用户私有集上限验证**：
   - 未显式开启 `YOSHI_ALLOW_BYOK=true` 时，确认 `GET /api/me` 返回 `byokEnabled: false`、预检响应 `Access-Control-Allow-Headers` 不含 `X-Gemini-Api-Key`，携带该头调用 `POST /api/episodes` 返回 `403 BYOK_DISABLED`；
   - 若显式开启 `YOSHI_ALLOW_BYOK=true`，确认未鉴权请求携带 `X-Gemini-Api-Key` 返回 `401 BYOK_AUTH_REQUIRED`（零匿名 BYOK），且前端「設定」页完整展示内存隔离、预置音色限制及 Google AI Studio 免费层（Free Tier）数据隐私提示。
