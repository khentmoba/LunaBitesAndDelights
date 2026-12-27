// Checks PR description proof requirements (AGENTS.md) and rejects AI attribution.
// Inputs (env): PR_BODY (pull request description), CHANGED_FILES (newline-separated repo paths).
// Local CLI: node tool/check_pr_proof.mjs --body-file <path> [--base origin/main]
// When CHANGED_FILES is unset, local git diff + staged + untracked files are collected automatically.
//
// UI change (app/public/, app/src/ pages/layouts/components or .astro/.css/.scss/.html/.svg): needs an inline image and a docs/evidence/ reference.
// Backend/logic change (functions/src/, app/src/ pure-logic files, config/tooling/workflows, rules): needs a docs/evidence/ reference.
// Attribution check: rejects Co-authored-by trailers and AI model/harness attribution in PR_BODY.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ATTRIBUTION_RE =
  /(?:Co-authored-by:|🤖|\bAI-(?:assisted|generated)\b|\b(?:Generated|Made|Built|Powered) (?:with|by) \[?(?:AI|Claude|DeepSeek|GPT|ChatGPT|Codex|OpenCode)\b|\b(?:Claude Opus|Claude Sonnet|Claude Haiku|Gemini \d|Hy4 Flash|DeepSeek[\s-]?V?\d|gpt-\d[\w.-]*|GPT-\d[\w.-]*)\b)/i;

/**
 * Decodes a PR body file. Windows PowerShell `>` writes UTF-16LE with a BOM;
 * reading that as UTF-8 hid every evidence/screenshot marker (2026-12-09
 * review round 2). Accept UTF-16LE/BE BOMs and UTF-8 (with or without BOM).
 */
export function decodeBodyBuffer(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.from(buf.subarray(2));
    swapped.swap16();
    return swapped.toString('utf16le');
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3).toString('utf8');
  return buf.toString('utf8');
}

/**
 * Extracts `docs/evidence/...` references from a PR body, normalizing
 * markdown links and blob URLs (query/fragment stripped, sentence
 * punctuation trimmed) to repo-relative paths.
 */
export function extractEvidenceRefs(body = '') {
  const refs = new Set();
  // Exclude markdown wrapping characters (backtick, closing bracket, star)
  // so backtick-wrapped, bold, and link-label refs stop at the path itself
  // instead of trailing into punctuation that would fail the .md test.
  for (const match of String(body).matchAll(/docs\/evidence\/[^\s)'"<>`*\]]+/g)) {
    const ref = match[0].split(/[?#]/)[0].replace(/[_~!.,;:]+$/, '');
    if (ref.length > 'docs/evidence/'.length) refs.add(ref);
  }
  return [...refs];
}

export function checkPrProof({ body = '', files = [], evidenceExists } = {}) {
  const isUiFile = (file) =>
    /^app\/public\//.test(file) ||
    /^app\/src\/(pages|layouts|components)\//.test(file) ||
    (/^app\/src\//.test(file) && /\.(astro|css|scss|html|svg)$/i.test(file));
  const isUI = files.some(isUiFile);
  // Config, tooling and workflow files can weaken security headers, TTL parity
  // or the proof gate itself, so they require backend-grade evidence too.
  const isBackend = files.some(
    (file) =>
      /^(functions\/src\/|functions\/test\/|test\/|functions\/package(?:-lock)?\.json$|firestore\.rules$|storage\.rules$|firebase\.json$|firestore\.indexes\.json$|tool\/|app\/astro\.config\.mjs$|app\/package(?:-lock)?\.json$|package(?:-lock)?\.json$|\.github\/workflows\/)/.test(
        file,
      ) ||
      (/^app\/src\//.test(file) && !isUiFile(file)),
  );
  const hasImage = /!\[[^\]]*\]\([^)]+\)/.test(body);
  const hasEvidence = /docs\/evidence\//.test(body);

  const failures = [];
  if (isUI && !hasImage) failures.push('UI change: embed a screenshot in the PR body as ![alt](url).');
  if ((isUI || isBackend) && !hasEvidence) {
    failures.push('Product change: reference the proof file under docs/evidence/ in the PR body.');
  }
  // A substring match alone passed on typo'd or never-committed paths: when
  // the caller can check the tree (the CLI does), every referenced .md
  // evidence file must actually exist. Image URLs are remote evidence
  // branch objects and are not checked against the local tree.
  if (evidenceExists && (isUI || isBackend)) {
    const exists = typeof evidenceExists === 'function'
      ? evidenceExists
      : (ref) => evidenceExists.has(ref);
    for (const ref of extractEvidenceRefs(body)) {
      if (!/\.md$/i.test(ref)) continue;
      if (!exists(ref)) failures.push(`Referenced evidence file does not exist: ${ref}`);
    }
  }
  const attrMatch = ATTRIBUTION_RE.exec(body);
  if (attrMatch) {
    failures.push(`AI/tool attribution forbidden in PR body (matched "${attrMatch[0]}").`);
  }
  return { ok: failures.length === 0, isUI, isBackend, failures };
}

export function collectLocalChangedFiles({ base = 'origin/main', cwd = process.cwd() } = {}) {
  const files = new Set();
  const runGit = (gitArgs, { required = false } = {}) => {
    try {
      const out = execFileSync('git', gitArgs, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      for (const line of out.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) files.add(trimmed);
      }
    } catch (err) {
      // A bad base ref must fail the gate, not silently produce an empty file
      // list and a green "Proof OK" over nothing.
      if (required) {
        throw new Error(
          `Could not diff against base "${base}". Fetch it (git fetch origin) or pass --base. (${String(err?.message || err).split('\n')[0]})`,
        );
      }
    }
  };
  runGit(['diff', '--name-only', `${base}...HEAD`], { required: true });
  runGit(['diff', '--name-only']);
  runGit(['diff', '--cached', '--name-only']);
  runGit(['ls-files', '--others', '--exclude-standard']);
  return [...files].sort();
}

function parseCliArgs(argv) {
  let bodyFile = null;
  let base = 'origin/main';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--body-file' && argv[i + 1]) {
      bodyFile = argv[++i];
    } else if (argv[i].startsWith('--body-file=')) {
      bodyFile = argv[i].slice('--body-file='.length);
    } else if (argv[i] === '--base' && argv[i + 1]) {
      base = argv[++i];
    } else if (argv[i].startsWith('--base=')) {
      base = argv[i].slice('--base='.length);
    }
  }
  return { bodyFile, base };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { bodyFile, base } = parseCliArgs(process.argv.slice(2));
  const body = bodyFile ? decodeBodyBuffer(readFileSync(bodyFile)) : (process.env.PR_BODY ?? '');
  const hasChangedFilesEnv = typeof process.env.CHANGED_FILES === 'string';
  let files;
  try {
    files = hasChangedFilesEnv
      ? process.env.CHANGED_FILES.split('\n')
          .map((file) => file.trim())
          .filter(Boolean)
      : collectLocalChangedFiles({ base });
  } catch (err) {
    console.error(String(err?.message || err));
    process.exit(1);
  }
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
  const { ok, isUI, isBackend, failures } = checkPrProof({
    body,
    files,
    evidenceExists: (ref) => existsSync(join(repoRoot, ref)),
  });
  if (!ok) {
    console.error(`Proof check failed for ${files.length} changed files:`);
    for (const failure of failures) console.error(`- ${failure}`);
    process.exit(1);
  }
  console.log(`Proof OK (UI: ${isUI}, backend: ${isBackend}, ${files.length} changed files).`);
}
