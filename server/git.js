// Git for the IDE: the repositories of the workspace, status, commit, branches and tags,
// history, comparing two revisions (or one with the working tree), file contents at a
// revision, fetch / pull / push, and worktrees.
//
// Every command runs `git` with an argument list (no shell), in a repository the workspace
// found itself (repositories()), never one the page names freely. Revisions from the page
// are checked (revOk) so that none can pass as an option.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export const WORKTREE = 'WORKTREE'; // "the working tree" as one side of a comparison
const MAX_SHOW = 4 * 1024 * 1024; // a file at a revision: shown up to this size
const SKIP = new Set(['node_modules', 'node_modules.nosync', 'target', 'build', 'out', 'bin', 'dist', '.gradle', '.idea', '.atf']);

const httpError = (status, message) => Object.assign(new Error(message), { status });

/** Runs git in `cwd`; resolves {out, err}; rejects with git's message (status 400) when it fails. */
export function git(cwd, args, { timeout = 30_000, input = null, okCodes = [0], maxBuffer = 64 << 20 } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile('git', args, {
      cwd,
      timeout,
      maxBuffer,
      encoding: 'buffer',
      // never wait for a password prompt in the server: fail with git's message instead
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '', GCM_INTERACTIVE: 'never', LC_ALL: 'C' },
    }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
      if (err && !okCodes.includes(code)) {
        const msg = String(stderr || '').trim() || String(stdout || '').trim() || err.message;
        return reject(httpError(err.killed ? 504 : 400, msg.replace(/^(fatal|error): /m, '')));
      }
      resolve({ out: stdout, err: String(stderr || ''), code });
    });
    if (input != null) child.stdin.end(input);
  });
}
const text = async (cwd, args, o) => (await git(cwd, args, o)).out.toString('utf8');

/** A revision from the page: a branch, tag, commit, HEAD~2, origin/x… never an option. */
export function revOk(r) {
  const s = String(r ?? '');
  // names, hashes, HEAD~2, main^2, HEAD@{1}, origin/x: nothing that could be read as an option
  if (!/^[\w./@{}+-]+([~^]\d*)*$/.test(s) || s.startsWith('-') || s.includes('..') || s.length > 250) throw httpError(400, `not a revision: ${s}`);
  return s;
}
/** A branch name for a new branch. */
export function branchOk(b) {
  const s = String(b ?? '').trim();
  if (!s || s.startsWith('-') || /[\s\0~^:?*[\\]|\.\.|@\{|\/\/|\/$|\.lock$|^\.|\/\./.test(s)) throw httpError(400, `not a valid branch name: ${s}`);
  return s;
}

// ---------------------------------------------------------------- repositories

/**
 * The git repositories of a workspace root: the one holding the root (when the root is a
 * folder inside a repository), and those inside it (a folder with several services, an ATF
 * project with several clones), three levels deep.
 */
export async function repositories(root) {
  const out = new Map();
  const add = (top, inner = false) => {
    if (!top || out.has(top)) return;
    out.set(top, { dir: top, name: path.basename(top), rel: path.relative(root, top) || '.', outside: !inner && top !== root && !top.startsWith(root + path.sep) });
  };
  try {
    add((await text(root, ['rev-parse', '--show-toplevel'])).trim());
  } catch { /* not inside a repository */ }
  const walk = (dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    if (dir !== root && entries.some((e) => e.name === '.git')) add(dir, true);
    if (depth >= 3) return;
    for (const e of entries) if (e.isDirectory() && !e.name.startsWith('.') && !SKIP.has(e.name)) walk(path.join(dir, e.name), depth + 1);
  };
  walk(root, 0);
  return [...out.values()];
}

// ---------------------------------------------------------------- status

const KIND = { M: 'modified', A: 'added', D: 'deleted', R: 'renamed', C: 'copied', U: 'conflict', T: 'modified', '?': 'untracked', '!': 'ignored' };

/** Branch, upstream, ahead/behind, and the changed files (index and working tree). */
export async function status(repo) {
  const raw = await text(repo, ['status', '--porcelain=v1', '--branch', '-z', '--untracked-files=all']);
  const parts = raw.split('\0');
  const head = { branch: null, upstream: null, ahead: 0, behind: 0, detached: false };
  const files = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p) continue;
    if (p.startsWith('## ')) {
      const h = p.slice(3);
      if (/^HEAD \(no branch\)/.test(h)) head.detached = true;
      const m = /^(.+?)(?:\.\.\.(\S+))?(?: \[(.*)\])?$/.exec(h.replace(/^(No commits yet on |Initial commit on )/, ''));
      if (m && !head.detached) {
        head.branch = m[1];
        head.upstream = m[2] || null;
        const ab = m[3] || '';
        head.ahead = Number(/ahead (\d+)/.exec(ab)?.[1] || 0);
        head.behind = Number(/behind (\d+)/.exec(ab)?.[1] || 0);
        head.gone = /gone/.test(ab);
      }
      continue;
    }
    const x = p[0], y = p[1], file = p.slice(3);
    let from = null;
    if (x === 'R' || x === 'C') from = parts[++i];
    const conflict = x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D');
    const kind = conflict ? 'conflict' : x === '?' ? 'untracked' : KIND[x !== ' ' ? x : y] || 'modified';
    files.push({ path: file, from, x, y, kind, staged: x !== ' ' && x !== '?', unstaged: y !== ' ' });
  }
  if (head.detached) head.commit = (await text(repo, ['rev-parse', '--short', 'HEAD']).catch(() => '')).trim();
  const op = ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'].find((f) => fs.existsSync(path.join(repo, '.git', f)));
  return { ...head, operation: op ? op.replace('_HEAD', '').toLowerCase() : null, files };
}

