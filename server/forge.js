// Merge requests of a repository's server: GitLab (gitlab.com or a company's own) and GitHub
// (pull requests). Listing, one MR with its comment threads, creating one, commenting
// (on the MR, on a line of its diff, as a reply), resolving a thread, approving, and fetching its code
// so the IDE shows its diff with git (refs/ide/mr/<n>).
//
// GitHub is asked through `gh api` (its own login). GitLab through its REST API with curl
// (the system's certificates and proxy, as git): a token from $GITLAB_TOKEN, else glab's,
// else the login git keeps for the host (its credential helper), else none (public projects
// can be read). JAVA_IDE_GITLAB_API_URL sets the API's address (default https://<host>/api/v4).
//
// Everything is normalized to one shape for the page:
//   MR      {provider, number, ref ('!12' | '#12'), title, description, state, draft, author,
//            source, target, url, created, updated, sha: {base, start, head}, labels, reviewers}
//   thread  {id, resolvable, resolved, file, line, side ('new' | 'old'), outdated, notes: [note]}
//   note    {id, author, body, created, system}
//   approvals {by: [login], mine, can (null: not known), left (null: not known), changes: [login]}

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git, gitlabEnv, refs, remoteOf, storedLogin } from './git.js';

const httpError = (status, message) => Object.assign(new Error(message), { status });
const text = async (cwd, args, o) => (await git(cwd, args, o)).out.toString('utf8');
const MR_REF = (n) => `refs/ide/mr/${n}`;

// ------------------------------------------------------------------ which server
/** The repository's server: {provider, host, path, remote} from its branch's remote (else origin, else the first). */
export async function forgeOf(repo) {
  const st = await refs(repo);
  const upstream = st.local.find((b) => b.current)?.upstream;
  const remotes = (await text(repo, ['remote'], { okCodes: [0] }).catch(() => '')).split('\n').filter(Boolean);
  const remote = [upstream?.split('/')[0], 'origin', remotes[0]].find((r) => r && remotes.includes(r));
  if (!remote) throw httpError(400, 'this repository has no remote: merge requests live on its server');
  const url = (await text(repo, ['remote', 'get-url', remote], { okCodes: [0] }).catch(() => '')).trim();
  const rem = remoteOf(url) || remoteOf((await text(repo, ['config', '--get', `remote.${remote}.url`], { okCodes: [0, 1] }).catch(() => '')).trim());
  if (!rem) throw httpError(400, `${remote} (${url}) is not on a GitLab or GitHub server`);
  const forced = process.env.JAVA_IDE_FORGE;
  const provider = forced === 'github' || forced === 'gitlab' ? forced : rem.host === 'github.com' || process.env.GH_HOST === rem.host ? 'github' : 'gitlab';
  return { provider, host: rem.host, path: rem.path, remote, branch: st.local.find((b) => b.current)?.name || null, upstream: upstream || null };
}

// ------------------------------------------------------------------ requests
export function execTool(cmd, args, { input = null, timeout = 30_000, env = {} } = {}) {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { timeout, maxBuffer: 64 << 20, env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1', GLAB_NO_PROMPT: '1', ...env } }, (err, out, errOut) =>
      resolve({ ok: !err, code: err?.code, out: String(out || ''), err: String(errOut || err?.message || '') }));
    if (input != null) child.stdin.end(input); else child.stdin.end();
  });
}

