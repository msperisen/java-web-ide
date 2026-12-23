// The cluster, for attaching the debugger to a pod: read with `kubectl` and the person's
// kubeconfig (its sign-in too). `kubectl port-forward` runs on 127.0.0.1 of this machine for as
// long as a debug session lasts. The one change made there, only when the person applies it, is a
// workload's debug option, on and off again (debugOption, planned in server/kube-debug.js).
//
// Every call names its context, and only contexts the person allowed for debugging are asked
// (settings `debug.contexts`): a kubeconfig may also hold clusters where nobody should attach a
// debugger. kubectl runs without a shell; names from the page are checked first.

import { spawn } from 'node:child_process';
import os from 'node:os';
import { mapsOf, optionsOf, notesOf, managerOf, planOn, planOff } from './kube-debug.js';

const bad = (message, status = 400) => Object.assign(new Error(message), { status });
const NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;
/** A Kubernetes name (namespace, workload, pod) from the page. */
export function kubeName(s, what) {
  s = String(s || '');
  if (!NAME.test(s)) throw bad(`which ${what}?`);
  return s;
}
/** A context's name: anything a kubeconfig may have, but no option for kubectl and one line. */
export function contextName(s) {
  s = String(s || '');
  if (!s || s.length > 300 || s.startsWith('-') || /[\r\n\0]/.test(s)) throw bad('which context?');
  return s;
}
export const KINDS = { deployment: 'Deployment', statefulset: 'StatefulSet' };

/** A label selector as kubectl's -l takes it. */
export function selectorText(sel = {}) {
  const out = Object.entries(sel.matchLabels || {}).map(([k, v]) => `${k}=${v}`);
  for (const e of sel.matchExpressions || []) {
    if (e.operator === 'Exists') out.push(e.key);
    else if (e.operator === 'DoesNotExist') out.push(`!${e.key}`);
    else out.push(`${e.key} ${e.operator === 'NotIn' ? 'notin' : 'in'} (${(e.values || []).join(',')})`);
  }
  return out.join(',');
}

