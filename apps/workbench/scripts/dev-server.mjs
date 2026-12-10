// Local Node 24 dev server for Lean Directory: serves public/ and hands every run_worker_first route
// (wrangler.jsonc) to the same fetch handler the Worker runs. Bodies are streamed through, so the Worker's body-limit.mjs
// caps (64 KB API, 128 KB MCP) apply here too, with or without Content-Length.
import http from 'node:http';
import { Readable } from 'node:stream';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from '../src/worker.mjs';

const PUBLIC_DIR = resolve(import.meta.dirname, '..', 'public');
const PORT = Number(process.env.PORT || 4321);
// The same routes production sends to the Worker before assets (wrangler.jsonc run_worker_first).
const WORKER_FIRST = JSON.parse(readFileSync(resolve(import.meta.dirname, '..', 'wrangler.jsonc'), 'utf8').match(/"run_worker_first":\s*(\[[^\]]*\])/)[1])
  .map((p) => (p.endsWith('/*') ? (x) => x.startsWith(p.slice(0, -1)) : (x) => x === p));
const workerFirst = (p) => WORKER_FIRST.some((m) => m(p));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
};

/** File under public/ for a URL path, or null. A directory serves its index.html, as Workers Static Assets does. */
export function staticFile(pathname) {
  let filePath = join(PUBLIC_DIR, pathname.replace(/^\/+/, ''));
  if (!filePath.startsWith(PUBLIC_DIR) || !existsSync(filePath)) return null;
  if (statSync(filePath).isDirectory()) filePath = join(filePath, 'index.html');
  return existsSync(filePath) && statSync(filePath).isFile() ? filePath : null;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);

  if (workerFirst(url.pathname)) {
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    const webReq = new Request(url.toString(), {
      method: req.method,
      headers: Object.entries(req.headers).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => [k, x]) : [[k, v]])),
      body: hasBody ? Readable.toWeb(req) : undefined,
      duplex: hasBody ? 'half' : undefined,
    });
    const webRes = await worker.fetch(webReq, process.env);
    res.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()));
    res.end(Buffer.from(await webRes.arrayBuffer()));
    return;
  }

  const filePath = staticFile(url.pathname);
  if (!filePath) {
    const notFound = join(PUBLIC_DIR, '404.html');
    if (existsSync(notFound)) {
      res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
      res.end(readFileSync(notFound));
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  const ext = extname(filePath);
  res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream' });
  res.end(readFileSync(filePath));
});

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`Lean Directory dev server listening at http://127.0.0.1:${PORT}`);
  });
}
