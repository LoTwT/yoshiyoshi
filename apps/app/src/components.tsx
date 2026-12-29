import type { EpisodeStatus } from "@yoshiyoshi/shared";
import { Text, View, signal, type JSX } from "nsh";
import { clampUnit } from "./sleep-timer";

export interface SectionCardProps {
  readonly title?: string;
  readonly subtitle?: string;
  readonly rightSlot?: JSX.Element;
  readonly testID?: string;
  readonly class?: string;
  readonly children?: JSX.Element;
}

export function SectionCard(props: SectionCardProps): JSX.Element {
  return (
    <View
      testID={props.testID}
      class={`rounded-2xl border border-border bg-card p-4 gap-3 ${props.class ?? ""}`}
    >
      <If when={Boolean(props.title || props.subtitle || props.rightSlot)}>
        <View class="flex-row items-center justify-between gap-3">
          <View class="flex-1 gap-0.5">
            <If when={props.title}>
              {(title) => (
                <Text class="text-base font-semibold text-card-foreground">
                  {title()}
                </Text>
              )}
            </If>
            <If when={props.subtitle}>
              {(sub) => (
                <Text class="text-xs text-muted-foreground">{sub()}</Text>
              )}
            </If>
          </View>
          {props.rightSlot}
        </View>
      </If>
      {props.children}
    </View>
  );
}

export function StatusBadge(props: {
  readonly status: EpisodeStatus;
  readonly label: string;
}): JSX.Element {
  const paletteClass = () => {
    switch (props.status) {
      case "ready":
        return "bg-primary/20 border-primary/40";
      case "failed":
        return "bg-destructive/20 border-destructive/40";
      default:
        return "bg-accent border-border";
    }
  };

  const textClass = () => {
    switch (props.status) {
      case "ready":
        return "text-primary";
      case "failed":
        return "text-destructive";
      default:
        return "text-accent-foreground";
    }
  };

  return (
    <View class={`rounded-full border px-2.5 py-1 ${paletteClass()}`}>
      <Text
        class={`text-xs font-medium ${textClass()}`}
        style={{ fontVariant: ["tabular-nums"] }}
      >
        {props.label}
      </Text>
    </View>
  );
}

export interface TactileSliderProps {
  readonly label: string;
  readonly valueText: string;
  readonly value: number;
  readonly step?: number;
  readonly disabled?: boolean;
  readonly trackTestID: string;
  readonly decTestID: string;
  readonly incTestID: string;
  readonly onChange: (nextLinear: number) => void;
}

/**
 * Pure top-level `"nsh"` tactile slider supporting direct track tap-to-position,
 * drag-release pan, and `-` / `+` fine-step buttons across desktop & mobile.
 */
export function TactileSlider(props: TactileSliderProps): JSX.Element {
  const trackWidth = signal(240);
  const step = () => props.step ?? 0.1;
  const pct = () => Math.round(clampUnit(props.value) * 100);

  const handleTrackPress = (x: number) => {
    if (props.disabled) return;
    const width = trackWidth();
    if (!Number.isFinite(width) || width <= 0) return;
    props.onChange(clampUnit(x / width));
  };

  const nudge = (delta: number) => {
    if (props.disabled) return;
    const next = Math.round((clampUnit(props.value) + delta) * 100) / 100;
    props.onChange(clampUnit(next));
  };

  return (
    <View class="gap-2">
      <View class="flex-row items-center justify-between">
        <Text class="text-xs text-muted-foreground">{props.label}</Text>
        <Text
          class="text-xs font-medium text-foreground"
          style={{ fontVariant: ["tabular-nums"] }}
        >
          {props.valueText}
        </Text>
      </View>

      <View class="flex-row items-center gap-2.5">
        <View
          role="button"
          testID={props.decTestID}
          accessibilityLabel={`${props.label}を下げる`}
          disabled={props.disabled}
          onPress={() => nudge(-step())}
          class="h-8 w-8 items-center justify-center rounded-lg border border-border bg-secondary"
          activeStyle={{ opacity: 0.75 }}
          disabledStyle={{ opacity: 0.4 }}
        >
          <Text class="text-sm font-semibold text-secondary-foreground">−</Text>
        </View>

        <View
          role="adjustable"
          testID={props.trackTestID}
          accessibilityLabel={props.label}
          accessibilityValue={{
            min: 0,
            max: 100,
            now: pct(),
            text: props.valueText,
          }}
          disabled={props.disabled}
          onLayout={(e) => {
            if (e.bounds.size.width > 0) {
              trackWidth.set(e.bounds.size.width);
            }
          }}
          onPress={(e) => handleTrackPress(e.position.x)}
          class="flex-1 h-8 justify-center px-0.5"
        >
          <View class="h-2.5 w-full overflow-hidden rounded-full bg-secondary border border-border/60">
            <View
              class="h-full rounded-full bg-primary"
              style={{ width: `${pct()}%` }}
            />
          </View>
        </View>

        <View
          role="button"
          testID={props.incTestID}
          accessibilityLabel={`${props.label}を上げる`}
          disabled={props.disabled}
          onPress={() => nudge(step())}
          class="h-8 w-8 items-center justify-center rounded-lg border border-border bg-secondary"
          activeStyle={{ opacity: 0.75 }}
          disabledStyle={{ opacity: 0.4 }}
        >
          <Text class="text-sm font-semibold text-secondary-foreground">＋</Text>
        </View>
      </View>
    </View>
  );
}
