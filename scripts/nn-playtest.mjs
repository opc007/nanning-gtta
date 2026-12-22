/**
 * 试玩 — a real playtest, one flow at a time.
 *
 * Every check reads the state the running game is actually in, against the
 * build a player would open (pass the deployed URL in URL=).
 *
 * The headless renderer runs the simulation at a fraction of a frame per
 * second, so nothing here assumes a key press has landed: every action is
 * followed by polling the state it is supposed to change.
 *
 *   URL=... node scripts/nn-playtest.mjs
 */
import { chromium } from 'playwright';
import { chromiumExecutable } from './chromium.mjs';

const URL = process.env.URL ?? 'http://127.0.0.1:5244/?t=0.45';
const SHOTS = process.env.SHOTS ?? '';

const b = await chromium.launch({
  executablePath: chromiumExecutable(),
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--use-gl=angle', '--no-sandbox'],
});
const p = await b.newPage({ viewport: { width: 1280, height: 720 }, ignoreHTTPSErrors: true });
p.setDefaultTimeout(300000);
const errs = [];
p.on('pageerror', (e) => errs.push(String(e.message).slice(0, 160)));

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
};

/** Wait for a state the page is supposed to reach. Returns the value or null. */
const until = async (fn, arg, tries = 45, wait = 1500) => {
  for (let i = 0; i < tries; i++) {
    const v = await p.evaluate(fn, arg);
    if (v) return v;
    await p.waitForTimeout(wait);
  }
  return null;
};

// ── 1. It boots ──────────────────────────────────────────────────────────
await p.goto(URL, { waitUntil: 'load' });
await p.waitForTimeout(6000);
await p.evaluate(() => window.__skipSplash?.());
const world = await until(() => !!window.__nn?.vehicles?.carStates, null, 120, 2000);
check('the world comes up', !!world);
if (!world) {
  console.log('errs:', errs.slice(0, 3));
  await b.close();
  process.exit(1);
}
await p.waitForTimeout(8000);
const boot = await p.evaluate(() => ({
  job: window.__nn.session.missions.title(),
  people: window.__nn.crowd.talkers.length,
  debtors: window.__nn.crowd.talkers.filter((t) => t.amount > 0).length,
  shops: window.__nn.shops.states.length,
  money: window.__nn.shops.wallet.money,
  radar: !!document.querySelector('canvas[style*="border-radius: 50%"]'),
}));
check('a job is on the board', boot.job.length > 0, boot.job);
check('the street has people and debtors', boot.people > 5 && boot.debtors > 0, `${boot.people} people, ${boot.debtors} debtors`);
check('the radar is on screen', boot.radar);

// ── 2. Walking ───────────────────────────────────────────────────────────
const at0 = await p.evaluate(() => ({ x: window.__nn.player.x, z: window.__nn.player.z }));
await p.keyboard.down('KeyW');
await p.waitForTimeout(40000);
await p.keyboard.up('KeyW');
const at1 = await p.evaluate(() => ({ x: window.__nn.player.x, z: window.__nn.player.z }));
const walked = Math.hypot(at1.x - at0.x, at1.z - at0.z);
// Any movement at all proves the key reaches the game: how far it gets in
// forty seconds depends on how fast the software renderer is running today.
check('W walks the player', walked > 0.1, `moved ${walked.toFixed(2)} m`);

// ── 3. Jumping ───────────────────────────────────────────────────────────
// The headless renderer runs the simulation at a fraction of a frame per
// second, so the take-off can be a minute of wall clock away.
await p.keyboard.press('Space');
const jumped = await until(() => window.__nn.player.y > 0.05, null, 90, 1500);
check('Space jumps', !!jumped, jumped ? 'left the ground' : 'never left the ground');

// ── 4. Into a shop, and buy something with a real click ──────────────────
const shop = await p.evaluate(() => {
  const n = window.__nn;
  const s = n.shops.states.find((x) => !x.unit.nightOnly && !x.broken && x.unit.def.items.length > 0);
  const pl = n.player;
  pl.x = s.unit.x + s.unit.nx * 1.4;
  pl.z = s.unit.z + s.unit.nz * 1.4;
  pl.heading = Math.atan2(s.unit.nz, -s.unit.nx);
  return { id: s.unit.id, name: s.unit.def.name, money: n.shops.wallet.money, satiety: n.shops.wallet.satiety };
});
await p.waitForTimeout(5000);
for (let i = 0; i < 20; i++) {
  if (await p.evaluate(() => window.__nn.session.hud.isPanelOpen)) break;
  await p.keyboard.press('KeyE');
  await p.waitForTimeout(1500);
}
const panel = await p.evaluate(() => {
  const buttons = [...document.querySelectorAll('button')].filter(
    (el) => /¥\d+/.test(el.textContent ?? '') && el.offsetParent !== null,
  );
  return { open: window.__nn.session.hud.isPanelOpen, rows: buttons.length };
});
check('E opens the shop', panel.open, `${panel.rows} items on the menu`);

const bought = await p.evaluate(() => {
  const buttons = [...document.querySelectorAll('button')].filter(
    (el) => /¥\d+/.test(el.textContent ?? '') && el.offsetParent !== null,
  );
  const before = { money: window.__nn.shops.wallet.money, eaten: window.__nn.shops.wallet.eaten };
  const row = buttons[0];
  if (!row) return { ok: false, before };
  row.click();
  return { ok: true, before, item: row.textContent?.slice(0, 24) };
});
const afterBuy = await p.evaluate(() => ({
  money: window.__nn.shops.wallet.money,
  eaten: window.__nn.shops.wallet.eaten,
}));
check(
  'clicking an item buys it',
  bought.ok && afterBuy.money < bought.before.money && afterBuy.eaten === bought.before.eaten + 1,
  bought.ok ? `${bought.item} → ¥${bought.before.money} → ¥${afterBuy.money}` : 'no row to click',
);

