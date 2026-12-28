// Changing values while a program is stopped (debugger/IdeDebugger.java: setValue, text), against
// a real JVM: the program itself prints what it has afterwards. Needs a JDK (javac).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Debugger, freePort, jdwpArg } from '../server/debug.js';

const hasJdk = (() => { try { execFileSync('javac', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const SRC = `package demo;
import java.math.BigDecimal;
import java.util.*;
public class Vals {
    enum Status { OPEN, PAID }
    static int made = 1;
    String label = "old"; final int fixed = 7; Status status = Status.OPEN; Status none; Integer boxed = 5; Object any = "text";
    BigDecimal price = new BigDecimal("1.50");
    public static void main(String[] args) {
        Vals v = new Vals();
        int i = 1; long l = 2L; double d = 1.5; boolean b = false; char c = 'a'; byte by = 1; String s = "hi"; String nul = null;
        int[] arr = {1, 2, 3};
        List<String> list = new ArrayList<>(List.of("a", "b"));
        List<Integer> fixedList = List.of(1, 2);
        Map<String, Integer> map = new LinkedHashMap<>(Map.of("k y", 1));
        Set<String> set = new LinkedHashSet<>(List.of("only"));
        String big = "x".repeat(3000);
        System.out.println("stop"); // BREAK
        System.out.println(String.join("|", "" + i, "" + l, "" + d, "" + b, "" + c, "" + by, s, "" + nul, Arrays.toString(arr), "" + list, "" + map, v.label, "" + v.status, "" + v.none, "" + v.boxed, "" + v.any, "" + v.price, "" + made));
    }
}
`;

test('changing values: every simple type, elements, entries, what cannot be changed', { skip: !hasJdk && 'no JDK (javac)', timeout: 60000 }, async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ide-vals-')));
  const rel = 'src/main/java/demo/Vals.java', file = path.join(root, rel), out = path.join(root, 'out');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, SRC);
  execFileSync('javac', ['-g', '-d', out, file]);
  let onStop, onEnd;
  const stopped = new Promise((r) => { onStop = r; }), ended = new Promise((r) => { onEnd = r; });
  const dbg = new Debugger({ root, resolve: () => rel, send: (ev) => { if (ev.kind === 'stopped') onStop(ev); if (ev.kind === 'session' && ev.meta.status === 'ended') onEnd(); } });
  await dbg.setBreakpoints(rel, [SRC.split('\n').findIndex((x) => x.includes('// BREAK')) + 1]);
  const port = await freePort();
  const jvm = spawn('java', [jdwpArg(port), '-cp', out, 'demo.Vals'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let printed = '';
  jvm.stdout.on('data', (x) => { printed += x; });
  try {
    dbg.start({ id: 's', label: 'Vals', port, timeout: 20000 });
    const { threadId } = await stopped;
    const cmd = (c, args) => dbg.command('s', c, { threadId, frame: 0, ...args });
    const get = (expr) => cmd('evaluate', { expr });
    const set = async (expr, value) => { const v = await get(expr); assert.ok(v.place, `${expr} can be changed (${v.error || v.value})`); return (await cmd('setValue', { place: v.place, value })).value; };
    const bad = async (expr, value, why) => assert.rejects(set(expr, value), why);

    // the rows say what may be changed, and how an expression gets to them
    const rows = Object.fromEntries((await cmd('variables', { ref: (await cmd('scopes')).ref })).variables.map((x) => [x.name, x]));
    assert.deepEqual(['i', 's', 'nul', 'b'].map((n) => rows[n].edit), ['int', 'String', 'String', 'boolean']);
    assert.ok(!rows.v.place && !rows.list.place && rows.i.seg === 'i', 'objects are not simple values');
    const fields = Object.fromEntries((await cmd('variables', { ref: rows.v.ref })).variables.map((x) => [x.name, x]));
    assert.ok(!fields.fixed.place, 'a final field');
    assert.deepEqual([fields.status.edit, fields.none.edit, fields.any.edit, fields.label.seg], ['Status', 'Status', 'String', '.label']);
    const entry = (await cmd('variables', { ref: rows.map.ref })).variables[0];
    assert.deepEqual([entry.name, entry.seg, entry.edit], ['"k y"', '["k y"]', 'Integer']);
    const only = (await cmd('variables', { ref: rows.set.ref })).variables[0];
    assert.ok(!only.place && only.seg === '[0]', 'a set’s element: read only');
    assert.equal((await get('set[0]')).value, '"only"');

    assert.equal(await set('i', '0x10'), '16');
    await set('l', '9_000L'); await set('d', '2.25'); await set('b', 'true'); await set('c', "'z'"); await set('by', '-128');
    assert.equal(await set('s', '"a \\"b\\" \\u0041"'), '"a \\"b\\" A"');
    await set('nul', 'no quotes'); // the text itself
    await set('arr[1]', '20'); await set('list[1]', '"B"'); await set('map["k y"]', '42');
    await set('v.label', 'null'); await set('v.status', 'PAID'); await set('v.none', 'Status.OPEN');
    await set('v.boxed', '6'); await set('v.any', '"other"'); await set('v.price', '9.99'); await set('made', '3');

    await bad('i', '3000000000', /too large for int/);
    await bad('i', 'null', /cannot be null/);
    await bad('i', 'abc', /not a value for int/);
    await bad('b', 'yes', /true or false/);
    await bad('s', '"open', /closing " is missing/);
    await bad('v.status', 'GONE', /one of OPEN, PAID/);
    await bad('fixedList[0]', '9', /cannot be changed/);
    assert.match((await get('map["nope"]')).error, /no key/);
    assert.match((await get('v.nope.x')).error, /no field nope/);

    const big = await get('big');
    assert.ok(big.value.length < 2100 && big.long, 'a long string shows cut');
    assert.equal((await cmd('text', { ref: big.long })).text.length, 3000, 'and is copied whole');
    assert.equal((await cmd('text', { ref: rows.list.ref })).text, '[a, B]');

    await dbg.setBreakpoints(rel, []);
    const old = rows.i.place;
    await cmd('continue');
    await ended;
    await assert.rejects(cmd('setValue', { place: old, value: '1' }));
    if (jvm.exitCode === null) await new Promise((r) => jvm.on('close', r));
    assert.equal(printed.trim().split('\n').at(-1), '16|9000|2.25|true|z|-128|a "b" A|no quotes|[1, 20, 3]|[a, B]|{k y=42}|null|PAID|OPEN|6|other|9.99|3');
  } finally {
    dbg.stopAll();
    jvm.kill();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
