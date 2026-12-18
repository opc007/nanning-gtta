/**
 * 乱按 — a monkey test.
 *
 * The headless renderer is slow, so a full playtest is not possible, but the
 * thing a real tester hits first is "I pressed a few keys and it broke". So
 * this walks the player up and down the street, presses every key the game
 * answers, and after each one checks that the page is still clean and the
 * simulation is still moving.
 *
 *   URL=... node scripts/nn-monkey.mjs
 */
import { chromium } from 'playwright';
import { chromiumExecutable } from './chromium.mjs';

const URL = process.env.URL ?? 'http://127.0.0.1:5244/?t=0.45';
const ACTIONS = Number(process.env.ACTIONS ?? 36);

const b = await chromium.launch({
  executablePath: chromiumExecutable(),
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--use-gl=angle', '--no-sandbox'],
});
const p = await b.newPage({ viewport: { width: 1280, height: 720 }, ignoreHTTPSErrors: true });
p.setDefaultTimeout(300000);
const errs = [];
p.on('pageerror', (e) => errs.push(String(e.message).slice(0, 200)));
p.on('console', (m) => {
  if (m.type() === 'error') errs.push('console: ' + m.text().slice(0, 200));
});

await p.goto(URL, { waitUntil: 'load' });
await p.waitForTimeout(6000);
await p.evaluate(() => window.__skipSplash?.());
await p.waitForFunction(() => !!window.__nn?.vehicles?.carStates, null, { timeout: 600000 });
console.log('world up');

// Every key the game answers, plus a few a tester would try anyway.
const KEYS = [
  'KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyE', 'KeyF', 'KeyJ', 'KeyG',
  'KeyM', 'KeyT', 'KeyC', 'Space', 'ShiftLeft', 'KeyR', 'BracketRight', 'Escape',
];

let seed = 20261218;
const rnd = () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 4294967296;
};

const state = () =>
  p.evaluate(() => ({
    t: window.__game.timeOfDay,
    mode: window.__game.mode,
    money: window.__nn.shops.wallet.money,
    job: window.__nn.session.missions.title(),
    gig: window.__nn.session.gig?.dropoffName ?? null,
    radio: window.__game.streetRadio.channel,
    wanted: window.__game.wanted,
    panel: window.__nn.session.hud.isPanelOpen,
    paused: window.__game.paused,
  }));

let last = await state();
let stuck = 0;
const seen = new Set();

for (let i = 0; i < ACTIONS; i++) {
  const key = KEYS[Math.floor(rnd() * KEYS.length)];
  // Every few actions, put the player somewhere new on the street: on the
  // carriageway, under the arcade, in the alley, at the far ends.
  if (i % 4 === 0) {
    await p.evaluate((n) => {
      const pl = window.__nn.player;
      const spots = [
        [1.6, -18], [-1.6, 30], [0, 0], [6.2, -70], [-6.2, 80],
        [2.4, -120], [-2.4, 120], [6.4, 10], [-6.4, -30], [1.7, 0],
      ];
      const s = spots[n % spots.length];
      pl.x = s[0];
      pl.z = s[1];
    }, i / 4);
  }
  await p.keyboard.press(key);
  await p.waitForTimeout(2200);
  const now = await state();
  seen.add(key);
  // Escape opens the pause menu, which stops the sim on purpose.
  const moving = now.paused ? true : now.t !== last.t;
  if (!moving) stuck += 1;
  last = now;
  console.log(
    String(i + 1).padStart(2),
    key.padEnd(13),
    moving ? 'ok ' : 'STUCK',
    `mode=${now.mode} ¥${now.money} job=${now.job || '-'} gig=${now.gig ?? '-'} radio=${now.radio ?? 'off'} ★${now.wanted}${now.panel ? ' panel' : ''}${now.paused ? ' paused' : ''}`,
  );
  if (now.paused) {
    // Close the menu again so the next action is not swallowed by it.
    await p.keyboard.press('Escape');
    await p.waitForTimeout(1500);
  }
}

console.log('keys tried:', [...seen].sort().join(' '));
console.log('stuck frames:', stuck);
console.log('errs:', errs.length ? errs.slice(0, 5) : 'none');
await b.close();