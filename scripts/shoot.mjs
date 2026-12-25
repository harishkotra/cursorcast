// Capture live-view + replay screenshots with a real headless Chromium.
//   node scripts/shoot.mjs [runId]
import { chromium } from 'playwright-core';
import fs from 'node:fs';

fs.mkdirSync('screenshots', { recursive: true });
const browser = await chromium.launch({ args: ['--window-size=1400,950'] });
const page = await browser.newPage({ viewport: { width: 1400, height: 950 } });
await page.goto('http://localhost:8787/', { waitUntil: 'domcontentloaded' });
await page.evaluate(() => localStorage.setItem('cursorcast-cfg', JSON.stringify({ baseUrl: 'http://localhost:11434/v1', apiKey: '', model: 'qwen3:8b' })));
await page.reload({ waitUntil: 'domcontentloaded' });

const chip = page.locator('.chip', { hasText: 'Hacker News top story' }).first();
await chip.click();
await page.waitForFunction(() => document.querySelectorAll('.ribbon .line').length >= 2, null, { timeout: 90000 }).catch(() => {});
await page.waitForTimeout(800);
await page.screenshot({ path: 'screenshots/live.png' });
console.log('wrote screenshots/live.png');

const stopBtn = page.locator('button.stop');
if (await stopBtn.count()) {
  const t0 = Date.now();
  await stopBtn.click();
  await page.waitForFunction(() => /STOP latency: (\d+)ms/.test(document.body.innerText), null, { timeout: 10000 }).catch(() => {});
  console.log('UI STOP measured (click -> pill):', Date.now() - t0, 'ms');
  await page.waitForTimeout(1500);
}

const argId = process.argv[2];
let runId = argId;
if (!runId) {
  const runs = await (await fetch('http://localhost:8787/api/runs')).json();
  const withFrames = runs.find((r) => r.frames > 50) || runs[0];
  runId = withFrames?.id;
}
if (runId) {
  const rec = await (await fetch(`http://localhost:8787/api/runs/${runId}`)).json();
  console.log(`replay ${runId}: state=${rec.state} steps=${rec.steps} frames=${rec.frames.length} killMs=${rec.killMs} summary=${rec.summary}`);
  await page.goto(`http://localhost:8787/r/${runId}`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1200);
  const mid = Math.max(0, Math.floor(rec.frames.length / 2) - 1);
  await page.evaluate((i) => {
    const input = document.querySelector('input[type=range]');
    if (input) { input.value = String(i); input.dispatchEvent(new Event('input', { bubbles: true })); input.dispatchEvent(new Event('change', { bubbles: true })); }
  }, mid).catch(() => {});
  await page.waitForTimeout(800);
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(400);
  await page.screenshot({ path: 'screenshots/replay.png' });
  console.log('wrote screenshots/replay.png');
}
await browser.close();
