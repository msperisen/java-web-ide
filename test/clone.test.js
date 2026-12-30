// server/clone.js: your repositories on a fake GitLab and a fake `gh`, and git clone from a
// local "server" repository (git's insteadOf names it as a GitLab's). Nothing reaches a server.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { repoName, repoUrl } from '../public/js/clone.js';

let tmp, C, server, repo;
const calls = [];
const g = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' } }).trim();
const finished = async (id) => { for (let i = 0; i < 200; i++) { const s = C.status(id); if (s.state !== 'running') return s; await new Promise((r) => setTimeout(r, 50)); } throw new Error('the clone does not end'); };

before(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ide-clone-')));
  const bare = path.join(tmp, 'server.git');
  repo = path.join(tmp, 'work');
  g(tmp, 'init', '-q', '--bare', '-b', 'main', bare);
  g(tmp, 'init', '-q', '-b', 'main', repo);
  fs.writeFileSync(path.join(repo, 'A.java'), 'class A {}\n');
  g(repo, 'add', '.'); g(repo, 'commit', '-qm', 'A');
  g(repo, 'push', '-q', bare, 'main');
  g(repo, 'remote', 'add', 'origin', 'https://gitlab.example.com/grp/proj.git');
  server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    calls.push({ path: u.pathname, query: Object.fromEntries(u.searchParams), token: req.headers['private-token'] || null });
    const send = (status, j) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(j)); };
    if (req.headers['private-token'] !== 'tok') return send(401, { message: '401 Unauthorized' });
    if (u.pathname === '/api/v4/user') return send(200, { username: 'me' });
    if (u.pathname === '/api/v4/projects') return send(200, [{ path_with_namespace: 'grp/proj', description: null, visibility: 'private', last_activity_at: '2026-01-01', http_url_to_repo: 'https://gitlab.example.com/grp/proj.git', ssh_url_to_repo: 'git@gitlab.example.com:grp/proj.git' }]);
    send(404, { message: '404' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const gh = path.join(tmp, 'gh');
  fs.writeFileSync(gh, `#!/usr/bin/env node
const route = process.argv.find((x) => x.startsWith('user/repos'));
if (!route) process.exit(1);
const r = (n) => ({ full_name: 'o/' + n, clone_url: 'https://github.com/o/' + n + '.git', ssh_url: 'git@github.com:o/' + n + '.git' });
const page = Number(/page=(\\d+)$/.exec(route)[1]);
process.stdout.write(JSON.stringify(page === 1 ? Array.from({ length: 100 }, (_, i) => r('repo' + i)) : page === 2 ? [r('Shop-API')] : []));
`);
  fs.chmodSync(gh, 0o755);
  // git's configuration for this test: the server's address is the local repository
  const cfg = path.join(tmp, 'gitconfig');
  fs.writeFileSync(cfg, `[url "${bare}"]\n\tinsteadOf = https://gitlab.example.com/grp/proj.git\n[url "${tmp}/none.git"]\n\tinsteadOf = https://gitlab.example.com/grp/none.git\n`);
  Object.assign(process.env, { JAVA_IDE_GH: gh, GIT_CONFIG_GLOBAL: cfg, JAVA_IDE_GITLAB_API_URL: `http://127.0.0.1:${server.address().port}/api/v4`, GITLAB_TOKEN: 'tok', JAVA_IDE_GLAB: path.join(tmp, 'no-glab'), JAVA_IDE_GIT_CREDENTIALS: 'off' });
  delete process.env.GITLAB_URL; delete process.env.GH_HOST;
  C = await import('../server/clone.js');
});
after(() => { server?.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('the servers offered: the open project’s first, GitHub too; no login goes to another', async () => {
  assert.deepEqual(await C.accounts([repo]), { accounts: [{ host: 'gitlab.example.com', provider: 'gitlab' }, { host: 'github.com', provider: 'github' }], ssh: false });
  assert.deepEqual((await C.accounts([])).accounts.map((a) => a.host), ['github.com', 'gitlab.com']);
  const before = calls.length;
  await assert.rejects(C.projects([repo], 'evil.example.com'), /not one of the servers/);
  assert.equal(calls.length, before);
});

test('your repositories: GitLab searches, GitHub’s are searched over all pages', async () => {
  const gl = await C.projects([repo], 'gitlab.example.com', 'grp pr');
  assert.deepEqual(gl.items.map((r) => [r.path, r.private, r.description]), [['grp/proj', true, '']]);
  assert.deepEqual([calls.at(-1).query.membership, calls.at(-1).query.search], ['true', 'grp pr']);
  assert.equal((await C.projects([repo], 'github.com')).items.length, 50);
  assert.deepEqual((await C.projects([repo], 'github.com', 'shop')).items.map((r) => r.ssh), ['git@github.com:o/Shop-API.git']);
});

test('cloning: into a new or empty folder, with the server as origin', async () => {
  const dir = path.join(tmp, 'new folder', 'proj');
  const j = await C.start({ url: 'https://gitlab.example.com/grp/proj.git', dir });
  assert.equal(j.dir, dir);
  assert.deepEqual([(await finished(j.id)).state, fs.existsSync(path.join(dir, 'A.java'))], ['done', true]);
  assert.equal(g(dir, 'config', 'remote.origin.url'), 'https://gitlab.example.com/grp/proj.git');
  await assert.rejects(C.start({ url: 'https://gitlab.example.com/grp/proj.git', dir }), /not empty/);
  await assert.rejects(C.start({ url: 'https://gitlab.example.com/grp/proj.git', dir: 'proj' }), /full path/);
});

test('a clone that fails says why, and leaves no folder', async () => {
  const dir = path.join(tmp, 'gone');
  const s = await finished((await C.start({ url: 'https://gitlab.example.com/grp/none.git', dir })).id);
  assert.equal(s.state, 'failed');
  assert.match(s.error, /does not exist|not appear to be a git repository/);
  assert.equal(fs.existsSync(dir), false);
});

test('a clone stopped: nothing is left of it', async () => {
  const saved = process.env.GIT_SSH_COMMAND;
  process.env.GIT_SSH_COMMAND = 'sleep 30 #'; // a server that does not answer
  try {
    const dir = path.join(tmp, 'stopped');
    const j = await C.start({ url: 'git@gitlab.example.com:grp/slow.git', dir });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(C.status(j.id).state, 'running');
    await assert.rejects(C.start({ url: 'git@gitlab.example.com:grp/slow.git', dir }), /already being cloned/);
    C.cancel(j.id);
    assert.equal((await finished(j.id)).state, 'cancelled');
    assert.equal(fs.existsSync(dir), false);
  } finally { if (saved === undefined) delete process.env.GIT_SSH_COMMAND; else process.env.GIT_SSH_COMMAND = saved; }
});

test('addresses: only what is one; never an option or a command', () => {
  for (const u of ['https://github.com/o/r.git', 'ssh://git@host:2222/o/r', 'git@github.com:o/r.git', 'http://localhost:3000/o/r']) assert.equal(C.cloneUrl(` ${u} `), u);
  for (const u of ['', '--upload-pack=x', '-u', 'ext::sh -c x', 'ext::sh', 'file:///etc', '/etc', '../x', 'https://a/b c', 'ssh://-oProxyCommand=x/y', '-oProxyCommand=x:y', 'a@-oProxyCommand=x:y']) assert.throws(() => C.cloneUrl(u), /not the address/, u);
});

test('the folder’s name, and the repository of a web page’s address', () => {
  assert.deepEqual(['https://github.com/o/r.git', 'git@h:r.git', 'git@h:g/sub/r', 'https://h/g/r/'].map(repoName), ['r', 'r', 'r', 'r']);
  assert.equal(repoUrl('https://gitlab.example.com/g/sub/r/-/merge_requests/7/diffs?x=1'), 'https://gitlab.example.com/g/sub/r');
  assert.equal(repoUrl('https://github.com/o/r/pull/5#x'), 'https://github.com/o/r');
  assert.equal(repoUrl('https://github.com/o/r.git'), 'https://github.com/o/r.git');
  assert.equal(repoUrl('git@h:g/r.git'), 'git@h:g/r.git');
});

test('atf-web’s IDE tab: clones without an open IDE, and gets the form’s files, no others', async () => {
  const { default: routes, app } = await import('../atf-workspace/server.mjs');
  const stateDir = path.join(tmp, 'atf-state');
  fs.mkdirSync(stateDir);
  const atf = { stateDir: () => stateDir, projects: () => [], plans: () => [], settings: async () => ({}), log() {} };
  const r = routes(atf);
  assert.deepEqual((await r['GET clone-accounts']()).accounts.map((a) => a.host), ['github.com', 'gitlab.com']); // nothing opened yet
  const dir = path.join(tmp, 'from-atf');
  const { id } = await r['POST clone']({}, { url: 'https://gitlab.example.com/grp/proj.git', dir });
  assert.equal((await finished(id)).state, 'done');
  assert.deepEqual([r['GET clone-status']({ id }).state, fs.existsSync(path.join(dir, 'A.java'))], ['done', true]);
  // a folder opened before: its server is offered first
  fs.writeFileSync(path.join(stateDir, 'recent.json'), JSON.stringify([dir]));
  assert.equal((await r['GET clone-accounts']()).accounts[0].host, 'gitlab.example.com');
  const get = async (rest) => { let status, body; await app(atf).request({ method: 'GET' }, { writeHead(s) { status = s; return this; }, end(b) { body = String(b || ''); } }, rest); return { status, body }; };
  assert.match((await get('/ui/clone.js')).body, /export function cloneView/);
  for (const m of (await get('/ui/clone.js')).body.matchAll(/^import .* from '\.\/(.+)';$/gm)) assert.equal((await get('/ui/' + m[1])).status, 200, m[1]);
  assert.equal((await get('/ui/main.js')).status, 404);
  assert.equal((await get('/ui/../../package.json')).status, 404);
});