/** GitHub: `gh api`. */
export async function gh(f, method, route, body, { raw = false } = {}) {
  const args = ['api', '--hostname', f.host, '-X', method, '-H', `Accept: application/vnd.github${raw ? '.raw' : '+json'}`, route];
  if (body !== undefined) args.push('--input', '-');
  const r = await execTool(process.env.JAVA_IDE_GH || 'gh', args, { input: body !== undefined ? JSON.stringify(body) : null });
  if (!r.ok) {
    if (r.code === 'ENOENT') throw httpError(400, 'gh (the GitHub CLI) is not installed: it is how the IDE talks to GitHub (gh auth login)');
    let msg = r.err.trim().split('\n').filter((l) => l && !/^\{/.test(l)).slice(-2).join(' ') || 'gh failed';
    try { const j = JSON.parse(r.out); if (j.message) msg = `${j.message}${j.errors ? ': ' + j.errors.map((e) => e.message || e.code || JSON.stringify(e)).join('; ') : ''}`; } catch { /* */ }
    throw httpError(/HTTP 404/.test(r.err) ? 404 : 400, `GitHub: ${msg}`);
  }
  if (raw) return r.out;
  return r.out.trim() ? JSON.parse(r.out) : null;
}

/** GitLab's API: $JAVA_IDE_GITLAB_API_URL, else $GITLAB_URL's when it is this host, else https://<host>/api/v4. */
const gitlabBase = (f) => {
  const g = gitlabEnv();
  return (process.env.JAVA_IDE_GITLAB_API_URL || (g && g.host === f.host ? `${g.url}/api/v4` : `https://${f.host}/api/v4`)).replace(/\/+$/, '');
};
const tokenCache = new Map(); // host -> {header, value} that worked

/** The tokens to try for a GitLab host, in order. */
async function gitlabTokens(repo, f) {
  const out = [];
  // $GITLAB_TOKEN: with $GITLAB_URL set, only for that GitLab (it is not sent to another server)
  const env = process.env.GITLAB_TOKEN || process.env.GITLAB_PRIVATE_TOKEN;
  if (env && (!process.env.GITLAB_URL || gitlabEnv()?.host === f.host)) out.push(env);
  const g = await execTool(process.env.JAVA_IDE_GLAB || 'glab', ['config', 'get', 'token', '--host', f.host], { timeout: 5000 });
  if (g.ok && g.out.trim()) out.push(g.out.trim());
  if (process.env.JAVA_IDE_GIT_CREDENTIALS !== 'off') { const c = await storedLogin(repo, f.host).catch(() => null); if (c) out.push(c); }
  return [...new Set(out)];
}

/** One HTTP request through curl; the headers and body go on stdin / a private file, not the command line. */
async function curl(method, url, headers, body, { raw = false } = {}) {
  let bodyFile = null;
  const cfg = [`url = "${url}"`, `request = "${method}"`, ...Object.entries(headers).map(([k, v]) => `header = "${k}: ${String(v).replace(/["\\\n]/g, '')}"`)];
  if (body !== undefined) {
    bodyFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ide-forge-')), 'body.json');
    fs.writeFileSync(bodyFile, JSON.stringify(body), { mode: 0o600 });
    cfg.push('header = "Content-Type: application/json"', `data-binary = "@${bodyFile.replace(/["\\]/g, '\\$&')}"`);
  }
  try {
    const r = await execTool('curl', ['-sS', '--max-time', '30', '-K', '-', '-w', '\n%{http_code}'], { input: cfg.join('\n') });
    const k = r.out.lastIndexOf('\n');
    const status = Number(r.out.slice(k + 1)) || 0;
    if (!status) return { status: 0, error: r.err.trim().split('\n')[0] || 'no answer' };
    if (raw) return { status, json: r.out.slice(0, k) };
    let json = null;
    try { json = JSON.parse(r.out.slice(0, k)); } catch { /* */ }
    return { status, json };
  } finally {
    if (bodyFile) fs.rmSync(path.dirname(bodyFile), { recursive: true, force: true });
  }
}

/** GitLab: its REST API with the first login that works (remembered per host). */
export async function gl(f, repo, method, route, body, { raw = false, own = false } = {}) {
  const url = `${gitlabBase(f)}/${route}`;
  const tries = [];
  const known = tokenCache.get(f.host);
  if (known) tries.push(known);
  for (const t of await gitlabTokens(repo, f)) for (const header of ['PRIVATE-TOKEN', 'Authorization']) tries.push({ header, value: header === 'Authorization' ? `Bearer ${t}` : t });
  tries.push(null); // no login: public projects
  let last = null;
  for (let i = 0; i < tries.length; i++) {
    const t = tries[i];
    const r = await curl(method, url, t ? { [t.header]: t.value } : {}, body, { raw });
    if (r.status === 0) throw httpError(502, `${f.host}: ${r.error}`);
    if (r.status >= 200 && r.status < 300) { if (t) tokenCache.set(f.host, t); return r.json; }
    last = { ...r, login: !!t };
    // with the login that works for this host, a 404 is a 404 (a file that is not there)
    if (r.status === 404 && t && t === known) break;
    // `own`: only as the user this login is (a 401 is GitLab's "you may not", not a bad login)
    if (own && r.status === 401 && t && t === known) throw Object.assign(httpError(400, `GitLab: ${r.json?.message || 'not allowed'}`), { answered: 401 });
    // not allowed (GitLab answers 404 for a project it does not show you): the next login
    if ([401, 403, 404].includes(r.status) && i < tries.length - 1) continue;
    break;
  }
  if (last.status === 401 || last.status === 403 || (last.status === 404 && tries.length === 1))
    throw httpError(401, tries.length === 1
      ? `GitLab (${f.host}): no login. Set $GITLAB_TOKEN (a personal access token with the api scope), log in with glab, or let git keep the HTTPS login`
      : `GitLab (${f.host}) refused the login (${last.status}): the token needs the api scope (read_api to read only)`);
  const j = typeof last.json === 'string' ? (() => { try { return JSON.parse(last.json); } catch { return null; } })() : last.json;
  const msg = j?.message || j?.error || `answered ${last.status}`;
  throw Object.assign(httpError(last.status === 404 ? 404 : 400, `GitLab: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`), { answered: last.status });
}

const proj = (f) => `projects/${encodeURIComponent(f.path)}`;
const ghRepo = (f) => `repos/${f.path}`;

// ------------------------------------------------------------------ normalizing
const fromGitlab = (m) => ({
  provider: 'gitlab', number: m.iid, ref: `!${m.iid}`, title: m.title, description: m.description || '', state: m.state, draft: !!(m.draft || m.work_in_progress),
  author: m.author ? { login: m.author.username, name: m.author.name } : null, source: m.source_branch, target: m.target_branch, url: m.web_url,
  created: m.created_at, updated: m.updated_at, comments: m.user_notes_count ?? null,
  sha: { base: m.diff_refs?.base_sha || null, start: m.diff_refs?.start_sha || null, head: m.diff_refs?.head_sha || m.sha || null },
  labels: m.labels || [], reviewers: (m.reviewers || []).map((r) => r.username), mergeable: m.detailed_merge_status || m.merge_status || null,
});
const fromGithub = (p) => ({
  provider: 'github', number: p.number, ref: `#${p.number}`, title: p.title, description: p.body || '', state: p.merged_at ? 'merged' : p.state === 'open' ? 'opened' : 'closed', draft: !!p.draft,
  author: p.user ? { login: p.user.login, name: p.user.login } : null, source: p.head?.ref, target: p.base?.ref, url: p.html_url,
  created: p.created_at, updated: p.updated_at, comments: p.comments != null ? p.comments + (p.review_comments || 0) : null,
  sha: { base: p.base?.sha || null, start: p.base?.sha || null, head: p.head?.sha || null },
  labels: (p.labels || []).map((l) => l.name), reviewers: (p.requested_reviewers || []).map((r) => r.login), mergeable: p.mergeable_state || null,
  fork: p.head?.repo && p.base?.repo && p.head.repo.full_name !== p.base.repo.full_name ? p.head.repo.full_name : null,
});

const me = new Map(); // host -> login
export async function whoami(f, repo) {
  if (me.has(f.host)) return me.get(f.host);
  const u = f.provider === 'github' ? await gh(f, 'GET', 'user') : await gl(f, repo, 'GET', 'user');
  const login = u?.login || u?.username || null;
  me.set(f.host, login);
  return login;
}

// ------------------------------------------------------------------ the operations
/** The MRs: state 'opened' | 'merged' | 'closed' | 'all'; scope 'all' | 'mine' (yours) | 'review' (waiting for your review). */
export async function list(repo, { state = 'opened', scope = 'all' } = {}) {
  const f = await forgeOf(repo);
  let items;
  if (f.provider === 'github') {
    if (scope !== 'all') {
      const q = [`repo:${f.path}`, 'is:pr', state === 'opened' ? 'is:open' : state === 'merged' ? 'is:merged' : state === 'closed' ? 'is:unmerged is:closed' : '', scope === 'mine' ? 'author:@me' : 'review-requested:@me'].filter(Boolean).join(' ');
      const r = await gh(f, 'GET', `search/issues?q=${encodeURIComponent(q)}&per_page=50&sort=updated`);
      items = (r.items || []).map((i) => ({
        provider: 'github', number: i.number, ref: `#${i.number}`, title: i.title, description: i.body || '', state: i.pull_request?.merged_at ? 'merged' : i.state === 'open' ? 'opened' : 'closed', draft: !!i.draft,
        author: i.user ? { login: i.user.login, name: i.user.login } : null, source: null, target: null, url: i.html_url, created: i.created_at, updated: i.updated_at, comments: i.comments, labels: (i.labels || []).map((l) => l.name), reviewers: [],
      }));
    } else {
      const ghState = state === 'opened' ? 'open' : state === 'all' ? 'all' : 'closed';
      items = (await gh(f, 'GET', `${ghRepo(f)}/pulls?state=${ghState}&per_page=50&sort=updated&direction=desc`)).map(fromGithub);
      if (state === 'merged') items = items.filter((m) => m.state === 'merged');
      if (state === 'closed') items = items.filter((m) => m.state === 'closed');
    }
  } else {
    const p = new URLSearchParams({ state: state === 'all' ? 'all' : state, per_page: '50', order_by: 'updated_at', sort: 'desc' });
    if (scope !== 'all') {
      const login = await whoami(f, repo);
      if (!login) throw httpError(401, 'GitLab: who you are needs a login ($GITLAB_TOKEN, glab, or git’s stored login)');
      p.set(scope === 'mine' ? 'author_username' : 'reviewer_username', login);
    }
    items = (await gl(f, repo, 'GET', `${proj(f)}/merge_requests?${p}`)).map(fromGitlab);
  }
  return { forge: { provider: f.provider, host: f.host, path: f.path, remote: f.remote, branch: f.branch, upstream: f.upstream }, items };
}

/** GitHub: all reviews of a pull request, oldest first. */
async function ghReviews(f, n) {
  const out = [];
  for (let page = 1; page <= 30; page++) {
    const chunk = await gh(f, 'GET', `${ghRepo(f)}/pulls/${n}/reviews?per_page=100${page > 1 ? `&page=${page}` : ''}`);
    out.push(...chunk);
    if (chunk.length < 100) break;
  }
  return out;
}
/** Each reviewer's verdict that counts: the last review that approves, asks for changes or was dismissed (a comment changes nothing). */
function ghVerdicts(reviews) {
  const last = new Map();
  for (const r of reviews) if (r.user && ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state)) last.set(r.user.login, r);
  return last;
}
function ghApprovals(reviews, pr, login) {
  const v = [...ghVerdicts(reviews)];
  const by = v.filter(([, r]) => r.state === 'APPROVED').map(([l]) => l);
  // GitHub takes no approval of one's own pull request; how many it needs is the branch's protection (not asked)
  return { by, mine: !!login && by.includes(login), can: login ? pr.user?.login !== login : null, left: null, changes: v.filter(([, r]) => r.state === 'CHANGES_REQUESTED').map(([l]) => l) };
}
const glApprovals = (a) => a && ({
  by: (a.approved_by || []).map((x) => x.user?.username).filter(Boolean), mine: !!a.user_has_approved,
  can: a.user_can_approve ?? null, left: a.approvals_left ?? null, changes: [],
});

