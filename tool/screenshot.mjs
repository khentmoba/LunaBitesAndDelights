// Screenshots one or more pages in headless Chrome at exact CSS viewports,
// which --window-size cannot do on Windows (the OS clamps windows to ~500px).
//   node tool/screenshot.mjs <url> <width> <height> <out.png> [waitMs]
//   node tool/screenshot.mjs --serve <dir> <path> <width> <height> <out.png> [waitMs]
//   node tool/screenshot.mjs --serve <dir> --shot /kiosk/menu@390x844=a.png --shot /kiosk/menu@1440x900=b.png [--wait=250]
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

/** Parses `<target>@<width>x<height>=<out.png>` into a structured shot spec. */
export function parseShotSpec(spec) {
  const match = /^(.+)@(\d+)x(\d+)=(.+)$/.exec(spec);
  if (!match) {
    throw new Error(`Invalid --shot "${spec}": expected <path-or-url>@<width>x<height>=<out.png>`);
  }
  return { target: match[1], width: Number(match[2]), height: Number(match[3]), out: match[4] };
}

async function freePort() {
  const srv = createNetServer();
  await new Promise((resolveFn, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', resolveFn);
  });
  const port = srv.address().port;
  await new Promise((resolveFn) => srv.close(resolveFn));
  return port;
}

async function startStaticServer(rootDir) {
  const root = resolve(rootDir);
  const rootPrefix = root.endsWith(sep) ? root : `${root}${sep}`;
  const server = createHttpServer((req, res) => {
    let reqPath;
    try {
      reqPath = decodeURIComponent((req.url || '/').split('?')[0]);
    } catch {
      res.writeHead(400).end('Bad Request');
      return;
    }
    const candidate = resolve(root, `.${reqPath.startsWith('/') ? reqPath : `/${reqPath}`}`);
    if (candidate !== root && !candidate.startsWith(rootPrefix)) {
      res.writeHead(403).end('Forbidden');
      return;
    }
    let targetPath = candidate;
    if (existsSync(targetPath) && statSync(targetPath).isDirectory()) {
      targetPath = join(targetPath, 'index.html');
    }
    if (!existsSync(targetPath) || statSync(targetPath).isDirectory()) {
      res.writeHead(404).end('Not found');
      return;
    }
    const contentType = MIME[extname(targetPath).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': contentType });
    res.end(readFileSync(targetPath));
  });
  await new Promise((resolveFn, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveFn);
  });
  return { server, port: server.address().port };
}

function parseCli(rawArgs) {
  let serveDir = null;
  let explicitWaitMs = null;
  const shots = [];
  const positional = [];

  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (arg === '--serve') {
      serveDir = rawArgs[++i];
    } else if (arg.startsWith('--serve=')) {
      serveDir = arg.slice('--serve='.length);
    } else if (arg === '--shot') {
      shots.push(parseShotSpec(rawArgs[++i] ?? ''));
    } else if (arg.startsWith('--shot=')) {
      shots.push(parseShotSpec(arg.slice('--shot='.length)));
    } else if (arg.startsWith('--wait=')) {
      explicitWaitMs = Number(arg.slice('--wait='.length));
    } else {
      positional.push(arg);
    }
  }

  if (!shots.length) {
    const [targetArg, width = '390', height = '844', out = 'shot.png', waitMs] = positional;
    if (!targetArg) return { serveDir, shots: [], explicitWaitMs };
    if (waitMs !== undefined) explicitWaitMs = Number(waitMs);
    shots.push({ target: targetArg, width: Number(width), height: Number(height), out });
  }
  return { serveDir, shots, explicitWaitMs };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const { serveDir, shots, explicitWaitMs } = parseCli(process.argv.slice(2));
  if (!shots.length) {
    console.error(
      'Usage:\n' +
        '  node tool/screenshot.mjs [--serve <dir>] <url-or-path> [width] [height] [out.png] [waitMs]\n' +
        '  node tool/screenshot.mjs [--serve <dir>] --shot <path>@<W>x<H>=<out.png> [--shot ...] [--wait=ms]',
    );
    process.exit(2);
  }

  const chrome = process.env.CHROME_PATH || (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : 'google-chrome');
  const port = await freePort();
  const profile = join(tmpdir(), `shot-profile-${process.pid}-${Date.now()}`);

  let staticServer = null;
  let baseUrl = null;
  if (serveDir) {
    const started = await startStaticServer(serveDir);
    staticServer = started.server;
    baseUrl = `http://127.0.0.1:${started.port}`;
  }

  const child = spawn(
    chrome,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--mute-audio',
      '--hide-scrollbars',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      'about:blank',
    ],
    { stdio: 'ignore' },
  );

  async function target() {
    for (let i = 0; i < 80; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/list`);
        const list = await res.json();
        const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) return page.webSocketDebuggerUrl;
      } catch {}
      await sleep(150);
    }
    throw new Error('no debuggable page');
  }

  const ws = new WebSocket(await target());
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));

  let nextId = 1;
  const pending = new Map();
  const eventListeners = new Set();
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id) {
      const done = pending.get(msg.id);
      if (done) {
        pending.delete(msg.id);
        done(msg);
      }
    } else if (msg.method) {
      for (const fn of eventListeners) fn(msg);
    }
  });
  const send = (method, params = {}) =>
    new Promise((resolveFn, reject) => {
      const id = nextId++;
      pending.set(id, (msg) =>
        msg.error ? reject(new Error(`${method}: ${msg.error.message}`)) : resolveFn(msg.result),
      );
      ws.send(JSON.stringify({ id, method, params }));
    });
  const waitForLoadEvent = (timeoutMs = 15000) =>
    new Promise((resolveFn) => {
      const onMsg = (msg) => {
        if (msg.method === 'Page.loadEventFired') {
          clearTimeout(timer);
          eventListeners.delete(onMsg);
          resolveFn();
        }
      };
      const timer = setTimeout(() => {
        eventListeners.delete(onMsg);
        resolveFn();
      }, timeoutMs);
      eventListeners.add(onMsg);
    });

  const waitReady = async (loadPromise) => {
    await loadPromise;
    await send('Runtime.evaluate', {
      expression:
        'Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 3000))]).then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))',
      awaitPromise: true,
      returnByValue: true,
    });
    await sleep(250);
  };

  try {
    await send('Page.enable');
    await send('Runtime.enable');
    for (const shot of shots) {
      const url = baseUrl
        ? `${baseUrl}${shot.target.startsWith('/') ? shot.target : `/${shot.target}`}`
        : shot.target;
      await send('Emulation.setDeviceMetricsOverride', {
        width: shot.width,
        height: shot.height,
        deviceScaleFactor: 1,
        mobile: shot.width < 700,
      });
      const loadPromise = waitForLoadEvent();
      await send('Page.navigate', { url });
      if (explicitWaitMs !== null && Number.isFinite(explicitWaitMs)) {
        await sleep(explicitWaitMs);
      } else {
        await waitReady(loadPromise);
      }
      const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      mkdirSync(dirname(resolve(shot.out)), { recursive: true });
      writeFileSync(shot.out, Buffer.from(data, 'base64'));
      console.log(`${shot.out} ${shot.width}x${shot.height}`);
    }
  } finally {
    ws.close();
    child.kill();
    if (staticServer) staticServer.close();
    for (let i = 0; i < 5; i++) {
      try {
        rmSync(profile, { recursive: true, force: true });
        break;
      } catch {
        await sleep(200);
      }
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
