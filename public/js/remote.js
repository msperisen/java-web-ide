// Attach: the forms of the run configurations for programs the IDE does not start (a remote JVM,
// the pods of a workload), and what such a program needs for it. The server attaches
// (server/remote.js). A workload's debug option is changed only by its Apply and Remove.

import { api } from './api.js';
import { h, toast, copyText, contextMenu } from './util.js';
import { jvmHelp, podHelp } from './remote-help.js';

export const isRemote = (c) => c?.kind === 'remote' || c?.kind === 'pod';
export const newRemote = (kind) => (kind === 'pod'
  ? { kind, name: 'Pod', context: '', namespace: '', workload: null, container: '', port: 5005, pods: 'all', suspend: 'thread' }
  : { kind, name: 'Remote JVM', host: 'localhost', port: 5005, suspend: 'thread' });
/** What keeps a configuration from attaching, or null. */
export function remoteProblem(c) {
  const p = Number(c.port);
  if (!Number.isInteger(p) || p < 1 || p > 65535) return 'which debug port? (e.g. 5005)';
  if (c.kind === 'remote') return c.host ? null : 'which host?';
  return !c.context ? 'which context?' : !c.namespace ? 'which namespace?' : !c.workload?.name ? 'which workload?' : null;
}
export async function attachTo(config) {
  const r = await api.post('/api/debug/attach', { config });
  for (const p of r.problems) toast(p, 'error', 10000);
  return r;
}
/** ＋ in the configurations' list: which kind. */
export function addMenu(e, add) {
  const r = e.currentTarget.getBoundingClientRect();
  contextMenu(r.left, r.bottom + 2, [
    { label: 'Application', run: () => add(null) },
    { label: 'Remote JVM', run: () => add('remote') },
    { label: 'Kubernetes pods', run: () => add('pod') },
  ]);
}

const helpBox = (title, items, open = true) => h('details', { class: 'rem-help', open }, h('summary', {}, title),
  ...items.map((x) => h('div', { class: 'rem-item' },
    h('div', { class: 'rem-item-head' }, h('b', {}, x.title), h('span', { class: 'spacer' }), h('button', { class: 'mvn-btn small', type: 'button', title: 'Copy', onclick: async (e) => { const b = e.currentTarget; if (await copyText(x.text)) { b.textContent = 'Copied'; setTimeout(() => { b.textContent = 'Copy'; }, 1500); } } }, 'Copy')),
    h('pre', {}, x.text), x.note ? h('small', { class: 'muted' }, x.note) : null)));

/** The form of one configuration in `el`. `changed()`: its name changed. */
export class RemoteForm {
  constructor(el, c, changed) {
    Object.assign(this, { el, c, changed });
    this.contexts = this.namespaces = this.workloads = null; // null: not read yet
    this.pods = null;
    this.err = null;
    this.draw();
    if (c.kind === 'pod') this.loadContexts();
  }
  get alive() { return this.el.isConnected && this.el.rem === this; }
  row(label, input, hint) { return h('label', { class: 'runcfg-field' }, h('span', {}, label), input, hint ? h('small', { class: 'muted' }, hint) : null); }
  input(key, attrs = {}) {
    return h('input', { spellcheck: 'false', value: this.c[key] ?? '', ...attrs, oninput: (e) => { this.c[key] = key === 'port' ? Number(e.target.value) || e.target.value : e.target.value; if (key === 'name') { this.c.named = true; this.changed(); } if (key === 'port' || key === 'host') this.drawHelp(); } });
  }
  select(value, options, onchange, attrs = {}) {
    return h('select', { ...attrs, onchange: (e) => onchange(e.target.value) }, ...options.map((o) => h('option', { value: o.value, selected: o.value === value, disabled: !!o.disabled }, o.label)));
  }
  suspendRow() {
    return this.row('At a breakpoint', this.select(this.c.suspend, [{ value: 'thread', label: 'only its thread stops' }, { value: 'all', label: 'the whole program stops' }], (v) => { this.c.suspend = v; this.draw(); }),
      this.c.suspend === 'all' ? 'A server then answers nobody, health checks neither: Kubernetes may start its pod again.' : 'The program goes on answering others and its health checks.');
  }
  draw() {
    this.el.rem = this;
    const c = this.c;
    this.help = h('div');
    const name = this.row('Name', this.input('name'));
    if (c.kind === 'remote') {
      this.el.replaceChildren(name,
        this.row('Host', this.input('host', { placeholder: 'localhost' }), 'As the IDE’s machine reaches it.'),
        this.row('Debug port', this.input('port', { placeholder: '5005', inputmode: 'numeric' })),
        this.suspendRow(), this.help);
      return this.drawHelp();
    }
    this.el.replaceChildren(...[name, ...this.podRows(), this.help].filter(Boolean));
    this.drawHelp();
  }
  drawHelp() {
    const c = this.c;
    if (c.kind === 'remote') return this.help.replaceChildren(helpBox('What the program needs', jvmHelp({ host: c.host, port: c.port })));
    const w = this.workload;
    if (!w) return this.help.replaceChildren();
    const k = this.container;
    const off = !k?.jdwp;
    this.help.replaceChildren(off && this.pods ? helpBox('By hand instead', podHelp({ context: c.context, namespace: c.namespace, workload: c.workload, port: c.port }, k), false) : '');
  }

