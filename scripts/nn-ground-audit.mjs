/**
 * 贴地审计 — what is sunk into the road, what floats, what is drawn away
 * from where the game thinks it is.
 *
 * Measures the real world-space bounding box of every vehicle, the player
 * and every street neighbour, and flags anything that is not standing on the
 * ground it is supposed to be on. This is the check that caught the e-bike
 * with its wheels under the road.
 *
 *   URL=... node scripts/nn-ground-audit.mjs
 */
import { chromium } from 'playwright';
import { chromiumExecutable } from './chromium.mjs';

const URL = process.env.URL ?? 'http://127.0.0.1:5244/?t=0.45';
/** Below this a body is in the road. */
const SINK = -0.03;
/** Above this something that should stand on the ground is floating. */
const FLOAT = 0.06;
/** Further than this the picture and the collision are different places. */
const OFF_CENTRE = 0.2;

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
// The scooter model arrives asynchronously; audit before it has loaded and
// every e-bike reads as the procedural stand-in.
await p.waitForTimeout(8000);

const rows = await p.evaluate(() => window.__game.audit());
console.log('measured', rows.length, 'bodies');

const bad = [];
for (const r of rows) {
  // A neighbour on your shoulder or on the floor is not standing on anything.
  if (r.name.startsWith('npc:') && r.maxY < 1.0) continue;
  const problems = [];
  if (r.minY < SINK) problems.push(`sunk ${(-r.minY).toFixed(2)} m`);
  if (r.minY > FLOAT) problems.push(`floating ${r.minY.toFixed(2)} m`);
  if (r.name.startsWith('vehicle:') && r.offCentre > OFF_CENTRE) {
    problems.push(`drawn ${r.offCentre.toFixed(2)} m from its own collision`);
  }
  if (problems.length) bad.push({ ...r, problems });
}

const kinds = new Map();
for (const r of rows) {
  const k = r.name.split(':').slice(0, 2).join(':');
  const cur = kinds.get(k) ?? { n: 0, min: Infinity, max: -Infinity };
  cur.n += 1;
  cur.min = Math.min(cur.min, r.minY);
  cur.max = Math.max(cur.max, r.maxY);
  kinds.set(k, cur);
}
for (const [k, v] of [...kinds].sort()) {
  console.log(`${k.padEnd(22)} ×${String(v.n).padEnd(3)} minY ${v.min.toFixed(3)} … maxY ${v.max.toFixed(2)}`);
}

if (bad.length === 0) {
  console.log('\nclean: nothing sunk, nothing floating, nothing drawn off its collision');
} else {
  console.log(`\n${bad.length} problem(s):`);
  for (const r of bad.slice(0, 20)) {
    console.log(`  ${r.name.padEnd(26)} minY ${r.minY.toFixed(3)} maxY ${r.maxY.toFixed(2)} off ${r.offCentre.toFixed(2)} — ${r.problems.join(', ')}`);
  }
}

console.log('errs:', errs.length ? errs.slice(0, 3) : 'none');
await b.close();
process.exit(bad.length ? 1 : 0);