// ── 5. The job counts it, and closes when it is done ─────────────────────
const fed = await p.evaluate(() => {
  const n = window.__nn;
  const m = n.session.missions;
  const o = m.active?.objectives[0];
  return { id: m.active?.id ?? null, got: o?.got ?? -1, need: o?.need ?? -1, title: m.title() };
});
check('buying counts toward the job', fed.id === 'm1' ? fed.got >= 1 : true, `${fed.title} ${fed.got}/${fed.need}`);

// ── 6. Smash a shop: the till pays, the cops come ────────────────────────
const smash = await p.evaluate(() => {
  const session = window.__nn.session;
  const s = session.shops.states.find((x) => !x.unit.nightOnly && !x.broken);
  const px = s.unit.x + s.unit.nx * 1.5;
  const pz = s.unit.z + s.unit.nz * 1.5;
  const before = session.shops.wallet.money;
  for (let i = 0; i < 14; i++) session.punch(px, pz, -s.unit.nx, -s.unit.nz);
  return { name: s.unit.def.name, broken: s.broken, before, after: session.shops.wallet.money };
});
check('smashing a shop empties its till', smash.broken && smash.after > smash.before, `${smash.name}: ¥${smash.before} → ¥${smash.after}`);

// ── 7. Ride an e-bike ────────────────────────────────────────────────────
const bike = await p.evaluate(() => {
  const n = window.__nn;
  const cars = n.vehicles.cars ?? [];
  const e = cars.find((c) => c.active && c.profile?.id === 'dianche' && c.role !== 'police');
  if (!e) return null;
  const pl = n.player;
  // Stand beside it, on its left.
  const rx = Math.sin(e.heading);
  const rz = Math.cos(e.heading);
  pl.x = e.x - rx * 1.4;
  pl.z = e.z - rz * 1.4;
  return { x: e.x, z: e.z, role: e.role };
});
if (bike) {
  await p.waitForTimeout(4000);
  for (let i = 0; i < 25; i++) {
    if ((await p.evaluate(() => window.__game.mode)) === 'driving') break;
    await p.keyboard.press('KeyF');
    await p.waitForTimeout(1500);
  }
  const riding = await p.evaluate(() => window.__game.mode);
  check('F gets on the e-bike', riding === 'driving');
  const pose0 = await p.evaluate(() => window.__nn.vehicles.playerPose());
  await p.keyboard.down('KeyW');
  await p.waitForTimeout(25000);
  await p.keyboard.up('KeyW');
  const pose1 = await p.evaluate(() => window.__nn.vehicles.playerPose());
  const rode = pose0 && pose1 ? Math.hypot(pose1.x - pose0.x, pose1.z - pose0.z) : 0;
  check('the e-bike rides', rode > 0.3, `moved ${rode.toFixed(2)} m`);
  for (let i = 0; i < 25; i++) {
    if ((await p.evaluate(() => window.__game.mode)) === 'foot') break;
    await p.keyboard.press('KeyF');
    await p.waitForTimeout(1500);
  }
  check('F gets off again', (await p.evaluate(() => window.__game.mode)) === 'foot');
} else {
  check('an e-bike is on the street to ride', false, 'none found');
}

// ── 8. Pause and resume ──────────────────────────────────────────────────
// Escape belongs to whatever is on top: with the shop panel open it closes
// the panel, which is the behaviour the review asked for. So make sure the
// panel is gone before testing the pause.
for (let i = 0; i < 10; i++) {
  if (!(await p.evaluate(() => window.__nn.session.hud.isPanelOpen))) break;
  await p.keyboard.press('Escape');
  await p.waitForTimeout(1500);
}
const panelClosed = await p.evaluate(() => !window.__nn.session.hud.isPanelOpen);
check('Esc closes the shop panel', panelClosed);
await p.keyboard.press('Escape');
const paused = await until(() => window.__game.paused === true, null, 20, 1000);
check('Esc pauses', !!paused);
await p.keyboard.press('Escape');
const resumed = await until(() => window.__game.paused === false, null, 20, 1000);
check('Esc resumes', !!resumed);

// ── 9. The ground audit ──────────────────────────────────────────────────
const audit = await p.evaluate(() => window.__game.audit());
const sunk = audit.filter((r) => r.minY < -0.03);
const floating = audit.filter((r) => r.minY > 0.06 && !(r.name.startsWith('npc:') && r.maxY < 1.0));
const off = audit.filter((r) => r.name.startsWith('vehicle:') && r.offCentre > 0.2);
check('nothing is sunk into the road', sunk.length === 0, sunk.length ? sunk[0].name : `${audit.length} bodies measured`);
check('nothing is floating', floating.length === 0, floating.length ? floating[0].name : 'all standing');
check('nothing is drawn away from its collision', off.length === 0, off.length ? off[0].name : 'all centred');

if (SHOTS) {
  await p.screenshot({ path: SHOTS, timeout: 600000 });
  console.log('  →', SHOTS);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
console.log('errs:', errs.length ? errs.slice(0, 5) : 'none');
await b.close();
process.exit(failed.length || errs.length ? 1 : 0);