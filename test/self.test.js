// server/self.js: the IDE's version, how far its checkout is behind its remote branch, an update
// (fast-forward only; npm install only when the dependencies changed), and how it restarts.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import * as Self from '../server/self.js';

let tmp, remote, ide, other, npm;
const git = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } }).trim();
const commit = (dir, file, text, msg) => { fs.writeFileSync(path.join(dir, file), text); git(dir, 'add', file); git(dir, 'commit', '-qm', msg); };

before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ide-self-')));
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(seed);
  git(seed, 'init', '-q', '-b', 'main');
  commit(seed, 'package.json', '{"name":"x","version":"1.2.3"}', 'first');
  remote = path.join(tmp, 'remote.git');
  execFileSync('git', ['clone', '-q', '--bare', seed, remote]);
  ide = path.join(tmp, 'ide');
  other = path.join(tmp, 'other');
  execFileSync('git', ['clone', '-q', remote, ide]);
  execFileSync('git', ['clone', '-q', remote, other]);
  // npm: a fake that notes it ran
  npm = path.join(tmp, 'fake-npm');
  fs.writeFileSync(npm, `#!/bin/sh\necho "$@" > "${tmp}/npm-ran"\necho installed\n`);
  fs.chmodSync(npm, 0o755);
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('version: the package and the checkout; behind its remote branch after a fetch', async () => {
  await Self.recordStart(ide);
  let i = await Self.info({ dir: ide });
  assert.equal(i.version, '1.2.3');
  assert.equal(i.git.branch, 'main');
  assert.equal(i.git.upstream, 'origin/main');
  assert.deepEqual([i.git.behind, i.git.ahead, i.git.restartNeeded], [0, 0, false]);
  assert.equal(Self.cannotUpdate(i), null);
  commit(other, 'a.txt', 'a', 'Second: a.txt');
  git(other, 'push', '-q');
  i = await Self.info({ dir: ide });
  assert.equal(i.git.behind, 0, 'not fetched yet');
  i = await Self.info({ dir: ide, fetch: true });
  assert.equal(i.git.behind, 1);
  assert.deepEqual(i.git.incoming.map((c) => c.subject), ['Second: a.txt']);
  assert.ok(i.git.fetchedAt && !i.git.fetchError);
});

test('an update: fast-forward; npm install only when package.json changed; restart needed after', async () => {
  const log = [];
  let r = await Self.update({ dir: ide, npm, onLine: (l) => log.push(l) });
  assert.equal(r.commits, 1);
  assert.equal(r.npm, false);
  assert.ok(!fs.existsSync(path.join(tmp, 'npm-ran')));
  assert.ok(log.some((l) => l.startsWith('$ git -C') && l.endsWith('pull --ff-only')));
  assert.ok(fs.existsSync(path.join(ide, 'a.txt')));
  assert.equal((await Self.info({ dir: ide })).git.restartNeeded, true, 'the code changed since it started');
  // the dependencies change, and atf-web's part
  commit(other, 'package.json', '{"name":"x","version":"1.3.0","dependencies":{"y":"1"}}', 'deps');
  fs.mkdirSync(path.join(other, 'atf-workspace'));
  commit(other, 'atf-workspace/server.mjs', '//', 'workspace');
  git(other, 'push', '-q');
  r = await Self.update({ dir: ide, npm, onLine: () => {} });
  assert.deepEqual([r.commits, r.npm, r.workspace], [2, true, true]);
  assert.equal(fs.readFileSync(path.join(tmp, 'npm-ran'), 'utf8').trim(), 'install --no-audit --no-fund');
  assert.equal((await Self.info({ dir: ide })).version, '1.3.0');
  // nothing new: no pull
  r = await Self.update({ dir: ide, npm, onLine: () => {} });
  assert.equal(r.commits, 0);
});

test('not updated: local changes, local commits, no remote branch, no checkout', async () => {
  commit(other, 'b.txt', 'b', 'third');
  git(other, 'push', '-q');
  fs.writeFileSync(path.join(ide, 'a.txt'), 'changed here');
  let i = await Self.info({ dir: ide, fetch: true });
  assert.match(Self.cannotUpdate(i), /local changes \(a\.txt\)/);
  await assert.rejects(Self.update({ dir: ide, npm }), /local changes/);
  assert.equal(fs.readFileSync(path.join(ide, 'a.txt'), 'utf8'), 'changed here', 'left as it was');
  git(ide, 'checkout', '-q', 'a.txt');
  commit(ide, 'mine.txt', 'm', 'a local commit');
  i = await Self.info({ dir: ide });
  assert.equal(i.git.ahead, 1);
  assert.match(Self.cannotUpdate(i), /1 commit that is not on origin\/main: update it by hand/);
  git(ide, 'checkout', '-q', '-b', 'alone');
  i = await Self.info({ dir: ide });
  assert.match(Self.cannotUpdate(i), /alone has no remote branch/);
  const plain = path.join(tmp, 'plain');
  fs.mkdirSync(plain);
  fs.writeFileSync(path.join(plain, 'package.json'), '{"version":"9.0.0"}');
  i = await Self.info({ dir: plain });
  assert.deepEqual([i.version, i.git], ['9.0.0', null]);
  assert.match(Self.cannotUpdate(i), /not .*git checkout/);
  // a folder inside another repository is not the IDE's checkout
  const inner = path.join(ide, 'sub');
  fs.mkdirSync(inner);
  assert.equal((await Self.info({ dir: inner })).git, null);
});

test('restart: how, and with which arguments', () => {
  assert.equal(Self.restartMode({}, true), 'atf-web');
  assert.equal(Self.restartMode({}, false), 'self');
  assert.equal(Self.restartMode({ JAVA_IDE_RESTART: 'exit' }, true), 'exit');
  assert.equal(Self.restartMode({ JAVA_IDE_RESTART: 'off' }, false), 'off');
  // the folder it shows now, the port it listens on (also when started with --port 0)
  assert.deepEqual(Self.restartArgs(['/a', '--port', '0', '--no-lsp'], { root: '/b', port: 8123 }), ['/b', '--port', '8123', '--no-lsp']);
  assert.deepEqual(Self.restartArgs(['--host', '0.0.0.0'], { root: '/b', port: 8090 }), ['/b', '--host', '0.0.0.0', '--port', '8090']);
});

test('the link to a remote: https, without a user or token; a local path as text', () => {
  const u = (r) => Self.webUrl(r);
  assert.deepEqual(u('git@github.com:o/r.git'), { url: 'https://github.com/o/r', label: 'github.com/o/r' });
  assert.deepEqual(u('https://me:secret-token@github.com/o/r.git'), { url: 'https://github.com/o/r', label: 'github.com/o/r' });
  assert.equal(u('ssh://git@gitlab.example.com:2222/g/sub/r.git').url, 'https://gitlab.example.com/g/sub/r');
  assert.equal(u('https://gitlab.com/g/r/').url, 'https://gitlab.com/g/r');
  assert.deepEqual(u('/srv/git/ide.git'), { url: null, label: '/srv/git/ide.git' });
  assert.deepEqual(u('file:///srv/x.git'), { url: null, label: '/srv/x.git' });
  assert.equal(u(''), null);
});

test('the version tells the remote its checkout follows', async () => {
  const i = await Self.info({ dir: other });
  assert.deepEqual(i.git.remote, { url: null, label: remote });
});
