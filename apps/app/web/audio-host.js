// Thin Web Audio GainNode + MediaSession host bridge for NSH 0.10.1 (`nsh.json` `web.host`).
// Note: `nsh test` also loads `web.host` in headless QuickJS (where `window`/`navigator` do not exist),
// so every DOM / Web Audio / MediaSession touch must remain strictly feature-detected.

function clampUnit(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 1;
  if (num <= 0) return 0;
  if (num >= 1) return 1;
  return num;
}

function probeHtmlAudioVolumeWritable() {
  const AudioCtor = globalThis.Audio;
  if (typeof AudioCtor !== "function") {
    return true;
  }
  try {
    const probe = new AudioCtor();
    probe.volume = 0.5;
    return Math.abs(probe.volume - 0.5) < 0.05;
  } catch {
    return false;
  }
}

function hasWebAudioSupport() {
  const win = globalThis.window;
  if (!win) return false;
  const Ctx = win.AudioContext ?? win.webkitAudioContext;
  return typeof Ctx === "function";
}

function emitHostAction(player, payload) {
  if (!player) return;
  if (typeof player.hostEvent === "function") {
    player.hostEvent("yoshi.audio.action", payload);
    return;
  }
  if (typeof player.send === "function") {
    player.send("yoshi.audio.action", payload);
  }
}

/**
 * Resumes `AudioContext` whenever it is neither `"running"` nor `"closed"`,
 * covering both standard `"suspended"` and iOS Safari / WebKit `"interrupted"`.
 */
export function resumeAudioContextIfNeeded(playerLike) {
  if (!playerLike || typeof playerLike.audioContext !== "function") {
    return;
  }
  try {
    const ctx = playerLike.audioContext();
    if (
      ctx &&
      ctx.state !== "running" &&
      ctx.state !== "closed" &&
      typeof ctx.resume === "function"
    ) {
      Promise.resolve(ctx.resume()).catch(() => {});
    }
  } catch {
    // Best-effort unlock/resume must never throw synchronously inside gestures.
  }
}

