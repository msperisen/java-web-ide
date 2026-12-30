// A project from GitLab or GitHub (File › New › Project from Version Control in IntelliJ): the
// servers to offer, your repositories there, and git clone into a folder, in the background
// with its progress. The logins are the merge requests' (server/forge.js) and git's own.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gh, gl, whoami, execTool } from './forge.js';
import { git, gitEnv, gitlabEnv, loginArgs, remoteOf } from './git.js';

const httpError = (status, message) => Object.assign(new Error(message), { status });
const HOME = os.homedir();
const isGithub = (host) => host === 'github.com' || host === process.env.GH_HOST;

/** The servers to offer: the open repositories' first, then $GITLAB_URL's, GitHub, and gitlab.com when there is no other GitLab. */
export async function accounts(repos = []) {
  const hosts = new Set();
  let ssh = false;
  for (const dir of repos.slice(0, 20)) {
    const out = (await git(dir, ['config', '--get-regexp', '^remote\\..*\\.url$'], { okCodes: [0, 1] }).catch(() => null))?.out.toString('utf8') || '';
    for (const l of out.split('\n')) {
      const url = l.slice(l.indexOf(' ') + 1);
      const r = l && remoteOf(url);
      if (!r || !/^[\w.-]+\.[\w-]+$/.test(r.host)) continue; // a name of ~/.ssh/config, a local folder
      if (/^bitbucket\.|^dev\.azure\.|codeberg\.org$/.test(r.host)) continue;
      hosts.add(r.host);
      if (!/^https?:/i.test(url)) ssh = true;
    }
  }
  const g = gitlabEnv();
  if (g) hosts.add(g.host);
  hosts.add(process.env.GH_HOST || 'github.com');
  if (![...hosts].some((h) => !isGithub(h))) hosts.add('gitlab.com');
  return { accounts: [...hosts].map((host) => ({ host, provider: isGithub(host) ? 'github' : 'gitlab' })), ssh };
}

const ghCache = new Map(); // host -> {at, items}: all your repositories, for the search
const fromGh = (r) => ({ path: r.full_name, description: r.description || '', private: !!r.private, archived: !!r.archived, updated: r.pushed_at || r.updated_at, https: r.clone_url, ssh: r.ssh_url });
const fromGl = (r) => ({ path: r.path_with_namespace, description: r.description || '', private: r.visibility ? r.visibility !== 'public' : false, archived: !!r.archived, updated: r.last_activity_at, https: r.http_url_to_repo, ssh: r.ssh_url_to_repo });

/** Your repositories on `host` (one of accounts()'s), the last changed first; `q`: those whose path has its words. */
export async function projects(repos, host, q = '') {
  const a = (await accounts(repos)).accounts.find((x) => x.host === host);
  if (!a) throw httpError(400, `not one of the servers offered: ${host}`); // a login is sent there
  const f = { ...a, path: '' };
  const words = String(q).toLowerCase().split(/\s+/).filter(Boolean);
  if (a.provider === 'gitlab') {
    await whoami(f, HOME); // says how to log in when there is no login
    const p = new URLSearchParams({ membership: 'true', order_by: 'last_activity_at', sort: 'desc', per_page: '50' });
    if (words.length) { p.set('search', words.join(' ')); p.set('search_namespaces', 'true'); }
    return { items: (await gl(f, HOME, 'GET', `projects?${p}`)).map(fromGl) };
  }
  const page = (n) => gh(f, 'GET', `user/repos?per_page=100&sort=pushed&page=${n}`);
  if (!words.length) return { items: (await page(1)).slice(0, 50).map(fromGh) };
  // GitHub's search finds everybody's repositories: search yours here
  let c = ghCache.get(host);
  if (!c || Date.now() - c.at > 120_000) {
    const items = [];
    for (let n = 1; n <= 20; n++) { const chunk = await page(n); items.push(...chunk.map(fromGh)); if (chunk.length < 100) break; }
    ghCache.set(host, c = { at: Date.now(), items });
  }
  return { items: c.items.filter((r) => words.every((w) => r.path.toLowerCase().includes(w))).slice(0, 50) };
}

