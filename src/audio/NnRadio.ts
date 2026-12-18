import {
  NANNING_CHANNELS,
  degreeToMidi,
  midiToFreq,
  noteAt,
  stepDuration,
  type RadioChannel,
} from './NnRadioModel';

/**
 * 邕州电台 — a radio station made of oscillators. No audio files.
 *
 * Three channels, each a pentatonic scale played by a small synth voice:
 * a plucked 古筝-ish lead, a sine bass, a hi-hat tick and a slow pad. The
 * patterns live in `NnRadioModel` as data; this file is only the sound.
 *
 * The context is created on the first key press (autoplay policy), and
 * everything is wrapped so a browser without Web Audio simply has no radio
 * instead of a broken game.
 */
const MASTER = 0.32;
const LOOKAHEAD = 0.3; // seconds of music scheduled ahead of the clock
const TICK_MS = 30;

export class NnRadio {
  private ctx?: AudioContext;
  private master?: GainNode;
  private noise?: AudioBuffer;
  private timer?: ReturnType<typeof setInterval>;
  private step = 0;
  private nextTime = 0;
  /** Channel index. -1 means off. */
  private index = -1;
  private masterVolume = 0.8;
  private failed = false;
  /** How many times the station has been cycled. Read by the debug handle. */
  cycles = 0;

  constructor() {
    // The audio context has to be created inside a real user gesture, or the
    // browser leaves it suspended and the station is silent. The game loop
    // reads the key press a frame later, which is no longer inside the
    // gesture, so the context is primed from the event itself.
    const prime = (): void => {
      this.ensureContext();
      void this.ctx?.resume();
      window.removeEventListener('keydown', prime);
      window.removeEventListener('pointerdown', prime);
    };
    window.addEventListener('keydown', prime);
    window.addEventListener('pointerdown', prime);
  }

  /** The audio context state, for the debug handle. */
  get contextState(): string {
    return this.ctx?.state ?? 'none';
  }

  get isOn(): boolean {
    return this.index >= 0;
  }

  get channel(): RadioChannel | null {
    return this.index >= 0 ? NANNING_CHANNELS[this.index] : null;
  }

  /** Master volume (0..1) from the options menu. */
  setMasterVolume(v: number): void {
    this.masterVolume = Math.max(0, Math.min(1, v));
    if (this.master) this.master.gain.value = MASTER * this.masterVolume;
  }

  /** What the HUD shows. */
  label(): string {
    const ch = this.channel;
    return ch ? `📻 邕州电台 · ${ch.name}` : '📻 OFF';
  }

  /**
   * Cycle the station: off → 南宁民歌 → 骑楼老歌 → 夜市鼓点 → off.
   *
   * One key, and the state is always visible in the HUD, so the player never
   * has to remember what they pressed.
   */
  cycle(): void {
    this.cycles += 1;
    if (this.index >= NANNING_CHANNELS.length - 1) {
      this.stop();
      return;
    }
    this.index += 1;
    this.start();
  }

