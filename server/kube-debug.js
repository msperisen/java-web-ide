// The debug option of a workload in a cluster: on and off again, without losing the JVM options
// it has. Pure (test/kube-debug.test.js); server/kube.js reads and patches.
//
// A service often has its JAVA_TOOL_OPTIONS from a config map (envFrom). An `env` entry of the
// container wins over it and replaces its value as a whole, so the entry written here holds the
// config map's options too, plus the debug option; the config map itself is never touched. Off
// takes only the debug option back: when what is left is what was copied, the entry goes and the
// config map's value counts again; options somebody added meanwhile stay.
//
// What was there before is noted on the workload (annotation NOTE, not on its pods: writing it
// restarts nothing), so that any IDE, or a person, can undo it.

import { jdwpIn } from './kube.js';

export const VAR = 'JAVA_TOOL_OPTIONS';
export const NOTE = 'java-web-ide/debug';
const bad = (message, status = 409) => Object.assign(new Error(message), { status });

export const debugOption = (port) => `-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:${port}`;
/** Text for an env `value`, where Kubernetes replaces $(NAME); a config map's text is taken as it is. */
export const literal = (s) => String(s).replace(/\$\(/g, '$$$$(');

/** Config maps a container's environment comes from: [name]. */
export function mapsOf(container) {
  return [...new Set([
    ...(container.envFrom || []).map((e) => e.configMapRef?.name),
    ...(container.env || []).map((e) => e.valueFrom?.configMapKeyRef?.name),
  ].filter(Boolean))];
}
/**
 * Where a container's options come from. `maps`: name -> its data, or {error} when it may not be
 * read, or null when there is none. → {entry (the env entry or null), inherited: {value, from} |
 * null (what counts without an entry of plain text), jdwp: {…, from} | null (debugging that a
 * config map turns on), unread: [what may hold it, not read]}
 */
export function optionsOf(container, maps = {}) {
  const entry = (container.env || []).filter((e) => e.name === VAR).at(-1) || null;
  const plain = new Set((container.env || []).map((e) => e.name));
  const unread = [];
  let inherited = null, jdwp = null;
  for (const e of container.envFrom || []) { // a later one wins
    if (e.secretRef) { unread.push(`secret ${e.secretRef.name}`); continue; }
    const name = e.configMapRef?.name;
    const m = maps[name];
    if (m?.error) { unread.push(`config map ${name}`); continue; }
    for (const [k, v] of Object.entries(m?.data || {})) {
      const key = (e.prefix || '') + k;
      if (key === VAR) inherited = { value: String(v), from: `config map ${name}` };
      const j = !plain.has(key) && jdwpIn(v);
      if (j) jdwp = { ...j, from: `${key} in config map ${name}` };
    }
  }
  const ref = entry?.valueFrom;
  if (ref) {
    const c = ref.configMapKeyRef, m = c && maps[c.name];
    if (c && m?.data && c.key in m.data) {
      inherited = { value: String(m.data[c.key]), from: `config map ${c.name}` };
      const j = jdwpIn(inherited.value);
      if (j) jdwp = { ...j, from: `config map ${c.name}` };
    } else unread.push(c ? `config map ${c.name}` : ref.secretKeyRef ? `secret ${ref.secretKeyRef.name}` : VAR);
  }
  return { entry, inherited, jdwp, unread: [...new Set(unread)] };
}

/** What the IDE noted on a workload: {container: note}. */
export function notesOf(o) {
  try { const n = JSON.parse(o.metadata?.annotations?.[NOTE] || '{}'); return n && typeof n === 'object' && !Array.isArray(n) ? n : {}; } catch { return {}; }
}
/** What deploys the workload and may take a change back, or null. */
export function managerOf(o) {
  const l = o.metadata?.labels || {}, a = o.metadata?.annotations || {};
  if (a['argocd.argoproj.io/tracking-id'] || l['argocd.argoproj.io/instance']) return 'Argo CD';
  if (Object.keys(l).some((k) => /^(kustomize|helm)\.toolkit\.fluxcd\.io\//.test(k))) return 'Flux';
  return l['app.kubernetes.io/managed-by'] === 'Helm' ? 'Helm' : null;
}

function patch(o, container, env, notes) {
  return {
    // refused when somebody changed the workload since it was read
    metadata: { resourceVersion: o.metadata?.resourceVersion, annotations: { [NOTE]: Object.keys(notes).length ? JSON.stringify(notes) : null } },
    ...(env ? { spec: { template: { spec: { containers: [{ name: container, env: [env] }] } } } } : {}),
  };
}
const find = (o, name) => { const c = (o.spec?.template?.spec?.containers || []).find((x) => x.name === name); if (!c) throw bad(`no container ${name}`, 400); return c; };

/** Debugging on: {patch, was, value, from, warnings}. */
export function planOn(o, name, port, maps) {
  port = Number(port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw bad('a debug port from 1024 to 65535', 400);
  const c = find(o, name);
  const at = optionsOf(c, maps);
  const all = o.spec.template.spec.containers;
  const on = jdwpIn(at.entry?.value) || at.jdwp || (c.env || []).map((e) => jdwpIn(e.value)).find(Boolean) || jdwpIn([...(c.command || []), ...(c.args || [])].join(' '));
  if (on) throw bad(`debugging is on already in ${name}${on.port ? ` (port ${on.port})` : ''}`);
  // a pod's containers share their ports
  if (all.some((x) => (x.ports || []).some((p) => p.containerPort === port) || (x.env || []).some((e) => jdwpIn(e.value)?.port === port))) throw bad(`port ${port} is used in this pod already: choose another`);
  const ref = at.entry?.valueFrom;
  const lost = at.unread.filter((x) => ref || !x.startsWith('secret'));
  if (lost.length) throw bad(`${lost.join(', ')} could not be read: its ${VAR} would be lost`);
  const explicit = at.entry && !ref;
  const was = explicit ? at.entry.value || '' : at.inherited ? literal(at.inherited.value) : '';
  const option = debugOption(port);
  const value = was.trim() ? `${was.trimEnd()} ${option}` : option;
  const note = explicit ? { option, had: 'value', value: was } : { option, had: ref ? 'ref' : 'nothing', ...(ref ? { ref } : {}), copied: was };
  return {
    patch: patch(o, name, { name: VAR, value, ...(ref ? { valueFrom: null } : {}) }, { ...notesOf(o), [name]: note }),
    was, value, from: explicit ? null : at.inherited?.from || null,
    warnings: explicit ? [] : at.unread.map((x) => `The IDE does not read ${x}. If it sets ${VAR}, those options are not in effect while debugging is on.`),
  };
}

/** Debugging off again, as far as the IDE turned it on: {patch, was, value (null: the entry goes), from}. */
export function planOff(o, name, maps) {
  const notes = notesOf(o);
  const note = notes[name];
  if (!note?.option) throw bad(`debugging in ${name} was not turned on by the IDE: it is not taken away here`);
  const { [name]: _gone, ...others } = notes;
  const at = optionsOf(find(o, name), maps);
  const inherited = () => optionsOf({ ...find(o, name), env: (find(o, name).env || []).filter((e) => e.name !== VAR) }, maps).inherited;
  // a deployment put its own back meanwhile: only the note is left to remove
  if (!at.entry || at.entry.valueFrom || !(at.entry.value || '').includes(note.option)) return { patch: patch(o, name, null, others), was: at.entry?.value ?? null, value: at.entry?.value ?? null, gone: true, from: null };
  const was = at.entry.value;
  const i = was.indexOf(note.option);
  const before = was.slice(0, i).trimEnd(), after = was.slice(i + note.option.length).trimStart();
  const rest = [before, after].filter(Boolean).join(' ');
  const same = (x) => rest === String(x || '').trimEnd();
  let env, value = rest, from = null;
  if (note.had === 'value') { value = same(note.value) ? note.value : rest; env = { name: VAR, value }; }
  else if (!same(note.copied)) env = { name: VAR, value: rest };
  else if (note.had === 'ref') { env = { name: VAR, value: null, valueFrom: note.ref }; value = null; from = note.ref.configMapKeyRef ? `config map ${note.ref.configMapKeyRef.name}` : null; }
  else { env = { name: VAR, $patch: 'delete' }; value = null; from = inherited()?.from || null; }
  return { patch: patch(o, name, env, others), was, value, from };
}
