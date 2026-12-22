import * as THREE from 'three';
import type { City, Lane } from '../world/City';
import { createRng } from '../core/rng';
import { damp, lerp, angleLerp, safeApproachSpeed, leadTime, pursuitSpeed } from '../core/math';
import { makeCar, makeEbike, EBIKE_SHAPE, CAR_SHAPES, type CarShape } from '../render/Assets';
import { nearestIndex, resolveCarImpulse, segmentBlocked, type Aabb } from './Collision';
import { Debris } from './Debris';
import { Smoke } from './Smoke';
import { World, defineComponent } from '../ecs/World';
import {
  stepVehicle,
  speedOf,
  forwardSpeedOf,
  lateralSpeedOf,
  crashDamage,
  CAR_MAX_HEALTH,
  CAR_RADIUS,
  type VehicleInput,
} from '../vehicles/VehicleModel';
import { PROFILES, INTERCEPTOR, PLAYER_PROFILE, type CarProfile } from '../vehicles/profiles';

const shapeFor = (id: string): CarShape => CAR_SHAPES.find((s) => s.id === id) ?? CAR_SHAPES[0];

/** E-bikes get their own body builder; everything else is a car silhouette. */
function makeBody(color: number, shapeId: string) {
  return shapeId === EBIKE_SHAPE.id ? makeEbike(color, EBIKE_SHAPE) : makeCar(color, shapeFor(shapeId));
}

/**
 * Every car — the one the player drives, ambient AI traffic, and abandoned
 * wrecks — is the same kind of object with a world position and velocity. A
 * single collision pass (buildings + car-vs-car momentum exchange) runs over
 * all of them, so ramming traffic shoves it physically and AI cars steer back
 * to their lane afterward. Only the player's car is integrated by the arcade
 * `stepVehicle` model; the rest follow lanes or coast to rest.
 */

type Role = 'ai' | 'parked' | 'police';

interface Car {
  x: number;
  z: number;
  heading: number;
  vx: number;
  vz: number;
  // Previous-step pose, for render interpolation between fixed steps.
  px: number;
  pz: number;
  ph: number;
  role: Role;
  active: boolean; // police idle in a pool until a wanted level activates them
  lane: Lane | null;
  cruise: number;
  health: number; // body integrity; explodes at 0 (see crashDamage)
  color: number; // body colour, for the explosion debris
  shapeId: string; // car body silhouette (visual variety)
  profile: CarProfile; // make/model + tuned handling (used when this car is driven)
  group: THREE.Group;
  steerWheels: THREE.Object3D[];
  lightMat?: THREE.MeshStandardMaterial; // police roof light (flashed in render)
}

const PLAYER_COLOR = 0x10a0c8;
// No near-black: with a dark glasshouse, a black car is a black slab. The
// palette is light enough that every car on the street reads as a car.
const TRAFFIC_COLORS = [0xb23a3a, 0x3a6db2, 0xd9b44a, 0x4ab36a, 0xcccccc, 0x9aa0a6, 0xc06a2a, 0x7a5fb0];

const LANE_CORRECT = 2.2; // how hard AI steers back to lane centerline
const AI_RECOVER = 2.6; // how fast AI velocity returns to cruise after a hit
const PARK_FRICTION = 1.8; // how fast an abandoned/shoved car coasts to rest
const RESTITUTION = 0.4; // bounciness of car-on-car impacts
const SMOKE_HEALTH = 50; // below this a car visibly smokes; worse as it nears 0

const PED_LANE_HALF = 2.6; // how wide a car watches for a pedestrian in its path
const PED_STOP_GAP = 5; // distance ahead of a pedestrian a car aims to stop
const PED_BRAKE_DECEL = 7; // braking authority used to compute a safe speed
const PED_BRAKE_RATE = 5; // how hard the car decelerates toward that safe speed
const CAR_GAP = 6.5; // metres a car keeps to the one in front of it
/**
 * The vehicles that drive on the street. The full list includes a 4.5-tonne
 * hauler and a box van, and a hauler on a nine-metre 骑楼 street is both
 * wrong and — being the flat black thing with a bed — the thing the review
 * kept calling an unfinished box.
 */
const TRAFFIC_PROFILES = PROFILES.filter(
  (p) => p.shapeId === 'sedan' || p.shapeId === 'compact' || p.shapeId === 'ebike',
);
/** A car's footprint: it is four metres long and not two metres round. */
const CAR_HALF_LEN = 2.05;
const CAR_HALF_WID = 0.92;
/** An 电瓶车 is a person-sized thing, not a car. */
const EBIKE_HALF_LEN = 0.95;
const EBIKE_HALF_WID = 0.38;

/**
 * A point in a car's own frame: how far along its nose, and to its right —
 * with the half-size of the body it is measured against.
 */
function bodyLocal(c: Car, x: number, z: number): { along: number; side: number; halfLen: number; halfWid: number } {
  const dx = x - c.x;
  const dz = z - c.z;
  const cos = Math.cos(c.heading);
  const sin = Math.sin(c.heading);
  const bike = c.shapeId === EBIKE_SHAPE.id;
  return {
    along: dx * cos - dz * sin,
    side: dx * sin + dz * cos,
    halfLen: bike ? EBIKE_HALF_LEN : CAR_HALF_LEN,
    halfWid: bike ? EBIKE_HALF_WID : CAR_HALF_WID,
  };
}

