/**
 * 街坊欠钱 — the neighbours who owe you money.
 *
 * The crowd has had a "debtor" for a while: a passer-by with an unpaid
 * amount, a bubble that asks for it, and an E prompt to collect the cash.
 * Nobody was ever spawned, though — the street built its crowd with an empty
 * target list — so the whole verb was dead code. The radar had nothing to
 * show for it either.
 *
 * This module decides *who* owes *what*, and *where* they stand. Pure data
 * and pure placement, so it can be tested without a scene: the session only
 * hands the result to the crowd.
 */

/** A street neighbour with an unpaid tab. */
export interface DebtorTarget {
  x: number;
  z: number;
  name: string;
  /** How much they owe, in 蚊 (the local word for yuan). */
  amount: number;
}

/** Names that read as street regulars rather than shop signs. */
export const DEBTOR_NAMES = [
  '阿珍',
  '肥仔',
  '老友',
  '阿霞',
  '陈叔',
  '阿婆',
  '细佬',
  '阿芳',
  '阿鬼',
  '韦哥',
];

/** A tiny deterministic LCG, so the same seed always yields the same street. */
function lcg(seed: number): () => number {
  let s = (seed >>> 0) || 1;
  return (): number => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** The shape of a storefront the placement needs. */
export interface DebtorShop {
  id: string;
  x: number;
  z: number;
  /** Outward normal, pointing at the street. */
  nx: number;
  nz: number;
}

/**
 * Pick the neighbours who owe you money and where they stand.
 *
 * They stand in the walking lane a few metres off the shopfront they came
 * out of — not inside the 骑楼, where you could not walk up to them, and not
 * in the middle of the carriageway, where a car would collect them first.
 *
 * Shops are dealt out in order along the street and the list is thinned out
 * so the debtors are spread over the length of the street rather than
 * bunched at one end.
 */
export function pickDebtors(
  shops: DebtorShop[],
  seed = 1945,
  count = 4,
): DebtorTarget[] {
  if (shops.length === 0 || count <= 0) return [];
  const rnd = lcg(seed);
  const pool = shops.filter((s) => !s.id.startsWith('stall-'));
  if (pool.length === 0) return [];

  const out: DebtorTarget[] = [];
  const names = DEBTOR_NAMES.slice();
  // Shuffle the names so two streets do not owe the same people.
  for (let i = names.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [names[i], names[j]] = [names[j], names[i]];
  }

  const step = Math.max(1, Math.floor(pool.length / count));
  for (let i = 0; i < count; i++) {
    const shop = pool[Math.min(pool.length - 1, i * step + Math.floor(rnd() * Math.max(1, step)))];
    if (!shop) continue;
    // Walk out of the shop and into the walking lane, clear of the
    // shopfront: the people who owe you money stand where the crowd walks,
    // not on the doorstep.
    const outward = 5.3 + rnd() * 0.9;
    const x = shop.x + shop.nx * outward;
    const z = shop.z + shop.nz * outward + (rnd() - 0.5) * 2.2;
    const amount = 12 + Math.floor(rnd() * 7) * 6; // 12, 18, … 48
    out.push({ x, z, name: names[i % names.length], amount });
  }
  return out;
}

