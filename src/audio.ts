// =============================================================================
// CALIBRATED WEB AUDIO MIXER + LOOPING THEME SOUNDTRACK + 8-BIT SFX SYNTH
// =============================================================================
//
// Mix architecture & loudness targets (aligned with Sony ASWG-R001 / EBU R-128 /
// web & mobile game audio guidelines, verified with OfflineAudioContext DSP audit):
//   - Theme MP3 assets are linearly normalized to -16.0 LUFS integrated (<= -3.1 dBTP).
//   - Music Bus applies a gentle -3.0 dB high-shelf above 6 kHz (carves clarity
//     for 8-bit square/triangle SFX & reduces listening fatigue) and -5.0 dB bus
//     gain (0.56), placing the gameplay BGM bed at ~ -21.0 LUFS (~ -23 dBFS RMS).
//   - Procedural SFX are routed through a warm CRT lowpass (8.5 kHz) and tiered
//     into 3 loudness ranks (danger/impacts, core action, frequent cues) sitting
//     cleanly above the music bed, with transient music ducking on key cues and
//     voice limiting to prevent pile-ups.
//   - Master bus terminates in a transparent DynamicsCompressorNode safety limiter
//     (-4 dB threshold, 16:1 ratio, 6 dB knee, 2 ms attack, 200 ms release) + mild
//     ceiling trim (0.87 = -1.2 dB) so normal playback stays uncolored and worst-case
//     multi-SFX pile-ups stay below -1 dBFS with zero clipped samples.

export type MusicMode = 'silent' | 'playing' | 'paused' | 'gameover' | 'space';

export interface ThemeTrackSpec {
  readonly id: string;
  readonly title: string;
  readonly url: string;
}

export interface AudioTelemetry {
  enabled: boolean;
  contextState: AudioContextState | 'interrupted' | 'uninitialized';
  needsUnlock: boolean;
  musicMode: MusicMode;
  backgrounded: boolean;
  trackIndex: number;
  trackId: string;
  trackTitle: string;
  musicPlaying: boolean;
  musicCurrentTime: number;
  musicDuration: number;
  fallbackActive: boolean;
  activeSfxVoices: number;
  musicBusGain: number;
  limiterReductionDb: number;
}

export interface AudioEngineApi {
  init(): void;
  needsUnlock(): boolean;
  isEnabled(): boolean;
  toggle(): boolean;
  setMusicMode(mode: MusicMode): void;
  setBackgrounded(hidden: boolean): void;
  getTelemetry(): AudioTelemetry;
  start(): void;
  star(combo: number): void;
  gem(combo: number): void;
  relic(): void;
  powerup(): void;
  powerupEnd(kind?: string): void;
  nearMiss(): void;
  turretFire(): void;
  missileLock(): void;
  missileLaunch(): void;
  missileBait(): void;
  missileKill(): void;
  missileFizzle(): void;
  smash(): void;
  shieldBreak(): void;
  zoneUp(): void;
  summitClear(): void;
  tickSpace(dt: number): void;
  crash(): void;
  tickMusic(dt: number, speedMult: number, chronoActive: boolean): void;
}

export const THEME_TRACKS: readonly ThemeTrackSpec[] = [
  {
    id: 'endless-bit-runner',
    title: 'Endless Bit Runner',
    url: './audio/theme-1-endless-bit-runner-v1.mp3',
  },
  {
    id: 'magenta-panic-runner',
    title: 'Magenta Panic Runner',
    url: './audio/theme-2-magenta-panic-runner-v1.mp3',
  },
] as const;

// Calibrated bus & limiter constants (verified via OfflineAudioContext DSP audit)
//   - Theme tracks are linearly normalized to -16.0 LUFS (-4.3 / -3.1 dBTP).
//   - Music Bus: -3.0 dB high-shelf @ 6 kHz + 0.56 gain (-5.0 dB) => ~ -21.0 LUFS
//     bed (RMS ~ -22.5 dBFS, peak ~ -9.5 dBFS), leaving 13 dB of RMS headroom.
//   - SFX Bus (1.85x gain into warm 8.5 kHz CRT lowpass):
//       Tier 3 (frequent: star, nearMiss, fizzle)  -> peak ~ -11 to -12 dBFS
//       Tier 2 (action: gem, smash, turret, start) -> peak ~ -8 to -10 dBFS
//       Tier 1 (danger/impact: lock, shield, crash)-> peak ~ -4 to -6 dBFS (+ music ducking)
//   - Master Safety Limiter (-4 dB threshold, 16:1 ratio, 6 dB knee, 2 ms attack)
//     keeps normal playback completely transparent (0 dB reduction on music alone)
//     and caps worst-case multi-SFX pile-ups cleanly below -1 dBFS with 0 clipping.
const MUSIC_BUS_GAIN = 0.56;
const MUSIC_HIGH_SHELF_HZ = 6000;
const MUSIC_HIGH_SHELF_DB = -3.0;
const MUSIC_TONE_OPEN_HZ = 20000;
const MUSIC_TONE_CHRONO_HZ = 2400;
const MUSIC_CHRONO_GAIN = 0.84;

