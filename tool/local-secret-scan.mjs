// Bounded local fallback for the CI secret scan.
//
// PR CI (`site` job in .github/workflows/pr-checks.yml) runs gitleaks'
// Linux binary, which `npm run ci` cannot execute on Windows/macOS — so a
// pasted token used to sail through local CI and was only caught on the PR
// (audit R-5). This scan is NOT a gitleaks replacement: full-history
// gitleaks with `.gitleaks.toml` still runs in CI. It is a loud, bounded,
// high-precision tripwire over the working-tree diff — the shape of secrets
// a developer actually pastes into a commit — so the common accident fails
// locally instead of after push.
//
//   node tool/local-secret-scan.mjs [--base <ref>] [--all]
//
// Default scope is the working tree (`git diff HEAD`: staged + unstaged)
// plus untracked files — exactly what a commit would ship. `--base <ref>`
// instead scans the committed range `<ref>...HEAD` (added lines only), for
// the committed-but-unpushed case. `--all` scans the whole tree (useful
// once, noisy by design).
//
// Patterns deliberately mirror `useDefault = true` in .gitleaks.toml but
// only the high-precision families: provider API keys, private-key blocks,
// bearer/basic auth headers, and generic `secret|token|password = "..."`
// assignments with long values. The public Firebase browser key (the exact
// allowlisted value in ALLOWLIST_SECRETS, mirroring .gitleaks.toml
// `secrets` — NOT a blanket `AIza` skip, so other Google keys still trip)
// and the allowlisted test fixtures (same paths as .gitleaks.toml) are
// excluded so the local gate does not cry wolf on known-safe strings.
// Environment variable placeholders (`process.env.X`, `${VAR}`, `<...>`),
// empty values, and the repo's own pattern definitions are skipped.
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// Same exclusions as .gitleaks.toml [allowlist].paths: known-safe public
// identifiers and ephemeral per-run test tokens. The Firebase browser key
// itself is also listed in `secrets`, so the raw-value exclusion below
// covers it even if the path list ever drifts.
const ALLOWLIST_PATHS = [
  /(^|\/)app\/src\/kiosk\/firebase\.ts$/,
  /(^|\/)tool\/parity\/shoot\.mjs$/,
  /(^|\/)docs\/DEPLOYMENT_STATE\.md$/,
  /(^|\/)docs\/evidence\/fix-firebase-auth-referrer-blocked\.md$/,
  /(^|\/)test\/site\/receipt-status\.test\.mjs$/,
  /(^|\/)functions\/test\/emulator\/derived-views\.test\.js$/,
  // Historical Lighthouse report embeds a Maps JS key from the benchmark
  // run; it is evidence output, not source. (CI gitleaks still scans the
  // PR diff only, so this shapes --all, never the diff default.)
  /(^|\/)docs\/evidence\/seo-benchmark-2026-11\/lighthouse-desktop\.json$/,
  /(^|\/)docs\/evidence\/ts-kiosk-order-e2e\.json$/,
  /(^|\/)docs\/evidence\/ts-staff-e2e\.json$/,
  /(^|\/)docs\/evidence\/misc-fees-e2e\.json$/,
  /(^|\/)build\//,
  /(^|\/)docs\/evidence\/audit-2026-12-11[^/]*\.md$/,
  // Test fixtures use fake passwords / HMAC secrets that are not
  // credentials. These paths are broader than .gitleaks.toml on purpose:
  // the local gate is a *weaker* tripwire than CI (no full-history scan),
  // and exempting known-fixture trees keeps `--all` usable without hiding
  // the shapes a developer pastes into product code. Accepted tradeoff:
  // a real credential pasted under functions/test/ only trips in CI,
  // never locally. Tighten to .gitleaks.toml parity if that bites.
  /(^|\/)functions\/test\//,
  /(^|\/)functions\/scripts\//,
  /(^|\/)tool\/parity\//,
  /(^|\/)tool\/staff_nav_check\.mjs$/,
  /(^|\/)test\/site\/kiosk\.test\.mjs$/,
];

const ALLOWLIST_SECRETS = [
  'AIzaSyBAtF167ua5zEH-xhP2U9dObFWlQz3lF-Y',
];

/** path is repo-relative with forward slashes (git style). */
export function isAllowlistedPath(path) {
  return ALLOWLIST_PATHS.some((re) => re.test(path));
}

