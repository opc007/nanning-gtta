import { describe, expect, it } from 'vitest';
import { MissionLog, STREET_MISSIONS, anchorStreetMissions, rerouteDelivery, tagForShop } from './missionLogic';
import { generateNanningCity } from './layout';
import { lootFor } from './shops';

const city = generateNanningCity(1945);

function anchoredLog(): MissionLog {
  const log = new MissionLog();
  anchorStreetMissions(
    log,
    city.shops.map((s) => ({ id: s.id, x: s.x, z: s.z, kind: s.def.kind, nightOnly: s.nightOnly })),
  );
  return log;
}

/** Buy `n` different shops of a kind, the way the street does it. */
function buy(log: MissionLog, kind: string, n: number): void {
  const found = city.shops.filter((s) => s.def.kind === kind && !s.nightOnly);
  expect(found.length).toBeGreaterThanOrEqual(n);
  for (let i = 0; i < n; i++) {
    log.feed({ kind: tagForShop(kind), shopKind: kind, shopId: found[i].id });
  }
}

describe('the job chain', () => {
  it('runs five jobs, each one behind the last', () => {
    expect(STREET_MISSIONS.map((m) => m.id)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5']);
    expect(STREET_MISSIONS[0].requires).toBeUndefined();
    for (let i = 1; i < STREET_MISSIONS.length; i++) {
      expect(STREET_MISSIONS[i].requires).toBe(STREET_MISSIONS[i - 1].id);
    }
  });

  it('pays the new jobs better than the food tour', () => {
    const food = STREET_MISSIONS.filter((m) => m.id === 'm1' || m.id === 'm2' || m.id === 'm3');
    const work = STREET_MISSIONS.filter((m) => m.id === 'm4' || m.id === 'm5');
    const bestFood = Math.max(...food.map((m) => m.reward));
    expect(work[0].reward).toBeGreaterThan(bestFood);
    expect(work[1].reward).toBeGreaterThan(work[0].reward);
  });
});

describe('收数 — the debt job', () => {
  it('counts every neighbour you collect from', () => {
    const log = anchoredLog();
    buy(log, 'noodle', 3);
    buy(log, 'fenjiao', 2);
    buy(log, 'dessert', 1);
    buy(log, 'grill', 2);
    buy(log, 'tea', 1);
    expect(log.active?.id).toBe('m4');

    const debt = log.feed({ kind: 'talk', debt: 1 });
    expect(debt).toBeNull();
    expect(log.active?.objectives[0].got).toBe(1);
    log.feed({ kind: 'talk', debt: 1 });
    const done = log.feed({ kind: 'talk', debt: 1 });
    expect(done?.title).toBe('收数');
    expect(done?.reward).toBeGreaterThan(0);
    expect(log.completed.has('m4')).toBe(true);
  });
});

describe('送餐 — the delivery job', () => {
  it('is the job after 收数, and one delivery finishes it', () => {
    const log = anchoredLog();
    buy(log, 'noodle', 3);
    buy(log, 'fenjiao', 2);
    buy(log, 'dessert', 1);
    buy(log, 'grill', 2);
    buy(log, 'tea', 1);
    log.feed({ kind: 'talk', debt: 1 });
    log.feed({ kind: 'talk', debt: 1 });
    log.feed({ kind: 'talk', debt: 1 });
    expect(log.active?.id).toBe('m5');

    const done = log.feed({ kind: 'deliver', shopId: 'anywhere' });
    expect(done?.title).toBe('帮阿妹送餐');
    expect(log.completed.has('m5')).toBe(true);
  });

  it('is anchored to two real shops, a tea shop and a noodle shop far apart', () => {
    const log = anchoredLog();
    const spec = log.deliveryOf('m5');
    expect(spec).not.toBeNull();
    const pickup = city.shops.find((s) => s.id === spec!.pickupShopId);
    const dropoff = city.shops.find((s) => s.id === spec!.dropoffShopId);
    expect(pickup).toBeDefined();
    expect(dropoff).toBeDefined();
    expect(pickup!.def.kind).toBe('tea');
    expect(dropoff!.def.kind).toBe('noodle');
    expect(pickup!.id).not.toBe(dropoff!.id);
    // A job that is a step sideways is not a job.
    expect(Math.abs(pickup!.z - dropoff!.z)).toBeGreaterThan(30);
  });

  it('points its marker at the shop you collect from', () => {
    const log = anchoredLog();
    const spec = log.deliveryOf('m5')!;
    const pickup = city.shops.find((s) => s.id === spec.pickupShopId)!;
    const wp = log.waypointOf('m5')!;
    expect(Math.hypot(wp.x - pickup.x, wp.z - pickup.z)).toBeLessThan(0.001);
  });
});

describe('送餐 — smashed shops do not wedge the delivery', () => {
  const street = (broken: Set<string>) =>
    city.shops.map((s) => ({
      id: s.id, x: s.x, z: s.z, kind: s.def.kind, nightOnly: s.nightOnly, broken: broken.has(s.id),
    }));
  const spec = () => anchoredLog().deliveryOf('m5')!;

  it('leaves an intact route alone', () => {
    const s = spec();
    expect(rerouteDelivery(s, street(new Set()))).toEqual({
      pickupShopId: s.pickupShopId, dropoffShopId: s.dropoffShopId,
    });
  });

  it('moves a smashed pickup to another tea shop', () => {
    const s = spec();
    const r = rerouteDelivery(s, street(new Set([s.pickupShopId!])))!;
    expect(r.pickupShopId).not.toBe(s.pickupShopId);
    expect(city.shops.find((x) => x.id === r.pickupShopId)!.def.kind).toBe('tea');
    expect(r.dropoffShopId).toBe(s.dropoffShopId);
  });

  it('moves a smashed drop-off but never the order already in hand', () => {
    const s = spec();
    const r = rerouteDelivery(s, street(new Set([s.pickupShopId!, s.dropoffShopId!])), true)!;
    expect(r.pickupShopId).toBe(s.pickupShopId);
    expect(r.dropoffShopId).not.toBe(s.dropoffShopId);
    expect(r.dropoffShopId).not.toBe(s.pickupShopId);
    expect(city.shops.find((x) => x.id === r.dropoffShopId)!.def.kind).toBe('noodle');
  });

  it('falls back to any shop still standing, and gives up only on a dead street', () => {
    const s = spec();
    const noodlesAndTea = new Set(
      city.shops.filter((x) => x.def.kind === 'noodle' || x.def.kind === 'tea').map((x) => x.id),
    );
    const r = rerouteDelivery(s, street(noodlesAndTea))!;
    expect(r).not.toBeNull();
    expect(r.pickupShopId).not.toBe(r.dropoffShopId);
    expect(rerouteDelivery(s, street(new Set(city.shops.map((x) => x.id))))).toBeNull();
  });
});

describe('the till', () => {
  it('holds the same cash for the same shop every time', () => {
    expect(lootFor('w-north-0')).toBe(lootFor('w-north-0'));
    expect(lootFor('e-south-1')).not.toBe(lootFor('w-north-0'));
  });

  it('holds a plausible amount', () => {
    for (const id of ['w-north-0', 'e-middle-2', 'e-south-4']) {
      const loot = lootFor(id);
      expect(loot).toBeGreaterThanOrEqual(15);
      expect(loot).toBeLessThanOrEqual(48);
    }
  });
});