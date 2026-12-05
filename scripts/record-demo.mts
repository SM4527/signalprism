/**
 * Records docs/demo.gif from the sample stack. Run: npm run demo
 * Only ever talks to the sample stack on 127.0.0.1:8500; it first asserts the SAMPLE DATA banner is visible.
 * Needs the sample stack running (scripts/start.sh), Playwright Chromium and ffmpeg on PATH.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';

const BASE = 'http://127.0.0.1:8500';
const OUT = 'docs/demo.gif';
const VIEWPORT = { width: 1280, height: 800 };
const MAX_BYTES = 5 * 1024 * 1024;
const FRAMES = 4;

const work = mkdtempSync(path.join(tmpdir(), 'signalprism-demo-'));

const browser = await chromium.launch();
const context = await browser.newContext({
  viewport: VIEWPORT,
  colorScheme: 'dark',
  recordVideo: { dir: work, size: VIEWPORT },
});
const started = Date.now();
const page = await context.newPage();
await page.goto(`${BASE}/?days=365`);
await page.getByText('SAMPLE DATA').first().waitFor({ state: 'visible', timeout: 5000 });

// Pages are server-rendered (no skeletons): loaded means the signals table has rows. Remember when, to trim before it.
await page.getByTestId('signals-table').waitFor();
await page.locator('tbody tr').first().waitFor();
await page.waitForTimeout(300);
const loadedAt = (Date.now() - started) / 1000;

// Signal list, then show round trips so the HLCM row and its badge appear
await page.waitForTimeout(2000);
await page.getByLabel('Show round trips').check();
await page.getByRole('button', { name: 'Apply' }).click();
const hlcmRow = page.locator('tbody tr', { hasText: 'HLCM' }).first();
await hlcmRow.waitFor();
await page.getByText('Round trip', { exact: true }).first().waitFor();
await hlcmRow.scrollIntoViewIfNeeded();
await page.waitForTimeout(2500);

// HLCM ticker page with the Round trip badge
await page.goto(`${BASE}/ticker/HLCM`);
await page.getByText('Round trip', { exact: true }).first().waitFor();
await page.waitForTimeout(2500);

// ACMR: Valuation card, then the cluster, then back to the top for a seamless loop
await page.goto(`${BASE}/ticker/ACMR`);
await page.getByTestId('valuation-card').waitFor({ state: 'visible', timeout: 10_000 });
await page.waitForTimeout(2500);
await page.getByTestId('cluster').first().scrollIntoViewIfNeeded();
await page.waitForTimeout(1500);
await page.evaluate(() => window.scrollTo(0, 0));
await page.waitForTimeout(1000);

await context.close();
await browser.close();

const video = path.join(work, readdirSync(work).find((f) => f.endsWith('.webm'))!);
const palette = path.join(work, 'palette.png');
const filters = 'fps=10,scale=800:-1:flags=lanczos';
const ffmpeg = (...args: string[]) => execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...args]);

const trim = ['-ss', loadedAt.toFixed(2)]; // drop everything before the signals table was loaded
ffmpeg(...trim, '-i', video, '-vf', `${filters},palettegen=stats_mode=diff`, palette);
ffmpeg(...trim, '-i', video, '-i', palette, '-lavfi', `${filters}[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=5`, OUT);

const bytes = statSync(OUT).size;
const seconds = Number(
  execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', OUT]).toString(),
);

const framesDir = path.join(work, 'frames');
mkdirSync(framesDir);
const frames: string[] = [];
for (let i = 0; i < FRAMES; i++) {
  const file = path.join(framesDir, `frame-${i + 1}.png`);
  ffmpeg('-ss', String(((i + 0.5) * seconds) / FRAMES), '-i', OUT, '-frames:v', '1', file);
  frames.push(file);
}

console.log(`wrote ${path.resolve(OUT)}: ${(bytes / 1024 / 1024).toFixed(2)} MB, ${seconds.toFixed(1)} s`);
console.log(`frames to check:\n${frames.join('\n')}`);
if (bytes > MAX_BYTES) {
  console.error('GIF is over 5 MB: lower fps or width in scripts/record-demo.mts and rerun');
  process.exit(1);
}
