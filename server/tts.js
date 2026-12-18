// Piper voices for reading the AI chat's answers aloud (public/js/piper.js speaks with them, in
// the browser). A voice is an ONNX model and its config; this server downloads it once from
// Piper's own repository (rhasspy/piper-voices on Hugging Face) into
// ~/.cache/java-web-ide/piper, shared by every IDE on this computer, and serves it from there:
// the browser needs no internet, only this server does (once per voice).

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const REPO = 'https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0';
export const CACHE_DIR = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'java-web-ide', 'piper');

// the voices offered: one speaker each, German and English (sizes: the model's, in MB)
export const VOICES = [
  ['de_DE-thorsten-medium', 'Thorsten', 'male', 63],
  ['de_DE-thorsten-high', 'Thorsten (high)', 'male', 114],
  ['de_DE-kerstin-low', 'Kerstin', 'female', 63],
  ['de_DE-ramona-low', 'Ramona', 'female', 63],
  ['de_DE-eva_k-x_low', 'Eva K (small)', 'female', 21],
  ['de_DE-karlsson-low', 'Karlsson', 'male', 63],
  ['de_DE-pavoque-low', 'Pavoque', 'male', 63],
  ['en_US-lessac-medium', 'Lessac', 'female', 63],
  ['en_US-lessac-high', 'Lessac (high)', 'female', 114],
  ['en_US-hfc_female-medium', 'HFC female', 'female', 63],
  ['en_US-amy-medium', 'Amy', 'female', 63],
  ['en_US-kristin-medium', 'Kristin', 'female', 64],
  ['en_US-ljspeech-high', 'LJSpeech (high)', 'female', 114],
  ['en_US-ryan-high', 'Ryan (high)', 'male', 121],
  ['en_US-joe-medium', 'Joe', 'male', 63],
  ['en_US-john-medium', 'John', 'male', 64],
  ['en_US-norman-medium', 'Norman', 'male', 64],
  ['en_US-hfc_male-medium', 'HFC male', 'male', 63],
  ['en_GB-alba-medium', 'Alba', 'female', 63],
  ['en_GB-cori-high', 'Cori (high)', 'female', 114],
  ['en_GB-jenny_dioco-medium', 'Jenny', 'female', 63],
  ['en_GB-alan-medium', 'Alan', 'male', 63],
  ['en_GB-northern_english_male-medium', 'Northern English male', 'male', 63],
].map(([id, name, gender, mb]) => ({ id, name, gender, mb, lang: id.slice(0, 5).replace('_', '-') }));
export const DEFAULTS = { de: 'de_DE-thorsten-medium', en: 'en_US-lessac-medium' };

const voiceOf = (id) => VOICES.find((v) => v.id === id) || null;
/** A voice's files in Piper's repository: de_DE-thorsten-medium → de/de_DE/thorsten/medium/de_DE-thorsten-medium.onnx */
export function remotePath(id) {
  const m = /^(([a-z]{2})_[A-Z]{2})-(.+)-(x_low|low|medium|high)$/.exec(id);
  if (!m) throw Object.assign(new Error(`not a Piper voice: ${id}`), { status: 400 });
  return `${m[2]}/${m[1]}/${m[3]}/${m[4]}/${id}.onnx`;
}
const fileOf = (id, kind) => path.join(CACHE_DIR, id, kind === 'config' ? `${id}.onnx.json` : `${id}.onnx`);
const installed = (id) => fs.existsSync(fileOf(id, 'model')) && fs.existsSync(fileOf(id, 'config'));

export class Tts {
  constructor({ fetchImpl = globalThis.fetch } = {}) {
    this.fetch = fetchImpl;
    this.downloads = new Map(); // id -> { loaded, total, error }
  }
  /** The voices, which are here, which download (with how far). */
  list() {
    return {
      dir: CACHE_DIR.replace(os.homedir(), '~'),
      defaults: DEFAULTS,
      voices: VOICES.map((v) => {
        const d = this.downloads.get(v.id);
        return { ...v, installed: installed(v.id), download: d ? { loaded: d.loaded, total: d.total, error: d.error || null } : null };
      }),
    };
  }
  /** Starts a voice's download (once; again after an error). */
  download(id) {
    if (!voiceOf(id)) throw Object.assign(new Error(`not a voice offered: ${id}`), { status: 400 });
    if (installed(id)) return { installed: true };
    const d = this.downloads.get(id);
    if (d && !d.error) return { started: true };
    const st = { loaded: 0, total: voiceOf(id).mb * 1e6, error: null };
    this.downloads.set(id, st);
    this.fetchVoice(id, st).then(() => this.downloads.delete(id), (e) => { st.error = e.message; });
    return { started: true };
  }
  async fetchVoice(id, st) {
    const dir = path.join(CACHE_DIR, id);
    await fsp.mkdir(dir, { recursive: true });
    const rp = remotePath(id);
    // the config first (small), then the model; each to a temporary file, renamed when complete
    for (const [kind, url] of [['config', `${REPO}/${rp}.json`], ['model', `${REPO}/${rp}`]]) {
      const res = await this.fetch(url, { redirect: 'follow' });
      if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
      if (kind === 'model') st.total = Number(res.headers.get('content-length')) || st.total;
      const tmp = fileOf(id, kind) + '.part';
      const out = fs.createWriteStream(tmp);
      try {
        for await (const chunk of res.body) {
          if (kind === 'model') st.loaded += chunk.length;
          if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
        }
        await new Promise((r, j) => out.end((e) => (e ? j(e) : r())));
      } catch (e) { out.destroy(); await fsp.rm(tmp, { force: true }); throw e; }
      await fsp.rename(tmp, fileOf(id, kind));
    }
  }
  /** A voice's file, for the browser: 'model' or 'config'; null: not here. */
  file(id, kind) {
    if (!voiceOf(id) || !['model', 'config'].includes(kind)) throw Object.assign(new Error('no such voice file'), { status: 404 });
    return installed(id) ? fileOf(id, kind) : null;
  }
  async remove(id) {
    if (!voiceOf(id)) throw Object.assign(new Error(`not a voice offered: ${id}`), { status: 400 });
    await fsp.rm(path.join(CACHE_DIR, id), { recursive: true, force: true });
    return { removed: true };
  }
}
