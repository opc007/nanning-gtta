import * as THREE from 'three';
import { DEFAULT_CITY, type City } from './world/City';
import { carriagewayClamp, generateNanningCity, streetFloorAt, type NanningCity } from './nanning/layout';
import { SHOPS, STALLS } from './nanning/data';
import { displayShopName, shopNameModeFrom } from './nanning/shopNames';
import { NanningSession } from './session/nanningSession';
import { RADAR_METRES, type RadarBlip, type RadarState } from './ui/NnMinimap';
import { createClipCharacter, type ClipCharacter } from './characters/clipRig';
import { buildCharacter } from './characters/buildCharacter';
import { PROTAGONIST } from './characters/protagonist';
import { InteriorView } from './render/InteriorView';
import { pickTarget, TargetMarker, type Target } from './systems/Targets';
import { stepPlayer, type PlayerWorld } from './player/PlayerController';
import { PLAYER } from './player/params';
import { footprintOverlaps, type Aabb3 } from './systems/Collision';

import { StreamedWorld } from './world/StreamedWorld';
import { SceneEnv } from './render/Scene';
import { CityAssets, EBIKE_SHAPE } from './render/Assets';
import { makeHumanoid, animateHumanoid, PLAYER_STYLE, type CharacterRig } from './render/character';
import { Player } from './entities/Player';
import { FollowCamera, CAR_CAM, FOOT_CAM, STREET_CAM, INTERIOR_CAM, type ChaseConfine } from './systems/FollowCamera';
import { Vehicles } from './systems/Vehicles';
import { Pedestrians } from './systems/Pedestrians';
import { Debris } from './systems/Debris';
import { World } from './ecs/World';
import { HUD, type Mode } from './ui/HUD';
import { showSplash } from './ui/Splash';
import { Menu } from './ui/Menu';
import { Controls } from './core/Controls';
import { GameLoop } from './core/GameLoop';
import { loadOptions, saveOptions, qualityPixelRatio, type GameOptions } from './core/options';
import { lerp, angleLerp, angleDelta, starsFromHeat, daylightFactor } from './core/math';
import { Radio } from './audio/Radio';
import { NnRadio } from './audio/NnRadio';
import { Sfx } from './audio/Sfx';
import { toMph, type VehicleInput } from './vehicles/VehicleModel';
import { preloadPolyEbike } from './render/polyProps';

/** Touch UI + lower quality on coarse-pointer devices; `?touch=1|0` forces it. */
function isTouchDevice(): boolean {
  const forced = new URLSearchParams(location.search).get('touch');
  if (forced === '1') return true;
  if (forced === '0') return false;
  return matchMedia('(pointer: coarse)').matches || navigator.maxTouchPoints > 0;
}

const FOOT_RADIUS = PLAYER.radius;
const ENTER_DISTANCE = 6; // generous so curbside parked cars are easy to get into
const ENGINE_HEAR = 28; // on foot, how far a parked car's idle is audible
const STEP_DISTANCE = 1.7; // metres of travel between footstep sounds
let footAccum = 0;

let dayLength = 1440; // 1 real second = 1 game minute (overridden by options)
let timeOfDay = 0; // [0,1), 0 = midnight (the base game's night look)

const container = document.getElementById('app')!;
const touch = isTouchDevice();
const options = loadOptions();
dayLength = options.dayLength;

// New Game picks a seed and reloads with ?seed=; the world is built from it so
// the same seed always regenerates the same city (determinism).
const urlParams = new URLSearchParams(location.search);
const seedParam = Number(urlParams.get('seed'));
const worldSeed = Number.isFinite(seedParam) && urlParams.get('seed') !== null ? seedParam : DEFAULT_CITY.seed;
// The menu has no mode selector — modes (e.g. delivery/racing) are triggered in-game from
// free-roam activities, not chosen at boot. ?mode= still sets the boot mode for testing.
const gameMode = urlParams.get('mode') ?? 'explore';
// `?stream=1` runs the unbounded streamed world (R007); default is the finite city.
const streaming = urlParams.get('stream') === '1';
/** Close-up of the protagonist. Used by the hero screenshot, not by play. */
const heroShot = urlParams.get('hero') === '1';
// `?hud=0` hides every DOM overlay so screenshots show the scene.
if (urlParams.get('hud') === '0') {
  const style = document.createElement('style');
  style.textContent = '#app > div{visibility:hidden !important}';
  document.head.appendChild(style);
}
let heat = 0;
const config = { ...DEFAULT_CITY, seed: worldSeed };
const assets = new CityAssets(config.seed);

// In stream mode the world is built around the player on demand: each loaded
// chunk becomes a Group of building/prop/streetlight meshes, added when the
// chunk loads and removed when it unloads. Collision + lights read the live
// StreamedWorld via its City facade.
let streamedWorld: StreamedWorld | null = null;
let city: City;
let nanning: NanningCity | null = null;
// Real shop names stay unless `?names=fictional` (or VITE_SHOP_NAMES) is set.
// Applied before the street is generated so signs, prompts, and the layout agree.
{
  const viteNames = (import.meta.env as { VITE_SHOP_NAMES?: string }).VITE_SHOP_NAMES;
  const nameMode = shopNameModeFrom(location.search, viteNames);
  if (nameMode === 'fictional') {
    for (const s of SHOPS) s.name = displayShopName(s.id, s.name, nameMode);
    for (const s of STALLS) s.name = displayShopName(s.id, s.name, nameMode);
  }
}
if (streaming) {
  const chunkGroups = new Map<string, THREE.Group>();
  streamedWorld = new StreamedWorld(config, {
    add: (cx, cz, data) => {
      const g = new THREE.Group();
      data.buildings.forEach((b, i) => g.add(assets.makeBuilding(b, i)));
      if (data.props.length) g.add(assets.makeProps(data.props));
      data.streetlights.forEach((s) => g.add(assets.makeStreetlight(s)));
      chunkGroups.set(`${cx}:${cz}`, g);
      env.scene.add(g);
    },
    remove: (cx, cz) => {
      const k = `${cx}:${cz}`;
      const g = chunkGroups.get(k);
      // TODO(R007 follow-up): pool/dispose chunk geometry. For now we only detach
      // (materials are shared via the asset cache; geometry GC's with the Group).
      if (g) {
        env.scene.remove(g);
        chunkGroups.delete(k);
      }
    },
  });
  city = streamedWorld.asCity();
} else {
  // Nanning: a composed street, not a procedural grid. `?stream=1` falls back
  // to the base generator because the composed layout is finite by design.
  nanning = generateNanningCity(config.seed);
  city = nanning;
}

// Nanning opens at ~19:00: the 夜市 lanterns and shopfront neon are the whole
// point of the map, and you can't judge any of it in the dark.
// `?t=` pins the clock (0.45 is flat daylight) so material shots aren't dusk.
if (nanning) {
  const tParam = Number(urlParams.get('t'));
  timeOfDay = urlParams.get('t') !== null && Number.isFinite(tParam) ? Math.min(0.999, Math.max(0, tParam)) : 0.79;
}

const env = new SceneEnv(container, city, {
  ...(touch ? { maxPixelRatio: 1.5, shadowMapSize: 1024 } : {}),
  streaming,
});

let session: NanningSession | null = null;
// Last frame's interpolated car pose, so the rider block — which runs before the
// pose is computed — can put the avatar on the seat without reordering the
// frame. One frame of lag is invisible and keeps the stream smooth.
let carPoseRef: { x: number; z: number; heading: number; speed: number } | null = null;
/** What the shared resolver is pointing at this frame, shared with the punch. */
let currentTarget: Target | null = null;
let targetMarker: TargetMarker | null = null;
/** Short-lived label for whatever the last swing connected with. */
let hitBanner = '';
let hitBannerT = 0;

if (streamedWorld) {
  // env.scene now exists; load the initial ring around spawn (fires the hooks).
  streamedWorld.update(city.center.x, city.center.z);
} else {
  if (!nanning) city.buildings.forEach((b, i) => env.scene.add(assets.makeBuilding(b, i)));
  city.streetlights.forEach((s) => env.scene.add(assets.makeStreetlight(s)));
  if (!nanning) env.scene.add(assets.makeProps(city.props));

}

// Default is the lab-coat protagonist. `?skin=suit` keeps the v0.3 suit rig as an alternate.
// `?skin=suit` keeps the v0.3 box rig, `?skin=procedural` the old procedural
// one; the default is the Kenney clip-driven character.
const skinParam = urlParams.get('skin');
const suitSkin = skinParam === 'suit';
const proceduralSkin = skinParam === 'procedural';
const clipRig: ClipCharacter | null =
  suitSkin || proceduralSkin ? null : createClipCharacter(PROTAGONIST);
