// server/run.js and server/debug.js: which classes can run, configurations, and the debugger
// (debugger/IdeDebugger.java) attached to a real JVM: a breakpoint, the stack, variables,
// collections, values by name, stepping, the end. The JVM part needs a JDK (javac); without one
// it is skipped.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mainClasses, parseEnv, normalizeConfig } from '../server/run.js';
import { Debugger, freePort, jdwpArg, packageOf } from '../server/debug.js';
import { exprAt } from '../public/js/debug-expr.js';

let root;
const w = (rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };

before(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ide-run-')));
  w('pom.xml', '<project/>');
  w('app/pom.xml', '<project/>');
  w('app/src/main/java/acme/App.java', 'package acme;\n\n@SpringBootApplication\npublic class App {\n  public static void main(String[] args) {}\n}\n');
  w('app/src/main/groovy/acme/Tool.groovy', 'package acme\nclass Tool {\n  static main(args) { println "hi" }\n}\n');
  w('app/src/main/java/acme/Plain.java', 'package acme;\nclass Plain { void main2() {} }\n');
  w('app/src/test/java/acme/AppTest.java', 'package acme;\nclass AppTest { public static void main(String[] a) {} }\n');
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

test('mainClasses: main methods (Java, Groovy) and Spring Boot applications under src/main', () => {
  const m = mainClasses(root);
  assert.deepEqual(m.map((x) => x.className), ['acme.App', 'acme.Tool']);
  assert.equal(m[0].spring, true);
  assert.equal(m[0].module, 'app');
  assert.equal(m[1].path, 'app/src/main/groovy/acme/Tool.groovy');
});

test('configurations: environment, checks', () => {
  assert.deepEqual(parseEnv('A=1 B="two words" junk C='), { A: '1', B: 'two words', C: '' });
  assert.equal(normalizeConfig({ mainClass: 'acme.App' }).name, 'App');
  assert.throws(() => normalizeConfig({ mainClass: 'not a class' }), /which class/);
  assert.equal(packageOf('// x\npackage a.b.c;\nclass X {}'), 'a.b.c');
  assert.equal(packageOf('class X {}'), '');
  assert.match(jdwpArg(5005), /suspend=y,address=127\.0\.0\.1:5005$/);
});

test('exprAt: the name under the mouse, with what leads to it', () => {
  const line = '        return items.get(0).name + order.customer.name;';
  assert.deepEqual(exprAt(line, line.indexOf('items') + 2), { text: 'items', start: 16, end: 21 });
  assert.equal(exprAt(line, line.indexOf('customer') + 1).text, 'order.customer');
  assert.equal(exprAt(line, line.lastIndexOf('name') + 1).text, 'order.customer.name');
  assert.equal(exprAt(line, line.indexOf('get') + 1), null); // a call
  assert.equal(exprAt(line, line.indexOf('return') + 1), null); // a keyword
  assert.equal(exprAt(line, 3), null); // blank
});

const hasJdk = (() => { try { execFileSync('javac', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

test('the debugger: breakpoint, stack, variables, values, step, end', { skip: !hasJdk && 'no JDK (javac)', timeout: 120000 }, async () => {
  const src = 'package demo;\n\nimport java.util.*;\n\npublic class Hello {\n    int count = 2;\n    public static void main(String[] args) {\n        Hello h = new Hello();\n        List<String> names = new ArrayList<>(List.of("a", "b"));\n        for (int i = 0; i < h.count; i++) {\n            String s = "n" + i;\n            System.out.println(s + names);\n        }\n    }\n}\n';
  w('demo/src/main/java/demo/Hello.java', src);
  const out = path.join(root, 'demo/target/classes');
  execFileSync('javac', ['-g', '-d', out, path.join(root, 'demo/src/main/java/demo/Hello.java')]);
  const events = [];
  let wake = () => {};
  const dbg = new Debugger({ root, send: (ev) => { events.push(ev); wake(); }, resolve: (loc) => (loc.className === 'demo.Hello' ? 'demo/src/main/java/demo/Hello.java' : null) });
  const next = (kind) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`no ${kind} event: ${JSON.stringify(events.slice(-5))}`)), 60000);
    const look = () => { const i = events.findIndex((e) => e.kind === kind || (kind === 'ended' && e.kind === 'session' && e.meta.status === 'ended')); if (i >= 0) { clearTimeout(t); const [e] = events.splice(i, 1); resolve(e); } else wake = look; };
    look();
  });
  await dbg.setBreakpoints('demo/src/main/java/demo/Hello.java', [11]);
  const port = await freePort();
  const jvm = spawn('java', [jdwpArg(port), '-cp', out, 'demo.Hello'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let printed = '';
  jvm.stdout.on('data', (d) => { printed += d; });
  try {
    dbg.start({ id: 's1', label: 'Hello', port, timeout: 20000 });
    const stop = await next('stopped');
    assert.equal(stop.location.line, 11);
    assert.equal(stop.location.path, 'demo/src/main/java/demo/Hello.java');
    const stack = await dbg.command('s1', 'stack', { threadId: stop.threadId });
    assert.equal(stack.frames[0].method, 'main');
    assert.equal(stack.frames[0].path, 'demo/src/main/java/demo/Hello.java');
    const sc = await dbg.command('s1', 'scopes', { threadId: stop.threadId, frame: 0 });
    const vars = (await dbg.command('s1', 'variables', { ref: sc.ref })).variables;
    assert.deepEqual(vars.map((v) => v.name), ['args', 'h', 'names', 'i']);
    const names = vars.find((v) => v.name === 'names');
    assert.equal(names.value, 'ArrayList size=2');
    const elems = (await dbg.command('s1', 'variables', { ref: names.ref })).variables;
    assert.deepEqual(elems.slice(0, 2).map((v) => `${v.name}=${v.value}`), ['[0]="a"', '[1]="b"']);
    assert.equal((await dbg.command('s1', 'evaluate', { threadId: stop.threadId, frame: 0, expr: 'h.count' })).value, '2');
    assert.equal((await dbg.command('s1', 'evaluate', { threadId: stop.threadId, frame: 0, expr: 'names[1]' })).value, '"b"');
    assert.match((await dbg.command('s1', 'evaluate', { threadId: stop.threadId, frame: 0, expr: 'nope' })).error, /no variable nope/);
    await dbg.command('s1', 'next', { threadId: stop.threadId });
    const stepped = await next('stopped');
    assert.equal(stepped.location.line, 12);
    assert.equal((await dbg.command('s1', 'evaluate', { threadId: stepped.threadId, frame: 0, expr: 's' })).value, '"n0"');
    // no breakpoints any more: it runs to the end
    await dbg.setBreakpoints('demo/src/main/java/demo/Hello.java', []);
    await dbg.command('s1', 'continue');
    await next('ended');
    await new Promise((r) => (jvm.exitCode !== null ? r() : jvm.on('close', r)));
    assert.equal(printed.split('\n').filter((l) => /^n\d/.test(l)).length, 2);
  } finally {
    dbg.stopAll();
    jvm.kill();
  }
});
