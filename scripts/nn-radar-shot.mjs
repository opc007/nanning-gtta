/**
 * The radar, the debtors and the delivery job — shot against the real
 * running game, never posed.
 *
 *   URL=... OUT=... node scripts/nn-radar-shot.mjs
 *
 * The headless renderer runs the simulation about five times slower than
 * wall clock, so every wait here is generous and every key press is polled
 * rather than assumed.
 */
import { chromium } from 'playwright';
import { chromiumExecutable } from './chromium.mjs';
import { mkdirSync, existsSync } from 'node:fs';

const EXE = chromiumExecutable();

const URL = process.env.URL ?? 'http://127.0.0.1:5244/?t=0.45';
const OUT = process.env.OUT ?? '/workspace/nn-handover/docs/pr-screenshots/task12';
mkdirSync(OUT, { recursive: true });

const b = await chromium.launch({
  executablePath: EXE,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--use-gl=angle', '--no-sandbox'],
});
const p = await b.newPage({ viewport: { width: 1280, height: 720 }, ignoreHTTPSErrors: true });
p.setDefaultTimeout(300000);
const errs = [];
p.on('pageerror', (e) => errs.push(e.message.split('\n')[0]));

await p.goto(URL, { waitUntil: 'load' });
await p.waitForTimeout(6000);
await p.evaluate(() => window.__skipSplash?.());
await p.waitForFunction(() => !!window.__nn?.vehicles?.carStates, null, { timeout: 600000 });
console.log('world up');

// ── What is actually on the street ───────────────────────────────────────
const facts = await p.evaluate(() => {
  const n = window.__nn;
  const talkers = n.crowd.talkers;
  const debtors = talkers.filter((t) => t.amount > 0);
  const canvas = [...document.querySelectorAll('canvas')].find((c) => c.style.borderRadius === '50%');
  return {
    people: talkers.length,
    debtors: debtors.length,
    amounts: debtors.map((d) => d.amount),
    radar: !!canvas,
    radarSize: canvas ? [canvas.width, canvas.height] : null,
    shops: n.shops.states.length,
    job: n.session.missions.title(),
  };
});
console.log('facts', JSON.stringify(facts));

// A canvas that exists but never drew is a canvas that shows nothing.
const painted = await p.evaluate(() => {
  const canvas = [...document.querySelectorAll('canvas')].find((c) => c.style.borderRadius === '50%');
  if (!canvas) return { ok: false, reason: 'no canvas' };
  const ctx = canvas.getContext('2d');
  const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  let lit = 0;
  for (let i = 3; i < data.length; i += 4) if (data[i] > 8) lit += 1;
  return { ok: lit > 500, lit, total: data.length / 4 };
});
console.log('painted', JSON.stringify(painted));

// ── Shot 1: the street, with the radar in the corner ────────────────────
await p.evaluate(() => {
  const n = window.__nn;
  n.player.x = 1.6;
  n.player.z = -18;
});
// The area card fades on sim time, and the headless renderer runs the
// simulation about five times slower than wall clock — so wait for the card
// to go, not for the frame rate.
await p.waitForTimeout(22000);
await p.screenshot({ path: `${OUT}/radar-street.png`, timeout: 600000 });
console.log('  → radar-street');

// ── Shot 2: a delivery job taken at the counter ──────────────────────────
// Fast-forward the job chain so the delivery is live, then take the order
// at the shop the way a player would: walk up and press E.
const setup = await p.evaluate(() => {
  const n = window.__nn;
  const m = n.session.missions;
  const shops = n.shops.states;
  const feed = (kind, count) => {
    const found = shops.filter((s) => !s.unit.nightOnly && s.unit.def.kind === kind);
    for (let i = 0; i < count; i += 1) {
      const tag = kind === 'noodle' ? 'eat' : kind === 'tea' ? 'drink' : 'snack';
      m.feed({ kind: tag, shopKind: kind, shopId: found[i].unit.id });
    }
  };
  feed('noodle', 3);
  feed('fenjiao', 2);
  feed('dessert', 1);
  feed('grill', 2);
  feed('tea', 1);
  m.feed({ kind: 'talk', debt: 1 });
  m.feed({ kind: 'talk', debt: 1 });
  m.feed({ kind: 'talk', debt: 1 });
  const spec = m.delivery();
  const pickup = shops.find((s) => s.unit.id === spec?.pickupShopId);
  const dropoff = shops.find((s) => s.unit.id === spec?.dropoffShopId);
  if (!pickup || !dropoff) return { ok: false, job: m.title() };
  const pl = n.player;
  pl.x = pickup.unit.x + pickup.unit.nx * 3.0;
  pl.z = pickup.unit.z + pickup.unit.nz * 3.0;
  // Face the shop.
  pl.heading = Math.atan2(pickup.unit.nz, -pickup.unit.nx);
  return {
    ok: true,
    job: m.title(),
    pickup: pickup.unit.def.name,
    dropoff: dropoff.unit.def.name,
    at: [pl.x, pl.z],
  };
});
console.log('setup', JSON.stringify(setup));
await p.waitForTimeout(5000);

// Press E until the order is in hand.
let taken = false;
for (let i = 0; i < 14 && !taken; i += 1) {
  await p.keyboard.press('KeyE');
  await p.waitForTimeout(1800);
  taken = await p.evaluate(() => !!window.__nn.session.delivery);
}
const delivery = await p.evaluate(() => {
  const d = window.__nn.session.delivery;
  const panel = window.__nn.session.hud.isPanelOpen;
  return d ? { ok: true, dropoff: d.dropoffName, fee: d.fee, panel } : { ok: false, panel };
});
console.log('delivery', JSON.stringify(delivery));

// Frame it: the counter, the player, and the order on screen. The camera
// has to stand in the carriageway — a camera under the arcade ends up
// inside a column, and the shot reads as a black bar across the picture.
const framed = await p.evaluate(() => {
  const n = window.__nn;
  const pl = n.player;
  globalThis.freezeCam = true;
  n.camera.position.set(0.6, 2.25, pl.z - 6.2);
  n.camera.lookAt(pl.x - 1.4, 1.25, pl.z + 0.6);
  return { x: pl.x, z: pl.z };
});
console.log('framed', JSON.stringify(framed));
await p.waitForTimeout(6000);
await p.screenshot({ path: `${OUT}/delivery-job.png`, timeout: 600000 });
console.log('  → delivery-job');

console.log('errs:', errs.length ? errs.slice(0, 3) : 'none');
await b.close();