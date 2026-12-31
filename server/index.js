#!/usr/bin/env node
// java-web-ide server: serves the UI, the workspace file API, project search,
// the built-in Java/Groovy index, and a WebSocket bridge to Eclipse JDT LS.
//
// Usage: node server/index.js [directory] [--port 8090] [--host 127.0.0.1] [--no-lsp] [--fixed-root]
//
// Embedded use (e.g. the atf-web workspace in ./atf-workspace): started with --port 0 it
// picks a free port and, when started by a parent with an IPC channel, reports it as
// {type: 'listening', port}; IDE_TOKEN in the environment makes every request (pages,
// API, WebSocket) need the header X-IDE-Token with that value (the parent's proxy adds
// it); --fixed-root (or IDE_FIXED_ROOT=1) keeps it on its folder (no Open Project).

import express from 'express';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { Workspace, httpError } from './workspace.js';
import { searchProject, searchEngine } from './search.js';
import { ProjectIndex, langOf } from './indexer/index.js';
import { testClassesOf, runnersOf } from './tests.js';
import { LspBridge, installCafebabe, findCafebabe, findJdtls, javaFor, pickServer } from './lsp.js';
import { loadSettings, saveSettings, normalize, normalizeKeymap, settingsFile, installDir } from './settings.js';
import * as G from './git.js';
import * as AI from './ai.js';
import * as F from './forge.js';
import * as Clone from './clone.js';
import { Asr } from './asr.js';
import { execFile } from 'node:child_process';
import { Maven, findMaven, reactorOf, mavenVersion, mavenProjects } from './maven.js';
import { gradleBuilds, gradleRootOf, findGradle, gradleVersion, listTasks } from './gradle.js';
import { Runner, mainClasses } from './run.js';
import { Debugger, freePort } from './debug.js';
import { createKube, contextName } from './kube.js';
import * as Remote from './remote.js';
import * as Self from './self.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.join(here, '..');

// ------------------------------------------------------------------ CLI
const argv = process.argv.slice(2);
const opt = {
  port: process.env.PORT !== undefined && process.env.PORT !== '' ? Number(process.env.PORT) : 8090,
  host: process.env.HOST || '127.0.0.1',
  lsp: true,
  dir: null,
  token: process.env.IDE_TOKEN || null,
  fixedRoot: process.env.IDE_FIXED_ROOT === '1',
};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--port' || a === '-p') opt.port = Number(argv[++i]);
  else if (a === '--host') opt.host = argv[++i];
  else if (a === '--no-lsp') opt.lsp = false;
  else if (a === '--fixed-root') opt.fixedRoot = true;
  else if (a === '--help' || a === '-h') {
    console.log('Usage: java-web-ide [directory] [--port 8090 (0: any free port)] [--host 127.0.0.1] [--no-lsp] [--fixed-root]');
    process.exit(0);
  } else if (!a.startsWith('-')) opt.dir = a;
}
const startDir = path.resolve(opt.dir || process.env.IDE_ROOT || process.cwd());

// ------------------------------------------------------------------ state
const log = { info: (...a) => console.log(...a), warn: (...a) => console.warn(...a) };
let ws = new Workspace(startDir);
let index = new ProjectIndex();
let lsp = null;
let maven = null; // the IDE's Maven jobs (server/maven.js)
let runner = null; // the applications that run (server/run.js)
let debug = null; // debug sessions and breakpoints (server/debug.js)
let indexing = { running: false, done: 0, total: 0 };
const sockets = new Set();

function broadcast(msg) {
  const s = JSON.stringify(msg);
  for (const c of sockets) if (c.readyState === 1) c.send(s);
}

async function buildIndex() {
  const myWs = ws;
  indexing = { running: true, done: 0, total: 0, started: Date.now() };
  index = new ProjectIndex();
  const files = (await myWs.files()).filter((f) => langOf(f));
  indexing.total = files.length;
  broadcast({ type: 'index', ...indexing });
  for (const f of files) {
    if (myWs !== ws) return; // workspace switched
    try { index.update(f, await fsp.readFile(path.join(myWs.root, f), 'utf8')); } catch { /* vanished */ }
    indexing.done++;
    if (indexing.done % 200 === 0) { broadcast({ type: 'index', ...indexing }); await new Promise((r) => setImmediate(r)); }
  }
  indexing.running = false;
  indexing.ms = Date.now() - indexing.started;
  log.info(`[index] ${files.length} files, ${index.stats().types} types in ${indexing.ms} ms`);
  broadcast({ type: 'index', ...indexing, stats: index.stats() });
}

function startMaven() {
  maven?.stop();
  runner?.stopAll();
  debug?.stopAll();
  const breakpoints = debug?.root === ws.root ? debug.breakpoints : new Map();
  debug = new Debugger({ root: ws.root, send: (ev) => broadcast({ type: 'debug', ev }), resolve: sourceOf });
  debug.breakpoints = breakpoints;
  runner = new Runner({ root: ws.root, send: (ev) => broadcast({ type: 'run', ev }), settings: () => loadSettings().build, debugger: debug });
  // the project index tells which classes are tests (server/tests.js); while it is still being
  // built, a run makes its own
  maven = new Maven({ root: ws.root, settings: () => loadSettings().build, index: () => (indexing.running ? null : index), send: (ev) => {
    // a test run with Debug: its debuggers go when the run ends (unit and integration tests: two)
    if (ev.kind === 'done' && ev.job?.debug) for (const id of ['test-' + ev.job.id, `test-${ev.job.id}-it`]) debug.stop(id);
    broadcast({ type: 'build', ev });
  } });
}

function startLsp() {
  if (lsp) { lsp.stop(); for (const s of sockets) lsp.detach(s.client); }
  lsp = new LspBridge({ root: ws.root, log, settings: loadSettings() });
  for (const s of sockets) lsp.attach(s.client);
  if (opt.lsp && lsp.available && hasJavaProject(ws.root)) lsp.start();
  else if (!opt.lsp) lsp.setStatus('unavailable', 'Disabled with --no-lsp');
  else if (lsp.available) lsp.setStatus('stopped', 'No Maven/Gradle project found under this folder');
}

function hasJavaProject(root) {
  // look up to 3 levels deep for a build file
  const check = (dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return false; }
    if (entries.some((e) => /^(pom\.xml|build\.gradle(\.kts)?|settings\.gradle(\.kts)?)$/.test(e.name))) return true;
    if (depth >= 3) return false;
    return entries.some((e) => e.isDirectory() && !e.name.startsWith('.') && !['node_modules', 'target', 'build'].includes(e.name) && check(path.join(dir, e.name), depth + 1));
  };
  return check(root, 0);
}