/** The debug agent in a text of JVM options: {address, host, port, suspend} or null. */
export function jdwpIn(text) {
  const m = /(?:-agentlib:jdwp[=:]|-Xrunjdwp:)(\S*)/.exec(String(text || ''));
  if (!m) return null;
  const opts = Object.fromEntries(m[1].replace(/["']/g, '').split(',').map((x) => { const i = x.indexOf('='); return i < 0 ? [x, ''] : [x.slice(0, i), x.slice(i + 1)]; }));
  const a = /^(?:(.*):)?(\d+)$/.exec(opts.address || '');
  return { address: opts.address || '', host: a?.[1] || '', port: a ? Number(a[2]) : null, suspend: opts.suspend !== 'n', server: opts.server === 'y' };
}
/**
 * How a pod template's containers are set up for debugging: [{container, image, ports, jdwp:
 * {…jdwpIn, from} | null, unknown: [what could not be read], javaToolOptions: string | null
 * (null: not set, or not a plain value)}].
 */
export function debugSetup(spec = {}) {
  return (spec.containers || []).map((c) => {
    let jdwp = null;
    const unknown = [];
    let javaToolOptions = null;
    for (const e of c.env || []) {
      if (e.valueFrom) { if (/JAVA|JVM|JDK/i.test(e.name)) unknown.push(e.name); continue; }
      if (e.name === 'JAVA_TOOL_OPTIONS') javaToolOptions = e.value || '';
      const j = jdwpIn(e.value);
      if (j && !jdwp) jdwp = { ...j, from: e.name };
    }
    const cmd = jdwpIn([...(c.command || []), ...(c.args || [])].join(' '));
    if (cmd && !jdwp) jdwp = { ...cmd, from: 'its command' };
    for (const e of c.envFrom || []) unknown.push(e.configMapRef ? `config map ${e.configMapRef.name}` : e.secretRef ? `secret ${e.secretRef.name}` : 'envFrom');
    return { container: c.name, image: c.image || '', ports: (c.ports || []).map((p) => p.containerPort), jdwp, unknown: jdwp ? [] : unknown, javaToolOptions };
  });
}

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
/** An image's name without registry, folder, tag and digest: "reg.io/team/orders:1.2" → "orders". */
export const imageName = (image) => String(image || '').replace(/@.*$/, '').split('/').pop().replace(/:.*$/, '');
export const imageTag = (image) => /:([\w][\w.-]*)$/.exec(String(image || '').replace(/@.*$/, '').split('/').pop())?.[1] || '';
/**
 * How well a workload fits the project: {score, why}. `names`: the project's own ([{name, what}]:
 * artifact ids, spring.application.name, its folder). Equal names win over one within the other,
 * whole words only ("orders" in "shop-orders-api", not in "reorders").
 */
export function fit(workload, names) {
  const theirs = [
    { name: workload.name, what: 'its name' },
    ...['app.kubernetes.io/name', 'app.kubernetes.io/instance', 'app'].filter((k) => workload.labels?.[k]).map((k) => ({ name: workload.labels[k], what: `label ${k}` })),
    ...(workload.containers || []).map((c) => ({ name: imageName(c.image), what: 'its image' })),
  ];
  let best = { score: 0, why: '' };
  for (const n of names) {
    const a = norm(n.name);
    if (a.length < 3) continue;
    for (const t of theirs) {
      const b = norm(t.name);
      if (b.length < 3) continue;
      const score = a === b ? 100 : `-${b}-`.includes(`-${a}-`) ? 50 + Math.round((a.length / b.length) * 30) : `-${a}-`.includes(`-${b}-`) ? 30 + Math.round((b.length / a.length) * 30) : 0;
      if (score > best.score) best = { score, why: score === 100 ? `${t.what} is the project's ${n.what} (${n.name})` : `${t.what} (${t.name}) resembles the project's ${n.what} (${n.name})` };
    }
  }
  return best;
}
/** Workloads from kubectl's list, for the page. */
export function workloadsOf(list) {
  return (list.items || []).map((o) => ({
    kind: String(o.kind || '').toLowerCase(), name: o.metadata?.name, labels: o.metadata?.labels || {},
    replicas: o.spec?.replicas ?? 1, ready: o.status?.readyReplicas || 0,
    selector: selectorText(o.spec?.selector), containers: debugSetup(o.spec?.template?.spec),
    turnedOn: Object.keys(notesOf(o)), managedBy: managerOf(o),
  }));
}
/** Pods from kubectl's list: {name, ready, running, terminating, status, started, containers (as they are in the pod itself)}. */
export function podsOf(list) {
  return (list.items || []).map((o) => {
    const st = o.status?.containerStatuses || [];
    const wait = st.find((c) => c.state?.waiting)?.state.waiting.reason;
    return {
      name: o.metadata?.name, terminating: !!o.metadata?.deletionTimestamp,
      running: o.status?.phase === 'Running', ready: st.length > 0 && st.every((c) => c.ready),
      status: o.metadata?.deletionTimestamp ? 'Terminating' : wait || o.status?.phase || '?',
      started: o.status?.startTime || null, containers: debugSetup(o.spec),
    };
  });
}

/** `settings()`: {kubectl, kubeconfig, contexts (allowed for debugging, one per line)}. */
export function createKube({ settings = () => ({}), env = process.env } = {}) {
  const home = (p) => String(p || '').replace(/^~(?=\/|$)/, os.homedir());
  const forwards = new Set(); // running `kubectl port-forward`
  const conf = () => { const s = settings() || {}; return { bin: home(s.kubectl) || 'kubectl', env: s.kubeconfig ? { ...env, KUBECONFIG: home(s.kubeconfig) } : env }; };
  const allowed = () => new Set(String(settings()?.contexts || '').split('\n').map((x) => x.trim()).filter(Boolean));
  const missing = (bin) => bad(`${bin} was not found on the IDE's machine: install kubectl, or name it in the IDE's settings.json (debug.kubectl)`);
  /** A context the page names: one allowed for debugging. */
  const ctx = (name) => {
    name = contextName(name);
    if (!allowed().has(name)) throw bad(`${name} is not allowed for debugging`, 403);
    return name;
  };
  function run(args, { timeout = 25000 } = {}) {
    const { bin, env: e } = conf();
    return new Promise((resolve, reject) => {
      const p = spawn(bin, args, { env: e, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '', err = '';
      p.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
      p.stderr.setEncoding('utf8').on('data', (d) => { err = (err + d).slice(-4000); });
      const t = setTimeout(() => { p.kill(); reject(bad(`kubectl did not answer within ${timeout / 1000} s${err.trim() ? `: ${err.trim()}` : ''}. If the cluster asks you to sign in, do it once in a terminal: kubectl ${args.slice(0, 2).join(' ')} get namespaces`, 504)); }, timeout);
      p.on('error', (x) => { clearTimeout(t); reject(x.code === 'ENOENT' ? missing(bin) : x); });
      p.on('close', (code) => { clearTimeout(t); if (code === 0) resolve(out); else reject(bad(err.trim().split('\n').pop() || `kubectl ended with ${code}`, 502)); });
    });
  }
  const json = async (args, o) => { const text = await run([...args, '-o', 'json'], o); try { return JSON.parse(text); } catch { throw bad('kubectl did not answer with JSON', 502); } };
  /** The config maps a workload's containers have their environment from: {name: {data} | {error} | null}. */
  async function mapsFor(c, ns, o) {
    const names = [...new Set((o.spec?.template?.spec?.containers || []).flatMap(mapsOf))];
    return Object.fromEntries(await Promise.all(names.map(async (n) => {
      try { return [n, { data: (await json([...at(c, ns), 'get', 'configmap', kubeName(n, 'config map')])).data || {} }]; }
      catch (e) { return [n, /not ?found/i.test(e.message) ? null : { error: e.message }]; }
    })));
  }
  const raw = (c, ns, kind, name) => { if (!KINDS[kind]) throw bad('a deployment or a stateful set'); return json([...at(c, ns), 'get', kind, kubeName(name, 'workload')]); };
  const at = (c, ns) => [`--context=${ctx(c)}`, ...(ns ? [`--namespace=${kubeName(ns, 'namespace')}`] : [])];

  return {
    /** The kubeconfig's contexts: [{name, cluster, namespace, current, allowed}]. */
    async contexts() {
      const c = await json(['config', 'view']);
      const ok = allowed();
      return (c.contexts || []).map((x) => ({ name: x.name, cluster: x.context?.cluster || '', namespace: x.context?.namespace || 'default', current: x.name === c['current-context'], allowed: ok.has(x.name) }));
    },
    /** Namespaces; [] when the person may not list them (one can still be typed). */
    async namespaces(c) {
      try { return ((await json([...at(c), 'get', 'namespaces'])).items || []).map((x) => x.metadata.name); } catch (e) { if (/forbidden/i.test(e.message)) return []; throw e; }
    },
    async workloads(c, ns) { return workloadsOf(await json([...at(c, ns), 'get', 'deployments,statefulsets'])); },
    async workload(c, ns, kind, name) {
      return workloadsOf({ items: [await raw(c, ns, kind, name)] })[0];
    },
    /** A workload with its config maps read: `inherited` JVM options, debugging turned on there. */
    async workloadFully(c, ns, kind, name) {
      const o = await raw(c, ns, kind, name);
      const maps = await mapsFor(c, ns, o);
      const w = workloadsOf({ items: [o] })[0];
      const specs = o.spec?.template?.spec?.containers || [];
      w.containers = w.containers.map((k, i) => {
        const x = optionsOf(specs[i], maps);
        const jdwp = k.jdwp || x.jdwp;
        return { ...k, jdwp, inherited: x.inherited, unknown: jdwp ? [] : x.unread };
      });
      return w;
    },
    /**
     * Turns a container's debug option on or off: {was, value, from, warnings, applied}. Without
     * `expect` nothing is changed, only planned; with it (the value the person saw) it is applied,
     * unless the plan is another one by now.
     */
    async debugOption(c, ns, kind, name, { container, port, on, expect }) {
      const o = await raw(c, ns, kind, name);
      const maps = await mapsFor(c, ns, o);
      const { patch, ...plan } = on ? planOn(o, container, port, maps) : planOff(o, container, maps);
      if (expect === undefined) return { ...plan, applied: false };
      if (expect !== plan.value) throw bad(`${name} changed meanwhile: look at it again`, 409);
      await run([...at(c, ns), 'patch', kind, kubeName(name, 'workload'), '--type=strategic', `--patch=${JSON.stringify(patch)}`, '-o', 'name']);
      return { ...plan, applied: true };
    },
    async pods(c, ns, selector) {
      if (!selector) return []; // all of the namespace's would be wrong
      return podsOf(await json([...at(c, ns), 'get', 'pods', `--selector=${selector}`]));
    },
    /** Forwards a free port of 127.0.0.1 to a pod's: {port, stop}. `onExit(message)`: it ended by itself. */
    forward(c, ns, pod, port, { timeout = 20000, onExit = () => {} } = {}) {
      port = Number(port);
      if (!(port > 0 && port < 65536)) throw bad('which port?');
      const { bin, env: e } = conf();
      const args = [...at(c, ns), 'port-forward', '--address=127.0.0.1', `pod/${kubeName(pod, 'pod')}`, `:${port}`];
      return new Promise((resolve, reject) => {
        const p = spawn(bin, args, { env: e, stdio: ['ignore', 'pipe', 'pipe'] });
        forwards.add(p);
        let out = '', err = '', up = false, stopped = false;
        const stop = () => { stopped = true; p.kill(); };
        const t = setTimeout(() => { stop(); reject(bad(`the port forward to ${pod} did not start${err.trim() ? `: ${err.trim()}` : ''}`, 504)); }, timeout);
        p.stdout.setEncoding('utf8').on('data', (d) => {
          if (up) return;
          out += d;
          const m = /Forwarding from 127\.0\.0\.1:(\d+)/.exec(out);
          if (m) { up = true; clearTimeout(t); resolve({ port: Number(m[1]), stop, lastError: () => err.trim().split('\n').pop() }); }
        });
        p.stderr.setEncoding('utf8').on('data', (d) => { err = (err + d).slice(-4000); });
        p.on('error', (x) => { clearTimeout(t); forwards.delete(p); reject(x.code === 'ENOENT' ? missing(bin) : x); });
        p.on('close', () => {
          clearTimeout(t);
          forwards.delete(p);
          const why = err.trim().split('\n').pop() || 'it ended';
          if (!up) reject(bad(`no port forward to ${pod}: ${why}`, 502)); else if (!stopped) onExit(why);
        });
      });
    },
    /** Ends every forward now (the IDE ends). */
    stopAll() { for (const p of forwards) try { p.kill(); } catch { /* gone */ } },
  };
}
