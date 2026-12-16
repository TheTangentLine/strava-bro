// Runs the Worker in plain Node, routed the way Cloudflare routes it:
//   - paths in assets.run_worker_first (wrangler.jsonc) go to the Worker,
//   - otherwise a file in public/ is served, with the headers from public/_headers,
//   - otherwise the Worker handles it.
// Used by the tests and `npm run demo`, so they need no Cloudflare account and start in
// milliseconds. `npm run dev` (wrangler dev) is the real runtime; use it before deploying.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import worker from '../src/index.js';
import { runScheduled } from '../src/jobs.js';
import { readWranglerConfig, ROOT } from './jsonc.js';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};
const HIDDEN = new Set(['_headers', '_redirects', '.assetsignore']);

/** "/api/*" → /^\/api\/.*$/ (the splat matches anything, including slashes). */
const globToRegExp = (glob) =>
  new RegExp(`^${glob.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);

/** Parses public/_headers: a path pattern line, then indented "Name: value" lines. */
export function parseHeadersFile(text) {
  const rules = [];
  for (const line of text.split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (/^\s/.test(line)) {
      const i = line.indexOf(':');
      if (i > 0 && rules.length) rules.at(-1).headers.push([line.slice(0, i).trim(), line.slice(i + 1).trim()]);
    } else {
      rules.push({ match: globToRegExp(line.trim()), headers: [] });
    }
  }
  return rules;
}

export async function startHost({ env, port = 0, hostname = '127.0.0.1', config = readWranglerConfig() } = {}) {
  const publicDir = path.resolve(ROOT, config.assets?.directory ?? 'public');
  const first = config.assets?.run_worker_first;
  const workerFirst = first === true ? [/.*/] : (Array.isArray(first) ? first : []).map(globToRegExp);
  const headersFile = path.join(publicDir, '_headers');
  const headerRules = fs.existsSync(headersFile) ? parseHeadersFile(fs.readFileSync(headersFile, 'utf8')) : [];

  const pending = new Set();
  const ctx = {
    waitUntil(promise) {
      const p = Promise.resolve(promise).catch((err) => console.error(err)).finally(() => pending.delete(p));
      pending.add(p);
    },
    passThroughOnException() {},
    props: {},
  };

  function staticFile(pathname) {
    let rel;
    try {
      rel = decodeURIComponent(pathname);
    } catch {
      return null;
    }
    if (rel.endsWith('/')) rel += 'index.html';
    const file = path.resolve(publicDir, `.${rel}`);
    if (!file.startsWith(publicDir + path.sep) || HIDDEN.has(path.basename(file))) return null;
    try {
      return fs.statSync(file).isFile() ? file : null;
    } catch {
      return null;
    }
  }

  async function handle(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const file = workerFirst.some((re) => re.test(url.pathname)) ? null : staticFile(url.pathname);

    if (file && (req.method === 'GET' || req.method === 'HEAD')) {
      const headers = { 'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream' };
      for (const rule of headerRules) {
        if (!rule.match.test(url.pathname)) continue;
        for (const [name, value] of rule.headers) {
          const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase()) ?? name;
          headers[key] = headers[key] && key !== 'Content-Type' ? `${headers[key]}, ${value}` : value;
        }
      }
      res.writeHead(200, headers);
      res.end(req.method === 'HEAD' ? undefined : fs.readFileSync(file));
      return;
    }

    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const headers = new Headers();
    for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i], req.rawHeaders[i + 1]);
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    const request = new Request(url, { method: req.method, headers, body: hasBody ? Buffer.concat(chunks) : undefined });

    const response = await worker.fetch(request, env, ctx);
    const out = {};
    response.headers.forEach((value, name) => {
      if (name !== 'set-cookie') out[name] = value;
    });
    const cookies = response.headers.getSetCookie();
    if (cookies.length) out['set-cookie'] = cookies;
    res.writeHead(response.status, out);
    res.end(Buffer.from(await response.arrayBuffer()));
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      console.error(err);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(port, hostname, resolve));

  return {
    server,
    url: `http://${hostname}:${server.address().port}`,
    /** Waits for ctx.waitUntil work (webhook events) to finish. */
    async idle() {
      while (pending.size) await Promise.allSettled([...pending]);
    },
    /** Runs a Cron Trigger, as `wrangler dev --test-scheduled` would. */
    scheduled: (cron, now) => runScheduled(cron, env, now),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