// ---------------------------------------------------------------- refs and history

/** Local and remote branches, tags, with their commit and when. */
export async function refs(repo) {
  const fmt = ['%(refname)', '%(objectname:short)', '%(committerdate:unix)', '%(subject)', '%(upstream:short)', '%(HEAD)'].join('%00');
  const raw = await text(repo, ['for-each-ref', `--format=${fmt}`, '--sort=-committerdate', 'refs/heads', 'refs/remotes', 'refs/tags']);
  const out = { local: [], remote: [], tags: [] };
  for (const line of raw.split('\n')) {
    if (!line) continue;
    const [ref, commit, when, subject, upstream, headMark] = line.split('\0');
    const r = { commit, when: Number(when) * 1000, subject, upstream: upstream || null };
    if (ref.startsWith('refs/heads/')) out.local.push({ ...r, name: ref.slice(11), current: headMark === '*' });
    else if (ref.startsWith('refs/remotes/')) { if (!ref.endsWith('/HEAD')) out.remote.push({ ...r, name: ref.slice(13) }); }
    else if (ref.startsWith('refs/tags/')) out.tags.push({ ...r, name: ref.slice(10) });
  }
  return out;
}

/** The last commits of a revision (or of a file at it). */
export async function log(repo, { rev = 'HEAD', limit = 100, file = null, skip = 0 } = {}) {
  const args = ['log', `--format=%H%x00%h%x00%an%x00%at%x00%D%x00%s`, `-n${Math.min(500, Number(limit) || 100)}`, `--skip=${Number(skip) || 0}`, revOk(rev)];
  if (file) args.push('--', file);
  const raw = await text(repo, args, { okCodes: [0, 128] }).catch(() => '');
  return raw.split('\n').filter(Boolean).map((l) => {
    const [hash, short, author, at, refsTxt, subject] = l.split('\0');
    return { hash, short, author, when: Number(at) * 1000, refs: refsTxt ? refsTxt.split(', ') : [], subject };
  });
}

/** One commit: message, author, the files it changed. */
export async function commitInfo(repo, rev) {
  const r = revOk(rev);
  const meta = await text(repo, ['show', '-s', '--format=%H%x00%an <%ae>%x00%at%x00%P%x00%B', r]);
  const [hash, author, at, parents, body] = meta.split('\0');
  const files = parents.trim() ? await changes(repo, `${hash}^`, hash) : [];
  return { hash, author, when: Number(at) * 1000, parents: parents.trim().split(' ').filter(Boolean), message: body.trim(), files };
}

// ---------------------------------------------------------------- comparing

/**
 * The files that differ between two revisions; `b` WORKTREE: the working tree (with the
 * files git does not track yet). mode '...': since the point the two diverged (what `b`
 * brought), as IntelliJ's "compare with branch" shows the other branch's own changes.
 */
