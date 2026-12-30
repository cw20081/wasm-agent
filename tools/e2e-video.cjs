// Opt-in Playwright capture. Markers accompany the original browser video,
// so a long model response or a slow CI runner never shifts a cue.
const fs = require('node:fs');
const path = require('node:path');

function recording(name, viewport) {
  const root = process.env.E2E_VIDEO_DIR;
  const dir = root && path.join(root, name);
  if (dir) fs.mkdirSync(dir, { recursive: true });
  const starts = new WeakMap();
  return {
    options: dir ? { recordVideo: { dir, size: viewport } } : {},
    async mark(page, label, hold = 0) {
      if (!dir) return;
      const file = await page.video().path();
      const now = Date.now();
      if (!starts.has(page)) starts.set(page, now);
      const cue = { time: (now - starts.get(page)) / 1000, label };
      fs.appendFileSync(file + '.jsonl', JSON.stringify(cue) + '\n');
      if (hold) await page.waitForTimeout(hold);
    },
  };
}
module.exports = { recording };
