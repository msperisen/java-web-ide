// Running the project's applications: a Spring Boot application or any class with a `main`, as a
// run configuration ({name, mainClass, module, args, vmArgs, env, profiles}). Several can run at
// once, each with its own output.
//
// A run has two steps: Maven compiles the module (with the modules it needs: -pl <it> -am) and
// writes its classpath (dependency:build-classpath, the runtime scope), then `java -cp
// <module>/target/classes:<classpath> <mainClass>` runs it in the module's folder. With Gradle,
// the IDE's init script's task `ideClasspath` builds the project and prints its runtime classpath
// (its classes and resources first). With Debug the JVM waits for the debugger
// (server/debug.js), which attaches, sets the breakpoints and lets it go.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findMaven, reactorOf, moduleOf, splitArgs, optionArgs, shellLine, toolFor } from './maven.js';
import { findGradle, gradleRootOf, gradleProjectOf, INIT_SCRIPT } from './gradle.js';
import { freePort, jdwpArg, javaBin } from './debug.js';

const MAX_LINES = 20000;
const MAX_RUNS = 20; // finished ones are dropped beyond this
const CP_FILE = 'target/ide-classpath.txt';

/**
 * The classes that can run, in src/main of every module: [{className, simpleName, path, module,
 * spring}] (a `static void main` or `static main` in Java or Groovy, or @SpringBootApplication).
 */
export function mainClasses(root, { max = 4000 } = {}) {
  const out = [];
  let seen = 0;
  const walk = (dir, depth) => {
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (seen > max) return;
      const f = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === 'target' || e.name === 'build' || e.name === 'test') continue;
        if (depth < 14) walk(f, depth + 1);
      } else if (/\.(java|groovy)$/.test(e.name) && /[/\\]src[/\\]main[/\\]/.test(f)) {
        seen++;
        let text; try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
        const spring = /@SpringBootApplication\b/.test(text);
        if (!spring && !/\bstatic\s+(?:public\s+)?(?:void\s+|def\s+)?main\s*\(/.test(text)) continue;
        const pkg = /^\s*package\s+([\w.]+)/m.exec(text)?.[1];
        const simpleName = e.name.replace(/\.(java|groovy)$/, '');
        const module = moduleOf(root, f);
        out.push({ className: pkg ? `${pkg}.${simpleName}` : simpleName, simpleName, path: path.relative(root, f), module: module ? path.relative(root, module) || '.' : null, spring });
      }
    }
  };
  walk(root, 0);
  return out.sort((a, b) => (b.spring - a.spring) || a.simpleName.localeCompare(b.simpleName));
}
/** `A=1 B="two words"` → {A: '1', B: 'two words'}. */
export function parseEnv(s) {
  const env = {};
  for (const w of splitArgs(s)) { const i = w.indexOf('='); if (i > 0) env[w.slice(0, i)] = w.slice(i + 1); }
  return env;
}
/** A configuration from a page, checked. */
export function normalizeConfig(c = {}) {
  const mainClass = String(c.mainClass || '').trim();
  if (!/^[\w$]+(\.[\w$]+)*$/.test(mainClass)) throw Object.assign(new Error('which class to run? (its full name, e.g. com.acme.App)'), { status: 400 });
  return {
    name: String(c.name || mainClass.split('.').pop()).slice(0, 200), mainClass, module: c.module ? String(c.module) : null,
    args: String(c.args || ''), vmArgs: String(c.vmArgs || ''), env: String(c.env || ''), profiles: String(c.profiles || '').trim(),
  };
}