const avatarRig = proceduralSkin ? buildCharacter(PROTAGONIST) : null;
const suitRig: CharacterRig | null = suitSkin ? makeHumanoid(PLAYER_STYLE) : null;
const avatar = clipRig ? clipRig.group : (suitSkin ? suitRig!.group : avatarRig!.group);
env.scene.add(avatar);
// `?hero=1` is a portrait camera. A small fill keeps the coat and face readable
// at night without changing the street's own lighting.
const heroFill = heroShot ? new THREE.PointLight(0xfff1e2, 14, 7, 1.6) : null;
if (heroFill) env.scene.add(heroFill);

// Debug handle. Cheap to keep, and the headless smoke test asserts against it —
// which is the only reliable way to tell "the scene is empty" apart from "the
// scene is dark but fine".
(globalThis as unknown as Record<string, unknown>).__nn = {
  get scene() { return env.scene; },
  get camera() { return env.camera; },
  get city() { return city; },
  get player() { return player; },
  get district() { return session?.district ?? null; },
  get shops() { return session?.shops ?? null; },
  get loop() { return loop; },
  get avatar() { return clipRig ?? avatarRig ?? suitRig; },
  // Screenshot hook: `?mixer=1.2` puts the animation at 1.2 s and holds it.
  // Under swiftshader the page runs at ~4 fps, so the mixer only advances a
  // fraction of a second in ten seconds of wall clock and every capture lands
  // on the clip's first frame.
  get mixerTime() { return Number(urlParams.get('mixer') ?? NaN); },
  get interiors() { return interiors; },
  // The street session, and the people on it. The crowd is the only population
  // of pedestrians this street actually has, so anything that wants to know
  // about "the people on the street" needs it.
  get session() { return session ?? null; },
  get crowd() { return session?.crowd ?? null; },
  get vehicles() { return vehicles ?? null; },
};

// Sfx is constructed here so the street session can blip on a purchase. The
// audio context itself still resumes on the first gesture.
const sfx = new Sfx();
// 邕州电台 — our own station, synthesized from oscillators. Nothing is
// streamed and nothing is hot-linked: it is the same audio budget as the
// sound effects, just slower.
const nnRadio = new NnRadio();

// The street session is built after the scene exists. `completeMission` is a
// function declaration, so the payout callback can close over it.
let interiors: InteriorView | null = null;
if (nanning) {
  interiors = new InteriorView(env.scene);
  // Interior orbit sits close to walls; the old 0.5 m near plane clips the doorway.
  env.camera.near = 0.12;
  env.camera.updateProjectionMatrix();
  // Kenney food/market models for the prop buckets a box cannot fake. Swaps
  // geometry on buckets that already exist, so the layouts stay authoritative.
  void interiors.useKenneyKit().then((n) => n && console.info(`[nn] interior kit: ${n} buckets`));
}
if (nanning) {
  session = new NanningSession({
    scene: env.scene,
    city: nanning,
    container,
    seed: config.seed,
    touch,
    timeOfDay,
    onHeat: (amount) => {
      heat = Math.min(100, heat + amount);
    },
    onEat: (heal) => {
      if (heal <= 0) return;
      const before = health;
      health = Math.min(MAX_HEALTH, health + heal);
      const got = Math.round(health - before);
      if (got > 0) {
        hitBanner = `食完返晒 ${got} 血`;
        hitBannerT = 1.8;
      }
    },
    onPayout: (payout) => completeMission(payout),
    onBlip: () => sfx.footstep(),
  });
  session.attachProps(interiors!);

  // The street answers back. A hostile pedestrian connects, and it goes
  // through the same health path a car impact takes: one bad brawl can end
  // the night.
  session.crowd.onSwing = (_x, _z, damage) => {
    if (mode !== 'foot' || wasted || busted) return;
    health = Math.max(0, health - damage);
    hitBanner = '俾人揍咗一拳头';
    hitBannerT = 1.2;
    sfx.punch();
    if (health <= 0) enterWasted();
  };
  // A brawl in public is a public event. One patrol car is enough to start.
  session.crowd.onFightStart = () => {
    heat = Math.min(100, heat + FIGHT_HEAT);
    hitBanner = '有人帮手，快走';
    hitBannerT = 1.8;
  };
}

// Warm glow that rides the active actor so the night street reads up close.
const lamp = new THREE.PointLight(0xffd9a8, 60, 40, 2);
env.scene.add(lamp);

// A handful of real point lights hop to the streetlights nearest the player,
// so lamps actually cast pools of light without paying for 81 live lights.
const STREETLIGHT_POOL = 6;
const streetlightPool = Array.from({ length: STREETLIGHT_POOL }, () => {
  const l = new THREE.PointLight(0xffcf9a, 45, 28, 1.6);
  env.scene.add(l);
  return l;
});

// Twin headlight spots on the car you're driving; dark while on foot.
const headlights = [0, 1].map(() => {
  const light = new THREE.SpotLight(0xfff2d0, 0, 42, 0.62, 0.5, 1.1);
  const target = new THREE.Object3D();
  light.target = target;
  env.scene.add(light, target);
  return { light, target };
});

// One shared ECS World holds all dynamic entities (cars, pedestrians, debris),
// and one shared Debris pool serves both car wrecks and pedestrian gibs.
const world = new World();
const debris = new Debris(env.scene, world);
// Stream mode (MVP): no ambient traffic/peds yet — they spawn player-relative in
// a follow-up (Phase C). The player car still spawns at the origin intersection.
// On the food street the only cars are the background lanes past the barriers.
// `?stream=1` keeps the upstream world with no ambient traffic (unchanged).
// The Nanning street is 300 m of nine-metre carriageway. Eight cars meant one
// every forty metres, which is not traffic. Twenty, weighted towards the two
// lanes down 中山路, is a street with cars on it.
const trafficCount = streaming ? 0 : nanning ? 20 : touch ? 24 : 40;
// Poly Pizza scooter must be ready before Vehicles builds the player 电瓶车.
await preloadPolyEbike();
const vehicles = new Vehicles(env.scene, city, world, debris, trafficCount);
// The street's people are the crowd, so they are who the traffic stops for.
if (session) vehicles.setBystanders(session.crowd.talkers);
if (nanning) vehicles.setRoad(carriagewayClamp);
// Nanning's Crowd already places Kenney Mini Characters on the carriageway.
// Spawning the upstream capsule peds on top of that left blue/green box people
// in every acceptance shot — keep them for `?stream=1` only.
const peds = new Pedestrians(
  env.scene,
  city,
  world,
  debris,
  streaming ? 0 : nanning ? 0 : touch ? 28 : 60,
);
// The street answers back. A hostile pedestrian connects, and it goes through
// the same health path a car impact takes: one bad brawl can end the night.
peds.onSwing = (_x, _z, damage) => {
  if (mode !== 'foot' || wasted || busted) return;
  health = Math.max(0, health - damage);
  hitBanner = '俾人揍咗一拳头';
  hitBannerT = 1.2;
  sfx.punch();
  if (health <= 0) enterWasted();
};
// A brawl in public is a public event. One patrol car is enough to start.
peds.onFightStart = () => {
  heat = Math.min(100, heat + FIGHT_HEAT);
  hitBanner = '有人帮手，快走';
  hitBannerT = 1.8;
};

const hud = new HUD(container, city, touch, streaming);
// On the food street the square city map is replaced by the Nanning radar
// (see NnMinimap): one 300 m street is a single grey line on that map.
if (nanning) hud.setMapVisible(false);

let touchRoot: HTMLElement | undefined;
if (touch) {
  touchRoot = document.createElement('div');
  container.appendChild(touchRoot);
}
const controls = new Controls(touchRoot);
const follow = new FollowCamera(env.camera);
follow.setGrid(city.grid); // the chase camera needs the world collider grid to know what blocks it
follow.setSoftBlockers(session?.camBlockers ?? []);
const player = new Player();

// The radio streams one track at a time from a CDN-hosted manifest, so the
// (large) music library is never bundled. It loads asynchronously and stays
// silent until the first user gesture (browser autoplay policy).
let radio: Radio | null = null;
let radioPrimed = false;
let radioCarIndex: number | null = null; // which car's radio is currently loaded
let audioGestured = false;
const markGesture = (): void => {
  audioGestured = true;
  sfx.start(); // create/resume the audio context within the gesture
  primeRadio(); // iOS only lets the <audio> element start from inside a gesture
};
addEventListener('keydown', markGesture);
addEventListener('pointerdown', markGesture);
addEventListener('touchend', markGesture); // some iOS taps surface here, not pointerdown
// A backgrounded tab suspends the context; resume whenever we're focused again.
// This is also why audio "came back after alt-tab" — make it reliable, not luck.
addEventListener('focus', () => sfx.start());
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) sfx.start();
});

