// The server part of the java-web-ide workspace for atf-web (README.md here).
//
// One IDE per folder: java-web-ide's own server (../server/index.js), started on demand
// as a child process on a free port of 127.0.0.1, fixed to that folder, with a token of
// its own. atf-web's `app` (docs/workspaces.md in ATF) brings it to the page:
//
//   /app/java-ide/i/<id>/…   → that IDE (pages, API, its WebSocket), behind atf-web's sign-in
//
//   /app/java-ide/ui/clone.js (and what it imports) → the IDE's clone form, for the page
//
// Routes (/api/ws/java-ide/…): instances, open, stop, places, folders, log, symbols, clone*.
import { fork } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as Clone from '../server/clone.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IDE = path.join(HERE, '..', 'server', 'index.js');
/**
 * The state of the IDE server's code: the newest change in server/ and package.json. An IDE
 * started before a change (a git pull of the IDE) runs the old code: on its next page load it
 * is restarted first (the page itself is read from disk, new at once).
 */
let stampCache = { at: 0, v: '' };
function codeStamp() {
  if (Date.now() - stampCache.at < 2000) return stampCache.v;
  let newest = 0;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(m?js|json)$/.test(e.name)) newest = Math.max(newest, fs.statSync(p).mtimeMs);
    }
  };
  try {
    walk(path.dirname(IDE));
    newest = Math.max(newest, fs.statSync(path.join(HERE, '..', 'package.json')).mtimeMs);
  } catch {}
  stampCache = { at: Date.now(), v: String(newest) };
  return stampCache.v;
}
const UI = path.join(HERE, '..', 'public', 'js');
const NAME = 'java-ide';

const tilde = (p) => (p === '~' ? os.homedir() : String(p).startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : String(p));
const isDir = (d) => {
  try {
    return fs.statSync(d).isDirectory();
  } catch {
    return false;
  }
};
const within = (dir, p) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
const httpError = (status, message) => Object.assign(new Error(message), { status });
/** What kind of project a folder is (for the folder lists). */
function kindOf(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  return {
    git: names.includes('.git'),
    build: names.includes('pom.xml') ? 'maven' : names.some((n) => /^(build|settings)\.gradle(\.kts)?$/.test(n)) ? 'gradle' : null,
    atf: names.includes('.atf'),
  };
}

// The instances, shared by the routes and the app (atf-web calls both with its `atf`).
let core = null;
const coreOf = (atf) => (core ??= makeCore(atf));

