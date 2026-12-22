import { describe, expect, it } from 'vitest';
import { CAR_RADIUS } from '../vehicles/VehicleModel';
import {
  ALLEY_DEPTH,
  ALLEY_WIDTH,
  ARCADE_DEPTH,
  ARCADE_RAISE,
  SHOP_DEPTH,
  STREET_HALF,
  STREET_Z0,
  STREET_Z1,
  CARRIAGEWAY_X,
  COLUMN_SIZE,
  CROWD_KERB_X,
  SCOOTER_LENGTH,
  SCOOTER_WIDTH,
  carriagewayClamp,
  colonnadeZs,
  generateNanningCity,
  streetFloorAt,
  type NanningCity,
} from './layout';
import { hourFromDay, nightMarketOpen } from './clock';
import { MissionLog, anchorStreetMissions, tagForShop, type Mission } from './missionLogic';

const sig = (c: NanningCity): string =>
  JSON.stringify({
    shops: c.shops.map((s) => [s.id, +s.x.toFixed(3), +s.z.toFixed(3), s.def.id, !!s.nightOnly]),
    stalls: c.stalls.map((s) => [+s.x.toFixed(3), +s.z.toFixed(3)]),
    cols: c.colliders.map((b) => [b.minX, b.minZ, b.maxX, b.maxZ]),
    lanes: c.lanes,
    buildings: c.buildings.map((b) => [b.cx, b.cz, b.width, b.depth, b.height, b.kind]),
    center: c.center,
    car: c.carSpawn,
  });

describe('the floor under your feet', () => {
  it('is the road on the carriageway and a step up under the arcade', () => {
    expect(streetFloorAt(0, 0)).toBe(0);
    expect(streetFloorAt(STREET_HALF - 0.1, 60)).toBe(0);
    expect(streetFloorAt(STREET_HALF + ARCADE_DEPTH / 2, 60)).toBe(ARCADE_RAISE);
    expect(streetFloorAt(-(STREET_HALF + ARCADE_DEPTH / 2), -60)).toBe(ARCADE_RAISE);
    // Inside a shop, level with the arcade.
    expect(streetFloorAt(STREET_HALF + ARCADE_DEPTH + SHOP_DEPTH / 2, 60)).toBe(ARCADE_RAISE);
  });

  it('is road level in the alley mouth and past the street ends', () => {
    expect(streetFloorAt(-(STREET_HALF + 1), 0)).toBe(0);
    expect(streetFloorAt(-(STREET_HALF + ALLEY_DEPTH - 1), ALLEY_WIDTH / 2 - 0.2)).toBe(0);
    expect(streetFloorAt(STREET_HALF + 1, STREET_Z1 + 5)).toBe(0);
    expect(streetFloorAt(STREET_HALF + 1, STREET_Z0 - 5)).toBe(0);
  });
});

describe('the arcade columns', () => {
  const city = generateNanningCity(1945);
  const columns = (side: -1 | 1) =>
    city.colliders
      .filter((b) => Math.abs((b.minX + b.maxX) / 2 - side * STREET_HALF) < 1e-6 && b.maxX - b.minX < 0.4)
      .map((b) => (b.minZ + b.maxZ) / 2)
      .sort((a, b) => a - b);

  it('collide exactly where the colonnade draws them, all the way down the street', () => {
    for (const side of [-1, 1] as const) {
      const drawn = colonnadeZs(side);
      const solid = columns(side);
      expect(solid.length).toBe(drawn.length);
      for (let i = 0; i < drawn.length; i++) expect(Math.abs(solid[i] - drawn[i])).toBeLessThan(1e-6);
    }
  });

  it('leave the alley mouth open', () => {
    for (const z of colonnadeZs(-1)) expect(Math.abs(z)).toBeGreaterThan(ALLEY_WIDTH / 2);
  });
});

describe('the carriageway', () => {
  it('keeps a car out of the arcade inside the street, and leaves the cross streets alone', () => {
    const r = 1.9;
    expect(carriagewayClamp(5.12, -146.36, r).x).toBeCloseTo(CARRIAGEWAY_X, 5);
    expect(carriagewayClamp(-6, 40, r).x).toBeCloseTo(-CARRIAGEWAY_X, 5);
    // Held there, a car clears every column.
    expect(CARRIAGEWAY_X + r).toBeLessThan(STREET_HALF - COLUMN_SIZE / 2);
    expect(carriagewayClamp(1, 40, r)).toEqual({ x: 1, z: 40 });
    expect(carriagewayClamp(30, -170, r)).toEqual({ x: 30, z: -170 });
  });
});