/** One high-precision rule: id, regex (global), and a value extractor. */
export const SECRET_PATTERNS = [
  {
    id: 'private-key',
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
    value: (m) => m[0],
  },
  {
    id: 'aws-access-key-id',
    re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    value: (m) => m[0],
  },
  {
    id: 'aws-secret-access-key',
    re: /\baws_secret_access_key\s*[:=]\s*['"]?([A-Za-z0-9\/+]{40})['"]?/gi,
    value: (m) => m[1],
  },
  {
    id: 'google-api-key',
    re: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    value: (m) => m[0],
  },
  {
    id: 'github-token',
    re: /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[0-9A-Za-z_]{20,}\b/g,
    value: (m) => m[0],
  },
  {
    id: 'gitlab-token',
    re: /\bglpat-[0-9A-Za-z_-]{20}\b/g,
    value: (m) => m[0],
  },
  {
    id: 'slack-token',
    re: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
    value: (m) => m[0],
  },
  {
    id: 'stripe-or-paymongo-secret-key',
    re: /\bsk_(?:live|test)_[0-9A-Za-z]{16,}\b/g,
    value: (m) => m[0],
  },
  {
    id: 'telegram-bot-token',
    re: /\b\d{8,12}:[A-Za-z0-9_-]{35}\b/g,
    value: (m) => m[0],
  },
  {
    id: 'jwt',
    re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    value: (m) => m[0],
  },
  {
    id: 'bearer-token',
    re: /\bBearer\s+[A-Za-z0-9._-]{20,}/gi,
    value: (m) => m[0],
  },
  {
    id: 'basic-auth',
    re: /\bBasic\s+[A-Za-z0-9+\/]{16,}={0,2}\b/g,
    value: (m) => m[0],
  },
  {
    id: 'generic-assignment',
    re: /\b(?:secret|token|password|passwd|pwd|api[_-]?key|access[_-]?key|private[_-]?key)\b\s*[:=]\s*['"]([^'"]{12,})['"]/gi,
    value: (m) => m[1],
  },
];

const PLACEHOLDER_RE = /^(?:<[^>]*>|\$\{[^}]*\}|process\.env\.[A-Za-z0-9_]+|env\.[A-Za-z0-9_]+|import\.meta\.env\.[A-Za-z0-9_]+|undefined|null|true|false|changeme|placeholder|your[_-].*|xxx+|example.*)$/i;

function isPlaceholder(value) {
  if (!value) return true;
  const v = String(value).trim();
  if (PLACEHOLDER_RE.test(v)) return true;
  if (/^\*+$/.test(v)) return true;
  if (/^\.+$/.test(v)) return true;
  return false;
}

function isAllowlistedSecret(value) {
  return ALLOWLIST_SECRETS.includes(value);
}

/**
 * Scans text for likely secrets. Returns findings as
 * `{ rule, line, column, snippet }` with 1-based positions and a redacted
 * snippet (never the raw secret value).
 */
