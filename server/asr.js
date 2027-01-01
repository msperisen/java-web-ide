// Voice input for the AI chat (public/js/voice.js): tinyasr, a small speech recognizer that runs
// in the browser (WebAssembly; https://github.com/dkaraush/tinyasr, Apache-2.0). This server
// downloads it and a model per language once, from its repository at one commit (each file
// checked against its git hash), into ~/.cache/tinyasr/<commit> (tinyasr's own folder, not the
// IDE's: other programs on this computer can use the same files), and serves them from there:
// the browser needs no internet, and no audio leaves it.

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const REV = 'c2e03f26442ab2e4b9e14c3919a85eede2f86d84';
const REPO = `https://raw.githubusercontent.com/dkaraush/tinyasr/${REV}`;
const cacheDir = () => path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'tinyasr', REV.slice(0, 12));

// name → where it is in the repository, its size and its git blob hash
export const FILES = {
  'tinyasr.wasm': ['web', 885977, '6c9551ff018670cd817e98622a7c37583d1b3834'],
  'tinyasr-relaxed.wasm': ['web', 881201, '3d6aa0b1d14b37eb779ebe31992eedd6fef8f47e'],
  'silero_vad.onnx.gz': ['models', 1936861, 'a7c248644718ed29544de783889463a292995045'],
  'fr-de.tzf.gz': ['models', 32274593, '12ade73014b8d33d2b7b12fa23b8e8fd5e9180e0'],
  'en-ru-uk.tzf.gz': ['models', 33400935, 'b3c9fc7d8f0270eaeae847dfb85d43e81450308f'],
};
const ENGINE = ['tinyasr.wasm', 'tinyasr-relaxed.wasm', 'silero_vad.onnx.gz'];
export const LANGUAGES = [
  { id: 'de', name: 'German', model: 'fr-de.tzf.gz' },
  { id: 'en', name: 'English', model: 'en-ru-uk.tzf.gz' },
];
const languageOf = (id) => {
  const l = LANGUAGES.find((x) => x.id === id);
  if (!l) throw Object.assign(new Error(`not a language offered: ${id}`), { status: 400 });
  return l;
};

export class Asr {
  constructor({ fetchImpl = globalThis.fetch, files = FILES } = {}) {
    this.fetch = fetchImpl;
    this.files = files;
    this.downloads = new Map(); // language -> { loaded, total, error }
  }
  bytes(names) { return names.reduce((n, f) => n + this.files[f][1], 0); }
  has(name) { return fs.existsSync(path.join(cacheDir(), name)); }
  needs(l) { return [...ENGINE, l.model].filter((f) => !this.has(f)); }
  /** The languages: which are here, which download (with how far). */
  list() {
    return {
      rev: REV.slice(0, 12),
      dir: cacheDir().replace(os.homedir(), '~'),
      languages: LANGUAGES.map((l) => {
        const d = this.downloads.get(l.id), needs = this.needs(l);
        return { ...l, mb: Math.round(this.bytes([...ENGINE, l.model]) / 1e6), installed: !needs.length, download: d ? { ...d } : null };
      }),
    };
  }
  /** Starts a language's download (once; again after an error). */
  download(id) {
    const l = languageOf(id), needs = this.needs(l);
    if (!needs.length) return { installed: true };
    const d = this.downloads.get(id);
    if (d && !d.error) return { started: true };
    const st = { loaded: 0, total: this.bytes(needs), error: null };
    this.downloads.set(id, st);
    (async () => { for (const f of needs) await this.fetchFile(f, st); })().then(() => this.downloads.delete(id), (e) => { st.error = e.message; });
    return { started: true };
  }
  /** One file: to a temporary one first, in place once it is complete and the right one. */
  async fetchFile(name, st) {
    const [dir, size, hash] = this.files[name];
    const url = `${REPO}/${dir}/${name}`;
    const res = await this.fetch(url, { redirect: 'follow' });
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    await fsp.mkdir(cacheDir(), { recursive: true });
    const tmp = path.join(cacheDir(), `${name}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.part`);
    const sum = crypto.createHash('sha1').update(`blob ${size}\0`);
    try {
      const out = await fsp.open(tmp, 'w');
      try {
        for await (const chunk of res.body) { sum.update(chunk); await out.writeFile(chunk); st.loaded += chunk.length; }
      } finally { await out.close(); }
      if (sum.digest('hex') !== hash) throw new Error(`${name}: not the file expected (incomplete or changed)`);
      await fsp.rename(tmp, path.join(cacheDir(), name));
    } catch (e) { await fsp.rm(tmp, { force: true }); throw e; }
  }
  /** A file for the browser; null: not here. */
  file(name) {
    if (!Object.hasOwn(this.files, name)) throw Object.assign(new Error('no such file'), { status: 404 });
    return this.has(name) ? path.join(cacheDir(), name) : null;
  }
  /** Deletes a language's model (the recognizer stays: it is small). */
  async remove(id) {
    await fsp.rm(path.join(cacheDir(), languageOf(id).model), { force: true });
    this.downloads.delete(id);
    return { removed: true };
  }
}
