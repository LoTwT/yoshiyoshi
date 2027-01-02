# Gemini `v1beta` Voice Design (`v1beta/voices`) 契约实测报告

本文档记录 `yoshiyoshi` 在 Phase 3 · PR6a 阶段针对 Gemini `v1beta` Voice Design（`POST/GET/DELETE https://generativelanguage.googleapis.com/v1beta/voices` 及自定义 `voice_...` ID 在 `gemini-3.8-flash-tts:generateContent` 中的精确引用契约）的真实 API 探针实测结果、试听音频容器发现、清理核验及面向 PR6b 服务端的约束建议。

## 章节概览

1. [复现方式与安全边界](#1-复现方式与安全边界)
2. [`POST /v1beta/voices` 精确请求与响应契约](#2-post-v1betavoices-精确请求与响应契约)
3. [`GET /v1beta/voices` 列表分页与 `GET /v1beta/voices/{id}` 单条详情](#3-get-v1betavoices-列表分页与-get-v1betavoicesid-单条详情)
4. [自定义 `voice_...` 调用 `gemini-3.8-flash-tts:generateContent` 精确契约](#4-自定义-voice_-调用-gemini-38-flash-ttsgeneratecontent-精确契约)
5. [`DELETE /v1beta/voices/{id}` 清理实测与错误码形态](#5-delete-v1betavoicesid-清理实测与错误码形态)
6. [给 PR6b 的工程约束与接入建议](#6-给-pr6b-的工程约束与接入建议)

---

## 1. 复现方式与安全边界

- **按需执行探针**（实测日期：`2027-01-02`，Node.js `v26.12.1`）：
  ```bash
  # 运行完整生命周期探针（创建 -> 列表 -> 详情 -> 自定义音色 TTS -> finally 清理并验证 404）
  bash scripts/probe-voice-design.sh

  # 或仅运行只读列表与分页探针（不创建音色、不占用项目 200 voice 配额）
  bash scripts/probe-voice-design.sh --suite=readonly
  ```
- **密钥隔离**：`scripts/probe-voice-design.sh` 兼容 macOS `/bin/bash` 3.2，全程 `set +x` 并在隔离子 shell 中加载 `~/.furifuri.env` 将 `FURIFURI_GEMINI_API_KEY` 映射为标准 `GEMINI_API_KEY` 后立即 `unset FURIFURI_GEMINI_API_KEY`。`apps/server/src/gemini/voice-design.ts` 与探针代码仅读取标准 `GEMINI_API_KEY`，通过 `x-goog-api-key` 请求头鉴权，且错误路径自动脱敏。
- **配额保护**：探针将所有创建的临时音色 ID 记录在数组中，并在 `try / finally` 中逐一调用 `DELETE /v1beta/voices/{id}` 清理，随后执行 `GET /v1beta/voices/{id}` 确认返回 `404 NOT_FOUND`，避免消耗项目级 `200` 自定义音色配额。
- **离线单测契约**：代码化契约位于 `apps/server/src/gemini/voice-design.ts`，脱敏最小样本（单文件均 `< 1.5 KB`）位于 `apps/server/src/gemini/__fixtures__/voice-design-*.json`，离线单测通过 `pnpm test` 运行且不依赖真实网络或密钥。

---

## 2. `POST /v1beta/voices` 精确请求与响应契约

### 2.1 精确被接受的请求 Schema（`snake_case`）

实测 `POST https://generativelanguage.googleapis.com/v1beta/voices` 接受以下精确 `snake_case` JSON 结构（HTTP `200`，`content-type: application/json`，不返回 `x-ratelimit-*` 响应头）：

```json
{
  "store": true,
  "voice": {
    "model": "gemini-3.8-flash-tts",
    "type": "prompted",
    "display_name": "yoshiyoshi-probe-jp",
    "prompted": {
      "input": "A gentle, warm, soft-spoken young adult Japanese female voice with a breathy, calm bedtime soothing tone, slow unhurried cadence, and intimate close-mic warmth."
    }
  }
}
```

### 2.2 响应结构与关键发现

- **HTTP 状态与延迟**：
  - 正常 168 字符音色描述：`HTTP 200`，端到端延迟 **`24,525 ms`**。
  - 超长 6,400 字符探测：`HTTP 200`，端到端延迟 **`31,694 ms`**（**上游未在 6,400 字符处拒绝**，反而生成了 `88.2 s` / `4.24 MB` WAV / `2,205` audio tokens 的超大试听音频）。
- **响应顶层字段（全 `snake_case`，共 8 个键）**：
  `["id", "model", "type", "expire_time", "display_name", "prompted", "usage", "sample_audio"]`
  - `id`：短随机标识符，格式为 **`voice_<12位小写字母数字>`**（如实测 `voice_zwjl3eg2nahv`）。
  - `model`：服务端规范化补全为 `"models/gemini-3.8-flash-tts"`。
  - `type`：`"prompted"`。
  - `expire_time`：RFC 3339 纳秒时间戳，**默认有效期为创建起 1 年**（实测 `2028-01-02T06:35:27.854144557Z`）。
  - `display_name`：原样回显显示名。
  - `prompted`：`{ "input": "..." }`。
  - `usage`：包含 `total_tokens`（`1,759`）、`total_input_tokens`（`387`）、`input_tokens_by_modality`（`text: 237`）、`total_output_tokens`（`1,372`）、`output_tokens_by_modality`（`audio: 1,372`）、`total_thought_tokens`（`196`）、`total_cached_tokens`（`0`）。
  - `sample_audio`：键名为 **`snake_case`**（`mime_type` + `data`，而非 `:generateContent` 中的 `mimeType`）。

### 2.3 `sample_audio` 试听音频规格与尾部 `C2PA` 块实测

| 字段 / 指标 | 实测值（正常 168 字符描述） | 说明 |
|---|---|---|
| `sample_audio.mime_type` | `"audio/wav"` | 标准 RIFF/WAVE 容器 |
| PCM 格式 | `audioFormat = 1`（Linear PCM），`24,000 Hz`，单声道，`16-bit` LE | 与 `:generateContent` 输出完全一致 |
| Base64 长度 / 原始字节 | `3,522,668` 字符 / `2,642,000 B`（`~2.52 MB`） | 试听音频较长，不可直接原样持久化为大 JSON |
| 纯 PCM 时长 | **`54.88 s`**（`declaredDataBytes = 2,634,240 B`） | 对应 `1,372` AUDIO tokens（`25 tokens/s`） |
| RIFF 子块结构 | `fmt ` (`offset=12, size=16`) → `data` (`offset=36, size=2,634,240`) → **`C2PA` (`offset=2,634,284, size=7,708`)** | **同样附带 `7,716` 字节尾随 `C2PA` 元数据块** |
| 声学指标（剥离 `C2PA` 后） | RMS `-32.76 dBFS`，Peak `-5.06 dBFS`，`clippedSamples = 0`，ZCR `1,422.0 Hz` | 轻柔贴耳低响度，零削波 |

> **关键结论**：`sample_audio` 与 `:generateContent` 的 WAV 响应一样，在 `data` 块后附带 **`7,716` 字节 `C2PA` 元数据块**。`parseCreatedVoiceResponse()` / `decodeVoiceSampleAudio()` 已按 `data` 块声明字节长度精确切片并重建标准 44 字节 WAV 容器头，杜绝段尾爆音。

---

## 3. `GET /v1beta/voices` 列表分页与 `GET /v1beta/voices/{id}` 单条详情

### 3.1 `GET /v1beta/voices`（混合列表与分页）

- **HTTP 状态与延迟**：`HTTP 200`，`407 – 994 ms`。
- **响应顶层字段**：`["voices", "next_page_token"]`（`snake_case`）。
- **分页查询参数实测**：
  - `GET /v1beta/voices?page_size=2` → `HTTP 200`，精确返回 2 条及 `next_page_token`。
  - `GET /v1beta/voices?page_size=2&page_token=<token>` → `HTTP 200`，精确翻至下一页（实测 `achernar, achird` → `algenib, algieba`）。
  - `pageSize=2`（camelCase）同样被接受，但代码契约 `getVoicesCollectionUrl()` 统一使用与响应一致的 `page_size` / `page_token`。
- **核心结构发现（自定义 + 预置混合返回）**：
  - `GET /v1beta/voices` **同时返回自定义音色与系统预置音色**：
    - `type: "prompted"`（自定义音色）排在**列表最前面**，包含 `id`、`model`、`type`、`expire_time`、`display_name`、`prompted`，**不含 `sample_audio` 与 `usage`**。
    - `type: "prebuilt"`（预置音色，如 `achernar`、`aoede` 及多语种预置）紧随其后，包含 `id`、`type`、`display_name`、`language_code`、`region_code`、`accent`、`persona`、`context`、`gender`、`pitch`、`description`。
  - `parseListVoicesResponse()` 同时返回全量 `voices` 与已过滤的 `promptedVoices`，避免 PR6b 误把预置音色混入用户的自定义音色库。

### 3.2 `GET /v1beta/voices/{id}`（单条详情）

- **HTTP 状态与延迟**：`HTTP 200`，`720 ms`。
- **响应顶层字段（共 7 个键）**：
  `["id", "model", "type", "expire_time", "display_name", "prompted", "sample_audio"]`
- **与 `POST` 响应的差异**：
  - **省略 `usage`**；
  - **完整保留 `sample_audio`**（实测与创建时返回完全一致的 `2,642,000 B` / `54.88 s` 含 `C2PA` WAV），因此 PR6b 切勿在高频轮询中反复调用 `GET /v1beta/voices/{id}`。

---

## 4. 自定义 `voice_...` 调用 `gemini-3.8-flash-tts:generateContent` 精确契约

使用刚创建的 `voice_zwjl3eg2nahv` 合成日语耳语句：
`よしよし、今日も一日よく頑張りましたね。ゆっくりおやすみなさい。`（配合 `PRESET_MAP.yoshiyoshi_comfort.lockedStyle`、`temperature: 0.2`、`seed: 42`），实测 6 种 `generationConfig.speechConfig.voiceConfig` 结构：

| 候选结构 (`speechConfig.voiceConfig`) | HTTP 状态 | 延迟 | 音频规格与实测表现 | 结论 |
|---|---|---|---|---|
| **`{ "voice": "voice_..." }`** | **`200`** | `4,326 ms` | `audio/wav`，`24 kHz / 1ch / 16-bit`，纯 PCM **`9.98 s`**（`250` AUDIO tokens），附带 **`7,716 B` `C2PA`**，RMS `-36.40 dBFS`，Peak `-4.42 dBFS`，`0` 削波，ZCR `1,877.8 Hz` | **推荐契约**（语义准确，不存在 `voice_...` 时严格返回 `404`，不静默回退） |
| `{ "prebuiltVoiceConfig": { "voiceName": "voice_..." } }` | `200` | `3,841 ms` | `audio/wav`，`24 kHz / 1ch / 16-bit`，纯 PCM **`8.99 s`**（`225` AUDIO tokens），附带 **`7,716 B` `C2PA`**，RMS `-37.28 dBFS`，Peak `-5.01 dBFS`，`0` 削波，ZCR `2,016.9 Hz` | 同样被 `v1beta` 接受（不存在 `voice_...` 时同样严格返回 `404`） |
| `{ "customVoiceConfig": { "voiceName": "voice_..." } }` | `400` | `228 ms` | `INVALID_ARGUMENT: Unknown name "voiceName" at 'generation_config.speech_config.voice_config.custom_voice_config'` | **拒绝** |
| `{ "customVoiceConfig": { "voice": "voice_..." } }` | `400` | `230 ms` | `INVALID_ARGUMENT: Unknown name "voice" at 'generation_config.speech_config.voice_config.custom_voice_config'` | **拒绝** |
| `{ "voiceId": "voice_..." }` | `400` | `229 ms` | `INVALID_ARGUMENT: Unknown name "voiceId" at 'generation_config.speech_config.voice_config'` | **拒绝** |
| `{ "replicatedVoiceConfig": { "voiceId": "voice_..." } }` | `400` | `259 ms` | `INVALID_ARGUMENT: Unknown name "voiceId" at 'generation_config.speech_config.voice_config.replicated_voice_config'` | **拒绝** |

### 推荐自定义音色 TTS 请求体（`buildCustomVoiceTtsRequestBody()`）

```json
{
  "contents": [
    {
      "role": "user",
      "parts": [
        {
          "text": "よしよし、今日も一日よく頑張りましたね。ゆっくりおやすみなさい。",
          "speechMetadata": {
            "style": "Close-mic gentle Japanese whisper ASMR, warm affectionate soothing tone, slow unhurried pace, soft breathy endings, comforting bedtime reassurance"
          }
        }
      ]
    }
  ],
  "generationConfig": {
    "responseModalities": ["AUDIO"],
    "temperature": 0.2,
    "seed": 42,
    "speechConfig": {
      "voiceConfig": {
        "voice": "voice_zwjl3eg2nahv"
      }
    }
  }
}
```

- **音频一致性验证**：自定义音色在 `:generateContent` 下的输出规格（`audio/wav`、`24,000 Hz` 单声道 16-bit PCM、`25 AUDIO tokens/s`、尾部 `7,716 B` `C2PA` 块）与预置音色完全一致，**可直接复用现有 `extractTtsAudioParts()` 剥离 `C2PA` 并接入既有双耳 DSP 管线**。
- **反静默回退验证**：传入不存在的 `voice_nonexistent_yoshiyoshi_probe_0000` 时，`voiceConfig.voice` 与 `prebuiltVoiceConfig.voiceName` 均在 `~340 ms` 内返回 `HTTP 404 NOT_FOUND`（`"The voice was not found or the caller does not have permission to access it."`），确认不会静默退回默认预置音色。

---

## 5. `DELETE /v1beta/voices/{id}` 清理实测与错误码形态

### 5.1 清理核验记录

本次实测期间创建的 2 个临时音色均在 `finally` 块中完成清理并二次核验：

| 临时音色 ID | `DELETE /v1beta/voices/{id}` 状态与响应 | 延迟 | 删除后 `GET /v1beta/voices/{id}` 核验 | 最终列表核验 |
|---|---|---|---|---|
| `voice_zwjl3eg2nahv` | `HTTP 200`，响应体 `{}` | `713 ms` | `HTTP 404 NOT_FOUND` | `GET /v1beta/voices?page_size=2` 首位回到 `achernar` (`prebuilt`) |
| `voice_s7ykbgbyk5b0` | `HTTP 200`，响应体 `{}` | `929 ms` | `HTTP 404 NOT_FOUND` | 账号内零残留测试音色 |

### 5.2 错误码形态汇总

| 探测场景 | HTTP 状态 | `error.status` | 精确 `error.message` | `GeminiContractError.code` |
|---|---|---|---|---|
| `POST /v1beta/voices` 空 `prompted.input` | `400` | `INVALID_ARGUMENT` | `"Prompted voice input text cannot be empty."` | `BAD_REQUEST`（不重试） |
| `GET /v1beta/voices/{missing}` | `404` | `NOT_FOUND` | `"The voice was not found or the caller does not have permission to access it."` | `NOT_FOUND`（不重试） |
| `DELETE /v1beta/voices/{missing}` | `404` | `NOT_FOUND` | `"The voice was not found or the caller does not have permission to access it."` | `NOT_FOUND`（不重试） |
| `:generateContent` 引用不存在或已删 `voice_...` | `404` | `NOT_FOUND` | `"The voice was not found or the caller does not have permission to access it."` | `NOT_FOUND`（不重试、退还配额） |

---

## 6. 给 PR6b 的工程约束与接入建议

上述结论已固化在 `apps/server/src/gemini/voice-design.ts`（经 `apps/server/src/gemini/index.ts` 统一导出）：

1. **客户端超时与服务端 Prompt 长度硬上限**：
   - `POST /v1beta/voices` 实测耗时长达 **`24.5 s`**（远高于普通 TTS 的 `3–6 s`），`VOICE_DESIGN_LIMITS.createTimeoutMs` 设为 **`60,000 ms`**；PR6b 接口与前端 UI 需按 `20–35 s` 诚实展示创建进度，切勿沿用短 HTTP 超时。
   - 由于上游未拒绝 6,400 字符的超长描述，PR6b **必须通过 `buildCreateDesignedVoiceRequestBody()` 执行服务端 `displayName <= 80`、`prompt <= 500` 字符校验**，防止被恶意超长文本拖慢至 30s+ 并消耗 `2,200+` 音频 tokens。
2. **试听音频 `sample_audio` 的 `C2PA` 剥离与存储收敛**：
   - `sample_audio` 原始 WAV 约 `55 s` / `2.64 MB` 且附带 `7,716 B` 尾部 `C2PA` 块。PR6b 必须使用 `parseCreatedVoiceResponse()` 解出纯净 PCM/WAV 后，通过本机 `ffmpeg` 转码为短预览 MP3（例如裁剪前 `8–12 s` 并归一化响度）落盘到音频存储，**严禁将原始 base64 写入 SQLite 或在 JSON 响应中透传 3.5 MB 字符串**。
3. **200 个项目级自定义音色配额治理与过期字段**：
   - 每个 `store: true` 的音色占用 Google 项目级 `200` 配额且默认 `expire_time = +1 年`。PR6b 应在 SQLite 中持久化 `gemini_voice_id`、`owner_id`、`expire_time`，用户删除自定义音色时同步调用 `DELETE /v1beta/voices/{id}`（遇 `404` 视为上游已失效/过期并幂等清理本地记录）。
4. **URL 路径安全与自定义音色 TTS 复用**：
   - 所有 `/v1beta/voices/{id}` 请求必须经 `getVoiceEndpointUrl(voiceId)` 构造（严格限制单段安全字符集，阻断 `..`、`/`、`%2f`、`?`、`#` 路径穿越）。
   - 生成剧集选用自定义 `voice_...` 音色时，直接通过 `buildCustomVoiceTtsConfig(voiceId)` / `buildCustomVoiceTtsRequestBody()` 发出 `speechConfig: { voiceConfig: { voice: voiceId } }`，响应复用现有 `extractTtsAudioParts()`；若上游返回 `404 NOT_FOUND`（音色被远端过期或删掉），应立即终止任务并原子退还用户当日配额。
