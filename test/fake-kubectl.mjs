#!/usr/bin/env node
// A kubectl for the tests: answers from the JSON file $FAKE_KUBE ({contexts, current, namespaces:
// {ctx: [..] | 'forbidden'}, objects: {"ctx/ns": {workloads, pods}}, ports: {pod: port here}}),
// and forwards a port for real. Every call is written to $FAKE_KUBE.log.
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
if (words[0] === 'get') { const w = o.workloads.find((x) => x.kind.toLowerCase() === words[1] && x.metadata.name === words[2]); if (!w) fail(`Error from server (NotFound): "${words[2]}" not found`); say(w); }
if (words[0] === 'port-forward') {
  const pod = words[1].split('/')[1];
  const to = db.ports[pod];
  if (!to) fail(`error: unable to forward port because pod is not running`);
  const s = net.createServer((c) => { const t = net.connect(to, '127.0.0.1'); c.pipe(t).pipe(c); for (const x of [c, t]) x.on('error', () => { c.destroy(); t.destroy(); }); });
  s.listen(0, '127.0.0.1', () => console.log(`Forwarding from 127.0.0.1:${s.address().port} -> ${argv.at(-1).slice(1)}`));
} else fail(`fake kubectl: ${argv.join(' ')}`);