/** An address git may clone: https, ssh or git (never an option, a local path or a transport command such as ext::). */
export function cloneUrl(url) {
  const u = String(url || '').trim();
  const ok = u.length < 2000 && !/[\s\0]/.test(u) && (/^(https?|ssh|git):\/\/[^/-][^/]*\/.+/i.test(u) || /^([\w.-]+@)?[A-Za-z0-9][\w.-]+:(?!:)[^-:].*/.test(u) && !/^[a-z+]+:\/\//i.test(u));
  if (!ok) throw httpError(400, 'not the address of a repository (https://…, ssh://… or git@host:path)');
  return u;
}

const jobs = new Map(); // id -> job
let nextId = 1;
const view = (j) => ({ id: j.id, dir: j.dir, state: j.state, text: j.text, percent: j.percent, error: j.error });
/** Without a login that is part of an address. */
const redact = (s) => String(s).replace(/(\w+:\/\/)[^/@\s]+@/g, '$1');

/** Clones `url` into `dir` (new, or an empty folder): {id, dir}; status() tells how it goes. */
export async function start({ url, dir }) {
  const from = cloneUrl(url);
  const raw = String(dir || '').trim().replace(/^~(?=$|\/)/, HOME);
  if (!path.isAbsolute(raw)) throw httpError(400, 'which folder? (its full path)');
  const to = path.resolve(raw);
  if ([...jobs.values()].some((j) => j.state === 'running' && j.dir === to)) throw httpError(409, `already being cloned: ${to}`);
  if (fs.existsSync(to)) {
    if (!fs.statSync(to).isDirectory()) throw httpError(409, `${to} is a file`);
    if (fs.readdirSync(to).length) throw httpError(409, `${to} exists and is not empty`);
  }
  // GitHub over https without a helper that knows it: gh's login, kept in the clone's own
  // configuration (the command, not the token), so fetch and push work there too
  const login = [];
  const r = remoteOf(from);
  if (/^https:/i.test(from) && r && isGithub(r.host)) {
    const have = (await git(HOME, ['config', '--get-urlmatch', 'credential.helper', `https://${r.host}`], { okCodes: [0, 1] }).catch(() => null))?.out.toString() || '';
    if (!/gh\b.*git-credential/.test(have) && (await execTool(process.env.JAVA_IDE_GH || 'gh', ['auth', 'token', '--hostname', r.host], { timeout: 5000 })).ok) login.push('-c', `credential.https://${r.host}.helper=!gh auth git-credential`);
  }
  const job = { id: String(nextId++), dir: to, state: 'running', text: 'Connecting…', percent: null, error: null };
  jobs.set(job.id, job);
  // detached: a session of its own, without the server's terminal, so that ssh cannot stop to
  // ask there (an unknown host, a passphrase): it fails with its message instead
  const child = spawn('git', [...loginArgs(), 'clone', '--progress', ...login, '--', from, to], { cwd: HOME, env: gitEnv(), stdio: ['ignore', 'ignore', 'pipe'], detached: true });
  job.stop = () => { try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ } };
  let said = '';
  child.stderr.on('data', (d) => {
    const s = d.toString('utf8');
    said = (said + s).slice(-8000);
    const line = s.split(/[\r\n]+/).map((x) => x.trim()).filter(Boolean).at(-1);
    if (!line) return;
    job.text = redact(line.replace(/^remote:\s*/, '')).slice(0, 200);
    const m = /(\d+)%/.exec(line);
    job.percent = m && /Receiving|Resolving|Updating/.test(line) ? Number(m[1]) : null;
  });
  const end = (state, error = null) => { if (job.state !== 'running') return; job.state = state; job.error = error; setTimeout(() => jobs.delete(job.id), 600_000).unref(); };
  child.on('error', (e) => end('failed', e.code === 'ENOENT' ? 'git is not installed' : e.message));
  child.on('close', (code) => {
    if (code === 0) return end('done');
    if (job.cancelled) return end('cancelled');
    const lines = redact(said).split(/[\r\n]+/).map((l) => l.trim()).filter((l) => l && !/%|^Cloning into/.test(l));
    end('failed', lines.slice(-4).join('\n').replace(/^(fatal|error): /gm, '') || `git clone ended with ${code}`);
  });
  return view(job);
}
const jobOf = (id) => { const j = jobs.get(String(id)); if (!j) throw httpError(404, 'no such clone'); return j; };
export const status = (id) => view(jobOf(id));
/** Stops it; git removes what it had cloned so far. */
export function cancel(id) { const j = jobOf(id); if (j.state === 'running') { j.cancelled = true; j.stop(); } return view(j); }
export function stopAll() { for (const j of jobs.values()) if (j.state === 'running') { j.cancelled = true; j.stop(); } }
