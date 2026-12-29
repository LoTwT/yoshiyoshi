# Gemini 3.8 TTS 与 Flash (`v1beta`) 日语耳语契约实测报告

本文档记录 `yoshiyoshi` 在 PR2a 阶段针对 `gemini-3.8-flash-tts` 与 `gemini-3.8-flash`（`https://generativelanguage.googleapis.com/v1beta`）的真实 API 探针实测数据、RIFF 容器字节级发现、行内标签白名单定案及面向 PR2c 服务端管线的限流与超时配置建议。

## 章节概览

1. [复现方式与安全边界](#1-复现方式与安全边界)
2. [模型元数据与单说话人 WAV/C2PA 响应契约](#2-模型元数据与单说话人-wavc2pa-响应契约)
3. [4 款日语候选音色实测结果](#3-4-款日语候选音色实测结果)
4. [`temperature` 与 `seed` 兼容性及确定性实测](#4-temperature-与-seed-兼容性及确定性实测)
5. [日语耳语标签对比与 `ALLOWED_INLINE_TAGS` 白名单结论](#5-日语耳语标签对比与-allowed_inline_tags-白名单结论)
6. [短段 vs 中长段延迟、语速规律与速率限制观测](#6-短段-vs-中长段延迟语速规律与速率限制观测)
7. [`gemini-3.8-flash` 结构化 JSON 与 `thinkingConfig` 实测](#7-gemini-38-flash-结构化-json-与-thinkingconfig-实测)
8. [给 PR2c 的推荐配置与接入注意事项](#8-给-pr2c-的推荐配置与接入注意事项)

---

## 1. 复现方式与安全边界

- **按需执行探针**（实测日期：`2026-12-29`，Node.js `v26.12.1`）：
  ```bash
  # 运行完整探针套件（models, voices, config, tags, lengths, flash, burst）
  bash scripts/probe-gemini-tts.sh

  # 或仅运行指定子套件
  bash scripts/probe-gemini-tts.sh --suite=models,voices
  ```
- **密钥隔离**：`scripts/probe-gemini-tts.sh` 采用兼容 macOS `/bin/bash` 3.2 的受控子 shell + `set +x` 加载 `~/.furifuri.env`，将 `FURIFURI_GEMINI_API_KEY` 映射为进程作用域标准环境变量 `GEMINI_API_KEY` 后立即 `unset FURIFURI_GEMINI_API_KEY`。`apps/server/src/gemini/` 代码仅读取标准 `GEMINI_API_KEY`，统一通过 `x-goog-api-key` 请求头鉴权（绝不拼接 URL 查询参数），并在所有错误路径内置密钥脱敏过滤。
- **离线单测契约**：代码化契约位于 `apps/server/src/gemini/contract.ts`，脱敏最小样本位于 `apps/server/src/gemini/__fixtures__/`，离线单测通过 `pnpm test` 运行且不依赖真实网络或密钥。

---

## 2. 模型元数据与单说话人 WAV/C2PA 响应契约

### 2.1 `GET /v1beta/models/*` 实测元数据

| 模型 ID | HTTP 状态 | `version` | `inputTokenLimit` | `outputTokenLimit` | `maxTemperature` | `thinking` | 支持方法 |
|---|---|---|---|---|---|---|---|
| `models/gemini-3.8-flash-tts` | `200` | `3.8-flash-tts` | `8,192` | `16,384` | `2` | 未声明 | `generateContent`, `countTokens`, `batchGenerateContent` |
| `models/gemini-3.8-flash` | `200` | `3.0` | `1,048,576` | `65,536` | `2` | `true` | `generateContent`, `countTokens`, `createCachedContent`, `batchGenerateContent` |

### 2.2 单说话人精确请求契约

实测通过的 `POST /v1beta/models/gemini-3.8-flash-tts:generateContent` 单说话人请求结构（`speechMetadata` 挂载于 `contents[0].parts[0]` 且**不传 `speaker`**）：

```json
{
  "contents": [
    {
      "role": "user",
      "parts": [
        {
          "text": "おやすみなさい。<short pause> いい夢を。",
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
        "prebuiltVoiceConfig": {
          "voiceName": "Achernar"
        }
      }
    }
  }
}
```

### 2.3 真实响应结构与尾部 `C2PA` RIFF 块关键发现

- **JSON 顶层字段**：`["candidates", "usageMetadata", "modelVersion", "responseId"]`。
- **候选帧结构**：`candidates[0]` 包含 `content.role = "model"`、`content.parts`、`finishReason = "STOP"`、`index = 0`；`usageMetadata` 稳定返回 `serviceTier: "standard"`，且 `candidatesTokensDetails` 中 `AUDIO` 模态输出速率恒为 **每秒音频 `25` tokens（`40 ms / token`）**。
- **音频二进制规格**：
  - `inlineData.mimeType`：**`"audio/wav"`**（带 `RIFF....WAVE` 容器头）。
  - PCM 编码格式：`audioFormat = 1`（Linear PCM）、**采样率 `24,000 Hz`**、**单声道（`numChannels = 1`）**、**位深 `16-bit` signed little-endian**。
  - Part 数量：单次 `1.1s ~ 45.8s` 合成在实测中均返回单个 `inlineData` Part（无尾部空文本帧），但契约解析器 `extractTtsAudioParts()` 仍完整支持遍历多 `audio/*` Part 拼接并安全忽略空文本帧与 `thought: true` 帧。
- **关键工程发现（尾随 `7,716` 字节 `C2PA` 元数据块）**：
  - 实测全部 `audio/wav` 响应均包含 **3 个 RIFF 子块**：
    1. `fmt `（偏移 `12`，大小 `16` 字节）
    2. `data`（偏移 `36`，负载起始偏移 `44`，大小为纯 PCM 字节数 `N`）
    3. **`C2PA`（偏移 `44 + N`，块大小 `7,708` 字节，连同 8 字节块头共 `7,716` 字节）**
  - **影响与防护**：若下游解码器仅简单丢弃前 44 字节（`buf.subarray(44)`）而不按 `data` 块声明的字节长度截断，尾随的 `7,716` 字节二进制 `C2PA` 凭证数据会被当作 PCM16 采样读入，不仅在每段末尾产生约 `0.16s` 的 `0 dBFS` 满幅数字爆音，还会导致逐段削波质检误报 `clippedSamples > 0`。`extractTtsAudioParts()` 已严格按 `[dataOffset, dataOffset + declaredDataBytes)` 提取纯 PCM 切片并重新封装纯净的 44 字节标准 WAV 头。

---

## 3. 4 款日语候选音色实测结果

测试句（有效日语字符 `40` 字，各自绑定对应预设 `lockedStyle`）：
`よしよし、今日も一日よく頑張りましたね。ゆっくり肩の力を抜いて、おやすみなさい。`

| 音色 (`VoiceId`) | 绑定预设 | HTTP 状态 | `finishReason` | 端到端延迟 | `AUDIO` Tokens | 纯 PCM 时长 | RMS (dBFS) | 过零率 ZCR (Hz) |
|---|---|---|---|---|---|---|---|---|
| `Achernar` | `yoshiyoshi_comfort` | `200` | `STOP` | `5,311 ms` | `257` | `10.26 s` | `-23.10` | `2183.7` |
| `Despina` | `rainy_night_talk` | `200` | `STOP` | `4,379 ms` | `286` | `11.44 s` | `-22.39` | `2370.6` |
| `Aoede` | `sleep_breathing` | `200` | `STOP` | `4,658 ms` | `314` | `12.54 s` | `-24.64` | `2269.9` |
| `Enceladus` | `goodnight_counting` | `200` | `STOP` | `4,247 ms` | `289` | `11.53 s` | `-23.21` | `2387.8` |

> 注：上表「纯 PCM 时长」由 `declaredDataBytes / 48000` 计算；4 款首发音色在 `v1beta` 下均一次返回 `HTTP 200` 且耳语高频气声特征（过零率 `2.18–2.39 kHz`）稳定。

---

## 4. `temperature` 与 `seed` 兼容性及确定性实测

测试句（`Achernar` + `yoshiyoshi_comfort.lockedStyle`）：
`静かな夜ですね。ゆっくり深呼吸して、目を閉じてくださいね。`

| 测试项 (`generationConfig`) | HTTP 状态 | 端到端延迟 | `AUDIO` Tokens | `data` PCM 字节 | 纯 PCM 时长 | 结论 |
|---|---|---|---|---|---|---|
| `{ temperature: 0.2 }` | `200` | `3,506 ms` | `195` | `373,920 B` | `7.79 s` | 原生支持，不报错 |
| `{ seed: 42 }` | `200` | `3,633 ms` | `198` | `379,200 B` | `7.90 s` | 原生支持，不报错 |
| `{ temperature: 0.2, seed: 42 }` (Run A) | `200` | `3,644 ms` | `198` | `379,200 B` | `7.90 s` | 组合字段原生支持 |
| `{ temperature: 0.2, seed: 42 }` (Run B) | `200` | `3,524 ms` | `198` | `378,720 B` | `7.89 s` | Token 数与韵律高度收敛（差 `10 ms`），但非逐字节恒等（`seedByteIdenticalAcrossRuns = false`） |

- **契约决策**：`buildTtsRequestBody()` 保留可选的 `temperature`（范围 `[0, 2]`，推荐 PR2c 传 `0.2` 降低随机韵律漂移）与可选整数 `seed`（用于最佳努力复现实验，不可作为音频字节级缓存键）。

---

## 5. 日语耳语标签对比与 `ALLOWED_INLINE_TAGS` 白名单结论

在相同基准文本（有效日语字符 `48` 字，`Achernar` + `yoshiyoshi_comfort.lockedStyle`）上剥离 `C2PA` 块后，采集纯 PCM 声学指标，并送入 `gemini-3.8-flash` 多模态音频转写审查是否发生英文/片假名标签漏读（`spokenTagLeak`）：

| 用例 ID | 输入文本差异 | HTTP | 纯 PCM 时长 | RMS (dBFS) | Peak (dBFS) | 削波采样数 | 静音帧占比 | ZCR (Hz) | 标签漏读 (`spokenTagLeak`) | 声学与听感表现 |
|---|---|---|---|---|---|---|---|---|---|---|
| `style_only` | 无行内标签，仅 `speechMetadata.style` | `200` | `10.16 s` | `-27.19` | `-7.64` | `0` | `0.388` | `2017.1` | `false` | 全程稳定贴耳气声耳语，自然呼吸停顿 |
| `whisper_tag_prefix` | 句首 `<whisper> ...` | `200` | `10.04 s` | `-29.14` | `-4.58` | `0` | `0.331` | `2303.6` | `false` | 未漏读标签，但峰值动态跳变增大 `3.06 dB` |
| `whisper_tag_wrap` | `<whisper>前半句</whisper> 后半句` | `200` | `10.69 s` | **`-23.76`** | `-4.34` | `0` | `0.384` | **`1829.3`** | `false` | **`</whisper>` 闭合后整体响度跳升 `+3.43 ~ +5.38 dB`，ZCR 回落至有声常态音，且句首助词「も」发生吞音** |
| `short_pause_tag` | 插入 2 处 `<short pause>` | `200` | `10.50 s` | `-27.82` | `-9.33` | `0` | **`0.423`** | `1847.0` | `false` | 句中静音占比提升，生成自然短停顿，台词零吞字 |
| `breath_tag` | 插入 2 处 `<breath>` | `200` | `9.25 s` | `-28.12` | `-5.30` | `0` | `0.333` | `2142.7` | `false` | 可听见柔和吸气声，耳语气声一致，台词零吞字 |
| `sigh_tag` | 插入 1 处 `<sigh>` | `200` | **`11.67 s`** | `-28.71` | `-8.71` | `0` | `0.413` | `1680.2` | `false` | 句间生成约 `1.5s` 轻柔舒缓叹息，台词零吞字 |

### 行内标签白名单定案

- **最终白名单（`ALLOWED_INLINE_TAGS`）**：
  ```ts
  export const ALLOWED_INLINE_TAGS = ["<short pause>", "<breath>", "<sigh>"] as const;
  ```
- **明确剔除 `<whisper>`（及 `</whisper>`）的依据**：
  1. Gemini 3.8 TTS 官方架构将持续性演绎风格（`speechMetadata.style`）与瞬时非言语声学事件（`<short pause>`、`<breath>`、`<sigh>`）严格解耦；仅靠服务端锁定的 `speechMetadata.style` 已能稳定产出 `-27 ~ -29 dBFS` 的贴耳日语耳语。
  2. 实测 `<whisper>...</whisper>` 闭合标签会导致后半句脱离耳语态、RMS 突增 `+3.43 dB` 以上并引发边界助词吞音，破坏哄睡体验的一致性。因此 PR2c 的 `sanitizeSegmentText()` 应将 `<whisper>` / `</whisper>` 连同其他未知 `<...>` 标签一并剥离。

---

## 6. 短段 vs 中长段延迟、语速规律与速率限制观测

### 6.1 短段 vs 中长段实测对比（`Achernar`）

| 档位 | 用例 ID | 原始总字数 | 有效日语字数 | HTTP 状态 | 端到端延迟 | `AUDIO` Tokens | 纯 PCM 时长 | 有效语速 (字/秒) | 实时率 RTF (`延迟/音频`) | 削波采样数 |
|---|---|---|---|---|---|---|---|---|---|---|
| 短段 | `short_74chars` | `74` | `62` | `200` | `6,467 ms` | `375` | `14.98 s` | `4.14` | `0.432` | `0` |
| 短段 | `short_86chars` | `86` | `66` | `200` | `5,674 ms` | `451` | `18.02 s` | `3.66` | `0.315` | `0` |
| 中长段 | `medium_168chars` | `168` | `151` | `200` | `9,784 ms` | `899` | `35.93 s` | `4.20` | `0.272` | `0` |
| 中长段 | `medium_206chars` | `206` | `168` | `200` | `12,219 ms` | `1,144` | `45.76 s` | `3.67` | `0.267` | `0` |

- **延迟与语速规律**：
  - 日语耳语有效发声语速稳定在 **`3.66 – 4.20` 字/秒**（均值 **`~3.85` 字/秒**），与架构方案 `3–4 字/秒` 基准吻合。
  - 单次请求存在约 `1.8 – 2.4s` 固定首包开销，之后以约 `~100 AUDIO tokens/s`（约 `4.0x` 实时倍速）生成；中长段（`150–170` 有效日语字，`36–46s` 音频）RTF 降至 **`0.27`**，单集所需请求次数较短段减少约 60%，且全程 `0` 削波、`finishReason = "STOP"`。

### 6.2 连续突发（Burst）与速率限制响应头观测

- **连续 12 次快速请求实测**：在 `32.14s` 内串行连续发起 `12` 次短句合成（`おやすみなさい。`），**`12/12` 全部返回 `HTTP 200`**（首请求冷连接 `3,687 ms`，后续 Keep-Alive 稳态延迟 `2,314 – 2,673 ms`，实测串行吞吐下界 `22.4 RPM`，远超免费档 `10 RPM` 阈值，对应 `usageMetadata.serviceTier = "standard"`）。
- **限流头缺失与 `429` 退避机制**：
  - `generativelanguage.googleapis.com/v1beta` 在 `HTTP 200` 响应中**不返回任何 `x-ratelimit-*` 剩余配额响应头**（仅返回 `content-type: application/json; charset=UTF-8` 等常规头）。
  - 当触发配额上限返回 `HTTP 429 RESOURCE_EXHAUSTED` 时，退避时长可能出现在 HTTP `Retry-After` 头（秒数或 HTTP 日期）或 JSON 响应体 `error.details[]` 的 `google.rpc.RetryInfo.retryDelay`（如 `"18s"`）中。`parseRetryAfterMs()` 与 `classifyGeminiError()` 已同时覆盖这两种格式。

---

## 7. `gemini-3.8-flash` 结构化 JSON 与 `thinkingConfig` 实测

使用 1 分钟 `yoshiyoshi_comfort` 日语哄睡台本 Prompt（要求 `responseMimeType: "application/json"` + 标准 JSON Schema `responseJsonSchema`，含 `minItems`/`maxItems`、`minimum`/`maximum` 与 `additionalProperties: false`）实测三种 `thinkingConfig`：

| `thinkingConfig` 变体 | HTTP 状态 | 端到端延迟 | `promptTokenCount` | `candidatesTokenCount` | 实测结论 |
|---|---|---|---|---|---|
| `{ thinkingBudget: 0 }` | `200` | `5,536 ms` | `194` | `333` | 可用，无 `thoughtsTokenCount`，但生成文本偏向全平假名连写 |
| `{ thinkingLevel: "MINIMAL" }` | **`400`** | `298 ms` | — | — | **报错拒绝**：`INVALID_ARGUMENT: Thinking level MINIMAL is not supported for this model. Please retry with other thinking level.` |
| **`{ thinkingLevel: "LOW" }`** | **`200`** | **`3,752 ms`** | `194` | `351` | **最快且质量最优**：严格符合 JSON Schema，汉字与平假名（よしよし、なでなで）平衡自然，仅使用白名单标签 |

- **响应 Part 细节**：`gemini-3.8-flash` 在 `thinkingLevel: "LOW"` 与 `thinkingBudget: 0` 下返回的 `candidates[0].content.parts[0]` 同时包含 `["text", "thoughtSignature"]` 两个键（无 `thought: true` 前置块）。`buildScriptPlanRequestBody()` 默认锁定 `thinkingLevel: "LOW"`（可选 `"ZERO_BUDGET"`），并在类型与运行时双重拦截不支持的 `"MINIMAL"`。

---

## 8. 给 PR2c 的推荐配置与接入注意事项

上述结论已固化为 `apps/server/src/gemini/contract.ts` 中的 `TTS_RATE_CONFIG` 常量与契约函数，建议 PR2c 直接导入复用：

| 配置项 (`TTS_RATE_CONFIG`) | 推荐值 | 说明 |
|---|---|---|
| `refillRpm` / `refillIntervalMs` | `20 RPM` / `3,000 ms` | 服务端全局主动令牌桶稳态填充速率，留足账单档位余量 |
| `burstCapacity` | `4` | 允许单集冷启动前 4 段快速起跑 |
| `maxConcurrentRequests` | `2` | 与全局剧集最大并发数 `2` 对齐，防止突发踩踏 |
| `perSegmentTimeoutMs` | `30,000 ms` | 单段 TTS 请求超时（约为 200 字中长段实测延迟的 `2.5x`） |
| `scriptPlanTimeoutMs` | `30,000 ms` | `gemini-3.8-flash` 台本规划超时（兼容 10 分钟档 ~22 段输出） |
| `maxRetries` / `initialBackoffMs` | `3` 次 / `1,500 ms` | 指数退避（`x2`，最大 `30s`，`±20%` 抖动）；若 `retryAfterMs` 存在则优先遵守 |
| `segmentJaChars` | 推荐 `65–150` 字（硬上限 `220` 字） | 兼顾双耳声像平滑移动粒度（每段 `17–38s`）与低请求次数；`sleep_breathing` 可放宽下限至 `35–90` 字以配合 `6000ms` 呼吸停顿 |
| `qaCharsPerSec` | `2.0 – 6.5` 字/秒（基准 `3.85`） | 逐段质检有效日语字数/时长比合理区间，兼容 `<sigh>` / `<short pause>` 延展 |
| `episodeTimeoutMsByTier` | `1m: 90s` / `3m: 180s` / `5m: 300s` / `10m: 540s` | 各时长档位端到端管线总超时预算（含重试裕度） |
| `estimatedWaitSecByTier` | `1m: 15–30s` / `3m: 35–65s` / `5m: 60–105s` / `10m: 120–195s` | 供客户端 UI 诚实展示的预计生成等待时间 |

### PR2c 必读接入守则

1. **必须通过 `extractTtsAudioParts()` 解包音频**：严禁自行对 `inlineData.data` 做 `Buffer.from(..., "base64").subarray(44)`，否则会把每段末尾 `7,716` 字节的 `C2PA` 元数据块混入双耳 DSP 输入，造成段尾满幅爆音与削波质检误判。
2. **错误分流与配额退还**：捕获 `GeminiContractError` 后，按 `err.retryable` 决定是否走令牌桶退避重试；当 `err.retryable === false` 且 `err.refundQuota === true`（`SAFETY_BLOCKED`、`BAD_REQUEST`、`UNAUTHORIZED`、`FORBIDDEN`）时立即终止任务并在 Phase 2 退还预占配额。
3. **清洗器标签对齐**：`sanitizeSegmentText()` 应复用 `ALLOWED_INLINE_TAGS` / `isAllowedInlineTag()`，在剥离 `（...）`/`(...)`/`【...】`/`[...]` 舞台括号后，仅放行 `<short pause>`、`<breath>`、`<sigh>`，将其余所有尖括号标签（含 `<whisper>` 与 `</whisper>`）全部剥离。
4. **`ScriptPlanner` 禁止使用 `MINIMAL`**：调用 `gemini-3.8-flash` 时统一使用 `buildScriptPlanRequestBody()` 默认的 `thinkingLevel: "LOW"`（或 `thinkingMode: "ZERO_BUDGET"`），并使用 `extractScriptPlanText()` 提取 JSON 文本以兼容响应 Part 中的 `thoughtSignature` 字段。
