/**
 * 跑腿 — the repeatable delivery gigs, checked against the real running game.
 *
 * Take a gig with the T key at a shop, hand it in with E at another, and
 * watch the money. Then the safety valve: wreck the shops a job needs and the
 * chain has to move on instead of wedging.
 *
 *   URL=... OUT=... node scripts/nn-gig-check.mjs
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { chromiumExecutable } from './chromium.mjs';

const URL = process.env.URL ?? 'http://127.0.0.1:5244/?t=0.45';
const OUT = process.env.OUT ?? '/workspace/nn-handover/docs/pr-screenshots/task13';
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
console.log('world up');

// ── Take a gig at a shop, with the key a player would use ────────────────
const at = await p.evaluate(() => {
  const n = window.__nn;
  const shop = n.shops.states.find((s) => !s.unit.nightOnly && !s.broken);
  const pl = n.player;
  pl.x = shop.unit.x + shop.unit.nx * 1.5;
  pl.z = shop.unit.z + shop.unit.nz * 1.5;
  pl.heading = Math.atan2(shop.unit.nz, -shop.unit.nx);
  return { shop: shop.unit.def.name, money: n.shops.wallet.money };
});
console.log('at', JSON.stringify(at));
// The shop only becomes the focused one once a frame has run, so a T press
// sent in the same instant as the teleport would land on nothing.
await p.waitForTimeout(5000);

let gig = null;
for (let i = 0; i < 30 && !gig; i++) {
  await p.keyboard.press('KeyT');
  await p.waitForTimeout(1500);
  gig = await p.evaluate(() => window.__nn.session.gig);
}
console.log('gig', JSON.stringify(gig));

const shown = await p.evaluate(() => {
  const n = window.__nn;
  const chip = [...document.querySelectorAll('div')].find((d) => d.textContent?.includes('跑腿：送到'));
  return {
    chip: chip?.textContent ?? null,
    target: n.session.target(),
    beacon: n.session.gig ? true : false,
  };
});
console.log('shown', JSON.stringify(shown));

// ── Hand it in at the drop-off ───────────────────────────────────────────
if (gig) {
  const drop = await p.evaluate((id) => {
    const n = window.__nn;
    const shop = n.shops.states.find((s) => s.unit.id === id);
    const pl = n.player;
    pl.x = shop.unit.x + shop.unit.nx * 1.5;
    pl.z = shop.unit.z + shop.unit.nz * 1.5;
    pl.heading = Math.atan2(shop.unit.nz, -shop.unit.nx);
    return { name: shop.unit.def.name, money: n.shops.wallet.money };
  }, gig.dropoffId);
  console.log('drop', JSON.stringify(drop));

  // The picture: the drop-off's beacon, the gig chip, the radar pointing at
  // it. The camera stands in the carriageway — under the arcade it ends up
  // inside a column.
  // Let the street settle first: the shop has to become the focused one, and
  // the area card has to fade (it runs on sim time, and the headless
  // renderer runs the simulation several times slower than wall clock).
  await p.waitForTimeout(45000);
  await p.evaluate(() => {
    const n = window.__nn;
    const pl = n.player;
    globalThis.freezeCam = true;
    n.camera.position.set(1.2, 2.5, pl.z - 7.2);
    n.camera.lookAt(pl.x - 0.6, 1.1, pl.z + 1.2);
  });
  await p.waitForTimeout(9000);
  await p.screenshot({ path: `${OUT}/gig-drop.png`, timeout: 600000 });
  console.log('  → gig-drop');

  let paid = false;
  for (let i = 0; i < 30 && !paid; i++) {
    await p.keyboard.press('KeyE');
    await p.waitForTimeout(1500);
    paid = await p.evaluate(() => window.__nn.session.gig === null);
  }
  const after = await p.evaluate(() => ({
    money: window.__nn.shops.wallet.money,
    earned: window.__nn.shops.wallet.earned,
    gig: window.__nn.session.gig,
    panel: window.__nn.session.hud.isPanelOpen,
  }));
  console.log('handed in', JSON.stringify({ paid, ...after }));
}

// ── The safety valve: a job that can no longer be done is dropped ────────
const valve = await p.evaluate(() => {
  const n = window.__nn;
  const session = n.session;
  const before = session.missions.active?.id ?? null;
  // Wreck every shop of the kind the active job still needs.
  const kinds = new Set(
    (session.missions.active?.objectives ?? []).map((o) => o.match),
  );
  let wrecked = 0;
  for (const s of session.shops.states) {
    if (s.broken || !kinds.has(s.unit.def.kind)) continue;
    const px = s.unit.x + s.unit.nx * 1.5;
    const pz = s.unit.z + s.unit.nz * 1.5;
    for (let i = 0; i < 14 && !s.broken; i++) session.punch(px, pz, -s.unit.nx, -s.unit.nz);
    if (s.broken) wrecked += 1;
  }
  return { before, after: session.missions.active?.id ?? null, wrecked };
});
console.log('valve', JSON.stringify(valve));

console.log('errs:', errs.length ? errs.slice(0, 3) : 'none');
await b.close();