/** One MR with its comment threads and approvals. */
export async function get(repo, number) {
  const f = await forgeOf(repo);
  const n = num(number);
  if (f.provider === 'github') {
    const [pr, issueComments, reviewComments, reviews] = await Promise.all([
      gh(f, 'GET', `${ghRepo(f)}/pulls/${n}`),
      gh(f, 'GET', `${ghRepo(f)}/issues/${n}/comments?per_page=100`),
      gh(f, 'GET', `${ghRepo(f)}/pulls/${n}/comments?per_page=100`),
      ghReviews(f, n),
    ]);
    const note = (c) => ({ id: String(c.id), author: c.user?.login || null, body: c.body || '', created: c.created_at || c.submitted_at, system: false, url: c.html_url });
    const threads = [];
    // the conversation: each comment, and each review with a text, is a thread of its own
    for (const c of issueComments) threads.push({ id: `issue-${c.id}`, kind: 'general', resolvable: false, resolved: false, file: null, line: null, side: null, notes: [note(c)] });
    for (const r of reviews) if (r.body) threads.push({ id: `review-${r.id}`, kind: 'review', resolvable: false, resolved: false, file: null, line: null, side: null, state: r.state, notes: [note(r)] });
    // line comments, with their replies
    const byId = new Map();
    for (const c of reviewComments.sort((a, b) => a.id - b.id)) {
      const root = c.in_reply_to_id ? byId.get(c.in_reply_to_id) : null;
      if (root) { root.notes.push(note(c)); byId.set(c.id, root); continue; }
      const t = { id: `line-${c.id}`, kind: 'line', replyTo: c.id, resolvable: false, resolved: false, file: c.path, line: c.line ?? c.original_line ?? null, side: c.side === 'LEFT' ? 'old' : 'new', outdated: c.line == null, notes: [note(c)] };
      byId.set(c.id, t);
      threads.push(t);
    }
    threads.sort((a, b) => String(a.notes[0].created).localeCompare(String(b.notes[0].created)));
    const login = await whoami(f, repo).catch(() => null);
    return { forge: pick(f), mr: fromGithub(pr), threads, me: login, approvals: ghApprovals(reviews, pr, login) };
  }
  const [m, discussions, approvals] = await Promise.all([
    gl(f, repo, 'GET', `${proj(f)}/merge_requests/${n}`),
    gl(f, repo, 'GET', `${proj(f)}/merge_requests/${n}/discussions?per_page=100`),
    gl(f, repo, 'GET', `${proj(f)}/merge_requests/${n}/approvals`).catch(() => null), // not shown to everyone
  ]);
  const threads = discussions
    .map((d) => {
      const notes = (d.notes || []).filter((x) => !x.system);
      if (!notes.length) return null;
      const pos = notes[0].position;
      const onNew = pos && pos.new_line != null;
      return {
        id: d.id, kind: pos ? 'line' : 'general', resolvable: !!notes[0].resolvable, resolved: notes.every((x) => !x.resolvable || x.resolved),
        file: pos ? (onNew ? pos.new_path : pos.old_path) : null, line: pos ? (onNew ? pos.new_line : pos.old_line) : null, side: pos ? (onNew ? 'new' : 'old') : null,
        outdated: pos ? !!(m.diff_refs && pos.head_sha && pos.head_sha !== m.diff_refs.head_sha) : false,
        notes: notes.map((x) => ({ id: String(x.id), author: x.author?.username || null, body: x.body || '', created: x.created_at, system: false })),
      };
    })
    .filter(Boolean);
  return { forge: pick(f), mr: fromGitlab(m), threads, me: await whoami(f, repo).catch(() => null), approvals: glApprovals(approvals) };
}
const pick = (f) => ({ provider: f.provider, host: f.host, path: f.path, remote: f.remote });
const num = (n) => { const v = Number(String(n).replace(/^[!#]/, '')); if (!Number.isInteger(v) || v <= 0) throw httpError(400, `not a merge request number: ${n}`); return v; };

/**
 * The MR's code here: its head as refs/ide/mr/<n>, its target fetched. Returns the refs to
 * compare (base ... head), as the MR shows its changes.
 */
export async function fetchCode(repo, number) {
  const f = await forgeOf(repo);
  const n = num(number);
  const { mr } = await get(repo, n);
  if (!/^[\w./-]+$/.test(mr.target || '') || mr.target.startsWith('-') || mr.target.includes('..')) throw httpError(400, `an odd target branch: ${mr.target}`);
  const src = f.provider === 'github' ? `refs/pull/${n}/head` : `refs/merge-requests/${n}/head`;
  await git(repo, ['fetch', '--no-tags', f.remote, `+${src}:${MR_REF(n)}`, `+refs/heads/${mr.target}:refs/remotes/${f.remote}/${mr.target}`], { timeout: 120_000 });
  const head = (await text(repo, ['rev-parse', MR_REF(n)])).trim();
  // the MR's own base when this clone has it, else where its code left the target
  let base = mr.sha.base && (await git(repo, ['cat-file', '-e', `${mr.sha.base}^{commit}`], { okCodes: [0, 1, 128] })).code === 0 ? mr.sha.base : null;
  if (!base) base = (await text(repo, ['merge-base', `${f.remote}/${mr.target}`, MR_REF(n)])).trim();
  return { base, head, ref: MR_REF(n), target: `${f.remote}/${mr.target}`, stale: mr.sha.head && head !== mr.sha.head ? 'the fetched code differs from what the server shows (pushed meanwhile?)' : null };
}

/** A new MR from `source` to `target`. */
export async function create(repo, { source, target, title, description = '', draft = false }) {
  const f = await forgeOf(repo);
  if (!source || !target || !String(title || '').trim()) throw httpError(400, 'a source branch, a target branch and a title are needed');
  if (f.provider === 'github') return { mr: fromGithub(await gh(f, 'POST', `${ghRepo(f)}/pulls`, { title, head: source, base: target, body: description, draft: !!draft })) };
  const t = draft && !/^(draft:|\[draft\])/i.test(title) ? `Draft: ${title}` : title;
  return { mr: fromGitlab(await gl(f, repo, 'POST', `${proj(f)}/merge_requests`, { source_branch: source, target_branch: target, title: t, description, remove_source_branch: false })) };
}

/**
 * A comment: on the MR (`body` alone), on a line of its diff (`file`, `line`, `side`:
 * 'new' | 'old', and for an unchanged line `otherLine`, its number on the other side), or a
 * reply to a thread (`thread`).
 */
export async function comment(repo, number, { body, thread = null, file = null, oldFile = null, line = null, side = 'new', otherLine = null }) {
  const f = await forgeOf(repo);
  const n = num(number);
  if (!String(body || '').trim()) throw httpError(400, 'an empty comment');
  if (f.provider === 'github') {
    if (thread) {
      const m = /^line-(\d+)$/.exec(thread);
      if (m) return { note: await gh(f, 'POST', `${ghRepo(f)}/pulls/${n}/comments/${m[1]}/replies`, { body }) };
      // a conversation comment has no replies on GitHub: a new comment, quoting it
      return { note: await gh(f, 'POST', `${ghRepo(f)}/issues/${n}/comments`, { body }) };
    }
    if (file && line) {
      const pr = await gh(f, 'GET', `${ghRepo(f)}/pulls/${n}`);
      return { note: await gh(f, 'POST', `${ghRepo(f)}/pulls/${n}/comments`, { body, commit_id: pr.head.sha, path: file, line: Number(line), side: side === 'old' ? 'LEFT' : 'RIGHT' }) };
    }
    return { note: await gh(f, 'POST', `${ghRepo(f)}/issues/${n}/comments`, { body }) };
  }
  if (thread) return { note: await gl(f, repo, 'POST', `${proj(f)}/merge_requests/${n}/discussions/${encodeURIComponent(thread)}/notes`, { body }) };
  if (file && line) {
    const m = await gl(f, repo, 'GET', `${proj(f)}/merge_requests/${n}`);
    const d = m.diff_refs || {};
    const position = { position_type: 'text', base_sha: d.base_sha, start_sha: d.start_sha, head_sha: d.head_sha, new_path: file, old_path: oldFile || file };
    if (side === 'old') { position.old_line = Number(line); if (otherLine) position.new_line = Number(otherLine); }
    else { position.new_line = Number(line); if (otherLine) position.old_line = Number(otherLine); }
    return { note: await gl(f, repo, 'POST', `${proj(f)}/merge_requests/${n}/discussions`, { body, position }) };
  }
  return { note: await gl(f, repo, 'POST', `${proj(f)}/merge_requests/${n}/discussions`, { body }) };
}

/** A comment's text changed (your own): `thread` and `note` as get() gives them. */
export async function editNote(repo, number, { thread, note, body }) {
  const f = await forgeOf(repo);
  const n = num(number);
  if (!String(body || '').trim()) throw httpError(400, 'an empty comment');
  const id = String(note || '');
  if (!/^\d+$/.test(id)) throw httpError(400, `not a comment: ${note}`);
  if (f.provider === 'github') {
    const t = String(thread || '');
    if (t.startsWith('issue-')) return { note: await gh(f, 'PATCH', `${ghRepo(f)}/issues/comments/${id}`, { body }) };
    if (t.startsWith('line-')) return { note: await gh(f, 'PATCH', `${ghRepo(f)}/pulls/comments/${id}`, { body }) };
    if (t.startsWith('review-')) return { note: await gh(f, 'PUT', `${ghRepo(f)}/pulls/${n}/reviews/${id}`, { body }) };
    throw httpError(400, `not a thread: ${thread}`);
  }
  return { note: await gl(f, repo, 'PUT', `${proj(f)}/merge_requests/${n}/discussions/${encodeURIComponent(thread)}/notes/${id}`, { body }) };
}

/**
 * A comment deleted (your own): `thread` and `note` as get() gives them. GitHub: a review's
 * text cannot be deleted once the review is submitted.
 */
export async function deleteNote(repo, number, { thread, note }) {
  const f = await forgeOf(repo);
  const n = num(number);
  const id = String(note || '');
  if (!/^\d+$/.test(id)) throw httpError(400, `not a comment: ${note}`);
  if (f.provider === 'github') {
    const t = String(thread || '');
    if (t.startsWith('issue-')) { await gh(f, 'DELETE', `${ghRepo(f)}/issues/comments/${id}`); return { deleted: id }; }
    if (t.startsWith('line-')) { await gh(f, 'DELETE', `${ghRepo(f)}/pulls/comments/${id}`); return { deleted: id }; }
    if (t.startsWith('review-')) throw httpError(400, 'GitHub: a submitted review cannot be deleted; edit its text instead');
    throw httpError(400, `not a thread: ${thread}`);
  }
  await gl(f, repo, 'DELETE', `${proj(f)}/merge_requests/${n}/discussions/${encodeURIComponent(thread)}/notes/${id}`);
  return { deleted: id };
}

/** A thread resolved or opened again (GitLab; GitHub's REST API has no such thing). */
export async function resolve(repo, number, { thread, resolved = true }) {
  const f = await forgeOf(repo);
  if (f.provider === 'github') throw httpError(400, 'GitHub: resolving a conversation is done on github.com (its REST API cannot)');
  return { thread: await gl(f, repo, 'PUT', `${proj(f)}/merge_requests/${num(number)}/discussions/${encodeURIComponent(thread)}?resolved=${resolved ? 'true' : 'false'}`) };
}

/**
 * The MR approved with your login, as you saw it: `sha` is the head the page showed, and an MR
 * that has got new commits since is not approved. `approved: false` takes your approval back
 * (GitHub: your approving review is dismissed, which needs write access).
 */
export async function approve(repo, number, { sha = null, approved = true }) {
  const f = await forgeOf(repo);
  const n = num(number);
  const moved = () => httpError(409, 'not approved: it has new commits since you loaded it. Reload (↻) and look at them first');
  if (approved && !/^[0-9a-f]{7,64}$/i.test(String(sha || ''))) throw httpError(400, 'which commit is approved? (sha)');
  if (f.provider === 'github') {
    if (approved) {
      const pr = await gh(f, 'GET', `${ghRepo(f)}/pulls/${n}`);
      if (pr.head.sha !== sha) throw moved();
      await gh(f, 'POST', `${ghRepo(f)}/pulls/${n}/reviews`, { event: 'APPROVE', commit_id: sha });
      return { approved: true };
    }
    const login = await whoami(f, repo);
    const mine = ghVerdicts(await ghReviews(f, n)).get(login);
    if (mine?.state !== 'APPROVED') throw httpError(400, 'you have not approved it');
    await gh(f, 'PUT', `${ghRepo(f)}/pulls/${n}/reviews/${mine.id}/dismissals`, { message: 'Approval withdrawn', event: 'DISMISS' });
    return { approved: false };
  }
  // the login that works, found with a harmless question: an approval is not tried with one login after the other
  if (!tokenCache.has(f.host)) await gl(f, repo, 'GET', 'user');
  try {
    await gl(f, repo, 'POST', `${proj(f)}/merge_requests/${n}/${approved ? 'approve' : 'unapprove'}`, approved ? { sha } : undefined, { own: true });
  } catch (e) {
    if (approved && e.answered === 409) throw moved();
    if (e.answered === 401) throw httpError(400, approved
      ? 'GitLab did not take your approval: you may not approve this one (your own, already approved, or not one of its approvers), or it asks for your password (approve it there, ↗)'
      : 'GitLab did not take your approval back');
    throw e;
  }
  return { approved: !!approved };
}

/** What a new MR from the current branch would start with: the branches, whether it is pushed, its commits. */
export async function draft(repo, { target = null } = {}) {
  const f = await forgeOf(repo);
  if (!f.branch) throw httpError(400, 'not on a branch: check out the branch to propose');
  const source = f.upstream ? f.upstream.slice(f.remote.length + 1) : f.branch;
  const remoteHead = (await text(repo, ['ls-remote', '--symref', f.remote, 'HEAD'], { timeout: 20_000 }).catch(() => '')).match(/ref: refs\/heads\/(\S+)\s+HEAD/)?.[1];
  const branches = (await refs(repo)).remote.filter((b) => b.name.startsWith(f.remote + '/') && !b.name.endsWith('/HEAD')).map((b) => b.name.slice(f.remote.length + 1));
  const tgt = target || [remoteHead, 'main', 'master', 'develop'].find((b) => b && branches.includes(b) && b !== source) || branches.find((b) => b !== source) || 'main';
  const pushed = (await text(repo, ['ls-remote', f.remote, `refs/heads/${source}`], { timeout: 20_000 }).catch(() => '')).split(/\s/)[0] || null;
  const local = (await text(repo, ['rev-parse', 'HEAD'])).trim();
  const log = (await text(repo, ['log', '--format=%s%x00%b%x01', `${f.remote}/${tgt}..HEAD`, '-n', '50'], { okCodes: [0, 128] }).catch(() => ''))
    .split('\x01').map((s) => s.trim()).filter(Boolean).map((s) => { const [subject, body] = s.split('\0'); return { subject, body: (body || '').trim() }; });
  return { forge: pick(f), source, target: tgt, branches, pushed: !!pushed, upToDate: pushed === local, commits: log };
}

/** The MR's diff (base...head, after fetchCode), cut at `max` characters. */
export async function diffText(repo, base, head, max = 150_000) {
  const d = await text(repo, ['diff', '--no-color', '-M', `${base}...${head}`]);
  return d.length > max ? d.slice(0, max) + `\n… (the diff goes on: ${d.length - max} more characters; read the rest with git)` : d;
}

/**
 * Your checkout next to the MR: whether it is the MR's branch (`onMr`: its branch by name, or
 * a HEAD that contains the MR's head), commits it has that the MR has not (`ahead`, not
 * pushed), commits of the MR it lacks (`behind`), and its uncommitted files (tracked changes
 * and new files). `mrHead` is the MR's head as fetched (refs/ide/mr/<n>).
 */
export async function localState(repo, number, { mr = null } = {}) {
  const n = num(number);
  let mrHead = (await git(repo, ['rev-parse', '--verify', '-q', `${MR_REF(n)}^{commit}`], { okCodes: [0, 1] })).out.toString().trim();
  if (!mrHead) { await fetchCode(repo, n); mrHead = (await text(repo, ['rev-parse', MR_REF(n)])).trim(); }
  if (!mr) mr = (await get(repo, n)).mr;
  const branch = (await text(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
  const head = (await text(repo, ['rev-parse', 'HEAD'])).trim();
  const contains = head === mrHead || (await git(repo, ['merge-base', '--is-ancestor', mrHead, 'HEAD'], { okCodes: [0, 1] })).code === 0;
  const onMr = branch === mr.source || contains;
  const count = async (range) => Number((await text(repo, ['rev-list', '--count', range])).trim()) || 0;
  const ahead = onMr ? await count(`${mrHead}..HEAD`) : 0;
  const behind = onMr ? await count(`HEAD..${mrHead}`) : 0;
  const files = (await text(repo, ['status', '--porcelain', '-uall'])).split('\n').filter(Boolean).map((l) => l.slice(3).replace(/^.* -> /, ''));
  return { branch, head, mrHead, source: mr.source, onMr, ahead, behind, changed: files.length, files: files.slice(0, 30) };
}

/**
 * The diff from `base` to the working tree: committed, staged and unstaged changes, and new
 * files that git does not ignore.
 */
export async function worktreeDiff(repo, base, max = 150_000) {
  let d = await text(repo, ['diff', '--no-color', '-M', base]);
  const untracked = (await text(repo, ['ls-files', '--others', '--exclude-standard'])).split('\n').filter(Boolean);
  for (const f of untracked.slice(0, 100)) {
    if (d.length > max) break;
    try { if (fs.statSync(path.join(repo, f)).size > 512_000) { d += `\n(new file ${f}: too large to show)\n`; continue; } } catch { continue; }
    d += (await git(repo, ['diff', '--no-color', '--no-index', '--', '/dev/null', f], { okCodes: [0, 1] })).out.toString('utf8');
  }
  if (untracked.length > 100) d += `\n… and ${untracked.length - 100} more new files\n`;
  return d.length > max ? d.slice(0, max) + `\n… (the diff goes on: ${d.length - max} more characters; read the rest with git)` : d;
}

// ------------------------------------------------------------------ the MR's code without git
// When git cannot fetch it (no login git can use), the server's API has its changes and files.

const countLines = (d) => {
  let a = 0, r = 0;
  for (const l of String(d || '').split('\n')) { if (l.startsWith('+') && !l.startsWith('+++')) a++; else if (l.startsWith('-') && !l.startsWith('---')) r++; }
  return [a, r];
};

/**
 * The MR's changed files and its diff from the API: {base, head, files: [{path, from, kind,
 * added, deleted}], diff} (the diff as git prints it, cut at `max`).
 */
export async function apiChanges(repo, number, max = 150_000) {
  const f = await forgeOf(repo);
  const n = num(number);
  const files = [];
  const parts = [];
  let base, head;
  if (f.provider === 'github') {
    const pr = await gh(f, 'GET', `${ghRepo(f)}/pulls/${n}`);
    base = pr.base.sha; head = pr.head.sha;
    for (let page = 1; page <= 30; page++) {
      const list = await gh(f, 'GET', `${ghRepo(f)}/pulls/${n}/files?per_page=100&page=${page}`);
      for (const x of list) {
        const from = x.previous_filename || null;
        const kind = x.status === 'added' ? 'added' : x.status === 'removed' ? 'deleted' : x.status === 'renamed' ? 'renamed' : 'modified';
        files.push({ path: x.filename, from, kind, added: x.additions, deleted: x.deletions });
        parts.push(gitHeader(from || x.filename, x.filename, kind) + (x.patch ? x.patch + '\n' : '(no textual diff: binary or too large)\n'));
      }
      if (list.length < 100) break;
    }
  } else {
    const m = await gl(f, repo, 'GET', `${proj(f)}/merge_requests/${n}`);
    base = m.diff_refs?.base_sha; head = m.diff_refs?.head_sha;
    let list = [];
    try {
      for (let page = 1; page <= 30; page++) {
        const chunk = await gl(f, repo, 'GET', `${proj(f)}/merge_requests/${n}/diffs?per_page=100&page=${page}`);
        list.push(...chunk);
        if (chunk.length < 100) break;
      }
    } catch (e) {
      if (e.status !== 404) throw e;
      list = (await gl(f, repo, 'GET', `${proj(f)}/merge_requests/${n}/changes`)).changes || []; // GitLab before 15.7
    }
    for (const x of list) {
      const kind = x.new_file ? 'added' : x.deleted_file ? 'deleted' : x.renamed_file ? 'renamed' : 'modified';
      const [added, deleted] = countLines(x.diff);
      files.push({ path: x.new_path, from: x.renamed_file ? x.old_path : null, kind, added, deleted });
      parts.push(gitHeader(x.old_path, x.new_path, kind) + (x.diff || '(no textual diff: binary or too large)\n'));
    }
  }
  const d = parts.join('');
  return { base, head, files, diff: d.length > max ? d.slice(0, max) + `\n… (the diff goes on: ${d.length - max} more characters)` : d };
}
const gitHeader = (a, b, kind) => `diff --git a/${a} b/${b}\n${kind === 'added' ? '--- /dev/null' : `--- a/${a}`}\n${kind === 'deleted' ? '+++ /dev/null' : `+++ b/${b}`}\n`;

/** A file of the MR at one of its commits (`sha`: its base or head), from the API: {text} or {missing}. */
export async function apiFile(repo, sha, file) {
  const f = await forgeOf(repo);
  if (!/^[0-9a-f]{7,64}$/i.test(String(sha || ''))) throw httpError(400, `not a commit: ${sha}`);
  const p = String(file || '');
  if (!p || p.startsWith('/') || p.split('/').includes('..')) throw httpError(400, `not a path: ${p}`);
  try {
    const text = f.provider === 'github'
      ? await gh(f, 'GET', `${ghRepo(f)}/contents/${p.split('/').map(encodeURIComponent).join('/')}?ref=${sha}`, undefined, { raw: true })
      : await gl(f, repo, 'GET', `${proj(f)}/repository/files/${encodeURIComponent(p)}/raw?ref=${sha}`, undefined, { raw: true });
    if (text.length > 4 << 20) return { text: null, tooLarge: true };
    if (text.includes('\u0000')) return { text: null, binary: true };
    return { text };
  } catch (e) {
    if (e.status === 404) return { text: '', missing: true };
    throw e;
  }
}