/**
 * Kick the radio off. MUST be reachable from a user-gesture call stack: iOS
 * Safari refuses HTMLAudioElement.play() outside one, so priming from the game
 * loop left the radio silent until the player tapped the radio button. Called
 * from markGesture and retried each gesture until the manifest has loaded.
 */
function primeRadio(): void {
  if (!radio || radioPrimed || mode !== 'driving') return;
  const i = vehicles.playerIndex ?? 0;
  radio.enterCar(i);
  radioCarIndex = i;
  radioPrimed = true;
}

interface RadioManifest {
  baseUrl: string;
  stations: { name: string; tracks: { title: string; file: string }[] }[];
}

/**
 * The upstream manifest streams MP3s from the gta7 author's GitHub Release. That
 * is someone else's bandwidth to spend and someone else's link to break, so it
 * is off unless we ship our own audio. `?radio=1` forces it on for local
 * comparison; `?radio=0` (the default here) leaves the car silent apart from
 * the synthesized engine, which is the part that matters anyway.
 *
 * TODO: a synthesized 邕州 radio — 五声音阶 loops generated in WebAudio, so
 * there is no asset to host and nothing to go down.
 */
const RADIO_ENABLED = new URLSearchParams(location.search).get('radio') === '1';
if (RADIO_ENABLED) {
  fetch('radio.json')
    .then((r) => (r.ok ? (r.json() as Promise<RadioManifest>) : null))
    .then((data) => {
      if (!data?.stations?.length) return;
      radio = new Radio(
        data.stations.map((s) => ({
          name: s.name,
          tracks: s.tracks.map((t) => ({ title: t.title, url: data.baseUrl + t.file })),
        })),
      );
      if (audioGestured) primeRadio();
    })
    .catch(() => {});
}

// ?hud=0 strips every overlay. Used by the screenshot rig so a portrait of the
// character isn't read through a minimap.
const HUD_ON = urlParams.get('hud') !== '0';
if (!HUD_ON) {
  // Both overlay roots are direct children of #app with a high z-index.
  const st = document.createElement('style');
  st.textContent = '#app > div { display: none !important; }';
  document.head.appendChild(st);
}

let mode: Mode = nanning ? 'foot' : 'driving';
// Where a person stands on a street with traffic in it: the middle of the
// carriageway. The cars keep to the kerbs and stop for anyone in their lane,
// so a spawn at 1.7 m held up the traffic behind you until you moved.
const KERB_X = 0;

// The first car is spawned as the player's. On the food street you start on
// foot beside it, so it has to be enterable (nearest() ignores playerIndex).
if (mode === 'foot') vehicles.exit();
// On the kerb, not in the road. The carriageway of 中山路 is nine metres wide
// and there is traffic in it now; starting in the middle of it meant being
// run over before the game had finished loading.
player.x = nanning ? KERB_X : city.center.x;
player.z = city.center.z;
// Face south, down the street toward the night market. Forward is (cos h, -sin h).
if (nanning) player.heading = -Math.PI / 2;
follow.snapBehind(player.heading, player.x, player.z, player.y, nanning ? STREET_CAM : FOOT_CAM);

const MAX_HEALTH = 100;
// Seat height the rider sits at, in metres above the road. A car's bench and an
// e-bike's saddle are close enough that one number reads correctly for both;
// the alternative is plumbing a per-vehicle height through the pose for a
// difference nobody can see at chase-camera distance.
// The rider's origin is at the model's feet. The 'sit' clip in this model is
// a sitting-on-the-ground pose — head down by the hips — so it cannot be a
// car seat: the driver's head ended up at the car's belt line, buried in the
// bodywork. The model also ships a 'drive' clip, which is the one for this.
/**
 * Where the rider sits, and how big they are in the seat.
 *
 * The protagonist is a chibi: a metre of head on a metre of body, 1.64 m all
 * told. That does not go into a car — the cabin is 1.45 m tall, so a driver
 * at full size has their head through the roof and their knees through the
 * floor. That is the "sitting pose clips through the bodywork" the review
 * kept catching, and it is a fact about the model, not about the pose.
 *
 * So a driver is scaled down to something a seat can hold, and dropped so
 * the hips land on the cushion.
 */
const RIDER_SCALE = 0.42;
const SEAT_Y = 0.64;

/** Where the rider sits on a vehicle, in its own frame, and at what size. */
interface Seat {
  /** Metres behind the vehicle's centre. */
  back: number;
  /** Metres to the left of the centreline. */
  left: number;
  /** Height of the rider's origin (their feet when standing). */
  y: number;
  scale: number;
}
// China drives on the left, so a car's driver sits left of the centreline.
const CAR_SEAT: Seat = { back: 0.62, left: 0.3, y: SEAT_Y, scale: RIDER_SCALE };
// A scooter has no cabin to fit inside, and its saddle is on the centreline,
// 0.55 m behind the middle with its top 0.9 m up (measured off the model).
const EBIKE_SEAT: Seat = { back: 0.5, left: 0, y: 0.62, scale: 0.6 };
const HIT_SPEED = 3; // m/s a car must exceed to injure a pedestrian
const DAMAGE_PER_SPEED = 5; // health lost per m/s of impact
const KNOCKBACK = 1.6;
const WASTED_TIME = 3; // seconds the WASTED screen holds before respawn

let health = MAX_HEALTH;
let wasted = false;
let wastedTimer = 0;
let pedContact = false; // were we in contact with a car last frame (edge-trigger)
let turnPrev = 0; // player's heading a frame ago, for the walk-cycle sidestep lean
let airTime = 0; // seconds since the jump started
let punchTimer = 0; // counts down through the punch animation
const PUNCH_TIME = 0.32;
/** How much a swing takes off a breakable thing. Tuned so a table is four. */
const PUNCH_DAMAGE = 1;
/** Reach of an on-foot swing, shared by every verb. */
const PUNCH_REACH = 2.6;
/** How hard a carried person is thrown, m/s. */
const THROW_POWER = 9;
/** Talking is a little more forgiving than a punch — you are not aiming. */
const TALK_REACH = 2.8;

// Wanted system: "heat" rises with crimes and decays after a grace period;
// it maps to 0–5 stars, and each star is one chasing police car.
const CRIME_HEAT = 16; // heat added per pedestrian you personally run over
const FIGHT_HEAT = 20; // heat added when a brawl starts (one patrol car)
const HEAT_GRACE = 4; // seconds OUT OF POLICE SIGHT before heat starts to cool
const HEAT_DECAY = 11; // heat lost per second once cooling
let stars = 0;
let sinceUnseen = 0; // seconds since a cop last had line of sight (the "get away" timer)
let wantedCooling = false; // true while stars are cooling off (HUD flashes them)
let prevRunOver = 0;

// Busted: a chasing cop pins you slow for long enough → arrested, game resets.
const BUST_RADIUS = 7; // a cop this close...
const BUST_SPEED = 5; // ...while you're slower than this (m/s)...
const BUST_FILL_TIME = 1.8; // ...for this long → BUSTED
const BUSTED_TIME = 3; // seconds the BUSTED screen holds before respawn
let busted = false;
let bustedTimer = 0;
let bustFill = 0;

const clampToCity = (p: { x: number; z: number }): void => {
  const b = city.half - 2;
  p.x = Math.max(-b, Math.min(b, p.x));
  p.z = Math.max(-b, Math.min(b, p.z));
};

/** Teleport onto the floor that is actually there: the arcade is a step up. */
function placePlayer(x: number, z: number, heading?: number): void {
  player.teleport(x, z, heading);
  if (nanning) player.sim.y = player.sim.groundY = streetFloorAt(x, z);
}

function toggleVehicle(): void {
  if (mode === 'driving') {
    const pose = vehicles.playerPose()!;
    // Step out to the left of the car.
    const x = pose.x - Math.sin(pose.heading) * 2.4;
    const z = pose.z - Math.cos(pose.heading) * 2.4;
    vehicles.exit();
    mode = 'foot';
    placePlayer(x, z, pose.heading);
    follow.snapBehind(pose.heading, x, z, player.y, STREET_CAM);
    sfx.exitCar();
  } else {
    const i = vehicles.nearest(player.x, player.z, ENTER_DISTANCE);
    if (i >= 0) {
      const role = vehicles.carStates()[i]?.role ?? 'ai';
      vehicles.enter(i);
      mode = 'driving';
      // Taking somebody else's car is a crime. It was silently free here, so
      // the street had no risk in it at all — the one thing GTA's traffic is
      // for. A police car is worth two of an ordinary one.
      if (role === 'ai' || role === 'parked') {
        heat = Math.min(100, heat + CRIME_HEAT);
      } else if (role === 'police') {
        heat = Math.min(100, heat + CRIME_HEAT * 2);
      }
      radio?.enterCar(i);
      radioCarIndex = i;
      radioPrimed = true;
      sfx.enterCar();
    }
  }
}

