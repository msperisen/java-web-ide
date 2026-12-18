// Piper in a worker: text → phonemes (espeak-ng, as WebAssembly: piper_phonemize) → the voice's
// ids → the voice's ONNX model (onnxruntime-web, WebAssembly) → audio (mono PCM). A classic
// worker: both runtimes are plain scripts, served by the IDE (/tts/…), the voices too
// (/api/tts/voices/<id>/model|config, downloaded by the server once). Nothing from the network.
//
// Messages: {type: 'init', base} first (the page's base URL); {type: 'speak', id, voice, text,
// rate} → {id, pcm, sampleRate} or {id, error}; {type: 'load', id, voice} → {id} when ready.
/* global ort, createPiperPhonemize */

let base = '';
let boot = null;
const phon = {};
const sessions = new Map(); // voice -> Promise<{ session, config }> (the last two)

self.onmessage = async ({ data: m }) => {
  if (m.type === 'init') { base = m.base; return; }
  try {
    if (m.type === 'load') { await sessionOf(m.voice); self.postMessage({ id: m.id }); return; }
    if (m.type === 'speak') {
      const { pcm, sampleRate } = await speak(m.voice, m.text, m.rate);
      self.postMessage({ id: m.id, pcm, sampleRate }, [pcm.buffer]);
    }
  } catch (e) {
    self.postMessage({ id: m.id, error: e?.message || String(e) });
  }
};

function start() {
  boot ||= (async () => {
    importScripts(base + 'tts/ort/ort.wasm.min.js', base + 'tts/piper/piper_phonemize.js');
    ort.env.wasm.wasmPaths = base + 'tts/ort/';
    // threads only where the page may share memory (cross-origin isolated); else one
    ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
    const get = (f) => fetch(base + 'tts/piper/' + f).then((r) => { if (!r.ok) throw new Error(`${f}: HTTP ${r.status}`); return r.arrayBuffer(); });
    const [wasm, data] = await Promise.all([get('piper_phonemize.wasm'), get('piper_phonemize.data')]);
    phon.module = await WebAssembly.compile(wasm);
    phon.data = data; // espeak-ng's data (all languages)
  })();
  return boot;
}

const api = (voice, kind) => fetch(`${base}api/tts/voices/${encodeURIComponent(voice)}/${kind}`, { headers: { 'X-IDE': '1' } })
  .then((r) => { if (!r.ok) throw new Error(r.status === 404 ? `the voice ${voice} is not downloaded` : `${voice}: HTTP ${r.status}`); return r; });

function sessionOf(voice) {
  if (!sessions.has(voice)) {
    const p = (async () => {
      await start();
      const config = await (await api(voice, 'config')).json();
      const model = await (await api(voice, 'model')).arrayBuffer();
      const session = await ort.InferenceSession.create(model, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
      return { session, config };
    })();
    p.catch(() => sessions.delete(voice));
    sessions.set(voice, p);
    // two voices at most (German, English): the oldest goes
    while (sessions.size > 2) {
      const [old, sp] = sessions.entries().next().value;
      sessions.delete(old);
      sp.then((x) => x.session.release?.(), () => {});
    }
  }
  return sessions.get(voice);
}

/** The phoneme ids of each sentence of `text` (piper_phonemize prints a line per sentence). */
function phonemize(text, espeakVoice) {
  const out = [];
  return createPiperPhonemize({
    noInitialRun: true,
    print: (line) => { try { const ids = JSON.parse(line).phoneme_ids; if (ids?.length) out.push(ids); } catch { /* not ours */ } },
    printErr: () => {},
    locateFile: (f) => base + 'tts/piper/' + f,
    getPreloadedPackage: () => phon.data.slice(0),
    instantiateWasm: (imports, done) => { WebAssembly.instantiate(phon.module, imports).then((inst) => done(inst, phon.module)); return {}; },
  }).then((mod) => {
    mod.callMain(['-l', espeakVoice, '--input', JSON.stringify([{ text }]), '--espeak_data', '/espeak-ng-data']);
    return out;
  });
}

async function speak(voice, text, rate = 1) {
  const { session, config } = await sessionOf(voice);
  const sentences = await phonemize(text.trim(), config.espeak.voice);
  const inf = config.inference || {};
  const sampleRate = config.audio.sample_rate;
  const pause = Math.round(sampleRate * 0.2); // between sentences
  const parts = [];
  for (const ids of sentences) {
    const feeds = {
      input: new ort.Tensor('int64', BigInt64Array.from(ids, BigInt), [1, ids.length]),
      input_lengths: new ort.Tensor('int64', BigInt64Array.from([BigInt(ids.length)]), [1]),
      scales: new ort.Tensor('float32', Float32Array.from([inf.noise_scale ?? 0.667, (inf.length_scale ?? 1) / (Number(rate) || 1), inf.noise_w ?? 0.8]), [3]),
    };
    if ((config.num_speakers || 1) > 1) feeds.sid = new ort.Tensor('int64', BigInt64Array.from([0n]), [1]);
    const { output } = await session.run(feeds);
    parts.push(output.data);
  }
  const n = parts.reduce((a, p) => a + p.length, 0) + pause * Math.max(0, parts.length - 1);
  const pcm = new Float32Array(n);
  let at = 0;
  for (const [i, p] of parts.entries()) { if (i) at += pause; pcm.set(p, at); at += p.length; }
  return { pcm, sampleRate };
}
