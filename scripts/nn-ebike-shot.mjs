/**
 * The e-bike, from the side and low, so the wheels and the road are both in
 * the picture. This is the still that caught the wheels under the ground.
 *
 *   URL=... OUT=... node scripts/nn-ebike-shot.mjs
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { chromiumExecutable } from './chromium.mjs';

const URL = process.env.URL ?? 'http://127.0.0.1:5244/?t=0.45';
const OUT = process.env.OUT ?? '/workspace/nn-handover/docs/pr-screenshots/task14';
mkdirSync(OUT, { recursive: true });

const b = await chromium.launch({
  executablePath: chromiumExecutable(),
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--use-gl=angle', '--no-sandbox'],
});
const p = await b.newPage({ viewport: { width: 1280, height: 720 }, ignoreHTTPSErrors: true });
p.setDefaultTimeout(300000);
const errs = [];
p.on('pageerror', (e) => errs.push(String(e.message).slice(0, 160)));

await p.goto(URL, { waitUntil: 'load' });
await p.waitForTimeout(6000);
await p.evaluate(() => window.__skipSplash?.());
await p.waitForFunction(() => !!window.__nn?.vehicles?.carStates, null, { timeout: 600000 });
// The scooter GLB arrives asynchronously.
await p.waitForTimeout(9000);

const found = await p.evaluate(() => {
  const n = window.__nn;
  const cars = n.vehicles.cars ?? [];
  const bikes = cars.filter((c) => c.active && c.profile?.id === 'dianche');
  // On the food street, not out on the cross road: the street is the
  // picture, and the cross road is a flat horizon with nothing in it.
  const onStreet = bikes.filter((c) => Math.abs(c.x) < 5 && Math.abs(c.z) < 150);
  // A parked one stays put while the still is set up.
  const bike = onStreet.find((c) => c.role === 'parked') ?? onStreet[0] ?? bikes[0];
  if (!bike) return null;
  // Stop the world so it cannot drive off between the frame and the picture.
  window.__game.freeze(true);
  const h = bike.heading;
  // To the bike's side, low, so the wheels and the road are both in frame.
  const rx = Math.sin(h);
  const rz = Math.cos(h);
  globalThis.freezeCam = true;
  n.camera.position.set(bike.x + rx * 2.9, 0.62, bike.z + rz * 2.9);
  n.camera.lookAt(bike.x, 0.5, bike.z);
  return { x: bike.x, z: bike.z, heading: h, role: bike.role, bikes: bikes.length };
});
console.log('bike', JSON.stringify(found));
if (!found) {
  console.log('no e-bike on the street');
  await b.close();
  process.exit(1);
}

await p.waitForTimeout(9000);
const audit = await p.evaluate(() => {
  const rows = window.__game.audit();
  const bike = rows.find((r) => r.name === 'vehicle:dianche');
  return { all: rows.length, bike: bike ?? null };
});
console.log('audit', JSON.stringify(audit));

await p.screenshot({ path: `${OUT}/ebike-ground.png`, timeout: 600000 });
console.log('  → ebike-ground');
console.log('errs:', errs.length ? errs.slice(0, 3) : 'none');
await b.close();