function drivingInput(): VehicleInput {
  const m = controls.move();
  return {
    throttle: m.y, // forward
    steer: -m.x, // +1 = left, so right stick (+x) steers right
    handbrake: controls.handbrake(),
  };
}

let furniture: Aabb3[] = [];
let insideShop = false;
/** Open air of the shop the player is standing in. Keeps the eye off the street facade. */
let shopAir: ChaseConfine | null = null;

const footWorld: PlayerWorld = {
  query(x, z, radius, out) {
    let n = nanning ? nanning.heightGrid.query(x, z, radius, out) : 0;
    for (let i = 0; i < furniture.length; i++) {
      const box = furniture[i];
      if (!footprintOverlaps(x, z, radius, box)) continue;
      out[n++] = box;
    }
    return n;
  },
};

const camBlocks: Aabb3[] = [];

function updateFoot(dt: number): void {
  if (interiors && nanning) {
    const streamed = interiors.update(nanning, player.x, player.z, touch);
    interiors.tick(dt);
    furniture = streamed.colliders;
    insideShop = streamed.inside !== null;
    const shell = streamed.inside;
    if (shell) {
      // Collision walls are 0.28 m. Stay far enough inside that the near
      // plane (0.12) and the eye pad never touch them, including the door jambs.
      const m = 0.62;
      shopAir = {
        minX: shell.cx - shell.depth / 2 + m,
        maxX: shell.cx + shell.depth / 2 - m,
        minZ: shell.cz - shell.width / 2 + m,
        maxZ: shell.cz + shell.width / 2 - m,
        minY: 0.4,
        maxY: 2.45,
      };
    } else {
      shopAir = null;
    }
  } else {
    furniture = [];
    insideShop = false;
    shopAir = null;
  }

  const m = controls.move(true);
  const events = stepPlayer(
    player.sim,
    {
      moveX: m.x,
      moveY: m.y,
      camYaw: follow.moveYaw,
      sprint: controls.sprint(true),
      walkMod: controls.walkMod(),
      crouchPressed: controls.crouchPressed(),
      jumpPressed: controls.jumpPressed(),
      jumpHeld: controls.jumpHeld(),
    },
    footWorld,
    dt,
    {
      // Carrying someone makes you slow, and a punch impossible. Without a tax,
      // picking people up is strictly better than talking to them and nobody
      // would ever choose to talk.
      speedMul: peds.carrying() || session?.crowd.carrying() ? 0.55 : 1,
      carry: 'none',
      satiety: session?.shops.wallet.satiety ?? 80,
    },
  );
  // G grabs whatever the resolver is pointing at, and drops it again. The old
  // line here read `controls.grabPressed();` and threw the answer away, so the
  // key was live and did nothing at all — carrying and throwing have been
  // unreachable since the key was first bound.
  if (mode === 'foot' && controls.grabPressed()) {
    const dirX = Math.cos(player.heading);
    const dirZ = -Math.sin(player.heading);
    const crowd = session?.crowd;
    if (peds.carrying() || crowd?.carrying()) {
      // Already holding someone: G lets go, J throws.
      peds.release(0, dirX, dirZ);
      crowd?.release(0, dirX, dirZ);
      hitBanner = '放低咗';
      hitBannerT = 1.2;
    } else if (currentTarget?.kind === 'ped') {
      // One verb, one owner: the target knows how to be grabbed, so the
      // caller never has to know which population of people it reached.
      const grabbed = currentTarget.grab?.() ?? peds.grab(player.x, player.z, dirX, dirZ, PUNCH_REACH);
      if (grabbed) {
        hitBanner = '捉住佢';
        hitBannerT = 1.6;
      }
    }
  }

  for (const ev of events) {
    if (ev.kind === 'fallDamage') {
      health -= ev.amount;
      if (health <= 0) enterWasted();
    }
  }

  // Streamed cities have no height boxes. Keep the old flat push-out there.
  if (!nanning) {
    const fixed = city.grid.resolve(player.x, player.z, FOOT_RADIUS);
    player.x = fixed.x;
    player.z = fixed.z;
    player.y = 0;
    player.sim.vy = 0;
    player.sim.grounded = true;
  }
  if (session) {
    const offStall = session.resolveStalls(player.x, player.z, FOOT_RADIUS);
    player.x = offStall.x;
    player.z = offStall.z;
    // Intact railings at both ends of the street are solid; break a bay with a
    // car first and the gap is walkable.
    const offRail = session.resolveBarriers(player.x, player.z, FOOT_RADIUS);
    player.x = offRail.x;
    player.z = offRail.z;
    // Keep the slice on the street. The cross roads past the barriers are scenery.
    player.x = Math.max(-42, Math.min(42, player.x));
  }
  // Don't walk through cars (parked or otherwise).
  const offCar = vehicles.resolveActor(player.x, player.z, FOOT_RADIUS);
  player.x = offCar.x;
  player.z = offCar.z;
  clampToCity(player);
}

function enterWasted(): void {
  wasted = true;
  wastedTimer = WASTED_TIME;
  health = 0;
}

function respawn(): void {
  wasted = false;
  busted = false;
  bustFill = 0;
  health = MAX_HEALTH;
  pedContact = false;
  heat = 0; // getting WASTED/BUSTED clears your wanted level
  sinceUnseen = 0;
  wantedCooling = false;
  mode = 'foot';
  // Back on the kerb for the same reason you start there.
  player.teleport(nanning ? KERB_X : city.center.x, city.center.z + 6, nanning ? -Math.PI / 2 : 0);
  follow.snapBehind(player.heading, player.x, player.z, 0, STREET_CAM);
}

function enterBusted(): void {
  busted = true;
  bustedTimer = BUSTED_TIME;
  bustFill = 0;
}

/** A chasing cop pinning you slow fills the bust meter; sustained → BUSTED. */
function updateBusted(dt: number): void {
  const t = chaseTarget();
  const speed = mode === 'driving' ? Math.abs(vehicles.playerForwardSpeed()) : player.speed;
  const pinned = vehicles.nearestPoliceDistance(t.x, t.z) < BUST_RADIUS && speed < BUST_SPEED;
  bustFill = pinned ? bustFill + dt : Math.max(0, bustFill - 2 * dt); // fills slow, clears fast
  if (bustFill >= BUST_FILL_TIME) enterBusted();
}

/** Active player pose + velocity the police intercept (the car, or the avatar on foot). */
function chaseTarget(): { x: number; z: number; vx: number; vz: number } {
  const pose = vehicles.playerPose();
  if (mode === 'driving' && pose) {
    const v = vehicles.playerVelocity();
    return { x: pose.x, z: pose.z, vx: v.vx, vz: v.vz };
  }
  return {
    x: player.x,
    z: player.z,
    vx: Math.cos(player.heading) * player.speed,
    vz: -Math.sin(player.heading) * player.speed,
  };
}

/**
 * Crimes raise heat → wanted stars → police. You "get away" GTA-style: once no
 * cop has line of sight to you (broke LOS behind a building, or outran their
 * sight range), the heat cools after a short grace and the stars drop.
 */
function updateWanted(dt: number): void {
  const over = peds.runOverCount;
  // The people on this street are the crowd, so they are the ones the traffic
  // can run over — and running someone over is how a wanted level starts.
  const crowdOver = session?.crowd.runOvers ?? 0;
  const total = over + crowdOver;
  const t = chaseTarget();
  const seen = stars > 0 && vehicles.anyPoliceSeesTarget(t.x, t.z, city.colliders);
  if (total > prevRunOver) {
    sfx.gib();
    heat = Math.min(100, heat + (total - prevRunOver) * CRIME_HEAT);
    sinceUnseen = 0;
  } else if (seen) {
    sinceUnseen = 0; // they have eyes on you — wanted holds
  } else {
    sinceUnseen += dt;
    if (sinceUnseen > HEAT_GRACE) heat = Math.max(0, heat - HEAT_DECAY * dt);
  }
  prevRunOver = total;
  wantedCooling = stars > 0 && !seen && sinceUnseen > HEAT_GRACE;
  stars = starsFromHeat(heat);
  vehicles.setWanted(stars, t, city);
}

