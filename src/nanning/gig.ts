/**
 * 跑腿 — the repeatable delivery gigs.
 *
 * The story ends with one delivery. This is the loop that is left when it
 * does: walk up to any open shop, take an order, carry it to the far end of
 * the street, get paid. It is the same verb as the 送餐 job, minus the story.
 *
 * Pure data in, pure data out: the session hands over the shops and a seed
 * and gets back a gig, so it can be tested without a scene.
 */

export interface GigShop {
  id: string;
  name: string;
  x: number;
  z: number;
  broken: boolean;
}

export interface Gig {
  pickupId: string;
  pickupName: string;
  dropoffId: string;
  dropoffName: string;
  /** Paid on hand-in, in yuan. */
  fee: number;
}

/** Never pay more than this for one trip — the street is 300 m, not a city. */
export const GIG_FEE_MAX = 90;
/** The floor: a walk across the street still pays for a bowl of 粉. */
export const GIG_FEE_MIN = 30;

/**
 * Make a gig from a shop to another shop.
 *
 * The drop-off is the far end of the street on purpose: a gig that is a step
 * sideways is not worth the button. Among the farthest third of the open
 * shops the seed picks one, so a player who takes three gigs in a row does
 * not walk the same road three times.
 */
export function makeGig(shops: GigShop[], pickupId: string, seed: number): Gig | null {
  const pickup = shops.find((s) => s.id === pickupId);
  if (!pickup || pickup.broken) return null;
  const open = shops.filter((s) => !s.broken && s.id !== pickupId);
  if (open.length === 0) return null;

  const withDist = open
    .map((s) => ({ s, d: Math.hypot(s.x - pickup.x, s.z - pickup.z) }))
    .sort((a, b) => b.d - a.d);
  const far = withDist.slice(0, Math.max(1, Math.ceil(withDist.length / 3)));
  const pick = far[Math.abs(seed) % far.length];

  const fee = Math.max(GIG_FEE_MIN, Math.min(GIG_FEE_MAX, Math.round(GIG_FEE_MIN + pick.d / 4)));
  return {
    pickupId: pickup.id,
    pickupName: pickup.name,
    dropoffId: pick.s.id,
    dropoffName: pick.s.name,
    fee,
  };
}
