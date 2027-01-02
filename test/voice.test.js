// Voice input: the recognizer's download (server/asr.js), its words (public/js/asr-core.js) and
// where they go in the input (public/js/dictation.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Transcript, textOf } from '../public/js/asr-core.js';
import { Dictation } from '../public/js/dictation.js';
import { micProblem } from '../public/js/voice.js';
import { holding, QUICK } from '../public/js/hold.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asr-'));
process.env.XDG_CACHE_HOME = tmp;
const { Asr, FILES, LANGUAGES } = await import('../server/asr.js');

const w = (...texts) => texts.map((text) => ({ text }));
/** A text field; type(): as a person would. */
const field = (value = '', start = value.length, end = start) => ({ value, selectionStart: start, selectionEnd: end,
  put(to) { if (to) { this.value = to.value; this.selectionStart = to.start; this.selectionEnd = to.end; } return this.value; },
  type(t) { this.value = this.value.slice(0, this.selectionStart) + t + this.value.slice(this.selectionEnd); this.selectionStart = this.selectionEnd = this.selectionStart + t.length; } });

test('the words of a session: open ones change until they are final', () => {
  const t = new Transcript();
  assert.equal(t.apply([{ type: 'partial', open: w('Hello'), tail: w('wold') }]), true);
  assert.equal(t.text(), 'Hello wold');
  assert.equal(t.apply([{ type: 'partial', open: w('Hello', 'world'), tail: [] }]), true);
  assert.equal(t.apply([{ type: 'eou', at: 1, p: 0.9 }]), false, 'nothing new');
  t.apply([{ type: 'commit', words: w('Hello', 'world.') }, { type: 'partial', open: [], tail: w('Next') }]);
  assert.equal(t.text(), 'Hello world. Next');
  assert.equal(textOf([{ text: 'a' }, { text: '\n', join: true }, { text: 'b', join: true }]), 'a\nb');
});

test('dictated at the cursor, replaced while it changes, with the spaces it needs', () => {
  const f = field('Please  now', 7);
  const d = new Dictation(f);
  assert.equal(f.put(d.update(w('add'), f)), 'Please add now');
  assert.equal(f.put(d.update(w('at', 'a', 'test'), f)), 'Please at a test now');
  assert.equal(f.selectionStart, 'Please at a test'.length);
  assert.equal(d.update(w('at', 'a', 'test'), f), null, 'the same: nothing to do');

  const g = field('Fix this');
  const e = new Dictation(g);
  assert.equal(e.update([], g), null, 'nothing said: untouched');
  assert.equal(g.put(e.update(w('bug.'), g)), 'Fix this bug.');
  const s = field('one two three', 4, 7);
  assert.equal(s.put(new Dictation(s).update(w('2'), s)), 'one 2 three', 'a selection is replaced');
});

test('typed or corrected meanwhile: that stays, only later words go in, at the cursor', () => {
  const f = field();
  const d = new Dictation(f);
  f.put(d.update(w('Run', 'the', 'Madenbild'), f));
  f.value = 'Run the Maven build';
  f.selectionStart = f.selectionEnd = f.value.length;
  assert.equal(f.put(d.update(w('Run', 'the', 'Madenbild', 'and', 'the', 'tests.'), f)), 'Run the Maven build and the tests.');
  f.type(' (all)');
  assert.equal(f.put(d.update(w('Run', 'the', 'Madenbild', 'and', 'the', 'tests.', 'Thanks.'), f)), 'Run the Maven build and the tests. (all) Thanks.');
});

test('a cursor moved away stays where it is', () => {
  const f = field('start ');
  const d = new Dictation(f);
  f.put(d.update(w('one'), f));
  f.selectionStart = f.selectionEnd = 2;
  f.put(d.update(w('one', 'two'), f));
  assert.deepEqual([f.value, f.selectionStart], ['start one two', 2]);
});

test('after a send the next words are a new text', () => {
  const f = field();
  f.put(new Dictation(f).update(w('First.'), f));
  f.value = ''; f.selectionStart = f.selectionEnd = 0;
  const d = new Dictation(f);
  assert.equal(f.put(d.update(w('Second.'), f)), 'Second.');
});

test('why there is no microphone', () => {
  const ok = { isSecureContext: true, navigator: { mediaDevices: { getUserMedia() {} } }, AudioWorkletNode: class {} };
  assert.equal(micProblem(ok), null);
  assert.match(micProblem({ ...ok, isSecureContext: false }), /https or localhost/);
  assert.match(micProblem({ ...ok, navigator: {} }), /no access/);
});

