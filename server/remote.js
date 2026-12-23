// Attaching the debugger to programs the IDE did not start: a JVM at a host and port, or the
// pods of a workload in a cluster (server/kube.js forwards their debug port to this machine).
// Attaching changes nothing there; the debug option is turned on and off apart from it
// (server/kube-debug.js).
//
// A configuration, kept in the browser with the run configurations:
//   {kind: 'remote', name, host, port, suspend}
//   {kind: 'pod', name, context, namespace, workload: {kind, name}, container?, port, pods: 'all' | 'one', suspend}
// suspend: 'thread' (default: only the thread at a breakpoint stops) or 'all'.

import fs from 'node:fs';
import path from 'node:path';
import { mainClasses } from './run.js';
import { readPom } from './maven.js';
import { fit, imageTag } from './kube.js';

const bad = (message, status = 400) => Object.assign(new Error(message), { status });
const MAX_PODS = 10;

export function remoteConfig(c = {}) {
  const port = Number(c.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw bad('which debug port? (e.g. 5005)');
  const out = { kind: c.kind, name: String(c.name || 'Remote').slice(0, 200), port, suspend: c.suspend === 'all' ? 'all' : 'thread' };
  if (c.kind === 'remote') {
    const host = String(c.host || 'localhost').trim().replace(/^\[(.*)\]$/, '$1');
    if (!/^[\w.:-]{1,253}$/.test(host) || host.startsWith('-')) throw bad('which host? (a name or an address)');
    return { ...out, host };
  }
  if (c.kind !== 'pod') throw bad('a remote JVM or a pod');
  if (!c.context || !c.namespace || !c.workload?.name) throw bad('which context, namespace and workload?');
  return { ...out, context: String(c.context), namespace: String(c.namespace), workload: { kind: String(c.workload.kind || 'deployment'), name: String(c.workload.name) }, container: c.container ? String(c.container) : null, pods: c.pods === 'one' ? 'one' : 'all' };
}

/** spring.application.name in a module's resources (a plain value; `${…}` is skipped). */
function springName(dir) {
  for (const f of ['application.yml', 'application.yaml', 'bootstrap.yml', 'application.properties', 'bootstrap.properties']) {
    let text; try { text = fs.readFileSync(path.join(dir, 'src/main/resources', f), 'utf8'); } catch { continue; }
    const m = /^\s*spring\.application\.name\s*[:=]\s*(.+)$/m.exec(text) || /^spring:\s*\n(?:[ \t]+.*\n|\s*\n)*?[ \t]+application:\s*\n(?:[ \t]+.*\n|\s*\n)*?[ \t]+name:\s*(.+)$/m.exec(text);
    const v = m?.[1].replace(/\s+#.*$/, '').trim().replace(/^["']|["']$/g, '');
    if (v && !v.includes('${')) return v;
  }
  return null;
}
/** What the project calls itself: [{name, what}], the applications' modules first. */
export function projectNames(root) {
  const out = [];
  const add = (name, what) => { if (name && !out.some((x) => x.name === name)) out.push({ name, what }); };
  const dirs = [...new Set([...mainClasses(root).map((m) => path.resolve(root, m.module || '.')), root])];
  for (const d of dirs) {
    add(springName(d), 'spring.application.name');
    let pom = null; try { pom = readPom(fs.readFileSync(path.join(d, 'pom.xml'), 'utf8')); } catch { /* no Maven */ }
    add(pom?.artifactId, 'artifact id');
    for (const f of ['settings.gradle', 'settings.gradle.kts']) {
      try { add(/rootProject\.name\s*=\s*["']([^"']+)["']/.exec(fs.readFileSync(path.join(d, f), 'utf8'))?.[1], 'Gradle name'); } catch { /* none */ }
    }
    add(path.basename(d), 'folder');
  }
  return out;
}
/** Workloads with how they fit the project, the best first. */
export function propose(workloads, names) {
  return workloads.map((w) => ({ ...w, ...fit(w, names) })).sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
}
/** Whether an image was built from a commit: its tag holds the commit's hash (7 characters at least). */
export function sameCommit(image, head) {
  const m = imageTag(image).toLowerCase().match(/[0-9a-f]{7,40}/g) || [];
  if (!head || !m.length) return null;
  const hashes = m.filter((x) => /[a-f]/.test(x) && /\d/.test(x)); // digits alone may be a date or a build number
  if (!hashes.length) return null;
  return hashes.some((x) => head.toLowerCase().startsWith(x));
}

let n = 0;
/**
 * Attaches: {sessions: [meta], problems: [text]}. A pod without the port answers in the session
 * (it ends with why).
 */
export async function attach(config, { debug, kube, javaHome }) {
  const c = remoteConfig(config);
  const id = () => `remote-${Date.now().toString(36)}-${++n}`;
  if (c.kind === 'remote') {
    const where = `${c.host}:${c.port}`;
    return { sessions: [debug.start({ id: id(), label: c.name, host: c.host, port: c.port, javaHome, timeout: 8000, suspend: c.suspend, remote: { where } })], problems: [] };
  }
  const w = await kube.workload(c.context, c.namespace, c.workload.kind, c.workload.name);
  let pods = (await kube.pods(c.context, c.namespace, w.selector)).filter((p) => p.running && !p.terminating);
  if (!pods.length) throw bad(`${c.workload.name} has no running pod in ${c.namespace}`, 409);
  // a ready one first: with one pod, the one that gets requests
  pods.sort((a, b) => b.ready - a.ready || a.name.localeCompare(b.name));
  const problems = [];
  // while the workload's pods are being replaced, those of before have no debug port
  const ready = pods.filter((p) => p.containers.some((k) => k.jdwp));
  if (ready.length && ready.length < pods.length) { problems.push(`${pods.length - ready.length} pod(s) run without debugging still: not attached`); pods = ready; }
  if (c.pods === 'one') pods = pods.slice(0, 1);
  else if (pods.length > MAX_PODS) { problems.push(`${pods.length} pods run: attached to the first ${MAX_PODS}`); pods = pods.slice(0, MAX_PODS); }
  const sessions = [];
  await Promise.all(pods.map(async (p) => {
    let f = null;
    try {
      f = await kube.forward(c.context, c.namespace, p.name, c.port);
      sessions.push(debug.start({ id: id(), label: p.name, port: f.port, javaHome, timeout: 8000, suspend: c.suspend, remote: { where: `${c.namespace}/${p.name}`, context: c.context }, onEnd: f.stop }));
    } catch (e) { f?.stop(); problems.push(e.message); }
  }));
  if (!sessions.length) throw bad(problems.join('; ') || 'nothing to attach to', 502);
  return { sessions, problems };
}
