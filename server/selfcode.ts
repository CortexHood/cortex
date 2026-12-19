// How the agent changes itself.
//
// There is one repository. It holds the core (this program) and a folder called self/, which belongs to the agent.
// Tools in self/tools are abilities it wrote for itself; self/instructions.md holds rules it wrote for itself.
//
// The agent keeps its own working clone of that repository on persistent storage. It never edits the clone directly:
// it works on a draft of self/, and a change is only adopted if every tool in the draft loads and passes its own
// test. An adopted change is committed (touching self/ only) and pushed to the shared repository, and takes effect
// from the agent's next wake. A change that leaves a tool unable to load is undone automatically.
//
// What stays out of its reach: the core, the loop that runs it, its memory store, the spending cap, the sandbox and
// the token used to push. Its own code runs in a child process that cannot read the rest of the disk or start
// other programs. The program that is running is the deployed image, never the clone, so nothing the agent
// commits can change the core underneath it.
//
// Configuration (all optional; with none, the repository is a local one under the data folder):
//   REPO_URL     https URL of the shared repository, e.g. https://github.com/you/your-agent.git
//   REPO_TOKEN   a token allowed to push to it (never shown to the agent, never written to disk)
//   REPO_BRANCH  branch to follow, default main
//   DATA_DIR     where persistent data lives, default ./data (on Railway: the mounted volume)

import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { allowedHosts, leaks, redact } from './secrets';
export { allowedHosts };

const DATA_ROOT = resolve(process.env.DATA_DIR ?? 'data');
const REPO = resolve(process.env.SELF_REPO_DIR ?? join(DATA_ROOT, 'repo'));
const SELF = join(REPO, 'self');
const DRAFT = resolve(process.env.SELF_DRAFT_DIR ?? join(DATA_ROOT, 'self-draft'));
const DATA = resolve(process.env.SELF_DATA_DIR ?? join(DATA_ROOT, 'self-data'));
const LAST_ADOPT = join(DATA, '.last-adopt');
const RUNNER = resolve('server/self-runner.mjs');
const MODULES = resolve('node_modules');
const REMOTE = process.env.REPO_URL || undefined;
const BRANCH = process.env.REPO_BRANCH || 'main';
const MAX_FILE = 60_000;
// One file outside self/ is also the agent's: the README at the top of the repository, the first thing a visitor
// reads. In its draft it is called front-page.md.
const FRONT = 'front-page.md';
const ALLOWED = [/^tools\/[a-z0-9_-]+\.mjs$/, /^lib\/[a-z0-9_-]+\.mjs$/, /^notes\/[a-z0-9_-]+\.md$/, /^instructions\.md$/, /^README\.md$/, /^front-page\.md$/];
/** Where a file of the agent's lives in the repository. */
const livePath = (p: string) => (p === FRONT ? join(REPO, 'README.md') : join(SELF, p));
const liveFiles = () => [...walk(SELF).filter((f) => f !== FRONT), ...(existsSync(join(REPO, 'README.md')) ? [FRONT] : [])];

const README = `# self

This folder is me: the abilities I wrote for myself and the rules I set for myself. Every commit that touches it is mine.

- \`tools/\`: one file per ability. Each becomes a tool I can call from my next wake on.
- \`instructions.md\`: rules I wrote for myself. They are read to me at the start of every wake.
- \`lib/\`: code my tools share. \`notes/\`: anything I want to keep beside the code.
`;

