// server/forge.js: merge requests against a fake GitLab (an HTTP server speaking its API) and
// a fake GitHub (a `gh` that answers from a table and logs what it was asked), and the MR's
// code fetched from a local "server" repository. Nothing here reaches a real server.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';

let tmp, F, AI, server, repo, ghRepo, ghLog;
const calls = []; // what the fake GitLab was asked
const g = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' } }).trim();

before(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ide-forge-')));
  // the server's repository, with a merge request's head as GitLab keeps it
  const bare = path.join(tmp, 'server.git');
  g(tmp, 'init', '-q', '--bare', '-b', 'main', bare);
  const work = path.join(tmp, 'work');
  g(tmp, 'init', '-q', '-b', 'main', work);
  fs.writeFileSync(path.join(work, 'A.java'), 'class A {\n  int x;\n}\n');
  g(work, 'add', '.'); g(work, 'commit', '-qm', 'A');
  g(work, 'remote', 'add', 'origin', bare); g(work, 'push', '-q', 'origin', 'main');
  g(work, 'switch', '-qc', 'feature');
  fs.writeFileSync(path.join(work, 'A.java'), 'class A {\n  int x;\n  int y;\n}\n');
  g(work, 'commit', '-qam', 'add y');
  g(work, 'push', '-q', 'origin', 'feature');
  const head = g(work, 'rev-parse', 'HEAD');
  const base = g(work, 'rev-parse', 'main');
  g(bare, 'update-ref', 'refs/merge-requests/7/head', head);

  // a fake GitLab
  let approvedBy = ['rev'];
  const approvals = () => ({ approved: false, approvals_required: 3, approvals_left: 3 - approvedBy.length, approved_by: approvedBy.map((username) => ({ user: { username } })), user_has_approved: approvedBy.includes('me'), user_can_approve: !approvedBy.includes('me') });
  let discussions = [{ id: 'd1', notes: [{ id: 11, body: 'why y?', author: { username: 'rev' }, created_at: '2026-01-01T00:00:00Z', resolvable: true, resolved: false, position: { new_path: 'A.java', old_path: 'A.java', new_line: 3, head_sha: head } }] },
    { id: 'd2', notes: [{ id: 12, body: 'merged main', system: true }] }];
  const mr = { iid: 7, title: 'Add y', description: 'adds y', state: 'opened', source_branch: 'feature', target_branch: 'main', web_url: 'https://gitlab.example.com/grp/proj/-/merge_requests/7', author: { username: 'me' }, diff_refs: { base_sha: base, start_sha: base, head_sha: head }, user_notes_count: 1 };
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      calls.push({ method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams), body: body ? JSON.parse(body) : null, token: req.headers['private-token'] || null });
      const send = (status, j) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(j)); };
      if (req.headers['private-token'] !== 'tok') return send(401, { message: '401 Unauthorized' });
      const p = u.pathname.replace('/api/v4/', '');
      const P = 'projects/grp%2Fproj';
      if (p === 'user') return send(200, { username: 'me' });
      if (p === `${P}/merge_requests` && req.method === 'GET') return send(200, [mr]);
      if (p === `${P}/merge_requests` && req.method === 'POST') return send(201, { ...mr, iid: 8, title: JSON.parse(body).title });
      if (p === `${P}/merge_requests/7`) return send(200, mr);
      if (p === `${P}/merge_requests/7/discussions` && req.method === 'GET') return send(200, discussions);
      if (p === `${P}/merge_requests/7/discussions` && req.method === 'POST') { const d = { id: 'd3', notes: [{ id: 13, body: JSON.parse(body).body, author: { username: 'me' } }] }; discussions.push(d); return send(201, d); }
      if (p === `${P}/merge_requests/7/discussions/d1/notes`) return send(201, { id: 14, body: JSON.parse(body).body });
      if (p === `${P}/merge_requests/7/discussions/d1` && req.method === 'PUT') return send(200, { id: 'd1' });
      if (p === `${P}/merge_requests/7/discussions/d1/notes/11` && req.method === 'DELETE') { res.writeHead(204); return res.end(); }
      if (p === `${P}/merge_requests/7/discussions/d1/notes/11` && req.method === 'PUT') return send(200, { id: 11, body: JSON.parse(body).body });
      if (p === `${P}/merge_requests/7/approvals`) return send(200, approvals());
      if (p === `${P}/merge_requests/7/approve`) {
        if (approvedBy.includes('me')) return send(401, { message: '401 Unauthorized' });
        if (JSON.parse(body).sha !== head) return send(409, { message: 'SHA does not match HEAD of source branch' });
        approvedBy.push('me'); return send(201, approvals());
      }
      if (p === `${P}/merge_requests/7/unapprove`) { approvedBy = approvedBy.filter((x) => x !== 'me'); return send(201, approvals()); }
      if (p === `${P}/merge_requests/7/diffs`) return send(200, [{ old_path: 'A.java', new_path: 'A.java', diff: '@@ -1,3 +1,4 @@\n class A {\n   int x;\n+  int y;\n }\n', new_file: false, deleted_file: false, renamed_file: false }]);
      if (p === `${P}/repository/files/A.java/raw`) { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end(u.searchParams.get('ref') === head ? 'class A {\n  int x;\n  int y;\n}\n' : 'class A {\n  int x;\n}\n'); }
      if (p.startsWith(`${P}/repository/files/`)) return send(404, { message: '404 File Not Found' });
      send(404, { message: '404 Not found' });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.JAVA_IDE_GITLAB_API_URL = `http://127.0.0.1:${server.address().port}/api/v4`;
  process.env.GITLAB_TOKEN = 'tok';
  process.env.JAVA_IDE_GLAB = path.join(tmp, 'no-glab');
  process.env.JAVA_IDE_GIT_CREDENTIALS = 'off';

  // the IDE's clone: origin is the server repository, named as GitLab's URL (insteadOf)
  repo = path.join(tmp, 'clone');
  g(tmp, 'clone', '-q', bare, repo);
  g(repo, 'config', 'remote.origin.url', 'https://gitlab.example.com/grp/proj.git');
  g(repo, 'config', `url.${bare}.insteadOf`, 'https://gitlab.example.com/grp/proj.git');

  // a fake gh: answers from a table, logs each call (its arguments and the body on stdin)
  ghLog = path.join(tmp, 'gh.log');
  const gh = path.join(tmp, 'gh');
  fs.writeFileSync(gh, `#!/usr/bin/env node
const fs = require('fs');
const a = process.argv.slice(2);
const route = a.find((x) => /^(repos|user|search)/.test(x));
const method = a[a.indexOf('-X') + 1];
let input = '';
try { if (a.includes('--input')) input = fs.readFileSync(0, 'utf8'); } catch {}
fs.appendFileSync(${JSON.stringify(ghLog)}, JSON.stringify({ method, route, body: input ? JSON.parse(input) : null }) + '\\n');
const pr = { number: 5, title: 'Fix', body: 'b', state: 'open', draft: false, user: { login: 'o' }, head: { ref: 'fix', sha: 'a1b2c3d4', repo: { full_name: 'o/r' } }, base: { ref: 'main', sha: 'b1', repo: { full_name: 'o/r' } }, html_url: 'https://github.com/o/r/pull/5', comments: 1, review_comments: 2 };
const T = {
  'GET user': { login: 'me' },
  'GET repos/o/r/pulls?state=open&per_page=50&sort=updated&direction=desc': [pr],
  'GET repos/o/r/pulls/5': pr,
  'GET repos/o/r/issues/5/comments?per_page=100': [{ id: 1, user: { login: 'a' }, body: 'looks good', created_at: '2026-01-01' }],
  'GET repos/o/r/pulls/5/comments?per_page=100': [{ id: 21, user: { login: 'r' }, body: 'rename?', path: 'X.java', line: 4, side: 'RIGHT', created_at: '2026-01-02' }, { id: 22, in_reply_to_id: 21, user: { login: 'o' }, body: 'ok', created_at: '2026-01-03' }],
  'GET repos/o/r/pulls/5/files?per_page=100&page=1': [{ filename: 'X.java', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\\n x\\n+y' }],
  'GET repos/o/r/pulls/5/reviews?per_page=100': [
    { id: 31, user: { login: 'r' }, body: '', state: 'COMMENTED' }, { id: 32, user: { login: 'r' }, body: '', state: 'CHANGES_REQUESTED' },
    { id: 33, user: { login: 'me' }, body: '', state: 'APPROVED' }, { id: 34, user: { login: 'me' }, body: '', state: 'COMMENTED' },
    { id: 35, user: { login: 'x' }, body: '', state: 'APPROVED' }, { id: 36, user: { login: 'x' }, body: '', state: 'DISMISSED' }],
};
const k = method + ' ' + route;
if (route.startsWith('repos/o/r/contents/X.java')) { process.stdout.write(route.endsWith('ref=a1b2c3d4') ? 'x\\ny\\n' : 'x\\n'); process.exit(0); }
if (k in T) { process.stdout.write(JSON.stringify(T[k])); process.exit(0); }
if (method === 'DELETE') process.exit(0);
if (method === 'POST' || method === 'PATCH' || method === 'PUT') { process.stdout.write(JSON.stringify({ id: 99, body: 'ok', number: 6, title: 't', head: { ref: 'fix' }, base: { ref: 'main' } })); process.exit(0); }
process.stdout.write(JSON.stringify({ message: 'Not Found' })); process.stderr.write('gh: Not Found (HTTP 404)\\n'); process.exit(1);
`);
  fs.chmodSync(gh, 0o755);
  process.env.JAVA_IDE_GH = gh;
  ghRepo = path.join(tmp, 'ghclone');
  g(tmp, 'init', '-q', '-b', 'main', ghRepo);
  g(ghRepo, 'remote', 'add', 'origin', 'git@github.com:o/r.git');

  F = await import('../server/forge.js');
  AI = await import('../server/ai.js');
});
after(() => { server?.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('GitLab: list, one MR with its threads (system notes left out), with the token', async () => {
  const l = await F.list(repo);
  assert.equal(l.forge.provider, 'gitlab');
  assert.equal(l.forge.path, 'grp/proj');
  assert.deepEqual(l.items.map((m) => [m.ref, m.title, m.source, m.target]), [['!7', 'Add y', 'feature', 'main']]);
  assert.equal(calls.at(-1).token, 'tok');
  const mine = await F.list(repo, { scope: 'review' });
  assert.equal(calls.at(-1).query.reviewer_username, 'me');
  assert.equal(mine.items.length, 1);
  const r = await F.get(repo, '!7');
  assert.equal(r.threads.length, 1);
  assert.deepEqual([r.threads[0].file, r.threads[0].line, r.threads[0].side, r.threads[0].resolved], ['A.java', 3, 'new', false]);
});

test('GitLab: the MR’s code fetched, its diff, comments on a line and replies, resolving', async () => {
  const c = await F.fetchCode(repo, 7);
  assert.equal(c.ref, 'refs/ide/mr/7');
  assert.equal(c.stale, null);
  const d = await F.diffText(repo, c.base, c.ref);
  assert.match(d, /\+ {2}int y;/);
  await F.comment(repo, 7, { body: 'nice', file: 'A.java', line: 3, side: 'new' });
  const post = calls.at(-1);
  assert.equal(post.method, 'POST');
  assert.equal(post.body.position.new_line, 3);
  assert.equal(post.body.position.head_sha, c.head);
  await F.comment(repo, 7, { body: 'unchanged line', file: 'A.java', line: 2, side: 'new', otherLine: 2 });
  assert.deepEqual([calls.at(-1).body.position.new_line, calls.at(-1).body.position.old_line], [2, 2]);
  await F.comment(repo, 7, { body: 'thanks', thread: 'd1' });
  assert.match(calls.at(-1).path, /discussions\/d1\/notes$/);
  await F.resolve(repo, 7, { thread: 'd1', resolved: true });
  assert.equal(calls.at(-1).method, 'PUT');
  assert.equal(calls.at(-1).query.resolved, 'true');
  await assert.rejects(F.comment(repo, 7, { body: '  ' }), /empty/);
});

test('GitLab: a new MR (draft) and what it starts from', async () => {
  g(repo, 'switch', '-q', '--track', 'origin/feature');
  const d = await F.draft(repo);
  assert.deepEqual([d.source, d.target, d.pushed, d.upToDate], ['feature', 'main', true, true]);
  assert.deepEqual(d.commits.map((c) => c.subject), ['add y']);
  const r = await F.create(repo, { source: 'feature', target: 'main', title: 'Add y', draft: true });
  assert.equal(calls.at(-1).body.title, 'Draft: Add y');
  assert.equal(r.mr.number, 8);
});

test('GitLab without a login says how to give one', async () => {
  const t = process.env.GITLAB_TOKEN;
  delete process.env.GITLAB_TOKEN;
  // another host (the login that worked is remembered per host)
  g(repo, 'config', 'remote.origin.url', 'https://gitlab2.example.com/grp/proj.git');
  try { await assert.rejects(F.list(repo, {}), /no login\. Set \$GITLAB_TOKEN/); }
  finally { process.env.GITLAB_TOKEN = t; g(repo, 'config', 'remote.origin.url', 'https://gitlab.example.com/grp/proj.git'); }
});

test('GitHub through gh: list, threads (replies joined), line comments and replies', async () => {
  const l = await F.list(ghRepo);
  assert.equal(l.forge.provider, 'github');
  assert.deepEqual(l.items.map((m) => m.ref), ['#5']);
  const r = await F.get(ghRepo, 5);
  assert.deepEqual(r.threads.map((t) => [t.id, t.kind, t.notes.length]), [['issue-1', 'general', 1], ['line-21', 'line', 2]]);
  assert.equal(r.threads[1].side, 'new');
  fs.writeFileSync(ghLog, '');
  await F.comment(ghRepo, 5, { body: 'agree', thread: 'line-21' });
  await F.comment(ghRepo, 5, { body: 'on a line', file: 'X.java', line: 4, side: 'old' });
  await F.comment(ghRepo, 5, { body: 'general' });
  const log = fs.readFileSync(ghLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((x) => x.method === 'POST');
  assert.deepEqual(log.map((x) => x.route), ['repos/o/r/pulls/5/comments/21/replies', 'repos/o/r/pulls/5/comments', 'repos/o/r/issues/5/comments']);
  assert.deepEqual([log[1].body.commit_id, log[1].body.side, log[1].body.line], ['a1b2c3d4', 'LEFT', 4]);
});

test('AI: review prompt and reading its findings, by severity', () => {
  const p = AI.mrPrompt('review', { mr: { ref: '!7', title: 'Add y', source: 'feature', target: 'main', author: { login: 'me' }, description: '' }, repo: '/r', diff: '+x', refs: { base: 'b', head: 'refs/ide/mr/7' } });
  assert.match(p, /Do not change any file, and do not post/);
  assert.match(p, /git show refs\/ide\/mr\/7:<path>/);
  const answer = 'Overall fine.\n```json\n{"summary":"ok","findings":[{"severity":"nit","title":"a"},{"severity":"MUST-FIX","title":"b","file":"A.java","line":3},{"severity":"odd","title":"c"}]}\n```';
  const v = AI.extractJson(answer);
  assert.deepEqual(AI.sortFindings(v.findings).map((f) => [f.severity, f.title]), [['must-fix', 'b'], ['consider', 'c'], ['nit', 'a']]);
  assert.deepEqual(AI.extractJson('text {"threads":[{"id":"d1","status":"addressed"}]} end').threads[0].id, 'd1');
  assert.equal(AI.extractJson('no json here'), null);
});

test('git logs in to $GITLAB_URL with $GITLAB_TOKEN, skipping the helpers configured; other hosts keep theirs', async () => {
  const G = await import('../server/git.js');
  const saved = { url: process.env.GITLAB_URL, user: process.env.GITLAB_USERNAME };
  process.env.GITLAB_URL = 'https://gitlab.corp.example/';
  process.env.GITLAB_USERNAME = 'marc';
  // a helper of the repository's that would fail (as a company helper without its files does)
  g(repo, 'config', 'credential.helper', '!f() { echo "open /.fetcher/AccessToken: no such file" >&2; exit 1; }; f');
  try {
    const fill = (host) => G.git(repo, ['credential', 'fill'], { input: `protocol=https\nhost=${host}\n\n` }).then((r) => r.out.toString());
    const out = await fill('gitlab.corp.example');
    assert.match(out, /^username=marc$/m);
    assert.match(out, /^password=tok$/m);
    await assert.rejects(fill('git.other.example'), /terminal prompts disabled|could not read/i);
    assert.equal(G.gitlabEnv().host, 'gitlab.corp.example');
  } finally {
    g(repo, 'config', '--unset', 'credential.helper');
    if (saved.url === undefined) delete process.env.GITLAB_URL; else process.env.GITLAB_URL = saved.url;
    if (saved.user === undefined) delete process.env.GITLAB_USERNAME; else process.env.GITLAB_USERNAME = saved.user;
  }
});

test('GitLab: $GITLAB_URL is the API of its host; its token goes to no other host', async () => {
  const saved = process.env.JAVA_IDE_GITLAB_API_URL;
  const port = server.address().port;
  delete process.env.JAVA_IDE_GITLAB_API_URL;
  process.env.GITLAB_URL = `http://127.0.0.1:${port}`;
  try {
    g(repo, 'config', 'remote.origin.url', 'https://127.0.0.1/grp/proj.git');
    const l = await F.list(repo);
    assert.equal(l.items[0].ref, '!7');
    g(repo, 'config', 'remote.origin.url', 'https://gitlab3.example.com/grp/proj.git');
    process.env.JAVA_IDE_GITLAB_API_URL = saved; // the fake answers, but without the token
    const before = calls.length;
    await assert.rejects(F.list(repo), /no login/);
    assert.ok(calls.slice(before).every((c) => c.token === null));
  } finally {
    delete process.env.GITLAB_URL;
    process.env.JAVA_IDE_GITLAB_API_URL = saved;
    g(repo, 'config', 'remote.origin.url', 'https://gitlab.example.com/grp/proj.git');
  }
});

test('the MR’s changes and files from the API, when git cannot fetch them', async () => {
  const c = await F.apiChanges(repo, 7);
  assert.deepEqual(c.files, [{ path: 'A.java', from: null, kind: 'modified', added: 1, deleted: 0 }]);
  assert.match(c.diff, /^diff --git a\/A\.java b\/A\.java\n--- a\/A\.java\n\+\+\+ b\/A\.java\n@@/);
  assert.match((await F.apiFile(repo, c.head, 'A.java')).text, /int y;/);
  assert.doesNotMatch((await F.apiFile(repo, c.base, 'A.java')).text, /int y;/);
  assert.equal((await F.apiFile(repo, c.head, 'Gone.java')).missing, true);
  await assert.rejects(F.apiFile(repo, c.head, '../etc/passwd'), /not a path/);
  await assert.rejects(F.apiFile(repo, 'main', 'A.java'), /not a commit/);
  const gc = await F.apiChanges(ghRepo, 5);
  assert.deepEqual([gc.base, gc.head, gc.files[0].path], ['b1', 'a1b2c3d4', 'X.java']);
  assert.equal((await F.apiFile(ghRepo, 'ab12cd3', 'X.java')).text, 'x\n');
  const p = AI.mrPrompt('review', { mr: { ref: '!7', title: 't', source: 's', target: 'm', description: '' }, repo: '/r', diff: c.diff, refs: { unfetched: 'could not read Username' } });
  assert.match(p, /could not be fetched here \(could not read Username\)/);
});

test('editing your own comment: GitLab and GitHub (each kind of thread)', async () => {
  await F.editNote(repo, 7, { thread: 'd1', note: '11', body: 'why y? (edited)' });
  assert.equal(calls.at(-1).method, 'PUT');
  assert.match(calls.at(-1).path, /discussions\/d1\/notes\/11$/);
  assert.equal(calls.at(-1).body.body, 'why y? (edited)');
  await assert.rejects(F.editNote(repo, 7, { thread: 'd1', note: '../x', body: 'x' }), /not a comment/);
  await assert.rejects(F.editNote(repo, 7, { thread: 'd1', note: '11', body: ' ' }), /empty/);
  fs.writeFileSync(ghLog, '');
  await F.editNote(ghRepo, 5, { thread: 'line-21', note: '22', body: 'a' });
  await F.editNote(ghRepo, 5, { thread: 'issue-1', note: '1', body: 'b' });
  await F.editNote(ghRepo, 5, { thread: 'review-31', note: '31', body: 'c' });
  const log = fs.readFileSync(ghLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(log.map((x) => `${x.method} ${x.route}`), ['PATCH repos/o/r/pulls/comments/22', 'PATCH repos/o/r/issues/comments/1', 'PUT repos/o/r/pulls/5/reviews/31']);
});

test('deleting your own comment: GitLab and GitHub; a submitted review cannot be', async () => {
  assert.deepEqual(await F.deleteNote(repo, 7, { thread: 'd1', note: '11' }), { deleted: '11' });
  assert.equal(calls.at(-1).method, 'DELETE');
  assert.match(calls.at(-1).path, /discussions\/d1\/notes\/11$/);
  await assert.rejects(F.deleteNote(repo, 7, { thread: 'd1', note: '11/../12' }), /not a comment/);
  fs.writeFileSync(ghLog, '');
  await F.deleteNote(ghRepo, 5, { thread: 'line-21', note: '22' });
  await F.deleteNote(ghRepo, 5, { thread: 'issue-1', note: '1' });
  await assert.rejects(F.deleteNote(ghRepo, 5, { thread: 'review-31', note: '31' }), /cannot be deleted/);
  const log = fs.readFileSync(ghLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(log.map((x) => `${x.method} ${x.route}`), ['DELETE repos/o/r/pulls/comments/22', 'DELETE repos/o/r/issues/comments/1']);
});

test('AI: a question about one thread, and what a chat about the MR knows', () => {
  const mr = { ref: '!7', title: 'Add y', source: 'feature', target: 'main', state: 'opened', author: { login: 'me' }, url: 'u', description: 'adds y' };
  const threads = [{ id: 'd1', file: 'A.java', line: 3, side: 'new', resolved: false, notes: [{ author: 'rev', body: 'why y?' }] }];
  const p = AI.mrPrompt('ask', { mr, repo: '/r', threads, diff: '+y', refs: { base: 'b', head: 'h' }, focus: 'Is this addressed?' });
  assert.match(p, /The question: Is this addressed\?/);
  assert.match(p, /thread d1 on A\.java:3/);
  assert.match(p, /\{"reply": /);
  const first = AI.mrChatContext({ mr, threads, findings: [{ severity: 'must-fix', title: 'Bug', file: 'A.java', line: 3, body: 'x' }], diff: '+y', refs: { base: 'b', head: 'refs/ide/mr/7' }, repo: '/r', first: true });
  assert.match(first, /adds y/);
  assert.match(first, /```diff\n\+y/);
  assert.match(first, /F1 \[must-fix\] Bug \(A\.java:3\)/);
  assert.match(first, /```mr-actions/);
  const later = AI.mrChatContext({ mr, threads, repo: '/r', first: false });
  assert.doesNotMatch(later, /```diff|mr-actions|adds y/);
  assert.match(later, /thread d1/);
  const b = AI.buildPrompt({ text: 'which are open?', root: '/r', context: { mrText: 'MR CONTEXT' } });
  assert.match(b, /MR CONTEXT\n\nwhich are open\?$/);
});

test('a chat names findings by id: those go with all their text', () => {
  const is = AI.namedFindings('fix f2 and F5-F7, not F10 (see src/F3x.java)');
  assert.deepEqual([1, 2, 3, 5, 6, 7, 8, 10].filter((n) => is(`F${n}`)), [2, 5, 6, 7, 10]);
  assert.equal(AI.namedFindings('')('F1'), false);
  const mr = { ref: '!7', title: 't', source: 's', target: 'main', state: 'opened', url: 'u' };
  const long = (w) => `${'x '.repeat(300)}END-${w}`;
  const findings = [
    { id: 'F2', state: 'open', severity: 'must-fix', title: 'Bug', file: 'A.java', line: 3, endLine: 4, body: long('two'), suggestion: 'fix();' },
    { id: 'F4', state: 'open', severity: 'nit', title: 'Name', body: long('four'), suggestion: 'other();', dismissed: true },
    { id: 'F1', state: 'fixed', severity: 'nit', title: 'Gone', body: 'b', posted: true },
  ];
  const p = AI.mrChatContext({ mr, threads: [], findings, text: 'explain F2', repo: '/r', first: false });
  assert.match(p, /F2 \[must-fix\] Bug \(A\.java:3-4\)/);
  assert.match(p, /END-two\nIts suggested code:\n```\nfix\(\);/);
  assert.match(p, /F4 \[nit\] Name \[dismissed\]/);
  assert.doesNotMatch(p, /END-four|other\(\)/, 'the others: only their start');
  assert.match(p, /F1 \[nit\] Gone \[fixed\] \[posted\]/);
});

test('local review: your checkout next to the MR, and the diff from the base to the working tree', async () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ide-local-')));
  g(d, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(d, 'A.java'), 'class A {}\n');
  g(d, 'add', '.'); g(d, 'commit', '-qm', 'base');
  const base = g(d, 'rev-parse', 'HEAD');
  g(d, 'checkout', '-qb', 'feature');
  fs.writeFileSync(path.join(d, 'A.java'), 'class A { int y; }\n');
  g(d, 'commit', '-qam', 'the MR');
  g(d, 'update-ref', 'refs/ide/mr/7', 'HEAD');
  const mr = { source: 'feature' };
  let st = await F.localState(d, 7, { mr });
  assert.deepEqual([st.onMr, st.ahead, st.behind, st.changed], [true, 0, 0, 0]);
  // a local commit, a changed file, a new file
  fs.writeFileSync(path.join(d, 'B.java'), 'class B {}\n');
  g(d, 'add', 'B.java'); g(d, 'commit', '-qm', 'local');
  fs.writeFileSync(path.join(d, 'A.java'), 'class A { int y; int z; }\n');
  fs.writeFileSync(path.join(d, 'C.java'), 'class C {}\n');
  st = await F.localState(d, 7, { mr });
  assert.deepEqual([st.onMr, st.ahead, st.changed, st.files.sort().join()], [true, 1, 2, 'A.java,C.java']);
  const diff = await F.worktreeDiff(d, base);
  assert.match(diff, /\+class A \{ int y; int z; \}/, 'uncommitted change');
  assert.match(diff, /b\/B\.java/, 'the unpushed commit');
  assert.match(diff, /b\/C\.java[\s\S]*\+class C \{\}/, 'the new file');
  g(d, 'stash', '-uq'); g(d, 'checkout', '-q', 'main');
  st = await F.localState(d, 7, { mr });
  assert.equal(st.onMr, false, 'another branch');
  assert.equal(st.branch, 'main');
});

test('the review prompt: the working tree, and the last review’s findings to check', () => {
  const mr = { ref: '!7', title: 't', source: 'feature', target: 'main', description: '' };
  const p = AI.mrPrompt('review', { mr, repo: '/r', diff: '+x', refs: { base: 'b1', head: 'refs/ide/mr/7', local: { branch: 'feature', ahead: 1, behind: 0, changed: 2 } },
    previous: [{ id: 'F1', severity: 'must-fix', title: 'NPE', file: 'A.java', line: 3, body: 'null', dismissed: true }] });
  assert.match(p, /checked out on the MR's branch \(feature\) with the person's local work: 1 commit not pushed, 2 uncommitted files/);
  assert.match(p, /base → working tree/);
  assert.match(p, /- F1 \[dismissed\] must-fix: NPE \(A\.java:3\)/);
  assert.match(p, /"previous": "<its id>"/);
  assert.match(p, /"fixed": \["<id>"/);
  assert.match(p, /In the summary name earlier findings by their id \(F3\); not in a title or body/);
  const plain = AI.mrPrompt('review', { mr, repo: '/r', diff: '+x', refs: { base: 'b1', head: 'refs/ide/mr/7' } });
  assert.doesNotMatch(plain, /earlier review|working tree/);
});

test('GitLab: approving the commit you saw, and taking it back', async () => {
  const { mr, approvals } = await F.get(repo, 7);
  assert.deepEqual(approvals, { by: ['rev'], mine: false, can: true, left: 2, changes: [] });
  await assert.rejects(F.approve(repo, 7, {}), /which commit/);
  await assert.rejects(F.approve(repo, 7, { sha: 'abcdef1234' }), /new commits/);
  assert.equal((await F.get(repo, 7)).approvals.mine, false);
  await F.approve(repo, 7, { sha: mr.sha.head });
  assert.deepEqual((await F.get(repo, 7)).approvals, { by: ['rev', 'me'], mine: true, can: false, left: 1, changes: [] });
  // refused: said as that, and not tried again with another login
  const before = calls.length;
  await assert.rejects(F.approve(repo, 7, { sha: mr.sha.head }), /you may not approve/);
  assert.equal(calls.slice(before).filter((c) => c.path.endsWith('/approve')).length, 1);
  await F.approve(repo, 7, { approved: false });
  assert.deepEqual((await F.get(repo, 7)).approvals.by, ['rev']);
});

test('GitHub: approvals from the reviews, approving and dismissing your own', async () => {
  const { approvals } = await F.get(ghRepo, 5);
  // a later comment leaves a verdict as it is; a dismissed approval is none
  assert.deepEqual(approvals, { by: ['me'], mine: true, can: true, left: null, changes: ['r'] });
  fs.writeFileSync(ghLog, '');
  await assert.rejects(F.approve(ghRepo, 5, { sha: 'abcdef1' }), /new commits/);
  await F.approve(ghRepo, 5, { sha: 'a1b2c3d4' });
  await F.approve(ghRepo, 5, { approved: false });
  const sent = fs.readFileSync(ghLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((x) => x.method !== 'GET');
  assert.deepEqual(sent[0].body, { event: 'APPROVE', commit_id: 'a1b2c3d4' });
  assert.deepEqual(sent.map((x) => [x.method, x.route]), [['POST', 'repos/o/r/pulls/5/reviews'], ['PUT', 'repos/o/r/pulls/5/reviews/33/dismissals']]);
});
