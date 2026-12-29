# 开发与验证指南

本文档记录 `yoshiyoshi`（日语生成式 ASMR 哄睡应用）的本地环境要求、Monorepo 目录约定、密钥加载边界、环境音底噪规范、NSH 0.10.1 客户端构建变体约束及日常验证命令。

## 章节概览

1. [环境要求](#1-环境要求)
2. [Workspace 目录结构](#2-workspace-目录结构)
3. [本地开发启动与密钥边界](#3-本地开发启动与密钥边界)
4. [环境音底噪规范与开发素材生成](#4-环境音底噪规范与开发素材生成)
5. [NSH 0.10.1 客户端约定与构建变体](#5-nsh-0101-客户端约定与构建变体)
6. [测试与验证命令](#6-测试与验证命令)

---

## 1. 环境要求

- **Node.js**：`>= 26.0.0`（利用原生 TypeScript 类型剥离、`node --test` 与后续内置 `node:sqlite`）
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
| `packages/shared` | `@yoshiyoshi/shared` | 零运行时第三方依赖的共享契约：4 款日语预设（含服务端锁定 `style` 与停顿边界）、4 款首发音色、底噪与离散 `gainStep` 枚举、API 类型及面向 QuickJS 客户端的轻量运行时判别函数 |
| `apps/app` | `@yoshiyoshi/app` | `nsh 0.10.1` 纯 TSX 客户端（macOS / Web / Android），统一从顶层 `"nsh"` 导入 API |
| `apps/server` | `@yoshiyoshi/server` | 基于 Hono + Node 26 的轻量服务端，默认仅绑定 `127.0.0.1:8787` |
| `assets/ambient` | 资产规范 | 环境音底噪母带技术规范与 CC0 1.0 实录素材许可登记（见 `assets/ambient/LICENSES.md`） |
| `scripts/` | 开发脚本 | 兼容 macOS `/bin/bash` 3.2 的本地服务端启动脚本与确定性测试底噪生成脚本 |
| `data/` | 本地运行数据 | 已加入 `.gitignore`；存放本地生成的测试底噪 `data/ambient/`、SQLite 数据库与缓存音频，禁止提交进 Git |

---

## 3. 本地开发启动与密钥边界

- **业务代码单一变量原则**：`apps/server` 业务代码**只读取标准环境变量 `GEMINI_API_KEY`**（可选服务配置：`YOSHI_HOST` 默认 `127.0.0.1`，`YOSHI_PORT` 默认 `8787`，`YOSHI_DEV_TOKEN` 开发写接口 Bearer 令牌，`YOSHI_CORS_ORIGINS` 逗号分隔允许源，`YOSHI_DATA_DIR` / `YOSHI_DB_PATH` / `YOSHI_AMBIENT_DIR` 运行数据目录覆盖），绝不在代码中硬编码 `FURIFURI_*` 回退逻辑，也绝不在日志或响应中输出密钥明文。
- **非回环绑定安全基线（Fail-Closed）**：若 `YOSHI_HOST` 配置为非回环地址（非 `127.0.0.1` / `localhost` / `::1`），服务端启动时强制要求配置非空 `YOSHI_DEV_TOKEN`（未配置则直接拒绝启动）；一旦配置了 `YOSHI_DEV_TOKEN`（含回环地址），`POST /api/episodes` 与 `DELETE /api/episodes/:id` 均通过常量时间比对校验 `Authorization: Bearer <token>`。
- **进程作用域加载 `~/.furifuri.env`**：本地开发通过 `scripts/dev-server.sh` 在子进程作用域静默加载 `~/.furifuri.env`（可通过 `FURIFURI_ENV_FILE` 覆盖路径），在未显式传入 `GEMINI_API_KEY` 时将 `FURIFURI_GEMINI_API_KEY` 映射为 `GEMINI_API_KEY` 并清除 `FURIFURI_GEMINI_API_KEY` 后启动服务：

```bash
pnpm dev:server
# 或直接执行：
bash scripts/dev-server.sh
```

> 安全红线：任何脚本、测试与调试命令严禁打印或回显 `~/.furifuri.env` 中的密钥值，禁止在加载环境变量前后开启 `set -x`。

---

## 4. 环境音底噪规范与开发素材生成

- 正式底噪规格与 CC0 许可要求详见 [../assets/ambient/LICENSES.md](../assets/ambient/LICENSES.md)（3 款 `90–120s` 长循环：`rain`、`fireplace`、`night_breeze`，立体声 44.1kHz，集成响度 `-28 ~ -30 LUFS`，首尾 `1.5s` 平滑包络，仅限 `.m4a`/`.mp3`，**严禁 `.ogg`**）。
- 本地开发与离线集成测试无需提交大体积二进制，直接运行确定性生成脚本即可在 `data/ambient/` 下产出 3 条立体声 44.1kHz `-29 LUFS` MP3：

```bash
pnpm ambient:dev
# 或可指定时长（默认 96 秒，支持 4–3600 秒十进制正数）：
AMBIENT_DURATION_SEC=96 bash scripts/generate-dev-ambient.sh
```

---

## 5. NSH 0.10.1 客户端约定与构建变体

1. **顶层模块导入硬约束**：
   - 客户端业务代码必须**统一从顶层 `"nsh"` 导入** `{ AudioPlayer, Storage, openUrl, signal, computed, mount, View, Text }` 等 API。
   - NSH 0.10.1 **不存在** `nsh/audio` 或 `nsh/storage` 子路径；仅测试文件 `*.test.tsx` 使用 `nsh/test`。
2. **共享包零重依赖**：
   - `@yoshiyoshi/shared` 面向客户端主入口保持零第三方运行时依赖，避免大型校验库膨胀 QuickJS 字节码或触发原型链兼容问题；后续服务端若引入 `zod`，应仅留在 `apps/server` 或独立子路径中。
3. **`nsh.json` 网络权限与开发 / 生产构建变体**：
   - 在 `nsh 0.10.1`（`crates/nsh-core/src/access.rs`）中，`capabilities.network` 支持 `hosts`、`http` 与 `sockets` 三个键（注意：`capabilities.network` 下**没有** `allowHttp` 字段，`allowHttp` 仅属于 `updater` / `extensions` 配置；在 `capabilities.network` 中写入未知键会产生告警且不会放行明文 `http://`）。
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
   - **生产发布变体收敛（PR5 打包注入）**：生产构建严禁保留回环地址与 `http` 明文规则，应将 `capabilities.network` 收敛为正式 HTTPS API/音频域名，并将 `capabilities.openUrl.schemes` 收敛为 `["https"]`：
     ```json
     "openUrl": {
       "schemes": ["https"]
     },
     "network": {
       "hosts": ["yoshi.example.com"]
     }
     ```
4. **Web 端 CSP 与 `ffmpeg 9.1` 编码实测校准备注**：
   - `nsh package --target web` 产出的 WebAssembly 运行时在启用 `Content-Security-Policy` 时需要：`script-src 'self' 'wasm-unsafe-eval'; img-src 'self' blob: data:`（PR5 同源托管时需对齐响应头）。
   - 本机 `ffmpeg 9.1` 的 `libmp3lame` 编码器默认以 `-b:a <bitrate>`（不带 `-q:a` 且 `-abr 0`）输出标准 CBR 流，配合容器层 `-write_xing 1` 写入精确 Seek 头；**不存在 `-cbr 1` 参数**（传入会报错 `Unrecognized option 'cbr'`）。

---

## 6. 测试与验证命令

在仓库根目录执行全仓门禁：

```bash
# 1. 构建共享包并对 shared / server / NSH app 执行完整类型检查
pnpm check

# 2. 运行 shared 单测、server 接口契约单测与 NSH 无头组件测试
pnpm test

# 3. 构建全仓产物（shared dist、server dist 与 NSH release bundle）
pnpm build
```

针对 `apps/app` 的 NSH 专项验证与 Web 静态站点打包（默认输出至已忽略的 `apps/app/.nsh/out`）：

```bash
cd apps/app
nsh check
nsh test
nsh package --target web
```