export default function routes(atf) {
  const { instances, open, stop, forget, view, recent, isDirOk, folder, subRepos } = coreOf(atf);
  /** The ATF project whose folder holds `dir` (a repository's clone), with its plans; or null. */
  const atfProjectOf = (dir) => {
    if (!dir || !path.isAbsolute(dir) || !isDirOk(dir)) return null;
    const real = fs.realpathSync(dir);
    const p = atf.projects().filter((x) => within(x.dir, real) || within(fs.realpathSync(x.dir), real)).sort((a, b) => b.dir.length - a.dir.length)[0];
    if (!p) return null;
    let plans = [];
    try { plans = atf.plans(p.root); } catch {}
    return { root: p.root, dir: p.dir, repo: real, plans };
  };
  /** Where the servers to clone from are read: the remotes of the repositories known here. */
  const clonesFrom = () => [...new Set([...[...instances.values()].map((x) => x.dir), ...recent().filter(isDirOk), ...atf.projects().flatMap((p) => [p.dir, ...subRepos(p.dir).map((r) => r.dir)])])].filter((d) => fs.existsSync(path.join(d, '.git')));
  return {
    // a project from GitLab or GitHub (../server/clone.js): cloned here, then opened as any folder
    'GET clone-accounts': () => Clone.accounts(clonesFrom()),
    'GET clone-projects': (q) => Clone.projects(clonesFrom(), String(q.host || ''), String(q.q || '')),
    'GET clone-status': (q) => Clone.status(q.id),
    'POST clone': (_q, b) => Clone.start(b || {}),
    'POST clone-cancel': (_q, b) => Clone.cancel(b?.id),
    'GET instances': () => ({ instances: [...instances.values()].map(view) }),
    'POST open': async (_q, b) => view(await open(folder(b?.dir))),
    'POST stop': (_q, b) => {
      const x = instances.get(String(b?.id));
      if (x) stop(x);
      if (x && b?.forget) forget(x);
      return { ok: true };
    },
    'GET log': (q) => ({ lines: instances.get(q.id)?.lines ?? [] }),
    /**
     * Where to open a file of a project: the git repository holding it (in a task directory:
     * that task's worktree), else the project folder. → {dir, rel}
     */
    'GET home': (q) => {
      const { dir: pdir } = atf.project(q.root); // a known project only
      const file = path.resolve(pdir, String(q.file || ''));
      if (!within(pdir, file)) throw httpError(400, 'not in the project');
      let d = path.dirname(file);
      for (; within(pdir, d) && d !== pdir; d = path.dirname(d)) if (fs.existsSync(path.join(d, '.git'))) break;
      return { dir: d, rel: path.relative(d, file) };
    },
    /** What to offer in the folder picker: ATF's projects, task directories, recent folders. */
    'GET places': () => {
      const projects = [];
      const tasks = [];
      for (const p of atf.projects()) {
        projects.push({ dir: p.dir, name: p.name, ...kindOf(p.dir), repos: subRepos(p.dir) });
        let plans = [];
        try {
          plans = atf.plans(p.root);
        } catch {}
        for (const pl of plans) {
          if (['completed', 'cancelled', 'abandoned'].includes(pl.status)) continue;
          for (const id of pl.order || []) {
            const t = pl.tasks[id];
            if (!t?.workspace?.name) continue;
            const dir = path.join(p.dir, t.workspace.name);
            if (!isDirOk(dir)) continue;
            tasks.push({ dir, name: t.workspace.name, plan: pl.title, planId: pl.id, root: p.root, task: id, title: t.title, status: t.status, branch: t.workspace.branch ?? null, repos: subRepos(dir) });
          }
        }
      }
      return { home: os.homedir(), projects, tasks, recent: recent().filter(isDirOk).map((dir) => ({ dir, name: path.basename(dir), ...kindOf(dir) })) };
    },
    /** A folder's sub-folders, for browsing to any folder on disk. */
    'GET folders': (q) => {
      const dir = path.resolve(tilde(q.path || '~'));
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (e) {
        throw httpError(400, e.message);
      }
      const dirs = entries
        .filter((e) => !e.name.startsWith('.') && (e.isDirectory() || (e.isSymbolicLink() && isDirOk(path.join(dir, e.name)))))
        .map((e) => ({ name: e.name, dir: path.join(dir, e.name), ...kindOf(path.join(dir, e.name)) }))
        .sort((a, b) => a.name.localeCompare(b.name));
      return { dir, parent: path.dirname(dir), dirs, ...kindOf(dir) };
    },
    /**
     * ATF around a repository (its main clone): the ATF project holding it, and its open plans
     * with their tasks, for "new worktree as an ATF task directory". Outside any project, or
     * with no open plan: no plans, and why.
     */
    'GET atf-context': (q) => {
      const ctx = atfProjectOf(String(q.dir || ''));
      if (!ctx) return { plans: [], reason: 'This repository is not in an ATF project folder: a plain git worktree only.' };
      const plans = [];
      const dirs = {}; // a task directory's worktrees → "T3"
      for (const pl of ctx.plans) {
        if (['completed', 'cancelled', 'abandoned'].includes(pl.status)) continue;
        const tasks = [];
        for (const id of pl.order || []) {
          const t = pl.tasks[id];
          if (!t) continue;
          const dir = t.workspace?.name ? path.join(ctx.dir, t.workspace.name) : null;
          if (dir) for (const r of t.workspace.repos || []) dirs[path.join(dir, r.name)] = `${id} · ${pl.title}`;
          if (['done', 'cancelled', 'failed'].includes(t.status)) continue;
          tasks.push({ id, title: t.title, status: t.status, dir });
        }
        plans.push({ key: pl.id, title: pl.title, tasks });
      }
      return { project: ctx.dir, plans, dirs, reason: plans.length ? null : `No open plan in the ATF project ${path.basename(ctx.dir)}: a plain git worktree only.` };
    },
    /**
     * A task directory for a task (an existing one, or a new task with `title`): `atf add`,
     * then `atf workspace <task> --repo <the clone> [--branch] [--base]`, as the human.
     */
    'POST atf-worktree': async (_q, b) => {
      const ctx = atfProjectOf(String(b?.repo || ''));
      if (!ctx) throw httpError(400, 'not in an ATF project');
      const plan = ctx.plans.find((p) => p.id === b.plan);
      if (!plan) throw httpError(400, `no plan ${b.plan} in ${ctx.dir}`);
      let task = b.task ? String(b.task) : null;
      if (task && !plan.tasks[task]) throw httpError(400, `no task ${task} in ${plan.title}`);
      if (!task) {
        const title = String(b.title || '').trim();
        if (!title) throw httpError(400, 'a title for the new task is needed');
        const r = await atf.cli(ctx.root, ['add', title], { plan: plan.id });
        task = r.task?.id;
        if (!task) throw httpError(500, 'atf add gave no task id');
      }
      const args = ['workspace', task, '--repo', ctx.repo];
      if (b.branch) args.push('--branch', String(b.branch));
      if (b.base) args.push('--base', String(b.base));
      const r = await atf.cli(ctx.root, args, { plan: plan.id });
      const name = (r.made || []).map((m) => m.name)[0] || r.record?.repos?.[0]?.name || path.basename(ctx.repo);
      return { task, dir: r.dir, repoDir: r.dir ? path.join(r.dir, name) : null, branch: r.record?.branch ?? null };
    },
    /** Classes and members of the running IDEs, for atf-web's search (⌘K). */
    'GET symbols': async (q) => {
      const out = [];
      for (const x of instances.values()) {
        if (x.state !== 'running') continue;
        try {
          const r = await fetch(`http://127.0.0.1:${x.port}/api/index/workspace-symbols?q=${encodeURIComponent(q.q || '')}&limit=15`, { headers: { 'X-IDE': '1', 'x-ide-token': x.token } });
          for (const s of await r.json()) out.push({ ...s, id: x.id, dir: x.dir, ide: x.name });
        } catch {}
      }
      return { symbols: out.slice(0, 30) };
    },
  };
}

