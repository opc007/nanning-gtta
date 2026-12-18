/**
 * The other half of the playtest: walking into a shop, taking a car, and the
 * night market.
 *
 *   URL=... OUT=... node scripts/nn-playtest2.mjs
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { chromiumExecutable } from './chromium.mjs';

const BASE = process.env.URL ?? 'http://127.0.0.1:5244/';
const OUT = process.env.OUT ?? '/workspace/nn-handover/docs/pr-screenshots/task15';
mkdirSync(OUT, { recursive: true });

const b = await chromium.launch({
  executablePath: chromiumExecutable(),
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--use-gl=angle', '--no-sandbox'],
});

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
};

async function open(url) {
  const p = await b.newPage({ viewport: { width: 1280, height: 720 }, ignoreHTTPSErrors: true });
  p.setDefaultTimeout(300000);
  const errs = [];
  p.on('pageerror', (e) => errs.push(String(e.message).slice(0, 160)));
  await p.goto(url, { waitUntil: 'load' });
  await p.waitForTimeout(6000);
  await p.evaluate(() => window.__skipSplash?.());
  for (let i = 0; i < 120; i++) {
    if (await p.evaluate(() => !!window.__nn?.vehicles?.carStates)) break;
    await p.waitForTimeout(2000);
  }
  await p.waitForTimeout(8000);
  return { p, errs };
}

// ── Into a shop ──────────────────────────────────────────────────────────
{
  const { p, errs } = await open(`${BASE}?t=0.45`);
  const shop = await p.evaluate(() => {
    const n = window.__nn;
    const s = n.shops.states.find((x) => !x.unit.nightOnly && !x.broken);
    const pl = n.player;
    // Through the door and into the room: the shopfront line is at |x| = 7.5
    // and the room is 8 m deep.
    pl.x = s.unit.x - s.unit.nx * 2.4;
    pl.z = s.unit.z;
    return { name: s.unit.def.name, x: pl.x, z: pl.z };
  });
  await p.waitForTimeout(20000);
  const inside = await p.evaluate(() => ({
    interior: window.__game.interior,
    x: window.__nn.player.x,
    z: window.__nn.player.z,
  }));
  check('walking into a shop puts you indoors', inside.interior === true, `${shop.name} at x=${inside.x.toFixed(1)}`);
  await p.screenshot({ path: `${OUT}/interior.png`, timeout: 600000 });
  console.log('  → interior');

  // ── Take a car ─────────────────────────────────────────────────────────
  const car = await p.evaluate(() => {
    const n = window.__nn;
    const cars = n.vehicles.cars ?? [];
    const c = cars.find((x) => x.active && x.role !== 'police' && x.profile?.id !== 'dianche');
    if (!c) return null;
    const pl = n.player;
    const rx = Math.sin(c.heading);
    const rz = Math.cos(c.heading);
    pl.x = c.x - rx * 1.8;
    pl.z = c.z - rz * 1.8;
    return { model: c.profile?.model ?? c.profile?.id, role: c.role, wanted: window.__game.wanted };
  });
  if (car) {
    await p.waitForTimeout(4000);
    for (let i = 0; i < 25; i++) {
      if ((await p.evaluate(() => window.__game.mode)) === 'driving') break;
      await p.keyboard.press('KeyF');
      await p.waitForTimeout(1500);
    }
    const mode = await p.evaluate(() => window.__game.mode);
    check('F gets into a car', mode === 'driving', car.model);
    const before = await p.evaluate(() => window.__nn.vehicles.playerPose());
    await p.keyboard.down('KeyW');
    await p.waitForTimeout(25000);
    await p.keyboard.up('KeyW');
    const after = await p.evaluate(() => window.__nn.vehicles.playerPose());
    const drove = before && after ? Math.hypot(after.x - before.x, after.z - before.z) : 0;
    check('the car drives', drove > 0.5, `moved ${drove.toFixed(2)} m`);
    const wanted = await p.evaluate(() => window.__game.wanted);
    check('taking a car off the street is a crime', car.role === 'ai' ? wanted > 0 : true, `★${wanted}`);
    for (let i = 0; i < 25; i++) {
      if ((await p.evaluate(() => window.__game.mode)) === 'foot') break;
      await p.keyboard.press('KeyF');
      await p.waitForTimeout(1500);
    }
    check('F gets out again', (await p.evaluate(() => window.__game.mode)) === 'foot');
  } else {
    check('a car is on the street to take', false, 'none found');
  }
  console.log('errs:', errs.length ? errs.slice(0, 3) : 'none');
  await p.close();
}

// ── The night market ─────────────────────────────────────────────────────
{
  const { p, errs } = await open(`${BASE}?t=0.79`);
  const night = await p.evaluate(() => ({
    nightOpen: window.__nn.session.nightOpen,
    hour: window.__game.timeOfDay * 24,
    stalls: window.__nn.shops.states.filter((s) => s.unit.nightOnly).length,
    focused: window.__nn.session.shops.focused?.unit.def.name ?? null,
  }));
  check('the night market is open at night', night.nightOpen === true, `${night.stalls} stalls, clock ${night.hour.toFixed(1)}h`);

  // Stand at the market and look down it.
  await p.evaluate(() => {
    const n = window.__nn;
    n.player.x = 1.6;
    n.player.z = -20;
    globalThis.freezeCam = true;
    n.camera.position.set(1.6, 2.4, -6);
    n.camera.lookAt(0.8, 1.1, -40);
  });
  await p.waitForTimeout(30000);
  await p.screenshot({ path: `${OUT}/night-market.png`, timeout: 600000 });
  console.log('  → night-market');
  console.log('errs:', errs.length ? errs.slice(0, 3) : 'none');
  await p.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
await b.close();
process.exit(failed.length ? 1 : 0);