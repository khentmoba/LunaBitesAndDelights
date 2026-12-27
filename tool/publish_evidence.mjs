// Publishes proof images to the `evidence` branch (an orphan branch holding only
// images) and prints a URL to embed for each, so screenshots never land on main.
// Also writes the markdown lines to `.evidence-urls.md` (gitignored) so URLs
// survive context handoffs.
//
//   node tool/publish_evidence.mjs docs/evidence/<shot>.png [...]
//   git ls-files 'docs/evidence/*.png' | node tool/publish_evidence.mjs -   # image paths on stdin
//
// A file under docs/evidence/ keeps its path; any other file goes to
// docs/evidence/<name>. Commits through a temporary index, so the working
// tree, the current branch and the real index are never touched.
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, rmSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const BRANCH = 'evidence';
const DEFAULT_REPO = 'https://github.com/khentmoba/LunaBitesAndDelights';

/**
 * Web URL for the repo whose evidence branch receives the files. Honors
 * EVIDENCE_REPO_URL (forks, sandboxes, local bare remotes), then derives it
 * from origin, then falls back to the upstream repo.
 */
export function evidenceRepoUrl({ env = process.env, cwd = root } = {}) {
  const override = env.EVIDENCE_REPO_URL?.trim();
  if (override) return override.replace(/\/+$/, '');
  try {
    const remote = execFileSync('git', ['remote', 'get-url', 'origin'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (/^https?:\/\//.test(remote)) return remote.replace(/\.git$/, '').replace(/\/+$/, '');
    const ssh = remote.match(/^git@([^:]+):(.+?)(?:\.git)?$/);
    if (ssh) return `https://${ssh[1]}/${ssh[2]}`;
  } catch {
    // No origin or git unavailable: use the upstream default.
  }
  return DEFAULT_REPO;
}

const url = (path) => `${evidenceRepoUrl()}/blob/${BRANCH}/${path}?raw=true`;

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif']);

function targetPath(file) {
  const rel = relative(root, file).split('\\').join('/');
  // Only files inside this repository may be published: `git hash-object -w`
  // will happily read ~/.ssh/id_rsa or a service-account JSON, and this branch
  // is public, so an out-of-repo path is a secret leak, not a typo.
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(
      `Refusing to publish ${file}: it is outside ${root}. Copy it into docs/evidence/ first.`,
    );
  }
  if (!IMAGE_EXTENSIONS.has(extname(rel).toLowerCase())) {
    throw new Error(
      `Refusing to publish ${file}: only image files (${[...IMAGE_EXTENSIONS].join(', ')}) are allowed.`,
    );
  }
  return rel.startsWith('docs/evidence/') ? rel : `docs/evidence/${basename(file)}`;
}

const git = (args, opts = {}) => execFileSync('git', args, { cwd: root, encoding: 'utf8', ...opts }).trim();

/** Fetch args for the evidence branch; blobless by default so a fresh worktree
 * does not download every historical image just to read the tree. */
export function evidenceFetchArgs(branch = BRANCH, { filter = true } = {}) {
  return [
    'fetch', '-q', '--no-tags',
    ...(filter ? ['--filter=blob:none'] : []),
    'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
  ];
}

/** Fetches the evidence branch tip in one round trip; '' when the branch does not exist yet. */
function remoteTip() {
  const remote = `refs/remotes/origin/${BRANCH}`;
  try {
    try {
      git(evidenceFetchArgs());
    } catch {
      // Servers without partial-clone support still get the normal fetch.
      git(evidenceFetchArgs(BRANCH, { filter: false }));
    }
    return git(['rev-parse', remote]);
  } catch (err) {
    // Distinguish a missing branch (first publish) from a real fetch failure.
    if (git(['ls-remote', '--heads', 'origin', BRANCH]) === '') return '';
    throw err;
  }
}

function publishOnce(entries) {
  const parent = remoteTip();
  const index = join(tmpdir(), `evidence-index-${process.pid}`);
  const env = { ...process.env, GIT_INDEX_FILE: index };
  try {
    git(parent ? ['read-tree', parent] : ['read-tree', '--empty'], { env });
    // Refuse to silently replace a different file already published at the
    // same path: its ?raw=true URL is what earlier PRs embedded, so an
    // overwrite would change their evidence under review. Identical
    // content (same blob) stays a no-op success via the tree comparison.
    // One index listing instead of one git process per published file.
    const existingByPath = new Map();
    const staged = git(['ls-files', '--stage', '-z'], { env });
    for (const record of staged.split('\0')) {
      if (!record) continue;
      const tab = record.indexOf('\t');
      if (tab === -1) continue;
      const blob = record.slice(0, tab).split(/\s+/)[1];
      if (blob) existingByPath.set(record.slice(tab + 1), blob);
    }
    for (const entry of entries) {
      const existingBlob = existingByPath.get(entry.path);
      if (!existingBlob || existingBlob === entry.blob) continue;
      const ext = extname(entry.path);
      const suffixed = `${entry.path.slice(0, -ext.length)}-${entry.blob.slice(0, 7)}${ext}`;
      throw new Error(
        `Refusing to publish ${entry.path}: a different file already exists at that path on the ${BRANCH} branch. ` +
        `Rename yours (e.g. ${suffixed}) and publish again.`,
      );
    }
    git(['update-index', '--add', '--index-info'], { env, input: entries.map((e) => `100644 ${e.blob}\t${e.path}`).join('\n') });
    const tree = git(['write-tree'], { env });
    if (parent && tree === git(['rev-parse', `${parent}^{tree}`])) return parent;
    const msg = `evidence: ${entries.length} file(s) from ${git(['rev-parse', '--abbrev-ref', 'HEAD'])}`;
    const commit = git(['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', msg]);
    git(['push', '-q', 'origin', `${commit}:refs/heads/${BRANCH}`], { stdio: ['ignore', 'ignore', 'pipe'] });
    return commit;
  } finally {
    rmSync(index, { force: true });
  }
}

function main(args) {
  const files = args[0] === '-'
    ? readFileSync(0, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      // A directory listing contains .md evidence too; publish only images.
      .filter((f) => IMAGE_EXTENSIONS.has(extname(f).toLowerCase()))
    : args;
  if (!files.length) {
    console.error('usage: node tool/publish_evidence.mjs <image> [...] | -');
    return 2;
  }
  // Validate every path before writing any blob, and refuse collisions: two
  // inputs with the same basename would silently overwrite each other.
  const targets = files.map((f) => targetPath(f));
  const seen = new Set();
  for (let i = 0; i < targets.length; i++) {
    if (seen.has(targets[i])) {
      throw new Error(`Refusing to publish ${files[i]}: ${targets[i]} is already published by another input.`);
    }
    seen.add(targets[i]);
  }
  // One git process for all blobs instead of one per file (bulk publishes
  // of hundreds of screenshots spent ~40s spawning git).
  const blobs = files.some((f) => f.includes('\n'))
    ? files.map((f) => git(['hash-object', '-w', f]))
    : git(['hash-object', '-w', '--stdin-paths'], { input: `${files.join('\n')}\n` })
        .split(/\r?\n/)
        .filter(Boolean);
  if (blobs.length !== files.length) {
    throw new Error(`git hash-object returned ${blobs.length} blob(s) for ${files.length} file(s).`);
  }
  const entries = files.map((f, i) => ({ path: targets[i], blob: blobs[i] }));
  // Another push can land between fetch and push; retry on the new tip.
  for (let attempt = 1; ; attempt++) {
    try {
      console.error(`${BRANCH} @ ${publishOnce(entries).slice(0, 7)}`);
      break;
    } catch (e) {
      if (attempt === 3 || String(e?.message || '').includes('Refusing to publish')) throw e;
    }
  }
  const lines = entries.map((e) => `![${basename(e.path)}](${url(e.path)})`);
  for (const line of lines) console.log(line);
  try {
    appendFileSync(join(root, '.evidence-urls.md'), `${lines.join('\n')}\n`, 'utf8');
  } catch {
    // Non-fatal if working tree is read-only.
  }
  return 0;
}

if (process.argv[1]?.endsWith('publish_evidence.mjs')) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(String(err?.message || err));
    process.exitCode = 1;
  }
}
