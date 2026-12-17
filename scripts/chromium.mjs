/**
 * Find a Chromium to drive.
 *
 * The old scripts pinned one machine's Playwright build
 * (chromium-1243/chrome-linux64/chrome). A fresh sandbox installs a
 * different build, and the rig died with "Executable doesn't exist" before
 * it ever drew a frame. So: look for whatever is actually installed, and
 * fall back to a system Chromium.
 */
import { existsSync, readdirSync } from 'node:fs';

export function chromiumExecutable() {
  const roots = [
    '/root/.cache/ms-playwright',
    '/home/ubuntu/.cache/ms-playwright',
    process.env.PLAYWRIGHT_BROWSERS_PATH,
  ].filter(Boolean);
  for (const root of roots) {
    let dirs = [];
    try {
      dirs = readdirSync(root);
    } catch {
      continue;
    }
    for (const d of dirs.filter((x) => x.startsWith('chromium-')).sort()) {
      const exe = `${root}/${d}/chrome-linux64/chrome`;
      if (existsSync(exe)) return exe;
    }
  }
  for (const exe of ['/usr/local/bin/chromium', '/usr/local/bin/google-chrome', '/usr/bin/chromium']) {
    if (existsSync(exe)) return exe;
  }
  return undefined;
}
