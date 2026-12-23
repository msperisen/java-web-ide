#!/usr/bin/env node
// A kubectl for the tests: answers from the JSON file $FAKE_KUBE ({contexts, current, namespaces:
// {ctx: [..] | 'forbidden'}, objects: {"ctx/ns": {workloads, pods}}, ports: {pod: port here}}),
// forwards a port for real, and patches env entries as a cluster would (`slow`: the pods stay old). Every call is written to $FAKE_KUBE.log.
import fs from 'node:fs';
import net from 'node:net';
const file = process.env.FAKE_KUBE;
const db = JSON.parse(fs.readFileSync(file, 'utf8'));
const argv = process.argv.slice(2);
fs.appendFileSync(file + '.log', JSON.stringify(argv) + '\n');
const opt = (n) => argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const words = argv.filter((a, i) => !a.startsWith('-') && argv[i - 1] !== '-o');
const say = (o) => { process.stdout.write(JSON.stringify(o)); process.exit(0); };
const fail = (m) => { process.stderr.write(m + '\n'); process.exit(1); };
if (words[0] === 'config') say({ 'current-context': db.current, contexts: db.contexts.map((c) => ({ name: c, context: { cluster: c, namespace: 'shop' } })) });
const ctx = opt('context'), ns = opt('namespace');
if (words[1] === 'namespaces') {
  const n = db.namespaces[ctx];
  if (n === 'forbidden') fail('Error from server (Forbidden): namespaces is forbidden: User "x" cannot list resource "namespaces"');
  say({ items: n.map((name) => ({ metadata: { name } })) });
}
const o = db.objects[`${ctx}/${ns}`] || { workloads: [], pods: [] };
if (words[1] === 'deployments,statefulsets') say({ items: o.workloads });
if (words[1] === 'pods') { const [k, v] = opt('selector').split('='); say({ items: o.pods.filter((p) => p.metadata.labels?.[k] === v) }); }
if (words[1] === 'configmap') { const m = o.configmaps?.[words[2]]; if (m === 'forbidden') fail('Error from server (Forbidden): configmaps is forbidden'); if (!m) fail(`Error from server (NotFound): configmaps "${words[2]}" not found`); say({ data: m }); }
if (words[0] === 'patch') {
  const w = o.workloads.find((x) => x.kind.toLowerCase() === words[1] && x.metadata.name === words[2]);
  const p = JSON.parse(opt('patch'));
  if (p.metadata.resourceVersion !== w.metadata.resourceVersion) fail('Error from server (Conflict): the object has been modified');
  w.metadata.resourceVersion = String(Number(w.metadata.resourceVersion || 0) + 1);
  w.metadata.annotations ||= {};
  for (const [k, v] of Object.entries(p.metadata.annotations)) if (v === null) delete w.metadata.annotations[k]; else w.metadata.annotations[k] = v;
  for (const pc of p.spec?.template.spec.containers || []) {
    const c = w.spec.template.spec.containers.find((x) => x.name === pc.name);
    for (const e of pc.env) {
      c.env ||= [];
      const i = c.env.findIndex((x) => x.name === e.name);
      if (e.$patch === 'delete') { c.env.splice(i, 1); continue; }
      const m = { ...(i >= 0 ? c.env[i] : {}), ...e };
      for (const k of Object.keys(m)) if (m[k] === null) delete m[k];
      if (i >= 0) c.env[i] = m; else c.env.push(m);
    }
    if (!db.slow) for (const q of o.pods) if (q.metadata.labels?.app === w.metadata.name) q.spec = structuredClone(w.spec.template.spec);
  }
  fs.writeFileSync(file, JSON.stringify(db));
  console.log(`${words[1]}/${words[2]} patched`);
  process.exit(0);
}
if (words[0] === 'get') { const w = o.workloads.find((x) => x.kind.toLowerCase() === words[1] && x.metadata.name === words[2]); if (!w) fail(`Error from server (NotFound): "${words[2]}" not found`); say(w); }
if (words[0] === 'port-forward') {
  const pod = words[1].split('/')[1];
  const to = db.ports[pod];
  if (!to) fail(`error: unable to forward port because pod is not running`);
  const s = net.createServer((c) => { const t = net.connect(to, '127.0.0.1'); c.pipe(t).pipe(c); for (const x of [c, t]) x.on('error', () => { c.destroy(); t.destroy(); }); });
  s.listen(0, '127.0.0.1', () => console.log(`Forwarding from 127.0.0.1:${s.address().port} -> ${argv.at(-1).slice(1)}`));
} else fail(`fake kubectl: ${argv.join(' ')}`);
