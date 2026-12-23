// Attaching to programs the IDE did not start: server/remote.js, server/kube.js, the help
// (public/js/remote-help.js) and the debugger's part, with real JVMs behind a fake kubectl.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Debugger, freePort } from '../server/debug.js';
import { createKube, jdwpIn, debugSetup, fit, selectorText, podsOf, imageName, imageTag, kubeName, contextName } from '../server/kube.js';
import { attach, remoteConfig, projectNames, propose, sameCommit } from '../server/remote.js';
import { jdwpOption, jvmHelp, podHelp } from '../public/js/remote-help.js';

let root;
const w = (rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
before(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ide-remote-'))); });
after(() => fs.rmSync(root, { recursive: true, force: true }));

test('the debug agent in JVM options and in a pod template', () => {
  assert.deepEqual(jdwpIn('-Xmx1g ' + jdwpOption(5005)), { address: '127.0.0.1:5005', host: '127.0.0.1', port: 5005, suspend: false, server: true });
  assert.equal(jdwpIn('-agentlib:jdwp=transport=dt_socket,server=y,address=*:8000').suspend, true, 'y unless said');
  assert.equal(jdwpIn('-Xrunjdwp:transport=dt_socket,server=y,suspend=n,address=5005').port, 5005);
  assert.equal(jdwpIn('-Xmx1g'), null);
  const [a, b, c] = debugSetup({ containers: [
    { name: 'app', image: 'reg.io:5000/shop/orders:1.2', env: [{ name: 'JAVA_TOOL_OPTIONS', value: '-Xmx1g ' + jdwpOption(5006) }] },
    { name: 'cmd', image: 'x', command: ['java', jdwpOption(5007), '-jar', 'a.jar'] },
    { name: 'none', image: 'y', env: [{ name: 'JAVA_OPTS', valueFrom: { configMapKeyRef: {} } }, { name: 'DB', valueFrom: {} }], envFrom: [{ configMapRef: { name: 'common' } }] },
  ] });
  assert.deepEqual([a.jdwp.port, a.jdwp.from, b.jdwp.from], [5006, 'JAVA_TOOL_OPTIONS', 'its command']);
  assert.deepEqual([c.jdwp, c.unknown], [null, ['JAVA_OPTS', 'config map common']]);
});

test('names from the page: no options, no other shapes', () => {
  for (const bad of ['', '-n', '--all', 'a b', 'A', 'a/b', '../x']) assert.throws(() => kubeName(bad, 'pod'), /which pod/);
  assert.throws(() => contextName('--kubeconfig=/x'), /which context/);
  assert.equal(contextName('arn:aws:eks:eu-1:1:cluster/dev'), 'arn:aws:eks:eu-1:1:cluster/dev');
  assert.throws(() => remoteConfig({ kind: 'remote', host: 'a;b', port: 1 }), /which host/);
  assert.throws(() => remoteConfig({ kind: 'remote', host: 'a', port: 'x' }), /which debug port/);
  assert.equal(remoteConfig({ kind: 'remote', host: '[::1]', port: '5005' }).host, '::1');
  assert.equal(remoteConfig({ kind: 'remote', port: 5005 }).suspend, 'thread');
});

test('which workload is the project: equal names first, whole words only', () => {
  w('p/pom.xml', '<project><artifactId>shop-parent</artifactId></project>');
  w('p/api/pom.xml', '<project><parent><artifactId>shop-parent</artifactId></parent><artifactId>orders-api</artifactId></project>');
  w('p/api/src/main/java/a/App.java', 'package a;\n@SpringBootApplication\nclass App {}\n');
  w('p/api/src/main/resources/application.yml', 'server:\n  port: 1\nspring:\n  datasource:\n    name: db\n  application:\n    name: orders # ours\n');
  const names = projectNames(path.join(root, 'p'));
  assert.deepEqual(names.map((n) => n.name), ['orders', 'orders-api', 'api', 'shop-parent', 'p']);
  const wl = (name, image = 'x') => ({ name, labels: {}, containers: [{ image }] });
  assert.deepEqual(propose([wl('reorders'), wl('shop-orders-svc'), wl('billing', 'reg/orders:1')], names).map((x) => [x.name, x.score > 0]), [['billing', true], ['shop-orders-svc', true], ['reorders', false]]);
  assert.match(fit(wl('orders'), names).why, /its name is the project's spring\.application\.name/);
  assert.deepEqual([imageName('reg.io:5000/a/orders@sha256:ab'), imageTag('reg.io:5000/a/orders'), imageTag('a/b:1.2-abc')], ['orders', '', '1.2-abc']);
  const head = '4c57cb3aa00bb11cc22dd33ee44ff5566778899a';
  assert.deepEqual([sameCommit('o:1.0-4c57cb3', head), sameCommit('o:main-1234abc', head), sameCommit('o:20261223', head), sameCommit('o', head)], [true, false, null, null]);
});

test('selectors and pods', () => {
  assert.equal(selectorText({ matchLabels: { app: 'a' }, matchExpressions: [{ key: 't', operator: 'NotIn', values: ['x', 'y'] }, { key: 'k', operator: 'Exists' }] }), 'app=a,t notin (x,y),k');
  const [p] = podsOf({ items: [{ metadata: { name: 'a', deletionTimestamp: 'x' }, spec: {}, status: { phase: 'Running', containerStatuses: [{ ready: true }] } }] });
  assert.deepEqual([p.status, p.terminating, p.ready], ['Terminating', true, true]);
});

test('the help: options kept, quoted, undone', () => {
  assert.match(jvmHelp({ host: 'vm1', port: 5005 }).at(-1).text, /^ssh -N -L 127\.0\.0\.1:5005:127\.0\.0\.1:5005 vm1$/);
  assert.ok(!jvmHelp({ host: 'localhost' }).some((x) => /SSH/.test(x.title)));
  const at = { context: 'dev', namespace: 'shop', workload: { kind: 'deployment', name: 'orders' }, port: 5005 };
  const [yaml, set, undo] = podHelp(at, { container: 'app', javaToolOptions: '-Dx="it\'s"', unknown: [] });
  assert.ok(yaml.text.includes(`value: "-Dx=\\"it's\\" ${jdwpOption(5005)}"`));
  const said = execFileSync('sh', ['-c', set.text.replace(/^kubectl/, 'printf "%s\\n"')], { encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(said, ['--context=dev', '--namespace=shop', 'set', 'env', 'deployment/orders', '--containers=app', `JAVA_TOOL_OPTIONS=-Dx="it's" ${jdwpOption(5005)}`]);
  assert.match(undo.text, /JAVA_TOOL_OPTIONS='-Dx=/);
  assert.match(podHelp(at, { container: 'app', javaToolOptions: null, unknown: [] })[2].text, / JAVA_TOOL_OPTIONS-$/);
  assert.equal(podHelp(at, { container: 'app', javaToolOptions: null, unknown: ['config map x'] }).length, 1, 'not read: no command that would hide its options');
  const inherited = podHelp(at, { container: 'app', javaToolOptions: null, inherited: { value: '-Xmx1g -Da=$(B)' }, unknown: [] });
  assert.ok(inherited[1].text.includes("'-Xmx1g -Da=$$(B) -agentlib"), inherited[1].text);
  assert.match(inherited[2].text, /JAVA_TOOL_OPTIONS-$/);
});

const hasJdk = (() => { try { execFileSync('javac', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
// a server: two workers come to line 9 again and again, a third thread ("health") prints
const SRC = `package demo;

public class Srv {
    public static void main(String[] a) {
        for (String n : new String[] { "w1", "w2" }) new Thread(() -> { for (int i = 0; ; i++) work(n, i); }, n).start();
        while (true) { System.out.println("alive"); nap(50); }
    }
    static void work(String n, int i) {
        int twice = i * 2;
        nap(20);
    }
    static void nap(int ms) { try { Thread.sleep(ms); } catch (InterruptedException e) { } }
}
`;
const REL = 'srv/src/main/java/demo/Srv.java';
function harness() {
  const events = [];
  const dbg = new Debugger({ root, send: (ev) => events.push(ev), resolve: () => REL });
  const until = async (what, find, ms = 30000) => { const end = Date.now() + ms; for (;;) { const i = events.findIndex(find); if (i >= 0) return events.splice(i, 1)[0]; if (Date.now() > end) throw new Error(`no ${what}: ${JSON.stringify(events.slice(-6))}`); await new Promise((r) => setTimeout(r, 20)); } };
  return { dbg, events, until, stop: (id) => until('stop', (e) => e.kind === 'stopped' && (!id || e.session === id)), ended: (id) => until('end', (e) => e.kind === 'session' && e.meta.status === 'ended' && e.meta.id === id) };
}
let out;
async function jvm(suspend = 'n') {
  if (!out) { w(REL, SRC); out = path.join(root, 'srv/classes'); execFileSync('javac', ['-g', '-d', out, path.join(root, REL)]); }
  const port = await freePort();
  const p = spawn('java', [jdwpOption(port).replace('suspend=n', `suspend=${suspend}`), '-cp', out, 'demo.Srv'], { stdio: ['ignore', 'pipe', 'pipe'] });
  p.lines = 0;
  p.stdout.on('data', (d) => { p.lines += String(d).split('alive').length - 1; });
  await new Promise((r) => { p.stdout.once('data', r); });
  if (suspend === 'n') while (!p.lines) await new Promise((r) => setTimeout(r, 20));
  return { p, port, alive: async () => { const n = p.lines; await new Promise((r) => setTimeout(r, 600)); return p.lines - n; } };
}
const opts = { skip: !hasJdk && 'no JDK (javac)', timeout: 120000 };

test('a remote JVM: only the thread at the breakpoint stops, the others go on; detach leaves it running', opts, async () => {
  const j = await jvm();
  const { dbg, stop, ended } = harness();
  try {
    await dbg.setBreakpoints(REL, [9]);
    const { sessions: [s] } = await attach({ kind: 'remote', name: 'srv', host: '127.0.0.1', port: j.port }, { debug: dbg });
    const a = await stop();
    assert.equal(a.location.line, 9);
    assert.ok(await j.alive() > 3, 'the program answers while a thread is stopped');
    assert.equal(dbg.state().sessions[0].status, 'stopped');
    const { threads } = await dbg.command(s.id, 'threads');
    assert.ok(threads.every((t) => /^w[12]$/.test(t.name)), 'only stopped threads: ' + JSON.stringify(threads));
    assert.equal((await dbg.command(s.id, 'evaluate', { threadId: a.threadId, frame: 0, expr: 'n' })).value, `"${a.threadName}"`);
    await dbg.command(s.id, 'next', { threadId: a.threadId });
    // the other worker is there too: both come, one after the other
    const seen = [await stop(), null];
    await dbg.command(s.id, 'continue');
    seen[1] = await stop();
    assert.deepEqual(seen.map((x) => `${x.threadName}`).sort(), ['w1', 'w2']);
    assert.ok(seen.some((x) => x.location.line === 10 && x.threadName === a.threadName), 'the step ended a line further');
    await assert.rejects(dbg.command(s.id, 'pause'), /whole program/);
    // the thread that waits is chosen and goes on: the other one is not lost, it waits in turn
    await new Promise((r) => setTimeout(r, 500));
    const all = (await dbg.command(s.id, 'threads')).threads;
    assert.equal(all.length, 2, JSON.stringify(all));
    assert.deepEqual(all.map((t) => t.current), [true, false]);
    await dbg.command(s.id, 'continue', { threadId: all[1].id });
    assert.equal((await stop()).threadId, all[0].id);
    await new Promise((r) => setTimeout(r, 500));
    assert.equal((await dbg.command(s.id, 'threads')).threads.length, 2);
    dbg.stop(s.id, { terminate: true });
    await ended(s.id);
    await new Promise((r) => setTimeout(r, 800));
    assert.ok(await j.alive() > 3, 'never ended from here');
    // free again: it can be attached to once more, and the workers were let go
    const again = await attach({ kind: 'remote', name: 'srv', host: '127.0.0.1', port: j.port }, { debug: dbg });
    await stop(again.sessions[0].id);
    j.p.kill('SIGKILL');
    assert.match((await ended(again.sessions[0].id)).meta.error, /ended, or the connection/);
  } finally { dbg.stopAll(); j.p.kill('SIGKILL'); }
});

test('the whole program stops when asked; one that waits for the debugger starts', opts, async () => {
  const j = await jvm();
  const { dbg, stop } = harness();
  let q;
  try {
    await dbg.setBreakpoints(REL, [9]);
    await attach({ kind: 'remote', host: '127.0.0.1', port: j.port, suspend: 'all' }, { debug: dbg });
    await stop();
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(await j.alive(), 0);
    dbg.stopAll();
    q = await jvm('y');
    const h2 = harness();
    await h2.dbg.setBreakpoints(REL, [9]);
    await attach({ kind: 'remote', host: '127.0.0.1', port: q.port }, { debug: h2.dbg });
    await h2.stop();
    assert.ok(await q.alive() > 3);
    h2.dbg.stopAll();
  } finally { dbg.stopAll(); j.p.kill('SIGKILL'); q?.p.kill('SIGKILL'); }
});

test('nothing debugs at the port: said, soon', opts, async () => {
  const { dbg, ended } = harness();
  const s = net.createServer(() => {}); // takes the connection and says nothing
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { sessions: [x] } = await attach({ kind: 'remote', name: 'web', host: '127.0.0.1', port: s.address().port }, { debug: dbg });
  assert.match((await ended(x.id)).meta.error, /could not attach to web .*does not answer as a JVM/);
  s.close();
});

test('pods: only allowed contexts, all of a workload or one, forwards end with the session, nothing is changed', opts, async () => {
  const [a, b] = [await jvm(), await jvm()];
  const file = path.join(root, 'kube.json');
  const tpl = { containers: [{ name: 'app', image: 'reg/orders:1', env: [{ name: 'JAVA_TOOL_OPTIONS', value: jdwpOption(5005) }] }] };
  const pod = (name, extra = {}) => ({ metadata: { name, labels: { app: 'orders' }, ...extra }, spec: tpl, status: { phase: 'Running', containerStatuses: [{ ready: true }] } });
  fs.writeFileSync(file, JSON.stringify({
    current: 'prod', contexts: ['dev', 'prod'], namespaces: { dev: 'forbidden', prod: [] }, ports: { 'orders-1': a.port, 'orders-2': b.port },
    objects: { 'dev/shop': { workloads: [{ kind: 'Deployment', metadata: { name: 'orders' }, spec: { replicas: 2, selector: { matchLabels: { app: 'orders' } }, template: { spec: tpl } }, status: { readyReplicas: 2 } }], pods: [pod('orders-1'), pod('orders-2'), pod('orders-0', { deletionTimestamp: 'now' }), { ...pod('other'), metadata: { name: 'other', labels: { app: 'x' } } }] } },
  }));
  const kube = createKube({ settings: () => ({ kubectl: fileURLToPath(new URL('./fake-kubectl.mjs', import.meta.url)), contexts: 'dev\n' }), env: { ...process.env, FAKE_KUBE: file } });
  const { dbg, stop, ended } = harness();
  const calls = () => fs.readFileSync(file + '.log', 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  try {
    assert.deepEqual((await kube.contexts()).map((c) => [c.name, c.allowed, c.current]), [['dev', true, false], ['prod', false, true]]);
    assert.deepEqual(await kube.namespaces('dev'), [], 'may not list them: typed instead');
    const cfg = { kind: 'pod', name: 'orders', context: 'dev', namespace: 'shop', workload: { kind: 'deployment', name: 'orders' }, port: 5005 };
    await assert.rejects(attach({ ...cfg, context: 'prod' }, { debug: dbg, kube }), /prod is not allowed/);
    assert.ok(!calls().some((c) => c.some((x) => x === '--context=prod')), 'not even asked');
    await dbg.setBreakpoints(REL, [9]);
    const r = await attach(cfg, { debug: dbg, kube });
    assert.deepEqual(r.sessions.map((s) => s.label).sort(), ['orders-1', 'orders-2']);
    assert.deepEqual(r.problems, []);
    for (const s of r.sessions) await stop(s.id);
    assert.ok(await a.alive() > 3 && await b.alive() > 3);
    const pids = () => execFileSync('ps', ['-axo', 'ppid=,command='], { encoding: 'utf8' }).split('\n').filter((l) => Number.parseInt(l, 10) === process.pid && l.includes('port-forward'));
    assert.equal(pids().length, 2, pids().join('\n'));
    for (const s of r.sessions) { dbg.stop(s.id); await ended(s.id); }
    await new Promise((x) => setTimeout(x, 1500));
    assert.deepEqual(pids(), [], 'the forwards are gone');
    assert.ok(await a.alive() > 3 && await b.alive() > 3);
    const one = await attach({ ...cfg, pods: 'one' }, { debug: dbg, kube });
    assert.deepEqual(one.sessions.map((s) => s.label), ['orders-1']);
    await assert.rejects(attach({ ...cfg, workload: { kind: 'deployment', name: 'nope' } }, { debug: dbg, kube }), /not found/);
    const verbs = new Set(calls().map((c) => c.find((x) => !x.startsWith('-'))));
    assert.deepEqual([...verbs].sort(), ['config', 'get', 'port-forward'], 'nothing that changes the cluster');
  } finally { dbg.stopAll(); kube.stopAll(); a.p.kill('SIGKILL'); b.p.kill('SIGKILL'); }
});

test('no kubectl: said', async () => {
  await assert.rejects(createKube({ settings: () => ({ kubectl: '/nowhere/kubectl' }) }).contexts(), /was not found/);
});
