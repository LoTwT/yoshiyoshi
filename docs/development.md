# 开发与验证指南

本文档记录 `yoshiyoshi`（日语生成式 ASMR 哄睡应用）的本地环境要求、Monorepo 目录约定、邀请码鉴权与日配额/签名安全边界、环境音底噪与日语精选库 Seed 规范、NSH 0.10.1 客户端构建变体约束及日常验证命令。

## 章节概览

1. [环境要求](#1-环境要求)
2. [Workspace 目录结构](#2-workspace-目录结构)
3. [本地开发启动、鉴权配额与密钥边界](#3-本地开发启动鉴权配额与密钥边界)
4. [环境音底噪与日语精选库 Seed](#4-环境音底噪与日语精选库-seed)
5. [NSH 0.10.1 客户端约定与构建变体](#5-nsh-0101-客户端约定与构建变体)
6. [测试与验证命令](#6-测试与验证命令)

---

## 1. 环境要求

- **Node.js**：`>= 26.0.0`（利用原生 TypeScript 类型剥离、`node --test` 与内置 `node:sqlite`）
- **pnpm**：`>= 10.0.0`（本机推荐 `pnpm 12`）
- **NSH CLI**：`nsh 0.10.1`（纯 TSX 全端构建、QuickJS 字节码编译、无头测试与 Web / macOS / Android 打包）
- **FFmpeg**：`ffmpeg 9.x`（需包含 `libmp3lame`、`loudnorm`、`deesser`、`alimiter` 与 `ffprobe`）

初始化安装依赖（自动触发 `prepare` 构建 `@yoshiyoshi/shared`）：

```bash
pnpm install
```

---

## 2. Workspace 目录结构

| 路径 | 包名 / 角色 | 说明 |
|---|---|---|
| `packages/shared` | `@yoshiyoshi/shared` | 零运行时第三方依赖的共享契约：6 款日语预设（含 2 款角色扮演预设 `rainy_cafe_roleplay` / `sleep_clinic_roleplay`、服务端锁定 `style` 与停顿边界）、4 款首发音色、底噪与离散 `gainStep` 枚举、允许行内标签白名单（`ALLOWED_INLINE_TAGS`）、单段重生成契约、鉴权/配额/混音签名 API 类型及面向 QuickJS 客户端的轻量运行时判别函数 |
| `apps/app` | `@yoshiyoshi/app` | `nsh 0.10.1` 纯 TSX 客户端（macOS / Web / Android），含库（精选/我的/收藏）、哄睡工坊、沉浸播放器与设置页，统一从顶层 `"nsh"` 导入 API |
| `apps/server` | `@yoshiyoshi/server` | 基于 Hono + Node 26 + `node:sqlite` 的服务端（含 `src/cli/invite.ts` 邀请码管理 CLI），默认仅绑定 `127.0.0.1:8787` |
| `assets/ambient` | 资产规范 | 环境音底噪母带技术规范与 CC0 1.0 实录素材许可登记（见 `assets/ambient/LICENSES.md`） |
| `assets/triggers` | 资产规范 | 双耳触发音（Triggers）单声道 24kHz WAV 技术规范与 CC0 1.0 实录素材许可登记（见 `assets/triggers/LICENSES.md`） |
| `scripts/` | 开发与运维脚本 | 兼容 macOS `/bin/bash` 3.2 的本地服务端启动脚本、确定性测试底噪/触发音生成脚本、幂等日语精选库 Seed（`scripts/seed-curated.ts`）及跨端生产打包脚本（`scripts/package-app.sh`） |
| `data/` | 本地运行数据 | 已加入 `.gitignore`；存放本地底噪 `data/ambient/`、触发音 `data/triggers/`、SQLite 数据库（`episodes` / `invite_tokens` / `usage_ledger` / `favorites` / `custom_voices`）、主音频、分段纯净 24kHz 单声道 WAV 缓存（`data/segments/<episodeId>/seg-000.wav`…）、自定义音色试听 MP3（`voices/<id>/sample.mp3`）与混音 LRU 缓存，严禁提交进 Git |

---

## 3. 本地开发启动、鉴权配额与密钥边界

### 3.1 环境变量与安全基线

`apps/server` 业务代码**只读取标准 `GEMINI_API_KEY`** 作为模型密钥，绝不在代码中硬编码 `FURIFURI_*` 回退逻辑，也绝不在日志或响应中输出密钥明文。支持以下运行配置变量：

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `GEMINI_API_KEY` | 无 | Gemini 3.8 Flash / TTS `v1beta` 标准密钥（仅生成新剧集或 `seed:curated -- --live` 时需要） |
| `YOSHI_HOST` | `127.0.0.1` | 服务端监听地址；非回环地址自动强制切换为严格 `invite` 鉴权模式 |
| `YOSHI_PORT` | `8787` | 服务端监听端口 |
| `YOSHI_AUTH_MODE` | 回环 `dev` / 非回环强制 `invite` | 鉴权模式：`dev`（仅允许回环地址）或 `invite`（严格邀请码模式） |
| `YOSHI_SIGNING_SECRET` | 回环 `dev` 临时随机密钥 | **严格 `invite` 模式或非回环绑定下必填（`>= 32` 字符，未满足直接 Fail-Closed 拒绝启动）**；用于私有集 `/api/audio/:id`、`/api/episodes/:id/mix` 与自定义音色试听 `/api/voices/:id/sample` 的 HMAC-SHA256 长有效期签名（`exp >= max(7200, ceil(durationSec) + 3600 + 600)`） |
| `YOSHI_DEV_TOKEN` | 无 | 仅回环 `dev` 模式下可选的本地 Bearer 开发令牌；回环下若携带有效 `invite_tokens` 邀请码则始终按该邀请码真实身份与配额运行 |
| `YOSHI_QUOTA_TIMEZONE` | `Asia/Tokyo` | 原子日配额账本（`usage_ledger.day_bucket` `YYYY-MM-DD`）日切时区 |
| `YOSHI_DAILY_GLOBAL_MINUTES` | `60` | 服务端全局单日生成分钟数熔断上限（单用户并发上限 `1`、全局并发上限 `2`，邀请码默认单日 `10` 分钟） |
| `YOSHI_MAX_VOICES_PER_USER` | `5` | 自定义捏声音（Voice Design Studio）单用户自定义音色上限（正整数有界配置） |
| `YOSHI_MAX_VOICES_GLOBAL` | `180` | 服务端全局自定义音色上限（硬上限 `<= 195`，保护 Google 项目级 `200` 自定义音色配额） |
| `YOSHI_MAX_PRIVATE_EPISODES_PER_USER` | `20` | 单用户私有剧集保有上限（正整数 `1..500`，非法值启动即 Fail-Closed）；托管与 BYOK 剧集统一计数，达上限返回 `409 PRIVATE_EPISODE_LIMIT_EXCEEDED`，删除任意私有集后立即释放名额 |
| `YOSHI_ALLOW_BYOK` | `false` | Opt-in 鉴权 BYOK（自带 Gemini API Key 内存透传）开关（`"true"|"1"` / `"false"|"0"`，非法值启动即 Fail-Closed）；默认关闭且 CORS 不放行 `X-Gemini-Api-Key`，携带该头返回 `403 BYOK_DISABLED`（绝不静默退回托管计费） |
| `YOSHI_BYOK_CONCURRENCY` | `2` | 独立 BYOK 并发信号量上限（正整数 `1..8`，非法值启动即 Fail-Closed），与托管池严格隔离 |
| `YOSHI_TRUST_PROXY` | `0` | 仅在受信任反向代理后设为 `1`/`true`，供鉴权失败 IP 滑动窗口限流（超限返回 `429`）优先 O(1) 提取 `X-Forwarded-For` 最右端合法 IP（无 `X-Forwarded-For` 时回退 `X-Real-IP` -> Socket IP） |
| `YOSHI_CORS_ORIGINS` | 本地回环开发源 | 逗号分隔的允许跨域源（或 `*`） |
| `YOSHI_DATA_DIR` / `YOSHI_DB_PATH` / `YOSHI_AMBIENT_DIR` / `YOSHI_TRIGGERS_DIR` | `<repo>/data` 下对应路径 | 运行期 SQLite、音频存储、环境音与触发音目录覆盖 |
| `YOSHI_WEB_DIR` | 无（不启用） | 配置为 `nsh package --target web` 产物目录时启用 Hono 同源静态 Web 托管（精确 `application/wasm` MIME 与 WASM CSP） |
| `YOSHI_AUDIO_STORE` | `local` | 主音频存储后端：`local`（本地磁盘）或 `r2`（Cloudflare R2 AWS SigV4 预签名 `302` 重定向，需配套 `R2_BUCKET`、`R2_ACCESS_KEY_ID`、`R2_SECRET_ACCESS_KEY` 及 `R2_ENDPOINT`/`R2_ACCOUNT_ID`，详见 [./release.md](./release.md)） |

- **配额账本与不吞配额保证**：`POST /api/episodes` 在单次 SQLite `BEGIN IMMEDIATE` 事务内原子校验并发与日配额并写入 `usage_ledger (status='reserved')`；任务完成（`ready`）转为 `committed`（删除已生成剧集不会退还当日已消耗配额）；任务失败、安全拦截、优雅停机 `shutdown()` 或启动僵尸自愈（统一标记 `SERVER_RESTARTED`）均原子更新为 `refunded`。
- **7 天私有集 TTL 与收藏豁免**：私有剧集默认 `expires_at = created_at + 7d`。后台定期清理任务 `cleanupExpiredPrivateEpisodes()` 仅清理过期且**未被所属 `owner_id` 在 `favorites` 表中收藏**的终态私有集（同步删除 SQLite 记录与 `script_json`、音频文件、`segments/<episodeId>/` 分段缓存及混音缓存），被主人收藏的私有集与 `public_curated` 精选集永久保留。
- **分段 WAV 缓存与单段重生成（`POST /api/episodes/:id/segments/:index/regenerate`）**：
  - 剧集生成通过单段质检后会将纯净 24kHz 单声道 WAV 原子落盘至 `data/segments/<episodeId>/seg-000.wav`…；生成失败、`DELETE /api/episodes/:id` 或 7 天 TTL 清理均会同步清理对应目录，避免孤儿文件。
  - 私有 `ready` 剧集在所有者名下且磁盘存在全部段落 WAV 时，`GET /api/episodes/:id` 返回 `canRegenerateSegments: true`（`public_curated` 与无缓存旧剧集返回 `false`）。
  - `POST /api/episodes/:id/segments/:index/regenerate` 支持修改 `text`（`1..320` 字，仅允许 `ALLOWED_INLINE_TAGS`，剥离标签后需含有效可发音文字/数字）、`pan`（`[-0.85, +0.85]`）、`pauseAfterMs`（`[200, 6000]` 整数）或传 `{}` 仅用新 `seed` 重新演绎；按 `1` 分钟粒度在 `usage_ledger`（独立主键 `regen:<episodeId>:<uuid>`）原子预占日配额，仅重生成目标段并复用其余缓存 WAV 完整重合成与重压制；新主音频写入版本化键（`<episodeId>_v<updatedAtMs>.mp3`），再写入段缓存并在 SQLite `BEGIN IMMEDIATE` 事务内原子切换 `audio_key` / `script_json` / `duration_actual_sec` / `updated_at` 与配额提交；任何失败或取消均回滚原段 WAV、删除未引用新音频键并退额，保证原主 MP3 与原段 WAV 全程零破坏；成功后清除 `/mix` 缓存、清理旧 `audioKey` 并在签名 `audioUrl` / `mixUrl` 附加 `v=<updatedAtMs>` 修订参数。
  - 单集进程内编辑锁拒绝并发重生成（`409 EPISODE_REGENERATING`）；若重生成在途收到 `DELETE /api/episodes/:id`，会先中止并等待重生成排空后再删除记录与文件。
- **自定义捏声音（Voice Design Studio）与配额补偿**：`POST /api/voices` 使用进程内原子预占槽位 + SQLite `BEGIN IMMEDIATE` 防止在 `25–35s` 上游耗时期间并发突破 `YOSHI_MAX_VOICES_PER_USER` / `YOSHI_MAX_VOICES_GLOBAL` 上限；`sample_audio` 经 `C2PA` 剥离并转码为紧凑 96kbps CBR MP3（`<= 20s` 含平滑淡出）存入 `voices/<id>/sample.mp3`，并通过 `voice_sample` HMAC 签名提供 Range 试听；若上游创建后本地转码或落库失败，自动 best-effort 调用 `DELETE /v1beta/voices/{id}` 回收远端配额。
- **Opt-in 鉴权 BYOK、独立并发池与零落盘安全边界**：
  - 仅在 `YOSHI_ALLOW_BYOK=true` 时允许通过 `X-Gemini-Api-Key` 请求头透传用户自带 Gemini API Key（CORS 仅此时在 `Access-Control-Allow-Headers` 放行该头，绝不写入 `Access-Control-Expose-Headers`）。
  - **严禁匿名 BYOK**：未通过有效邀请码 Bearer（或回环开发鉴权）携带 `X-Gemini-Api-Key` 时立即返回 `401 BYOK_AUTH_REQUIRED`；非法格式（非 `16..256` 可见 ASCII）返回 `400 INVALID_BYOK_KEY` 且零回显。
  - **跨项目音色约束**：自定义音色（`voice_...`）归属于托管密钥对应的 Google 项目，因此 `POST /api/voices` 携带 BYOK Key 返回 `400 BYOK_NOT_SUPPORTED_FOR_VOICE_DESIGN`，`POST /api/episodes` 与 `POST /api/episodes/:id/segments/:index/regenerate` 选用自定义音色且携带 BYOK Key 返回 `400 BYOK_PREBUILT_VOICES_ONLY`。
  - **纯内存透传与队列隔离**：BYOK Key 仅存于瞬态内存并在任务结束/失败/取消/`shutdown()` 时立即清除，严禁写入 SQLite、日志或错误响应（所有上游错误路径擦除 `AIza...` 与当前请求 Key 字面值）；BYOK 跳过 `usage_ledger` 日配额与托管 `ProactiveTokenBucket` 20 RPM 令牌桶，使用独立 `YOSHI_BYOK_CONCURRENCY` 信号量（并施加单用户并发上限）与托管池严格隔离，同时统一受单用户私有剧集保有上限（`YOSHI_MAX_PRIVATE_EPISODES_PER_USER`）约束。
  - **Google AI Studio 免费层数据提示**：若用户使用 Google AI Studio 免费层（Free Tier）API Key，输入文本可能被 Google 用于模型改进；对隐私敏感的用户应使用付费层（Paid Tier）Key。客户端在「設定」页 BYOK 卡片中以日语显式披露上述条款。

### 3.2 进程作用域加载 `~/.furifuri.env` 启动本地服务

本地开发通过 `scripts/dev-server.sh` 在隔离子进程作用域静默读取 `~/.furifuri.env`（可通过 `FURIFURI_ENV_FILE` 覆盖），在未显式传入 `GEMINI_API_KEY` 时将 `FURIFURI_GEMINI_API_KEY` 映射为 `GEMINI_API_KEY` 并清除 `FURIFURI_GEMINI_API_KEY` 后启动服务：

```bash
pnpm dev:server
# 或直接执行：
bash scripts/dev-server.sh
```

> 安全红线：任何脚本、测试与调试命令严禁打印或回显 `~/.furifuri.env` 中的密钥值，禁止在加载环境变量前后开启 `set -x`。

### 3.3 邀请码管理 CLI (`pnpm invite`)

邀请码采用 `>= 128-bit`（实现为 192-bit `base64url`）密码学随机串，明文**仅在创建时终端输出一次**，SQLite `invite_tokens` 表仅持久化 SHA-256 哈希：

```bash
# 创建普通朋友内测邀请码（默认每日 10 分钟，可通过 --daily-minutes 调整）
pnpm invite -- create --label "友人A" --daily-minutes 15

# 创建管理员邀请码
pnpm invite -- create --label "管理者" --daily-minutes 30 --admin

# 查看邀请码列表（仅展示 ID、状态、角色、配额与标签，不含明文或哈希）
pnpm invite -- list

# 吊销指定邀请码（立即失效）
pnpm invite -- revoke <invite-id>
```

---

## 4. 环境音底噪与日语精选库 Seed

### 4.1 环境音底噪规范与开发素材生成

- 正式底噪规格与 CC0 许可要求详见 [../assets/ambient/LICENSES.md](../assets/ambient/LICENSES.md)（3 款 `90–120s` 长循环：`rain`、`fireplace`、`night_breeze`，立体声 44.1kHz，集成响度 `-28 ~ -30 LUFS`，首尾 `1.5s` 平滑包络，仅限 `.m4a`/`.mp3`，**严禁 `.ogg`**）。
- 本地开发与离线测试运行确定性生成脚本即可在 `data/ambient/` 下产出 3 条立体声 44.1kHz `-29 LUFS` MP3：

```bash
pnpm ambient:dev
# 或指定时长（默认 96 秒，支持 4–3600 秒十进制正数）：
AMBIENT_DURATION_SEC=96 bash scripts/generate-dev-ambient.sh
```

### 4.2 双耳触发音（Triggers）规范与开发素材生成

- 正式触发音规格与 CC0 许可要求详见 [../assets/triggers/LICENSES.md](../assets/triggers/LICENSES.md)（4 款白名单：`soft_tapping`、`page_turn`、`brush_sweep`、`ear_fluff`，单声道 24kHz 16-bit PCM WAV，时长 `1.5–4.0s`，峰值 `<= -3.0 dBFS`，带柔和包络，**严禁 `.ogg`**）。
- 本地开发与离线测试运行确定性生成脚本即可在已忽略的 `data/triggers/` 下产出 4 条柔和的 24kHz 单声道 WAV 并经 `ffprobe` 校验：

```bash
pnpm triggers:dev
# 或直接执行：
/bin/bash scripts/generate-dev-triggers.sh
```

- 若运行期某触发音 `.wav` 缺失，服务端 `BinauralDsp` 会安全跳过对应 cue 并记录告警，不会崩溃整集渲染。

### 4.3 日语精选库幂等 Seed (`pnpm seed:curated`)

- **默认离线模式（零网络请求、零 API 成本）**：利用本机 `ffmpeg` 合成 3 条立体声短演示 MP3 并幂等写入 `public_curated` 精选集（`curated_yoshiyoshi_comfort`、`curated_sleep_breathing`、`curated_rainy_night_talk`，`owner_id: null, expires_at: null`）；重复执行自动跳过已就绪精选，传入 `--force` 原地更新亦不会清空已有用户收藏：

```bash
pnpm seed:curated
```

- **可选在线高质量生成模式（`--live`）**：显式传入 `--live` 且配置标准 `GEMINI_API_KEY` 时调用真实 Gemini 3.8 Flash + TTS + 双耳母带管线生成精选音频（默认测试与 CI 绝不触发）：

```bash
GEMINI_API_KEY="..." pnpm seed:curated -- --live --force
```

---

## 5. NSH 0.10.1 客户端约定与构建变体

1. **顶层模块导入硬约束**：
   - 客户端业务代码必须**统一从顶层 `"nsh"` 导入** `{ AudioPlayer, Storage, openUrl, host, signal, computed, mount, View, Text }` 等核心 API（原生输入框 `<Input>` 来自 `"nsh/base"`）。
   - NSH 0.10.1 **不存在** `nsh/audio` 或 `nsh/storage` 子路径；仅测试文件 `*.test.tsx` 使用 `nsh/test`。
   - `Storage` 仅持久化轻量偏好、邀请码 Bearer Token 与未登录访客的精选集收藏 ID（硬性守卫 `< 4 KiB`，不存音频或台本；当服务端启用 Opt-in BYOK 时，用户自带 Gemini API Key **仅存于内存 `signal`**，严禁写入 `Storage`、URL 参数或偏好对象，页面刷新、退出或切换/清除邀请码时立即清空）。
2. **共享包零重依赖**：
   - `@yoshiyoshi/shared` 面向客户端主入口保持零第三方运行时依赖，避免大型校验库膨胀 QuickJS 字节码或触发原型链兼容问题；服务端专用库仅留在 `apps/server`。
3. **薄 `web.host` 音频宿主桥与 `capabilities.host` 授权约定**：
   - `apps/app/nsh.json` 通过 `"web": { "host": "web/audio-host.js" }` 注入薄 Web 宿主桥，利用 Web Audio `AudioContext` + `GainNode` 接管 iOS Safari 只读 `HTMLAudioElement.volume` 与 10 秒睡眠指数淡出（在 `<audio>.src` 赋值前设置 `crossOrigin = "anonymous"`，并在起播/恢复/锁屏事件中自动唤醒 `"suspended"` 与 WebKit `"interrupted"` 上下文），同时接入 `navigator.mediaSession` 提供锁屏播控；若 `GainNode` 构建失败且设备音量只读，自动通知 `PlaybackAdapter` 降级至服务端签名 `/mix` 单轨混音流。
   - 使用 `host.call` / `host.post` / `host.on` 时，必须在 `nsh.json` 的 `capabilities.host` 中显式声明模式白名单 `"host": ["yoshi.audio.*"]`（未授权将触发 `ERR_ACCESS_DENIED`）。
   - **无头测试兼容要求**：`nsh test` 在无头 QuickJS 运行时中同样会加载 `web.host`（此时不存在 `window`、`document`、`Audio`、`navigator`），因此 `web/audio-host.js` 内所有浏览器 DOM / Web Audio / MediaSession 访问必须严格做运行时特性探测。
4. **`nsh.json` 网络权限与开发 / 生产构建变体**：
   - 在 `nsh 0.10.1`（`crates/nsh-core/src/access.rs`）中，`capabilities.network` 支持 `hosts`、`http` 与 `sockets` 三个键（`capabilities.network` 下**没有** `allowHttp` 字段）。
   - `capabilities.network.hosts` 默认仅授予 `https:` / `wss:`；本地开发需同时在 `capabilities.network.http` 中显式为回环地址声明 `"schemes": ["http", "https"]`（涵盖本机 `127.0.0.1`、`localhost` 与 Android 模拟器宿主机回环 `10.0.2.2`）：
     ```json
     "network": {
       "hosts": ["127.0.0.1", "localhost", "10.0.2.2"],
       "http": [
         { "host": "127.0.0.1", "schemes": ["http", "https"] },
         { "host": "localhost", "schemes": ["http", "https"] },
         { "host": "10.0.2.2", "schemes": ["http", "https"] }
       ]
     }
     ```
   - **生产发布变体收敛（`scripts/package-app.sh` 隔离构建注入）**：生产构建通过 `pnpm package:web` / `pnpm package:macos` / `pnpm package:android` 在临时工作目录移除所有回环地址与 `http` 明文规则，将 `capabilities.network.hosts` 收敛为正式 HTTPS API/R2 域名，并将 `capabilities.openUrl.schemes` 收敛为 `["https"]`（详见 [./release.md](./release.md)）：
     ```json
     "openUrl": {
       "schemes": ["https"]
     },
     "network": {
       "hosts": ["yoshi.example.com"]
     }
     ```
5. **Web 端 CSP 与 `ffmpeg 9.1` 编码实测校准备注**：
   - `nsh package --target web` 产出的 WebAssembly 运行时在启用 `Content-Security-Policy` 时需要：`script-src 'self' 'wasm-unsafe-eval'; img-src 'self' blob: data:`（PR5 同源托管时需对齐响应头）。
   - 本机 `ffmpeg 9.1` 的 `libmp3lame` 编码器默认以 `-b:a <bitrate>`（不带 `-q:a` 且 `-abr 0`）输出标准 CBR 流，配合容器层 `-write_xing 1` 写入精确 Seek 头；**不存在 `-cbr 1` 参数**（传入会报错 `Unrecognized option 'cbr'`）。

---

## 6. 测试与验证命令

在仓库根目录执行全仓离线门禁（无需配置 `GEMINI_API_KEY`）：

```bash
# 1. 构建共享包并对 shared / server / NSH app 执行完整类型检查
pnpm check

# 2. 运行 shared 单测、server 鉴权/配额/收藏/签名/TTL/seed 单测与 NSH 无头测试
pnpm test

# 3. 构建全仓产物（shared dist、server dist 与 NSH release bundle）
pnpm build
```

针对 `apps/app` 的 NSH 专项验证与 Web 静态站点打包（默认输出至已忽略的 `apps/app/.nsh/out`）：

```bash
cd apps/app
nsh check .
nsh test .
nsh package --target web .
```
