// The debug option of a workload, on and off (server/kube-debug.js), and applied through a fake
// kubectl that patches as a cluster does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createKube } from '../server/kube.js';
import { debugOption, planOn, planOff, optionsOf, managerOf, NOTE } from '../server/kube-debug.js';

const OPT = debugOption(5005);
const V = 'JAVA_TOOL_OPTIONS';
const wl = (container, meta = {}) => ({ kind: 'Deployment', metadata: { name: 'orders', resourceVersion: '7', ...meta }, spec: { replicas: 1, selector: { matchLabels: { app: 'orders' } }, template: { spec: { containers: [{ name: 'app', image: 'x', ...container }] } } } });
const fromMap = { envFrom: [{ configMapRef: { name: 'orders-env' } }] };
const maps = { 'orders-env': { data: { [V]: '-Xmx1g -Da=$(B)', DB: 'x' } } };
const envOf = (plan) => plan.patch.spec?.template.spec.containers[0].env[0];
const noted = (plan) => ({ annotations: { [NOTE]: plan.patch.metadata.annotations[NOTE] } });

test('on, over a config map: its options are kept, the map is not touched; off: the entry goes', () => {
  const on = planOn(wl(fromMap), 'app', 5005, maps);
  assert.equal(on.value, `-Xmx1g -Da=$$(B) ${OPT}`, 'in an entry $( would be a reference');
  assert.equal(on.from, 'config map orders-env');
  assert.equal(on.patch.metadata.resourceVersion, '7');
  const now = wl({ ...fromMap, env: [{ name: V, value: on.value }] }, noted(on));
  const off = planOff(now, 'app', maps);
  assert.deepEqual(envOf(off), { name: V, $patch: 'delete' });
  assert.deepEqual([off.value, off.from], [null, 'config map orders-env']);
  assert.equal(off.patch.metadata.annotations[NOTE], null);
});

test('off keeps what was there, and what was added meanwhile', () => {
  const on = planOn(wl({ env: [{ name: V, value: '-Xmx2g' }] }), 'app', 5005, {});
  assert.equal(on.value, `-Xmx2g ${OPT}`);
  const off = (value) => planOff(wl({ env: [{ name: V, value }] }, noted(on)), 'app', {});
  assert.deepEqual(envOf(off(on.value)), { name: V, value: '-Xmx2g' });
  assert.equal(off(`-Xmx2g ${OPT} -Dnew=1`).value, '-Xmx2g -Dnew=1');
  const copied = planOn(wl(fromMap), 'app', 5005, maps);
  assert.equal(planOff(wl({ ...fromMap, env: [{ name: V, value: copied.value + ' -Dnew=1' }] }, noted(copied)), 'app', maps).value, '-Xmx1g -Da=$$(B) -Dnew=1');
  // deployed again without it: only the note goes
  const gone = planOff(wl(fromMap, noted(copied)), 'app', maps);
  assert.equal(gone.gone, true);
  assert.equal(gone.patch.spec, undefined);
  assert.throws(() => planOff(wl({ env: [{ name: V, value: OPT }] }), 'app', {}), /not turned on by the IDE/);
});

test('an entry that points to a config map gets its reference back', () => {
  const ref = { configMapKeyRef: { name: 'orders-env', key: V } };
  const on = planOn(wl({ env: [{ name: V, valueFrom: ref }] }), 'app', 5005, maps);
  assert.equal(envOf(on).valueFrom, null);
  const off = planOff(wl({ env: [{ name: V, value: on.value }] }, noted(on)), 'app', maps);
  assert.deepEqual(envOf(off), { name: V, value: null, valueFrom: ref });
});

test('refused: options that would be lost, a used port, debugging on already', () => {
  assert.throws(() => planOn(wl(fromMap), 'app', 5005, { 'orders-env': { error: 'Forbidden' } }), /orders-env could not be read.*lost/);
  assert.throws(() => planOn(wl({ ports: [{ containerPort: 5005 }] }), 'app', 5005, {}), /port 5005 is used/);
  assert.throws(() => planOn(wl({ env: [{ name: 'JAVA_OPTS', value: OPT }] }), 'app', 5006, {}), /on already/);
  assert.throws(() => planOn(wl(fromMap), 'app', 5006, { 'orders-env': { data: { [V]: OPT } } }), /on already/);
  assert.match(planOn(wl({ envFrom: [{ secretRef: { name: 's' } }] }), 'app', 5005, {}).warnings[0], /secret s/);
  assert.equal(optionsOf({ envFrom: [{ configMapRef: { name: 'a' } }, { configMapRef: { name: 'b' }, prefix: 'X_' }] }, { a: { data: { [V]: '1' } }, b: { data: { [V]: '2' } } }).inherited.value, '1', 'a prefix makes another name');
  assert.equal(managerOf({ metadata: { labels: { 'app.kubernetes.io/managed-by': 'Helm', 'argocd.argoproj.io/instance': 'x' } } }), 'Argo CD');
});

test('through kubectl: planned without a change, applied, removed: the workload is as before', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-kubedbg-'));
  const file = path.join(dir, 'kube.json');
  const before = wl({ ...fromMap, env: [{ name: 'A', value: '1' }] });
  fs.writeFileSync(file, JSON.stringify({ contexts: ['dev', 'prod'], objects: { 'dev/shop': { workloads: [before], pods: [], configmaps: { 'orders-env': maps['orders-env'].data } } } }));
  const kube = createKube({ settings: () => ({ kubectl: fileURLToPath(new URL('./fake-kubectl.mjs', import.meta.url)), contexts: 'dev' }), env: { ...process.env, FAKE_KUBE: file } });
  const now = () => JSON.parse(fs.readFileSync(file, 'utf8')).objects['dev/shop'];
  const go = (o) => kube.debugOption('dev', 'shop', 'deployment', 'orders', { container: 'app', port: 5005, ...o });
  try {
    const w = await kube.workloadFully('dev', 'shop', 'deployment', 'orders');
    assert.equal(w.containers[0].inherited.value, '-Xmx1g -Da=$(B)');
    const plan = await go({ on: true });
    assert.deepEqual(now().workloads[0], before, 'planned only');
    await assert.rejects(go({ on: true, expect: 'something else' }), /changed meanwhile/);
    assert.equal((await go({ on: true, expect: plan.value })).applied, true);
    const on = await kube.workloadFully('dev', 'shop', 'deployment', 'orders');
    assert.deepEqual([on.containers[0].jdwp.port, on.turnedOn], [5005, ['app']]);
    const off = await go({ on: false });
    await go({ on: false, expect: off.value });
    const after = now();
    assert.deepEqual(after.workloads[0].spec, before.spec);
    assert.equal(after.workloads[0].metadata.annotations[NOTE], undefined);
    assert.deepEqual(after.configmaps['orders-env'], maps['orders-env'].data);
    await assert.rejects(kube.debugOption('prod', 'shop', 'deployment', 'orders', { container: 'app', port: 5005, on: true }), /not allowed/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