export class Runner {
  /** `send(ev)`: to the pages. `settings()`: the Build settings. `debugger`: server/debug.js's. */
  constructor({ root, send, settings = () => ({}), debugger: dbg }) {
    this.root = root;
    this.send = send;
    this.settings = settings;
    this.dbg = dbg;
    this.runs = new Map(); // id -> run
  }
  meta(r) {
    return { id: r.id, name: r.name, config: r.config, debug: r.debug, status: r.status, phase: r.phase, started: r.started, ended: r.ended || null, code: r.code ?? null, line: r.line || null, lineCount: r.lines.length };
  }
  state() { return { runs: [...this.runs.values()].map((r) => this.meta(r)) }; }
  output(id) {
    const r = this.runs.get(id);
    if (!r) throw Object.assign(new Error('no such run'), { status: 404 });
    return { id, lines: r.lines.slice(-5000), firstLine: Math.max(0, r.lines.length - 5000) };
  }
  /** The project folder of a main class found under src/main, or null. */
  projectOfMain(mainClass) {
    const m = mainClasses(this.root).find((x) => x.className === mainClass);
    return m?.module ? path.resolve(this.root, m.module) : null;
  }
  /** Where the module is and which Maven (or Gradle) builds it. */
  where(config) {
    const s = this.settings() || {};
    const mod = path.resolve(this.root, config.module || '.');
    if (mod !== this.root && !mod.startsWith(this.root + path.sep)) throw Object.assign(new Error('the module is outside the project'), { status: 400 });
    const javaHome = s.javaHome ? s.javaHome.replace(/^~(?=\/|$)/, os.homedir()) : '';
    const tool = toolFor(this.root, mod);
    if (tool === 'gradle') {
      // a configuration made before (or by hand) with the build's folder as its module: the main class's project
      const own = this.projectOfMain(config.mainClass);
      const reactor = gradleRootOf(this.root, mod);
      if (own && own !== mod && own.startsWith(mod + path.sep)) return this.where({ ...config, module: path.relative(this.root, own) });
      const g = findGradle(reactor, s.gradle);
      if (g.problem) throw Object.assign(new Error(g.problem), { status: 400 });
      return { s, mod, reactor, tool, mvn: g, javaHome };
    }
    const reactor = reactorOf(this.root, mod);
    if (!reactor) throw Object.assign(new Error('no pom.xml or build.gradle: applications are built with Maven or Gradle'), { status: 400 });
    const mvn = findMaven(reactor, s.maven);
    if (mvn.problem) throw Object.assign(new Error(mvn.problem), { status: 400 });
    return { s, mod, reactor, tool: 'maven', mvn, javaHome };
  }
  /**
   * Gradle: builds the project and reads its runtime classpath (`IDE-CLASSPATH=…`); null when the
   * build failed. Gradle runs in the project's folder and finds its build and project itself (as
   * in a terminal there: a top-level build, an included one, a build of its own); the init script
   * gives only that project the task.
   */
  async gradleClasspath(r, w, env, options) {
    const args = ['--console=plain', '-I', INIT_SCRIPT, ...splitArgs(w.s.gradleArgs), ...(options.offline ? ['--offline'] : []), `-PideClasspathFor=${w.mod}`, 'ideClasspath'];
    // the build's wrapper, also when Gradle runs in one of its projects
    const cmd = w.mvn.cmd;
    this.out(r, `[ide] ${shellLine([...cmd, ...args], w.mod, w.javaHome)}`);
    let cp = null;
    let notFound = false;
    const code = await this.exec(r, [...cmd, ...args], { cwd: w.mod, env, take: (l) => { const m = /^IDE-CLASSPATH=(.*)$/.exec(l); if (m) { cp = m[1]; return true; } if (/Task 'ideClasspath' not found|Cannot locate tasks that match 'ideClasspath'/.test(l)) notFound = true; return false; } });
    if (notFound) this.out(r, `[ide] ${path.relative(this.root, w.mod) || 'this folder'} is not a Java or Groovy project of a Gradle build (no java plugin there): set the configuration's module to the project's folder (Edit Configurations…)`);
    return code === 0 && cp !== null ? cp.split(path.delimiter).filter(Boolean) : null;
  }
  async start(config, { debug = false, options = {} } = {}) {
    config = normalizeConfig(config);
    const w = this.where(config);
    // the same configuration again: the earlier run stops first
    for (const r of this.runs.values()) if (r.name === config.name && r.status === 'running') await this.stop(r.id);
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
    const r = { id, name: config.name, config, debug, status: 'running', phase: 'build', started: Date.now(), lines: [], proc: null };
    this.runs.set(id, r);
    this.trim();
    this.send({ kind: 'start', run: this.meta(r) });
    // 1. compile, and the classpath
    const env = { ...process.env };
    if (w.javaHome) { env.JAVA_HOME = w.javaHome; env.PATH = `${path.join(w.javaHome, 'bin')}${path.delimiter}${env.PATH}`; }
    let classpath;
    if (w.tool === 'gradle') {
      classpath = await this.gradleClasspath(r, w, env, options);
      if (r.status !== 'running') return this.meta(r);
      if (r.stopping) return this.finish(r, 143, 'stopped');
      if (!classpath) return this.finish(r, 1, 'the build failed: the application did not start');
    } else {
      const modRel = path.relative(w.reactor, w.mod);
      const mvnArgs = ['-B', '-ntp', ...splitArgs(w.s.args), ...optionArgs(options, 'run'), 'compile', 'dependency:build-classpath', `-Dmdep.outputFile=${CP_FILE}`, '-Dmdep.includeScope=runtime', ...(modRel ? ['-pl', modRel, '-am'] : [])];
      const cpFile = path.join(w.mod, CP_FILE);
      try { fs.rmSync(cpFile, { force: true }); } catch { /* */ }
      this.out(r, `[ide] ${shellLine([...w.mvn.cmd, ...mvnArgs], w.reactor, w.javaHome)}`);
      const code = await this.exec(r, [...w.mvn.cmd, ...mvnArgs], { cwd: w.reactor, env, quiet: /^\[INFO\] (Download|---|\s*$)/ });
      if (r.status !== 'running') return this.meta(r);
      if (r.stopping) return this.finish(r, code, 'stopped');
      if (code !== 0 || !fs.existsSync(cpFile)) return this.finish(r, code || 1, 'the build failed: the application did not start');
      classpath = [path.join(w.mod, 'target', 'classes'), ...fs.readFileSync(cpFile, 'utf8').trim().split(path.delimiter).filter(Boolean)];
    }
    // 2. run it
    const cp = classpath.join(path.delimiter);
    const port = debug ? await freePort() : null;
    const vm = [...(port ? [jdwpArg(port)] : []), ...splitArgs(config.vmArgs), ...(config.profiles ? [`-Dspring.profiles.active=${config.profiles}`] : [])];
    const cmd = [javaBin(w.javaHome), ...vm, '-cp', cp, config.mainClass, ...splitArgs(config.args)];
    r.phase = 'run';
    r.line = shellLine([cmd[0], ...vm, '-cp', '<classpath>', config.mainClass, ...splitArgs(config.args)], w.mod, '');
    this.send({ kind: 'status', run: this.meta(r) });
    this.out(r, `[ide] ${r.line}`);
    if (port) this.dbg.start({ id: r.id, label: config.name, port, javaHome: w.javaHome, timeout: 30000 });
    const exit = await this.exec(r, cmd, { cwd: w.mod, env: { ...env, ...parseEnv(config.env) } });
    return this.finish(r, exit, r.stopping ? 'stopped' : `exited with code ${exit}`);
  }
  /** Runs a process of the run; resolves with its exit code. */
  exec(r, cmd, { cwd, env, quiet = null, take = null }) {
    return new Promise((resolve) => {
      let proc;
      try { proc = spawn(cmd[0], cmd.slice(1), { cwd, env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { this.out(r, `[ide] ${e.message}`); return resolve(-1); }
      r.proc = proc;
      let partial = '';
      const onData = (d) => {
        const parts = (partial + d.toString('utf8')).split(/\r?\n/);
        partial = parts.pop();
        for (const l of parts) if ((!quiet || !quiet.test(l)) && !take?.(l)) this.out(r, l);
      };
      proc.stdout.on('data', onData);
      proc.stderr.on('data', onData);
      proc.on('error', (e) => this.out(r, `[ide] ${e.message}`));
      proc.on('close', (code, signal) => { if (partial && !take?.(partial)) this.out(r, partial); r.proc = null; this.flush(r); resolve(code ?? (signal ? 143 : -1)); });
    });
  }
  out(r, l) {
    if (r.lines.length >= MAX_LINES) { r.lines.splice(0, 2000); r.dropped = (r.dropped || 0) + 2000; }
    r.lines.push(l);
    (r.pending ||= []).push(l);
    if (!r.timer) r.timer = setTimeout(() => this.flush(r), 200);
  }
  flush(r) {
    clearTimeout(r.timer);
    r.timer = null;
    if (r.pending?.length) { this.send({ kind: 'out', id: r.id, lines: r.pending }); r.pending = []; }
  }
  finish(r, code, note) {
    if (r.status !== 'running') return this.meta(r);
    if (note) this.out(r, `[ide] ${note}`);
    this.flush(r);
    r.code = code;
    r.ended = Date.now();
    r.status = r.stopping ? 'stopped' : code === 0 ? 'exited' : 'failed';
    this.dbg.stop(r.id);
    this.send({ kind: 'end', run: this.meta(r) });
    return this.meta(r);
  }
  /** Stops a run: its process group (Maven, or the application), the debugger with it. */
  stop(id) {
    const r = this.runs.get(id);
    if (!r || r.status !== 'running') return Promise.resolve(false);
    r.stopping = true;
    this.dbg.stop(id);
    const p = r.proc;
    if (!p || p.exitCode !== null) { this.finish(r, 143, 'stopped'); return Promise.resolve(true); }
    return new Promise((resolve) => {
      const kill = (sig) => { try { process.platform === 'win32' ? p.kill(sig) : process.kill(-p.pid, sig); } catch { /* gone */ } };
      const t = setTimeout(() => kill('SIGKILL'), 5000);
      p.once('close', () => { clearTimeout(t); resolve(true); });
      kill('SIGTERM');
    });
  }
  remove(id) {
    const r = this.runs.get(id);
    if (r && r.status === 'running') throw Object.assign(new Error('stop it first'), { status: 409 });
    this.runs.delete(id);
    this.send({ kind: 'removed', id });
    return { removed: !!r };
  }
  trim() {
    const done = [...this.runs.values()].filter((r) => r.status !== 'running');
    while (this.runs.size > MAX_RUNS && done.length) this.runs.delete(done.shift().id);
  }
  stopAll() { for (const r of this.runs.values()) this.stop(r.id); }
}
