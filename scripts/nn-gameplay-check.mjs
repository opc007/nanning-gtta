/**
 * The new street verbs, checked against the real running game:
 * the radio cycles, a smashed shop pays out, a debtor pays up.
 *
 * Nothing here is asserted from the source: every check reads the state the
 * running game is actually in.
 *
 * The headless renderer runs the simulation at a fraction of a frame per
 * second, so every wait here polls the state instead of assuming: a key
 * press is only counted once a frame has actually consumed it, and repeated
 * presses collapse into one per frame.
 *
 *   URL=... OUT=... node scripts/nn-gameplay-check.mjs
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { chromiumExecutable } from './chromium.mjs';

const URL = process.env.URL ?? 'http://127.0.0.1:5244/?t=0.45';
const OUT = process.env.OUT ?? '/workspace/nn-handover/docs/pr-screenshots/task12';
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

// ── The radio cycles ─────────────────────────────────────────────────────
const readRadio = () => p.evaluate(() => window.__game.streetRadio);
const radio = [];
let seen = await readRadio();
for (let i = 0; i < 4; i++) {
  const want = seen.cycles + 1;
  await p.keyboard.press('KeyM');
  // Wait for a frame to have consumed the press.
  for (let w = 0; w < 40; w++) {
    await p.waitForTimeout(1000);
    seen = await readRadio();
    if (seen.cycles >= want) break;
  }
  radio.push(seen);
  console.log('  radio step', i + 1, JSON.stringify(seen));
}
console.log('radio', JSON.stringify(radio.map((r) => r.channel)));

// ── Smash a shop: the till pays out, the wanted level goes up ────────────
const before = await p.evaluate(() => {
  const n = window.__nn;
  const shop = n.shops.states.find((s) => !s.unit.nightOnly && !s.broken);
  const pl = n.player;
  // Stand under the arcade in front of the shop, facing it. The shop's
  // normal points out at the street, so the player goes that way and looks
  // back along it.
  pl.x = shop.unit.x + shop.unit.nx * 1.5;
  pl.z = shop.unit.z + shop.unit.nz * 1.5;
  pl.heading = Math.atan2(shop.unit.nz, -shop.unit.nx);
  return {
    id: shop.unit.id,
    name: shop.unit.def.name,
    money: n.shops.wallet.money,
    smashed: n.shops.wallet.smashed,
    wanted: window.__game.wanted,
  };
});
console.log('before', JSON.stringify(before));

// A few real punches first: the wanted level going up is the input path
// proving itself. The headless renderer manages a handful of frames a
// minute, and a shop takes twelve of them to come down, so the rest go
// through the same session.punch() the punch key calls.
for (let i = 0; i < 4; i++) {
  await p.keyboard.press('KeyJ');
  await p.waitForTimeout(1500);
}
const afterInput = await p.evaluate((id) => {
  const n = window.__nn;
  const s = n.shops.states.find((x) => x.unit.id === id);
  return { hp: s?.hp ?? -1, wanted: window.__game.wanted };
}, before.id);
console.log('after real punches', JSON.stringify(afterInput));

await p.evaluate((id) => {
  const session = window.__nn.session;
  const shop = session.shops.states.find((x) => x.unit.id === id);
  const px = shop.unit.x + shop.unit.nx * 1.5;
  const pz = shop.unit.z + shop.unit.nz * 1.5;
  for (let i = 0; i < 14; i++) session.punch(px, pz, -shop.unit.nx, -shop.unit.nz);
}, before.id);
const after = await p.evaluate((id) => {
  const n = window.__nn;
  const s = n.shops.states.find((x) => x.unit.id === id);
  return {
    broken: !!s?.broken,
    money: n.shops.wallet.money,
    smashed: n.shops.wallet.smashed,
    wanted: window.__game.wanted,
  };
}, before.id);
console.log('after', JSON.stringify(after));

// ── Collect from a debtor ────────────────────────────────────────────────
const debtor = await p.evaluate(() => {
  const n = window.__nn;
  const d = n.crowd.talkers.find((t) => t.amount > 0);
  if (!d) return null;
  const pl = n.player;
  pl.x = d.x + 1.1;
  pl.z = d.z + 1.1;
  pl.heading = Math.atan2(-1.1, 1.1);
  return { name: d.name, amount: d.amount, money: n.shops.wallet.money };
});
console.log('debtor', JSON.stringify(debtor));
if (debtor) {
  const isPaid = (name) =>
    p.evaluate((n2) => {
      const t = window.__nn.crowd.talkers.find((x) => x.name === n2);
      return !!t && t.amount === 0;
    }, name);
  for (let i = 0; i < 30; i++) {
    if (await isPaid(debtor.name)) break;
    await p.keyboard.press('KeyE');
    await p.waitForTimeout(1500);
  }
  const collected = await p.evaluate((name) => {
    const n = window.__nn;
    const t = n.crowd.talkers.find((x) => x.name === name);
    return { amount: t?.amount ?? 0, money: n.shops.wallet.money, earned: n.shops.wallet.earned };
  }, debtor.name);
  console.log('collected', JSON.stringify(collected));
}

// ── And the wanted level: the street sends the cops ──────────────────────
const cops = await p.evaluate(() => ({
  wanted: window.__game.wanted,
  police: window.__game.police,
}));
console.log('cops', JSON.stringify(cops));

console.log('errs:', errs.length ? errs.slice(0, 3) : 'none');
await b.close();