describe('the parked scooters', () => {
  const city = generateNanningCity(1945);

  it('are solid, between the columns, and leave the arcade walkway open', () => {
    expect(city.scooters.length).toBeGreaterThan(0);
    for (const s of city.scooters) {
      const side = Math.sign(s.x) as -1 | 1;
      // Something stands there: walking into one pushes you out.
      const hit = city.grid.resolve(s.x, s.z, 0.3);
      expect(Math.hypot(hit.x - s.x, hit.z - s.z)).toBeGreaterThan(0.1);
      // Clear of every column.
      for (const z of colonnadeZs(side)) {
        expect(Math.abs(z - s.z)).toBeGreaterThan(SCOOTER_LENGTH / 2 + 0.16);
      }
      // A person still fits between the scooter and the shopfront.
      const gap = STREET_HALF + ARCADE_DEPTH - (Math.abs(s.x) + SCOOTER_WIDTH / 2);
      expect(gap).toBeGreaterThan(1.2);
      expect(s.y).toBe(ARCADE_RAISE);
      // Not where the night-market stalls stand.
      for (const st of city.stalls) {
        const clash = Math.sign(st.x) === side && Math.abs(st.z - s.z) < SCOOTER_LENGTH / 2 + 1.6;
        expect(clash).toBe(false);
      }
    }
  });

  it('never park two in the same spot', () => {
    const s = city.scooters;
    for (let i = 0; i < s.length; i++) {
      for (let j = i + 1; j < s.length; j++) {
        const apart = Math.abs(s[i].x - s[j].x) > SCOOTER_WIDTH || Math.abs(s[i].z - s[j].z) > SCOOTER_LENGTH;
        expect(apart).toBe(true);
      }
    }
  });
});

