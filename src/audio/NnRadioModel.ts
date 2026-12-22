/**
 * 邕州电台 — the station's music, as data.
 *
 * Three channels, each one a pentatonic scale played by a small synth voice.
 * The pentatonic scale is the whole point: the same five notes read as
 * Chinese folk music instead of a computer beeping, because there is no
 * semitone clash anywhere in the scale.
 *
 * Pure data and pure arithmetic, so the patterns can be tested without an
 * audio context.
 */

/** A note on the 16-step grid of one bar. */
export interface NoteStep {
  /** 0–15, a sixteenth of a bar. */
  step: number;
  /** Which degree of the scale to play. 0 is the root, 5 is an octave up. */
  degree: number;
}

export interface RadioChannel {
  id: string;
  name: string;
  /** One line for the HUD. */
  blurb: string;
  /** Tempo, in beats per minute. */
  bpm: number;
  /** Root note, as a MIDI number (60 = middle C). */
  root: number;
  /** The scale, as semitone offsets from the root. Five notes, no clash. */
  scale: number[];
  /** The plucked voice — 古筝-ish, the melody. */
  melody: NoteStep[];
  /** The bass voice. */
  bass: NoteStep[];
  /** Steps that get a hi-hat tick. */
  hat: number[];
  /** Whether a soft pad sounds on every bar line. */
  padOnBar: boolean;
}

/** 宫调式 — the bright one. */
const GONG = [0, 2, 4, 7, 9];
/** 羽调式 — the minor one, for walking home. */
const YU = [0, 3, 5, 7, 10];
/** 商调式 — the one the night market plays. */
const SHANG = [0, 2, 5, 7, 10];

/**
 * The three channels.
 *
 * The patterns are written by hand rather than generated: a random walk
 * sounds like a wind-up toy, and the difference between "街边音乐" and
 * "测试音" is entirely in which notes are missing.
 */
export const NANNING_CHANNELS: RadioChannel[] = [
  {
    id: 'mincou',
    name: '南宁民歌',
    blurb: '慢，慢慢嘅，五声音阶',
    bpm: 74,
    root: 60,
    scale: GONG,
    melody: [
      { step: 0, degree: 0 },
      { step: 3, degree: 2 },
      { step: 6, degree: 4 },
      { step: 8, degree: 3 },
      { step: 11, degree: 2 },
      { step: 14, degree: 0 },
    ],
    bass: [
      { step: 0, degree: 0 },
      { step: 8, degree: 0 },
    ],
    hat: [],
    padOnBar: true,
  },
  {
    id: 'qilou',
    name: '骑楼老歌',
    blurb: '快啲，骑楼底下嘅拍子',
    bpm: 92,
    root: 62,
    scale: YU,
    melody: [
      { step: 0, degree: 0 },
      { step: 2, degree: 1 },
      { step: 4, degree: 2 },
      { step: 6, degree: 4 },
      { step: 7, degree: 3 },
      { step: 10, degree: 2 },
      { step: 12, degree: 1 },
      { step: 14, degree: 0 },
    ],
    bass: [
      { step: 0, degree: 0 },
      { step: 4, degree: 0 },
      { step: 8, degree: 1 },
      { step: 12, degree: 0 },
    ],
    hat: [4, 12],
    padOnBar: true,
  },
  {
    id: 'yeshi',
    name: '夜市鼓点',
    blurb: '夜市开档，鼓一齐埋',
    bpm: 104,
    root: 64,
    scale: SHANG,
    melody: [
      { step: 0, degree: 2 },
      { step: 2, degree: 4 },
      { step: 3, degree: 3 },
      { step: 6, degree: 5 },
      { step: 8, degree: 4 },
      { step: 10, degree: 2 },
      { step: 11, degree: 1 },
      { step: 14, degree: 3 },
    ],
    bass: [
      { step: 0, degree: 0 },
      { step: 3, degree: 0 },
      { step: 6, degree: 0 },
      { step: 8, degree: 0 },
      { step: 11, degree: 0 },
      { step: 14, degree: 0 },
    ],
    hat: [2, 6, 10, 14],
    padOnBar: false,
  },
];

/** The MIDI note a scale degree sounds. Degrees past the top wrap an octave. */
export function degreeToMidi(channel: RadioChannel, degree: number): number {
  const n = channel.scale.length;
  const octave = Math.floor(degree / n);
  const index = ((degree % n) + n) % n;
  return channel.root + channel.scale[index] + octave * 12;
}

/** MIDI note → frequency in Hz. */
export function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/** How long one sixteenth of a bar lasts, in seconds. */
export function stepDuration(channel: RadioChannel): number {
  return 60 / channel.bpm / 4;
}

/** The note a step of a pattern plays, or null when the step is silent. */
export function noteAt(pattern: NoteStep[], step: number): number | null {
  for (const n of pattern) if (n.step === step) return n.degree;
  return null;
}