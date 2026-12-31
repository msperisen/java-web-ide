// tinyasr (WebAssembly, https://github.com/dkaraush/tinyasr): speech to text for the AI chat's
// input. This wraps its C API: the model in, 16 kHz mono audio in, words out. It runs in the
// worker (asr-worker.js), and in Node for the tests: no DOM here.

const BEAM = 4; // how many readings it weighs; the expected words count only with more than 1
const SCORE = 1.5; // how much expected words are preferred: with more, they turn up unsaid

/** Words as text: a word with `join` goes on without a space (a line break, Chinese). */
export function textOf(words) {
  let s = '';
  for (const w of words) s += (s && !w.join ? ' ' : '') + w.text;
  return s;
}

/**
 * What a live session said so far, from its events: `done` words stay, `open` ones may change
 * (each partial replaces the one before).
 */
export class Transcript {
  constructor() { this.done = []; this.open = []; }
  /** Applies events; true: something changed. */
  apply(events) {
    const before = this.key();
    for (const e of events) {
      if (e.type === 'commit') { this.done.push(...e.words); this.open = []; }
      else if (e.type === 'replace') { this.done = [...e.words]; this.open = []; }
      else if (e.type === 'partial') this.open = [...(e.open || []), ...(e.tail || [])];
    }
    return this.key() !== before;
  }
  key() { return `${textOf(this.done)}\u0000${textOf(this.open)}`; }
  text() { return textOf([...this.done, ...this.open]); }
}

export class Recognizer {
  /** `wasm`: tinyasr.wasm's bytes; `vad`: silero_vad.onnx's (unpacked). */
  constructor(wasm, vad) {
    this.x = new WebAssembly.Instance(new WebAssembly.Module(wasm), { env: { now: () => performance.now() / 1000 } }).exports;
    this.vad = vad;
    this.model = 0;
    this.session = 0;
  }
  mem() { return new Uint8Array(this.x.memory.buffer); }
  put(b) { const p = this.x.tinyasr_alloc(b.length); this.mem().set(b, p); return [p, b.length]; }
  free([p, n]) { this.x.tinyasr_dealloc(p, n); }
  str(p) {
    if (!p) return '';
    const m = this.mem();
    let e = p;
    while (m[e]) e++;
    return new TextDecoder().decode(m.slice(p, e));
  }
  /** Calls make(err, n), which returns a pointer, or 0 and why in err. */
  create(make, what) {
    const err = this.put(new Uint8Array(512));
    const p = make(err[0], err[1]);
    const why = this.str(err[0]);
    this.free(err);
    if (!p) throw new Error(why || what);
    return p;
  }
  pcm(a, f) {
    const p = this.x.tinyasr_alloc(a.length * 4);
    new Float32Array(this.x.memory.buffer, p, a.length).set(a);
    try { return f(p, a.length); } finally { this.x.tinyasr_dealloc(p, a.length * 4); }
  }
  /** The model (.tzf, unpacked) to recognize with, in place of the one before. */
  load(model) {
    this.cancel();
    if (this.model) { this.x.tinyasr_free(this.model); this.model = 0; }
    const m = this.put(model), v = this.put(this.vad);
    try { this.model = this.create((e, n) => this.x.tinyasr_load(m[0], m[1], v[0], v[1], e, n), 'the model did not load'); } finally { this.free(m); this.free(v); }
  }
  /** Listens in `lang` ('de'); `context`: words to expect (names in the code). */
  start(lang, context = '') {
    this.cancel();
    if (!this.model) throw new Error('no model loaded');
    const l = this.put(new TextEncoder().encode(`${lang}\0`));
    try { this.session = this.create((e, n) => this.x.tinyasr_session_new(this.model, l[0], this.x.tinyasr_clock(), BEAM, 0, e, n), `no recognition in ${lang}`); } finally { this.free(l); }
    if (!context) return;
    const c = this.put(new TextEncoder().encode(`${context}\0`));
    this.x.tinyasr_session_set_context(this.session, c[0], c[0], 0, SCORE);
    this.free(c);
  }
  /** Audio (Float32Array, 16 kHz) → events (see Transcript). */
  push(a) {
    if (!this.session) return [];
    return JSON.parse(this.pcm(a, (p, n) => this.str(this.x.tinyasr_session_push(this.session, p, n))) || '[]');
  }
  /** The end: the last events. */
  finish() {
    if (!this.session) return [];
    const ev = JSON.parse(this.str(this.x.tinyasr_session_finish(this.session)) || '[]');
    this.cancel();
    return ev;
  }
  cancel() { if (this.session) { this.x.tinyasr_session_free(this.session); this.session = 0; } }
  /** The memory it takes, in MB. */
  mb() { return this.x.memory.buffer.byteLength / 1e6; }
}