describe('中山路 layout', () => {
  const city = generateNanningCity(1945);

  it('is a 300 m street, 9 m wide, with a 3 m arcade and 8 m shops', () => {
    expect(STREET_Z1 - STREET_Z0).toBe(300);
    expect(STREET_HALF * 2).toBeCloseTo(9);
    expect(ARCADE_DEPTH).toBeCloseTo(3.0);
    expect(ARCADE_RAISE).toBeCloseTo(0.15);
    expect(SHOP_DEPTH).toBeCloseTo(8);
    expect(ALLEY_WIDTH).toBe(4);
    expect(ALLEY_DEPTH).toBe(15);
  });

  it('is deterministic and does not accumulate roads across calls', () => {
    const a = generateNanningCity(7);
    const b = generateNanningCity(7);
    const c = generateNanningCity(7);
    expect(sig(a)).toBe(sig(b));
    expect(sig(c)).toBe(sig(a));
    expect(a.lanes.length).toBe(6); // two down 中山路, four on the back roads
    expect(c.lanes.length).toBe(a.lanes.length);
    expect(c.buildings.length).toBe(a.buildings.length);
  });

  it('places 36 storefronts and 24 night stalls, with the required kinds', () => {
    const fronts = city.shops.filter((s) => !s.nightOnly);
    const stalls = city.shops.filter((s) => s.nightOnly);
    expect(fronts).toHaveLength(36);
    expect(stalls).toHaveLength(24);
    expect(city.stalls).toHaveLength(24);
    const kinds = (list: typeof fronts, kind: string) => list.filter((s) => s.def.kind === kind);
    expect(kinds(fronts, 'noodle')).toHaveLength(3);
    expect(kinds(fronts, 'fenjiao')).toHaveLength(2);
    expect(kinds(fronts, 'grill')).toHaveLength(3);
    expect(kinds(fronts, 'tea')).toHaveLength(3);
    expect(kinds(stalls, 'suan').length).toBeGreaterThanOrEqual(3);
    expect(kinds(stalls, 'grill').length).toBeGreaterThanOrEqual(2);
    for (const kind of ['roll', 'luosifen', 'duck', 'cold', 'mart', 'dessert']) {
      expect(kinds(fronts, kind).length).toBeGreaterThanOrEqual(1);
    }
    const names = city.shops.map((s) => s.def.name);
    for (const name of ['复记老友粉', '舒记老友粉', '中山粉饺', '梁记卷筒粉', '阿婆酸嘢', '横州茉莉奶茶', '荣记烧烤']) {
      expect(names).toContain(name);
    }
    const fuji = fronts.find((s) => s.def.id === 'fuji')!;
    expect(fuji.def.items.find((i) => i.name === '老友粉')?.price).toBe(12);
    const oyster = fronts.find((s) => s.def.kind === 'grill')!;
    expect(oyster.def.items.find((i) => i.name === '生蚝 6 只')?.price).toBe(20);
  });

  it('keeps the carriageway, arcade, alley, and spawn clear of colliders', () => {
    const spawn = city.grid.resolve(city.center.x, city.center.z, 0.4);
    expect(spawn.x).toBeCloseTo(city.center.x, 2);
    expect(spawn.z).toBeCloseTo(city.center.z, 2);

    // The walkway along the shopfronts; parked scooters stand on the kerb side.
    const arcadeX = STREET_HALF + ARCADE_DEPTH - 0.8;
    const arcade = city.grid.resolve(arcadeX, -80, 0.35);
    expect(arcade.x).toBeCloseTo(arcadeX, 2);

    const alley = city.grid.resolve(city.alley.cx, 0, 0.3);
    expect(alley.x).toBeCloseTo(city.alley.cx, 1);
    expect(alley.z).toBeCloseTo(0, 1);

    // The doorway and the room are open. The back wall is not.
    const shop = city.shops.find((s) => !s.nightOnly && s.nx !== 0)!;
    const insideX = shop.x - shop.nx * 3;
    const inside = city.grid.resolve(insideX, shop.z, 0.3);
    expect(inside.x).toBeCloseTo(insideX, 1);
    expect(inside.z).toBeCloseTo(shop.z, 1);
    const door = city.grid.resolve(shop.x, shop.z, 0.3);
    expect(door.x).toBeCloseTo(shop.x, 1);
    const backX = shop.x - shop.nx * (SHOP_DEPTH - 0.12);
    const blocked = city.grid.resolve(backX, shop.z, 0.3);
    expect(Math.hypot(blocked.x - backX, blocked.z - shop.z)).toBeGreaterThan(0.15);
  });

  it('runs the traffic down the carriageway, and keeps it off the arcade', () => {
    // This used to say the street had no traffic at all: 中山路 was a
    // pedestrian street, and every car in the game was parked on a back road
    // at the far end of the map. It made the street a corridor you could walk
    // down without anything ever passing you. A nine-metre carriageway with
    // a 骑楼 arcade on both sides fits two lanes, and the traffic is what
    // makes it a street.
    expect(city.parkingSpots).toHaveLength(0);
    expect(city.lanes.length).toBeGreaterThan(0);

    const street = city.lanes.filter((l) => l.axis === 'z');
    expect(street.length).toBe(2);
    for (const lane of street) {
      // At the kerb: the traffic keeps to the sides and the middle of the
      // street is left to walk down...
      expect(Math.abs(lane.fixed)).toBeGreaterThan(2.2);
      // ...but not so far over that a car scrapes the columns all the way.
      expect(Math.abs(lane.fixed) + CAR_RADIUS).toBeLessThan(STREET_HALF - COLUMN_SIZE / 2);
      // It is an old street, not a boulevard: the cars creep.
      expect(lane.cruise ?? 99).toBeLessThan(8);
      // And they wrap inside the street rather than driving off the end.
      expect(lane.span).toBeDefined();
    }
    // The back roads keep their traffic, and it is still out of the way.
    for (const lane of city.lanes.filter((l) => l.axis === 'x')) {
      expect(Math.abs(lane.fixed)).toBeGreaterThan(150);
    }
    expect(Math.abs(city.carSpawn?.z ?? 0)).toBeGreaterThan(150);
  });

  it('leaves a clear walking lane down the middle of the carriageway', () => {
    // Nothing may stand in the middle of the street: the cars keep to the
    // kerb lanes, the stalls are under the arcade, and the people walk here.
    for (const s of city.stalls) {
      expect(Math.abs(s.x)).toBeGreaterThan(4);
    }
    // A car body is 1.84 m wide. Someone in the crowd's strip is clear of it
    // and is not stopped for; anyone the body could touch is.
    const body = 0.92;
    const person = 0.45; // Vehicles' PED_MARGIN: how far a flank reaches
    for (const lane of city.lanes.filter((l) => l.axis === 'z')) {
      expect(Math.abs(lane.fixed) - body - person).toBeGreaterThan(CROWD_KERB_X);
      expect(lane.watch).toBeGreaterThan(body + person);
      expect(Math.abs(lane.fixed) - (lane.watch ?? 0)).toBeGreaterThanOrEqual(CROWD_KERB_X);
    }
  });

  it('drops the old districts', () => {
    const ids = new Set(city.zones.map((z) => z.id));
    expect(ids.has('north')).toBe(true);
    expect(ids.has('middle')).toBe(true);
    expect(ids.has('south')).toBe(true);
    expect(ids.has('alley')).toBe(true);
    for (const gone of ['chaoyang', 'xingning', 'shuijie', 'yongjiang', 'daqiao', 'jixiechang', 'xiang', 'zhonggulou']) {
      expect(ids.has(gone)).toBe(false);
    }
  });

  it('opens the night market at 18:00 and packs it up by morning', () => {
    expect(hourFromDay(0)).toBeCloseTo(0);
    expect(hourFromDay(0.75)).toBeCloseTo(18);
    expect(hourFromDay(0.79)).toBeGreaterThan(18);
    expect(nightMarketOpen(18)).toBe(true);
    expect(nightMarketOpen(23)).toBe(true);
    expect(nightMarketOpen(2)).toBe(true);
    expect(nightMarketOpen(12)).toBe(false);
    expect(nightMarketOpen(17.9)).toBe(false);
    expect(nightMarketOpen(5)).toBe(false);
  });
});

