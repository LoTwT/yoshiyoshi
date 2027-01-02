# 触发音素材规范与许可登记（Binaural Trigger Audio Assets & Licenses）

本目录用于管理 `yoshiyoshi` 内置的 4 款双耳 ASMR 触发音（Triggers）素材技术规范与 CC0 1.0 实录素材许可登记。

## 1. 技术与母带硬性规范

所有入库、挂载或用于服务端双耳混音轨的触发音素材必须满足以下音频工程约束：

| 项目 | 规范要求 | 原因说明 |
|---|---|---|
| **轨标识 (`TriggerId`)** | `soft_tapping`、`page_turn`、`brush_sweep`、`ear_fluff` | 与 `@yoshiyoshi/shared` 中 `TRIGGER_IDS` 严格一致，服务端仅按白名单解析文件名 |
| **时长范围** | `1.5–4.0s` | 适合穿插在句段停顿与舒缓语段中，避免过短突兀或过长喧宾夺主 |
| **采样率与声道** | `24000 Hz`（24kHz）、**单声道（`1` 声道）** | 与 Gemini TTS 原生 `24kHz` 单声道人声对齐，直接送入同一 `BinauralDsp` 双耳渲染引擎（头影低通 + ILD + ITD） |
| **编码与位深** | 16-bit Signed LE PCM WAV（`pcm_s16le`，`.wav`） | 零解码开销、精确采样点对齐、支持流式分段混音 |
| **峰值与响度规范** | 峰值 **`<= -3.0 dBFS`**，参考集成响度 `-22 ~ -18 LUFS` | 保证在服务端叠加 `subtle`（约 `-14 dB`）与 `medium`（约 `-9 dB`）相对偏移后处于柔和衬底电平，避免削波或干扰 `-18 LUFS` 主母带 |
| **首尾包络处理** | 首尾均需柔和淡入/淡出包络（建议 `>= 30ms`） | 杜绝素材切入/切出时的直流阶跃或硬切爆音 |
| **禁用容器格式** | **严禁使用 `.ogg`（Ogg Vorbis / Opus）** | 保持全仓库一致的 Apple / WebKit 兼容红线，且双耳 DSP 管线仅接受无损 16-bit 单声道 WAV |

## 2. 存放路径与开发期替代约定

1. **开发与离线测试期（不入 Git）**：
   - 运行 `pnpm triggers:dev`（即 `/bin/bash scripts/generate-dev-triggers.sh`）调用本机 `ffmpeg` 确定性生成 4 条柔和的 24kHz 单声道 16-bit WAV 测试触发音，并经 `ffprobe` 自动校验格式：
     - `data/triggers/soft_tapping.wav`（やさしいタッピング / 轻柔敲击）
     - `data/triggers/page_turn.wav`（ページめくり / 轻柔翻书）
     - `data/triggers/brush_sweep.wav`（ブラシのなで音 / 轻柔刷毛）
     - `data/triggers/ear_fluff.wav`（ふわふわ耳かき / 蓬松轻抚）
   - `data/` 已在根 `.gitignore` 中忽略，**严禁将任何开发生成的音频二进制提交至 Git 仓库**。
   - 若运行期某触发音 `.wav` 缺失，服务端双耳渲染器会安全跳过对应 cue 并记录告警，不会导致整集生成失败。
2. **正式 CC0 实录素材**：
   - 仅允许采用 **CC0 1.0 Universal (Public Domain Dedication)** 许可的真实近场 ASMR 实录素材，经单声道下混、24kHz 重采样、首尾包络与峰值规范处理后，部署至服务端 `YOSHI_TRIGGERS_DIR`（默认 `data/triggers/<id>.wav`）或对应对象存储/只读资产卷。
   - 任何正式音频资产登记前，必须在下方登记表中补全原始来源链接、作者、CC0 声明快照、实测时长、峰值/响度与 SHA-256 校验值。

## 3. CC0 实录素材许可登记表

> 当前状态（Phase 3 PR8）：已建立 4 款触发音白名单技术规范与 `scripts/generate-dev-triggers.sh` 离线确定性生成脚本，未向 Git 提交任何音频二进制；正式 CC0 实录素材待录制/筛选并核验后补全登记。

| Trigger ID | 日文 / 中文名 | 文件名 | 许可协议 | 原始来源 URL | 原作者 / 采集者 | 时长 (s) | 峰值 (dBFS) | SHA-256 | 核验日期 |
|---|---|---|---|---|---|---|---|---|---|
| `soft_tapping` | やさしいタッピング / 轻柔敲击 | `soft_tapping.wav` | CC0 1.0 | TBD | TBD | 1.5–4.0 | <= -3.0 | TBD | TBD |
| `page_turn` | ページめくり / 轻柔翻书 | `page_turn.wav` | CC0 1.0 | TBD | TBD | 1.5–4.0 | <= -3.0 | TBD | TBD |
| `brush_sweep` | ブラシのなで音 / 轻柔刷毛 | `brush_sweep.wav` | CC0 1.0 | TBD | TBD | 1.5–4.0 | <= -3.0 | TBD | TBD |
| `ear_fluff` | ふわふわ耳かき / 蓬松轻抚 | `ear_fluff.wav` | CC0 1.0 | TBD | TBD | 1.5–4.0 | <= -3.0 | TBD | TBD |
