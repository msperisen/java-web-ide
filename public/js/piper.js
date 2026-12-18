// Piper voices in the page: the worker (piper-worker.js) makes the audio, this plays it (Web
// Audio). It looks like speechSynthesis to the Speaker (speech.js): speak(u) with u = {text,
// voice, rate, onend, onerror}, cancel(), speaking, pending; prepare(u) makes the audio of what
// comes next while this plays, so there is no pause between paragraphs.

import { rel } from './api.js';

export class PiperSynth {
  constructor({ onError = () => {} } = {}) {
    this.onError = onError;
    this.worker = null;
    this.seq = 0;
    this.waiting = new Map(); // message id -> { resolve, reject }
    this.made = new Map(); // key -> Promise<{ pcm, sampleRate }> (what comes next)
    this.current = null; // the utterance being made or played
    this.source = null;
    this.ctx = null;
  }
  get speaking() { return !!this.current; }
  get pending() { return false; }
  getVoices() { return []; }

  /** On a click or a key: browsers let a page play sound only once the person did something. */
  unlock() {
    try {
      this.ctx ||= new (globalThis.AudioContext || globalThis.webkitAudioContext)();
      if (this.ctx.state === 'suspended') this.ctx.resume();
    } catch { /* no Web Audio */ }
  }
  call(msg) {
    if (!this.worker) {
      this.worker = new Worker(rel('js/piper-worker.js'));
      this.worker.postMessage({ type: 'init', base: rel('') });
      this.worker.onmessage = ({ data }) => {
        const w = this.waiting.get(data.id);
        if (!w) return;
        this.waiting.delete(data.id);
        if (data.error) w.reject(new Error(data.error)); else w.resolve(data);
      };
      this.worker.onerror = (e) => { for (const w of this.waiting.values()) w.reject(new Error(e.message || 'the Piper worker failed')); this.waiting.clear(); this.worker = null; };
    }
    const id = ++this.seq;
    return new Promise((resolve, reject) => { this.waiting.set(id, { resolve, reject }); this.worker.postMessage({ ...msg, id }); });
  }
  /** Loads a voice (its model into the worker), e.g. after it was downloaded: the first piece then starts sooner. */
  load(voice) { return this.call({ type: 'load', voice }); }
  audio(u) {
    const key = `${u.voice}\u0000${u.rate}\u0000${u.text}`;
    if (!this.made.has(key)) {
      const p = this.call({ type: 'speak', voice: u.voice, text: u.text, rate: u.rate });
      p.catch(() => this.made.delete(key));
      this.made.set(key, p);
      while (this.made.size > 3) this.made.delete(this.made.keys().next().value);
    }
    return this.made.get(key);
  }
  prepare(u) { this.audio(u).catch(() => {}); }
  speak(u) {
    this.unlock();
    this.current = u;
    const done = (fn, arg) => { if (this.current !== u) return; this.current = null; this.source = null; fn?.(arg); };
    this.audio(u).then(({ pcm, sampleRate }) => {
      if (this.current !== u) return;
      const ctx = this.ctx;
      if (!ctx) return done(u.onerror, { error: 'no Web Audio' });
      const buf = ctx.createBuffer(1, pcm.length, sampleRate);
      buf.copyToChannel(pcm, 0);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
      src.onended = () => done(u.onend);
      this.source = src;
      src.start();
    }, (e) => { this.onError(e); done(u.onerror, { error: e.message }); });
  }
  cancel() {
    const src = this.source;
    this.current = null;
    this.source = null;
    this.made.clear();
    try { src?.stop(); } catch { /* ended */ }
  }
}