/**
 * Do two cars overlap, as boxes rather than as circles?
 *
 * The circle test used a 1.2 m radius, so it said two four-metre cars were
 * clear with their centres 2.4 m apart — which is the length of one car. A
 * green one drove straight into a brown one. Boxes, each in its own frame,
 * do not have that problem.
 *
 * The normal points from b to a, as `circleOverlap`'s does: `collide` pushes
 * a along it and reads a negative relative speed along it as closing.
 */
function obbOverlap(a: Car, b: Car): { nx: number; nz: number; depth: number } | null {
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const axes: [number, number][] = [
    [Math.cos(a.heading), -Math.sin(a.heading)],
    [Math.sin(a.heading), Math.cos(a.heading)],
    [Math.cos(b.heading), -Math.sin(b.heading)],
    [Math.sin(b.heading), Math.cos(b.heading)],
  ];
  // An e-bike is its own size: as a car-sized box it overlapped the car in the
  // next lane and was shoved a metre sideways every step.
  const radius = (c: Car, ux: number, uz: number): number => {
    const bike = c.shapeId === EBIKE_SHAPE.id;
    return (
      (bike ? EBIKE_HALF_LEN : CAR_HALF_LEN) * Math.abs(ux * Math.cos(c.heading) - uz * Math.sin(c.heading)) +
      (bike ? EBIKE_HALF_WID : CAR_HALF_WID) * Math.abs(ux * Math.sin(c.heading) + uz * Math.cos(c.heading))
    );
  };
  let minDepth = Infinity;
  let nx = 0;
  let nz = 0;
  for (const [ux, uz] of axes) {
    const dist = dx * ux + dz * uz;
    const overlap = radius(a, ux, uz) + radius(b, ux, uz) - Math.abs(dist);
    if (overlap <= 0) return null; // a separating axis: they are clear
    if (overlap < minDepth) {
      minDepth = overlap;
      const s = dist < 0 ? 1 : -1;
      nx = ux * s;
      nz = uz * s;
    }
  }
  return { nx, nz, depth: minDepth };
}
// Both reach further than a person's radius (0.35): resolveActor parks the
// on-foot player exactly a radius off the body, so an equal reach could never
// land. The flank stays under 0.48 so the crowd's strip is never touched.
const PED_MARGIN = 0.45;
const PED_REACH_END = 0.6;

const POLICE_COLOR = 0x12131c;
const POLICE_POOL = 5; // one per wanted star
const POLICE_SPEED = 32; // base cruise; rubber-bands up with the gap (pursuitSpeed)
const POLICE_MAX_SPEED = 82; // chase ceiling — under the player's ~90 so escape is possible but hard
const POLICE_RUBBERBAND = 0.6; // extra m/s of chase speed per metre of gap
const POLICE_ACCEL = 5; // how hard cruisers wind up to their chase speed
const POLICE_SPAWN_DIST = 72; // how far from the player a cruiser appears
const POLICE_LEASH = 150; // a cop that falls beyond this is re-summoned near the player
const POLICE_SIGHT = 70; // how far a cop can see the player (for the wanted cooldown)
const POLICE_ARREST_GAP = 4; // an on-foot arrest: stop this far short (inside main's bust radius)
const POLICE_ARREST_DECEL = 9; // braking authority used to pull up for an arrest
const POLICE_ARREST_QUARRY_SPEED = 5; // m/s: anything slower is arrested, not rammed (main's BUST_SPEED)
// Steering-behavior weights (Reynolds): blended into a desired direction.
const POLICE_LEAD = 1.2; // s of interception lead, capped
const POLICE_PURSUE_W = 1.0;
const POLICE_SEP_RADIUS = 14; // cruisers repel each other within this range
const POLICE_SEP_W = 1.7; // separation beats pursuit in a scrum, loses in open road
const POLICE_AVOID_W = 3.0; // avoidance overrides everything so they don't grind walls
const POLICE_FEELER = CAR_RADIUS + 7; // look-ahead distance for the avoidance probe

export interface PedImpact {
  speed: number; // car speed at the moment of contact (m/s)
  nx: number; // knockback direction (from car toward pedestrian)
  nz: number;
  vx: number; // the car's velocity (for flinging a pedestrian along it)
  vz: number;
  isPlayer: boolean; // was it the player's car (for scoring run-overs)
}

/** Each car is an entity carrying its `Car` data as one component. */
const Vehicle = defineComponent<Car>('Vehicle');

export class Vehicles {
  private readonly cars: Car[] = [];
  playerIndex: number | null = 0;
  private steer = 0;
  private flash = 0; // render-frame counter for the flashing police lights
  private readonly smoke: Smoke;
  private explosions = 0; // car wrecks since main last consumed them (for SFX)
  private playerWreckPending = false; // player car blew up → main triggers WASTED
  wreckCount = 0; // monotonic total wrecks (debug/telemetry)

  // Cars are ECS entities in the shared game World; the per-car passes run over
  // query(Vehicle). (Collision and player-index logic stay array/index based.)
  private curCity: City | null = null;
  private curInput: VehicleInput | null = null;
  private curPedestrian: { x: number; z: number } | null = null;
  private curChase: { x: number; z: number; vx?: number; vz?: number } | null = null;
  /** Other people on the street the traffic brakes for, as well as the player. */
  private bystanders: readonly { x: number; z: number }[] = [];

  /** Hand the traffic the people it should stop for. Read every step. */
  setBystanders(people: readonly { x: number; z: number }[]): void {
    this.bystanders = people;
  }

