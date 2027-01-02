import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  isDesignedVoiceId,
  type AnyVoiceId,
  type CreateEpisodeRequest,
  type EpisodeSummary,
} from "@yoshiyoshi/shared";
import {
  renderBinauralEpisodeToWav,
  type BinauralEpisodeSegmentInput,
} from "../audio/binaural-dsp.ts";
import {
  FfmpegMaster,
  FfmpegMasterError,
  type MasterWavToMp3Request,
  type MasterWavToMp3Result,
} from "../audio/ffmpeg-master.ts";
import { AsyncSemaphore } from "../audio/mixer.ts";
import { TriggerAssetError, type TriggerWarning } from "../audio/triggers.ts";
import { AudioFormatError, parseWavBuffer } from "../audio/wav.ts";
import {
  GeminiContractError,
  GeminiTtsQaError,
  ScriptPlannerError,
  TTS_RATE_CONFIG,
  type PlanEpisodeScriptInput,
  type PlannedEpisodeScript,
  type SynthesizeSegmentInput,
  type SynthesizeSegmentResult,
} from "../gemini/index.ts";
import {
  R2AudioStoreError,
  type AudioStore,
} from "../storage/audio-store.ts";
import {
  ZOMBIE_ERROR_CODE,
  type EpisodeRepository,
  type StoredEpisodeRecord,
} from "../storage/episode-repository.ts";
import type { SegmentStore } from "../storage/segment-store.ts";

export const DEFAULT_PIPELINE_CONCURRENCY = 2;

export interface ScriptPlannerLike {
  plan(input: PlanEpisodeScriptInput): Promise<PlannedEpisodeScript>;
}

export interface TtsClientLike {
  synthesizeSegment(
    input: SynthesizeSegmentInput,
  ): Promise<SynthesizeSegmentResult>;
}

export interface AudioMasterLike {
  masterWavToMp3(request: MasterWavToMp3Request): Promise<MasterWavToMp3Result>;
}

export interface EpisodeRunnerOptions {
  readonly repository: EpisodeRepository;
  readonly audioStore: AudioStore;
  readonly segmentStore?: SegmentStore;
  readonly tempDir: string;
  readonly triggersDir?: string;
  readonly onTriggerWarning?: (warning: TriggerWarning) => void;
  readonly scriptPlanner: ScriptPlannerLike;
  readonly ttsClient: TtsClientLike;
  readonly ffmpegMaster?: AudioMasterLike;
  readonly maxConcurrency?: number;
  readonly episodeTimeoutMsOverride?: number;
}

interface ActiveJobEntry {
  readonly controller: AbortController;
  readonly promise: Promise<void>;
}

export function mapPipelineErrorToCode(
  error: unknown,
  options: {
    readonly timedOutByEpisodeBudget: boolean;
    readonly shuttingDown: boolean;
    readonly voice?: AnyVoiceId;
  },
): string {
  if (options.shuttingDown) {
    return ZOMBIE_ERROR_CODE;
  }
  if (options.timedOutByEpisodeBudget) {
    return "EPISODE_TIMEOUT";
  }
  if (error instanceof GeminiContractError) {
    if (
      (error.code === "NOT_FOUND" || error.httpStatus === 404) &&
      isDesignedVoiceId(options.voice)
    ) {
      return "CUSTOM_VOICE_NOT_FOUND";
    }
    return `GEMINI_${error.code}`;
  }
  if (error instanceof GeminiTtsQaError) {
    return error.code;
  }
  if (error instanceof ScriptPlannerError) {
    return error.code;
  }
  if (error instanceof FfmpegMasterError) {
    return `MASTER_${error.code}`;
  }
  if (error instanceof AudioFormatError) {
    return `AUDIO_${error.code}`;
  }
  if (error instanceof TriggerAssetError) {
    return `TRIGGER_${error.code}`;
  }
  if (error instanceof R2AudioStoreError) {
    return error.code;
  }
  return "PIPELINE_INTERNAL_ERROR";
}

export class EpisodeRunner {
  private readonly repository: EpisodeRepository;
  private readonly audioStore: AudioStore;
  private readonly segmentStore?: SegmentStore;
  private readonly tempDir: string;
  private readonly triggersDir?: string;
  private readonly onTriggerWarning?: (warning: TriggerWarning) => void;
  private readonly scriptPlanner: ScriptPlannerLike;
  private readonly ttsClient: TtsClientLike;
  private readonly ffmpegMaster: AudioMasterLike;
  private readonly semaphore: AsyncSemaphore;
  private readonly episodeTimeoutMsOverride?: number;
  private readonly activeJobs = new Map<string, ActiveJobEntry>();
  private shuttingDown = false;

