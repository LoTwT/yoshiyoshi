import {
  AMBIENT_MAP,
  DEFAULT_DURATION_TIER,
  DEFAULT_GAIN_STEP,
  DEFAULT_PLAYBACK_MODE,
  GAIN_STEPS,
  PRESETS,
  VOICES,
  gainStepToLinear,
  isHealthResponse,
  parseGainStepParam,
  validateCreateEpisodeRequest,
  type GainStep,
} from "@yoshiyoshi/shared";
import {
  AudioPlayer,
  computed,
  mount,
  openUrl,
  signal,
  Storage,
  Text,
  View,
} from "nsh";

const STORAGE_PRESET_KEY = "yoshiyoshi:selectedPresetId";
const DEV_SERVER_BASE_URL = "http://127.0.0.1:8787";

export async function openEpisodeExportUrl(url: string): Promise<boolean> {
  const result = await openUrl(url);
  return result.opened;
}

export function createPreviewAudioPlayer(url: string, gainStep: GainStep): AudioPlayer {
  return new AudioPlayer(url, {
    volume: gainStepToLinear(gainStep),
    loop: false,
  });
}

function App() {
  const presetIndex = signal(0);
  const voiceIndex = signal(0);
  const gainStep = signal<GainStep>(DEFAULT_GAIN_STEP);
  const serverStatus = signal("unchecked");

  const currentPreset = computed(() => PRESETS[presetIndex()] ?? PRESETS[0]!);
  const currentVoice = computed(() => VOICES[voiceIndex()] ?? VOICES[0]!);

  const contractCheck = computed(() =>
    validateCreateEpisodeRequest({
      presetId: currentPreset().id,
      voice: currentVoice().id,
      durationTargetMin: DEFAULT_DURATION_TIER,
      playbackMode: DEFAULT_PLAYBACK_MODE,
      ambient: currentPreset().defaultAmbient,
      gainStep: gainStep(),
    }),
  );

  const cyclePreset = async () => {
    const nextIndex = (presetIndex() + 1) % PRESETS.length;
    presetIndex.set(nextIndex);
    const nextPreset = PRESETS[nextIndex]!;
    await Storage.setItem(STORAGE_PRESET_KEY, nextPreset.id);
  };

  const cycleVoice = () => {
    voiceIndex.update((index) => (index + 1) % VOICES.length);
  };

  const cycleGainStep = () => {
    const currentIdx = GAIN_STEPS.indexOf(gainStep());
    const nextCandidate = GAIN_STEPS[(currentIdx + 1) % GAIN_STEPS.length] ?? DEFAULT_GAIN_STEP;
    const parsed = parseGainStepParam(String(nextCandidate));
    if (parsed !== null) {
      gainStep.set(parsed);
    }
  };

  const contractLabel = computed(() => {
    const result = contractCheck();
    return result.ok ? "契約検証: OK" : `契約検証: NG (${result.error})`;
  });

  const checkServerHealth = async () => {
    try {
      const audioReady = await AudioPlayer.available();
      const response = await fetch(`${DEV_SERVER_BASE_URL}/api/health`);
      const payload: unknown = await response.json();
      if (!isHealthResponse(payload)) {
        serverStatus.set("invalid-contract");
        return;
      }
      const ffmpegLabel = payload.capabilities.ffmpeg.available
        ? `ffmpeg ${payload.capabilities.ffmpeg.version ?? "ok"}`
        : "ffmpeg missing";
      serverStatus.set(
        `${payload.ok ? "ready" : "degraded"} (${ffmpegLabel}, audio:${audioReady ? "on" : "off"})`,
      );
    } catch {
      serverStatus.set("offline");
    }
  };

  return (
    <View class="flex-1 bg-background px-6 py-8 gap-4 justify-center">
      <Text class="text-2xl font-semibold text-foreground">yoshiyoshi · よしよし</Text>
      <Text class="text-base text-foreground">{currentPreset().titleJa}</Text>
      <Text class="text-sm text-muted-foreground">
        {`上限ポーズ: ${currentPreset().pauseMaxMs}ms · 環境音: ${AMBIENT_MAP[currentPreset().defaultAmbient].labelJa}`}
      </Text>
      <Text class="text-sm text-foreground">{`声: ${currentVoice().labelJa}`}</Text>
      <Text class="text-sm text-foreground">{`環境音ゲイン: ${gainStep()}%`}</Text>
      <Text class="text-sm text-foreground">{contractLabel()}</Text>
      <Text class="text-sm text-muted-foreground">{`サーバー状態: ${serverStatus()}`}</Text>

      <View class="flex-row flex-wrap gap-3 pt-2">
        <View
          role="button"
          onPress={() => void cyclePreset()}
          class="rounded-md bg-primary px-4 py-2"
        >
          <Text class="text-sm text-primary-foreground">プリセット切替</Text>
        </View>
        <View
          role="button"
          onPress={cycleVoice}
          class="rounded-md bg-secondary px-4 py-2"
        >
          <Text class="text-sm text-secondary-foreground">声切替</Text>
        </View>
        <View
          role="button"
          onPress={cycleGainStep}
          class="rounded-md bg-secondary px-4 py-2"
        >
          <Text class="text-sm text-secondary-foreground">音量ステップ切替</Text>
        </View>
        <View
          role="button"
          onPress={() => void checkServerHealth()}
          class="rounded-md bg-primary px-4 py-2"
        >
          <Text class="text-sm text-primary-foreground">サーバー確認</Text>
        </View>
      </View>
    </View>
  );
}

mount(App);
