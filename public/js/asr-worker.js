// Recognizes speech off the page's thread (voice.js talks to it): start {id, lang, model, words,
// base} → ready; audio {id, pcm} → words {id, words}; stop {id} → words, done. What was said
// while the model still loaded is kept and recognized then.

import { Recognizer, Transcript } from './asr-core.js';

const RATE = 16000;
const NO_WORDS = 20 * RATE; // sound without a word for so long: a new session (tinyasr would keep it all)
let rec = null, loaded = null, said = null, id = 0;
let audio = [], quiet = 0, draining = false;
let work = Promise.resolve();

const get = async (base, name) => {
  const r = await fetch(new URL(name, base), { headers: { 'X-IDE': '1' } });
  if (!r.ok) throw new Error(`${name}: HTTP ${r.status}`);
  return r;
};
const unpacked = async (base, name) => new Uint8Array(await new Response((await get(base, name)).body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());

async function start(m) {
  if (!rec) {
    // relaxed SIMD where the browser has it (faster, the same words)
    const wasm = await (await get(m.base, 'tinyasr-relaxed.wasm')).arrayBuffer().then(async (b) => (WebAssembly.validate(b) ? b : (await get(m.base, 'tinyasr.wasm')).arrayBuffer()));
    rec = new Recognizer(wasm, await unpacked(m.base, 'silero_vad.onnx.gz'));
  }
  if (loaded !== m.model) { loaded = null; rec.load(await unpacked(m.base, m.model)); loaded = m.model; }
  begin(m);
  postMessage({ type: 'ready', id: m.id });
}
let how = null;
function begin(m) {
  how = m;
  rec.start(m.lang, m.words);
  said = new Transcript();
  quiet = 0;
}
const tell = () => postMessage({ type: 'words', id, words: [...said.done, ...said.open] });

/** What came since the last time, in one go: a slow computer catches up. */
function drain() {
  if (!audio.length || !said) return;
  const pcm = new Float32Array(audio.reduce((n, a) => n + a.length, 0));
  let at = 0;
  for (const a of audio) { pcm.set(a, at); at += a.length; }
  audio = [];
  for (let i = 0; i < pcm.length; i += RATE) {
    const part = pcm.subarray(i, i + RATE);
    if (said.apply(rec.push(part))) { quiet = 0; tell(); continue; }
    quiet += part.length;
    if (quiet >= NO_WORDS) { if (said.apply(rec.finish())) tell(); rec.start(how.lang, how.words); quiet = 0; }
  }
}
const then = (fn, m) => { work = work.then(() => (m.id === id ? fn() : null)).catch((e) => postMessage({ type: 'error', id: m.id, error: e.message || String(e) })); };

onmessage = ({ data: m }) => {
  if (m.type === 'start') { id = m.id; audio = []; said = null; then(() => start(m), m); }
  if (m.id !== id) return;
  if (m.type === 'audio') {
    audio.push(m.pcm);
    if (!draining) { draining = true; setTimeout(() => { then(drain, m); work = work.then(() => { draining = false; }); }, 0); }
  }
  // the message was sent: what comes next is a new text
  if (m.type === 'reset') { audio = []; then(() => { if (said) begin(how); postMessage({ type: 'reset', id }); }, m); }
  if (m.type === 'stop') then(() => { drain(); if (said) { if (said.apply(rec.finish())) tell(); said = null; } postMessage({ type: 'done', id }); }, m);
};