// The push token travels as a one-off header on network commands only. It is never stored in the clone's config.
const auth = () => (process.env.REPO_TOKEN ? ['-c', `http.extraHeader=Authorization: Basic ${Buffer.from(`x-access-token:${process.env.REPO_TOKEN}`).toString('base64')}`] : []);
const git = (args: string[], net = false, cwd = REPO) =>
  execFileSync('git', [...(net ? auth() : []), ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim();
const hasGit = (() => { try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

function walk(dir: string, base = dir): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    if (d.name === '.git') return [];
    const p = join(dir, d.name);
    return d.isDirectory() ? walk(p, base) : [relative(base, p).split(sep).join('/')];
  });
}

/** Bring in whatever the operator has pushed to the core, then send up anything of the agent's not yet pushed. */
function sync(): boolean {
  if (!hasGit || !REMOTE) return false;
  try {
    git(['fetch', '-q', 'origin', BRANCH], true);
    try { git(['rebase', '-q', `origin/${BRANCH}`]); } catch (e) { try { git(['rebase', '--abort']); } catch { /* none in progress */ } throw e; }
    git(['push', '-q', 'origin', `HEAD:${BRANCH}`], true);
    return true;
  } catch (e) {
    console.error('repository sync failed:', String((e as { stderr?: string }).stderr || e).slice(0, 400));
    return false;
  }
}

/** Sets up the agent's clone and its draft. Safe to call every wake. */
export function ensure() {
  mkdirSync(DATA, { recursive: true });
  if (hasGit && !existsSync(join(REPO, '.git'))) {
    mkdirSync(dirname(REPO), { recursive: true });
    if (REMOTE) git(['clone', '-q', '--branch', BRANCH, REMOTE, REPO], true, dirname(REPO));
    else { mkdirSync(REPO, { recursive: true }); git(['init', '-q', '-b', BRANCH]); }
    git(['config', 'user.name', process.env.AGENT_NAME ?? 'CORTEX']);
    git(['config', 'user.email', 'agent@users.noreply.github.com']);
  } else sync();
  mkdirSync(join(SELF, 'tools'), { recursive: true });
  if (!existsSync(join(SELF, 'README.md'))) {
    writeFileSync(join(SELF, 'README.md'), README);
    if (hasGit) { git(['add', '-A', '--', 'self']); git(['commit', '-q', '-m', 'I exist. Nothing written yet.']); sync(); }
  }
  if (!existsSync(DRAFT)) resetDraft();
}
function resetDraft() {
  rmSync(DRAFT, { recursive: true, force: true });
  mkdirSync(DRAFT, { recursive: true });
  for (const f of liveFiles()) {
    mkdirSync(dirname(join(DRAFT, f)), { recursive: true });
    cpSync(livePath(f), join(DRAFT, f));
  }
}

function safe(path: unknown) {
  if (typeof path !== 'string') throw new Error('path must be a string');
  const p = path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^self\//, '');
  if (!ALLOWED.some((re) => re.test(p)))
    throw new Error('That path is outside what you can edit. Allowed: tools/<name>.mjs, lib/<name>.mjs, notes/<name>.md, instructions.md, README.md, front-page.md (lowercase letters, digits, - and _).');
  return p;
}

const fileOf = (where: 'draft' | 'live', p: string) => (where === 'live' ? livePath(p) : join(DRAFT, p));
export const list = (where: 'draft' | 'live' = 'draft') => (where === 'live' ? liveFiles() : walk(DRAFT)).map((path) => ({ path, bytes: statSync(fileOf(where, path)).size }));
export function read(path: string, where: 'draft' | 'live' = 'draft') {
  const file = fileOf(where, safe(path));
  if (!existsSync(file)) throw new Error(`There is no ${path} in your ${where} code.`);
  return readFileSync(file, 'utf8');
}
export function write(path: string, content: string) {
  const p = safe(path);
  if (typeof content !== 'string') throw new Error('content must be a string');
  if (content.length > MAX_FILE) throw new Error(`That file is ${content.length} characters; the limit is ${MAX_FILE}. Split it.`);
  mkdirSync(dirname(join(DRAFT, p)), { recursive: true });
  writeFileSync(join(DRAFT, p), content);
  return p;
}
export function remove(path: string) {
  const file = join(DRAFT, safe(path));
  if (!existsSync(file)) return false;
  rmSync(file);
  return true;
}

/** What the draft would change if adopted. */
export function diff() {
  const live = new Set(liveFiles());
  const draft = new Set(walk(DRAFT));
  const text = (where: 'draft' | 'live', f: string) => readFileSync(fileOf(where, f), 'utf8');
  const lines = (where: 'draft' | 'live', f: string) => text(where, f).split('\n').length;
  const out: { path: string; change: 'added' | 'changed' | 'removed'; additions: number; deletions: number }[] = [];
  for (const f of draft) {
    if (!live.has(f)) out.push({ path: f, change: 'added', additions: lines('draft', f), deletions: 0 });
    else if (text('draft', f) !== text('live', f)) out.push({ path: f, change: 'changed', additions: lines('draft', f), deletions: lines('live', f) });
  }
  for (const f of live) if (!draft.has(f)) out.push({ path: f, change: 'removed', additions: 0, deletions: lines('live', f) });
  return out;
}

// ---------- credentials ----------

/** Credentials the operator has chosen to hand the agent: anything named SELF_* in the environment. */
export const secretNames = () => Object.keys(process.env).filter((k) => k.startsWith('SELF_') && !/^SELF_(REPO_DIR|DRAFT_DIR|DATA_DIR)$/.test(k) && !/^SELF_X_/.test(k) && process.env[k]).sort();
const secrets = () => Object.fromEntries(secretNames().map((k) => [k, process.env[k]!]));
// ---------- the sandbox ----------

type Ran = { ok: true; spec?: Spec; hasTest?: boolean; tested?: boolean; result?: unknown } | { ok: false; error: string };
export type Spec = { name: string; description: string; input_schema: { type: 'object'; properties: Record<string, object>; required?: string[] } };

function sandbox(mode: 'describe' | 'test' | 'run', dir: string, file: string, input: unknown, timeoutMs: number): Promise<Ran> {
  return new Promise((done) => {
    const finish = (r: Ran) => done(JSON.parse(redact(JSON.stringify(r))));
    const child = spawn(
      process.execPath,
      ['--permission', `--allow-fs-read=${join(dir, '*')}`, `--allow-fs-read=${RUNNER}`, `--allow-fs-read=${join(MODULES, '*')}`, `--allow-fs-write=${join(DATA, '*')}`, `--allow-fs-read=${join(DATA, '*')}`, RUNNER, mode, file],
      { cwd: dir, env: { SystemRoot: process.env.SystemRoot ?? '', NODE_NO_WARNINGS: '1' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    );
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill(); finish({ ok: false, error: `It did not finish within ${Math.round(timeoutMs / 1000)} seconds and was stopped.` }); }, timeoutMs);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => { clearTimeout(timer); finish({ ok: false, error: String(e) }); });
    child.on('close', () => {
      clearTimeout(timer);
      const at = out.lastIndexOf('@@RESULT@@');
      if (at < 0) return finish({ ok: false, error: (err || out || 'It exited without a result.').slice(0, 2000) });
      try { finish(JSON.parse(out.slice(at + 10))); } catch { finish({ ok: false, error: 'Its result was not valid JSON.' }); }
    });
    child.stdin.end(JSON.stringify({ input, secrets: secrets(), dataDir: DATA, allowedHosts: allowedHosts() }));
  });
}