function makeCore(atf) {
  const instances = new Map(); // id → {id, dir, name, token, proc, port, state, error, started, used, sockets, lines}
  const idOf = (dir) => crypto.createHash('sha1').update(dir).digest('hex').slice(0, 12);
  const recentFile = path.join(atf.stateDir(), 'recent.json');
  // the open IDEs (their folders), kept across restarts of atf-web: they start again when shown
  const openFile = path.join(atf.stateDir(), 'open.json');
  const saveOpen = () => {
    try {
      fs.writeFileSync(openFile, JSON.stringify([...instances.values()].map((x) => x.dir)));
    } catch {}
  };
  const blank = (dir) => ({ id: idOf(dir), dir, name: path.basename(dir) || dir, state: 'stopped', error: null, started: null, used: 0, sockets: 0, lines: [], proxy: null });
  const recent = () => {
    try {
      return JSON.parse(fs.readFileSync(recentFile, 'utf8')).filter((d) => typeof d === 'string');
    } catch {
      return [];
    }
  };
  const remember = (dir) => {
    try {
      fs.writeFileSync(recentFile, JSON.stringify([dir, ...recent().filter((d) => d !== dir)].slice(0, 20)));
    } catch {}
  };
  const settings = async () => {
    const s = (await atf.settings()) || {};
    return { lsp: s.lsp !== false, idle: Number(s.idle_minutes ?? 30), max: Math.max(1, Number(s.max_running ?? 4)) };
  };
  const view = (x) => ({ id: x.id, dir: x.dir, name: x.name, state: x.state, error: x.error, started: x.started, used: x.used, sockets: x.sockets, url: `/app/${NAME}/i/${x.id}/` });

  /** Starts the IDE of an instance (again); resolves when it listens. */
  function start(x, { lsp }) {
    if (x.state === 'running' || x.state === 'starting') return x.ready;
    x.token = crypto.randomBytes(24).toString('base64url');
    x.state = 'starting';
    x.error = null;
    x.port = null;
    x.started = Date.now();
    x.used = Date.now();
    x.stamp = codeStamp();
    const env = { ...process.env, IDE_TOKEN: x.token, IDE_FIXED_ROOT: '1' };
    delete env.PORT;
    const args = [x.dir, '--port', '0', '--fixed-root', ...(lsp ? [] : ['--no-lsp'])];
    const proc = fork(IDE, args, { cwd: x.dir, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    x.proc = proc;
    const keep = (buf) => {
      for (const l of String(buf).split('\n')) if (l.trim()) x.lines.push(l);
      if (x.lines.length > 400) x.lines.splice(0, x.lines.length - 400);
    };
    proc.stdout.on('data', keep);
    proc.stderr.on('data', keep);
    x.ready = new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        x.error = 'did not start in 30 s';
        reject(httpError(504, `IDE for ${x.dir}: ${x.error}`));
      }, 30_000);
      proc.on('message', (m) => {
        if (m?.type !== 'listening') return;
        clearTimeout(t);
        x.port = m.port;
        x.state = 'running';
        atf.log(`java-ide: ${x.dir} on 127.0.0.1:${m.port} (pid ${proc.pid})`);
        resolve(x);
      });
      proc.on('exit', (code, sig) => {
        clearTimeout(t);
        if (x.proc !== proc) return;
        x.state = 'stopped';
        x.port = null;
        x.proc = null;
        if (code && !x.stopping) x.error = `ended with ${code}: ${x.lines.slice(-3).join(' · ')}`;
        x.stopping = false;
        atf.log(`java-ide: ${x.dir} ended (${sig || code})`);
        reject(httpError(502, `IDE for ${x.dir} ended: ${x.error || sig || code}`));
      });
    });
    x.ready.catch(() => {});
    return x.ready;
  }
  function stop(x) {
    if (!x.proc) return;
    x.stopping = true;
    x.proc.kill('SIGTERM');
  }
  /** At most `max` running: stop those used longest ago (none with an open page). */
  function makeRoom(max, keep) {
    const running = [...instances.values()].filter((x) => x.proc && x !== keep).sort((a, b) => a.used - b.used);
    while (running.length >= max) {
      const x = running.find((y) => !y.sockets) || running[0];
      running.splice(running.indexOf(x), 1);
      atf.log(`java-ide: stopping ${x.dir} (more than ${max} running)`);
      stop(x);
    }
  }
  /** The instance of a folder, started if it does not run. */
  async function open(dir) {
    const s = await settings();
    const id = idOf(dir);
    let x = instances.get(id);
    if (!x) {
      instances.set(id, (x = blank(dir)));
      saveOpen();
    }
    if (!x.proc) makeRoom(s.max, x);
    x.proxy ??= atf.proxy({ port: () => x.port, headers: { 'x-ide-token': () => x.token }, onUse: () => (x.used = Date.now()) });
    await start(x, s);
    remember(dir);
    return x;
  }

  // unused IDEs (no page has its WebSocket open) stop after a while
  const reaper = setInterval(async () => {
    const { idle } = await settings().catch(() => ({ idle: 30 }));
    if (!idle) return;
    for (const x of instances.values()) if (x.proc && !x.sockets && Date.now() - x.used > idle * 60_000) {
      atf.log(`java-ide: stopping ${x.dir} (unused for ${idle} min)`);
      stop(x);
    }
  }, 60_000);
  reaper.unref();
  const stopAll = () => {
    for (const x of instances.values()) if (x.proc) x.proc.kill('SIGTERM');
    Clone.stopAll();
  };
  process.once('exit', stopAll);

  /** A folder from the page: absolute (or ~), existing. Any folder: the IDE edits in place. */
  const folder = (d) => {
    const dir = path.resolve(tilde(String(d || '').trim()));
    if (!d || !isDir(dir)) throw httpError(400, `not a folder: ${d}`);
    return fs.realpathSync(dir);
  };

  /** A known instance, started again if it stopped (idle, or too many running); null: unknown. */
  async function instanceOf(id, { page = false } = {}) {
    const x = instances.get(id);
    if (!x) return null;
    // the page loads while its server runs code older than what is on disk: restart it first
    if (page && x.proc && x.state === 'running' && x.stamp !== codeStamp()) {
      atf.log(`java-ide: ${x.dir}: its code changed since it started; restarting it`);
      const proc = x.proc;
      await new Promise((resolve) => {
        const t = setTimeout(() => (proc.kill('SIGKILL'), resolve()), 8000);
        proc.once('exit', () => (clearTimeout(t), resolve()));
        stop(x);
      });
    }
    if (x.state !== 'running') await open(x.dir);
    return x;
  }
  try {
    for (const dir of JSON.parse(fs.readFileSync(openFile, 'utf8'))) if (typeof dir === 'string' && isDir(dir)) instances.set(idOf(dir), blank(dir));
  } catch {}
  const forget = (x) => (instances.delete(x.id), saveOpen());
  return { instances, open, stop, forget, view, recent, isDirOk: isDir, folder, subRepos, instanceOf };

  /** Git repositories one level down (a project folder holding several, a task directory's worktrees). */
  function subRepos(dir) {
    try {
      return fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.') && fs.existsSync(path.join(dir, e.name, '.git')))
        .map((e) => ({ dir: path.join(dir, e.name), name: e.name, ...kindOf(path.join(dir, e.name)) }));
    } catch {
      return [];
    }
  }

}