  /** Create the context if it is not there yet. Never throws. */
  private ensureContext(): void {
    if (this.ctx || this.failed) return;
    try {
      const Ctor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) {
        this.failed = true;
        return;
      }
      this.ctx = new Ctor();
      this.master = this.ctx.createGain();
      this.master.gain.value = 0;
      this.master.connect(this.ctx.destination);
      this.noise = this.makeNoise();
    } catch {
      this.failed = true;
    }
  }

  private start(): void {
    if (this.failed) return;
    this.ensureContext();
    const ctx = this.ctx;
    const master = this.master;
    if (!ctx || !master) return;
    try {
      void ctx.resume();
      this.nextTime = ctx.currentTime + 0.08;
      this.step = 0;
      // Fade in rather than slam on.
      master.gain.cancelScheduledValues(ctx.currentTime);
      master.gain.setValueAtTime(0.0001, ctx.currentTime);
      master.gain.linearRampToValueAtTime(MASTER * this.masterVolume, ctx.currentTime + 0.7);
      if (this.timer === undefined) {
        this.timer = setInterval(() => this.schedule(), TICK_MS);
      }
    } catch {
      this.failed = true;
    }
  }

  private stop(): void {
    this.index = -1;
    if (!this.ctx || !this.master) return;
    const now = this.ctx.currentTime;
    this.master.gain.cancelScheduledValues(now);
    this.master.gain.setValueAtTime(this.master.gain.value, now);
    this.master.gain.linearRampToValueAtTime(0.0001, now + 0.35);
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /** Schedule the next slice of the bar. */
  private schedule(): void {
    const ctx = this.ctx;
    const ch = this.channel;
    if (!ctx || !ch) return;
    try {
      const dur = stepDuration(ch);
      while (this.nextTime < ctx.currentTime + LOOKAHEAD) {
        this.playStep(ch, this.step, this.nextTime);
        this.nextTime += dur;
        this.step = (this.step + 1) % 16;
      }
    } catch {
      this.failed = true;
    }
  }

  private playStep(ch: RadioChannel, step: number, at: number): void {
    const melody = noteAt(ch.melody, step);
    if (melody !== null) this.pluck(degreeToMidi(ch, melody), at, 0.9);

    const bass = noteAt(ch.bass, step);
    if (bass !== null) this.bass(degreeToMidi(ch, bass) - 12, at);

    if (ch.hat.includes(step)) this.hat(at);

    if (ch.padOnBar && step === 0) {
      // A soft third above the root, held for the bar.
      this.pad(degreeToMidi(ch, 0), degreeToMidi(ch, 2), at);
    }
  }

  /** The plucked lead: a triangle with a bright sine on top, plucked fast. */
  private pluck(midi: number, at: number, level: number): void {
    const ctx = this.ctx!;
    const freq = midiToFreq(midi);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(0.22 * level, at + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.85);

    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(3600, at);
    lp.frequency.exponentialRampToValueAtTime(900, at + 0.6);
    lp.Q.value = 0.7;

    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.value = freq;
    const shimmer = ctx.createOscillator();
    shimmer.type = 'sine';
    shimmer.frequency.value = freq * 2;
    const shimmerGain = ctx.createGain();
    shimmerGain.gain.value = 0.28;

    osc.connect(gain);
    shimmer.connect(shimmerGain);
    shimmerGain.connect(gain);
    gain.connect(lp);
    lp.connect(this.master!);
    osc.start(at);
    shimmer.start(at);
    osc.stop(at + 0.9);
    shimmer.stop(at + 0.9);
  }

  /** The bass: a plain sine, short. */
  private bass(midi: number, at: number): void {
    const ctx = this.ctx!;
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.value = midiToFreq(midi);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(0.3, at + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.7);
    osc.connect(gain);
    gain.connect(this.master!);
    osc.start(at);
    osc.stop(at + 0.75);
  }

  /** A hi-hat tick: filtered noise, very short. */
  private hat(at: number): void {
    const ctx = this.ctx!;
    if (!this.noise) return;
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 7200;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(0.08, at + 0.004);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.06);
    src.connect(hp);
    hp.connect(gain);
    gain.connect(this.master!);
    src.start(at);
    src.stop(at + 0.08);
  }

  /** A slow two-note pad for the bar line. */
  private pad(a: number, b: number, at: number): void {
    const ctx = this.ctx!;
    const dur = (60 / 92) * 4;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.linearRampToValueAtTime(0.05, at + dur * 0.35);
    gain.gain.linearRampToValueAtTime(0.0001, at + dur);
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 1100;
    for (const midi of [a, b]) {
      const osc = ctx.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.value = midiToFreq(midi);
      osc.detune.value = -5;
      osc.connect(lp);
      osc.start(at);
      osc.stop(at + dur);
    }
    lp.connect(gain);
    gain.connect(this.master!);
  }

  private makeNoise(): AudioBuffer {
    const ctx = this.ctx!;
    const len = Math.floor(ctx.sampleRate * 0.4);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    return buf;
  }
}