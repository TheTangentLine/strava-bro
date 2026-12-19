// Draws every award in public/awards.js to image files, for the Awards shelf and the share card:
//   public/awards/<id>.webp         earned, 1000 px
//   public/awards/locked-<id>.webp  the padlock, 400 px
// Run `npm run awards` after changing a model, a name or a level. Needs Chrome: set CHROME to
// its path if it isn't called google-chrome.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { ROOT } from '../dev/jsonc.js';

const PUBLIC = path.join(ROOT, 'public');
const OUT = path.join(PUBLIC, 'awards');
const PAGE = `<!DOCTYPE html><script type="module">
  import { AWARDS } from '/award-list.js';
  import { createAwardStage } from '/awards.js';
  import { makeRenderer } from '/scene.js';
  try {
    const renderer = makeRenderer(document.createElement('canvas'), { alpha: true });
    renderer.setPixelRatio(1);
    const stage = createAwardStage(renderer);
    for (const award of AWARDS) for (const earned of [true, false]) {
      const size = earned ? 1000 : 400;
      renderer.setSize(size, size, false);
      stage.show(award, { earned });
      renderer.render(stage.scene, stage.camera);
      await fetch('/save/' + (earned ? '' : 'locked-') + award.id, { method: 'POST', body: renderer.domElement.toDataURL('image/webp', 0.9) });
    }
    await fetch('/done', { method: 'POST' });
  } catch (err) { await fetch('/done', { method: 'POST', body: String(err.stack || err) }); }
</script>`;

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'awards-'));
let chrome;
let finish;
const finished = new Promise((r) => { finish = r; });
const files = new Map();

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  if (req.method === 'POST') {
    let text = '';
    for await (const chunk of req) text += chunk;
    res.end();
    if (pathname === '/done') finish(text);
    else files.set(path.basename(pathname), Buffer.from(text.split(',')[1], 'base64'));
    return;
  }
  if (pathname === '/') return res.setHeader('Content-Type', 'text/html').end(PAGE);
  const file = path.join(PUBLIC, path.normalize(pathname));
  if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file)) return res.writeHead(404).end();
  return res.setHeader('Content-Type', 'text/javascript').end(fs.readFileSync(file));
});

server.listen(0, '127.0.0.1', () => {
  chrome = spawn(process.env.CHROME || 'google-chrome', ['--headless=new', `--user-data-dir=${profile}`, '--no-first-run',
    '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--remote-debugging-port=0', `http://127.0.0.1:${server.address().port}/`], { stdio: 'ignore', detached: true });
  chrome.on('error', (err) => finish(`Couldn't start Chrome: ${err.message}`));
});
const timer = setTimeout(() => finish('Timed out after 2 minutes'), 120_000);
const problem = await finished;
clearTimeout(timer);
const closed = chrome.pid ? new Promise((r) => { chrome.once('exit', r); }) : null;
if (chrome.pid) process.kill(-chrome.pid, 'SIGKILL'); // the whole group: Chrome's helpers too
await closed;
server.close();
server.closeAllConnections();
try {
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
} catch { /* only a temporary folder */ }
if (problem) {
  console.error(problem);
  process.exit(1);
}
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT);
let total = 0;
for (const [name, data] of files) {
  fs.writeFileSync(path.join(OUT, `${name}.webp`), data);
  total += data.length;
}
console.log(`${files.size} pictures, ${Math.round(total / 1024)} kB, in public/awards/`);
