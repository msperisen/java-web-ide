// The IDE itself: its version and, when it runs from a git checkout, whether that is up to date
// with its remote branch; an update (git pull --ff-only, npm install when the dependencies
// changed) and a restart (Settings › Java Web IDE).
//
// How it restarts depends on what started it (JAVA_IDE_RESTART overrides):
//   atf-web  (started by atf-web, IPC): it exits; atf-web starts it again on the next request
//   self     (started by hand): it starts a copy of itself, same arguments, then exits
//   exit     (a service manager that restarts it: systemd, Docker): it exits
//   off      it does not restart: you do

import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const APP_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo', LC_ALL: 'C' };

const git = (args, { dir = APP_ROOT, timeout = 15000 } = {}) => new Promise((resolve) => {
  execFile('git', ['-C', dir, ...args], { env: GIT_ENV, timeout, maxBuffer: 4 << 20 }, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout).trim(), err: String(stderr || err?.message || '').trim() }));
});

/** How a restart works here. */
export function restartMode(env = process.env, forked = !!process.send) {
  const want = (env.JAVA_IDE_RESTART || '').toLowerCase();
  if (['self', 'exit', 'off'].includes(want)) return want;
  return forked ? 'atf-web' : 'self';
}

/**
 * A git remote's address as {url, label} for a link: `git@host:o/r.git`, `ssh://…`, `https://…`
 * become https://host/o/r (a user name or token in it is left out); a local path or file:// has
 * no url, only its label.
 */