  constructor(options: EpisodeRunnerOptions) {
    this.repository = options.repository;
    this.audioStore = options.audioStore;
    this.segmentStore = options.segmentStore;
    this.tempDir = path.resolve(options.tempDir);
    this.triggersDir = options.triggersDir
      ? path.resolve(options.triggersDir)
      : undefined;
    this.onTriggerWarning = options.onTriggerWarning;
    this.scriptPlanner = options.scriptPlanner;
    this.ttsClient = options.ttsClient;
    this.ffmpegMaster = options.ffmpegMaster ?? new FfmpegMaster();
    this.semaphore = new AsyncSemaphore(
      options.maxConcurrency ?? DEFAULT_PIPELINE_CONCURRENCY,
    );
    this.episodeTimeoutMsOverride = options.episodeTimeoutMsOverride;
  }

  isEpisodeActive(episodeId: string): boolean {
    return this.activeJobs.has(episodeId);
  }

  get activeJobCount(): number {
    return this.activeJobs.size;
  }

  enqueue(
    request: CreateEpisodeRequest,
    options?: {
      readonly ownerId?: string | null;
      readonly expiresAt?: string | null;
    },
  ): EpisodeSummary {
    const record = this.repository.createEpisode({
      ownerId: options?.ownerId,
      presetId: request.presetId,
      voice: request.voice,
      playbackMode: request.playbackMode,
      triggerIntensity: request.triggerIntensity,
      customHint: request.customHint,
      durationTargetMin: request.durationTargetMin,
      expiresAt: options?.expiresAt,
    });
    return this.enqueueReservedEpisode(record);
  }

  enqueueReservedEpisode(
    record: StoredEpisodeRecord,
    summaryOptions?: { readonly isFavorite?: boolean },
  ): EpisodeSummary {
    if (this.shuttingDown) {
      this.repository.markFailed(record.id, ZOMBIE_ERROR_CODE);
      const failed = this.repository.getEpisodeRecord(record.id) ?? record;
      return this.repository.toEpisodeSummary(failed, summaryOptions);
    }

    const controller = new AbortController();
    const promise = this.runQueuedJob(record, controller)
      .catch(() => undefined)
      .finally(() => {
        this.activeJobs.delete(record.id);
      });

    this.activeJobs.set(record.id, { controller, promise });
    return this.repository.toEpisodeSummary(record, summaryOptions);
  }

  async waitForEpisode(episodeId: string): Promise<void> {
    const active = this.activeJobs.get(episodeId);
    if (active) {
      await active.promise;
    }
  }

