import { describe, expect, it } from 'vitest';
import { GIG_FEE_MAX, GIG_FEE_MIN, makeGig } from './gig';

const shops = [
  { id: 'a', name: '阿婆酸嘢', x: -7.5, z: -140, broken: false },
  { id: 'b', name: '中山粉饺', x: -7.5, z: -60, broken: false },
  { id: 'c', name: '横州茉莉', x: 7.5, z: 0, broken: false },
  { id: 'd', name: '荣记烧烤', x: 7.5, z: 60, broken: false },
  { id: 'e', name: '复记老友粉', x: -7.5, z: 140, broken: false },
  { id: 'f', name: '烂咗嘅铺', x: 7.5, z: 100, broken: true },
];

describe('makeGig', () => {
  it('sends the order to the far end of the street', () => {
    const gig = makeGig(shops, 'c', 0)!;
    expect(gig).not.toBeNull();
    expect(gig.pickupId).toBe('c');
    expect(gig.dropoffId).not.toBe('c');
    // From the middle of the street, the drop-off has to be a real walk.
    const drop = shops.find((s) => s.id === gig.dropoffId)!;
    expect(Math.abs(drop.z - 0)).toBeGreaterThan(100);
  });

  it('never uses a smashed shop, as pickup or as drop-off', () => {
    expect(makeGig(shops, 'f', 0)).toBeNull();
    for (let seed = 0; seed < 6; seed++) {
      const gig = makeGig(shops, 'a', seed)!;
      expect(gig.dropoffId).not.toBe('f');
    }
  });

  it('pays between the floor and the cap, and more for a longer walk', () => {
    for (let seed = 0; seed < 6; seed++) {
      const gig = makeGig(shops, 'a', seed)!;
      expect(gig.fee).toBeGreaterThanOrEqual(GIG_FEE_MIN);
      expect(gig.fee).toBeLessThanOrEqual(GIG_FEE_MAX);
    }
    const short = makeGig(shops, 'b', 0)!;
    const long = makeGig(shops, 'a', 0)!;
    expect(long.fee).toBeGreaterThanOrEqual(short.fee);
  });

  it('gives a different road for a different seed', () => {
    const ids = new Set<string>();
    for (let seed = 0; seed < 6; seed++) ids.add(makeGig(shops, 'c', seed)!.dropoffId);
    expect(ids.size).toBeGreaterThan(1);
  });

  it('is deterministic for a seed', () => {
    expect(makeGig(shops, 'b', 3)).toEqual(makeGig(shops, 'b', 3));
  });

  it('copes with a street where everything but one shop is wrecked', () => {
    const wrecked = shops.map((s) => ({ ...s, broken: s.id !== 'a' && s.id !== 'b' }));
    const gig = makeGig(wrecked, 'a', 0)!;
    expect(gig.dropoffId).toBe('b');
    expect(makeGig(wrecked.map((s) => ({ ...s, broken: s.id !== 'a' })), 'a', 0)).toBeNull();
  });
});