function installPlayerGainBridge(player, options = {}) {
  const volumeWritable = options.volumeWritable ?? true;
  const hasDom =
    typeof globalThis.window !== "undefined" &&
    typeof globalThis.document !== "undefined";
  if (
    !hasDom ||
    !hasWebAudioSupport() ||
    !player ||
    typeof player.playerElement !== "function" ||
    typeof player.playerApply !== "function" ||
    typeof player.audioContext !== "function"
  ) {
    return {
      installed: false,
      activeNodes: 0,
      lastError: null,
      volumeWritable,
    };
  }

  if (player._yoshiGainBridgeState) {
    player._yoshiGainBridgeState.volumeWritable = volumeWritable;
    return player._yoshiGainBridgeState;
  }

  const state = {
    installed: true,
    activeNodes: 0,
    lastError: null,
    volumeWritable,
  };

  const origPlayerElement = player.playerElement;
  const origPlayerApply = player.playerApply;
  const origPlayerResume =
    typeof player.playerResume === "function" ? player.playerResume : null;
  const origPlayerClose =
    typeof player.playerClose === "function" ? player.playerClose : null;

  const failGainGraph = (self, entry, reason) => {
    entry._yoshiGainFailed = true;
    state.lastError = reason;
    if (!state.volumeWritable) {
      emitHostAction(self, {
        action: "gain_bridge_failed",
        reason,
      });
    }
    return false;
  };

  const ensureGainGraph = (self, entry, el) => {
    if (!entry || !el || entry._yoshiGain || entry._yoshiGainFailed) {
      return Boolean(entry?._yoshiGain);
    }
    try {
      const ctx = self.audioContext();
      if (!ctx || typeof ctx.createMediaElementSource !== "function") {
        return failGainGraph(
          self,
          entry,
          "AudioContext.createMediaElementSource unavailable",
        );
      }
      resumeAudioContextIfNeeded(self);
      const source = ctx.createMediaElementSource(el);
      const gain = ctx.createGain();
      const initialVol = clampUnit(entry.settings?.volume ?? 1);
      gain.gain.value = initialVol;
      source.connect(gain);
      gain.connect(ctx.destination);
      try {
        el.volume = 1;
      } catch {
        // iOS Safari has read-only HTMLMediaElement.volume (already 1).
      }
      const resumeOnPlay = () => {
        resumeAudioContextIfNeeded(self);
      };
      el.addEventListener("play", resumeOnPlay);
      entry._yoshiSource = source;
      entry._yoshiGain = gain;
      entry._yoshiResumeListener = resumeOnPlay;
      state.activeNodes += 1;
      return true;
    } catch (err) {
      return failGainGraph(self, entry, String(err?.message ?? err));
    }
  };

  player.playerElement = function yoshiPlayerElement(entry) {
    const needsCreate = Boolean(entry && !entry.el);
    const rawSrc = String(entry?.src ?? "").trim();
    const isHttpOrRelative = Boolean(
      entry &&
        (/^https?:/i.test(rawSrc) ||
          (rawSrc.startsWith("/") && !rawSrc.startsWith("//"))),
    );
    const OrigAudio = globalThis.Audio;

    if (needsCreate && isHttpOrRelative && typeof OrigAudio === "function") {
      function CorsEnabledAudio(...args) {
        const audio = new OrigAudio(...args);
        // Must set crossOrigin before NSH assigns `el.src` so Web Audio API
        // `createMediaElementSource` does not output CORS-tainted silence.
        audio.crossOrigin = "anonymous";
        return audio;
      }
      CorsEnabledAudio.prototype = OrigAudio.prototype;
      globalThis.Audio = CorsEnabledAudio;
    }

    let el;
    try {
      el = origPlayerElement.call(this, entry);
    } finally {
      if (OrigAudio && globalThis.Audio !== OrigAudio) {
        globalThis.Audio = OrigAudio;
      }
    }

    ensureGainGraph(this, entry, el);
    return el;
  };

  player.playerApply = function yoshiPlayerApply(entry) {
    origPlayerApply.call(this, entry);
    if (!entry || !entry.el) return;
    ensureGainGraph(this, entry, entry.el);
    if (!entry._yoshiGain) return;

    try {
      entry.el.volume = 1;
    } catch {
      // Read-only on iOS Safari; GainNode handles attenuation below.
    }
    const targetVolume = clampUnit(entry.settings?.volume ?? 1);
    const ctx = this.audioContext();
    const param = entry._yoshiGain.gain;
    if (
      ctx &&
      Number.isFinite(ctx.currentTime) &&
      typeof param.setTargetAtTime === "function"
    ) {
      try {
        if (typeof param.cancelScheduledValues === "function") {
          param.cancelScheduledValues(ctx.currentTime);
        }
        param.setTargetAtTime(targetVolume, ctx.currentTime, 0.015);
        if (targetVolume === 0 && typeof param.setValueAtTime === "function") {
          param.setValueAtTime(0, ctx.currentTime + 0.06);
        }
        return;
      } catch {
        // Fallback to direct value assignment below.
      }
    }
    param.value = targetVolume;
  };

  if (origPlayerResume) {
    player.playerResume = function yoshiPlayerResume(id) {
      resumeAudioContextIfNeeded(this);
      return origPlayerResume.call(this, id);
    };
  }

  if (origPlayerClose) {
    player.playerClose = function yoshiPlayerClose(id) {
      const entry = this.audioState?.()?.players?.get?.(id);
      const el = entry?.el;
      origPlayerClose.call(this, id);
      if (entry) {
        if (el && entry._yoshiResumeListener) {
          try {
            el.removeEventListener("play", entry._yoshiResumeListener);
          } catch {}
        }
        if (entry._yoshiSource) {
          try {
            entry._yoshiSource.disconnect();
          } catch {}
          entry._yoshiSource = null;
        }
        if (entry._yoshiGain) {
          try {
            entry._yoshiGain.disconnect();
          } catch {}
          entry._yoshiGain = null;
          state.activeNodes = Math.max(0, state.activeNodes - 1);
        }
      }
    };
  }

  player._yoshiGainBridgeState = state;
  return state;
}

