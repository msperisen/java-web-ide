// Piper voices on the server (server/tts.js): where they come from, the download, the list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tts-'));
process.env.XDG_CACHE_HOME = tmp;
const { Tts, remotePath, VOICES, DEFAULTS, CACHE_DIR } = await import('../server/tts.js');

test('a voice’s place in Piper’s repository; the defaults are offered', () => {
  assert.equal(remotePath('de_DE-thorsten-medium'), 'de/de_DE/thorsten/medium/de_DE-thorsten-medium.onnx');
  assert.equal(remotePath('en_GB-northern_english_male-medium'), 'en/en_GB/northern_english_male/medium/en_GB-northern_english_male-medium.onnx');
  assert.equal(remotePath('de_DE-eva_k-x_low'), 'de/de_DE/eva_k/x_low/de_DE-eva_k-x_low.onnx');
  assert.throws(() => remotePath('../etc/passwd'));
  for (const id of Object.values(DEFAULTS)) assert.ok(VOICES.some((v) => v.id === id));
  assert.equal(CACHE_DIR, path.join(tmp, 'java-web-ide', 'piper'));
});

test('download: once, with progress, complete files only; then served; remove', async () => {
  const urls = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const fetchImpl = async (url) => {
    urls.push(url);
    const json = url.endsWith('.json');
    const body = (async function* () { if (!json) { yield Buffer.alloc(1000, 1); await gate; yield Buffer.alloc(500, 2); } else yield Buffer.from('{"audio":{"sample_rate":22050}}'); })();
    return { ok: true, status: 200, headers: new Map([['content-length', json ? '31' : '1500']]), body };
  };
  const tts = new Tts({ fetchImpl });
  const id = 'de_DE-thorsten-medium';
  assert.throws(() => tts.download('nope'), /not a voice/);
  assert.deepEqual(tts.download(id), { started: true });
  assert.deepEqual(tts.download(id), { started: true }, 'not twice');
  await new Promise((r) => setTimeout(r, 30));
  const during = tts.list().voices.find((v) => v.id === id);
  assert.equal(during.installed, false);
  assert.deepEqual(during.download, { loaded: 1000, total: 1500, error: null });
  assert.equal(tts.file(id, 'model'), null, 'not served while it downloads');
  release();
  for (let i = 0; i < 50 && !tts.list().voices.find((v) => v.id === id).installed; i++) await new Promise((r) => setTimeout(r, 10));
  const after = tts.list().voices.find((v) => v.id === id);
  assert.equal(after.installed, true);
  assert.equal(after.download, null);
  assert.equal(fs.statSync(tts.file(id, 'model')).size, 1500);
  assert.deepEqual(urls, ['https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/de/de_DE/thorsten/medium/de_DE-thorsten-medium.onnx.json', 'https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/de/de_DE/thorsten/medium/de_DE-thorsten-medium.onnx']);
  assert.deepEqual(fs.readdirSync(path.join(CACHE_DIR, id)).sort(), [`${id}.onnx`, `${id}.onnx.json`], 'no .part left');
  assert.deepEqual(tts.download(id), { installed: true });
  await tts.remove(id);
  assert.equal(tts.list().voices.find((v) => v.id === id).installed, false);
});

test('a failed download: the error shows, nothing half is kept, it can be retried', async () => {
  const tts = new Tts({ fetchImpl: async () => ({ ok: false, status: 503 }) });
  tts.download('en_US-lessac-medium');
  await new Promise((r) => setTimeout(r, 30));
  const v = tts.list().voices.find((x) => x.id === 'en_US-lessac-medium');
  assert.match(v.download.error, /HTTP 503/);
  assert.equal(v.installed, false);
  assert.deepEqual(tts.download('en_US-lessac-medium'), { started: true }, 'again after an error');
});