/**
 * The IDEs themselves, under /app/java-ide/i/<id>/: each request (and WebSocket) to its
 * running instance, through atf-web's proxy with the instance's token.
 */
export function app(atf) {
  return {
    async request(req, res, rest) {
      const ui = /^\/ui\/(clone|api|util)\.js(\?.*)?$/.exec(rest);
      if (ui) return void res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache' }).end(fs.readFileSync(path.join(UI, `${ui[1]}.js`)));
      const m = /^\/i\/([0-9a-f]{12})(\/.*)?$/.exec(rest);
      if (!m) return void res.writeHead(404, { 'Content-Type': 'text/plain' }).end('no such IDE\n');
      if (!m[2]) return void res.writeHead(302, { Location: `/app/${NAME}/i/${m[1]}/` }).end();
      // the page itself (not its files or API calls): a stale server restarts first
      const x = await coreOf(atf).instanceOf(m[1], { page: req.method === 'GET' && (m[2] === '/' || m[2].startsWith('/?') || m[2] === '/index.html') });
      if (!x) return void res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('This IDE is not open any more: open its folder again in the IDE workspace.\n');
      x.proxy.request(req, res, m[2]);
    },
    async upgrade(req, socket, head, rest) {
      const m = /^\/i\/([0-9a-f]{12})(\/.*)$/.exec(rest);
      const x = m && (await coreOf(atf).instanceOf(m[1]));
      if (!x) return socket.destroy();
      x.sockets++;
      socket.once('close', () => (x.sockets = Math.max(0, x.sockets - 1), (x.used = Date.now())));
      x.proxy.upgrade(req, socket, head, m[2]);
    },
  };
}