const hash = (b) => crypto.createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex');
/** The files of tinyasr, small, with their hashes; `fetchImpl` serves them. */
function fake(change = (n, b) => b) {
  const data = Object.fromEntries(Object.keys(FILES).map((n) => [n, Buffer.from(`the file ${n}`)]));
  const files = Object.fromEntries(Object.entries(FILES).map(([n, [dir]]) => [n, [dir, data[n].length, hash(data[n])]]));
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    const n = url.split('/').pop();
    return { ok: true, status: 200, body: (async function* () { const b = change(n, data[n]); yield b.subarray(0, 4); yield b.subarray(4); })() };
  };
  return { files, urls, fetchImpl, data };
}
const until = async (fn) => { for (let i = 0; i < 200 && !fn(); i++) await new Promise((r) => setTimeout(r, 5)); assert.ok(fn()); };
const lang = (a, id) => a.list().languages.find((l) => l.id === id);

test('download: a wrong file is refused, nothing half stays; again, then served; the next language only its model; remove', async () => {
  const bad = fake((n, b) => (n === 'fr-de.tzf.gz' ? Buffer.from('something else') : b));
  const a = new Asr(bad);
  assert.throws(() => a.download('xx'), /not a language/);
  assert.equal(lang(a, 'de').installed, false);
  assert.deepEqual(a.download('de'), { started: true });
  assert.deepEqual(a.download('de'), { started: true }, 'not twice');
  await until(() => lang(a, 'de').download?.error);
  assert.match(lang(a, 'de').download.error, /not the file expected/);
  const dir = path.join(tmp, 'tinyasr', a.list().rev);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['silero_vad.onnx.gz', 'tinyasr-relaxed.wasm', 'tinyasr.wasm']);
  assert.equal(a.file('fr-de.tzf.gz'), null);

  const good = fake();
  const b = new Asr(good);
  b.download('de');
  await until(() => lang(b, 'de').installed && !lang(b, 'de').download);
  assert.equal(good.urls.length, 1, 'only what was missing');
  assert.match(good.urls[0], /^https:\/\/raw\.githubusercontent\.com\/dkaraush\/tinyasr\/[0-9a-f]{40}\/models\/fr-de\.tzf\.gz$/);
  assert.deepEqual(fs.readFileSync(b.file('fr-de.tzf.gz')), good.data['fr-de.tzf.gz']);
  assert.deepEqual(b.download('de'), { installed: true });
  assert.equal(lang(b, 'en').installed, false);
  assert.throws(() => b.file('../../secret'), /no such file/);
  assert.throws(() => b.file('constructor'), /no such file/);
  await b.remove('de');
  assert.equal(lang(b, 'de').installed, false);
  assert.ok(b.file('tinyasr.wasm'), 'the recognizer stays');
});

test('every language has its files', () => {
  for (const l of LANGUAGES) assert.ok(FILES[l.model], l.id);
  for (const [n, [, size, h]] of Object.entries(FILES)) assert.ok(size > 0 && /^[0-9a-f]{40}$/.test(h), n);
});

test('the microphone held: a click, a release, lost, cancelled; once', () => {
  const press = () => {
    const win = new EventTarget(), got = [];
    let at = 1000;
    holding(win, 7, { now: () => at, release: (r) => got.push(r), cancel: () => got.push('cancel') });
    const fire = (type, props = {}) => { const e = Object.assign(new Event(type, { cancelable: true }), props); win.dispatchEvent(e); return e; };
    return { got, fire, wait: (ms) => { at += ms; } };
  };
  let p = press();
  p.wait(QUICK - 1); p.fire('pointerup', { pointerId: 7 }); p.fire('pointerup', { pointerId: 7 });
  assert.deepEqual(p.got, [{ quick: true, lost: false }]);
  p = press();
  p.wait(QUICK); p.fire('pointerup', { pointerId: 8 });
  assert.deepEqual(p.got, [], 'another finger');
  p.fire('pointerup', { pointerId: 7 }); p.fire('blur');
  assert.deepEqual(p.got, [{ quick: false, lost: false }]);
  p = press();
  p.wait(2000); p.fire('blur');
  assert.deepEqual(p.got, [{ quick: false, lost: true }]);
  p = press();
  p.fire('keydown', { key: 'a' });
  assert.equal(p.fire('keydown', { key: 'Escape' }).defaultPrevented, true);
  p.fire('pointerup', { pointerId: 7 });
  assert.deepEqual(p.got, ['cancel']);
});