export function scanText(text, { path: filePath = '' } = {}) {
  if (isAllowlistedPath(filePath)) return [];
  const findings = [];
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // Skip the scanner's own rule definitions: a pattern string in this
    // file is not a credential.
    if (filePath.endsWith('tool/local-secret-scan.mjs')) continue;
    if (/^\s*(?:\/\/|\*|#).*?(?:gitleaks|secret scan|SECRET_PATTERNS|ALLOWLIST)/i.test(line)) continue;
    for (const rule of SECRET_PATTERNS) {
      rule.re.lastIndex = 0;
      let m;
      while ((m = rule.re.exec(line)) !== null) {
        const value = rule.value(m);
        // The exact public Firebase browser key is allowlisted
        // (ALLOWLIST_SECRETS). Any other AIza-shaped Google key still
        // trips the google-api-key rule — no blanket AIza skip.
        if (!value || isPlaceholder(value) || isAllowlistedSecret(value)) continue;
        const col = m.index + 1;
        const snippet = redact(line.slice(Math.max(0, m.index - 12), m.index + m[0].length + 12), value);
        findings.push({ rule: rule.id, line: i + 1, column: col, snippet });
        if (m[0].length === 0) rule.re.lastIndex++;
      }
    }
  }
  return findings;
}

function redact(snippet, secret) {
  if (!secret) return snippet;
  const shown = secret.slice(0, 4) + '…' + secret.slice(-2);
  return snippet.split(secret).join(shown);
}

function redactLine(line) {
  return line.replace(/(['"])[^'"]{12,}\1/g, (whole) => {
    const inner = whole.slice(1, -1);
    if (isPlaceholder(inner) || isAllowlistedSecret(inner)) return whole;
    // Keep assignment shape visible without leaking the value.
    return whole[0] + inner.slice(0, 4) + '…' + whole[0];
  });
}

function git(args) {
  // A clean lockfile/base diff can exceed execFileSync's default 1MB
  // maxBuffer; without this the fallback false-FAILs a clean tree with
  // ENOBUFS instead of scanning it (review N1). 64MB comfortably covers
  // repo diffs while still bounding memory.
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function readRepoFile(relPath) {
  try {
    const abs = join(root, relPath);
    if (!statSync(abs).isFile()) return null;
    return readFileSync(abs, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Files a commit would ship. Default (`baseRef` null): the working tree —
 * `git diff HEAD` (staged + unstaged against HEAD) — so an uncommitted edit
 * to a tracked file is scanned, not just untracked files. With `--base`:
 * the committed range `<baseRef>...HEAD`, added lines only.
 */
export function collectDiffFiles(baseRef = null, gitImpl = git) {
  const files = new Set();
  const added = new Map(); // path -> [added lines]
  const diff = baseRef
    ? gitImpl(['diff', `${baseRef}...HEAD`, '--unified=0', '--no-color'])
    : gitImpl(['diff', 'HEAD', '--unified=0', '--no-color']);
  let current = null;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('+++ b/')) {
      current = line.slice('+++ b/'.length).trim();
      if (!added.has(current)) added.set(current, []);
      continue;
    }
    if (current && line.startsWith('+') && !line.startsWith('+++')) {
      added.get(current).push(line.slice(1));
    }
  }
  for (const [p, lines] of added) {
    if (lines.length) files.add(p);
  }
  const untracked = gitImpl(['ls-files', '--others', '--exclude-standard'])
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const p of untracked) files.add(p);
  return { files: [...files], added };
}

export function scanDiffScope({ baseRef = null, gitImpl = git, readFile = readRepoFile } = {}) {
  const { files, added } = collectDiffFiles(baseRef, gitImpl);
  const findings = [];
  for (const rel of files) {
    const isAdded = added.has(rel);
    const text = isAdded ? added.get(rel).join('\n') : readFile(rel);
    if (text == null) continue;
    for (const f of scanText(text, { path: rel })) {
      findings.push({ path: rel, ...f });
    }
  }
  return findings;
}

export function scanAllScope() {
  const tracked = git(['ls-files'])
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const findings = [];
  for (const rel of tracked) {
    const text = readRepoFile(rel);
    if (text == null) continue;
    for (const f of scanText(text, { path: rel })) {
      findings.push({ path: rel, ...f });
    }
  }
  return findings;
}

function parseArgs(argv) {
  let base = null;
  let all = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--all') all = true;
    else if (argv[i] === '--base') base = argv[++i] ?? base;
    else if (argv[i].startsWith('--base=')) base = argv[i].slice('--base='.length);
    else if (argv[i] === '--help' || argv[i] === '-h') {
      console.log('Usage: node tool/local-secret-scan.mjs [--base <ref>] [--all]');
      process.exit(0);
    } else {
      console.error(`Unknown option: ${argv[i]}`);
      process.exit(2);
    }
  }
  return { base, all };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { base, all } = parseArgs(process.argv.slice(2));
  let findings;
  try {
    findings = all ? scanAllScope() : scanDiffScope({ baseRef: base });
  } catch (err) {
    console.error(`Local secret scan could not run: ${err?.message || err}`);
    process.exit(1);
  }
  if (findings.length) {
    console.error(`FAIL  local secret scan: ${findings.length} likely secret(s) in the diff`);
    for (const f of findings.slice(0, 50)) {
      console.error(`  ${f.path}:${f.line}:${f.column} [${f.rule}] ${redactLine(f.snippet)}`);
    }
    if (findings.length > 50) console.error(`  … and ${findings.length - 50} more`);
    console.error('Full gitleaks (CI) remains the authority; this local gate only trips on high-precision shapes. Remove the credential, rotate it if it was ever pushed, then re-run.');
    process.exit(1);
  }
  console.log(`PASS  local secret scan (${all ? 'whole tree' : base ? `diff ${base}...HEAD + untracked` : 'working tree (git diff HEAD) + untracked'})`);
}
