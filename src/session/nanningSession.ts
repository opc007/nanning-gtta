/**
 * The default-mode session: one street, its shops, missions, and crowd.
 * Split out of main.ts so the orchestrator doesn't also own the Nanning layer.
 * `?stream=1` never constructs this — that path stays the upstream city.
 */

import * as THREE from 'three';
import {
  MINZU_Z,
  SHOP_BACK,
  STREET_HALF,
  STREET_Z0,
  STREET_Z1,
  TAOYUAN_Z,
  type NanningCity,
} from '../nanning/layout';
import { hourFromDay, nightMarketOpen } from '../nanning/clock';
import { DEBTOR_NAMES, pickDebtors } from '../nanning/debtors';
import { makeGig, type Gig } from '../nanning/gig';
import { matchesShop, rerouteDelivery } from '../nanning/missionLogic';
import { addNanningScenery, updateNanningScenery, addBanyans, type BarrierSegment } from '../nanning/scenery';
import { Shops, type ShopEvent, type ShopState } from '../nanning/shops';
import { NnHUD } from '../ui/NnHUD';
import type { RadarRect } from '../ui/NnMinimap';
import { Missions, tagForShop } from '../nanning/missions';
import { Crowd } from '../nanning/crowd';
import {
  buildModernDistrict,
  addDistrictClutter,
  addBackgroundBuildings,
  type ModernDistrict,
} from '../render/modernCity';
import { resolveCircleAabb } from '../systems/Collision';
import type { Target, TargetCandidate } from '../systems/Targets';
import type { InteriorView } from '../render/InteriorView';
import { PED_HP, type Pedestrians } from '../systems/Pedestrians';

export interface NanningPayout {
  title: string;
  reward: number;
  line: string;
}

export interface NanningSessionOptions {
  scene: THREE.Scene;
  city: NanningCity;
  container: HTMLElement;
  seed: number;
  touch: boolean;
  /** Starting time-of-day in [0,1), so stalls match the clock on frame 0. */
  timeOfDay: number;
  onHeat: (amount: number) => void;
  onPayout: (payout: NanningPayout) => void;
  onBlip: () => void;
  /** How much health a meal put back. A bowl of 粉饺 is what puts you together. */
  onEat?: (heal: number) => void;
}

/** Below this a vehicle nudges the railing; above it, the bay comes down. */
const RAM_SPEED = 6.5;
/** What the courier is paid for a delivery. */
const DELIVERY_FEE = 40;
/** How many neighbours owe you money on a fresh street. */
const DEBTOR_COUNT = 4;
/** How far ahead of the car a bay is tested for the ram. */
const RAM_REACH = 2.6;

export class NanningSession {
  readonly shops: Shops;
  readonly missions: Missions;
  readonly crowd: Crowd;
  readonly hud: NnHUD;
  readonly district: ModernDistrict;
  readonly camBlockers: { x: number; z: number; r: number }[];
  nightOpen: boolean;
  /** The street drawn as flat shapes, for the radar. */
  readonly radarGeometry: RadarRect[];
  /** The delivery job in hand, if the player is carrying one. */
  delivery: { missionId: string; dropoffId: string; dropoffName: string; fee: number } | null = null;
  /** A delivery gig taken on the side. Repeatable, and not part of the story. */
  gig: Gig | null = null;
  /** How many gigs have been delivered today. */
  gigsDone = 0;

  private gigSeed = 0;
  /** The job that was active last tick, to notice when a new one starts. */
  private lastJob: string | null = null;
  private readonly gigBeacon: THREE.Group;

  private debtor: ReturnType<Crowd['nearestDebtor']> = null;
  private readonly barriers: BarrierSegment[];
  /** Furniture, so a swing can land on a table and not only on a person. */
  private props: InteriorView | null = null;