// ---------- checking, adopting, undoing ----------

export type OwnTool = { spec: Spec; file: string; path: string };
async function inspect(dir: string, reserved: Set<string>, runTests: boolean) {
  const tools: OwnTool[] = [];
  const problems: { path: string; error: string }[] = [];
  const seen = new Map<string, string>();
  for (const path of walk(dir).filter((f) => /^tools\/.+\.mjs$/.test(f)).sort()) {
    const file = join(dir, path);
    try { execFileSync(process.execPath, ['--check', file], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' }); } catch (e: any) {
      problems.push({ path, error: `Syntax error: ${String(e.stderr || e.message).slice(0, 800)}` });
      continue;
    }
    const d = await sandbox('describe', dir, file, undefined, 15_000);
    if (!d.ok) { problems.push({ path, error: d.error }); continue; }
    const name = d.spec!.name;
    if (reserved.has(name)) { problems.push({ path, error: `The name "${name}" belongs to a built-in tool. Pick another.` }); continue; }
    if (seen.has(name)) { problems.push({ path, error: `The name "${name}" is already used by ${seen.get(name)}.` }); continue; }
    seen.set(name, path);
    if (runTests) {
      const t = await sandbox('test', dir, file, undefined, 45_000);
      if (!t.ok) { problems.push({ path, error: `Its own test failed: ${t.error}` }); continue; }
      if (!t.tested) { problems.push({ path, error: 'It has no test. Export an async function `test(env)` that exercises the tool and throws if it is wrong.' }); continue; }
    }
    tools.push({ spec: d.spec!, file, path });
  }
  return { tools, problems };
}

/** Does every tool in the draft load and pass its own test, and is the draft free of credential values? */
export async function check(reserved: Set<string>) {
  const { tools, problems } = await inspect(DRAFT, reserved, true);
  for (const path of walk(DRAFT)) {
    const text = readFileSync(join(DRAFT, path), 'utf8');
    if (leaks(text)) problems.push({ path, error: 'This file contains the value of one of your credentials. Your repository is public. Read credentials from env.secrets at run time and never write their values down.' });
  }
  return { ok: !problems.length, problems, tools: tools.map((t) => t.spec.name), changes: diff() };
}

/** Adopt the draft, only if it passes. Commits to self/ and pushes to the shared repository when one is configured. */
export async function apply(message: string, reserved: Set<string>) {
  const changes = diff();
  if (!changes.length) throw new Error('Your draft is identical to your live code. There is nothing to adopt.');
  const result = await check(reserved);
  if (!result.ok) return { adopted: false as const, problems: result.problems };
  for (const c of changes) {
    if (c.change === 'removed') rmSync(livePath(c.path));
    else { mkdirSync(dirname(livePath(c.path)), { recursive: true }); cpSync(join(DRAFT, c.path), livePath(c.path)); }
  }
  let sha = 'no-git';
  let pushed = false;
  if (hasGit) {
    git(['add', '-A', '--', 'self', ...(changes.some((c) => c.path === FRONT) ? ['README.md'] : [])]);
    git(['commit', '-q', '-m', redact(message).slice(0, 2000)]);
    pushed = sync();
    sha = git(['rev-parse', 'HEAD']);
    writeFileSync(LAST_ADOPT, sha);
  }
  return { adopted: true as const, sha, pushed, url: commitUrl(sha), changes, tools: result.tools };
}

/** Undo the most recent adopted change, keeping the history. */
export function revert(reason: string) {
  const target = hasGit && existsSync(LAST_ADOPT) ? readFileSync(LAST_ADOPT, 'utf8').trim() : '';
  if (!target) throw new Error('There is no adopted change to undo.');
  const undone = git(['log', '-1', '--format=%h %s', target]);
  git(['revert', '--no-edit', target]);
  git(['commit', '-q', '--amend', '-m', redact(`Undo "${undone.replace(/^\S+ /, '')}": ${reason}`).slice(0, 2000)]);
  rmSync(LAST_ADOPT, { force: true });
  const pushed = sync();
  resetDraft();
  const sha = git(['rev-parse', 'HEAD']);
  return { undone, sha, pushed, url: commitUrl(sha) };
}

/** The tools it has written and adopted, ready to call. A tool that will not load is reported, not run. */
export async function liveTools(reserved: Set<string>) {
  const { tools, problems } = await inspect(SELF, reserved, false);
  return { tools, broken: problems };
}

export async function run(tool: OwnTool, input: unknown) {
  const r = await sandbox('run', SELF, tool.file, input, 120_000);
  if (!r.ok) throw new Error(r.error);
  return r.result;
}

export function instructions() {
  const f = join(SELF, 'instructions.md');
  return existsSync(f) ? readFileSync(f, 'utf8').slice(0, 8000).trim() : '';
}
/** Where he runs from and what he has committed there himself, for the public page. */
export function source() {
  const sha = (process.env.RAILWAY_GIT_COMMIT_SHA ?? process.env.SOURCE_COMMIT ?? '').trim();
  const author = `^${(process.env.AGENT_NAME ?? 'CORTEX').replace(/[^A-Za-z0-9 _-]/g, '')} <`;
  let ownCommits = 0;
  let lastOwn: { sha: string; ts: number; message: string; url?: string } | undefined;
  if (hasGit && existsSync(join(REPO, '.git'))) {
    try {
      ownCommits = Number(git(['rev-list', '--count', `--author=${author}`, 'HEAD'])) || 0;
      const row = git(['log', '-1', `--author=${author}`, '--format=%H%x1f%ct%x1f%s']);
      if (row) { const [h, ct, message] = row.split('\x1f'); lastOwn = { sha: h, ts: Number(ct) * 1000, message: redact(message ?? '').slice(0, 220), url: commitUrl(h) }; }
    } catch { /* no history yet */ }
  }
  const onGitHub = !!web && /^https:\/\/github\.com\//.test(web);
  return { repo: repoName, url: onGitHub ? web : undefined, running: /^[0-9a-f]{40}$/.test(sha) ? sha : undefined, runningUrl: commitUrl(sha), ownCommits, lastOwn };
}

export function lastChange() {
  if (!hasGit || !existsSync(join(REPO, '.git'))) return null;
  try { return git(['log', '-1', '--format=%h %s (%cr)', '--', 'self']) || null; } catch { return null; }
}

const web = REMOTE?.replace(/\.git$/, '').replace(/\/$/, '');
/** "owner/name" when the shared repository is on GitHub, otherwise a plain label. */
export const repoName = web?.match(/github\.com[/:]([^/]+\/[^/]+)$/)?.[1] ?? (REMOTE ? 'shared repository' : 'self (local only)');
const commitUrl = (sha: string) => (web && /^https:\/\/github\.com\//.test(web) && /^[0-9a-f]{40}$/.test(sha) ? `${web}/commit/${sha}` : undefined);
