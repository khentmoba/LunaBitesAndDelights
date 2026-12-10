// Shared Chrome DevTools Protocol client, CLI flag parser, and emulator static
// site server for E2E and parity scripts in tool/.
import { createServer } from 'node:http';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { REWRITTEN_TYPES, rewriteEmulatorPorts } from './emulator_ports.mjs';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain',
  '.bin': 'application/octet-stream',
};

/** Parses `--key=value` and `--flag` CLI args into a plain object. */
export function parseCliArgs(argv = process.argv.slice(2)) {
  return Object.fromEntries(
    argv.map((a) => {
      const [k, ...v] = a.split('=');
      return [k.replace(/^--/, ''), v.join('=') || true];
    }),
  );
}

/** Per-call deadline for CDP sends; a dead Chrome must fail fast, not hang the suite. */
export const CDP_SEND_TIMEOUT_MS = 30_000;

/** Opens a JSON-RPC WebSocket session to a Chrome DevTools target. */
export async function connectCdp(wsUrl, { sendTimeoutMs = CDP_SEND_TIMEOUT_MS } = {}) {
  const ws = new WebSocket(wsUrl);
  await new Promise((r, j) => {
    ws.onopen = r;
    ws.onerror = j;
  });
  let id = 0;
  const pending = new Map();
  const listeners = new Set();
  const failPending = (err) => {
    for (const { j, timer } of pending.values()) {
      clearTimeout(timer);
      j(err);
    }
    pending.clear();
  };
  ws.onerror = (e) => failPending(new Error(`CDP WebSocket error: ${e?.message || 'socket error'}`));
  ws.onclose = () => failPending(new Error('CDP WebSocket closed with calls still pending'));
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      const { r, j, timer } = pending.get(m.id);
      pending.delete(m.id);
      clearTimeout(timer);
      if (m.error) j(new Error(JSON.stringify(m.error)));
      else r(m.result);
    } else if (m.method) {
      for (const fn of listeners) fn(m);
    }
  };
  const send = (method, params = {}) =>
    new Promise((r, j) => {
      const n = ++id;
      const timer = setTimeout(() => {
        pending.delete(n);
        j(new Error(`CDP ${method} timed out after ${sendTimeoutMs}ms`));
      }, sendTimeoutMs);
      pending.set(n, { r, j, timer });
      try {
        ws.send(JSON.stringify({ id: n, method, params }));
      } catch (err) {
        pending.delete(n);
        clearTimeout(timer);
        j(err);
      }
    });
  return { ws, send, on: (fn) => (listeners.add(fn), () => listeners.delete(fn)) };
}

/**
 * Refuses to serve a production build to emulator-backed E2E scripts, because a
 * production bundle has no emulator branch and would hit live Firebase.
 */
export function assertEmulatorBuild(siteDir) {
  const manifestPath = join(siteDir, 'build-manifest.json');
  if (existsSync(manifestPath)) {
    let flavor = null;
    try {
      flavor = JSON.parse(readFileSync(manifestPath, 'utf8'))?.flavor;
    } catch {
      flavor = null;
    }
    if (flavor === 'emulator') return;
    if (flavor === 'production') {
      throw new Error(
        `${siteDir} is not an emulator build; run PUBLIC_FIREBASE_EMULATORS=1 npm --prefix app run build (or npm run e2e) first`,
      );
    }
    // Unreadable/unknown marker: fall through to the regex guard below.
  }
  const astroDir = join(siteDir, '_astro');
  // Require the split-form SDK-connect literal (`127.0.0.1`,<port>): the
  // \`if (emulators)\` connect blocks survive only in emulator builds, while
  // colon-form loopback URLs (menuHub endpoints with defaulted params) are
  // kept by production dead-code elimination too and cannot distinguish
  // flavors. The port is any 2-5 digit literal, so build-time
  // LUNA_EMULATOR_*_PORT overrides are accepted as well.
  const hasSplitFormLiteral = (text) => /127\.0\.0\.1["'`],\d{2,5}\b/.test(text);
  const ok =
    existsSync(astroDir) &&
    readdirSync(astroDir).some((f) => f.endsWith('.js') && hasSplitFormLiteral(readFileSync(join(astroDir, f), 'utf8')));
  if (!ok) {
    throw new Error(
      `${siteDir} is not an emulator build; run PUBLIC_FIREBASE_EMULATORS=1 npm --prefix app run build (or npm run e2e) first`,
    );
  }
}

/**
 * Serves a built static site on an ephemeral localhost port, rewriting baked-in
 * emulator ports to this run's `LUNA_EMULATOR_*_PORT` values.
 */
export async function startEmulatorSiteServer(siteDir, { fallback404 = false, headersFor = null } = {}) {
  assertEmulatorBuild(siteDir);
  const root = resolve(siteDir);
  const rootPrefix = root.endsWith(sep) ? root : `${root}${sep}`;
  const server = createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://x');
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      // Malformed percent-encoding (`%`, `%zz`): 400 instead of letting the
      // URIError escape the handler and kill the whole E2E process.
      res.writeHead(400);
      res.end();
      return;
    }
    const p = normalize(decoded).replace(/^[\\/]+/, '');
    let file = join(siteDir, p);
    const resolvedFile = resolve(file);
    if (resolvedFile !== root && !resolvedFile.startsWith(rootPrefix)) {
      res.writeHead(404);
      res.end();
      return;
    }
    file = resolvedFile;
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
    if (!existsSync(file) && existsSync(`${file}.html`)) file = `${file}.html`;
    if (!existsSync(file) || !statSync(file).isFile()) {
      if (fallback404 && existsSync(join(siteDir, '404.html'))) {
        res.writeHead(404, { 'Content-Type': MIME['.html'] });
        res.end(readFileSync(join(siteDir, '404.html')));
        return;
      }
      res.writeHead(404);
      res.end();
      return;
    }
    const ext = extname(file);
    const raw = readFileSync(file);
    const body = REWRITTEN_TYPES.has(ext) ? Buffer.from(rewriteEmulatorPorts(raw.toString('utf8')), 'utf8') : raw;
    res.writeHead(200, {
      'Content-Type': MIME[ext] ?? 'application/octet-stream',
      'Content-Length': body.length,
      ...(headersFor ? headersFor(pathname) : {}),
    });
    res.end(body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, port: server.address().port };
}