/** While on foot, take damage from cars that hit us; trigger WASTED at zero. */
/**
 * Cars run people over. The people on this street are the crowd, so this is
 * where a hit-and-run gets noticed — and where the wanted level comes from.
 * Without it, driving over somebody on 中山路 did nothing at all.
 */
function checkCrowdRunOver(): void {
  const crowd = session?.crowd;
  if (!crowd) return;
  for (const t of crowd.talkers) {
    if (t.combat === 'carried' || t.combat === 'down') continue;
    const hit = vehicles.pedestrianImpact(t.x, t.z, true, false);
    if (!hit || hit.speed <= HIT_SPEED) continue;
    crowd.runOver(t, hit.speed, hit.nx, hit.nz, hit.isPlayer);
  }
}

function checkPedestrianDamage(): void {
  // Exclude police: a cop catching you on foot triggers BUSTED (arrest), it
  // doesn't run you over. Ordinary traffic can still flatten you.
  const hit = vehicles.pedestrianImpact(player.x, player.z, false, false);
  const contact = !!hit && hit.speed > HIT_SPEED;
  if (contact && !pedContact) {
    health -= hit!.speed * DAMAGE_PER_SPEED;
    player.x += hit!.nx * KNOCKBACK;
    player.z += hit!.nz * KNOCKBACK;
    if (health <= 0) enterWasted();
  }
  pedContact = contact;
}

// Any car (including the one you're driving) moving fast enough flattens peds.
const runOverQuery = (x: number, z: number) => vehicles.pedestrianImpact(x, z, true);
// Pedestrians (like the player on foot) get pushed out of cars they'd clip.
const resolveCars = (x: number, z: number, r: number) => vehicles.resolveActor(x, z, r);

/** Sound the car wrecks from this step; a wrecked player car means WASTED. */
function flushCarWrecks(): void {
  const n = vehicles.consumeExplosions();
  for (let k = 0; k < Math.min(n, 3); k++) sfx.explosion();
  if (vehicles.consumePlayerWreck() && !wasted) enterWasted();
}

function update(dt: number): void {
  player.savePrev();
  airTime = player.grounded ? 0 : airTime + dt;
  if (punchTimer > 0) punchTimer = Math.max(0, punchTimer - dt);
  timeOfDay = (timeOfDay + dt / dayLength) % 1;

  // Stream the world around the active position (car when driving, else avatar).
  if (streamedWorld) {
    const p = vehicles.playerPose();
    const sx = mode === 'driving' && p ? p.x : player.x;
    const sz = mode === 'driving' && p ? p.z : player.z;
    streamedWorld.update(sx, sz);
  }

  if (wasted || busted) {
    if (wasted) wastedTimer -= dt;
    else bustedTimer -= dt;
    vehicles.update(city, dt, null, null);
    flushCarWrecks();
    peds.update(city, dt, runOverQuery, null, resolveCars, null);
    debris.update(dt); // shared pool, advanced once per frame
    if ((wasted && wastedTimer <= 0) || (busted && bustedTimer <= 0)) respawn();
    controls.endFrame();
    return;
  }

  // E opens or closes a shop. F is the only key that enters or leaves a car.
  if (mode === 'foot' && controls.interactPressed()) {
    // A person in the way is a person you can talk to, and that outranks a shop
    // only when the shop is not the thing you are standing at.
    const dirX = Math.cos(player.heading);
    const dirZ = -Math.sin(player.heading);
    if (!session?.shops.focused) {
      const said = peds.talk(player.x, player.z, dirX, dirZ, TALK_REACH);
      if (said) {
        hitBanner = said;
        hitBannerT = 3.0;
      } else session?.interact(true);
    } else session?.interact(true);
  }
  if (controls.mountPressed()) toggleVehicle();

  updateWanted(dt);
  const chase = stars > 0 ? chaseTarget() : null;

  // A car runs people over whether you are driving it or watching it happen.
  checkCrowdRunOver();

  if (mode === 'driving') {
    if (controls.resetPressed()) vehicles.resetPlayer(city);
    vehicles.update(city, dt, drivingInput(), null, chase);
    flushCarWrecks();
  } else {
    vehicles.update(city, dt, null, { x: player.x, z: player.z }, chase);
    flushCarWrecks();
    updateFoot(dt);
    checkPedestrianDamage();

    // Punch: whatever's in front of you. A 骑楼 shopfront takes the hit and
    // starts losing integrity; otherwise it's a pedestrian.
    if (controls.attackPressed()) {
      const dirX = Math.cos(player.heading);
      const dirZ = -Math.sin(player.heading);
      // Both hands full: a swing becomes a throw.
      if (peds.carrying() || session?.crowd.carrying()) {
        peds.release(THROW_POWER, dirX, dirZ);
        session?.crowd.release(THROW_POWER, dirX, dirZ);
        hitBanner = '掷出去';
        hitBannerT = 1.2;
        return;
      }
      punchTimer = PUNCH_TIME;
      // One verb, one resolver. The punch asks what is in front of the player
      // and acts on the answer, instead of shops and pedestrians each running
      // their own reach-and-facing test and occasionally disagreeing.
      const t = currentTarget;
      if (t) {
        const res = session?.strikeTarget(t, PUNCH_DAMAGE);
        if (res) {
          sfx.punch();
          if (res.broke) sfx.crash();
          hitBanner = `${res.label}${res.broke ? ' 砸烂咗' : ' 挨一击'}`;
          hitBannerT = 1.6;
        } else {
          peds.punch(player.x, player.z, dirX, dirZ, PUNCH_REACH, PUNCH_DAMAGE);
        }
      } else {
        const hitShop = session?.punch(player.x, player.z, dirX, dirZ) ?? false;
        if (!hitShop) peds.punch(player.x, player.z, dirX, dirZ, PUNCH_REACH, PUNCH_DAMAGE);
      }
    }

    // Footsteps cadence with travel distance (faster when sprinting).
    if (player.speed > 0.1) {
      footAccum += player.speed * dt;
      if (footAccum >= STEP_DISTANCE) {
        footAccum = 0;
        sfx.footstep();
      }
    } else {
      footAccum = STEP_DISTANCE; // first move triggers a step promptly
    }
  }

  const radioStep = controls.radioStep();
  if (radioStep !== 0) {
    // The car radio only exists when ?radio=1 is on. Without it, the radio
    // button on a touch screen belongs to the street station instead of
    // doing nothing.
    if (radio) radio.step(radioStep);
    else nnRadio.cycle();
  }
  if (controls.radioChannelPressed()) nnRadio.cycle();
  if (controls.gigPressed()) session?.gigPressed();

  updateBusted(dt);
  // Pedestrians fear the CAR only (not the player on foot): proximity, or a fast
  // car on a vector to hit them. Threat carries velocity for the vector trigger.
  peds.update(
    city,
    dt,
    runOverQuery,
    mode === 'driving' ? chaseTarget() : null,
    resolveCars,
    mode === 'foot' ? { x: player.x, z: player.z } : null,
  );
  debris.update(dt); // shared pool, advanced once per frame
  controls.endFrame();
}

function updateStreetlightPool(ax: number, az: number): void {
  const sl = city.streetlights;
  if (sl.length === 0) return;
  // Nearest-first each call (the streamed set changes as chunks load/unload, so
  // we can't keep a persistent index array).
  const d2 = (i: number): number => (sl[i].x - ax) ** 2 + (sl[i].z - az) ** 2;
  const order = sl.map((_, i) => i).sort((a, b) => d2(a) - d2(b));
  for (let i = 0; i < streetlightPool.length; i++) {
    const s = sl[order[Math.min(i, order.length - 1)]];
    streetlightPool[i].position.set(s.x, 4.8, s.z);
  }
}

function updateHeadlights(pose: { x: number; z: number; heading: number } | null): void {
  if (!pose) {
    for (const h of headlights) h.light.intensity = 0;
    return;
  }
  const fx = Math.cos(pose.heading);
  const fz = -Math.sin(pose.heading);
  const rx = Math.sin(pose.heading);
  const rz = Math.cos(pose.heading);
  for (let i = 0; i < headlights.length; i++) {
    const side = i === 0 ? -0.6 : 0.6;
    const h = headlights[i];
    h.light.position.set(pose.x + fx * 2 + rx * side, 0.7, pose.z + fz * 2 + rz * side);
    h.target.position.set(pose.x + fx * 16, 0.1, pose.z + fz * 16);
    h.light.intensity = 90;
  }
}