export async function changes(repo, a, b = WORKTREE, { mode = '..' } = {}) {
  const A = revOk(a);
  const args = ['diff', '--name-status', '-z', '-M', '--no-color'];
  let base = A;
  if (b === WORKTREE) {
    if (mode === '...') base = (await text(repo, ['merge-base', A, 'HEAD'])).trim();
    args.push(base);
  } else {
    const B = revOk(b);
    args.push(mode === '...' ? `${A}...${B}` : A, ...(mode === '...' ? [] : [B]));
  }
  args.push('--');
  const parts = (await text(repo, args)).split('\0');
  const files = [];
  for (let i = 0; i < parts.length; i++) {
    const st = parts[i];
    if (!st) continue;
    const code = st[0];
    let from = null, file;
    if (code === 'R' || code === 'C') { from = parts[++i]; file = parts[++i]; }
    else file = parts[++i];
    files.push({ path: file, from, kind: KIND[code] || 'modified', code, score: st.length > 1 ? Number(st.slice(1)) : null });
  }
  if (b === WORKTREE) {
    const untracked = (await text(repo, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean);
    for (const f of untracked) files.push({ path: f, from: null, kind: 'untracked', code: '?' });
  }
  const lines = await numstat(repo, args).catch(() => new Map());
  for (const f of files) Object.assign(f, lines.get(f.path) || {});
  files.sort((x, y) => x.path.localeCompare(y.path));
  return { a: A, b, base: mode === '...' ? base : null, mode, files };
}
async function numstat(repo, nameStatusArgs) {
  const args = nameStatusArgs.map((x) => (x === '--name-status' ? '--numstat' : x));
  const parts = (await text(repo, args)).split('\0');
  const out = new Map();
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p) continue;
    const m = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(p);
    if (!m) continue;
    let file = m[3];
    if (file === '') { i++; file = parts[++i]; } // a rename: "", old, new
    out.set(file, m[1] === '-' ? { binary: true } : { added: Number(m[1]), deleted: Number(m[2]) });
  }
  return out;
}

/** A file's text at a revision (WORKTREE: on disk); missing: null. */
export async function show(repo, rev, file) {
  const rel = String(file || '');
  if (!rel || rel.startsWith('/') || rel.split('/').includes('..')) throw httpError(400, 'bad path');
  if (rev === WORKTREE) {
    const abs = path.join(repo, rel);
    try {
      const st = await fsp.stat(abs);
      if (st.size > MAX_SHOW) return { text: null, tooLarge: true };
      const buf = await fsp.readFile(abs);
      return buf.includes(0) ? { text: null, binary: true } : { text: buf.toString('utf8') };
    } catch { return { text: null, missing: true }; }
  }
  const R = revOk(rev);
  try {
    const { out } = await git(repo, ['show', `${R}:${rel}`], { maxBuffer: MAX_SHOW + 1024 });
    if (out.includes(0)) return { text: null, binary: true };
    return { text: out.toString('utf8') };
  } catch (e) {
    if (/exists on disk, but not in|does not exist in|path .* does not exist/i.test(e.message)) return { text: null, missing: true };
    if (/maxBuffer/i.test(e.message)) return { text: null, tooLarge: true };
    throw e;
  }
}

// ---------------------------------------------------------------- changing

const pathsOk = (paths) => {
  const list = (Array.isArray(paths) ? paths : []).map(String);
  for (const p of list) if (!p || p.startsWith('/') || p.startsWith('-') || p.split('/').includes('..')) throw httpError(400, `bad path: ${p}`);
  return list;
};

/** Commits the given files (their current content; new files are added), or all changes. */
export async function commit(repo, { message, paths = null, amend = false }) {
  const msg = String(message || '').trim();
  if (!msg && !amend) throw httpError(400, 'a commit message is needed');
  const list = paths ? pathsOk(paths) : null;
  if (list && !list.length) throw httpError(400, 'no files selected');
  if (list) await git(repo, ['add', '-A', '--', ...list]);
  else await git(repo, ['add', '-A']);
  const args = ['commit', '--no-edit'];
  if (amend) args.push('--amend');
  if (msg) args.push('-F', '-');
  if (list) args.push('--', ...list);
  const r = await git(repo, args, { input: msg || null });
  const hash = (await text(repo, ['rev-parse', '--short', 'HEAD'])).trim();
  return { ok: true, commit: hash, output: r.out.toString('utf8').trim() };
}

/** Undoes the changes of tracked files (back to HEAD, index and working tree). */
export async function rollback(repo, { paths }) {
  const list = pathsOk(paths);
  if (!list.length) return { ok: true };
  await git(repo, ['restore', '--source=HEAD', '--staged', '--worktree', '--', ...list]);
  return { ok: true };
}

