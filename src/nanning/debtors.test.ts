import { describe, expect, it } from 'vitest';
import { DEBTOR_NAMES, pickDebtors } from './debtors';

const shops = [
  { id: 'w-north-0', x: -7.5, z: -120, nx: 1, nz: 0 },
  { id: 'w-north-1', x: -7.5, z: -80, nx: 1, nz: 0 },
  { id: 'e-north-0', x: 7.5, z: -60, nx: -1, nz: 0 },
  { id: 'e-middle-0', x: 7.5, z: 0, nx: -1, nz: 0 },
  { id: 'e-south-0', x: 7.5, z: 90, nx: -1, nz: 0 },
  { id: 'stall-0', x: -6, z: -20, nx: 1, nz: 0 },
];

describe('pickDebtors', () => {
  it('puts the requested number of debtors on the street', () => {
    const out = pickDebtors(shops, 1945, 4);
    expect(out).toHaveLength(4);
    for (const d of out) {
      expect(d.name.length).toBeGreaterThan(0);
      expect(d.amount).toBeGreaterThan(0);
    }
  });

  it('stands them in the walking lane, not inside the arcade', () => {
    for (const d of pickDebtors(shops, 7, 5)) {
      // The carriageway is 9 m wide and the arcade starts at 4.5 m.
      expect(Math.abs(d.x)).toBeLessThan(4.5);
      expect(Math.abs(d.x)).toBeGreaterThan(0.5);
    }
  });

  it('gives each one a different name', () => {
    const out = pickDebtors(shops, 3, 6);
    const names = new Set(out.map((d) => d.name));
    expect(names.size).toBe(out.length);
    for (const n of names) expect(DEBTOR_NAMES).toContain(n);
  });

  it('spreads them along the street instead of bunching them at one end', () => {
    const out = pickDebtors(shops, 11, 4);
    const zs = out.map((d) => d.z).sort((a, b) => a - b);
    expect(zs[zs.length - 1] - zs[0]).toBeGreaterThan(40);
  });

  it('is deterministic for a seed', () => {
    expect(pickDebtors(shops, 42, 4)).toEqual(pickDebtors(shops, 42, 4));
  });

  it('ignores night-market stalls and copes with an empty street', () => {
    expect(pickDebtors([shops[5]], 1, 3)).toHaveLength(0);
    expect(pickDebtors([], 1, 3)).toHaveLength(0);
    expect(pickDebtors(shops, 1, 0)).toHaveLength(0);
  });
});