function render(alpha: number, frameDt: number): void {
  // Interpolate every moving thing between its previous and current physics
  // step so motion stays smooth regardless of how steps line up with frames.
  vehicles.render(alpha);
  peds.render(alpha, peds.holdPose({ x: player.x, z: player.z, heading: player.heading }));
  debris.render(alpha); // shared pool, drawn once per frame

  const ax = lerp(player.px, player.x, alpha);
  const ay = lerp(player.py, player.y, alpha);
  const az = lerp(player.pz, player.z, alpha);
  const ah = angleLerp(player.ph, player.heading, alpha);
  // Feet height already includes the arcade and interior floors.
  // Resolve what the player is pointing at, once per frame, and show it. The
  // punch reads the same answer later in the frame, so aiming and swinging can
  // never disagree about what "in front of you" means.
  if (!targetMarker) targetMarker = new TargetMarker(env.scene);
  if (mode === 'foot' && nanning && session) {
    currentTarget = pickTarget(session.targets(), {
      x: player.x, z: player.z,
      dirX: Math.cos(player.heading), dirZ: -Math.sin(player.heading),
      reach: 2.6,
    });
  } else {
    currentTarget = null;
  }
  targetMarker.update(currentTarget, frameDt);
  if (hitBannerT > 0) {
    hitBannerT -= frameDt;
    if (hitBannerT <= 0) hitBanner = '';
  }
  hud.setHitBanner(hitBanner);

  // Riding used to hide the avatar outright (`visible = mode === 'foot'`), which
  // read as driving an empty vehicle. The rider belongs on the seat: parked on
  // top of the car, turned with it, sitting.
  const ridingPose = mode === 'driving' ? carPoseRef : null;
  if (ridingPose) {
    // A seat sits behind the middle of the car, and the rider faces forward.
    const fx = Math.cos(ridingPose.heading);
    const fz = -Math.sin(ridingPose.heading);
    // The seat is behind the middle of the car, and the cabin's centre is
    // further back still: at 0.35 m the rider's legs reached forward over
    // the bonnet instead of under the dashboard.
    //
    // And a driver sits on one side, not on the centre line. China drives on
    // the left, so the wheel and the seat are on the car's left; on the
    // centreline the rider was half inside the cabin wall and you could not
    // see who was driving. A scooter is ridden astride, on the centreline.
    const rx = -fz;
    const rz = fx;
    const seat = vehicles.playerShapeId() === EBIKE_SHAPE.id ? EBIKE_SEAT : CAR_SEAT;
    avatar.position.set(
      ridingPose.x - fx * seat.back - rx * seat.left,
      seat.y,
      ridingPose.z - fz * seat.back - rz * seat.left,
    );
    avatar.rotation.y = ridingPose.heading;
    avatar.scale.setScalar(seat.scale);
  } else {
    avatar.position.set(ax, ay, az);
    avatar.rotation.y = ah;
    avatar.scale.setScalar(1);
  }
  // Acceptance stills set __hideAvatar so the hero does not block the room.
  avatar.visible = !(globalThis as unknown as { __hideAvatar?: boolean }).__hideAvatar;
  if (clipRig || avatarRig) {
    const liveRig = clipRig ?? avatarRig!;
    if (ridingPose) {
      // The procedural fallback rig has no clip library, so it has nothing to
      // drive with — only the Kenney clip character does.
      //
      // 'drive' in this model is a leaning-forward run, not a seat. The model
      // also ships 'wheelchair-sit', which is the one with the legs forward
      // and the hips in a chair — a car seat is a chair.
      clipRig?.play('wheelchair-sit', 0.25);
      // And the mixer has to be advanced: the rig is not updated while the
      // player is driving, so the pose was chosen and then never played.
      clipRig?.tick(frameDt);
    } else {
      liveRig.update(player.speed, frameDt, {
        state: player.state === 'air' ? 'air' : player.state,
        stateTime: player.sim.stateTime,
        vy: player.vy,
      });
    }
    // `?mixer=<sec>` freezes the Kenney clip at an absolute time so
    // swiftshader screenshots are not stuck on frame 0 of the cycle.
    const mt = Number(urlParams.get('mixer') ?? NaN);
    if (Number.isFinite(mt) && clipRig) clipRig.setMixerTime(mt, true);
    const head = liveRig.limbs.head;
    if (head) head.visible = !(mode === 'foot' && follow.eyeDistance < 0.85);
  } else if (suitRig) {
    const onFoot = mode === 'foot';
    let strafe = 0;
    if (onFoot && player.speed > 0.05) {
      const turn = angleDelta(turnPrev, ah);
      strafe = Math.max(-1, Math.min(1, (turn / Math.max(frameDt, 1e-3)) * 0.16));
    }
    turnPrev = angleLerp(turnPrev, ah, 1 - Math.exp(-10 * frameDt));
    animateHumanoid(suitRig, frameDt, onFoot ? player.speed : 0, {
      strafe: onFoot ? strafe : 0,
      air: onFoot && !player.grounded ? 1 : 0,
      vy: player.vy,
      airTime,
      punch: punchTimer > 0 ? punchTimer / PUNCH_TIME : 0,
      sitting: !onFoot,
    });
  }

  const carPose = vehicles.playerPoseInterp(alpha);
  carPoseRef = carPose;
  const active =
    mode === 'driving' && carPose ? carPose : { x: ax, z: az, heading: ah, speed: player.speed };
  env.follow(active.x, active.z); // streamed ground/shadow/sun ride the player (no-op when finite)
  lamp.position.set(active.x, 3.5 + (mode === 'foot' ? ay : 0), active.z);
  updateStreetlightPool(active.x, active.z);
  updateHeadlights(mode === 'driving' && carPose ? carPose : null);

  // Camera leads by the actual velocity vector so the car stays centred mid-powerslide
  // (world velocity diverges from heading); on foot, velocity is along facing.
  let camVx: number;
  let camVz: number;
  if (mode === 'driving' && carPose) {
    const v = vehicles.playerVelocity();
    camVx = v.vx;
    camVz = v.vz;
    // Ramming the end-of-street railings. The car is the only thing on the map
    // heavy enough to take them out, so this is also the only way either end of
    // 中山路 is ever open.
    const spd = Math.hypot(v.vx, v.vz);
    if (spd > 0.5) {
      const broke = session?.ramBarriers(carPose.x, carPose.z, v.vx / spd, v.vz / spd, spd) ?? 0;
      if (broke) sfx.crash();
    }
  } else {
    camVx = Math.cos(ah) * player.speed;
    camVz = -Math.sin(ah) * player.speed;
  }
  if (!(globalThis as unknown as { freezeCam?: boolean }).freezeCam) {
    if (mode === 'foot' && nanning && !heroShot) {
      const look = controls.consumeLook(frameDt);
      follow.pointerLocked = document.pointerLockElement != null;
      let nBlocks = nanning.heightGrid.query(ax, az, 14, camBlocks);
      for (let i = 0; i < furniture.length; i++) {
        const box = furniture[i];
        if (!box.camBlock) continue;
        camBlocks[nBlocks++] = box;
      }
      follow.updateOnFoot(
        ax,
        ay,
        az,
        ah,
        insideShop ? INTERIOR_CAM : STREET_CAM,
        frameDt,
        look.x,
        look.y,
        camBlocks,
        nBlocks,
        shopAir,
      );
    } else {
      controls.consumeLook(frameDt);
      follow.update(active.x, active.z, active.heading, mode === 'driving' ? CAR_CAM : FOOT_CAM, frameDt, camVx, camVz, ay);
    }
    // `?hero=1` frames the protagonist for a close-up. The chase cam runs first
    // so the rest of the frame is normal; this only overrides the final pose.
    if (heroShot && mode === 'foot') {
      env.camera.position.set(ax + 1.15, ay + 1.12, az + 1.0);
      env.camera.lookAt(ax, ay + 0.9, az);
      heroFill?.position.set(ax + 0.85, ay + 1.55, az + 0.65);
    }
  }

  const speedMph = mode === 'driving' ? toMph(vehicles.playerForwardSpeed()) : toMph(player.speed);
  // The health bar reads car integrity while driving, avatar health on foot.
  const shownHealth = mode === 'driving' ? vehicles.playerCarHealth() : health;
  if (HUD_ON) hud.update(speedMph, mode, active, vehicles.positions(), shownHealth, wasted);
  if (HUD_ON) hud.setRunOverCount(peds.runOverCount + (session?.crowd.runOvers ?? 0));
  if (HUD_ON) hud.setCarName(mode === 'driving' ? vehicles.playerCarName() : null);
  // Radio readout is a dashboard thing — only show it while driving (the audio
  // itself still fades out with distance as you walk away).
  // The car radio label belongs to the car; the street station shows on foot.
  const radioLabel =
    mode === 'driving' ? (radio ? radio.label() : '📻 OFF') : nnRadio.isOn ? nnRadio.label() : '';
  if (HUD_ON) hud.setRadio(radioLabel);
  if (HUD_ON) hud.setWanted(stars, wantedCooling);
  if (HUD_ON) hud.setClock(timeOfDay);
  if (HUD_ON) hud.setBusted(busted);

  if (session) {
    session.tick(
      frameDt, timeOfDay, player.x, player.z, mode === 'foot', heat,
      follow.yaw, env.scene, daylightFactor(timeOfDay), player.heading,
    );
    session.render(env.camera);
    if (HUD_ON) session.hud.setRadar(radarState());
    const nearCar = mode === 'foot' && vehicles.nearest(player.x, player.z, ENTER_DISTANCE) >= 0;
    session.hud.setMountHint(nearCar);
    const sprinting = mode === 'foot' && controls.sprint(true) && player.speed > 0.4;
    session.hud.setStamina(player.stamina, player.sim.staminaMax, sprinting || player.stamina < player.sim.staminaMax, frameDt);
  }

  const driving = mode === 'driving';
  if (driving) {
    sfx.setEngine(Math.abs(vehicles.playerForwardSpeed()) / vehicles.playerMaxSpeed(), 1);
    sfx.setScreech(Math.max(0, (vehicles.playerLateralSpeed() - 2) / 8));
    if (radio) radio.updateProximity(true, 0);
  } else {
    sfx.setScreech(0);
    // The car you left keeps idling and playing; both fade as you walk off.
    const dist =
      radioCarIndex !== null
        ? Math.hypot(player.x - vehicles.carPosition(radioCarIndex).x, player.z - vehicles.carPosition(radioCarIndex).z)
        : Infinity;
    const near = Math.max(0, 1 - dist / ENGINE_HEAR);
    sfx.setEngine(0, near * 0.6); // idle, quieter than under throttle
    if (radio) radio.updateProximity(false, dist);
  }

  env.setTimeOfDay(timeOfDay);
  const daylight = daylightFactor(timeOfDay);
  assets.setDaylight(daylight); // window/lamp lights off + glassy by day
  session?.applyDaylight(daylight);
  env.render();
  // Measure the gap between draws, not the time spent inside render(). WebGL is
  // asynchronous — the CPU hands the frame off and returns long before the GPU
  // is done — so timing the call itself only ever sees submission cost and
  // happily concludes that a GPU-bound scene is running fine. The interval
  // between frames is throttled by the compositor and does include the stall.
  const now = performance.now();
  const sinceDraw = (now - lastDrawAt) / 1000;
  lastDrawAt = now;
  if (env.adaptQuality(sinceDraw, adaptiveCap)) onQualityChanged?.();

  // Perf telemetry (watched in the smoke run; see performance-vigilance memory).
  if (frameDt > 0) perf.frameMs = perf.frameMs === 0 ? frameDt * 1000 : perf.frameMs * 0.9 + frameDt * 1000 * 0.1;
  perf.drawCalls = env.frameStats.calls;
  perf.triangles = env.frameStats.triangles;
  perf.geometries = env.renderer.info.memory.geometries;
  perf.textures = env.renderer.info.memory.textures;
}

