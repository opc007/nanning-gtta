import { describe, expect, it } from 'vitest';
import { RADAR_METRES, RADAR_SIZE, clampToRim, radarFrame, radarPoint } from './NnMinimap';

describe('radarFrame', () => {
  it('puts the player in the middle and scales metres to pixels', () => {
    const f = radarFrame(12, -30, 0);
    expect(f.cx).toBe(RADAR_SIZE / 2);
    expect(f.cy).toBe(RADAR_SIZE / 2);
    expect(f.scale).toBeCloseTo(RADAR_SIZE / 2 / RADAR_METRES, 6);
  });

  it('faces +X at heading 0, with the right hand on +Z', () => {
    const f = radarFrame(0, 0, 0);
    expect(f.fx).toBeCloseTo(1, 6);
    expect(f.fz).toBeCloseTo(0, 6);
    // The game points characters along their local +X, so right is +Z.
    expect(f.rx).toBeCloseTo(0, 6);
    expect(f.rz).toBeCloseTo(1, 6);
  });

  it('keeps forward and right perpendicular for any heading', () => {
    for (let i = 0; i < 12; i++) {
      const h = (i / 12) * Math.PI * 2;
      const f = radarFrame(0, 0, h);
      expect(f.fx * f.rx + f.fz * f.rz).toBeCloseTo(0, 6);
      expect(Math.hypot(f.fx, f.fz)).toBeCloseTo(1, 6);
      expect(Math.hypot(f.rx, f.rz)).toBeCloseTo(1, 6);
    }
  });
});

describe('radarPoint', () => {
  it('draws a point ahead above the centre and one to the right to the right', () => {
    const f = radarFrame(0, 0, 0);
    const ahead = radarPoint(f, 10, 0);
    expect(ahead.ahead).toBeCloseTo(10, 6);
    expect(ahead.side).toBeCloseTo(0, 6);
    expect(ahead.x).toBeCloseTo(RADAR_SIZE / 2, 6);
    expect(ahead.y).toBeCloseTo(RADAR_SIZE / 2 - 10 * f.scale, 6);

    const right = radarPoint(f, 0, 10);
    expect(right.side).toBeCloseTo(10, 6);
    expect(right.x).toBeCloseTo(RADAR_SIZE / 2 + 10 * f.scale, 6);
    expect(right.y).toBeCloseTo(RADAR_SIZE / 2, 6);
  });

  it('measures the true distance, and knows when something is behind you', () => {
    const f = radarFrame(0, 0, 0);
    const behind = radarPoint(f, -7, 0);
    expect(behind.ahead).toBeCloseTo(-7, 6);
    expect(behind.dist).toBeCloseTo(7, 6);
  });

  it('rotates the world with the heading', () => {
    // Facing -Z (heading +90°): a point at -Z is ahead of the player.
    const f = radarFrame(0, 0, Math.PI / 2);
    const p = radarPoint(f, 0, -10);
    expect(p.ahead).toBeCloseTo(10, 6);
    expect(p.y).toBeLessThan(RADAR_SIZE / 2);
    // Facing -Z, the right hand is +X.
    const side = radarPoint(f, 10, 0);
    expect(side.side).toBeCloseTo(10, 6);
  });
});

describe('clampToRim', () => {
  it('pulls a far waypoint back onto the rim, keeping its bearing', () => {
    const f = radarFrame(0, 0, 0);
    const far = radarPoint(f, 400, 0);
    const rim = clampToRim(far, RADAR_SIZE / 2 - 8);
    const dist = Math.hypot(rim.x - RADAR_SIZE / 2, rim.y - RADAR_SIZE / 2);
    expect(dist).toBeCloseTo(RADAR_SIZE / 2 - 8, 4);
    // Straight ahead in world space → straight up on the radar.
    expect(rim.angle).toBeCloseTo(-Math.PI / 2, 4);
  });

  it('leaves a point inside the radar alone', () => {
    const f = radarFrame(0, 0, 0);
    const near = radarPoint(f, 5, 0);
    const rim = clampToRim(near, RADAR_SIZE / 2 - 8);
    expect(rim.x).toBeCloseTo(near.x, 6);
    expect(rim.y).toBeCloseTo(near.y, 6);
  });
});