export function webUrl(remote) {
  if (!remote) return null;
  let host, repo;
  let m = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(remote); // scp-like: git@github.com:o/r.git
  if (m && !/^[a-z][a-z0-9+.-]*:\/\//i.test(remote)) [, host, repo] = m;
  else if ((m = /^(?:https?|ssh|git):\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(remote))) [, host, repo] = m;
  else return { url: null, label: remote.replace(/^file:\/\//, '') };
  repo = repo.replace(/\.git\/?$/, '').replace(/\/$/, '');
  return { url: `https://${host}/${repo}`, label: `${host}/${repo}` };
}

/** The remote a checkout follows (its branch's remote, else origin, else the first) as webUrl gives it. */
export function remoteLink(dir) {
  const run = (...a) => { try { return execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', env: GIT_ENV, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } };
  const branch = run('symbolic-ref', '--short', '-q', 'HEAD');
  const remotes = run('remote').split('\n').filter(Boolean);
  const name = (branch && run('config', `branch.${branch}.remote`)) || (remotes.includes('origin') ? 'origin' : remotes[0]);
  return name && name !== '.' ? webUrl(run('remote', 'get-url', name)) : null;
}

function packageVersion(dir = APP_ROOT) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version || null; } catch { return null; }
}

/** The commit the checkout is at (null: no git checkout of the IDE). */
async function headOf(dir) {
  const top = await git(['rev-parse', '--show-toplevel'], { dir });
  if (!top.ok) return null;
  // the IDE's folder must be the checkout's top (not a folder inside someone else's repository)
  if (fs.realpathSync(top.out) !== fs.realpathSync(dir)) return null;
  const h = await git(['rev-parse', 'HEAD'], { dir });
  return h.ok ? h.out : null;
}

let started = null; // the commit the running code is from
export async function recordStart(dir = APP_ROOT) { started = await headOf(dir); return started; }

let lastFetch = { at: 0, error: null };
/**
 * The IDE's version: {version, node, dir, restart, running, git: null | {branch, commit, date,
 * subject, upstream, ahead, behind, incoming: [{hash, date, subject}], changed: [files],
 * restartNeeded, fetchedAt, fetchError}}. `fetch`: ask the remote first (git fetch).
 */
export async function info({ fetch = false, dir = APP_ROOT } = {}) {
  const out = { version: packageVersion(dir), node: process.version, dir, restart: restartMode(), running: started, git: null };
  const head = await headOf(dir);
  if (!head) return out;
  const [branch, last, upstream, status] = await Promise.all([
    git(['symbolic-ref', '--short', '-q', 'HEAD'], { dir }),
    git(['log', '-1', '--format=%h%x09%cI%x09%s'], { dir }),
    git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], { dir }),
    git(['status', '--porcelain', '--untracked-files=no'], { dir }),
  ]);
  const [short, date, ...subject] = last.out.split('\t');
  const g = out.git = {
    branch: branch.ok && branch.out ? branch.out : null, commit: short, head, date, subject: subject.join('\t'),
    upstream: upstream.ok ? upstream.out : null, remote: remoteLink(dir), ahead: 0, behind: 0, incoming: [],
    changed: status.out ? status.out.split('\n').map((l) => l.replace(/^\s*\S+\s+/, '')) : [], // (trimmed: ' M a' is 'M a')
    restartNeeded: !!started && started !== head,
    fetchedAt: lastFetch.at || null, fetchError: lastFetch.error,
  };
  if (!g.upstream) return out;
  if (fetch) {
    const remote = g.upstream.split('/')[0];
    const f = await git(['fetch', '--quiet', remote], { dir, timeout: 30000 });
    lastFetch = { at: Date.now(), error: f.ok ? null : f.err.split('\n').filter(Boolean).pop() || 'git fetch failed' };
    g.fetchedAt = lastFetch.at; g.fetchError = lastFetch.error;
  }
  const counts = await git(['rev-list', '--left-right', '--count', 'HEAD...@{u}'], { dir });
  if (counts.ok) [g.ahead, g.behind] = counts.out.split(/\s+/).map(Number);
  if (g.behind) {
    const inc = await git(['log', '--format=%h%x09%cI%x09%s', '-30', 'HEAD..@{u}'], { dir });
    g.incoming = inc.out ? inc.out.split('\n').map((l) => { const [hash, d, ...s] = l.split('\t'); return { hash, date: d, subject: s.join('\t') }; }) : [];
  }
  return out;
}

/** Why the checkout cannot be updated here (null: it can). */
export function cannotUpdate(i) {
  if (!i.git) return 'the IDE does not run from a git checkout';
  if (!i.git.branch) return 'the checkout is not on a branch (detached HEAD)';
  if (!i.git.upstream) return `${i.git.branch} has no remote branch to update from`;
  if (i.git.changed.length) return `the IDE's folder has local changes (${i.git.changed.slice(0, 3).join(', ')}${i.git.changed.length > 3 ? ', …' : ''})`;
  if (i.git.ahead) return `${i.git.branch} has ${i.git.ahead} commit${i.git.ahead > 1 ? 's' : ''} that ${i.git.ahead > 1 ? 'are' : 'is'} not on ${i.git.upstream}: update it by hand`;
  return null;
}

let updating = null;
/**
 * Updates the checkout: git pull --ff-only, then npm install when package.json or its lock
 * changed. `onLine(text)` gets the log. Resolves to {from, to, commits, npm, workspace} (workspace:
 * atf-web's part of the IDE changed: atf-web needs a restart of its own for it).
 */
export function update({ onLine = () => {}, dir = APP_ROOT, npm = 'npm' } = {}) {
  if (updating) return updating;
  const run = (cmd, args) => new Promise((resolve, reject) => {
    onLine(`$ ${[cmd, ...args].join(' ')}`);
    const p = spawn(cmd, args, { cwd: dir, env: GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] });
    const each = (d) => String(d).split('\n').filter((l) => l.trim()).forEach((l) => onLine(l));
    p.stdout.on('data', each);
    p.stderr.on('data', each);
    p.on('error', reject);
    p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} ${args[0]} ended with ${code}`))));
  });
  updating = (async () => {
    const before = await info({ fetch: true, dir });
    const why = cannotUpdate(before);
    if (why) throw new Error(why);
    if (before.git.fetchError) throw new Error(`git fetch: ${before.git.fetchError}`);
    if (!before.git.behind) { onLine('already up to date'); return { from: before.git.head, to: before.git.head, commits: 0, npm: false, workspace: false }; }
    await run('git', ['-C', dir, 'pull', '--ff-only']);
    const to = (await git(['rev-parse', 'HEAD'], { dir })).out;
    const files = (await git(['diff', '--name-only', before.git.head, to], { dir })).out.split('\n').filter(Boolean);
    const deps = files.some((f) => f === 'package.json' || f === 'package-lock.json');
    if (deps) await run(npm, ['install', '--no-audit', '--no-fund']);
    else onLine('the dependencies did not change (no npm install)');
    const workspace = files.some((f) => f.startsWith('atf-workspace/'));
    onLine(`updated ${before.git.commit} → ${to.slice(0, 7)} (${before.git.behind} commit${before.git.behind > 1 ? 's' : ''})`);
    return { from: before.git.head, to, commits: before.git.behind, npm: deps, workspace };
  })().finally(() => { updating = null; });
  return updating;
}

/**
 * The arguments to start the IDE again with: its own, with the folder it shows now (Open Project
 * may have changed it) and the port it listens on (also when it was started with --port 0).
 */
export function restartArgs(argv, { root, port }) {
  const out = [];
  let dirDone = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' || a === '-p') { out.push(a, String(port)); i++; } else if (a === '--host') { out.push(a, argv[++i]); } else if (!a.startsWith('-') && !dirDone) { out.push(root); dirDone = true; } else out.push(a);
  }
  if (!dirDone) out.unshift(root);
  if (!out.includes('--port') && !out.includes('-p')) out.push('--port', String(port));
  return out;
}

/** Starts a copy of this process (same node, script, arguments as restartArgs gives). */
export function spawnCopy(args) {
  const child = spawn(process.execPath, [...process.execArgv, process.argv[1], ...args], { cwd: process.cwd(), env: { ...process.env, JAVA_IDE_RESTARTED: '1' }, stdio: 'inherit', detached: true });
  child.unref();
  return child.pid;
}