describe('street missions', () => {
  const city = generateNanningCity(1945);

  it('does not let two dessert objectives share one shop record', () => {
    const legacy: Mission[] = [
      {
        id: 'old3',
        title: '酸嘢一条街',
        brief: '',
        giver: '',
        reward: 10,
        waypoint: { x: 0, z: 0 },
        objectives: [
          { id: 'a', label: '酸嘢', kind: 'snack', match: 'dessert', need: 2, got: 0 },
          { id: 'c', label: '糖水', kind: 'snack', match: 'dessert-alt', need: 1, got: 0 },
        ],
      },
    ];
    const log = new MissionLog(legacy);
    log.feed({ kind: 'snack', shopKind: 'dessert', shopId: 'suan-1' });
    expect(log.active?.objectives.find((o) => o.id === 'a')?.got).toBe(1);
    expect(log.active?.objectives.find((o) => o.id === 'c')?.got).toBe(1);
    const done = log.feed({ kind: 'snack', shopKind: 'dessert', shopId: 'sweet-1' });
    expect(done?.title).toBe('酸嘢一条街');
    expect(log.completed.has('old3')).toBe(true);
  });

  it('counts a noodle shop only once', () => {
    const log = new MissionLog();
    const shop = city.shops.find((s) => s.def.kind === 'noodle')!;
    log.feed({ kind: 'eat', shopKind: 'noodle', shopId: shop.id });
    log.feed({ kind: 'eat', shopKind: 'noodle', shopId: shop.id });
    expect(log.active?.objectives[0].got).toBe(1);
  });

  it('can be finished with the shops that actually exist on the street', () => {
    const log = new MissionLog();
    anchorStreetMissions(
      log,
      city.shops.map((s) => ({ id: s.id, x: s.x, z: s.z, kind: s.def.kind, nightOnly: s.nightOnly })),
    );
    const buy = (kind: string, n: number): void => {
      const found = city.shops.filter((s) => s.def.kind === kind && !s.nightOnly);
      expect(found.length).toBeGreaterThanOrEqual(n);
      for (let i = 0; i < n; i++) {
        log.feed({ kind: tagForShop(kind), shopKind: kind, shopId: found[i].id });
      }
    };
    buy('noodle', 3);
    expect(log.completed.has('m1')).toBe(true);
    buy('fenjiao', 2);
    buy('dessert', 1);
    expect(log.completed.has('m2')).toBe(true);
    buy('grill', 2);
    buy('tea', 1);
    expect(log.completed.has('m3')).toBe(true);
    // The chain does not stop at the food: 收数, then 送餐.
    expect(log.active?.id).toBe('m4');
    log.feed({ kind: 'talk', debt: 1 });
    log.feed({ kind: 'talk', debt: 1 });
    log.feed({ kind: 'talk', debt: 1 });
    expect(log.completed.has('m4')).toBe(true);
    expect(log.active?.id).toBe('m5');
    log.feed({ kind: 'deliver', shopId: 'anywhere' });
    expect(log.completed.has('m5')).toBe(true);
    expect(log.active).toBeNull();
    const wp = log.waypoint();
    expect(wp).toBeNull();
  });
});
