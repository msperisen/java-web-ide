// The debugger for the IDE: one session per debugged JVM (an application run with Debug, or the
// test JVM of a Maven run with Debug). A session starts the debug adapter (debugger/IdeDebugger.java,
// run from source by the JDK's `java`), which attaches to the JVM over JDWP. Requests go to it as
// JSON lines; its events (stopped, continued, breakpoints, terminated) go to the pages as `debug`
// messages.
//
// Breakpoints belong to the IDE, not to a session: every session gets all of them, and a change
// goes to every session at once. A file's breakpoints are given to the adapter by its package and
// file name (from the source), so they also hit in classes compiled from Groovy.
//
// A session may also be a JVM the IDE did not start (`remote`: Attach, server/remote.js): it is
// never terminated from here, only left; by default only the thread at a breakpoint stops there.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ADAPTER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'debugger', 'IdeDebugger.java');
/** What a page may ask a stopped (or running) program. */
export const DEBUG_COMMANDS = new Set(['continue', 'next', 'stepIn', 'stepOut', 'pause', 'threads', 'stack', 'scopes', 'variables', 'evaluate', 'setValue', 'text']);

/** A free TCP port on this machine (for the JVM's debug agent). */
export function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}
/** The JVM option that makes it wait for the debugger on `port`. */
export const jdwpArg = (port) => `-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:${port}`;
/** The `java` of a JDK: the Build setting's JAVA_HOME, else JAVA_HOME, else the PATH's. */
export function javaBin(javaHome = '') {
  const home = (javaHome || process.env.JAVA_HOME || '').replace(/^~(?=\/|$)/, os.homedir());
  const j = home && path.join(home, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
  return j && fs.existsSync(j) ? j : 'java';
}
/** A source file's package (its `package` line), for its breakpoints. */
export function packageOf(text) { return /^\s*package\s+([\w.]+)/m.exec(text)?.[1] || ''; }

export class Debugger {
  /**
   * `send(ev)`: to the pages. `resolve(location)`: the project file (relative path) of a frame
   * ({className, sourceName, sourcePath}) or null. `root`: the project.
   */
  constructor({ root, send, resolve }) {
    this.root = root;
    this.send = send;
    this.resolve = resolve;
    this.sessions = new Map(); // id -> Session
    this.breakpoints = new Map(); // rel path -> [line]
  }
  state() {
    return { breakpoints: Object.fromEntries(this.breakpoints), sessions: [...this.sessions.values()].map((s) => s.meta()) };
  }
  /** A file's breakpoints (its lines, all of them): to every session. */
  async setBreakpoints(rel, lines) {
    lines = [...new Set(lines.map(Number).filter((n) => n > 0))].sort((a, b) => a - b);
    if (lines.length) this.breakpoints.set(rel, lines); else this.breakpoints.delete(rel);
    for (const s of this.sessions.values()) if (s.attached) s.sendBreakpoints(rel).catch(() => {});
    return { lines };
  }
  bpRequest(rel) {
    const abs = path.join(this.root, rel);
    let text = '';
    try { text = fs.readFileSync(abs, 'utf8'); } catch { /* gone */ }
    return { cmd: 'setBreakpoints', file: rel, pkg: packageOf(text), sourceName: path.basename(rel), lines: this.breakpoints.get(rel) || [] };
  }
  /**
   * A session for a JVM that waits for a debugger on `port` (suspend=y). It attaches (trying
   * until `timeout`: a test JVM starts only once Maven has compiled), sets the breakpoints and
   * lets the program go. `remote` ({where, context?}): a program the IDE did not start, at
   * `host`; `suspend`: 'thread' stops only the thread at a breakpoint, 'all' the whole program;
   * `onEnd()`: once, when the session is over.
   */
  start({ id, label, port, javaHome, timeout = 60000, host = '127.0.0.1', remote = null, suspend = 'all', onEnd = null }) {
    this.stop(id);
    const s = new Session(this, { id, label, port, javaHome, timeout, host, remote, suspend, onEnd });
    this.sessions.set(id, s);
    s.start();
    return s.meta();
  }
  stop(id, { terminate = false } = {}) {
    const s = this.sessions.get(id);
    if (s) s.close(terminate);
  }
  stopAll() { for (const s of this.sessions.values()) s.close(false); }
  async command(id, cmd, args = {}) {
    if (!DEBUG_COMMANDS.has(cmd)) throw Object.assign(new Error(`unknown debugger command ${cmd}`), { status: 400 });
    const s = this.sessions.get(id);
    if (!s || !s.attached) throw Object.assign(new Error('no such debug session (it ended?)'), { status: 404 });
    // a name that is no variable here (hover goes over every word): an answer, not a failure
    if (cmd === 'evaluate') return s.request({ ...args, cmd }).catch((e) => ({ error: e.message.replace(/^\w+Exception: /, '') }));
    const out = await s.request({ ...args, cmd }).catch((e) => { throw Object.assign(e, { message: e.message.replace(/^\w+Exception: /, '') }); });
    if (cmd === 'stack') for (const f of out.frames || []) f.path = this.resolve(f);
    return out;
  }
}

class Session {
  constructor(dbg, { id, label, port, javaHome, timeout, host, remote, suspend, onEnd }) {
    Object.assign(this, { dbg, id, label, port, javaHome, timeout, host, remote, suspend, onEnd });
    this.status = 'attaching'; // attaching, running, stopped, ended
    this.attached = false;
    this.pending = new Map();
    this.seq = 0;
    this.stoppedAt = null;
  }
  meta() { return { id: this.id, label: this.label, status: this.status, stoppedAt: this.stoppedAt, error: this.error || null, remote: this.remote, suspend: this.suspend }; }
  emit(ev) { this.dbg.send({ session: this.id, ...ev }); }
  start() {
    const java = javaBin(this.javaHome);
    try {
      this.proc = spawn(java, ['--add-modules', 'jdk.jdi', ADAPTER], { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) { return this.end(`the debugger did not start: ${e.message}`); }
    let partial = '';
    this.proc.stdout.on('data', (d) => {
      const parts = (partial + d.toString('utf8')).split('\n');
      partial = parts.pop();
      for (const l of parts) if (l.trim()) { try { this.onMessage(JSON.parse(l)); } catch { /* not ours */ } }
    });
    let err = '';
    this.proc.stderr.on('data', (d) => { err = (err + d.toString('utf8')).slice(-4000); });
    this.proc.on('error', (e) => this.end(`the debugger: ${e.message}`));
    this.proc.on('close', (code) => this.end(code && !this.closing ? `the debugger stopped (${code})${err ? ': ' + err.trim().split('\n').slice(-3).join(' ') : ''}` : null));
    this.emit({ kind: 'session', meta: this.meta() });
    this.attach();
  }
  async attach() {
    try {
      const r = await this.request({ cmd: 'attach', host: this.host, port: this.port, timeout: this.timeout, remote: !!this.remote, suspend: this.suspend }, this.timeout + 10000);
      this.attached = true;
      this.vm = r.vm;
      for (const rel of this.dbg.breakpoints.keys()) await this.sendBreakpoints(rel);
      // a program that runs already may have come to a breakpoint meanwhile
      if (this.status === 'attaching') this.status = 'running';
      this.emit({ kind: 'session', meta: this.meta() });
      await this.request({ cmd: 'resume' });
    } catch (e) {
      if (this.closing) return;
      this.end(this.remote ? `could not attach to ${this.label} (${this.remote.where}): ${e.message.replace(/^\w+Exception: /, '')}. Is its debug port on, and no other debugger attached? (a JVM takes one at a time)`
        : `could not attach to the program: ${e.message}`);
    }
  }
  async sendBreakpoints(rel) {
    const r = await this.request(this.dbg.bpRequest(rel));
    this.emit({ kind: 'breakpoints', path: rel, verified: r.verified || [] });
  }
  request(msg, timeout = 30000) {
    if (!this.proc || this.proc.exitCode !== null) return Promise.reject(new Error('the debugger is not running'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`the debugger did not answer ${msg.cmd}`)); }, timeout);
      this.pending.set(id, { resolve, reject, t });
      this.proc.stdin.write(JSON.stringify({ ...msg, id }) + '\n');
    });
  }
  onMessage(m) {
    if (m.id != null && this.pending.has(m.id)) {
      const p = this.pending.get(m.id);
      this.pending.delete(m.id);
      clearTimeout(p.t);
      if (m.error) p.reject(Object.assign(new Error(m.error), { status: 400 })); else { delete m.id; delete m.ok; p.resolve(m); }
      return;
    }
    if (!m.event) return;
    if (m.event === 'stopped') {
      const loc = m.location ? { ...m.location, path: this.dbg.resolve(m.location) } : null;
      this.status = 'stopped';
      this.stoppedAt = { reason: m.reason, threadId: m.threadId, threadName: m.threadName, location: loc };
      this.emit({ kind: 'stopped', ...this.stoppedAt });
    } else if (m.event === 'continued') {
      this.status = 'running';
      this.stoppedAt = null;
      this.emit({ kind: 'continued' });
    } else if (m.event === 'breakpoints') {
      this.emit({ kind: 'breakpoints', path: m.file, verified: m.verified });
    } else if (m.event === 'terminated') {
      if (this.remote && this.attached && !this.closing) this.error = `${this.label}: the program ended, or the connection to it was lost`;
      this.close(false);
    }
  }
  close(terminate) {
    if (this.closing) return;
    if (this.remote) terminate = false; // not ours to end
    this.closing = true;
    const p = this.proc;
    if (p && p.exitCode === null) {
      try { p.stdin.write(JSON.stringify({ id: 0, cmd: 'disconnect', terminate }) + '\n'); } catch { /* gone */ }
      setTimeout(() => { try { p.kill(); } catch { /* gone */ } }, 1500);
    }
    this.end(null);
  }
  end(error) {
    if (this.status === 'ended') return;
    this.status = 'ended';
    this.attached = false;
    this.stoppedAt = null;
    if (error) this.error = error;
    for (const p of this.pending.values()) { clearTimeout(p.t); p.reject(new Error('the debug session ended')); }
    this.pending.clear();
    this.emit({ kind: 'session', meta: this.meta() });
    if (this.dbg.sessions.get(this.id) === this) this.dbg.sessions.delete(this.id);
    if (this.proc && this.proc.exitCode === null && !this.closing) { this.closing = true; try { this.proc.kill(); } catch { /* gone */ } }
    // what the session needs (a port forward) goes a moment later: the debugger leaves first
    if (this.onEnd) setTimeout(this.onEnd, 1000);
  }
}