interface Perf {
  frameMs: number;
  drawCalls: number;
  triangles: number;
  geometries: number;
  textures: number;
}
const perf: Perf = { frameMs: 0, drawCalls: 0, triangles: 0, geometries: 0, textures: 0 };

declare global {
  interface Window {
    __game?: {
      readonly mode: Mode;
      readonly health: number;
      readonly carHealth: number;
      readonly wasted: boolean;
      readonly busted: boolean;
      readonly runOverCount: number;
      readonly radioLabel: string;
      readonly streetRadio: {
        on: boolean;
        label: string;
        channel: string | null;
        cycles: number;
        context: string;
      };
      readonly wanted: number;
      readonly wantedCooling: boolean;
      readonly police: number;
      readonly timeOfDay: number;
      readonly paused: boolean;
      readonly radioReady: boolean;
      readonly carModel: string | null;
      readonly perf: Perf;
      readonly renderer: THREE.WebGLRenderer;
      readonly scene: THREE.Scene;
      vehicles: Vehicles;
      player: Player;
      peds: Pedestrians;
      city: typeof city;
      teleport(x: number, z: number, heading?: number): void;
      freeze(on: boolean): void;
      interiorProps(): { prop: string; shopId: string; x: number; z: number; w: number; d: number; h: number }[];
      /** Where the rider's body actually is, in world metres. A limb through
       *  the floor of a car is a number, not an opinion. */
      riderBox(): { min: [number, number, number]; max: [number, number, number] } | null;
      audit(): {
        name: string;
        minY: number;
        maxY: number;
        offCentre: number;
        x: number;
        z: number;
      }[];
      readonly interior: boolean;
      readonly camDist: number;
      readonly camBlocked: boolean;
      readonly camEye: { x: number; y: number; z: number };
    };
  }
}
window.__game = {
  get mode() {
    return mode;
  },
  get health() {
    return health;
  },
  get carHealth() {
    return vehicles.playerCarHealth();
  },
  get wasted() {
    return wasted;
  },
  get busted() {
    return busted;
  },
  get runOverCount() {
    return peds.runOverCount;
  },
  get radioLabel() {
    return radio ? radio.label() : '📻 OFF';
  },
  /** The street station, which is ours: synthesized, never streamed. */
  get streetRadio() {
    return {
      on: nnRadio.isOn,
      label: nnRadio.label(),
      channel: nnRadio.channel?.name ?? null,
      cycles: nnRadio.cycles,
      context: nnRadio.contextState,
    };
  },
  get wanted() {
    return stars;
  },
  get wantedCooling() {
    return wantedCooling;
  },
  get police() {
    return vehicles.activePoliceCount();
  },
  get timeOfDay() {
    return timeOfDay;
  },
  get paused() {
    return loop.isPaused();
  },
  /**
   * Freeze the simulation without opening the pause menu.
   *
   * `setPaused` is the player's pause and it brings up the menu with it, which
   * is exactly what a capture rig does not want — the menu would be in the
   * shot. This stops the world where it is and leaves the screen alone, so a
   * still can be composed of something the physics would not otherwise allow,
   * like a character held in mid-air.
   */
  freeze(on: boolean) {
    loop.setPaused(on);
  },
  get radioReady() {
    return radio !== null; // manifest fetched + tuner built
  },
  get carModel() {
    return vehicles.playerCarName();
  },
  get perf() {
    return perf;
  },
  /** The renderer, for profiling rigs that need to toggle passes at runtime. */
  get renderer() {
    return env.renderer;
  },
  /** The scene, for the same reason. */
  get scene() {
    return env.scene;
  },
  vehicles,
  player,
  peds,
  city,
  teleport(x: number, z: number, heading?: number) {
    placePlayer(x, z, heading);
    follow.snapBehind(player.heading, player.x, player.z, player.y, insideShop ? INTERIOR_CAM : STREET_CAM);
  },
  interiorProps() {
    return interiors?.props() ?? [];
  },
  /**
   * Ground-contact audit: what is sunk into the road, what is floating, and
   * what is drawn away from where the game thinks it is.
   *
   * Every vehicle, the player and every street neighbour, measured from the
   * real world-space bounding box of what is drawn — the same numbers a pixel
   * in a screenshot would show. `minY`/`maxY` are heights above the floor
   * under the body. Used by `scripts/nn-ground-audit.mjs`.
   */
  audit(): {
    name: string;
    minY: number;
    maxY: number;
    offCentre: number;
    x: number;
    z: number;
  }[] {
    const out: {
      name: string;
      minY: number;
      maxY: number;
      offCentre: number;
      x: number;
      z: number;
    }[] = [];
    const box = new THREE.Box3();
    const part = new THREE.Box3();
    const local = new THREE.Box3();
    const inv = new THREE.Matrix4();
    const add = (name: string, obj: THREE.Object3D, x: number, z: number): void => {
      obj.updateMatrixWorld(true);
      // Only what is drawn. A hidden speech bubble is a 3 m quad that tips
      // over with a body knocked flat, and it read as a person sunk 1 m into
      // the road. Skinned meshes are re-measured in their current pose.
      box.makeEmpty();
      obj.traverseVisible((o) => {
        const mesh = o as THREE.Mesh;
        if (!mesh.isMesh) return;
        const skinned = o as THREE.SkinnedMesh;
        if (skinned.isSkinnedMesh) {
          skinned.computeBoundingBox();
          part.copy(skinned.boundingBox!);
        } else {
          if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
          part.copy(mesh.geometry.boundingBox!);
        }
        box.union(part.applyMatrix4(o.matrixWorld));
      });
      if (box.isEmpty()) return;
      // Heights are measured from the floor under the body: the arcade is a
      // step up, and someone standing on it is not floating.
      const floor = nanning ? streetFloorAt(x, z) : 0;
      // The model's own centring, measured in the group's own frame: a car
      // that is simply driving is drawn a frame behind its physics, and that
      // is interpolation, not a model drawn away from its collision box.
      inv.copy(obj.matrixWorld).invert();
      local.copy(box).applyMatrix4(inv);
      const cx = (local.min.x + local.max.x) / 2;
      const cz = (local.min.z + local.max.z) / 2;
      out.push({
        name,
        minY: +(box.min.y - floor).toFixed(3),
        maxY: +(box.max.y - floor).toFixed(3),
        offCentre: +Math.hypot(cx, cz).toFixed(3),
        x: +x.toFixed(2),
        z: +z.toFixed(2),
      });
    };
    const cars = (vehicles as unknown as {
      cars: { group: THREE.Group; profile: { id: string }; active: boolean; x: number; z: number }[];
    }).cars;
    for (const c of cars) {
      if (!c.active) continue;
      add(`vehicle:${c.profile.id}`, c.group, c.x, c.z);
    }
    add('player', avatar, player.x, player.z);
    session?.crowd.talkers.forEach((t, i) => add(`npc:${i}${t.name ? ':' + t.name : ''}`, t.group, t.x, t.z));
    return out;
  },

  riderBox() {
    const root = clipRig?.group;
    if (!root) return null;
    // The box of a skinned mesh is its bind pose — arms out, and in this
    // model's case nonsense tall — so the head's own world position is the
    // honest number: it is what actually comes through the roof.
    let headY: number | null = null;
    root.updateMatrixWorld(true);
    root.traverse((o) => {
      if (!/head/i.test(o.name)) return;
      const y = o.getWorldPosition(new THREE.Vector3()).y;
      headY = headY === null ? y : Math.max(headY, y);
    });
    const b = new THREE.Box3().setFromObject(root);
    return {
      min: [+b.min.x.toFixed(3), +b.min.y.toFixed(3), +b.min.z.toFixed(3)],
      max: [+b.max.x.toFixed(3), +b.max.y.toFixed(3), +b.max.z.toFixed(3)],
      headY: headY === null ? null : +(headY as number).toFixed(3),
    };
  },
  get interior() {
    return insideShop;
  },
  get camDist() {
    return follow.eyeDistance;
  },
  get camBlocked() {
    return follow.eyeBlocked;
  },
  get camEye() {
    return { x: env.camera.position.x, y: env.camera.position.y, z: env.camera.position.z };
  },
};