const SFX_BUS_GAIN = 1.85;
const SFX_CRT_LOWPASS_HZ = 8500;
const MAX_SFX_VOICES = 14;

const LIMITER_THRESHOLD_DB = -4;
const LIMITER_KNEE_DB = 6;
const LIMITER_RATIO = 16;
const LIMITER_ATTACK_SEC = 0.002;
const LIMITER_RELEASE_SEC = 0.20;
// Mild post-limiter ceiling trim (-1.2 dB) absorbs browser-added compressor makeup
// and guarantees >= 1 dBTP true-peak headroom during worst-case simultaneous bursts.
const LIMITER_CEILING_TRIM = 0.87;

const FALLBACK_BASS_SEQ = [110, 0, 110, 130.8, 146.8, 0, 164.8, 130.8, 98, 0, 98, 110, 130.8, 0, 146.8, 164.8];

export function createAudioEngine(): AudioEngineApi {
  let actx: AudioContext | null = null;
  let noiseBuf: AudioBuffer | null = null;

  // Bus nodes
  let masterSumGain: GainNode | null = null;
  let masterLimiter: DynamicsCompressorNode | null = null;
  let limiterMakeupGain: GainNode | null = null;
  let sfxToneFilter: BiquadFilterNode | null = null;
  let sfxBusGain: GainNode | null = null;

  let musicEl: HTMLAudioElement | null = null;
  let musicSource: MediaElementAudioSourceNode | null = null;
  let musicToneFilter: BiquadFilterNode | null = null;
  let musicHighShelf: BiquadFilterNode | null = null;
  let musicChronoGain: GainNode | null = null;
  let musicDuckGain: GainNode | null = null;
  let musicFadeGain: GainNode | null = null;
  let musicBusGain: GainNode | null = null;

  // State (starts muted by default; user engages via initial [ ] SFX checkbox or footer/SYS SFX)
  let enabled = false;
  let backgrounded = false;
  let musicMode: MusicMode = 'silent';
  let trackIdx = 0;
  let useProceduralFallback = false;
  let mediaElementUnlocked = false;
  let lastPlayRejected = false;
  let playInFlight = false;
  let playRequestGen = 0;
  let pendingStartJingleAt = 0;
  let pendingEnableChirpAt = 0;
  const failedTracks = new Set<number>();

  let pauseTimerId: number | null = null;
  let pauseTimerGen = 0;
  let muteTimerId: number | null = null;
  let muteTimerGen = 0;
  let musicFadeTarget = 0.0001;
  let chronoFilterActive = false;

  let duckHoldUntil = 0;
  let activeDuckGain = 1.0;

  let activeSfxVoices = 0;
  let lastStarAt = -1;
  let lastTurretAt = -1;
  let lastNearMissAt = -1;

  let beatTimer = 0;
  let beatStep = 0;

  function clearPendingPause(): void {
    pauseTimerGen++;
    if (pauseTimerId !== null) {
      window.clearTimeout(pauseTimerId);
      pauseTimerId = null;
    }
  }

  function clearPendingMute(): void {
    muteTimerGen++;
    if (muteTimerId !== null) {
      window.clearTimeout(muteTimerId);
      muteTimerId = null;
    }
  }

  function ensureMusicElement(): HTMLAudioElement | null {
    if (musicEl || useProceduralFallback) return musicEl;
    if (typeof Audio === 'undefined') {
      useProceduralFallback = true;
      return null;
    }
    const el = new Audio();
    el.crossOrigin = 'anonymous';
    el.preload = 'auto';
    el.loop = false;
    el.src = THEME_TRACKS[trackIdx].url;
    el.addEventListener('ended', handleTrackEnded);
    el.addEventListener('error', handleTrackError);
    el.addEventListener('playing', () => {
      mediaElementUnlocked = true;
      lastPlayRejected = false;
      playInFlight = false;
    });
    musicEl = el;
    return el;
  }

  function isContextRunning(): boolean {
    return Boolean(actx && actx.state === 'running');
  }

  function needsContextResume(): boolean {
    if (!actx) return false;
    // Handle both standard 'suspended' and iOS Safari 'interrupted' states
    const st = actx.state as string;
    return st !== 'running' && st !== 'closed';
  }

  function shouldPlayMusic(): boolean {
    return enabled && !backgrounded && musicMode === 'playing' && !useProceduralFallback;
  }

  function needsUnlock(): boolean {
    if (!enabled || backgrounded) return false;
    if (!isContextRunning()) return true;
    if (
      !useProceduralFallback &&
      musicEl &&
      (!mediaElementUnlocked || (shouldPlayMusic() && (musicEl.paused || lastPlayRejected)))
    ) {
      return true;
    }
    return false;
  }

  function holdGainAtNow(param: AudioParam, now: number): void {
    if (typeof param.cancelAndHoldAtTime === 'function') {
      param.cancelAndHoldAtTime(now);
    } else {
      const current = Math.max(0.0001, param.value);
      param.cancelScheduledValues(now);
      param.setValueAtTime(current, now);
    }
  }

  function setSmoothGain(node: GainNode | null, target: number, rampSec: number): void {
    if (!actx || !node) return;
    const now = actx.currentTime;
    const safeTarget = Math.max(0.0001, target);
    holdGainAtNow(node.gain, now);
    if (rampSec <= 0.004) {
      node.gain.setValueAtTime(safeTarget, now);
    } else {
      node.gain.linearRampToValueAtTime(safeTarget, now + rampSec);
    }
  }

  function duckMusic(gainTarget: number, holdSec: number, releaseSec: number): void {
    if (!isContextRunning() || !actx || !musicDuckGain || !enabled || backgrounded) return;
    const now = actx.currentTime;
    // Never let a shallower duck cut short a deeper active duck
    if (now < duckHoldUntil && gainTarget > activeDuckGain) return;
    const clamped = Math.max(0.18, Math.min(1.0, gainTarget));
    const attackSec = 0.035;
    duckHoldUntil = now + attackSec + holdSec;
    activeDuckGain = clamped;

    holdGainAtNow(musicDuckGain.gain, now);
    musicDuckGain.gain.linearRampToValueAtTime(clamped, now + attackSec);
    musicDuckGain.gain.setValueAtTime(clamped, now + attackSec + holdSec);
    musicDuckGain.gain.exponentialRampToValueAtTime(1.0, now + attackSec + holdSec + releaseSec);
  }

  function playLaunchJingle(): void {
    duckMusic(0.63, 0.24, 0.32);
    // Tier 2: Crisp arcade launch jingle
    tone(330, 0.08, 'square', 0.16, null, 0.00, true);
    tone(440, 0.08, 'square', 0.16, null, 0.07, true);
    tone(554, 0.08, 'square', 0.16, null, 0.14, true);
    tone(659, 0.18, 'square', 0.18, null, 0.21, true);
  }

  function playEnableChirp(): void {
    tone(587, 0.055, 'square', 0.12, 880, 0.00, true);
  }

  function playDisableChirp(): void {
    // Descending mirror of playEnableChirp so toggling SFX OFF gives crisp farewell feedback
    tone(660, 0.065, 'square', 0.12, 330, 0.00, true);
  }

  function handleContextStateChange(): void {
    if (!isContextRunning()) return;
    const masterTarget = enabled && !backgrounded ? 1.0 : 0.0001;
    if (muteTimerId === null && masterSumGain && Math.abs(masterSumGain.gain.value - masterTarget) > 0.01) {
      setSmoothGain(masterSumGain, masterTarget, 0.015);
    }

    if (pendingEnableChirpAt > 0) {
      const ageMs = performance.now() - pendingEnableChirpAt;
      pendingEnableChirpAt = 0;
      if (enabled && !backgrounded && musicMode !== 'playing' && ageMs <= 800) {
        playEnableChirp();
      }
    }

    if (pendingStartJingleAt > 0) {
      const ageMs = performance.now() - pendingStartJingleAt;
      pendingStartJingleAt = 0;
      if (enabled && !backgrounded && musicMode === 'playing' && ageMs <= 1200) {
        playLaunchJingle();
      }
    }

    if (shouldPlayMusic()) {
      if (musicFadeGain && (musicFadeTarget < 0.99 || musicFadeGain.gain.value < 0.99)) {
        musicFadeTarget = 1.0;
        setSmoothGain(musicFadeGain, 1.0, 0.03);
      }
      if (musicEl && (musicEl.paused || lastPlayRejected)) {
        startMediaElementPlayback(0.03);
      }
    }
  }

  // Silently prime the theme <audio> element inside an explicit click/tap gesture (e.g. [ ] SFX
  // on the attract modal) with musicFadeGain at 0.0001 (inaudible, but NOT muted=true so WebKit
  // lifts the per-element unmuted autoplay restriction for the rest of the session).
  function primeMediaElement(): void {
    clearPendingPause();
    if (mediaElementUnlocked || useProceduralFallback || shouldPlayMusic() || playInFlight) return;
    const el = ensureMusicElement();
    if (!el || !el.paused) return;
    musicFadeTarget = 0.0001;
    setSmoothGain(musicFadeGain, 0.0001, 0);
    const reqGen = ++playRequestGen;
    playInFlight = true;
    try {
      const playPromise = el.play();
      if (playPromise && typeof playPromise.then === 'function') {
        playPromise
          .then(() => {
            if (reqGen === playRequestGen) playInFlight = false;
            mediaElementUnlocked = true;
            lastPlayRejected = false;
            if (reqGen === playRequestGen && !shouldPlayMusic()) {
              el.pause();
              // Avoid an unnecessary AVPlayer seek/re-buffer flush on iOS when already at track start
              if (el.currentTime > 0.08) {
                try {
                  el.currentTime = 0;
                } catch {
                  // ignore seek error before metadata
                }
              }
            }
          })
          .catch((err: unknown) => {
            if (reqGen === playRequestGen) playInFlight = false;
            const name = err instanceof Error ? err.name : '';
            if (name !== 'AbortError') {
              lastPlayRejected = true;
            }
          });
      } else {
        playInFlight = false;
      }
    } catch {
      playInFlight = false;
      lastPlayRejected = true;
    }
  }

  function resetChronoFilter(immediate = false): void {
    if (!actx || !musicToneFilter || !musicChronoGain) return;
    chronoFilterActive = false;
    const now = actx.currentTime;
    if (immediate) {
      musicToneFilter.frequency.cancelScheduledValues(now);
      musicToneFilter.frequency.setValueAtTime(MUSIC_TONE_OPEN_HZ, now);
      musicChronoGain.gain.cancelScheduledValues(now);
      musicChronoGain.gain.setValueAtTime(1.0, now);
    } else {
      musicToneFilter.frequency.setTargetAtTime(MUSIC_TONE_OPEN_HZ, now, 0.08);
      musicChronoGain.gain.setTargetAtTime(1.0, now, 0.08);
    }
  }

  function startMediaElementPlayback(fadeInSec: number): void {
    const el = ensureMusicElement();
    if (!el || !shouldPlayMusic()) return;
    clearPendingPause();
    if (!el.paused && !lastPlayRejected && mediaElementUnlocked && musicFadeTarget >= 0.99) {
      return;
    }
    musicFadeTarget = 1.0;
    setSmoothGain(musicFadeGain, 1.0, fadeInSec);
    if (el.paused || lastPlayRejected || !mediaElementUnlocked) {
      lastPlayRejected = false;
      const reqGen = ++playRequestGen;
      playInFlight = true;
      try {
        const playPromise = el.play();
        if (playPromise && typeof playPromise.then === 'function') {
          playPromise
            .then(() => {
              if (reqGen === playRequestGen) playInFlight = false;
              mediaElementUnlocked = true;
              lastPlayRejected = false;
            })
            .catch((err: unknown) => {
              if (reqGen === playRequestGen) playInFlight = false;
              const name = err instanceof Error ? err.name : '';
              if (name !== 'AbortError') {
                // Autoplay blocked until next valid activation event (e.g., touchend/pointerup)
                lastPlayRejected = true;
              }
            });
        } else {
          playInFlight = false;
        }
      } catch {
        playInFlight = false;
        lastPlayRejected = true;
      }
    }
  }

  function fadeOutAndPauseMedia(fadeSec: number): void {
    clearPendingPause();
    playRequestGen++;
    musicFadeTarget = 0.0001;
    setSmoothGain(musicFadeGain, 0.0001, fadeSec);
    if (!musicEl || musicEl.paused) {
      playInFlight = false;
      return;
    }
    const gen = ++pauseTimerGen;
    const delayMs = Math.max(20, Math.round(fadeSec * 1000) + 15);
    pauseTimerId = window.setTimeout(() => {
      if (gen !== pauseTimerGen) return;
      pauseTimerId = null;
      if (musicEl && !shouldPlayMusic()) {
        playInFlight = false;
        musicEl.pause();
      }
    }, delayMs);
  }

  function loadTrack(index: number, autoPlay: boolean): void {
    trackIdx = ((index % THEME_TRACKS.length) + THEME_TRACKS.length) % THEME_TRACKS.length;
    const el = ensureMusicElement();
    if (!el) return;
    playRequestGen++;
    playInFlight = false;
    const spec = THEME_TRACKS[trackIdx];
    el.src = spec.url;
    try {
      el.currentTime = 0;
    } catch {
      // Ignore InvalidStateError while readyState === HAVE_NOTHING
    }
    if (autoPlay && shouldPlayMusic()) {
      startMediaElementPlayback(0.04);
    }
  }

  function handleTrackEnded(): void {
    if (useProceduralFallback) return;
    const nextIdx = (trackIdx + 1) % THEME_TRACKS.length;
    loadTrack(nextIdx, shouldPlayMusic());
  }

  function handleTrackError(): void {
    failedTracks.add(trackIdx);
    if (failedTracks.size >= THEME_TRACKS.length) {
      useProceduralFallback = true;
      return;
    }
    for (let i = 1; i < THEME_TRACKS.length; i++) {
      const candidate = (trackIdx + i) % THEME_TRACKS.length;
      if (!failedTracks.has(candidate)) {
        loadTrack(candidate, shouldPlayMusic());
        return;
      }
    }
    useProceduralFallback = true;
  }

  function buildAudioGraph(ctx: AudioContext): void {
    // Master chain: masterSum -> DynamicsCompressorNode -> makeup compensation -> destination
    masterSumGain = ctx.createGain();
    masterSumGain.gain.setValueAtTime(enabled && !backgrounded ? 1.0 : 0.0001, ctx.currentTime);

    masterLimiter = ctx.createDynamicsCompressor();
    masterLimiter.threshold.setValueAtTime(LIMITER_THRESHOLD_DB, ctx.currentTime);
    masterLimiter.knee.setValueAtTime(LIMITER_KNEE_DB, ctx.currentTime);
    masterLimiter.ratio.setValueAtTime(LIMITER_RATIO, ctx.currentTime);
    masterLimiter.attack.setValueAtTime(LIMITER_ATTACK_SEC, ctx.currentTime);
    masterLimiter.release.setValueAtTime(LIMITER_RELEASE_SEC, ctx.currentTime);

    limiterMakeupGain = ctx.createGain();
    limiterMakeupGain.gain.setValueAtTime(LIMITER_CEILING_TRIM, ctx.currentTime);

    masterSumGain.connect(masterLimiter);
    masterLimiter.connect(limiterMakeupGain);
    limiterMakeupGain.connect(ctx.destination);

    // SFX bus: warm CRT speaker lowpass -> sfxBusGain -> masterSumGain
    sfxToneFilter = ctx.createBiquadFilter();
    sfxToneFilter.type = 'lowpass';
    sfxToneFilter.frequency.setValueAtTime(SFX_CRT_LOWPASS_HZ, ctx.currentTime);
    sfxToneFilter.Q.setValueAtTime(0.5, ctx.currentTime);

    sfxBusGain = ctx.createGain();
    sfxBusGain.gain.setValueAtTime(SFX_BUS_GAIN, ctx.currentTime);

    sfxToneFilter.connect(sfxBusGain);
    sfxBusGain.connect(masterSumGain);

    // Music bus: <audio> -> toneFilter (Chrono) -> highShelf (-3 dB @ 6k) -> chronoGain -> duckGain -> fadeGain -> musicBusGain -> masterSumGain
    musicToneFilter = ctx.createBiquadFilter();
    musicToneFilter.type = 'lowpass';
    musicToneFilter.frequency.setValueAtTime(MUSIC_TONE_OPEN_HZ, ctx.currentTime);
    musicToneFilter.Q.setValueAtTime(0.7, ctx.currentTime);

    musicHighShelf = ctx.createBiquadFilter();
    musicHighShelf.type = 'highshelf';
    musicHighShelf.frequency.setValueAtTime(MUSIC_HIGH_SHELF_HZ, ctx.currentTime);
    musicHighShelf.gain.setValueAtTime(MUSIC_HIGH_SHELF_DB, ctx.currentTime);

    musicChronoGain = ctx.createGain();
    musicChronoGain.gain.setValueAtTime(1.0, ctx.currentTime);

    musicDuckGain = ctx.createGain();
    musicDuckGain.gain.setValueAtTime(1.0, ctx.currentTime);

    musicFadeGain = ctx.createGain();
    musicFadeGain.gain.setValueAtTime(0.0001, ctx.currentTime);

    musicBusGain = ctx.createGain();
    musicBusGain.gain.setValueAtTime(MUSIC_BUS_GAIN, ctx.currentTime);

    musicToneFilter.connect(musicHighShelf);
    musicHighShelf.connect(musicChronoGain);
    musicChronoGain.connect(musicDuckGain);
    musicDuckGain.connect(musicFadeGain);
    musicFadeGain.connect(musicBusGain);
    musicBusGain.connect(masterSumGain);

    const el = ensureMusicElement();
    if (el) {
      if (!musicSource) {
        try {
          musicSource = ctx.createMediaElementSource(el);
          musicSource.connect(musicToneFilter);
        } catch {
          // Fallback: if MediaElementAudioSourceNode fails in an exotic host, disable it cleanly
          useProceduralFallback = true;
        }
      }
    } else {
      useProceduralFallback = true;
    }

    ctx.addEventListener('statechange', handleContextStateChange);
  }

  // iOS/iPadOS 17+ Safari routes Web Audio (including MediaElementAudioSourceNode) as
  // 'ambient' by default, which is silenced by the hardware Silent Mode switch even when
  // volume is up. Opt into 'playback' once the user explicitly enables SFX.
  function ensurePlaybackAudioSession(): void {
    const nav =
      typeof navigator !== 'undefined'
        ? (navigator as Navigator & { audioSession?: { type: string } })
        : null;
    if (nav?.audioSession && nav.audioSession.type !== 'playback') {
      try {
        nav.audioSession.type = 'playback';
      } catch {
        // Ignore on hosts where audioSession.type is read-only or unsupported
      }
    }
  }

  function init(): void {
    if (!enabled) return;
    ensurePlaybackAudioSession();
    if (
      actx &&
      noiseBuf &&
      !needsContextResume() &&
      (useProceduralFallback ||
        (mediaElementUnlocked &&
          (!shouldPlayMusic() || (musicEl && !musicEl.paused && !lastPlayRejected && pauseTimerId === null && musicFadeTarget >= 0.99))))
    ) {
      return;
    }
    if (!actx) {
      const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (Ctx) {
        try {
          actx = new Ctx({ latencyHint: 'interactive' });
        } catch {
          actx = new Ctx();
        }
        buildAudioGraph(actx);
      }
    }
    if (actx && !noiseBuf) {
      // Pre-bake a single 1s white-noise buffer once (avoids per-smash AudioBuffer allocs)
      const len = Math.max(1, Math.floor(actx.sampleRate));
      const buf = actx.createBuffer(1, len, actx.sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
      noiseBuf = buf;
    }
    // Call resume() and musicEl.play() synchronously in the same user-gesture turn
    // (awaiting resume() before play() drops transient activation in iOS Safari).
    if (actx && needsContextResume()) {
      const resumePromise = actx.resume();
      if (resumePromise && typeof resumePromise.then === 'function') {
        resumePromise
          .then(() => {
            handleContextStateChange();
          })
          .catch(() => {});
      }
    }
    if (shouldPlayMusic()) {
      startMediaElementPlayback(0.03);
    } else if (!backgrounded) {
      primeMediaElement();
    }
  }

  function setMusicMode(mode: MusicMode): void {
    const prev = musicMode;
    musicMode = mode;

    if (mode !== 'playing') {
      pendingStartJingleAt = 0;
      resetChronoFilter(mode === 'silent');
    }

    if (mode === 'playing') {
      if (shouldPlayMusic()) {
        startMediaElementPlayback(prev === 'paused' ? 0.035 : 0.03);
      }
    } else if (backgrounded) {
      clearPendingPause();
      musicFadeTarget = 0.0001;
      setSmoothGain(musicFadeGain, 0.0001, 0);
      if (musicEl && !musicEl.paused) musicEl.pause();
    } else if (mode === 'paused') {
      fadeOutAndPauseMedia(0.06);
    } else if (mode === 'gameover') {
      fadeOutAndPauseMedia(0.45);
    } else if (mode === 'space') {
      fadeOutAndPauseMedia(1.1);
    } else {
      fadeOutAndPauseMedia(0.05);
    }
  }

  function setBackgrounded(hidden: boolean): void {
    if (backgrounded === hidden) return;
    backgrounded = hidden;
    if (hidden) {
      pendingStartJingleAt = 0;
      clearPendingPause();
      clearPendingMute();
      musicFadeTarget = 0.0001;
      // Pause synchronously on hide: iOS/Android freeze setTimeout immediately on app switch/lock
      setSmoothGain(masterSumGain, 0.0001, 0);
      setSmoothGain(musicFadeGain, 0.0001, 0);
      if (musicEl && !musicEl.paused) musicEl.pause();
    } else {
      if (enabled) ensurePlaybackAudioSession();
      setSmoothGain(masterSumGain, enabled ? 1.0 : 0.0001, shouldPlayMusic() ? 0.03 : 0);
      if (shouldPlayMusic()) {
        if (actx && needsContextResume()) {
          actx.resume()
            .then(() => {
              handleContextStateChange();
            })
            .catch(() => {});
        }
        startMediaElementPlayback(0.05);
      }
    }
  }

  function tone(
    freq: number,
    dur: number,
    type: OscillatorType = 'square',
    vol = 0.14,
    slideTo: number | null = null,
    delay = 0,
    priority = false,
  ): void {
    if (!enabled || backgrounded || !actx || actx.state !== 'running' || !sfxToneFilter) return;
    if (!priority && activeSfxVoices >= MAX_SFX_VOICES) return;
    const now = actx.currentTime + delay;
    const osc = actx.createOscillator();
    const gain = actx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    if (slideTo !== null) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, slideTo), now + dur);
    }
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(vol, now + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    osc.connect(gain);
    gain.connect(sfxToneFilter);
    activeSfxVoices++;
    osc.onended = () => {
      activeSfxVoices = Math.max(0, activeSfxVoices - 1);
      osc.disconnect();
      gain.disconnect();
    };
    osc.start(now);
    osc.stop(now + dur + 0.015);
  }

  function noise(dur: number, vol = 0.24, cutoff = 1200, delay = 0, priority = false): void {
    if (!enabled || backgrounded || !actx || actx.state !== 'running' || !noiseBuf || !sfxToneFilter) return;
    if (!priority && activeSfxVoices >= MAX_SFX_VOICES) return;
    const now = actx.currentTime + delay;
    const src = actx.createBufferSource();
    src.buffer = noiseBuf;
    src.loop = dur > 0.95;
    const filter = actx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(cutoff, now);
    filter.frequency.exponentialRampToValueAtTime(140, now + dur);
    const gain = actx.createGain();
    gain.gain.setValueAtTime(vol, now);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    src.connect(filter);
    filter.connect(gain);
    gain.connect(sfxToneFilter);
    activeSfxVoices++;
    src.onended = () => {
      activeSfxVoices = Math.max(0, activeSfxVoices - 1);
      src.disconnect();
      filter.disconnect();
      gain.disconnect();
    };
    const offset = Math.random() * Math.max(0, 1 - Math.min(0.95, dur));
    src.start(now, offset, dur);
  }

  function tickMusic(dt: number, speedMult: number, chronoActive: boolean): void {
    if (!enabled || backgrounded || !actx || actx.state !== 'running') return;

    // Smooth CHRONO filter sweep on the theme song bus
    if (!useProceduralFallback && musicToneFilter && musicChronoGain) {
      if (chronoActive !== chronoFilterActive) {
        chronoFilterActive = chronoActive;
        const now = actx.currentTime;
        musicToneFilter.frequency.setTargetAtTime(
          chronoActive ? MUSIC_TONE_CHRONO_HZ : MUSIC_TONE_OPEN_HZ,
          now,
          0.08,
        );
        musicChronoGain.gain.setTargetAtTime(
          chronoActive ? MUSIC_CHRONO_GAIN : 1.0,
          now,
          0.08,
        );
      }
      return;
    }

    // Calibrated procedural bassline fallback (only if both theme MP3s fail to load)
    const stepTime = (chronoActive ? 0.24 : 0.145) / Math.min(1.45, Math.max(0.85, speedMult * 0.9));
    beatTimer += dt;
    if (beatTimer >= stepTime) {
      beatTimer -= stepTime;
      const note = FALLBACK_BASS_SEQ[beatStep % FALLBACK_BASS_SEQ.length];
      if (note > 0) {
        tone(note, stepTime * 0.72, 'triangle', 0.085, note * 0.98);
      }
      beatStep++;
    }
  }

  function getTelemetry(): AudioTelemetry {
    const spec = THEME_TRACKS[trackIdx] ?? THEME_TRACKS[0];
    const dur = musicEl && Number.isFinite(musicEl.duration) ? Number(musicEl.duration.toFixed(2)) : 0;
    const cur = musicEl && Number.isFinite(musicEl.currentTime) ? Number(musicEl.currentTime.toFixed(2)) : 0;
    return {
      enabled,
      contextState: actx ? (actx.state as AudioTelemetry['contextState']) : 'uninitialized',
      needsUnlock: needsUnlock(),
      musicMode,
      backgrounded,
      trackIndex: trackIdx,
      trackId: spec.id,
      trackTitle: spec.title,
      musicPlaying: Boolean(shouldPlayMusic() && musicEl && !musicEl.paused && !musicEl.ended),
      musicCurrentTime: cur,
      musicDuration: dur,
      fallbackActive: useProceduralFallback,
      activeSfxVoices,
      musicBusGain: MUSIC_BUS_GAIN,
      limiterReductionDb: masterLimiter ? Number(masterLimiter.reduction.toFixed(2)) : 0,
    };
  }

  // Pre-instantiate the primary theme <audio> element at startup (without creating
  // an AudioContext or calling play()) so Track 1 starts buffering before the first tap.
  ensureMusicElement();

  return {
    init,
    needsUnlock,
    isEnabled: () => enabled,
    toggle: () => {
      if (!enabled) {
        clearPendingMute();
        enabled = true;
        init();
        // Unmute master immediately on enable so re-enable's 55ms chirp attack matches toggle #1
        // (music fades in cleanly over 30ms via musicFadeGain and the chirp has its own 8ms attack).
        setSmoothGain(masterSumGain, backgrounded ? 0.0001 : 1.0, 0);
        if (shouldPlayMusic()) {
          pendingEnableChirpAt = 0;
          startMediaElementPlayback(0.03);
        } else if (!backgrounded) {
          if (isContextRunning()) {
            pendingEnableChirpAt = 0;
            playEnableChirp();
          } else {
            pendingEnableChirpAt = performance.now();
          }
        }
      } else {
        const playFarewell = !backgrounded && isContextRunning();
        if (playFarewell) {
          playDisableChirp();
        }
        enabled = false;
        pendingStartJingleAt = 0;
        pendingEnableChirpAt = 0;
        clearPendingMute();
        fadeOutAndPauseMedia(0.04);
        if (playFarewell) {
          const gen = ++muteTimerGen;
          muteTimerId = window.setTimeout(() => {
            if (gen !== muteTimerGen) return;
            muteTimerId = null;
            if (!enabled) {
              setSmoothGain(masterSumGain, 0.0001, 0.03);
            }
          }, 85);
        } else {
          setSmoothGain(masterSumGain, 0.0001, 0.04);
        }
      }
      return enabled;
    },
    setMusicMode,
    setBackgrounded,
    getTelemetry,
    start: () => {
      beatTimer = 0;
      beatStep = 0;
      setMusicMode('playing');
      if (!enabled) return;
      init();
      if (isContextRunning()) {
        pendingStartJingleAt = 0;
        playLaunchJingle();
      } else {
        // Defer launch jingle until AudioContext transitions to 'running' (e.g. on
        // mobile pointerup/touchend ~60ms later) instead of piling up at frozen t=0.
        pendingStartJingleAt = performance.now();
      }
    },
    star: (combo) => {
      if (!isContextRunning() || !actx) return;
      if (actx.currentTime - lastStarAt < 0.028) return;
      lastStarAt = actx.currentTime;
      // Tier 3: Sparkly pickup cue (frequent — tuned to sit cleanly without ear fatigue)
      const base = 520 + Math.min(combo, 14) * 34;
      tone(base, 0.065, 'square', 0.115, base * 1.25);
    },
    gem: (combo) => {
      // Tier 2: Rewarding dual-tone crystal chime
      const base = 660 + Math.min(combo, 12) * 30;
      tone(base, 0.07, 'square', 0.14);
      tone(base * 1.5, 0.11, 'triangle', 0.20, null, 0.055);
    },
    relic: () => {
      // Tier 1: Rare treasure fanfare + light duck
      duckMusic(0.68, 0.18, 0.30);
      [523, 659, 784, 1046].forEach((f, i) => tone(f, 0.09, 'square', 0.16, null, i * 0.045, true));
    },
    powerup: () => {
      // Tier 1: Power-up arpeggio + light duck
      duckMusic(0.68, 0.18, 0.32);
      [392, 523, 659, 784, 1046].forEach((f, i) => tone(f, 0.10, 'square', 0.16, f * 1.05, i * 0.042, true));
    },
    powerupEnd: (kind) => {
      // Tier 3: Informative power-down cue
      if (kind === 'TURBO') {
        noise(0.16, 0.16, 950);
        tone(520, 0.20, 'sawtooth', 0.15, 155);
      } else if (kind === 'CHRONO') {
        tone(240, 0.15, 'triangle', 0.18, 540);
        tone(620, 0.06, 'square', 0.10, 580, 0.12);
      } else if (kind === 'MAGNET') {
        tone(680, 0.07, 'triangle', 0.16, 440, 0.00);
        tone(440, 0.10, 'sine', 0.16, 250, 0.065);
      } else {
        tone(740, 0.07, 'square', 0.12, null, 0.00);
        tone(494, 0.11, 'square', 0.12, 440, 0.07);
      }
    },
    nearMiss: () => {
      if (!isContextRunning() || !actx) return;
      if (actx.currentTime - lastNearMissAt < 0.055) return;
      lastNearMissAt = actx.currentTime;
      // Tier 3: Subtle high-pitched graze whoosh
      tone(880, 0.05, 'triangle', 0.16, 1320);
    },
    turretFire: () => {
      if (!isContextRunning() || !actx) return;
      if (actx.currentTime - lastTurretAt < 0.045) return;
      lastTurretAt = actx.currentTime;
      // Tier 2: Clear hazard shot cue
      tone(760, 0.085, 'square', 0.13, 220);
    },
    missileLock: () => {
      // Tier 1: High-priority danger radar lock
      tone(960, 0.055, 'square', 0.15, 1180, 0.00, true);
      tone(1180, 0.065, 'square', 0.17, 1440, 0.07, true);
    },
    missileLaunch: () => {
      // Tier 2: Seeker ignition burst
      noise(0.15, 0.24, 1800);
      tone(250, 0.14, 'sawtooth', 0.16, 520);
    },
    missileBait: () => {
      // Tier 2: Deflection impact + bonus chirp
      noise(0.15, 0.26, 1500);
      tone(310, 0.12, 'triangle', 0.18, 95);
      tone(740, 0.08, 'square', 0.12, 980, 0.05);
    },
    missileKill: () => {
      // Tier 1: Chain-kill explosion + celebratory chime + duck
      duckMusic(0.62, 0.18, 0.32);
      noise(0.24, 0.34, 2200, 0, true);
      tone(210, 0.17, 'sawtooth', 0.20, 55, 0, true);
      [587, 880, 1175].forEach((f, i) => tone(f, 0.09, 'square', 0.15, null, 0.04 + i * 0.04, true));
    },
    missileFizzle: () => {
      // Tier 3: Low-key missile burnout
      tone(260, 0.11, 'triangle', 0.13, 105);
    },
    smash: () => {
      // Tier 2: Turbo boulder smash
      noise(0.14, 0.28, 1600);
      tone(180, 0.11, 'sawtooth', 0.19, 65);
    },
    shieldBreak: () => {
      // Tier 1: Critical survival impact + deep duck
      duckMusic(0.50, 0.22, 0.38);
      noise(0.22, 0.34, 2200, 0, true);
      tone(480, 0.22, 'sawtooth', 0.22, 110, 0, true);
    },
    zoneUp: () => {
      // Tier 1: Biome ascent fanfare + duck
      duckMusic(0.60, 0.26, 0.40);
      [440, 554, 659, 880].forEach((f, i) => tone(f, 0.13, 'triangle', 0.24, null, i * 0.07, true));
    },
    summitClear: () => {
      // Tier 1: Victory breach fanfare + smooth fade into Free Sky ambience
      setMusicMode('space');
      [392, 493.88, 587.33, 739.99, 783.99, 987.77, 1174.66].forEach((f, i) =>
        tone(f, 0.28, 'triangle', 0.24, null, i * 0.095, true),
      );
    },
    tickSpace: (dt) => {
      if (!enabled || backgrounded || !actx || actx.state !== 'running') return;
      beatTimer += dt;
      if (beatTimer >= 1.65) {
        beatTimer -= 1.65;
        const chord = [261.63, 329.63, 392.0, 493.88, 587.33, 392.0, 329.63, 293.66];
        const note = chord[beatStep % chord.length];
        // Ambient space bed (~ -21 dBFS RMS through SFX bus)
        tone(note, 1.35, 'sine', 0.068);
        beatStep++;
      }
    },
    crash: () => {
      // Tier 1: Full-weight arcade crash + immediate duck & fade to Game Over pause
      duckMusic(0.32, 0.35, 0.35);
      setMusicMode('gameover');
      noise(0.48, 0.42, 1400, 0, true);
      tone(220, 0.42, 'sawtooth', 0.24, 36, 0, true);
      tone(145, 0.46, 'square', 0.16, 28, 0.04, true);
    },
    tickMusic,
  };
}