  constructor(private readonly opts: NanningSessionOptions) {
    const { scene, city, seed } = opts;
    // Building massing stays in `modernCity`, set back behind the arcade.
    // `scenery.ts` owns everything the player actually reads from the street —
    // the colonnade, the covered walkway, the lantern garlands, the shop boards
    // and the 钟鼓楼 — and an earlier attempt to also build the frontage out of
    // `qilou.ts` put a second storey wall right on top of that arcade, where it
    // blanked out the shop signs from a street-level camera. The massing here is
    // deliberately the background: old arcade in front, towers behind.
    const district = buildModernDistrict(city.buildings, city.shops, seed);
    scene.add(district.group);
    addDistrictClutter(scene, district.clutterTargets, seed);
    addBackgroundBuildings(scene, city.buildings, seed + 4);
    this.district = district;

    addBanyans(scene, city.props);
    this.camBlockers = city.props.map((p) => ({ x: p.x, z: p.z, r: 3.6 }));

    const scenery = addNanningScenery(scene, city);
    this.barriers = scenery.barriers;
    for (const [key, visual] of scenery.stallMeshes) district.shopMeshes.set(key, visual);
    for (const visual of scenery.stallMeshes.values()) district.glowMats.push(...visual.litMats);
    district.signMats.push(...scenery.signMats);

    this.shops = new Shops(city, district, scene);
    this.missions = new Missions(scene, city);
    // The crowd used to be built with an empty target list, so the neighbours
    // who owe you money were never actually on the street — the whole 收数
    // verb was dead code. They are on it now, and the radar can find them.
    this.crowd = new Crowd(
      scene,
      pickDebtors(city.shops, seed, DEBTOR_COUNT),
      opts.touch ? 8 : 16,
    );
    this.crowd.setResolver((x, z, r) => {
      const p = city.grid.resolve(x, z, r);
      const q = this.resolveStalls(p.x, p.z, r);
      return this.resolveBarriers(q.x, q.z, r);
    });
    this.radarGeometry = this.buildRadarGeometry(city);

    // The gig's drop-off marker: the job marker's ring and beam, in a
    // different colour so two destinations are never confused.
    this.gigBeacon = new THREE.Group();
    const ring = new THREE.Mesh(
      new THREE.RingGeometry(1.2, 1.7, 24),
      new THREE.MeshBasicMaterial({
        color: 0x7fe3d4,
        transparent: true,
        opacity: 0.85,
        side: THREE.DoubleSide,
        depthWrite: false,
        toneMapped: false,
      }),
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.08;
    const beam = new THREE.Mesh(
      new THREE.CylinderGeometry(0.22, 0.22, 6, 10, 1, true),
      new THREE.MeshBasicMaterial({
        color: 0x7fe3d4,
        transparent: true,
        opacity: 0.14,
        side: THREE.DoubleSide,
        depthWrite: false,
        toneMapped: false,
      }),
    );
    beam.position.y = 3;
    this.gigBeacon.add(ring, beam);
    this.gigBeacon.visible = false;
    scene.add(this.gigBeacon);
    this.nightOpen = nightMarketOpen(hourFromDay(opts.timeOfDay));
    this.shops.setNightMarket(this.nightOpen);
    scenery.stalls.visible = this.nightOpen;

    this.hud = new NnHUD(
      opts.container,
      city.zones,
      {
        onBuy: (shop, itemId) => this.buy(shop, itemId),
        onClose: () => this.hud.closePanel(),
      },
      opts.touch,
    );
  }

  /** E at a shop opens the menu. Returns true when the key was consumed. */
  interact(onFoot: boolean): boolean {
    if (this.hud.isPanelOpen) {
      this.hud.closePanel();
      return true;
    }
    // A neighbour who owes you money is a person standing in front of you,
    // and a person outranks the shopfront behind them. The other way round
    // the 收数 job could never be finished: the debtors stand a few metres
    // off the shop they came out of, which is inside the shop's own reach.
    if (onFoot && this.debtor) {
      const who = this.debtor;
      const got = this.crowd.collect(who);
      if (got > 0) {
        this.shops.wallet.money += got;
        this.shops.wallet.earned += got;
        this.hud.toast(`收到 ${who.name} 嘅 ¥${got}`, '#ffd24a');
        const payout = this.missions.feed({ kind: 'talk', debt: 1 });
        if (payout) this.opts.onPayout(payout);
      }
      this.debtor = null;
      return true;
    }
    if (onFoot && this.shops.focused) {
      // A delivery job outranks the shop panel: E at the shop takes the job,
      // E at the drop-off hands it in.
      if (this.handleDelivery(this.shops.focused)) return true;
      this.hud.togglePanel(this.shops.focused);
      return true;
    }
    return false;
  }

  /** Punch a shopfront. Returns true when the punch connected with a shop. */
  /**
   * Everything the player can hit, in one list, for the shared target resolver.
   * Peds, shops and railings all answer here rather than each running its own
   * reach-and-facing test.
   */
  targets(peds?: Pedestrians): TargetCandidate[] {
    const out: TargetCandidate[] = [];
    if (peds) {
      for (let i = 0; i < peds.count(); i++) {
        const pd = peds.at(i);
        if (!pd) continue;
        out.push({
          kind: 'ped', id: i, x: pd.x, z: pd.z, label: '街坊',
          hp: pd.hp, maxHp: PED_HP,
        });
      }
    }
    // The people you can actually see. They used to be missing from this list
    // entirely, so the reticle never found them and a punch never landed.
    out.push(...this.crowd.targets());
    for (const st of this.shops.states) {
      out.push({
        kind: 'shop', id: st.unit.id, x: st.unit.x, z: st.unit.z,
        hp: st.hp, label: st.unit.def.name,
        strike: () => { this.shops.hit(st.unit.x, st.unit.z, st.unit.nx, st.unit.nz); return true; },
      });
    }
    for (const b of this.barriers) {
      if (b.broken) continue;
      out.push({ kind: 'barrier', id: (b.box.minX + b.box.maxZ).toString(), x: (b.box.minX + b.box.maxX) / 2, z: (b.box.minZ + b.box.maxZ) / 2,
        label: '护栏' });
    }
    return out;
  }

  /**
   * Hit whatever the resolver picked, and report what it was. One verb, one
   * answer, so swinging at a stool and swinging at a counter feel like the
   * same act even when the outcome is wildly different.
   */
  strikeTarget(t: Target, damage: number): { label: string; broke: boolean } | null {
    if (t.kind === 'ped') {
      // A person knows how to be punched. Each candidate carries its own
      // strike, so the caller never has to know which population it hit.
      if (!t.strike) return null;
      if (!t.strike(damage)) return null;
      return { label: t.label, broke: false };
    }
    if (t.kind === 'shop') {
      const st = this.shops.states.find((s) => s.unit.id === t.id);
      if (!st) return null;
      const ev = this.shops.hit(st.unit.x, st.unit.z, st.unit.nx, st.unit.nz);
      if (!ev) return null;
      this.note(ev);
      return { label: st.unit.def.name, broke: !!st.broken };
    }
    if (t.kind === 'prop' && this.props) {
      return this.props.damageNear(t.x, t.z, 0, 1, 2.2, damage);
    }
    return null;
  }

  /**
   * Hand the interior view to the session so a swing can land on furniture.
   * Set by main.ts once both exist — they are built independently and the
   * session is created first.
   */
  attachProps(view: InteriorView): void {
    this.props = view;
  }

  punch(px: number, pz: number, dirX: number, dirZ: number): boolean {
    const ev = this.shops.hit(px, pz, dirX, dirZ);
    if (!ev) return false;
    this.note(ev);
    if (ev.kind === 'broke') {
      const payout = this.missions.feed({ kind: 'smash' });
      if (payout) this.opts.onPayout(payout);
    }
    return true;
  }

  /**
   * Push a walker out of the intact end-of-street railings. Broken bays drop
   * out of the test, so once you have knocked a hole through on foot you can
   * walk out of the gap you made.
   */
  resolveBarriers(x: number, z: number, radius: number): { x: number; z: number } {
    let cx = x;
    let cz = z;
    for (const b of this.barriers) {
      if (b.broken) continue;
      const hit = resolveCircleAabb(cx, cz, radius, b.box);
      cx = hit.x;
      cz = hit.z;
    }
    return { x: cx, z: cz };
  }

  /**
   * Knock down any railing bay a fast enough vehicle runs into. Returns how many
   * went, so the caller can pay out the noise and the wanted level. This is the
   * only way past the barriers at either end of 中山路, which is the point: they
   * are meant to be an obstacle you break, not a wall.
   */
  ramBarriers(x: number, z: number, dirX: number, dirZ: number, speed: number): number {
    if (speed < RAM_SPEED) return 0;
    let broke = 0;
    for (const b of this.barriers) {
      if (b.broken) continue;
      const dx = x - (b.box.minX + b.box.maxX) / 2;
      const dz = z - (b.box.minZ + b.box.maxZ) / 2;
      const d = Math.hypot(dx, dz);
      if (d > RAM_REACH) continue;
      if ((dx / (d || 1)) * -dirX + (dz / (d || 1)) * -dirZ < 0.2) continue;
      b.broken = true;
      b.mesh.visible = false;
      broke++;
    }
    return broke;
  }

  /**
   * Push a walker out of the night-market stalls. Stalls are not in the
   * static grid because they are absent before 18:00.
   */
  resolveStalls(x: number, z: number, radius: number): { x: number; z: number } {
    if (!this.nightOpen) return { x, z };
    let cx = x;
    let cz = z;
    for (const s of this.shops.states) {
      if (!s.unit.nightOnly) continue;
      const hit = resolveCircleAabb(cx, cz, radius, {
        minX: s.unit.x - 1.15,
        maxX: s.unit.x + 1.15,
        minZ: s.unit.z - 0.85,
        maxZ: s.unit.z + 0.85,
      });
      cx = hit.x;
      cz = hit.z;
    }
    return { x: cx, z: cz };
  }

  applyDaylight(daylight: number): void {
    const lit = 1 - 0.95 * daylight;
    for (const m of this.district.glowMats) {
      // Preserve each material's authored opacity: the old code overwrote it
      // with the ramp, so a doorway glow authored at 0.22 became a 0.95 solid
      // quad at night — and a smashed neon came back to life every frame.
      if (m.userData.baseOpacity === undefined) m.userData.baseOpacity = m.opacity;
      if (m.transparent) m.opacity = (m.userData.baseOpacity as number) * (0.12 + 0.88 * lit);
    }
    // Opaque signboards and paper lanterns: ramp by colour multiplier. Full
    // texture brightness at night is what blows the signs out to white under
    // the night bloom; the ramp keeps the strokes just under the bloom
    // threshold so the name stays readable. Shop-driven mats only stash the
    // level — the shop system composes it with the smash-flash tint. Plain
    // mats (lanterns) get the multiplier applied directly.
    for (const m of this.district.signMats) {
      const dayK = (m.userData.dayK as number | undefined) ?? 0.55;
      const nightK = (m.userData.nightK as number | undefined) ?? 0.85;
      const level = dayK + (nightK - dayK) * lit;
      if (m.userData.shopDriven) {
        m.userData.signLevel = level;
      } else {
        m.color.setHex((m.userData.baseColor as number) ?? 0xffffff).multiplyScalar(level);
      }
    }
    for (const m of this.district.windowMats) {
      m.emissiveIntensity = 0.02 + 1.15 * lit;
    }
  }

  tick(
    dt: number,
    timeOfDay: number,
    px: number,
    pz: number,
    onFoot: boolean,
    heat: number,
    yaw: number,
    scene: THREE.Scene,
    daylight: number,
    heading = 0,
  ): void {
    const hour = hourFromDay(timeOfDay);
    this.nightOpen = nightMarketOpen(hour);
    this.shops.setNightMarket(this.nightOpen);
    updateNanningScenery(scene, hour, daylight);

    this.shops.update(dt, px, pz);
    this.hud.update(dt, this.shops.wallet, px, pz, onFoot ? this.shops.focused : null);
    this.missions.render(timeOfDay * 40);
    this.hud.setMission(this.missions);
    // The arrow and the distance follow whatever you are carrying: the gig
    // while one is in hand, the job otherwise.
    const tgt = this.target();
    this.hud.setWaypoint(
      onFoot && tgt ? Math.hypot(tgt.x - px, tgt.z - pz) : Infinity,
      tgt ? Math.atan2(tgt.x - px, -(tgt.z - pz)) : 0,
      yaw,
    );
    this.hud.setGig(this.gig ? `🛵 跑腿：送到 ${this.gig.dropoffName}　¥${this.gig.fee}` : null);
    this.hud.setGigCount(this.gigsDone);
    this.debtor = onFoot ? this.crowd.nearestDebtor(px, pz) : null;
    // The 收数 job points at the nearest neighbour who still owes you money.
    const active = this.missions.active;
    if ((active?.id ?? null) !== this.lastJob) {
      this.lastJob = active?.id ?? null;
      if (active?.delivery) this.rerouteDelivery(active.id);
    }
    const talk = active?.objectives.find((o) => o.kind === 'talk');
    if (active && talk) {
      this.crowd.ensureDebtors(talk.need - talk.got, DEBTOR_NAMES);
      const debtor = this.crowd.nearestDebtor(px, pz, 400);
      if (debtor) this.missions.setWaypoint(active.id, debtor.x, debtor.z);
    }
    this.crowd.update(dt, px, pz, heat, this.shops.wallet.smashed, heading);
  }

  render(camera: THREE.Camera): void {
    this.crowd.render(camera);
  }

  private buy(shop: ShopState, itemId: string): void {
    const ev = this.shops.buy(shop, itemId);
    if (!ev) return;
    this.hud.toast(ev.text, ev.kind === 'too-poor' ? '#ff5a4a' : '#2ee6a8');
    this.opts.onBlip();
    if (ev.kind !== 'bought') return;
    this.hud.toast(this.shops.randomEatLine(), '#ffd24a');
    // Half the satiety a meal fills you with comes back as health. Without
    // this, health only ever went down: one bad fight was permanent, and
    // there was nothing to spend money on that would ever help.
    this.opts.onEat?.(Math.round((ev.fill ?? 0) * 0.5));
    const payout = this.missions.feed({
      kind: tagForShop(shop.unit.def.kind),
      shopKind: shop.unit.def.kind,
      shopId: shop.unit.id,
    });
    if (payout) this.opts.onPayout(payout);
  }

  private note(ev: ShopEvent): void {
    this.hud.toast(ev.text, ev.kind === 'broke' ? '#ff5a4a' : ev.kind === 'hit' ? '#ff8a5a' : '#2ee6a8');
    if (ev.loot) this.hud.toast(`抢到 ¥${ev.loot}`, '#ffd24a');
    if (ev.heat > 0) this.opts.onHeat(ev.heat);
    if (ev.kind === 'broke') this.unblock();
  }

  /**
   * Smashing shops can make a job impossible — three bowls of 老友粉 need
   * three shops, and a street of wrecked shopfronts sells nothing. Rather
   * than wedge the chain there, the job is dropped and the next one starts.
   *
   * Only drops when it is certainly impossible: the shops that are left of
   * the kind an objective still needs are fewer than the objective needs.
   */
  private unblock(): void {
    // A gig whose drop-off is now a wreck can never be handed in, and while
    // it is in hand T refuses a new one — so the order is simply off.
    if (this.gig && this.shops.states.find((s) => s.unit.id === this.gig?.dropoffId)?.broken) {
      this.hud.toast(`${this.gig.dropoffName} 烂咗，跑腿单冇咗`, '#ff8a5a');
      this.gig = null;
      this.syncBeacon();
    }
    const m = this.missions.active;
    if (!m) return;
    if (m.delivery) {
      this.rerouteDelivery(m.id);
      return;
    }
    for (const o of m.objectives) {
      if (o.kind !== 'eat' && o.kind !== 'drink' && o.kind !== 'snack') continue;
      const left = o.need - o.got;
      if (left <= 0) continue;
      const intact = this.shops.states.filter((s) => !s.broken && matchesShop(o, s.unit.def.kind)).length;
      if (intact >= left) continue;
      const dropped = this.missions.skip(m.id);
      if (dropped) this.hud.toast(`「${dropped.title}」做唔成：铺头砸烂晒`, '#ff8a5a');
      return;
    }
  }

  /**
   * The delivery job's shops got smashed: move it to shops still standing,
   * and point the marker at wherever the player has to go next. Only when the
   * whole street is wrecked is the job dropped.
   */
  private rerouteDelivery(id: string): void {
    const spec = this.missions.delivery();
    if (!spec) return;
    const shops = this.shops.states.map((s) => ({
      id: s.unit.id, x: s.unit.x, z: s.unit.z, kind: s.unit.def.kind,
      broken: s.broken, nightOnly: s.unit.nightOnly,
    }));
    const route = rerouteDelivery(spec, shops, !!this.delivery);
    if (!route) {
      this.delivery = null;
      const dropped = this.missions.skip(id);
      if (dropped) this.hud.toast(`「${dropped.title}」做唔成：铺头砸烂晒`, '#ff8a5a');
      return;
    }
    if (route.pickupShopId === spec.pickupShopId && route.dropoffShopId === spec.dropoffShopId) return;
    this.missions.setDelivery(id, route.pickupShopId, route.dropoffShopId);
    const drop = this.shops.states.find((s) => s.unit.id === route.dropoffShopId)!;
    if (this.delivery) {
      this.delivery = { ...this.delivery, dropoffId: drop.unit.id, dropoffName: drop.unit.def.name };
      this.missions.setWaypoint(id, drop.unit.x, drop.unit.z);
      this.hud.toast(`铺头烂咗，改送去 ${drop.unit.def.name}`, '#ffd24a');
    } else {
      const pick = this.shops.states.find((s) => s.unit.id === route.pickupShopId)!;
      this.missions.setWaypoint(id, pick.unit.x, pick.unit.z);
      this.hud.toast(`改去 ${pick.unit.def.name} 接单`, '#ffd24a');
    }
  }

  /**
   * Where the player should be heading: the gig's drop-off while one is in
   * hand, otherwise the job's marker. The radar and the arrow both read this.
   */
  target(): { x: number; z: number } | null {
    if (this.gig) {
      const s = this.shops.states.find((x) => x.unit.id === this.gig?.dropoffId);
      if (s) return { x: s.unit.x, z: s.unit.z };
    }
    return this.missions.waypoint();
  }

  /** T at a shop: take a delivery gig. */
  gigPressed(): void {
    if (this.gig) {
      this.hud.toast('手上已经有单，送到先。', '#ff8a5a');
      return;
    }
    const shop = this.shops.focused;
    if (!shop) {
      this.hud.toast('去铺头先按 T 接单。', '#f3ece0');
      return;
    }
    if (shop.broken) {
      this.hud.toast('铺都烂咗，边度有单接？', '#ff5a4a');
      return;
    }
    const gig = makeGig(
      this.shops.states.map((s) => ({
        id: s.unit.id,
        name: s.unit.def.name,
        x: s.unit.x,
        z: s.unit.z,
        broken: s.broken,
      })),
      shop.unit.id,
      this.gigSeed++,
    );
    if (!gig) {
      this.hud.toast('街上面冇铺头接得单。', '#ff8a5a');
      return;
    }
    this.gig = gig;
    this.hud.toast(`接到跑腿单：送到 ${gig.dropoffName}（¥${gig.fee}）`, '#ffd24a');
    this.syncBeacon();
  }

  private syncBeacon(): void {
    const drop = this.gig ? this.shops.states.find((x) => x.unit.id === this.gig?.dropoffId) : null;
    if (!drop) {
      this.gigBeacon.visible = false;
      return;
    }
    // Out in front of the shop, where you can see it from the street.
    this.gigBeacon.position.set(drop.unit.x + drop.unit.nx * 2.2, 0, drop.unit.z + drop.unit.nz * 2.2);
    this.gigBeacon.visible = true;
  }

  /**
   * The delivery job: take it at one shop, hand it in at another.
   *
   * E does both. At the pickup it takes the order and swings the waypoint
   * to the drop-off; at the drop-off it hands the bag over, pays the fee and
   * ticks the objective off. Anything else opens the shop panel as usual.
   */
  private handleDelivery(shop: ShopState): boolean {
    // A wrecked shop takes no orders and hands none in.
    if (shop.broken) return false;

    // A gig in hand is paid first: it is the thing you are carrying.
    if (this.gig && shop.unit.id === this.gig.dropoffId) {
      const fee = this.gig.fee;
      this.shops.wallet.money += fee;
      this.shops.wallet.earned += fee;
      this.gigsDone += 1;
      this.hud.toast(`送到 ${shop.unit.def.name}，收咗 ¥${fee}`, '#2ee6a8');
      this.gig = null;
      this.syncBeacon();
      return true;
    }

    const spec = this.missions.delivery();
    if (!spec) return false;

    if (this.delivery) {
      if (shop.unit.id !== this.delivery.dropoffId) return false;
      const fee = this.delivery.fee;
      this.shops.wallet.money += fee;
      this.shops.wallet.earned += fee;
      this.hud.toast(`送到 ${shop.unit.def.name}，收咗 ¥${fee}`, '#2ee6a8');
      this.delivery = null;
      const payout = this.missions.feed({ kind: 'deliver', shopId: shop.unit.id });
      if (payout) this.opts.onPayout(payout);
      return true;
    }

    if (!spec.pickupShopId || shop.unit.id !== spec.pickupShopId) return false;
    const mission = this.missions.active;
    const dropoff = this.shops.states.find((s) => s.unit.id === spec.dropoffShopId);
    if (!mission || !dropoff) return false;
    this.delivery = {
      missionId: mission.id,
      dropoffId: dropoff.unit.id,
      dropoffName: dropoff.unit.def.name,
      fee: DELIVERY_FEE,
    };
    this.missions.setWaypoint(mission.id, dropoff.unit.x, dropoff.unit.z);
    this.hud.toast(`接到单：送到 ${dropoff.unit.def.name}（¥${DELIVERY_FEE}）`, '#ffd24a');
    return true;
  }

  /**
   * The street as flat shapes, for the radar.
   *
   * The carriageway, the two rows of 骑楼 shopfronts, the dead-end alley and
   * the two cross roads at the ends of the street. Drawn from the layout
   * constants, so it cannot drift away from the street that is actually
   * there.
   */
  private buildRadarGeometry(city: NanningCity): RadarRect[] {
    const alley = city.alley;
    return [
      { minX: -STREET_HALF, maxX: STREET_HALF, minZ: STREET_Z0, maxZ: STREET_Z1, tone: 'road' },
      { minX: -SHOP_BACK, maxX: -STREET_HALF, minZ: STREET_Z0, maxZ: STREET_Z1, tone: 'block' },
      { minX: STREET_HALF, maxX: SHOP_BACK, minZ: STREET_Z0, maxZ: STREET_Z1, tone: 'block' },
      { minX: alley.minX, maxX: alley.maxX, minZ: alley.minZ, maxZ: alley.maxZ, tone: 'alley' },
      { minX: -24, maxX: 24, minZ: MINZU_Z - 8, maxZ: MINZU_Z + 8, tone: 'road' },
      { minX: -24, maxX: 24, minZ: TAOYUAN_Z - 8, maxZ: TAOYUAN_Z + 8, tone: 'road' },
    ];
  }
}