function setupMediaSessionController(player) {
  const nav = globalThis.navigator;
  const mediaSession = nav?.mediaSession;
  let handlersBound = false;

  const bindHandlersOnce = () => {
    if (!mediaSession || handlersBound || typeof mediaSession.setActionHandler !== "function") {
      return;
    }
    handlersBound = true;
    const actions = [
      [
        "play",
        () => {
          resumeAudioContextIfNeeded(player);
          emitHostAction(player, { action: "play" });
        },
      ],
      ["pause", () => emitHostAction(player, { action: "pause" })],
      ["stop", () => emitHostAction(player, { action: "stop" })],
      [
        "seekbackward",
        (details) =>
          emitHostAction(player, {
            action: "seekbackward",
            seekOffset: Number(details?.seekOffset) || 15,
          }),
      ],
      [
        "seekforward",
        (details) =>
          emitHostAction(player, {
            action: "seekforward",
            seekOffset: Number(details?.seekOffset) || 15,
          }),
      ],
      [
        "seekto",
        (details) => {
          if (Number.isFinite(details?.seekTime)) {
            emitHostAction(player, {
              action: "seekto",
              seekTime: Number(details.seekTime),
            });
          }
        },
      ],
    ];
    for (const [action, handler] of actions) {
      try {
        mediaSession.setActionHandler(action, handler);
      } catch {
        // Not every browser supports all MediaSession actions.
      }
    }
  };

  return {
    supported: Boolean(mediaSession),
    update(raw) {
      if (!mediaSession || typeof raw !== "object" || raw === null) {
        return { supported: false };
      }
      bindHandlersOnce();
      if (raw.active === false) {
        try {
          mediaSession.playbackState = "none";
        } catch {}
        return { supported: true };
      }

      if (typeof raw.title === "string" && typeof globalThis.MediaMetadata === "function") {
        try {
          mediaSession.metadata = new globalThis.MediaMetadata({
            title: raw.title,
            artist: typeof raw.subtitle === "string" ? raw.subtitle : "yoshiyoshi · よしよし",
            album: typeof raw.album === "string" ? raw.album : "日本語おやすみ ASMR",
          });
        } catch {}
      }

      if (
        raw.playbackState === "playing" ||
        raw.playbackState === "paused" ||
        raw.playbackState === "none"
      ) {
        try {
          mediaSession.playbackState = raw.playbackState;
        } catch {}
      }

      const duration = Number(raw.durationSec);
      const position = Number(raw.positionSec);
      if (
        typeof mediaSession.setPositionState === "function" &&
        Number.isFinite(duration) &&
        duration > 0 &&
        Number.isFinite(position) &&
        position >= 0
      ) {
        try {
          mediaSession.setPositionState({
            duration,
            playbackRate: 1,
            position: Math.min(duration, position),
          });
        } catch {}
      }

      return { supported: true };
    },
  };
}

export async function createHost(player) {
  const hasDom =
    typeof globalThis.window !== "undefined" &&
    typeof globalThis.document !== "undefined";
  const volumeWritable = hasDom ? probeHtmlAudioVolumeWritable() : true;
  const gainBridge = installPlayerGainBridge(player, { volumeWritable });
  const mediaController = setupMediaSessionController(player);

  const handleMessage = (name, args) => {
    switch (name) {
      case "yoshi.audio.capabilities":
        return {
          platform: hasDom ? "web" : "headless",
          gainBridge: Boolean(gainBridge.installed && !gainBridge.lastError),
          volumeReadOnly: !volumeWritable,
          mediaSession: mediaController.supported,
        };
      case "yoshi.audio.mediaSession":
        return mediaController.update(args);
      default:
        return null;
    }
  };

  return {
    call(name, args) {
      return handleMessage(name, args);
    },
    post(name, args) {
      handleMessage(name, args);
    },
  };
}
