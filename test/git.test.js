// server/git.js against a throwaway repository.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import * as git from '../server/git.js';

let tmp, repo;
const sh = (args) => execFileSync('git', args, { cwd: repo }).toString();
before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ide-git-')));
  repo = path.join(tmp, 'demo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  sh(['init', '-q', '-b', 'main']);
  sh(['config', 'user.name', 't']); sh(['config', 'user.email', 't@t']);
  fs.writeFileSync(path.join(repo, 'src/A.java'), 'class A {\n  int x = 1;\n}\n');
  fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
  sh(['add', '-A']); sh(['commit', '-qm', 'first']); sh(['tag', 'v1']);
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('revisions are checked', () => {
  for (const ok of ['main', 'v1', 'HEAD~2', 'origin/feature/x', 'abc123^']) assert.equal(git.revOk(ok), ok);
  for (const bad of ['--output=x', 'a..b', 'x y', '-b']) assert.throws(() => git.revOk(bad));
});

test('status, commit of chosen files, refs, log', async () => {
  fs.writeFileSync(path.join(repo, 'src/A.java'), 'class A {\n  int x = 2;\n  int y = 3;\n}\n');
  fs.writeFileSync(path.join(repo, 'src/B.java'), 'class B {}\n');
  let st = await git.status(repo);
  assert.equal(st.branch, 'main');
  assert.deepEqual(st.files.map((f) => `${f.kind} ${f.path}`).sort(), ['modified src/A.java', 'untracked src/B.java']);
  const r = await git.commit(repo, { message: 'change A', paths: ['src/A.java'] });
  assert.ok(r.commit);
  st = await git.status(repo);
  assert.deepEqual(st.files.map((f) => f.path), ['src/B.java']);
  const refs = await git.refs(repo);
  assert.deepEqual(refs.local.map((b) => b.name), ['main']);
  assert.deepEqual(refs.tags.map((b) => b.name), ['v1']);
  const log = await git.log(repo, { rev: 'HEAD', limit: 10 });
  assert.deepEqual(log.map((c) => c.subject), ['change A', 'first']);
  await assert.rejects(git.commit(repo, { message: '', paths: ['src/B.java'] }));
});

test('changes between revisions and the working tree, with contents', async () => {
  const c = await git.changes(repo, 'v1', 'main');
  assert.deepEqual(c.files.map((f) => [f.kind, f.path, f.added, f.deleted]), [['modified', 'src/A.java', 2, 1]]);
  const w = await git.changes(repo, 'v1');
  assert.deepEqual(w.files.map((f) => `${f.kind} ${f.path}`).sort(), ['modified src/A.java', 'untracked src/B.java']);
  assert.match((await git.show(repo, 'v1', 'src/A.java')).text, /x = 1/);
  assert.match((await git.show(repo, git.WORKTREE, 'src/B.java')).text, /class B/);
  assert.equal((await git.show(repo, 'v1', 'src/B.java')).missing, true);
});

test('branches since the merge base, checkout, rollback', async () => {
  await git.checkout(repo, { create: 'feature/x', base: 'main' });
  fs.writeFileSync(path.join(repo, 'README.md'), 'hello feature\n');
  await git.commit(repo, { message: 'feature', paths: ['README.md'] });
  await git.checkout(repo, { ref: 'main' });
  fs.writeFileSync(path.join(repo, 'src/A.java'), 'changed on main\n');
  await git.commit(repo, { message: 'main moves on', paths: ['src/A.java'] });
  const direct = await git.changes(repo, 'main', 'feature/x');
  assert.deepEqual(direct.files.map((f) => f.path).sort(), ['README.md', 'src/A.java']);
  const since = await git.changes(repo, 'main', 'feature/x', { mode: '...' });
  assert.deepEqual(since.files.map((f) => f.path), ['README.md']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'oops\n');
  await git.rollback(repo, { paths: ['README.md'] });
  assert.equal(fs.readFileSync(path.join(repo, 'README.md'), 'utf8'), 'hello\n');
  await assert.rejects(git.rollback(repo, { paths: ['../x'] }));
  // an added (staged) file: rolled back means gone, like IntelliJ
  fs.writeFileSync(path.join(repo, 'src/New.java'), 'class New {}\n');
  execFileSync('git', ['add', 'src/New.java'], { cwd: repo });
  await git.rollback(repo, { paths: ['src/New.java'] });
  assert.equal(fs.existsSync(path.join(repo, 'src/New.java')), false);
});

test('where a branch came from: reflog, nearest, chosen; remote URLs', async () => {
  sh(['switch', '-q', 'main']);
  sh(['switch', '-qc', 'topic']);
  fs.writeFileSync(path.join(repo, 'topic.txt'), 't\n');
  await git.commit(repo, { message: 'topic', paths: ['topic.txt'] });
  const b = await git.branchBase(repo);
  assert.equal(b.branch, 'topic');
  assert.equal(b.base.name, 'main');
  assert.equal(b.how, 'reflog'); // "Created from HEAD": HEAD moved from main to topic
  assert.equal(b.base.ours, 1);
  sh(['reflog', 'expire', '--expire=now', '--all']);
  const n = await git.branchBase(repo);
  assert.equal(n.base.name, 'main');
  assert.equal(n.how, 'nearest');
  const c = await git.branchBase(repo, { base: 'feature/x' });
  assert.equal(c.how, 'chosen');
  await assert.rejects(git.branchBase(repo, { base: '--all' }));
  assert.deepEqual(git.remoteOf('git@gitlab.example.com:group/sub/proj.git'), { host: 'gitlab.example.com', path: 'group/sub/proj' });
  assert.deepEqual(git.remoteOf('ssh://git@gitlab.x.ch:2222/g/p.git'), { host: 'gitlab.x.ch', path: 'g/p' });
  assert.deepEqual(git.remoteOf('https://github.com/o/r'), { host: 'github.com', path: 'o/r' });
  assert.equal((await git.mergeRequest(repo)).mr, null); // no remote
  sh(['switch', '-q', 'main']);
});

test('a GitLab merge request found through git: refs/merge-requests/<iid>/head', async () => {
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-gl-')) + '/p.git';
  execFileSync('git', ['init', '-q', '--bare', bare]);
  const url = 'https://gitlab.test/group/p.git';
  sh(['remote', 'add', 'gl', url]);
  sh(['config', `url.${bare}.insteadOf`, url]);
  sh(['push', '-q', 'gl', 'main']);
  sh(['switch', '-qc', 'mr-branch']);
  fs.writeFileSync(path.join(repo, 'mr.txt'), 'mr\n');
  await git.commit(repo, { message: 'mr', paths: ['mr.txt'] });
  sh(['push', '-q', '-u', 'gl', 'mr-branch']);
  const head = sh(['rev-parse', 'HEAD']).trim();
  execFileSync('git', ['update-ref', 'refs/merge-requests/7/head', head], { cwd: bare });
  execFileSync('git', ['update-ref', 'refs/merge-requests/3/head', sh(['rev-parse', 'main']).trim()], { cwd: bare });
  process.env.JAVA_IDE_GITLAB_API = 'off';
  try {
    const r = await git.mergeRequest(repo);
    assert.equal(r.mr?.id, '!7');
    assert.equal(r.mr.how, 'git');
    assert.equal(r.mr.source, 'mr-branch');
    assert.equal(r.mr.url, 'https://gitlab.test/group/p/-/merge_requests/7');
    assert.equal(r.mr.target, 'main');
    assert.equal(r.mr.targetRef, 'gl/main');
    assert.equal(r.mr.sourceRef, 'gl/mr-branch');
  } finally {
    delete process.env.JAVA_IDE_GITLAB_API;
    sh(['switch', '-q', 'main']);
    sh(['remote', 'remove', 'gl']);
    fs.rmSync(path.dirname(bare), { recursive: true, force: true });
  }
});

test('worktrees: add, list, remove', async () => {
  const dir = path.join(tmp, 'demo-wt');
  await git.worktreeAdd(repo, { dir, branch: 'wt/one', base: 'v1' });
  let list = await git.worktrees(repo);
  assert.deepEqual(list.map((w) => [w.branch, !!w.main]), [['main', true], ['wt/one', false]]);
  assert.equal(await git.mainClone(dir), repo);
  await assert.rejects(git.worktreeAdd(repo, { dir: 'relative', branch: 'x' }));
  await git.worktreeRemove(repo, { dir });
  list = await git.worktrees(repo);
  assert.equal(list.length, 1);
});