  async waitForIdle(): Promise<void> {
    while (this.activeJobs.size > 0) {
      const pending = Array.from(
        this.activeJobs.values(),
        (entry) => entry.promise,
      );
      await Promise.allSettled(pending);
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    for (const entry of this.activeJobs.values()) {
      entry.controller.abort(
        new DOMException("Server shutting down", "AbortError"),
      );
    }
    await this.waitForIdle();
    // Ensure any interrupted non-terminal rows and reserved ledger entries are healed & refunded.
    this.repository.healZombieEpisodes();
  }

  private async runQueuedJob(
    record: StoredEpisodeRecord,
    jobController: AbortController,
  ): Promise<void> {
    const jobTempDir = path.join(this.tempDir, record.id);
    const tierBudgetMs =
      this.episodeTimeoutMsOverride ??
      TTS_RATE_CONFIG.episodeTimeoutMsByTier[record.durationTargetMin];

    let timedOutByEpisodeBudget = false;
    const episodeTimer = setTimeout(() => {
      timedOutByEpisodeBudget = true;
      jobController.abort(
        new DOMException(
          `Episode ${record.id} exceeded ${tierBudgetMs}ms tier budget`,
          "TimeoutError",
        ),
      );
    }, tierBudgetMs);
    episodeTimer.unref?.();

    let releaseSemaphore: (() => void) | null = null;

    try {
      releaseSemaphore = await this.semaphore.acquire(jobController.signal);

      if (jobController.signal.aborted || this.shuttingDown) {
        throw jobController.signal.reason ?? new Error("Episode aborted");
      }

      await mkdir(jobTempDir, { recursive: true });
      await this.audioStore.ensureReady();

      // Stage 1: planning (Gemini 3.8 Flash script generation + deterministic pan/style/trigger lock)
      this.repository.markPlanning(record.id);
      const planned = await this.scriptPlanner.plan({
        presetId: record.presetId,
        durationTargetMin: record.durationTargetMin,
        triggerIntensity: record.triggerIntensity,
        ...(record.customHint ? { customHint: record.customHint } : {}),
        signal: jobController.signal,
      });

      // Stage 2: synthesizing (Gemini 3.8 Flash TTS per-segment synthesis + QA + real-time progress)
      this.repository.markSynthesizing({
        id: record.id,
        title: planned.title,
        segments: planned.segments,
      });

      const segmentWavPaths: string[] = [];
      const totalSegments = planned.segments.length;

      for (let i = 0; i < totalSegments; i += 1) {
        if (jobController.signal.aborted || this.shuttingDown) {
          throw jobController.signal.reason ?? new Error("Episode aborted");
        }
        const seg = planned.segments[i]!;
        const synthesized = await this.ttsClient.synthesizeSegment({
          episodeId: record.id,
          segmentIndex: seg.index,
          text: seg.text,
          voice: record.voice,
          style: planned.lockedStyle,
          signal: jobController.signal,
        });

        const segWavPath =
          this.segmentStore !== undefined
            ? await this.segmentStore.writeSegmentWav(
                record.id,
                i,
                synthesized.extracted.wavBuffer,
              )
            : path.join(
                jobTempDir,
                `seg-${String(i).padStart(3, "0")}.wav`,
              );
        if (this.segmentStore === undefined) {
          await writeFile(segWavPath, synthesized.extracted.wavBuffer);
        }
        segmentWavPaths.push(segWavPath);

        this.repository.updateSynthesisProgress(
          record.id,
          i + 1,
          totalSegments,
        );
      }

      // Stage 3: mastering (Streaming binaural DSP -> Stereo WAV -> 2-pass linear loudnorm 96k CBR MP3)
      this.repository.markMastering(record.id);

      const binauralWavPath = path.join(jobTempDir, "binaural-stereo.wav");
      const plannedSegments = planned.segments;

      async function* streamSegmentsFromDisk(): AsyncIterable<BinauralEpisodeSegmentInput> {
        for (let i = 0; i < plannedSegments.length; i += 1) {
          const segMeta = plannedSegments[i]!;
          const wavBytes = await readFile(segmentWavPaths[i]!);
          const parsedPcm = parseWavBuffer(wavBytes);
          yield {
            audio: parsedPcm,
            panStart: segMeta.panStart,
            panEnd: segMeta.panEnd,
            pauseAfterMs: segMeta.pauseAfterMs,
            ...(segMeta.triggers && segMeta.triggers.length > 0
              ? { triggers: segMeta.triggers }
              : {}),
          };
        }
      }

      const binauralResult = await renderBinauralEpisodeToWav({
        outputWavPath: binauralWavPath,
        segments: streamSegmentsFromDisk(),
        playbackMode: record.playbackMode,
        ...(this.triggersDir ? { triggersDir: this.triggersDir } : {}),
        ...(this.onTriggerWarning
          ? { onTriggerWarning: this.onTriggerWarning }
          : {}),
      });

      if (jobController.signal.aborted || this.shuttingDown) {
        throw jobController.signal.reason ?? new Error("Episode aborted");
      }

      const audioKey = this.audioStore.audioKeyForEpisode(record.id);
      const uploadViaAudioStore =
        this.audioStore.kind === "r2" &&
        typeof this.audioStore.putFile === "function";
      const outputMp3Path = uploadViaAudioStore
        ? path.join(jobTempDir, "mastered.mp3")
        : this.audioStore.resolveFilePath(audioKey);

      await this.ffmpegMaster.masterWavToMp3({
        inputWavPath: binauralWavPath,
        outputMp3Path,
        signal: jobController.signal,
      });

      if (uploadViaAudioStore) {
        await this.audioStore.putFile!(audioKey, outputMp3Path, {
          contentType: "audio/mpeg",
          signal: jobController.signal,
        });
      }

      if (this.shuttingDown) {
        await this.audioStore.delete(audioKey).catch(() => false);
        throw new DOMException("Server shutting down", "AbortError");
      }

      // Stage 4: ready (atomically commits `usage_ledger`)
      const markedReady = this.repository.markReady({
        id: record.id,
        audioKey,
        durationActualSec: binauralResult.wav.durationSec,
      });
      if (!markedReady) {
        await this.audioStore.delete(audioKey).catch(() => false);
        await this.segmentStore?.deleteEpisodeSegments(record.id).catch(() => false);
      }
    } catch (error) {
      await this.segmentStore?.deleteEpisodeSegments(record.id).catch(() => false);
      const errorCode = mapPipelineErrorToCode(error, {
        timedOutByEpisodeBudget,
        shuttingDown: this.shuttingDown,
        voice: record.voice,
      });
      this.repository.markFailed(record.id, errorCode);
    } finally {
      clearTimeout(episodeTimer);
      await rm(jobTempDir, { recursive: true, force: true }).catch(
        () => undefined,
      );
      releaseSemaphore?.();
    }
  }
}