function completeMission(p: { title: string; reward: number; line: string }): void {
  if (session && p.reward > 0) {
    session.shops.wallet.money += p.reward;
    session.shops.wallet.earned += p.reward;
  }
  session?.hud.toast(`✅ ${p.title}  完成！${p.reward > 0 ? ` +¥${p.reward}` : ''}`, '#2ee6a8');
  session?.hud.toast(p.line, '#ffd24a');
  sfx?.enterCar();
}

/**
 * The radar's picture of the street.
 *
 * The session knows the shops and the crowd; the game loop knows the cars and
 * the wanted level. The radar is the one place the two have to meet.
 */
function radarState(): RadarState | null {
  if (!session || !nanning) return null;
  const pose =
    mode === 'driving'
      ? vehicles.playerPose()
      : { x: player.x, z: player.z, heading: player.heading };
  if (!pose) return null;

  // Only what the radar can actually reach. Sixty shopfronts on a 300 m
  // street is a lot of blips to build every frame for a 168 px dish.
  const reach = RADAR_METRES * 1.3;
  const blips: RadarBlip[] = [];
  for (const s of session.shops.states) {
    if (Math.hypot(s.unit.x - pose.x, s.unit.z - pose.z) > reach) continue;
    const kind = s.broken ? 'shopBroken' : s.unit.nightOnly ? 'stall' : 'shop';
    blips.push({ x: s.unit.x, z: s.unit.z, kind });
  }
  for (const t of session.crowd.talkers) {
    if (Math.hypot(t.x - pose.x, t.z - pose.z) > reach) continue;
    blips.push({ x: t.x, z: t.z, kind: t.amount ? 'debtor' : 'person' });
  }
  for (const c of vehicles.carStates()) {
    // 'parked' includes the car you are sitting in — the player marker is
    // already drawn there.
    if (!c.active || c.role !== 'ai' && c.role !== 'police') continue;
    if (Math.hypot(c.x - pose.x, c.z - pose.z) > reach) continue;
    blips.push({ x: c.x, z: c.z, kind: c.role === 'police' ? 'police' : 'car', heading: c.heading });
  }

  return {
    x: pose.x,
    z: pose.z,
    heading: pose.heading,
    stars,
    blips,
    waypoint: session.target(),
    geometry: session.radarGeometry,
    time: performance.now() / 1000,
  };
}

const loop = new GameLoop(update, render);

/**
 * Resolution cap the adaptive controller scales down from. Kept separate from
 * `applyOptions` so a quality change from the menu resets the ladder to the top
 * instead of leaving it wherever the last auto-adjustment left it.
 */
let adaptiveCap = 2;
/** Timestamp of the previous draw, for the adaptive quality controller. */
let lastDrawAt = performance.now();
/** Set by the smoke test so a quality step can be reported. */
let onQualityChanged: (() => void) | null = null;

/** Push the current options everywhere they take live effect. */
function applyOptions(opts: GameOptions): void {
  sfx.setMasterVolume(opts.masterVolume);
  radio?.setMasterVolume(opts.masterVolume);
  nnRadio.setMasterVolume(opts.masterVolume);
  adaptiveCap = qualityPixelRatio(opts.quality);
  env.renderer.setPixelRatio(Math.min(window.devicePixelRatio, adaptiveCap));
  dayLength = opts.dayLength;
}
applyOptions(options);

const menu = new Menu(container, options, worldSeed, gameMode, {
  onResume: () => setPaused(false),
  onRestart: () => location.reload(),
  onPlay: () => {
    menu.close();
    loop.setPaused(false);
  },
  onNewGame: (seed) => {
    const p = new URLSearchParams(location.search);
    p.set('seed', String(seed));
    location.search = p.toString(); // reload → world rebuilt from the new seed
  },
  onModeChange: () => {}, // only 'explore' is playable yet (R033)
  onOptionsChange: (opts) => {
    applyOptions(opts);
    saveOptions(opts);
  },
});

function setPaused(p: boolean): void {
  if (p) menu.openAs('pause');
  else menu.close();
  loop.setPaused(p);
}

// Esc (keyboard) toggles the pause menu both ways — a DOM listener, so it fires
// even while the sim loop is frozen.
addEventListener('keydown', (e) => {
  // Pointer lock eats the first Escape (the browser unlocks). Don't also pause.
  if (e.code === 'Escape' && document.pointerLockElement) return;
  if (e.code === 'Escape') {
    if (document.getElementById('splash')) return;
    // Escape belongs to whatever is on top. The shop panel is a modal: close it
    // first, and only fall through to the pause menu once it is gone. Opening
    // the pause menu under an open shop panel is what left the player stuck.
    if (session?.hud.isPanelOpen) {
      session.hud.closePanel();
      return;
    }
    setPaused(!menu.isOpen());
  }
});

// Click the view to orbit. Touch uses the right-half drag instead.
env.renderer.domElement.addEventListener('mousedown', (e) => {
  if (e.button !== 0 || touch || mode !== 'foot' || menu.isOpen()) return;
  env.renderer.domElement.requestPointerLock?.();
});

// Gamepad Start toggles pause. Polled on its own rAF (not the sim loop, which is
// frozen while paused) so the pad can also close the menu.
let padStartDown = false;
const pollPause = (): void => {
  const pads = navigator.getGamepads ? navigator.getGamepads() : [];
  let start = false;
  for (const p of pads) if (p && p.buttons[9]?.pressed) start = true;
  if (start && !padStartDown && !document.getElementById('splash')) setPaused(!menu.isOpen());
  padStartDown = start;
  requestAnimationFrame(pollPause);
};
requestAnimationFrame(pollPause);

loop.start();
// Splash → on dismiss, unlock audio and raise the title menu (paused) until the
// player hits Play. The e2e harness's __skipSplash bypasses dismissal, so it
// never raises the menu and drops straight into the running game.
showSplash(container, () => {
  markGesture();
  menu.openAs('title');
  loop.setPaused(true);
});