/** Switches to a branch (a remote one: a local branch tracking it), a tag or a commit (detached). */
export async function checkout(repo, { ref, create = null, base = null }) {
  if (create) {
    const name = branchOk(create);
    await git(repo, ['switch', '-c', name, ...(base ? [revOk(base)] : [])]);
    return { ok: true, branch: name };
  }
  const r = revOk(ref);
  const { local, remote } = await refs(repo);
  if (local.some((b) => b.name === r)) await git(repo, ['switch', r]);
  else if (remote.some((b) => b.name === r)) {
    const name = r.slice(r.indexOf('/') + 1);
    if (local.some((b) => b.name === name)) await git(repo, ['switch', name]);
    else await git(repo, ['switch', '--track', r]);
  } else await git(repo, ['switch', '--detach', r]);
  return { ok: true };
}

export async function fetchAll(repo) {
  const r = await git(repo, ['fetch', '--all', '--prune'], { timeout: 180_000 });
  return { ok: true, output: (r.err || r.out.toString()).trim() };
}

/** Pull: merge (default), rebase, or fast-forward only. */
export async function pull(repo, { how = 'merge' } = {}) {
  const flag = how === 'rebase' ? '--rebase' : how === 'ff-only' ? '--ff-only' : '--no-rebase';
  const r = await git(repo, ['pull', flag], { timeout: 180_000 });
  return { ok: true, output: (r.out.toString() + r.err).trim() };
}

/** Push the current branch (sets the upstream on its first push). */
export async function push(repo, { force = false } = {}) {
  const st = await status(repo);
  if (!st.branch) throw httpError(400, 'not on a branch (detached HEAD)');
  const args = ['push'];
  if (force) args.push('--force-with-lease');
  if (!st.upstream) {
    const remotes = (await text(repo, ['remote'])).split('\n').filter(Boolean);
    if (!remotes.length) throw httpError(400, 'this repository has no remote');
    args.push('-u', remotes.includes('origin') ? 'origin' : remotes[0], st.branch);
  }
  const r = await git(repo, args, { timeout: 180_000 });
  return { ok: true, output: (r.out.toString() + r.err).trim() };
}

// ---------------------------------------------------------------- worktrees

/** The worktrees of a repository (its main one first). */
export async function worktrees(repo) {
  const raw = await text(repo, ['worktree', 'list', '--porcelain']);
  const out = [];
  let cur = null;
  for (const line of raw.split('\n')) {
    if (line.startsWith('worktree ')) out.push((cur = { dir: line.slice(9), branch: null, head: null, detached: false, locked: false, prunable: false }));
    else if (!cur) continue;
    else if (line.startsWith('HEAD ')) cur.head = line.slice(5, 12);
    else if (line.startsWith('branch ')) cur.branch = line.slice(7).replace(/^refs\/heads\//, '');
    else if (line === 'detached') cur.detached = true;
    else if (line.startsWith('locked')) cur.locked = true;
    else if (line.startsWith('prunable')) cur.prunable = true;
    else if (line === 'bare') cur.bare = true;
  }
  if (out[0]) out[0].main = true;
  return out;
}

/** The repository's main clone (for a worktree: the clone it belongs to). */
export async function mainClone(repo) {
  const common = (await text(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
  return path.basename(common) === '.git' ? path.dirname(common) : common;
}

/**
 * A new worktree at `dir`: a new branch (from `base`), or an existing branch checked out
 * there. `dir` must not exist (or be an empty folder).
 */
export async function worktreeAdd(repo, { dir, branch, newBranch = true, base = null }) {
  const target = path.resolve(String(dir || ''));
  if (!dir || !path.isAbsolute(String(dir))) throw httpError(400, 'an absolute folder is needed');
  if (fs.existsSync(target) && fs.readdirSync(target).length) throw httpError(400, `${target} exists and is not empty`);
  const args = ['worktree', 'add'];
  if (newBranch) args.push('-b', branchOk(branch), target, ...(base ? [revOk(base)] : []));
  else args.push(target, revOk(branch));
  const r = await git(repo, args, { timeout: 120_000 });
  return { ok: true, dir: target, output: (r.out.toString() + r.err).trim() };
}

/** Removes a worktree (git refuses when it has changes). */
export async function worktreeRemove(repo, { dir }) {
  const list = await worktrees(repo);
  const w = list.find((x) => x.dir === dir);
  if (!w) throw httpError(404, 'no such worktree');
  if (w.main) throw httpError(400, 'the main worktree cannot be removed');
  await git(repo, ['worktree', 'remove', '--', w.dir]);
  return { ok: true };
}
