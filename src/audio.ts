// =============================================================================
// PROCEDURAL 8-BIT WEB AUDIO SYNTHESIZER
// =============================================================================

export interface AudioEngineApi {
  init(): void;
  isEnabled(): boolean;
  toggle(): boolean;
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

const BASS_SEQ = [110, 0, 110, 130.8, 146.8, 0, 164.8, 130.8, 98, 0, 98, 110, 130.8, 0, 146.8, 164.8];

export function createAudioEngine(): AudioEngineApi {
  let actx: AudioContext | null = null;
  let noiseBuf: AudioBuffer | null = null;
  let enabled = true;
  let beatTimer = 0;
  let beatStep = 0;

  function init(): void {
    if (!actx) {
      const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (Ctx) actx = new Ctx();
    }
    if (actx && !noiseBuf) {
      // Pre-bake a single 1s white-noise buffer once (avoids per-smash AudioBuffer allocs)
      const len = Math.max(1, Math.floor(actx.sampleRate));
      const buf = actx.createBuffer(1, len, actx.sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
      noiseBuf = buf;
    }
    if (actx && actx.state === 'suspended') {
      actx.resume().catch(() => {});
    }
  }

  function tone(
    freq: number,
    dur: number,
    type: OscillatorType = 'square',
    vol = 0.08,
    slideTo: number | null = null,
    delay = 0,
  ): void {
    if (!enabled || !actx) return;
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
    gain.connect(actx.destination);
    osc.start(now);
    osc.stop(now + dur + 0.015);
  }

  function noise(dur: number, vol = 0.12, cutoff = 1200, delay = 0): void {
    if (!enabled || !actx || !noiseBuf) return;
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
    gain.connect(actx.destination);
    const offset = Math.random() * Math.max(0, 1 - Math.min(0.95, dur));
    src.start(now, offset, dur);
  }

  function tickMusic(dt: number, speedMult: number, chronoActive: boolean): void {
    if (!enabled || !actx || actx.state !== 'running') return;
    const stepTime = (chronoActive ? 0.24 : 0.145) / Math.min(1.45, Math.max(0.85, speedMult * 0.9));
    beatTimer += dt;
    if (beatTimer >= stepTime) {
      beatTimer -= stepTime;
      const note = BASS_SEQ[beatStep % BASS_SEQ.length];
      if (note > 0) {
        tone(note, stepTime * 0.72, 'triangle', 0.032, note * 0.98);
      }
      beatStep++;
    }
  }

  return {
    init,
    isEnabled: () => enabled,
    toggle: () => {
      enabled = !enabled;
      if (enabled) init();
      return enabled;
    },
    start: () => {
      init();
      beatTimer = 0;
      beatStep = 0;
      tone(330, 0.08, 'square', 0.07, null, 0.00);
      tone(440, 0.08, 'square', 0.07, null, 0.07);
      tone(554, 0.08, 'square', 0.07, null, 0.14);
      tone(659, 0.18, 'square', 0.08, null, 0.21);
    },
    star: (combo) => {
      const base = 520 + Math.min(combo, 14) * 34;
      tone(base, 0.065, 'square', 0.055, base * 1.25);
    },
    gem: (combo) => {
      const base = 660 + Math.min(combo, 12) * 30;
      tone(base, 0.07, 'square', 0.065);
      tone(base * 1.5, 0.11, 'triangle', 0.075, null, 0.055);
    },
    relic: () => {
      [523, 659, 784, 1046].forEach((f, i) => tone(f, 0.09, 'square', 0.065, null, i * 0.045));
    },
    powerup: () => {
      [392, 523, 659, 784, 1046].forEach((f, i) => tone(f, 0.10, 'square', 0.07, f * 1.05, i * 0.042));
    },
    powerupEnd: (kind) => {
      if (kind === 'TURBO') {
        noise(0.16, 0.055, 950);
        tone(520, 0.20, 'sawtooth', 0.055, 155);
      } else if (kind === 'CHRONO') {
        tone(240, 0.15, 'triangle', 0.06, 540);
        tone(620, 0.06, 'square', 0.035, 580, 0.12);
      } else if (kind === 'MAGNET') {
        tone(680, 0.07, 'triangle', 0.05, 440, 0.00);
        tone(440, 0.10, 'sine', 0.05, 250, 0.065);
      } else {
        tone(740, 0.07, 'square', 0.045, null, 0.00);
        tone(494, 0.11, 'square', 0.045, 440, 0.07);
      }
    },
    nearMiss: () => {
      tone(880, 0.05, 'triangle', 0.045, 1320);
    },
    turretFire: () => {
      tone(760, 0.085, 'square', 0.05, 220);
    },
    missileLock: () => {
      tone(960, 0.05, 'square', 0.048, 1180, 0.00);
      tone(1180, 0.06, 'square', 0.052, 1440, 0.07);
    },
    missileLaunch: () => {
      noise(0.15, 0.085, 1800);
      tone(250, 0.14, 'sawtooth', 0.055, 520);
    },
    missileBait: () => {
      noise(0.15, 0.095, 1500);
      tone(310, 0.12, 'triangle', 0.06, 95);
      tone(740, 0.08, 'square', 0.045, 980, 0.05);
    },
    missileKill: () => {
      noise(0.24, 0.135, 2200);
      tone(210, 0.17, 'sawtooth', 0.075, 55);
      [587, 880, 1175].forEach((f, i) => tone(f, 0.09, 'square', 0.055, null, 0.04 + i * 0.04));
    },
    missileFizzle: () => {
      tone(260, 0.11, 'triangle', 0.035, 105);
    },
    smash: () => {
      noise(0.14, 0.11, 1600);
      tone(180, 0.11, 'sawtooth', 0.07, 65);
    },
    shieldBreak: () => {
      noise(0.22, 0.14, 2200);
      tone(480, 0.22, 'sawtooth', 0.08, 110);
    },
    zoneUp: () => {
      [440, 554, 659, 880].forEach((f, i) => tone(f, 0.13, 'triangle', 0.075, null, i * 0.07));
    },
    summitClear: () => {
      [392, 493.88, 587.33, 739.99, 783.99, 987.77, 1174.66].forEach((f, i) =>
        tone(f, 0.28, 'triangle', 0.065, null, i * 0.095),
      );
    },
    tickSpace: (dt) => {
      if (!enabled || !actx || actx.state !== 'running') return;
      beatTimer += dt;
      if (beatTimer >= 1.65) {
        beatTimer -= 1.65;
        const chord = [261.63, 329.63, 392.0, 493.88, 587.33, 392.0, 329.63, 293.66];
        const note = chord[beatStep % chord.length];
        tone(note, 1.35, 'sine', 0.022);
        beatStep++;
      }
    },
    crash: () => {
      noise(0.48, 0.18, 1400);
      tone(220, 0.42, 'sawtooth', 0.09, 36);
      tone(145, 0.46, 'square', 0.06, 28, 0.04);
    },
    tickMusic,
  };
}