  // ------------------------------------------------------------------ pods
  get context() { return this.contexts?.find((x) => x.name === this.c.context) || null; }
  get workload() { return this.workloads?.find((w) => w.kind === this.c.workload?.kind && w.name === this.c.workload?.name) || null; }
  get container() { const w = this.workload; return w ? w.containers.find((k) => k.container === this.c.container) || w.containers.find((k) => k.jdwp) || w.containers[0] || null : null; }
  /** Reads something for the form; an answer that comes after another choice is dropped. */
  async load(what, url, key) {
    const seq = (this.seq = (this.seq || 0) + 1);
    this.err = null;
    this.busy = what;
    this.draw();
    try {
      const r = await api.get(url);
      if (seq !== this.seq || !this.alive) return false;
      this[key] = r[key];
      if (key === 'pods') this.last = r.workload;
      this.busy = null;
      return r;
    } catch (e) {
      if (seq !== this.seq || !this.alive) return false;
      this.busy = null;
      this.err = e.message;
      this.draw();
      return false;
    }
  }
  q(o) { return new URLSearchParams(o).toString(); }
  async loadContexts() {
    if (!await this.load('contexts', '/api/debug/kube/contexts', 'contexts')) return;
    this.draw();
    if (this.context?.allowed) this.loadNamespaces();
  }
  async loadNamespaces() {
    const c = this.c;
    if (!c.namespace) c.namespace = this.context.namespace;
    if (!await this.load('namespaces', '/api/debug/kube/namespaces?' + this.q({ context: c.context }), 'namespaces')) return;
    this.loadWorkloads();
  }
  async loadWorkloads() {
    const c = this.c;
    this.workloads = null;
    this.pods = null;
    if (!c.namespace) return this.draw();
    if (!await this.load('workloads', '/api/debug/kube/workloads?' + this.q({ context: c.context, namespace: c.namespace }), 'workloads')) return;
    // the one that fits the project, unless one was chosen before
    if (!c.workload && this.workloads[0]?.score >= 50) return this.pick(this.workloads[0]);
    if (this.workload) return this.loadPods();
    this.draw();
  }
  pick(w) {
    const c = this.c;
    c.workload = w ? { kind: w.kind, name: w.name } : null;
    c.container = '';
    if (w) {
      const k = this.container;
      if (k?.jdwp?.port) c.port = k.jdwp.port;
      if (!c.named) { c.name = w.name; this.changed(); }
    }
    this.pods = null;
    if (w) this.loadPods(); else this.draw();
  }
  async loadPods() {
    const c = this.c;
    if (await this.load('pods', '/api/debug/kube/pods?' + this.q({ context: c.context, namespace: c.namespace, kind: c.workload.kind, name: c.workload.name }), 'pods')) { this.full(); this.draw(); this.follow(); }
  }
  /** The chosen workload as it was read last, with its config maps (`last`, from the pods' answer). */
  full() {
    const w = this.last;
    const i = (this.workloads || []).findIndex((x) => w && x.kind === w.kind && x.name === w.name);
    if (i < 0) return;
    const old = this.workloads[i];
    this.workloads[i] = { ...old, ...w, containers: w.containers.map((k) => { const was = old.containers.find((o) => o.container === k.container); return { ...k, sameCommit: was?.image === k.image ? was.sameCommit : null }; }) };
  }
  /** Running pods that were started before the workload's options changed last. */
  outdated() {
    const k = this.container;
    if (!k) return [];
    return (this.pods || []).filter((p) => p.running && !p.terminating && (p.containers.find((o) => o.container === k.container)?.javaToolOptions ?? null) !== k.javaToolOptions);
  }
  /** After a change: looks at the pods until they are the new ones (5 minutes at most). */
  follow(until = Date.now() + 300000) {
    clearTimeout(this.timer);
    const w = this.workload;
    if (!w || Date.now() > until || (!this.outdated().length && !(this.applied && w.ready < w.replicas))) { this.applied = false; return; }
    const at = this.seq;
    this.timer = setTimeout(async () => {
      if (!this.alive || at !== this.seq) return;
      const c = this.c;
      let r; try { r = await api.get('/api/debug/kube/pods?' + this.q({ context: c.context, namespace: c.namespace, kind: c.workload.kind, name: c.workload.name })); } catch { r = null; }
      if (!this.alive || at !== this.seq) return;
      if (r) { this.pods = r.pods; this.last = r.workload; this.full(); if (!this.el.contains(document.activeElement)) this.draw(); }
      this.follow(until);
    }, 3000);
  }
  /** The debug option of the workload, on or off: shown first, then applied. */
  async setOption(on) {
    const c = this.c, k = this.container;
    if (this.applying) return;
    this.applying = true;
    this.draw();
    const body = { context: c.context, namespace: c.namespace, workload: c.workload, container: k.container, port: c.port, on };
    try {
      const plan = await api.post('/api/debug/kube/option', body);
      const w = this.workload;
      const restarts = plan.gone ? 'It was taken away already; only the IDE’s note is removed. No pod restarts.' : `${w.replicas} pod${w.replicas === 1 ? '' : 's'} of ${w.name} restart${w.replicas === 1 ? 's' : ''}, for everyone who uses it.`;
      const value = plan.value === null ? (plan.gone ? null : `The entry is removed${plan.from ? `; ${plan.from} counts again` : ''}.`) : `JAVA_TOOL_OPTIONS will be:\n${plan.value}${on && plan.from ? `\n(with the options of ${plan.from}, which is not changed)` : ''}`;
      const text = [`${on ? 'Turn debugging on' : 'Remove the debug option'} in ${c.context}?`, `${c.namespace}/${c.workload.name}, container ${k.container}`, value, restarts,
        w.managedBy ? `${w.managedBy} deploys it and may take this change back.` : null, ...(plan.warnings || [])].filter(Boolean).join('\n\n');
      if (!confirm(text)) return;
      await api.post('/api/debug/kube/option', { ...body, expect: plan.value });
      this.applied = true;
      toast(on ? 'Debugging is on: the pods start again' : 'The debug option is removed');
    } catch (e) { toast(e.message, 'error', 12000); } finally {
      this.applying = false;
      if (this.alive && this.c.workload) { if (this.applied) this.loadPods(); else this.draw(); }
    }
  }
  async allow(allow) {
    if (allow && !confirm(`Allow debugging in ${this.c.context}?\n\nOnly for a development cluster: a debugger can read and change everything in the program, and a request stops at your breakpoints. Colleagues use the same pods.`)) return;
    try { this.contexts = (await api.post('/api/debug/kube/allow', { context: this.c.context, allow })).contexts; } catch (e) { return toast(e.message, 'error', 8000); }
    this.namespaces = this.workloads = this.pods = null;
    this.draw();
    if (allow) this.loadNamespaces();
  }
  podRows() {
    const c = this.c;
    const rows = [];
    const list = this.contexts || (c.context ? [{ name: c.context, allowed: true }] : []);
    rows.push(this.row('Context', this.select(c.context, [{ value: '', label: this.contexts ? 'Choose a cluster…' : 'Reading the kubeconfig…', disabled: true }, ...list.map((x) => ({ value: x.name, label: x.name + (x.allowed ? '' : ' (not allowed yet)') }))], (v) => {
      Object.assign(c, { context: v, namespace: '', workload: null, container: '' });
      this.namespaces = this.workloads = this.pods = null;
      this.draw();
      if (this.context?.allowed) this.loadNamespaces();
    })));
    const x = this.context;
    if (x && !x.allowed) {
      rows.push(h('div', { class: 'rem-note warn' }, h('div', {}, `Debugging is not allowed in ${x.name} yet. Allow it only for a development cluster.`), h('button', { class: 'secondary', type: 'button', onclick: () => this.allow(true) }, 'Allow Debugging Here')));
      return [...rows, this.errorRow()];
    }
    if (x) {
      rows.push(h('div', { class: 'rem-note warn' }, h('div', {}, 'A shared cluster: requests of others stop at your breakpoints too.'), h('button', { class: 'mvn-btn small', type: 'button', title: 'Take the permission for this context back', onclick: () => this.allow(false) }, 'Disallow')));
      rows.push(this.row('Namespace', h('span', { class: 'rem-with' },
        h('input', { spellcheck: 'false', value: c.namespace, list: 'rem-ns', onchange: (e) => { c.namespace = e.target.value.trim(); c.workload = null; this.loadWorkloads(); } }),
        h('button', { class: 'mvn-btn small', type: 'button', title: 'Read the cluster again', onclick: () => this.loadWorkloads() }, '↻'),
        h('datalist', { id: 'rem-ns' }, ...(this.namespaces || []).map((n) => h('option', { value: n }))))));
      const ws = this.workloads;
      const key = (w) => `${w.kind}/${w.name}`;
      if (ws) {
        const w = this.workload;
        rows.push(this.row('Workload', this.select(c.workload ? key(c.workload) : '', [
          { value: '', label: ws.length ? 'Choose a deployment…' : 'No deployments or stateful sets here', disabled: true },
          ...(c.workload && !w ? [{ value: key(c.workload), label: `${c.workload.name} (not there)` }] : []),
          ...ws.map((o) => ({ value: key(o), label: `${o.score >= 50 ? '★ ' : ''}${o.name}${o.kind === 'statefulset' ? ' (stateful set)' : ''} · ${o.ready}/${o.replicas}` })),
        ], (v) => this.pick(ws.find((o) => key(o) === v))), w?.why ? `${w.score >= 50 ? '★ ' : ''}${w.why}` : ''));
        if (w) rows.push(...this.workloadRows(w));
      }
    }
    return [...rows, this.errorRow()];
  }
  workloadRows(w) {
    const c = this.c;
    const k = this.container;
    const rows = [];
    if (w.containers.length > 1) rows.push(this.row('Container', this.select(k?.container, w.containers.map((o) => ({ value: o.container, label: o.container + (o.jdwp ? ' (debugging on)' : '') })), (v) => { c.container = v; if (this.container?.jdwp?.port) c.port = this.container.jdwp.port; this.draw(); })));
    rows.push(this.row('Debug port', this.input('port', { placeholder: '5005', inputmode: 'numeric' })));
    const up = (this.pods || []).filter((p) => p.running && !p.terminating);
    rows.push(this.row('Attach to', this.select(c.pods, [{ value: 'all', label: `all running pods${this.pods ? ` (${up.length})` : ''}` }, { value: 'one', label: 'one pod' }], (v) => { c.pods = v; this.draw(); }),
      c.pods === 'one' && up.length > 1 ? `Only requests that reach this one of ${up.length} pods stop.` : 'Whichever pod gets a request, it stops at your breakpoint. Pods that start later are not attached.'));
    rows.push(this.suspendRow());
    const notes = [];
    const j = k?.jdwp;
    if (j) {
      notes.push(['ok', `Debugging is on${j.port ? `: port ${j.port}` : ''} (${j.from}).`]);
      if (j.suspend) notes.push(['warn', 'suspend=y: this program waits at every start until a debugger attaches.']);
      if (/^(\*|0\.0\.0\.0)$/.test(j.host)) notes.push(['warn', `The debug port listens on ${j.host}: every program in the cluster that reaches the pod can run code in it. address=127.0.0.1:${j.port} is enough for the IDE.`]);
    } else if (this.pods) notes.push(['warn', 'Debugging is off: apply the debug option first.']);
    if (!j && k?.unknown.length) notes.push(['warn', `Not read: ${k.unknown.join(', ')}. JVM options may come from there too.`]);
    if (this.pods && k && !j) {
      const had = k.javaToolOptions ?? k.inherited?.value;
      if (had) notes.push(['ok', `Its options stay: ${had}${k.javaToolOptions == null ? ` (${k.inherited.from})` : ''}`]);
    }
    const old = this.outdated().length;
    if (old) notes.push(['warn', `Pods are starting again: ${old} of ${up.length} still run${old === 1 ? 's' : ''} from before the change.`]);
    if (this.pods && !up.length) notes.push(['warn', 'No pod runs now.']);
    if (k?.image) notes.push(k.sameCommit === true ? ['ok', `Its image is built from your commit (${k.image}).`] : ['warn', `${k.sameCommit === false ? 'Its image is from another commit than yours' : 'Its image may not be your code'}: breakpoints then sit on the wrong lines (${k.image}).`]);
    const mine = w.turnedOn?.includes(k?.container);
    if (this.pods && k && (mine || !j)) {
      rows.push(h('div', { class: 'rem-note' }, h('div', {}, mine ? 'The IDE turned debugging on here. Remove takes only the debug option away; the pods start again.' : 'Adds the debug option to the options this container has. The config map stays as it is; the pods start again.'),
        h('button', { class: mine ? 'secondary' : 'primary', type: 'button', disabled: this.applying, onclick: () => this.setOption(!mine) }, mine ? 'Remove Debug Option' : 'Apply Debug Option')));
    }
    rows.push(h('div', { class: 'rem-notes' }, ...notes.map(([cls, text]) => h('div', { class: cls }, text))));
    return rows;
  }
  errorRow() {
    if (this.err) return h('div', { class: 'rem-note err' }, h('div', {}, this.err), h('button', { class: 'mvn-btn small', type: 'button', onclick: () => (this.contexts ? (this.namespaces ? this.loadWorkloads() : this.loadNamespaces()) : this.loadContexts()) }, 'Try Again'));
    return this.busy ? h('div', { class: 'muted' }, `Reading ${this.busy}…`) : null;
  }
}
