// Someone watching along: drives a playing lecture through scripts/margin, the
// way an assistant on a call would, and checks the video really does it.
//
//   python scripts/e2e/make_lecture.py /tmp/lec && node scripts/e2e/companion-check.mjs /tmp/lec [shots]
import { execFile, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const lectureDir = path.resolve(process.argv[2] || '');
const outDir = process.argv[3] && path.resolve(process.argv[3]);
if (!existsSync(path.join(lectureDir, 'index.html'))) throw new Error('Give it a folder made by make_lecture.py');
const PAGE_PORT = 8796;
const TEST_PORT = 8777;
const SIDECAR = `http://localhost:${TEST_PORT}`;
const work = path.join(os.tmpdir(), `margin-companion-${Date.now()}`);
const vault = path.join(work, 'vault');
mkdirSync(path.join(vault, '.obsidian'), { recursive: true });
if (outDir) mkdirSync(outDir, { recursive: true });

const ext = path.join(work, 'extension');
cpSync(path.join(ROOT, 'extension'), ext, { recursive: true });
const manifest = JSON.parse(readFileSync(path.join(ext, 'manifest.json'), 'utf8'));
manifest.host_permissions.push(`http://localhost:${PAGE_PORT}/*`, `${SIDECAR}/*`);
manifest.content_scripts[0].matches.push(`http://localhost:${PAGE_PORT}/*`);
writeFileSync(path.join(ext, 'manifest.json'), JSON.stringify(manifest));
writeFileSync(path.join(ext, 'background.js'), readFileSync(path.join(ext, 'background.js'), 'utf8').replace("'http://localhost:8766'", `'${SIDECAR}'`));

const types = { '.html': 'text/html', '.mp4': 'video/mp4', '.vtt': 'text/vtt' };
const server = http.createServer((req, res) => {
  const file = path.join(lectureDir, decodeURIComponent(req.url.split('?')[0]).slice(1) || 'index.html');
  if (!file.startsWith(lectureDir) || !existsSync(file)) { res.writeHead(404).end(); return; }
  const data = readFileSync(file);
  const m = req.headers.range?.match(/bytes=(\d+)-(\d*)/);
  const [a, b] = m ? [Number(m[1]), m[2] ? Number(m[2]) : data.length - 1] : [0, data.length - 1];
  res.writeHead(m ? 206 : 200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Accept-Ranges': 'bytes',
    'Content-Length': b - a + 1, ...(m ? { 'Content-Range': `bytes ${a}-${b}/${data.length}` } : {}) });
  res.end(data.subarray(a, b + 1));
}).listen(PAGE_PORT);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const margin = (...args) => new Promise((done) => {
  execFile(path.join(ROOT, 'scripts/margin'), args, { env: { ...process.env, MARGIN_URL: SIDECAR } }, (e, out, err) => done((out || err).trim()));
});
let bad = 0;
const check = (what, ok, more = '') => { if (!ok) bad += 1; console.log(`[companion] ${ok ? 'ok  ' : 'FAIL'} ${what} ${more}`); };

const side = spawn(path.join(ROOT, 'venv/bin/python'), ['-m', 'uvicorn', 'sidecar.main:app', '--port', String(TEST_PORT)], {
  cwd: ROOT, stdio: 'ignore', env: { ...process.env, MARGIN_VAULT_PATH: vault, MARGIN_SESSIONS_PATH: path.join(work, 'sessions') } });
let browser;
try {
  for (let i = 0; i < 80 && !(await fetch(`${SIDECAR}/health`).then((r) => r.ok).catch(() => false)); i++) await sleep(250);
  check('says so when nothing is being watched', /No lecture is open/.test(await margin('now')));
  const base = path.join(os.homedir(), '.cache/puppeteer/chrome');
  const version = readdirSync(base).filter((d) => d.startsWith('mac_arm-')).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0];
  browser = await puppeteer.launch({ pipe: true, enableExtensions: [ext], headless: 'new',
    executablePath: path.join(base, version, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
    args: ['--autoplay-policy=no-user-gesture-required', `--user-data-dir=${path.join(work, 'profile')}`], defaultViewport: { width: 1500, height: 920 } });
  const page = await browser.newPage();
  await page.goto(`http://localhost:${PAGE_PORT}/index.html`, { waitUntil: 'load' });
  await page.waitForFunction(() => document.querySelector('video')?.readyState >= 1);
  const worker = await (await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('background.js'))).worker();
  await worker.evaluate(async (port) => {
    const [tab] = await chrome.tabs.query({ url: `http://localhost:${port}/*` });
    await chrome.tabs.sendMessage(tab.id, { type: 'margin:toggle' });
  }, PAGE_PORT);
  const shadow = (js) => page.evaluate(`(() => { const r = document.querySelector('margin-panel')?.shadowRoot; if (!r) return null; ${js} })()`);
  const video = () => page.evaluate(() => { const v = document.querySelector('video'); return { t: v.currentTime, paused: v.paused }; });
  const until = async (fn, ms = 8000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await fn()) return true; return false; };
  await until(() => shadow("return /Capture/.test(r.getElementById('primary')?.textContent)"), 15000);
  await sleep(500);
  await shadow("r.getElementById('primary').click(); return true;");
  await page.evaluate(() => { const v = document.querySelector('video'); v.currentTime = 20; v.play(); });
  check('sees the lecture', await until(async () => /The video is playing at/.test(await margin('now')), 15000));
  await sleep(6000);
  const seen = await margin('now');
  check('hears what was said', /Said in the last three minutes\n\n\[/.test(seen), seen.split('\n')[0]);
  const slide = seen.match(/^Slide on the screen since [\d:]+: (.+)$/m)?.[1];
  check('has the slide as a file', Boolean(slide && existsSync(slide)));
  let began = Date.now();
  await margin('pause');
  check('pauses', await until(async () => (await video()).paused), `${Date.now() - began} ms`);
  await margin('goto', '1:00');
  check('goes to a time', await until(async () => Math.abs((await video()).t - 60) < 2));
  check('says where words were explained', /^At /.test(await margin('goto', 'vector', 'store')) || /nothing on/.test(await margin('goto', 'vector', 'store')));
  began = Date.now();
  await margin('play');
  check('plays', await until(async () => !(await video()).paused), `${Date.now() - began} ms`);
  await margin('goto', '50');
  await until(async () => (await video()).t >= 50);
  const said = await margin('back', '15');
  check('goes back', await until(async () => (await video()).t < 45), said);
  check('keeps a note', /Kept in your notes/.test(await margin('note', 'ask sir')) && await until(() => shadow("return r.getElementById('count-mine') !== null")));
  await page.evaluate(() => { const v = document.querySelector('video'); v.currentTime = 2; v.playbackRate = 4; });
  await sleep(1500);
  await margin('check', '1');
  const waiting = margin('wait', '40');
  check('pauses for a question by itself', await until(async () => (await video()).paused, 32000), `at ${(await video()).t.toFixed(0)} s`);
  check('and whoever waits is told', /paused it here for a question/.test(await waiting));
  check('the panel says why', await until(() => shadow("return /Time for a question/.test(r.getElementById('toast').textContent)")));
  if (outDir) await page.screenshot({ path: path.join(outDir, 'check.png') });
} catch (e) {
  check('ran to the end', false, e.stack);
} finally {
  await browser?.close().catch(() => {});
  server.close();
  side.kill();
  rmSync(work, { recursive: true, force: true });
}
process.exit(bad ? 1 : 0);
