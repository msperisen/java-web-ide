// Voice input in the page: the microphone (mic-worklet.js) into the recognizer (asr-worker.js),
// its words to the AI chat. The sound stays in this browser and is not kept.

import { rel } from './api.js';

const NO_SOUND = 2 * 16000; // so much silence (all zeros) from the start: something is off
const IDLE_MS = 60_000; // no word for so long: the microphone goes off

/** Why this page may not use a microphone; null: it may. */
export function micProblem(w = globalThis) {
  if (w.isSecureContext === false) return 'Browsers allow the microphone only on https or localhost: open the IDE through one of them (e.g. forward its port to localhost).';
  if (!w.navigator?.mediaDevices?.getUserMedia || !w.AudioWorkletNode) return 'This browser gives no access to a microphone.';
  return null;
}
const micError = (e) => ({
  NotAllowedError: 'The microphone is not allowed: allow it for this page in the browser (and in the system’s privacy settings).',
  NotFoundError: 'No microphone found.',
  NotReadableError: 'The microphone cannot be opened (does another program use it?).',
}[e.name] || `Microphone: ${e.message}`);

export class Voice {
  /** `onWords(words)`: all words so far; `onState()`: `state` changed; `onDone()`: stopped, and
   *  the last words are in; `onError(text)`. */
  constructor({ onWords, onState, onError, onDone = () => {} }) {
    Object.assign(this, { onWords, onState, onError, onDone });
    this.state = 'off'; // 'off' | 'loading' (it already listens) | 'on' | 'ending' (the last words)
    this.id = 0;
    this.worker = null;
    this.mic = null;
  }
  get active() { return this.state === 'loading' || this.state === 'on'; }
  set(state) { if (this.state !== state) { this.state = state; this.onState(); } }

  /** Listens in `lang` with its `model`; `words`: names and terms to expect; `rev`: the files'. */
  async start({ lang, model, words = '', rev }) {
    if (this.state !== 'off') return;
    const problem = micProblem();
    if (problem) return this.onError(problem);
    const id = ++this.id;
    this.resetting = false;
    this.set('loading');
    try {
      const mic = await this.open(id, false);
      if (this.id !== id) return this.close(mic); // stopped while the browser asked
      this.mic = mic;
    } catch (e) { if (this.id === id) this.fail(micError(e)); return; }
    this.post({ type: 'start', id, lang, model, words, base: rel(`api/asr/files/${rev}/`) });
    this.idle();
  }
  post(m, transfer) {
    if (!this.worker) {
      this.worker = new Worker(rel('js/asr-worker.js'), { type: 'module' });
      this.worker.onmessage = ({ data }) => this.said(data);
      this.worker.onerror = (e) => { this.worker?.terminate(); this.worker = null; if (this.state !== 'off') this.fail(`Voice input: ${e.message || 'the recognizer did not start'}`); };
    }
    this.worker.postMessage(m, transfer || []);
  }
  said(m) {
    if (m.id !== this.id) return;
    if (m.type === 'ready' && this.state === 'loading') this.set('on');
    if (m.type === 'reset') this.resetting = false;
    if (m.type === 'words' && !this.resetting) { if (this.active) this.idle(); this.onWords(m.words); }
    if (m.type === 'done') { this.set('off'); this.onDone(); }
    if (m.type === 'error') this.fail(`Voice input: ${m.error}`);
  }
  /** The microphone; `processed`: with the browser's gain and noise control (the recognizer does better without). */
  async open(id, processed) {
    const p = processed;
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: p, noiseSuppression: p, autoGainControl: p } });
    const mic = { stream, ctx: null };
    try {
      mic.ctx = new AudioContext();
      await mic.ctx.audioWorklet.addModule(rel('js/mic-worklet.js'));
      const node = new AudioWorkletNode(mic.ctx, 'mic');
      let heard = 0, sound = false;
      node.port.onmessage = ({ data }) => {
        if (this.id !== id || !this.active) return;
        if (!sound) {
          sound = data.some((v) => Math.abs(v) > 0.0005);
          heard += data.length;
          if (!sound && heard >= NO_SOUND) { sound = true; this.silent(id, mic, processed); }
        }
        this.post({ type: 'audio', id, pcm: data }, [data.buffer]);
      };
      mic.ctx.createMediaStreamSource(stream).connect(node);
      // unplugged, or taken away in the browser
      stream.getAudioTracks()[0].onended = () => { if (this.id === id && this.active) this.stop(); };
      if (mic.ctx.state === 'suspended') await mic.ctx.resume();
      return mic;
    } catch (e) { this.close(mic); throw e; }
  }
  /** Nothing but zeros: some microphones only work with the browser's processing; then, say it. */
  async silent(id, mic, processed) {
    if (processed) return this.onError(`No sound from the microphone “${mic.stream.getAudioTracks()[0]?.label || 'default'}”: is it muted, or not the one you speak into?`);
    this.close(mic);
    try {
      const next = await this.open(id, true);
      if (this.id !== id || !this.active) return this.close(next);
      this.mic = next;
    } catch (e) { if (this.id === id) this.fail(micError(e)); }
  }
  close(mic) {
    for (const t of mic?.stream?.getTracks() || []) { t.onended = null; t.stop(); }
    if (mic?.ctx && mic.ctx.state !== 'closed') mic.ctx.close().catch(() => {});
  }
  idle() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => { if (this.active) { this.stop(); this.onError('Voice input off: no words for a minute.', 'info'); } }, IDLE_MS);
  }
  off() { clearTimeout(this.idleTimer); this.close(this.mic); this.mic = null; }
  /** The microphone goes off; the last words still come. */
  stop() {
    if (!this.active) return;
    const asked = !!this.mic;
    this.off();
    if (!asked) { this.id++; return this.set('off'); }
    this.set('ending');
    this.post({ type: 'stop', id: this.id });
  }
  /** What was said so far is done with (sent): the next words are a new text. */
  reset() {
    if (this.state === 'ending') { this.id++; return this.set('off'); }
    if (this.active && this.mic) { this.resetting = true; this.post({ type: 'reset', id: this.id }); }
  }
  /** Off at once: the last words are not wanted. */
  cancel() {
    if (this.state === 'off') return;
    this.off();
    this.id++;
    this.set('off');
  }
  fail(text) { this.off(); this.id++; this.set('off'); this.onError(text); }
}
