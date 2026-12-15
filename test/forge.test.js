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
const pr = { number: 5, title: 'Fix', body: 'b', state: 'open', draft: false, user: { login: 'o' }, head: { ref: 'fix', sha: 'h1', repo: { full_name: 'o/r' } }, base: { ref: 'main', sha: 'b1', repo: { full_name: 'o/r' } }, html_url: 'https://github.com/o/r/pull/5', comments: 1, review_comments: 2 };
const T = {
  'GET user': { login: 'me' },
  'GET repos/o/r/pulls?state=open&per_page=50&sort=updated&direction=desc': [pr],
  'GET repos/o/r/pulls/5': pr,
  'GET repos/o/r/issues/5/comments?per_page=100': [{ id: 1, user: { login: 'a' }, body: 'looks good', created_at: '2026-01-01' }],
  'GET repos/o/r/pulls/5/comments?per_page=100': [{ id: 21, user: { login: 'r' }, body: 'rename?', path: 'X.java', line: 4, side: 'RIGHT', created_at: '2026-01-02' }, { id: 22, in_reply_to_id: 21, user: { login: 'o' }, body: 'ok', created_at: '2026-01-03' }],
  'GET repos/o/r/pulls/5/reviews?per_page=100': [{ id: 31, user: { login: 'r' }, body: '', state: 'COMMENTED' }],
};
const k = method + ' ' + route;
if (k in T) { process.stdout.write(JSON.stringify(T[k])); process.exit(0); }
if (method === 'POST') { process.stdout.write(JSON.stringify({ id: 99, body: 'ok', number: 6, title: 't', head: { ref: 'fix' }, base: { ref: 'main' } })); process.exit(0); }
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
  assert.deepEqual([log[1].body.commit_id, log[1].body.side, log[1].body.line], ['h1', 'LEFT', 4]);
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
