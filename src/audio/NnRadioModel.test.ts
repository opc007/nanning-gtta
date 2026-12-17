import { describe, expect, it } from 'vitest';
import {
  NANNING_CHANNELS,
  degreeToMidi,
  midiToFreq,
  noteAt,
  stepDuration,
} from './NnRadioModel';

describe('the street radio', () => {
  it('has three channels with names and blurbs', () => {
    expect(NANNING_CHANNELS).toHaveLength(3);
    for (const ch of NANNING_CHANNELS) {
      expect(ch.name.length).toBeGreaterThan(1);
      expect(ch.blurb.length).toBeGreaterThan(1);
      expect(ch.bpm).toBeGreaterThan(40);
      expect(ch.bpm).toBeLessThan(160);
    }
  });

  it('uses pentatonic scales: five notes, ascending, no semitone clash', () => {
    for (const ch of NANNING_CHANNELS) {
      expect(ch.scale).toHaveLength(5);
      for (let i = 1; i < ch.scale.length; i++) {
        expect(ch.scale[i]).toBeGreaterThan(ch.scale[i - 1]);
      }
      // A pentatonic scale has no interval of a semitone between neighbours.
      for (let i = 0; i < ch.scale.length; i++) {
        const next = ch.scale[(i + 1) % ch.scale.length];
        const gap = (next - ch.scale[i] + 12) % 12;
        expect(gap).not.toBe(1);
      }
    }
  });

  it('wraps the scale an octave up instead of running off the end', () => {
    const ch = NANNING_CHANNELS[0];
    expect(degreeToMidi(ch, 0)).toBe(ch.root);
    expect(degreeToMidi(ch, 4)).toBe(ch.root + ch.scale[4]);
    expect(degreeToMidi(ch, 5)).toBe(ch.root + 12);
    expect(degreeToMidi(ch, 7)).toBe(ch.root + 12 + ch.scale[2]);
  });

  it('turns MIDI notes into the right frequencies', () => {
    expect(midiToFreq(69)).toBeCloseTo(440, 6);
    expect(midiToFreq(60)).toBeCloseTo(261.63, 1);
    expect(midiToFreq(81)).toBeCloseTo(880, 6);
  });

  it('keeps every pattern inside the bar', () => {
    for (const ch of NANNING_CHANNELS) {
      for (const pattern of [ch.melody, ch.bass]) {
        expect(pattern.length).toBeGreaterThan(0);
        for (const n of pattern) {
          expect(n.step).toBeGreaterThanOrEqual(0);
          expect(n.step).toBeLessThan(16);
          expect(n.degree).toBeGreaterThanOrEqual(0);
        }
      }
      for (const h of ch.hat) {
        expect(h).toBeGreaterThanOrEqual(0);
        expect(h).toBeLessThan(16);
      }
    }
  });

  it('leaves gaps — a bar with no rests is a machine, not music', () => {
    for (const ch of NANNING_CHANNELS) {
      const played = new Set(ch.melody.map((n) => n.step));
      expect(played.size).toBeGreaterThanOrEqual(5);
      expect(played.size).toBeLessThan(16);
    }
  });

  it('reads a step out of a pattern, and returns null for a rest', () => {
    const ch = NANNING_CHANNELS[0];
    expect(noteAt(ch.melody, 0)).toBe(ch.melody[0].degree);
    expect(noteAt(ch.melody, 1)).toBeNull();
  });

  it('keeps a sixteenth of a bar short enough to be a beat', () => {
    for (const ch of NANNING_CHANNELS) {
      const d = stepDuration(ch);
      expect(d).toBeGreaterThan(0.08);
      expect(d).toBeLessThan(0.3);
    }
  });
});