  /** Where traffic and police may drive: returns the nearest drivable point. */
  private road: ((x: number, z: number, r: number) => { x: number; z: number }) | null = null;

  /** Keep traffic and police on the carriageway. The player's car is free. */
  setRoad(fn: ((x: number, z: number, r: number) => { x: number; z: number }) | null): void {
    this.road = fn;
  }

  constructor(
    scene: THREE.Scene,
    city: City,
    private readonly world: World,
    private readonly debris: Debris,
    trafficCount = 40,
    seed = 909,
  ) {
    this.smoke = new Smoke(scene);
    const cs = city.carSpawn;
    this.spawn(scene, makeBody(PLAYER_COLOR, PLAYER_PROFILE.shapeId), PLAYER_COLOR, PLAYER_PROFILE, cs?.x ?? city.center.x, cs?.z ?? city.center.z, cs?.heading ?? 0, 'parked', null, 0);

    const rng = createRng(seed);
    // Weighted lane pick: a busy main street earns more cars than a back
    // road, and a lane with no weight is asked for once.
    const lanePool: Lane[] = [];
    for (const lane of city.lanes) {
      const w = Math.max(1, Math.round(lane.weight ?? 1));
      for (let k = 0; k < w; k++) lanePool.push(lane);
    }
    for (let i = 0; i < trafficCount && lanePool.length > 0; i++) {
      const lane = rng.pick(lanePool);
      const lo = lane.span ? lane.span[0] : -city.half;
      const hi = lane.span ? lane.span[1] : city.half;
      const along = rng.range(lo, hi);
      const x = lane.axis === 'x' ? along : lane.fixed;
      const z = lane.axis === 'z' ? along : lane.fixed;
      const color = rng.pick(TRAFFIC_COLORS);
      const profile = rng.pick(TRAFFIC_PROFILES);
      const cruise = lane.cruise ?? rng.range(10, 22);
      this.spawn(scene, makeBody(color, profile.shapeId), color, profile, x, z, 0, 'ai', lane, cruise);
    }

    for (const spot of city.parkingSpots) {
      const color = rng.pick(TRAFFIC_COLORS);
      const profile = rng.pick(TRAFFIC_PROFILES);
      this.spawn(scene, makeBody(color, profile.shapeId), color, profile, spot.x, spot.z, spot.heading, 'parked', null, 0);
    }

    // A pool of idle police cars (hidden off-map) that a wanted level activates.
    for (let i = 0; i < POLICE_POOL; i++) {
      const mesh = makeCar(POLICE_COLOR, shapeFor(INTERCEPTOR.shapeId));
      const lightMat = new THREE.MeshStandardMaterial({
        color: 0x220008,
        emissive: 0xff2030,
        emissiveIntensity: 2.5,
      });
      const bar = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.18, 1.1), lightMat);
      bar.position.set(-0.2, 1.62, 0);
      mesh.group.add(bar);
      mesh.group.visible = false;
      scene.add(mesh.group);
      const car: Car = {
        x: 1e6, z: 1e6, heading: 0, vx: 0, vz: 0, px: 1e6, pz: 1e6, ph: 0,
        role: 'police', active: false, lane: null, cruise: 0,
        health: CAR_MAX_HEALTH, color: POLICE_COLOR, shapeId: INTERCEPTOR.shapeId, profile: INTERCEPTOR,
        group: mesh.group, steerWheels: mesh.steerWheels, lightMat,
      };
      this.cars.push(car);
      this.world.add(this.world.create(), Vehicle, car);
    }
  }

  private spawn(
    scene: THREE.Scene,
    mesh: { group: THREE.Group; steerWheels: THREE.Object3D[] },
    color: number,
    profile: CarProfile,
    x: number,
    z: number,
    heading: number,
    role: Role,
    lane: Lane | null,
    cruise: number,
  ): void {
    mesh.group.position.set(x, 0, z);
    mesh.group.rotation.y = heading;
    scene.add(mesh.group);
    const car: Car = {
      x, z, heading, vx: 0, vz: 0, px: x, pz: z, ph: heading,
      role, active: true, lane, cruise, health: CAR_MAX_HEALTH, color, shapeId: profile.shapeId, profile,
      group: mesh.group, steerWheels: mesh.steerWheels,
    };
    this.cars.push(car);
    this.world.add(this.world.create(), Vehicle, car);
  }

  update(
    city: City,
    dt: number,
    input: VehicleInput | null,
    pedestrian: { x: number; z: number } | null = null,
    chaseTarget: { x: number; z: number; vx?: number; vz?: number } | null = null,
  ): void {
    this.curCity = city;
    this.curInput = input;
    this.curPedestrian = pedestrian;
    this.curChase = chaseTarget;
    this.simStep(this.world, dt);

    if (this.playerIndex !== null) {
      const c = this.cars[this.playerIndex];
      const b = city.half - 2;
      c.x = Math.max(-b, Math.min(b, c.x));
      c.z = Math.max(-b, Math.min(b, c.z));
    }
  }

  /**
   * Update system: one ordered pass over the car entities — snapshot prev pose,
   * integrate the player, drive everyone else, resolve collisions, emit smoke.
   * Per-car loops iterate query(Vehicle); the collision pass and player identity
   * stay index-based (`this.cars`/`playerIndex`) since they're pair/index work.
   */
  private simStep(w: World, dt: number): void {
    const city = this.curCity!;
    const playerCar = this.playerIndex !== null ? this.cars[this.playerIndex] : null;

    // Snapshot the pre-step pose so render() can interpolate up to it.
    for (const e of w.query(Vehicle)) {
      const c = w.get(e, Vehicle)!;
      c.px = c.x;
      c.pz = c.z;
      c.ph = c.heading;
    }

    if (playerCar && this.curInput) {
      this.steer = this.curInput.steer;
      const next = stepVehicle(playerCar, this.curInput, playerCar.profile, dt);
      playerCar.x = next.x;
      playerCar.z = next.z;
      playerCar.heading = next.heading;
      playerCar.vx = next.vx;
      playerCar.vz = next.vz;
    }

    for (const e of w.query(Vehicle)) {
      const car = w.get(e, Vehicle)!;
      if (car === playerCar || !car.active) continue;
      if (car.role === 'ai') this.driveAi(car, city, dt, this.curPedestrian);
      else if (car.role === 'police') this.drivePolice(car, city, dt, this.curChase);
      else this.coast(car, dt);
    }

    this.collide(city);

    // A car under half health trails smoke, thicker the closer it is to wrecking.
    for (const e of w.query(Vehicle)) {
      const car = w.get(e, Vehicle)!;
      if (!car.active || car.health >= SMOKE_HEALTH) continue;
      this.smoke.emit(car.x, car.z, 1 - car.health / SMOKE_HEALTH, dt);
    }
    this.smoke.update(dt);
    // Debris is the shared pool, advanced once per frame by main.
  }

  /** Per-frame presentation; interpolates the car meshes between physics steps. */
  render(alpha: number): void {
    this.renderCars(this.world, alpha);
  }

  /** Render system: position each car mesh, interpolated between physics steps. */
  private renderCars(w: World, alpha: number): void {
    this.flash++;
    const blue = Math.floor(this.flash / 16) % 2 === 0;
    const playerCar = this.playerIndex !== null ? this.cars[this.playerIndex] : null;
    for (const e of w.query(Vehicle)) {
      const c = w.get(e, Vehicle)!;
      if (!c.active) continue;
      c.group.position.set(lerp(c.px, c.x, alpha), 0, lerp(c.pz, c.z, alpha));
      c.group.rotation.y = angleLerp(c.ph, c.heading, alpha);
      if (c === playerCar) {
        for (const wheel of c.steerWheels) wheel.rotation.y = this.steer * 0.5;
      }
      if (c.lightMat) c.lightMat.emissive.setHex(blue ? 0x2030ff : 0xff2030);
    }
  }

  private driveAi(
    car: Car,
    city: City,
    dt: number,
    pedestrian: { x: number; z: number } | null,
  ): void {
    const lane = car.lane!;
    const half = city.half;
    // How wide this lane's cars watch for people in their path.
    const watch = lane.watch ?? PED_LANE_HALF;

    // Wrap around so the loop of traffic never runs out. A lane with a span
    // is a stretch of street with a beginning and an end, so the car wraps
    // inside it rather than driving off past the last building.
    const lo = lane.span ? lane.span[0] : -half;
    const hi = lane.span ? lane.span[1] : half;
    const len = hi - lo;
    if (lane.axis === 'x') {
      if (car.x > hi) car.x -= len;
      else if (car.x < lo) car.x += len;
    } else if (car.z > hi) car.z -= len;
    else if (car.z < lo) car.z += len;

    // Brake for a pedestrian standing in this car's path. The car only slows
    // as fast as PED_BRAKE_RATE allows, so darting in front from inside the
    // stopping distance gets you hit.
    let cruise = car.cruise;
    let rate = AI_RECOVER;

    // Keep a gap to the car in front. Cars follow each other: without this a
    // car that brakes for a pedestrian gets rear-ended by the one behind, and
    // a street with traffic in it fills up with wrecks.
    const gap = this.gapAhead(car, lane);
    if (gap < Infinity) {
      const safe = safeApproachSpeed(gap - CAR_GAP, PED_BRAKE_DECEL);
      if (safe < cruise) {
        cruise = safe;
        rate = PED_BRAKE_RATE;
      }
    }

    const brakeFor = (p: { x: number; z: number }): void => {
      const ahead = lane.axis === 'x' ? (p.x - car.x) * lane.dir : (p.z - car.z) * lane.dir;
      const sideways = lane.axis === 'x' ? Math.abs(p.z - car.z) : Math.abs(p.x - car.x);
      if (ahead > 0 && sideways < watch) {
        const safe = safeApproachSpeed(ahead - PED_STOP_GAP, PED_BRAKE_DECEL);
        if (safe < cruise) {
          cruise = safe;
          rate = PED_BRAKE_RATE;
        }
      }
    };
    if (pedestrian) brakeFor(pedestrian);
    for (const p of this.bystanders) brakeFor(p);

    const lateral = lane.axis === 'x' ? car.z - lane.fixed : car.x - lane.fixed;
    const alongV = lane.dir * cruise;
    const latV = -lateral * LANE_CORRECT;
    const desX = lane.axis === 'x' ? alongV : latV;
    const desZ = lane.axis === 'z' ? alongV : latV;

    car.vx = damp(car.vx, desX, rate, dt);
    car.vz = damp(car.vz, desZ, rate, dt);
    car.x += car.vx * dt;
    car.z += car.vz * dt;
    if (Math.hypot(car.vx, car.vz) > 0.5) car.heading = Math.atan2(-car.vz, car.vx);
  }

  /**
   * The fastest car overlapping a point at (px,pz), or null. `includePlayer`
   * false skips the player's own car (used for damage to the on-foot player);
   * true counts it (used for running pedestrians over). `includePolice` false
   * skips cruisers — the on-foot player is ARRESTED (BUSTED) by police, not run
   * over by them, so a cop reaching you on foot shouldn't just splatter you.
   */
  pedestrianImpact(px: number, pz: number, includePlayer = false, includePolice = true): PedImpact | null {
    let best: PedImpact | null = null;
    for (let i = 0; i < this.cars.length; i++) {
      if (!includePlayer && i === this.playerIndex) continue;
      const c = this.cars[i];
      if (!includePolice && c.role === 'police') continue;
      // Against the body, not the 1.9 m collision circle: the circle reached
      // across the walking strip, and every car that passed knocked down
      // the people walking down the middle of the street.
      const b = bodyLocal(c, px, pz);
      if (Math.abs(b.along) >= b.halfLen + PED_REACH_END || Math.abs(b.side) >= b.halfWid + PED_MARGIN) continue;
      const dist = Math.hypot(c.x - px, c.z - pz);
      // A car driving away from you does not run you over.
      if (c.vx * (px - c.x) + c.vz * (pz - c.z) < 0) continue;
      const speed = Math.hypot(c.vx, c.vz);
      if (!best || speed > best.speed) {
        const d = dist || 1e-3;
        best = {
          speed,
          nx: (px - c.x) / d,
          nz: (pz - c.z) / d,
          vx: c.vx,
          vz: c.vz,
          isPlayer: i === this.playerIndex,
        };
      }
    }
    return best;
  }

  private coast(car: Car, dt: number): void {
    car.vx = damp(car.vx, 0, PARK_FRICTION, dt);
    car.vz = damp(car.vz, 0, PARK_FRICTION, dt);
    car.x += car.vx * dt;
    car.z += car.vz * dt;
    if (Math.hypot(car.vx, car.vz) > 0.5) car.heading = Math.atan2(-car.vz, car.vx);
  }

  /**
   * Police steering: a blend of pursuit (lead the player), separation (fan out
   * instead of stacking), and obstacle avoidance (veer along a wall normal felt
   * ahead, so they don't grind buildings). Reynolds-style weighted accumulate.
   */
  /**
   * The gap to the nearest car ahead in the same lane, or Infinity.
   * "Same lane" means the same side of the road: two lanes three metres
   * apart are not a queue.
   */
  private gapAhead(car: Car, lane: Lane): number {
    const along = (c: Car): number => (lane.axis === 'x' ? c.x : c.z);
    const across = (c: Car): number => (lane.axis === 'x' ? c.z : c.x);
    let best = Infinity;
    for (const other of this.cars) {
      if (other === car || !other.active) continue;
      if (other.lane) {
        // Only a car on the same lane, going the same way, is a car in front.
        // Two lanes can share a coordinate without being anywhere near each
        // other: a car driving north up 中山路 and a car driving east across
        // it are not in a queue, and treating them as one stopped the traffic
        // dead every time the two streets crossed.
        if (other.lane.axis !== lane.axis) continue;
        if (other.lane.dir !== lane.dir) continue;
        if (Math.abs(other.lane.fixed - lane.fixed) > 1.2) continue;
      } else if (Math.abs(across(other) - across(car)) > 2) {
        // A car with no lane — the player's, or a parked one — only counts if
        // it is plainly in the way.
        continue;
      }
      const d = (along(other) - along(car)) * lane.dir;
      if (d <= 0 || d > 40) continue;
      if (d < best) best = d;
    }
    return best;
  }

  private drivePolice(
    car: Car,
    city: City,
    dt: number,
    target: { x: number; z: number; vx?: number; vz?: number } | null,
  ): void {
    if (!target) {
      this.coast(car, dt);
      return;
    }
    const tvx = target.vx ?? 0;
    const tvz = target.vz ?? 0;
    let dx = target.x - car.x;
    let dz = target.z - car.z;
    let gap = Math.hypot(dx, dz) || 1e-3;

    // A cop that's been left hopelessly far behind (you outran it) is re-summoned
    // near you, so the chase keeps pressure instead of trailing uselessly.
    if (gap > POLICE_LEASH) {
      this.placeNear(car, target, city);
      dx = target.x - car.x;
      dz = target.z - car.z;
      gap = Math.hypot(dx, dz) || 1e-3;
    }

    // Chase speed rubber-bands with the gap so a fast quarry can't just leave
    // them standing; capped under the player's top speed.
    let chaseSpeed = pursuitSpeed(gap, POLICE_SPEED, POLICE_MAX_SPEED, POLICE_RUBBERBAND);
    // On foot you are arrested, not rammed: pull up short of you. Arriving at
    // full chase speed it hit whatever stood next to you — the scooter you had
    // just got off was flung into you at 20 m/s, and a one-star theft was WASTED.
    // A crawling vehicle gets the same: rammed at 33 m/s, a 60 kg e-bike went
    // through whoever stood in front of it. Pulled up within BUST_RADIUS, the
    // slow quarry is busted instead.
    if (this.curPedestrian || Math.hypot(tvx, tvz) < POLICE_ARREST_QUARRY_SPEED) {
      chaseSpeed = Math.min(chaseSpeed, safeApproachSpeed(gap - POLICE_ARREST_GAP, POLICE_ARREST_DECEL));
    }

    // Pursuit: aim where the player will be, not where they are.
    const lead = leadTime(gap, chaseSpeed, Math.hypot(tvx, tvz), POLICE_LEAD);
    let dirX = target.x + tvx * lead - car.x;
    let dirZ = target.z + tvz * lead - car.z;
    const pl = Math.hypot(dirX, dirZ) || 1e-3;
    dirX = (dirX / pl) * POLICE_PURSUE_W;
    dirZ = (dirZ / pl) * POLICE_PURSUE_W;

    // Separation: pushed away from nearby cruisers, stronger the closer they are.
    let sx = 0;
    let sz = 0;
    for (const o of this.cars) {
      if (o === car || o.role !== 'police' || !o.active) continue;
      const ax = car.x - o.x;
      const az = car.z - o.z;
      const d = Math.hypot(ax, az);
      if (d > 1e-3 && d < POLICE_SEP_RADIUS) {
        sx += ax / (d * d);
        sz += az / (d * d);
      }
    }
    const sl = Math.hypot(sx, sz);
    if (sl > 1e-3) {
      dirX += (sx / sl) * POLICE_SEP_W;
      dirZ += (sz / sl) * POLICE_SEP_W;
    }

    // Obstacle avoidance: probe ahead; if it would clip a building, steer along
    // the push-out normal (reuses the circle/AABB resolver). The look-ahead
    // grows with speed so fast chases don't grind walls.
    const sp = Math.hypot(car.vx, car.vz);
    const hx = sp > 0.5 ? car.vx / sp : dx / gap;
    const hz = sp > 0.5 ? car.vz / sp : dz / gap;
    const feeler = POLICE_FEELER + sp * 0.25;
    const fx = car.x + hx * feeler;
    const fz = car.z + hz * feeler;
    const probe = city.grid.resolve(fx, fz, CAR_RADIUS);
    const nx = probe.x - fx;
    const nz = probe.z - fz;
    const nl = Math.hypot(nx, nz);
    if (nl > 1e-3) {
      dirX += (nx / nl) * POLICE_AVOID_W;
      dirZ += (nz / nl) * POLICE_AVOID_W;
    }

    const cl = Math.hypot(dirX, dirZ) || 1e-3;
    car.vx = damp(car.vx, (dirX / cl) * chaseSpeed, POLICE_ACCEL, dt);
    car.vz = damp(car.vz, (dirZ / cl) * chaseSpeed, POLICE_ACCEL, dt);
    car.x += car.vx * dt;
    car.z += car.vz * dt;
    if (Math.hypot(car.vx, car.vz) > 0.5) car.heading = Math.atan2(-car.vz, car.vx);
  }

  /** Drop a cruiser at the spawn radius around the target, in a random direction. */
  private placeNear(car: Car, target: { x: number; z: number }, city: City): void {
    const start = Math.random() * Math.PI * 2;
    const b = city.half - 4;
    const at = (ang: number) => ({
      x: Math.max(-b, Math.min(b, target.x + Math.cos(ang) * POLICE_SPAWN_DIST)),
      z: Math.max(-b, Math.min(b, target.z + Math.sin(ang) * POLICE_SPAWN_DIST)),
    });
    // On a narrow street most directions land inside a building, and a
    // cruiser dropped there drives out through the wall. Take the first
    // direction that is open road.
    let spot = at(start);
    for (let k = 0; k < 16; k++) {
      const p = at(start + (k / 16) * Math.PI * 2);
      const r = city.grid.resolve(p.x, p.z, CAR_RADIUS);
      const onRoad = this.road ? this.road(p.x, p.z, CAR_RADIUS) : p;
      if (Math.hypot(r.x - p.x, r.z - p.z) < 1e-3 && Math.hypot(onRoad.x - p.x, onRoad.z - p.z) < 1e-3) {
        spot = p;
        break;
      }
    }
    car.x = car.px = spot.x;
    car.z = car.pz = spot.z;
    car.vx = car.vz = 0;
    car.heading = car.ph = 0;
  }

  /** Keep exactly `stars` police active, spawning newcomers near the target. */
  setWanted(stars: number, target: { x: number; z: number }, city: City): void {
    let active = 0;
    for (const car of this.cars) {
      if (car.role !== 'police') continue;
      const shouldBeActive = active < stars;
      if (shouldBeActive && !car.active) {
        this.placeNear(car, target, city);
        car.active = true;
        car.group.visible = true;
      } else if (!shouldBeActive && car.active) {
        car.active = false;
        car.group.visible = false;
      }
      if (car.active) active++;
    }
  }

  activePoliceCount(): number {
    return this.cars.filter((c) => c.role === 'police' && c.active).length;
  }

  /**
   * Does any active cop have line of sight to (x,z) — within sight range and not
   * occluded by a building? Drives the "get away" wanted cooldown: break LOS (or
   * outrun their sight) and your stars cool off.
   */
  anyPoliceSeesTarget(x: number, z: number, colliders: readonly Aabb[]): boolean {
    for (const c of this.cars) {
      if (c.role !== 'police' || !c.active) continue;
      if (Math.hypot(c.x - x, c.z - z) > POLICE_SIGHT) continue;
      if (!segmentBlocked(c.x, c.z, x, z, colliders)) return true;
    }
    return false;
  }

  /** Distance to the nearest active police car from (x,z), or Infinity if none. */
  nearestPoliceDistance(x: number, z: number): number {
    let best = Infinity;
    for (const c of this.cars) {
      if (c.role !== 'police' || !c.active) continue;
      const d = Math.hypot(c.x - x, c.z - z);
      if (d < best) best = d;
    }
    return best;
  }

  private collide(city: City): void {
    for (let i = 0; i < this.cars.length; i++) {
      const car = this.cars[i];
      if (!car.active) continue;
      const fixed = city.grid.resolve(car.x, car.z, CAR_RADIUS);
      const px = fixed.x - car.x;
      const pz = fixed.z - car.z;
      const len = Math.hypot(px, pz);
      car.x = fixed.x;
      car.z = fixed.z;
      if (len > 1e-6) {
        const nx = px / len;
        const nz = pz / len;
        const into = car.vx * nx + car.vz * nz;
        if (into < 0) {
          car.vx -= into * nx;
          car.vz -= into * nz;
          this.damage(car, i, -into, city); // wall impact ~ speed into the wall
        }
        car.vx *= 0.6;
        car.vz *= 0.6;
      }
      if (this.road && i !== this.playerIndex && (car.role === 'ai' || car.role === 'police')) {
        const kept = this.road(car.x, car.z, CAR_RADIUS);
        const kx = kept.x - car.x;
        const kz = kept.z - car.z;
        const kl = Math.hypot(kx, kz);
        if (kl > 1e-6) {
          const into = (car.vx * kx + car.vz * kz) / kl;
          if (into < 0) {
            car.vx -= (into * kx) / kl;
            car.vz -= (into * kz) / kl;
          }
          car.x = kept.x;
          car.z = kept.z;
        }
      }
    }

    for (let i = 0; i < this.cars.length; i++) {
      for (let j = i + 1; j < this.cars.length; j++) {
        const a = this.cars[i];
        const b = this.cars[j];
        if (!a.active || !b.active) continue;
        const o = obbOverlap(a, b);
        if (!o) continue;

        // Separate mass-biased: the lighter car gives more ground.
        const ma = a.profile.mass;
        const mb = b.profile.mass;
        const fa = mb / (ma + mb);
        a.x += o.nx * o.depth * fa;
        a.z += o.nz * o.depth * fa;
        b.x -= o.nx * o.depth * (1 - fa);
        b.z -= o.nz * o.depth * (1 - fa);

        const vn = (a.vx - b.vx) * o.nx + (a.vz - b.vz) * o.nz;
        if (vn < 0) {
          const imp = resolveCarImpulse(vn, ma, mb, RESTITUTION); // mass-weighted
          a.vx += (imp / ma) * o.nx;
          a.vz += (imp / ma) * o.nz;
          b.vx -= (imp / mb) * o.nx;
          b.vz -= (imp / mb) * o.nz;
          this.damage(a, i, -vn, city); // both take the closing speed as impact
          this.damage(b, j, -vn, city);
        }
      }
    }
  }

  /** Apply crash damage to a car; wreck it (explode + recycle) when it hits 0. */
  private damage(car: Car, i: number, impactSpeed: number, city: City): void {
    const d = crashDamage(impactSpeed);
    if (d <= 0 || car.health <= 0) return;
    car.health -= d;
    if (car.health <= 0) this.wreck(car, i, city);
  }

  /**
   * A wrecked car explodes into chunks. The player's car triggers WASTED (flag
   * read by main); any other car is recycled — relocated to a fresh lane/spot
   * with full health, reusing its mesh (same pooling idea as the police).
   */
  private wreck(car: Car, i: number, city: City): void {
    this.debris.explode(car.x, car.z, car.color, car.vx, car.vz);
    this.explosions++;
    this.wreckCount++;
    car.health = 0;
    if (i === this.playerIndex) {
      this.playerWreckPending = true;
      return;
    }
    if (car.role === 'ai' && city.lanes.length > 0) {
      const lane = city.lanes[Math.floor(Math.random() * city.lanes.length)];
      const along = (Math.random() * 2 - 1) * city.half;
      car.x = lane.axis === 'x' ? along : lane.fixed;
      car.z = lane.axis === 'z' ? along : lane.fixed;
      car.lane = lane;
    } else if (city.parkingSpots.length > 0) {
      const spot = city.parkingSpots[Math.floor(Math.random() * city.parkingSpots.length)];
      car.x = spot.x;
      car.z = spot.z;
      car.heading = spot.heading;
    }
    car.px = car.x;
    car.pz = car.z;
    car.vx = 0;
    car.vz = 0;
    car.health = CAR_MAX_HEALTH;
  }

  /** Number of car explosions since the last call (for one-shot SFX). */
  consumeExplosions(): number {
    const n = this.explosions;
    this.explosions = 0;
    return n;
  }

  /** True once if the player's car was wrecked since the last call. */
  consumePlayerWreck(): boolean {
    const w = this.playerWreckPending;
    this.playerWreckPending = false;
    return w;
  }

  /**
   * Push an on-foot actor's circle (player or pedestrian) out of any car it
   * overlaps, so they don't clip through parked/standing vehicles. Cars are
   * treated as static obstacles here (they don't get shoved by a pedestrian);
   * fast cars still gib/shove via pedestrianImpact separately.
   */
  resolveActor(x: number, z: number, radius: number): { x: number; z: number } {
    let rx = x;
    let rz = z;
    for (const c of this.cars) {
      if (!c.active) continue;
      // Out of the body by the shorter way: off the side or off an end.
      const b = bodyLocal(c, rx, rz);
      const outAlong = b.halfLen + radius - Math.abs(b.along);
      const outSide = b.halfWid + radius - Math.abs(b.side);
      if (outAlong <= 0 || outSide <= 0) continue;
      const cos = Math.cos(c.heading);
      const sin = Math.sin(c.heading);
      if (outAlong < outSide) {
        const d = (b.along < 0 ? -1 : 1) * outAlong;
        rx += cos * d;
        rz -= sin * d;
      } else {
        const d = (b.side < 0 ? -1 : 1) * outSide;
        rx += sin * d;
        rz += cos * d;
      }
    }
    return { x: rx, z: rz };
  }

  /** Live smoke-particle count (debug/telemetry). */
  smokeParticles(): number {
    return this.smoke.activeCount();
  }

  /** "Manufacturer Model" of the car you're driving, or null on foot. */
  playerCarName(): string | null {
    if (this.playerIndex === null) return null;
    const p = this.cars[this.playerIndex].profile;
    return `${p.manufacturer} ${p.model}`;
  }

  /** Body shape of the vehicle you're driving (`'ebike'`, a car shape), or null on foot. */
  playerShapeId(): string | null {
    if (this.playerIndex === null) return null;
    return this.cars[this.playerIndex].shapeId;
  }

  /** Top speed of the current car (for engine-pitch normalization), or a default. */
  playerMaxSpeed(): number {
    if (this.playerIndex === null) return PLAYER_PROFILE.maxSpeed;
    return this.cars[this.playerIndex].profile.maxSpeed;
  }

  /** Player car body integrity (0–100), or full health on foot. */
  playerCarHealth(): number {
    if (this.playerIndex === null) return CAR_MAX_HEALTH;
    return Math.max(0, this.cars[this.playerIndex].health);
  }

  /** Index of the nearest enterable car within range, or -1. */
  nearest(x: number, z: number, maxDist: number): number {
    const points = this.cars.map((c, i) =>
      i === this.playerIndex ? { x: Infinity, z: Infinity } : { x: c.x, z: c.z },
    );
    return nearestIndex(x, z, points, maxDist);
  }

  /** Take control of car `i`; it becomes the player's (and stays parked when left). */
  enter(i: number): void {
    this.playerIndex = i;
    this.cars[i].role = 'parked';
    this.cars[i].lane = null;
    this.cars[i].health = CAR_MAX_HEALTH; // a freshly carjacked car starts intact
  }

  exit(): void {
    this.playerIndex = null;
  }

  resetPlayer(city: City): void {
    if (this.playerIndex === null) return;
    const c = this.cars[this.playerIndex];
    const cs = city.carSpawn;
    c.x = c.px = cs?.x ?? city.center.x; // snap prev too, so render doesn't slide across the map
    c.z = c.pz = cs?.z ?? city.center.z;
    c.heading = c.ph = 0;
    c.vx = 0;
    c.vz = 0;
    c.health = CAR_MAX_HEALTH;
  }

  playerPose(): { x: number; z: number; heading: number; speed: number } | null {
    if (this.playerIndex === null) return null;
    const c = this.cars[this.playerIndex];
    return { x: c.x, z: c.z, heading: c.heading, speed: speedOf(c) };
  }

  /** Player-car pose interpolated between the last two steps, for the camera. */
  playerPoseInterp(alpha: number): { x: number; z: number; heading: number; speed: number } | null {
    if (this.playerIndex === null) return null;
    const c = this.cars[this.playerIndex];
    return {
      x: lerp(c.px, c.x, alpha),
      z: lerp(c.pz, c.z, alpha),
      heading: angleLerp(c.ph, c.heading, alpha),
      speed: speedOf(c),
    };
  }

  /** Signed forward speed of the player's car (for the HUD), or 0 on foot. */
  playerForwardSpeed(): number {
    if (this.playerIndex === null) return 0;
    return forwardSpeedOf(this.cars[this.playerIndex]);
  }

  /** Sideways slip speed of the player's car (for tyre-screech SFX), or 0 on foot. */
  playerLateralSpeed(): number {
    if (this.playerIndex === null) return 0;
    return Math.abs(lateralSpeedOf(this.cars[this.playerIndex]));
  }

  /** Player car's world velocity (for police interception), or zero on foot. */
  playerVelocity(): { vx: number; vz: number } {
    if (this.playerIndex === null) return { vx: 0, vz: 0 };
    const c = this.cars[this.playerIndex];
    return { vx: c.vx, vz: c.vz };
  }

  /** Debug: what every car is doing right now. */
  carStates(): Array<{ x: number; z: number; vx: number; vz: number; heading: number; role: string; active: boolean; lane: number }> {
    return this.cars.map((c) => ({
      x: +c.x.toFixed(2), z: +c.z.toFixed(1), vx: +c.vx.toFixed(2), vz: +c.vz.toFixed(2),
      heading: +c.heading.toFixed(2), role: c.role, active: c.active, lane: c.lane ? c.lane.fixed : 0,
    }));
  }

  positions(): Array<{ x: number; z: number }> {
    return this.cars.map((c) => ({ x: c.x, z: c.z }));
  }

  /** World position of car `i` (e.g. to fade its radio as you walk away). */
  carPosition(i: number): { x: number; z: number } {
    const c = this.cars[i];
    return { x: c.x, z: c.z };
  }
}