function wireWorkspace() {
  const batch = [];
  let timer = null;
  ws.on('change', async (ev) => {
    if (!ev.excluded && langOf(ev.path)) {
      if (ev.kind === 'deleted') index.remove(ev.path);
      else { try { index.update(ev.path, await fsp.readFile(path.join(ws.root, ev.path), 'utf8')); } catch { /* */ } }
    }
    batch.push(ev);
    if (/(^|\/)(build|settings)\.gradle(\.kts)?$|(^|\/)gradle\.properties$/.test(ev.path)) gradleTasks.clear();
    clearTimeout(timer);
    timer = setTimeout(() => {
      const evs = batch.splice(0);
      broadcast({ type: 'fs', changes: evs });
      lsp && lsp.filesChanged(evs);
    }, 150);
  });
}

// ------------------------------------------------------------------ http
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '20mb' }));

// Basic protection for a localhost tool that can write files:
//  * Host header must be a loopback name (DNS-rebinding)
//  * /api requests must carry X-IDE (forces a CORS preflight for cross-site pages)
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
function hostOk(req) {
  if (opt.host !== '127.0.0.1' && opt.host !== 'localhost' && opt.host !== '::1') return true; // user opted in to remote access
  const h = String(req.headers.host || '').replace(/:\d+$/, '');
  return LOOPBACK.has(h);
}
// IDE_TOKEN set (started by a parent that proxies to it): nothing without the token
const tokenOk = (req) => !opt.token || req.headers['x-ide-token'] === opt.token;
app.use((req, res, next) => {
  if (!hostOk(req)) return res.status(403).send('Forbidden host');
  if (!tokenOk(req)) return res.status(403).send('Forbidden');
  if (req.path.startsWith('/api/') && req.get('X-IDE') !== '1') return res.status(403).json({ error: 'Missing X-IDE header' });
  next();
});

app.use('/vs', express.static(path.join(appRoot, 'node_modules', 'monaco-editor', 'min', 'vs'), { maxAge: '7d' }));
// the Markdown preview's packages (public/js/markdown-view.js)
for (const [name, dir] of [['marked', 'lib'], ['dompurify', 'dist'], ['mermaid', 'dist']]) app.use('/lib/' + name, express.static(path.join(appRoot, 'node_modules', name, dir), { maxAge: 0 }));
app.use(express.static(path.join(appRoot, 'public'), { maxAge: 0 }));

const route = (fn) => async (req, res) => {
  try {
    const out = await fn(req, res);
    if (out !== undefined && !res.headersSent) res.json(out);
  } catch (e) {
    if (e.code === 'ENOENT') e.status = 404;
    res.status(e.status || 500).json({ error: e.message });
  }
};

app.get('/api/project', route(() => ({
  root: ws.root,
  name: ws.name,
  sep: path.sep,
  home: os.homedir(),
  rootUri: pathToFileURL(ws.root).href,
  search: searchEngine(),
  fixedRoot: opt.fixedRoot,
  lsp: lsp ? lsp.status() : null,
  index: { ...indexing, stats: index.stats() },
})));

app.post('/api/project', route(async (req) => {
  if (opt.fixedRoot) throw httpError(403, 'This IDE is fixed to ' + ws.root);
  const dir = path.resolve(String(req.body.root || '').replace(/^~(?=$|\/)/, os.homedir()));
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw httpError(400, 'Not a directory: ' + dir);
  ws.close();
  ws = new Workspace(dir);
  startMaven();
  wireWorkspace();
  buildIndex();
  startLsp();
  broadcast({ type: 'projectChanged', root: ws.root });
  return { root: ws.root, name: ws.name };
}));

// directory chooser for "Open Project…"
app.get('/api/browse', route(async (req) => {
  const dir = path.resolve(String(req.query.dir || os.homedir()).replace(/^~(?=$|\/)/, os.homedir()));
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  const dirs = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => {
    let marker = null;
    try { const k = fs.readdirSync(path.join(dir, e.name)); marker = k.includes('pom.xml') ? 'maven' : k.some((x) => x.startsWith('build.gradle') || x.startsWith('settings.gradle')) ? 'gradle' : null; } catch { /* */ }
    return { name: e.name, path: path.join(dir, e.name), module: marker };
  }).sort((a, b) => a.name.localeCompare(b.name));
  return { dir, parent: path.dirname(dir), dirs };
}));

// a project from GitLab or GitHub (server/clone.js)
const repoDirs = async () => (await repos().catch(() => [])).map((r) => r.dir);
app.get('/api/clone/accounts', route(async () => Clone.accounts(await repoDirs())));
app.get('/api/clone/projects', route(async (req) => Clone.projects(await repoDirs(), String(req.query.host || ''), String(req.query.q || ''))));
app.post('/api/clone', route((req) => Clone.start(req.body || {})));
app.get('/api/clone/status', route((req) => Clone.status(req.query.id)));
app.post('/api/clone/cancel', route((req) => Clone.cancel(req.body.id)));

