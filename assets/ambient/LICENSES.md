# 环境音底噪素材规范与许可登记（Ambient Audio Assets & Licenses）

本目录用于管理 `yoshiyoshi` 内置的 3 款长循环自然环境音底噪许可说明与正式发布素材登记。

## 1. 技术与母带硬性规范

所有入库或分发的环境音底噪素材必须满足以下音频工程约束：

| 项目 | 规范要求 | 原因说明 |
|---|---|---|
| **轨标识 (`AmbientTrackId`)** | `rain`、`fireplace`、`night_breeze` | 与 `@yoshiyoshi/shared` 中 `AMBIENT_TRACK_IDS` 严格一致 |
| **时长范围** | `90–120s` | 避免短循环听觉疲劳与明显周期感 |
| **采样率与声道** | `44100 Hz`（44.1kHz）、立体声（`2` 声道） | 与人声母带采样率对齐，便于服务端 `ffmpeg` 直接预混且免重采样伪影 |
| **集成响度与真峰值** | **`-28 ~ -30 LUFS`**（真峰值 `<= -3.0 dBTP`） | 比 `-18 LUFS` 耳语人声低 10–12 LU，防止 iOS Safari 音量只读时底噪淹没人声 |
| **循环接缝处理** | 首尾各 `1.5s` 自然潮汐淡入/淡出包络 | 消除单曲 `loop` 回到 `0s` 时的幅值阶跃咔哒声 |
| **允许容器格式** | **`.m4a`（AAC-LC）或 `.mp3`（CBR 含 Xing 头）** | 由 PR3 在 macOS / Web / Android 三端无缝循环实测后择优定案 |
| **禁用容器格式** | **严禁使用 `.ogg`（Ogg Vorbis / Opus）** | iOS Safari / Apple WebKit 原生媒体栈不支持 `.ogg`，会导致跨端解码失败 |

## 2. 存放路径与开发期替代约定

1. **开发与离线测试期（不入 Git）**：
   - 运行 `bash scripts/generate-dev-ambient.sh` 调用本机 `ffmpeg` 生成 3 条确定性立体声 44.1kHz `-29 LUFS` 测试底噪：
     - `data/ambient/rain.mp3`
     - `data/ambient/fireplace.mp3`
     - `data/ambient/night_breeze.mp3`
   - `data/` 已在根 `.gitignore` 中忽略，**严禁将任何开发生成的音频二进制提交至 Git 仓库**。
2. **正式 CC0 实录素材（PR3 实测择优后登记）**：
   - 仅允许采用 **CC0 1.0 Universal (Public Domain Dedication)** 许可的真实自然录音素材，二次母带处理至上述规格后放置于 `assets/ambient/<id>.m4a`（或 `.mp3`）或对象存储构建目录。
   - 任何正式音频资产合入前，必须在下方登记表中补全原始来源链接、作者、CC0 声明快照、实测 LUFS 与 SHA-256 校验值。

## 3. CC0 实录素材许可登记表

> 当前状态（PR1）：仅建立技术规范与 `scripts/generate-dev-ambient.sh` 离线确定性生成脚本，尚未向 Git 提交任何音频二进制；正式 CC0 实录素材待 PR3 三端循环实测后登记。

| Track ID | 文件名 | 许可协议 | 原始来源 URL | 原作者 / 采集者 | 时长 (s) | 实测响度 (LUFS) | SHA-256 | 核验日期 |
|---|---|---|---|---|---|---|---|---|
| `rain` | 待 PR3 定案 | CC0 1.0 | TBD | TBD | 90–120 | -28 ~ -30 | TBD | TBD |
| `fireplace` | 待 PR3 定案 | CC0 1.0 | TBD | TBD | 90–120 | -28 ~ -30 | TBD | TBD |
| `night_breeze` | 待 PR3 定案 | CC0 1.0 | TBD | TBD | 90–120 | -28 ~ -30 | TBD | TBD |
