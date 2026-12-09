import { defineConfig } from 'astro/config';
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const STATIC_IMPORT_RE = /\b(?:import|export)(?:\s+[^'"()]*?from|\s*\{[^}]*\}\s*from|\s*\*\s*as\s+\w+\s*from)?\s*["'](\.[^"']+\.js)["']/g;
const SCRIPT_MODULE_RE = /<script\b[^>]*\btype=["']module["'][^>]*\bsrc=["'](\/_astro\/[^"']+\.js)["'][^>]*>/g;

function walkHtml(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkHtml(full, out);
    else if (entry.name.endsWith('.html')) out.push(full);
  }
  return out;
}

function modulepreloadStaticImports() {
  return {
    name: 'luna-modulepreload',
    hooks: {
      'astro:build:done'({ dir }) {
        const outDir = fileURLToPath(dir);
        // Build-flavor marker for the emulator E2E guard (tool/parity/cdp.mjs).
        // The regex fallback there stays for builds predating this file; the
        // marker is authoritative when present so bundler reshapes of the
        // connect*Emulator calls cannot silently break every emulator suite.
        writeFileSync(
          join(outDir, 'build-manifest.json'),
          JSON.stringify({ flavor: process.env.PUBLIC_FIREBASE_EMULATORS === '1' ? 'emulator' : 'production' }),
          'utf8',
        );
        const astroDir = join(outDir, '_astro');
        if (!existsSync(astroDir)) return;

        const depCache = new Map();
        const depsOf = (absFile) => {
          if (depCache.has(absFile)) return depCache.get(absFile);
          const found = [];
          depCache.set(absFile, found);
          if (!existsSync(absFile)) return found;
          const src = readFileSync(absFile, 'utf8');
          for (const match of src.matchAll(STATIC_IMPORT_RE)) {
            const target = resolve(dirname(absFile), match[1]);
            if (!target.startsWith(astroDir)) continue;
            found.push(target);
          }
          return found;
        };

        for (const htmlFile of walkHtml(outDir)) {
          const html = readFileSync(htmlFile, 'utf8');
          if (!html.includes('</head>')) continue;
          const ordered = [];
          const seen = new Set();
          const visit = (absFile) => {
            if (seen.has(absFile)) return;
            seen.add(absFile);
            ordered.push(absFile);
            for (const dep of depsOf(absFile)) visit(dep);
          };
          for (const match of html.matchAll(SCRIPT_MODULE_RE)) {
            const rel = match[1].replace(/^\/_astro\//, '');
            visit(join(astroDir, rel));
          }
          if (!ordered.length) continue;
          const links = ordered
            .map((absFile) => `/_astro/${relative(astroDir, absFile).split('\\').join('/')}`)
            .filter((href) => !html.includes(`rel="modulepreload" href="${href}"`))
            .map((href) => `<link rel="modulepreload" href="${href}">`)
            .join('');
          if (!links) continue;
          writeFileSync(htmlFile, html.replace('</head>', `${links}</head>`), 'utf8');
        }
      },
    },
  };
}

// Static output only: Firebase Hosting serves build/app as files.
export default defineConfig({
  site: 'https://lunabitesanddelights.web.app',
  outDir: process.env.LUNA_APP_OUT_DIR || '../build/app',
  output: 'static',
  compressHTML: true,
  build: { format: 'directory', inlineStylesheets: 'always' },
  trailingSlash: 'ignore',
  devToolbar: { enabled: false },
  integrations: [modulepreloadStaticImports()],
  vite: {
    define: {
      // Emulator endpoints for manual runs outside the CDP rewrite
      // (tool/parity/emulator_ports.mjs). Defaults keep the firebase.json
      // ports, so the CDP text rewrite still matches when these are unset.
      'import.meta.env.LUNA_EMULATOR_AUTH_PORT': JSON.stringify(process.env.LUNA_EMULATOR_AUTH_PORT ?? '9099'),
      'import.meta.env.LUNA_EMULATOR_FIRESTORE_PORT': JSON.stringify(process.env.LUNA_EMULATOR_FIRESTORE_PORT ?? '8080'),
      'import.meta.env.LUNA_EMULATOR_FUNCTIONS_PORT': JSON.stringify(process.env.LUNA_EMULATOR_FUNCTIONS_PORT ?? '5001'),
    },
    build: {
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [
              {
                name: 'luna-core',
                test: /[\\/]src[\\/](kiosk[\\/](cart|dom|handoff|icons|inactivity|session|snackbar|staff-hint|firebase)\.ts|staff[\\/](ui|session)\.ts)$/,
                priority: 10,
              },
            ],
          },
        },
      },
    },
  },
});