app.get('/api/tree', route((req) => ws.list(String(req.query.path || ''))));
app.get('/api/files', route(() => ws.files()));
app.get('/api/file', route((req) => ws.readFile(String(req.query.path))));
// an image of the project, for the Markdown preview
app.get('/api/file/image', route(async (req, res) => {
  const { type, data } = await ws.readImage(String(req.query.path));
  res.set({ 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox" }).send(data);
}));
app.put('/api/file', route(async (req) => {
  const { path: rel, text } = req.body;
  if (typeof text !== 'string') throw httpError(400, 'text required');
  const out = await ws.writeFile(rel, text);
  if (langOf(rel)) index.update(rel, text);
  return out;
}));
app.post('/api/file/create', route(async (req) => { await ws.create(req.body.path, !!req.body.dir); return { ok: true }; }));
app.post('/api/file/rename', route(async (req) => { await ws.rename(req.body.from, req.body.to); return { ok: true }; }));
app.post('/api/file/delete', route(async (req) => { await ws.remove(req.body.path); return { ok: true }; }));

app.post('/api/search', route((req) => searchProject(ws, req.body || {})));

// ---- built-in index (fallback / Groovy intelligence)
const q = (req) => {
  const b = req.body || {};
  return [String(b.path), Number(b.line), Number(b.col), b.text];
};
app.post('/api/index/definition', route((req) => index.definition(...q(req))));
app.post('/api/index/references', route((req) => index.references(...q(req), { includeDeclaration: req.body.includeDeclaration !== false })));
app.post('/api/index/hover', route((req) => index.hover(...q(req))));
app.post('/api/index/completion', route((req) => index.completion(...q(req))));
app.post('/api/index/symbols', route((req) => index.documentSymbols(String(req.body.path), req.body.text)));
app.post('/api/index/semantic', route((req) => index.semanticTokens(String(req.body.path), req.body.text)));
app.post('/api/index/hierarchy/prepare', route((req) => index.prepareHierarchy(...q(req))));
app.post('/api/index/hierarchy/incoming', route((req) => index.incomingCalls(String(req.body.id))));
app.post('/api/index/hierarchy/outgoing', route((req) => index.outgoingCalls(String(req.body.id))));
app.post('/api/index/type-hierarchy', route((req) => index.typeHierarchy(...q(req))));
// the tests of a file, by the class hierarchy (server/tests.js): the editor's ▶ Run when the
// language server cannot say; and the classes that run an abstract test class's tests
app.post('/api/tests/file', route((req) => ({ classes: testClassesOf(index, String(req.body.path), req.body.text) })));
app.post('/api/tests/runners', route((req) => ({ runners: runnersOf(index, String(req.body.className)) })));
app.post('/api/index/implementations', route((req) => index.implementations(...q(req))));
app.post('/api/index/revert', route(async (req) => {
  const rel = String(req.body.path);
  try { index.update(rel, await fsp.readFile(ws.resolve(rel), 'utf8')); } catch { index.remove(rel); }
  return { ok: true };
}));
app.get('/api/index/workspace-symbols', route((req) => index.workspaceSymbols(String(req.query.q || ''), Number(req.query.limit) || 200)));
app.get('/api/index/endpoints', route(() => index.endpoints()));
app.get('/api/index/stats', route(() => ({ ...indexing, stats: index.stats() })));

// ---- git (server/git.js): only in the repositories of this workspace
let repoCache = { at: 0, root: null, list: [] };
async function repos() {
  if (repoCache.root !== ws.root || Date.now() - repoCache.at > 10_000) repoCache = { at: Date.now(), root: ws.root, list: await G.repositories(ws.root) };
  return repoCache.list;
}
async function repoOf(dir) {
  const list = await repos();
  const r = list.find((x) => x.dir === dir) || (!dir && list[0]);
  if (!r) {
    repoCache.at = 0; // a repository made meanwhile (git init, a clone)
    const again = (await repos()).find((x) => x.dir === dir);
    if (!again) throw httpError(404, dir ? 'not a repository of this workspace: ' + dir : 'no git repository in this workspace');
    return again.dir;
  }
  return r.dir;
}
const gitRoute = (fn) => route(async (req) => {
  const b = req.method === 'GET' ? req.query : req.body || {};
  const out = await fn(await repoOf(b.repo ? String(b.repo) : ''), b);
  if (req.method !== 'GET') { broadcast({ type: 'git', repo: b.repo || null }); }
  return out;
});
app.get('/api/git/repos', route(async () => ({ root: ws.root, repos: await repos() })));
app.get('/api/git/status', gitRoute((repo) => G.status(repo)));
app.get('/api/git/refs', gitRoute((repo) => G.refs(repo)));
app.get('/api/git/log', gitRoute((repo, q) => G.log(repo, { rev: q.rev || 'HEAD', limit: q.limit, skip: q.skip, file: q.file || null })));
app.get('/api/git/commit', gitRoute((repo, q) => G.commitInfo(repo, q.rev)));
app.get('/api/git/changes', gitRoute((repo, q) => G.changes(repo, q.a, q.b || G.WORKTREE, { mode: q.mode === '...' ? '...' : '..' })));
app.get('/api/git/branch-base', gitRoute((repo, q) => G.branchBase(repo, { base: q.base || null })));
app.get('/api/git/merge-request', gitRoute((repo) => G.mergeRequest(repo)));
app.get('/api/git/show', gitRoute((repo, q) => G.show(repo, q.rev, q.path)));
app.get('/api/git/worktrees', gitRoute(async (repo) => ({ main: await G.mainClone(repo), worktrees: await G.worktrees(repo) })));
app.post('/api/git/commit', gitRoute((repo, b) => G.commit(repo, b)));
app.post('/api/git/rollback', gitRoute((repo, b) => G.rollback(repo, b)));
app.post('/api/git/checkout', gitRoute((repo, b) => G.checkout(repo, b)));
app.post('/api/git/fetch', gitRoute((repo) => G.fetchAll(repo)));
app.post('/api/git/pull', gitRoute((repo, b) => G.pull(repo, b)));
app.post('/api/git/push', gitRoute((repo, b) => G.push(repo, b)));
app.post('/api/git/worktree/add', gitRoute((repo, b) => G.worktreeAdd(repo, b)));
app.post('/api/git/worktree/remove', gitRoute((repo, b) => G.worktreeRemove(repo, b)));

// ---- AI (server/ai.js): chats with a harness's CLI, or with an ATF plan's coordinator
const gitText = (dir, args) => new Promise((resolve) => execFile('git', ['-C', dir, ...args], { maxBuffer: 16 << 20 }, (e, out) => resolve(e ? '' : String(out))));
/** The local changes of the workspace's repositories, as one diff (new files listed). */
async function localChanges() {
  let out = '';
  for (const r of await repos()) {
    const pre = r.dir === ws.root ? '' : `# ${path.relative(ws.root, r.dir) || r.name}\n`;
    const diff = await gitText(r.dir, ['diff', 'HEAD', '--no-color']);
    const fresh = (await gitText(r.dir, ['ls-files', '--others', '--exclude-standard'])).trim();
    if (diff || fresh) out += pre + diff + (fresh ? `# new files:\n${fresh}\n` : '');
    if (out.length > 60000) break;
  }
  return out;
}
/** Where a chat runs: the IDE's folder, the repository of the current file, or the ATF project. */
async function aiCwd(where, context) {
  if (context?.mr?.repo) return repoOf(String(context.mr.repo)); // a chat about an MR: in its repository
  if (where === 'project') return AI.atfProjectOf(ws.root)?.project || ws.root;
  if (where === 'repo' && context?.file?.rel) {
    const abs = ws.resolve(context.file.rel);
    const r = (await repos()).filter((x) => abs.startsWith(x.dir + path.sep)).sort((a, b) => b.dir.length - a.dir.length)[0];
    if (r) return r.dir;
  }
  return ws.root;
}
async function aiPrompt(b, cwd) {
  const context = { ...(b.context || {}) };
  context.changes = context.changes ? await localChanges() : null;
  if (context.mr) context.mrText = await mrChatText(context.mr, String(b.text || ''));
  delete context.mr;
  return AI.buildPrompt({ text: String(b.text || ''), root: ws.root, cwd, context, first: b.first !== false, coordinator: !!b.coordinator });
}
/** The MR a chat is about, as its prompt gives it: all of it in the first message, its threads after. */
async function mrChatText(m, text) {
  const repo = await repoOf(String(m.repo || ''));
  const first = m.first !== false;
  const { mr, threads } = await F.get(repo, m.number);
  let diff = null, refs = {};
  if (first) {
    const code = await F.fetchCode(repo, m.number).catch((e) => ({ failed: e.message }));
    if (code.failed) { refs = { unfetched: code.failed }; diff = (await F.apiChanges(repo, m.number)).diff; }
    else { refs = { base: code.base, head: code.ref }; diff = await F.diffText(repo, code.base, code.ref); }
  }
  return AI.mrChatContext({ mr, threads, findings: Array.isArray(m.findings) ? m.findings.slice(0, 200) : [], text, diff, refs, repo, first });
}
app.get('/api/ai/harnesses', route(() => AI.describe()));
app.get('/api/ai/copilot-usage', route((req) => AI.copilotUsage({ fresh: !!req.query.fresh })));
app.post('/api/ai/args', route((req) => AI.setArgs(String(req.body.harness || ''), { extraArgs: req.body.extraArgs, modeArgs: req.body.modeArgs })));
app.get('/api/ai/command', route((req) => AI.commandLine({ harness: String(req.query.harness || ''), mode: String(req.query.mode || ''), model: String(req.query.model || ''), thinking: String(req.query.thinking || '') })));
app.post('/api/ai/run', route(async (req) => {
  const b = req.body || {};
  if (!String(b.text || '').trim()) throw httpError(400, 'an empty message');
  const cwd = await aiCwd(b.cwd, b.context);
  const prompt = await aiPrompt(b, cwd);
  return AI.start({ harness: b.harness, model: b.model, thinking: b.thinking, mode: b.mode, session: b.session || null, prompt, cwd }, (ev, run) => broadcast({ type: 'ai', run, ev }));
}));
app.post('/api/ai/stop', route((req) => ({ ok: AI.stop(String(req.body.run || '')) })));
app.post('/api/ai/permission', route((req) => AI.answer(String(req.body.run || ''), String(req.body.question || ''), req.body.answer == null ? null : String(req.body.answer))));
app.get('/api/ai/run', route((req) => AI.events(String(req.query.id || '')) || { gone: true }));
app.get('/api/ai/plans', route(() => AI.plans(ws.root)));
app.post('/api/ai/coordinator', route(async (req) => {
  const b = req.body || {};
  if (!b.plan || !String(b.text || '').trim()) throw httpError(400, 'a plan and a message are needed');
  const cwd = await aiCwd(b.cwd, b.context);
  const text = await aiPrompt({ ...b, coordinator: true }, cwd);
  return AI.tellCoordinator(ws.root, String(b.plan), text);
}));
app.get('/api/ai/coordinator', route((req) => AI.coordinatorSaid(ws.root, String(req.query.plan || ''), Number(req.query.after) || 0)));

// ---- merge requests (server/forge.js): GitLab and GitHub, and the AI's work on them
app.get('/api/mr/list', gitRoute((repo, q) => F.list(repo, { state: q.state || 'opened', scope: q.scope || 'all' })));
app.get('/api/mr/get', gitRoute((repo, q) => F.get(repo, q.number)));
app.get('/api/mr/draft', gitRoute((repo, q) => F.draft(repo, { target: q.target || null })));
app.get('/api/mr/local', gitRoute((repo, q) => F.localState(repo, q.number)));
app.post('/api/mr/fetch', gitRoute((repo, b) => F.fetchCode(repo, b.number)));
app.get('/api/mr/changes', gitRoute((repo, q) => F.apiChanges(repo, q.number)));
app.get('/api/mr/file', gitRoute((repo, q) => F.apiFile(repo, q.sha, q.path)));
app.post('/api/mr/create', gitRoute((repo, b) => F.create(repo, b)));
app.post('/api/mr/comment', gitRoute((repo, b) => F.comment(repo, b.number, b)));
app.post('/api/mr/edit', gitRoute((repo, b) => F.editNote(repo, b.number, b)));
app.post('/api/mr/delete', gitRoute((repo, b) => F.deleteNote(repo, b.number, b)));
app.post('/api/mr/resolve', gitRoute((repo, b) => F.resolve(repo, b.number, b)));
/** An AI's work on an MR (task: review | comments | describe), run as an Ask with the chat's harness; its events as `ai` messages. */
app.post('/api/mr/approve', gitRoute((repo, b) => F.approve(repo, b.number, b)));
app.post('/api/mr/ai', gitRoute(async (repo, b) => {
  const task = String(b.task || '');
  let prompt;
  if (task === 'describe') {
    const d = await F.draft(repo, { target: b.target || null });
    const target = `${d.forge.remote}/${d.target}`;
    prompt = AI.mrPrompt('describe', { repo, refs: { source: d.source, target: d.target, head: 'HEAD', base: target }, commits: d.commits, diff: await F.diffText(repo, target, 'HEAD') });
  } else {
    // its code fetched with git; when git cannot (no login it can use), its diff from the API
    const [{ mr, threads }, code] = await Promise.all([F.get(repo, b.number), F.fetchCode(repo, b.number).catch((e) => ({ failed: e.message }))]);
    // a review of the working tree: the MR's branch checked out here, with your local changes
    const local = task === 'review' && b.scope === 'local';
    let ls = null;
    if (local) {
      if (code.failed) throw Object.assign(new Error(`the MR's code could not be fetched here, so your local changes cannot be compared with it (${code.failed.split('\n')[0]})`), { status: 400 });
      ls = await F.localState(repo, b.number, { mr });
      if (!ls.onMr) throw Object.assign(new Error(`your checkout is on ${ls.branch}, not the MR's branch ${mr.source}: check that out to review your local changes`), { status: 400 });
    }
    const diff = code.failed ? (await F.apiChanges(repo, b.number)).diff : local ? await F.worktreeDiff(repo, code.base) : await F.diffText(repo, code.base, code.ref);
    const pickThreads = Array.isArray(b.threads) && b.threads.length ? threads.filter((t) => b.threads.includes(t.id)) : threads.filter((t) => task !== 'comments' || !t.resolved);
    if (task === 'ask' && pickThreads.length !== 1) throw Object.assign(new Error('which thread?'), { status: 400 });
    if (task === 'comments' && !pickThreads.length) throw Object.assign(new Error('no open comment threads to go through'), { status: 400 });
    const previous = task === 'review' && Array.isArray(b.previous) ? b.previous.slice(0, 200) : [];
    prompt = AI.mrPrompt(task, { mr, repo, threads: pickThreads, refs: code.failed ? { unfetched: code.failed } : { base: code.base, head: code.ref, local: ls }, diff, focus: String(b.focus || ''), previous });
    // what was reviewed: the MR as pushed (its head), or the working tree on top of it
    if (task === 'review') {
      const reviewed = { scope: local ? 'local' : 'pushed', head: code.failed ? mr.sha?.head || null : code.head, base: code.base || mr.sha?.base || null, viaApi: !!code.failed, local: ls };
      return { ...(await AI.start({ harness: b.harness, model: b.model, thinking: b.thinking, mode: 'ask', session: null, prompt, cwd: repo, interactive: false }, (ev, run) => broadcast({ type: 'ai', run, ev }))), reviewed };
    }
  }
  return AI.start({ harness: b.harness, model: b.model, thinking: b.thinking, mode: 'ask', session: null, prompt, cwd: repo, interactive: false }, (ev, run) => broadcast({ type: 'ai', run, ev }));
}));
// ---- voice input (server/asr.js): the recognizer and its models, for the browser
const asr = new Asr();
app.get('/api/asr', route(() => asr.list()));
app.post('/api/asr/languages/:id/download', route((req) => asr.download(req.params.id)));
app.delete('/api/asr/languages/:id', route((req) => asr.remove(req.params.id)));
app.get('/api/asr/files/:rev/:name', route((req, res) => {
  const f = asr.file(req.params.name);
  if (!f) return res.status(404).json({ error: 'not downloaded' });
  res.sendFile(f, { maxAge: '30d', immutable: true, dotfiles: 'allow' });
}));
app.post('/api/ai/extract', route((req) => {
  const v = AI.extractJson(String(req.body.text || ''));
  if (v?.findings) v.findings = AI.sortFindings(v.findings);
  return { value: v };
}));

app.post('/api/lsp/restart', route(() => { startLsp(); return { ok: true }; }));
app.post('/api/lsp/clean', route(async () => {
  // cafebabe: import the Maven project again (its cache is shared by every project)
  if (lsp?.kind === 'cafebabe') {
    if (!lsp.capabilities) { startLsp(); return { ok: true }; }
    lsp.setStatus('starting', 'Importing the Maven project again…');
    lsp.request('cafebabe/reload', {}, 15 * 60000).catch((e) => lsp.setStatus('error', `reload: ${e.message}`));
    return { ok: true, reloaded: true };
  }
  // wipe the jdtls workspace data (fixes most "stuck import" problems)
  const dir = lsp ? lsp.workspaceDataDir() : null;
  if (lsp) lsp.stop();
  await new Promise((r) => setTimeout(r, 2500));
  if (dir) await fsp.rm(dir, { recursive: true, force: true });
  startLsp();
  return { ok: true, removed: dir };
}));

// a file the language server points to outside the project (cafebabe: library and JDK sources)
app.get('/api/lsp/file', route(async (req) => {
  const p = path.resolve(String(req.query.path || ''));
  const real = await fsp.realpath(p).catch(() => p);
  const roots = lsp ? lsp.readableRoots() : [];
  if (!roots.some((r) => real === r || real.startsWith(r + path.sep))) throw httpError(403, 'Not a file of the language server: ' + p);
  return { path: p, text: await fsp.readFile(real, 'utf8') };
}));

// ------------------------------------------------------------------ Maven: builds and tests
app.get('/api/build', route(() => maven.state()));
/** A run's request from a page: compile, a test run, goals; with the Maven panel's options. */
function buildJob(b) {
  const kind = ['compile', 'goals'].includes(b.kind) ? b.kind : 'test';
  const tool = ['maven', 'gradle'].includes(b.tool) ? b.tool : null; // a panel's; else the nearest build file's
  const options = b.options && typeof b.options === 'object' ? { offline: !!b.options.offline, skipTests: !!b.options.skipTests, profiles: Array.isArray(b.options.profiles) ? b.options.profiles.slice(0, 100) : [] } : {};
  const job = kind === 'goals'
    ? { kind, tool, goals: String(b.goals || ''), module: b.module || null, alsoMake: !!b.alsoMake, options }
    : { kind, tool, scope: b.scope || null, path: b.path || null, method: b.method || null, tests: Array.isArray(b.tests) ? b.tests.slice(0, 2000) : null, options };
  return job;
}
app.post('/api/build/run', route(async (req) => {
  const job = buildJob(req.body || {});
  // Debug (tests): the test JVM waits for the debugger, which tries to attach until it is there.
  // Unit and integration tests run in two JVMs, one after the other: a port and a session each
  if (req.body?.debug && job.kind === 'test') {
    job.debugPort = await freePort();
    do job.debugPortIt = await freePort(); while (job.debugPortIt === job.debugPort);
  }
  const meta = await maven.run(job, { replace: !!req.body?.replace });
  const two = meta.debugPorts.length > 1;
  for (const d of meta.debugPorts) {
    const suffix = two ? (d.which === 'it' ? ' (integration tests)' : ' (unit tests)') : '';
    debug.start({ id: `test-${meta.id}${d.which === 'it' && two ? '-it' : ''}`, label: `Debug ${meta.label}${suffix}`, port: d.port, javaHome: loadSettings().build?.javaHome, timeout: 30 * 60000 });
  }
  return meta;
}));
// what a run would run, as a line for a terminal (Copy Maven Command)
app.post('/api/build/command', route((req) => { const c = maven.command(buildJob(req.body || {})); return { line: c.line, cwd: c.cwd, cmd: c.cmd, tool: c.tool }; }));
// the Maven panel: the poms' projects, modules and profiles; Reload also has the language server
// import the project again (cafebabe), or read its build files again (jdtls)
app.get('/api/maven/projects', route(() => ({ projects: mavenProjects(ws.root) })));
app.post('/api/maven/reload', route(() => {
  const projects = mavenProjects(ws.root);
  let server = null;
  if (lsp?.kind === 'cafebabe' && lsp.capabilities) {
    lsp.setStatus('starting', 'Importing the Maven project again…');
    lsp.request('cafebabe/reload', {}, 15 * 60000).catch((e) => lsp.setStatus('error', `reload: ${e.message}`));
    server = 'cafebabe imports the project again';
  } else if (lsp?.kind === 'jdtls' && lsp.capabilities) {
    const poms = [];
    const walk = (p) => { poms.push(path.join(ws.root, p.dir, 'pom.xml')); p.modules.forEach(walk); };
    projects.forEach(walk);
    for (const f of poms) lsp.notifyServer('java/projectConfigurationUpdate', { uri: pathToFileURL(f).href });
    server = 'jdtls reads the poms again';
  }
  return { projects, server };
}));
// the Gradle panel: the builds and their projects (settings.gradle), and a project's tasks as
// Gradle lists them (`gradle tasks --all`: it configures the build, so it is read once and kept
// until a build file changes or Reload)
const gradleTasks = new Map(); // `${buildDir}|${projectPath}` -> Promise of [{group, name, path, description}]
app.get('/api/gradle/projects', route(() => ({ builds: gradleBuilds(ws.root) })));
app.get('/api/gradle/tasks', route(async (req) => {
  const dir = path.resolve(ws.root, String(req.query.build || '.'));
  const buildRoot = gradleRootOf(ws.root, dir);
  if (!buildRoot || buildRoot !== dir) throw httpError(400, 'not a Gradle build of this project');
  const pp = String(req.query.project || ':');
  if (!/^:[\w:.-]*$/.test(pp)) throw httpError(400, 'which project? (:, :core, …)');
  const key = `${buildRoot}|${pp}`;
  if (req.query.fresh) gradleTasks.delete(key);
  if (!gradleTasks.has(key)) {
    const s = loadSettings().build || {};
    const g = findGradle(buildRoot, s.gradle);
    if (g.problem) throw httpError(400, g.problem);
    const env = { ...process.env };
    if (s.javaHome) { env.JAVA_HOME = s.javaHome.replace(/^~(?=\/|$)/, os.homedir()); env.PATH = `${path.join(env.JAVA_HOME, 'bin')}${path.delimiter}${env.PATH}`; }
    const p = listTasks({ cmd: g.cmd, cwd: buildRoot, pp, env });
    gradleTasks.set(key, p);
    p.catch(() => gradleTasks.delete(key));
  }
  return { tasks: await gradleTasks.get(key) };
}));
app.post('/api/gradle/reload', route(() => {
  gradleTasks.clear();
  const builds = gradleBuilds(ws.root);
  let server = null;
  if (lsp?.kind === 'cafebabe' && lsp.capabilities) {
    lsp.setStatus('starting', 'Importing the Gradle build again…');
    lsp.request('cafebabe/reload', {}, 15 * 60000).catch((e) => lsp.setStatus('error', `reload: ${e.message}`));
    server = 'cafebabe imports the project again';
  } else if (lsp?.kind === 'jdtls' && lsp.capabilities) {
    for (const b of builds) for (const p of b.projects) if (p.buildFile) lsp.notifyServer('java/projectConfigurationUpdate', { uri: pathToFileURL(path.join(ws.root, p.buildFile)).href });
    server = 'jdtls reads the build files again';
  }
  return { builds, server };
}));
// where classes are (test results and stack traces link to their code): {fqcn: {path, line}}
app.get('/api/build/where', route((req) => {
  const out = {};
  for (const c of String(req.query.classes || '').split(',').filter(Boolean).slice(0, 500)) {
    const t = index.typesByFqn.get(c.replace(/\$.*$/, '')) || index.typesByFqn.get(c.replace(/\$/g, '.'));
    if (t) out[c] = { path: t.file, line: t.line + 1 }; // the index counts from 0
  }
  return out;
}));
app.post('/api/build/stop', route(async () => ({ stopped: await maven.stop() })));

// ------------------------------------------------------------------ run and debug applications
/** A frame's file in the project ({className, sourcePath}): by the index, else by its path. */
function sourceOf(loc) {
  const top = String(loc.className || '').replace(/\$.*$/, '');
  const t = index.typesByFqn.get(top);
  if (t && t.file && !t.file.startsWith('/') && !/^\w+:/.test(t.file)) return t.file;
  if (loc.sourcePath) {
    const want = '/' + String(loc.sourcePath).replace(/\\/g, '/');
    for (const f of index.files?.keys?.() || []) if (('/' + f).endsWith(want) && /(^|\/)src\//.test(f)) return f;
  }
  return null;
}
app.get('/api/run', route(() => ({ ...runner.state(), debug: debug.state() })));
app.get('/api/run/mains', route(() => ({ mains: mainClasses(ws.root) })));
app.get('/api/run/output', route((req) => runner.output(String(req.query.id || ''))));
app.post('/api/run/start', route((req) => {
  const b = req.body || {};
  const options = b.options && typeof b.options === 'object' ? { offline: !!b.options.offline, profiles: Array.isArray(b.options.profiles) ? b.options.profiles.slice(0, 100) : [] } : {};
  const done = runner.start(b.config || {}, { debug: !!b.debug, options });
  // answers once the run is there (it goes on: building, then running)
  return new Promise((resolve, reject) => { done.catch(reject); setTimeout(() => resolve(runner.state()), 50); });
}));
app.post('/api/run/stop', route(async (req) => ({ stopped: await runner.stop(String(req.body?.id || '')) })));
app.post('/api/run/remove', route((req) => runner.remove(String(req.body?.id || ''))));
app.get('/api/debug/breakpoints', route(() => debug.state()));
app.post('/api/debug/breakpoints', route((req) => {
  const rel = String(req.body?.path || '');
  if (!rel || rel.startsWith('/') || rel.includes('..')) throw httpError(400, 'a file of the project');
  return debug.setBreakpoints(rel, Array.isArray(req.body?.lines) ? req.body.lines.slice(0, 1000) : []);
}));
// a program the IDE did not start: a JVM at host:port, or a workload's pods (server/remote.js)
const kube = createKube({ settings: () => loadSettings().debug });
process.on('exit', () => { kube.stopAll(); Clone.stopAll(); });
app.post('/api/debug/attach', route((req) => Remote.attach(req.body?.config || {}, { debug, kube, javaHome: loadSettings().build?.javaHome })));
app.get('/api/debug/kube/contexts', route(async () => ({ contexts: await kube.contexts() })));
app.post('/api/debug/kube/allow', route(async (req) => {
  const name = contextName(req.body?.context);
  const s = loadSettings();
  const list = s.debug.contexts.split('\n').map((x) => x.trim()).filter((x) => x && x !== name);
  saveSettings({ ...s, debug: { ...s.debug, contexts: (req.body?.allow ? [...list, name] : list).join('\n') } });
  return { contexts: await kube.contexts() };
}));
app.get('/api/debug/kube/namespaces', route(async (req) => ({ namespaces: await kube.namespaces(req.query.context) })));
app.get('/api/debug/kube/workloads', route(async (req) => {
  const [list, head] = await Promise.all([
    kube.workloads(req.query.context, req.query.namespace),
    new Promise((r) => execFile('git', ['rev-parse', 'HEAD'], { cwd: ws.root }, (e, out) => r(e ? null : out.trim()))),
  ]);
  const names = Remote.projectNames(ws.root);
  const workloads = Remote.propose(list, names).map((w) => ({ ...w, containers: w.containers.map((c) => ({ ...c, sameCommit: Remote.sameCommit(c.image, head) })) }));
  return { workloads, names };
}));
app.get('/api/debug/kube/pods', route(async (req) => {
  const w = await kube.workloadFully(req.query.context, req.query.namespace, req.query.kind, req.query.name);
  return { workload: w, pods: await kube.pods(req.query.context, req.query.namespace, w.selector) };
}));
// a workload's debug option, on or off: planned, or with `expect` applied (it starts the pods again)
app.post('/api/debug/kube/option', route((req) => {
  const { context, namespace, workload, container, port, on, expect } = req.body || {};
  return kube.debugOption(context, namespace, workload?.kind, workload?.name, { container, port, on: !!on, expect });
}));
app.post('/api/debug/stop', route((req) => { debug.stop(String(req.body?.session || ''), { terminate: !!req.body?.terminate }); return { ok: true }; }));
app.post('/api/debug/:cmd', route((req) => { const b = req.body || {}; return debug.command(String(b.session || ''), req.params.cmd, b.args || {}); }));

// ------------------------------------------------------------------ settings
let mavenVersions = new Map(); // program -> its version line (it takes a second to ask)
function mavenFound(b) {
  const m = findMaven(reactorOf(ws.root), b.maven);
  if (m.problem) return { ok: false, problem: m.problem };
  const key = `${m.cmd.join(' ')}|${b.javaHome}`;
  if (!mavenVersions.has(key)) mavenVersions.set(key, mavenVersion(m.cmd, b.javaHome));
  const version = mavenVersions.get(key);
  return { ok: !!version, via: m.via, path: m.path, version, problem: version ? null : `${m.path} does not run (${b.javaHome ? 'with ' + b.javaHome : 'check JAVA_HOME'})` };
}
// `gradle --version` starts a JVM: asked once per program, in the background
const gradleVersions = new Map(); // program -> its version line, or null while it is asked
function gradleFound(b) {
  const g = findGradle(gradleRootOf(ws.root), b.gradle);
  if (g.problem) return { ok: false, problem: g.problem };
  const key = `${g.cmd.join(' ')}|${b.javaHome}`;
  if (!gradleVersions.has(key)) {
    gradleVersions.set(key, null);
    gradleVersion(g.cmd, b.javaHome ? b.javaHome.replace(/^~(?=\/|$)/, os.homedir()) : '').then((v) => gradleVersions.set(key, v || false));
  }
  const version = gradleVersions.get(key);
  if (version === null) return { ok: true, via: g.via, path: g.path, version: 'Gradle (its version is being read)' };
  return { ok: !!version, via: g.via, path: g.path, version, problem: version ? null : `${g.path} does not run (${b.javaHome ? 'with ' + b.javaHome : 'check JAVA_HOME'})` };
}
function settingsView() {
  const s = loadSettings();
  const pick = pickServer(s.lsp);
  const cafe = findCafebabe(s.lsp.cafebabe);
  const jd = findJdtls(s.lsp.jdtls.path);
  return {
    settings: s,
    file: settingsFile(),
    running: lsp ? lsp.status() : null,
    choice: { server: pick.kind, why: pick.why },
    found: {
      jdtls: jd ? { ok: true, via: jd.via, cmd: jd.cmd } : { ok: false, problem: s.lsp.jdtls.path ? `not found at ${s.lsp.jdtls.path}` : 'not found: brew install jdtls, or set JDTLS_HOME' },
      // remote: the repository its checkout follows (a link in Settings; none: not a checkout)
      cafebabe: { ...cafe, java: cafe.java || javaFor(s.lsp.cafebabe.javaHome), installDir: installDir(), installing: !!cafeInstall?.running, remote: fs.existsSync(path.join(cafe.dir, '.git')) ? Self.remoteLink(cafe.dir) : null },
      maven: reactorOf(ws.root) ? mavenFound(s.build) : { ok: false, problem: 'no pom.xml in this project' },
      gradle: gradleRootOf(ws.root) ? gradleFound(s.build) : { ok: false, problem: 'no build.gradle in this project' },
    },
    install: cafeInstall ? { running: cafeInstall.running, ok: cafeInstall.ok, error: cafeInstall.error, log: cafeInstall.log.slice(-200) } : null,
  };
}
app.get('/api/settings', route(() => settingsView()));
app.put('/api/settings', route((req) => {
  const was = loadSettings();
  const before = JSON.stringify(was.lsp);
  // the keymap has its own place (/api/keymap), so have the contexts allowed for debugging
  // (/api/debug/kube/allow): Settings leave them as they are
  const saved = saveSettings({ ...normalize(req.body.settings), keymap: was.keymap, debug: was.debug });
  // the language server's settings changed: start it again with them
  if (JSON.stringify(saved.lsp) !== before) startLsp();
  return settingsView();
}));
// the keymap: its preset and the keys the person changed (the Keymap dialog)
app.get('/api/keymap', route(() => loadSettings().keymap));
app.put('/api/keymap', route((req) => saveSettings({ ...loadSettings(), keymap: normalizeKeymap(req.body) }).keymap));
// cafebabe: clone (or update) and build it where the settings say, or the IDE's own folder
let cafeInstall = null;
app.post('/api/settings/cafebabe/install', route(() => {
  if (cafeInstall?.running) return settingsView();
  const s = loadSettings().lsp.cafebabe;
  const dir = (s.dir || installDir()).replace(/^~(?=$|\/)/, os.homedir());
  cafeInstall = { running: true, ok: null, error: null, log: [] };
  const job = cafeInstall;
  const onLine = (line) => { job.log.push(line); if (job.log.length > 2000) job.log.splice(0, 500); broadcast({ type: 'cafebabeInstall', line }); };
  installCafebabe({ dir, javaHome: s.javaHome, onLine })
    .then(() => { job.ok = true; })
    .catch((e) => { job.ok = false; job.error = e.message; onLine(`failed: ${e.message}`); })
    .finally(() => {
      job.running = false;
      broadcast({ type: 'cafebabeInstall', done: true, ok: job.ok, error: job.error });
      // built: the language server may be it now
      if (job.ok) startLsp();
    });
  return settingsView();
}));

// the IDE itself: its version, an update from its remote branch, a restart
Self.recordStart();
app.get('/api/ide/version', route((req) => Self.info({ fetch: req.query.fetch === '1' }).then((i) => ({ ...i, cannotUpdate: Self.cannotUpdate(i), updating: ideUpdate?.running ? ideUpdate : null, restarting }))));
let ideUpdate = null;
app.post('/api/ide/update', route(() => {
  if (restarting) throw httpError(409, 'the IDE is restarting');
  if (ideUpdate?.running) return { running: true };
  ideUpdate = { running: true, ok: null, error: null, log: [] };
  const job = ideUpdate;
  const onLine = (line) => { job.log.push(line); if (job.log.length > 1000) job.log.splice(0, 200); broadcast({ type: 'ideUpdate', line }); };
  Self.update({ onLine })
    .then((r) => {
      job.ok = true;
      job.result = r;
      if (r.workspace) onLine('atf-web’s part of the IDE (atf-workspace/) changed too: restart atf-web to load it');
      // new code: the IDE starts again with it (what runs in it stops)
      const restart = r.commits > 0 && Self.restartMode() !== 'off';
      broadcast({ type: 'ideUpdate', done: true, ok: true, result: r, restarting: restart, mode: Self.restartMode() });
      if (restart) restartIde();
    })
    .catch((e) => { job.ok = false; job.error = e.message; onLine(`failed: ${e.message}`); broadcast({ type: 'ideUpdate', done: true, ok: false, error: e.message }); })
    .finally(() => { job.running = false; });
  return { running: true };
}));
app.post('/api/ide/restart', route(() => restartIde()));
let restarting = false;
/** Stops what runs in the IDE, then starts it again as restartMode() says (self.js). */
function restartIde() {
  const mode = Self.restartMode();
  if (mode === 'off') throw httpError(409, 'JAVA_IDE_RESTART=off: restart the IDE yourself');
  if (restarting) return { restarting: true, mode };
  restarting = true;
  const port = server.address()?.port ?? opt.port;
  log.info(`restarting the IDE (${mode})`);
  broadcast({ type: 'ideRestart', mode });
  setTimeout(async () => {
    // what the IDE started (shutdown's list; Run and Debug where there are)
    for (const stop of [() => AI.stopAll(), () => maven?.stop(), () => lsp?.stop(), ...stopsOnRestart]) try { stop(); } catch { /* */ }
    for (const sock of sockets) try { sock.terminate(); } catch { /* */ }
    server.close();
    server.closeAllConnections?.();
    await new Promise((r) => setTimeout(r, 1500)); // what it started ends
    if (mode === 'self') Self.spawnCopy(Self.restartArgs(process.argv.slice(2), { root: ws.root, port }));
    process.exit(0);
  }, 300);
  return { restarting: true, mode };
}
const stopsOnRestart = [() => runner?.stopAll(), () => debug?.stopAll()]; // a forward ends with its session, or on exit

// ------------------------------------------------------------------ websocket
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });
wss.on('connection', (sock, req) => {
  const origin = req.headers.origin;
  const loopbackBind = ['127.0.0.1', 'localhost', '::1'].includes(opt.host);
  if (!hostOk(req) || !tokenOk(req) || (loopbackBind && origin && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin))) {
    sock.close(1008, 'forbidden origin');
    return;
  }
  sockets.add(sock);
  sock.client = { send: (m) => { if (sock.readyState === 1) sock.send(JSON.stringify(m)); } };
  lsp && lsp.attach(sock.client);
  sock.client.send({ type: 'index', ...indexing, stats: index.stats() });
  sock.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    if (msg.type === 'lsp' && lsp) {
      try { lsp.fromClient(sock.client, msg.payload); } catch (e) {
        if (msg.payload.id !== undefined) sock.client.send({ type: 'lsp', payload: { jsonrpc: '2.0', id: msg.payload.id, error: { code: -32603, message: e.message } } });
      }
    } else if (msg.type === 'lspStart' && lsp && !lsp.proc && lsp.available) {
      lsp.start();
    }
  });
  sock.on('close', () => { sockets.delete(sock); lsp && lsp.detach(sock.client); });
});

startMaven();
wireWorkspace();
buildIndex();
startLsp();

// started again by itself (a restart): the old one may still hold the port for a moment
let listenTries = 0;
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE' && process.env.JAVA_IDE_RESTARTED && listenTries++ < 40) return void setTimeout(() => server.listen(opt.port, opt.host), 250);
  throw e;
});
server.listen(opt.port, opt.host, () => {
  const port = server.address().port;
  if (process.send) process.send({ type: 'listening', port });
  const url = `http://${opt.host === '0.0.0.0' ? 'localhost' : opt.host}:${port}/`;
  console.log(`\n  java-web-ide  ${url}\n  workspace     ${ws.root}\n  language      ${!opt.lsp ? 'disabled (--no-lsp)' : lsp && lsp.available ? `${lsp.kind} (${lsp.why})` : `none – built-in index only (${lsp?.why || ''})`}\n  search        ${searchEngine()}\n`);
});

const shutdown = () => { try { AI.stopAll(); } catch { /* */ } try { maven?.stop(); } catch { /* */ } try { runner?.stopAll(); debug?.stopAll(); } catch { /* */ } try { lsp && lsp.stop(); } catch { /* */ } setTimeout(() => process.exit(0), 1800); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('disconnect', shutdown); // the parent that started us (IPC) is gone
