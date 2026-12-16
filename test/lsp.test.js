import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadSettings, saveSettings, normalize, DEFAULTS } from '../server/settings.js';
import { LspBridge, pickServer, findCafebabe, cafebabeOptions, javaFor } from '../server/lsp.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-lsp-'));
process.env.JAVA_IDE_CACHE = path.join(tmp, 'cache'); // the bridge's log, not in ~/.cache
const java = javaFor('');
const java21 = java.ok ? false : `needs a Java 21+ on this machine (found ${java.version || 'none'})`;

/**
 * A fake cafebabe: bin/cafebabe-lsp speaking LSP on stdio. It writes what it got in initialize to
 * init.json, answers with a few capabilities, and after `initialized` reports its status and
 * the imported project, as cafebabe does.
 */
function fakeCafebabe(dir) {
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'dist', 'server.jar'), '');
  const script = path.join(dir, 'bin', 'cafebabe-lsp');
  fs.writeFileSync(script, `#!/usr/bin/env node
const fs = require('fs');
let buf = Buffer.alloc(0);
const send = (m) => { const b = Buffer.from(JSON.stringify(m)); process.stdout.write('Content-Length: ' + b.length + '\\r\\n\\r\\n'); process.stdout.write(b); };
process.stdin.on('data', (d) => {
  buf = Buffer.concat([buf, d]);
  for (;;) {
    const i = buf.indexOf('\\r\\n\\r\\n'); if (i < 0) return;
    const len = Number(/Content-Length: (\\d+)/i.exec(buf.subarray(0, i).toString())[1]);
    if (buf.length < i + 4 + len) return;
    const msg = JSON.parse(buf.subarray(i + 4, i + 4 + len).toString()); buf = buf.subarray(i + 4 + len);
    if (msg.method === 'initialize') {
      fs.writeFileSync(${JSON.stringify(path.join(dir, 'init.json'))}, JSON.stringify({ options: msg.params.initializationOptions, env: { java: process.env.CAFEBABE_JAVA_HOME || null, opts: process.env.CAFEBABE_JVM_OPTS || null } }));
      send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { hoverProvider: true } } });
    } else if (msg.method === 'initialized') {
      send({ jsonrpc: '2.0', method: 'cafebabe/status', params: { text: 'Resolving dependencies' } });
      setTimeout(() => send({ jsonrpc: '2.0', method: 'cafebabe/project', params: { maven: true, jdk: { version: '21' }, modules: [{ id: 'a' }, { id: 'b' }] } }), 50);
      setTimeout(() => send({ jsonrpc: '2.0', id: 900, method: 'workspace/semanticTokens/refresh' }), 80);
    } else if (msg.method === 'shutdown') send({ jsonrpc: '2.0', id: msg.id, result: null });
    else if (msg.method === 'exit') process.exit(0);
  }
});
`);
  fs.chmodSync(script, 0o755);
  return dir;
}

test('settings: unknown keys and wrong values are dropped, a file round-trips', () => {
  const s = normalize({ lsp: { server: 'eclipse', extra: 1, cafebabe: { spring: 'no', profiles: ' dev ', groovyUnresolved: 'loud' } }, other: true });
  assert.equal(s.lsp.server, 'auto');
  assert.equal(s.lsp.extra, undefined);
  assert.equal(s.other, undefined);
  assert.equal(s.lsp.cafebabe.spring, true, 'not a boolean: the default');
  assert.equal(s.lsp.cafebabe.profiles, 'dev');
  assert.equal(s.lsp.cafebabe.groovyUnresolved, 'info');
  const file = path.join(tmp, 'cfg', 'settings.json');
  assert.deepEqual(loadSettings(file), normalize({}), 'no file: the defaults');
  saveSettings({ lsp: { server: 'cafebabe', cafebabe: { inspect: false } } }, file);
  const back = loadSettings(file);
  assert.equal(back.lsp.server, 'cafebabe');
  assert.equal(back.lsp.cafebabe.inspect, false);
  assert.equal(back.lsp.cafebabe.spring, true);
});

test('cafebabe options: only what differs from its own defaults', () => {
  assert.deepEqual(cafebabeOptions(DEFAULTS.lsp.cafebabe), {});
  assert.deepEqual(cafebabeOptions({ ...DEFAULTS.lsp.cafebabe, profiles: 'dev, !it  local', spring: false, inspect: false, groovyUnresolved: 'off' }),
    { profiles: ['dev', '!it', 'local'], spring: 'off', inspect: false, groovyUnresolved: 'off' });
});

test('which server: off, a missing cafebabe, auto picks cafebabe when it is built, else jdtls', { skip: java21 }, () => {
  const none = path.join(tmp, 'none');
  const jdtls = path.join(tmp, 'fake-jdtls');
  fs.writeFileSync(jdtls, '#!/bin/sh\n');
  const base = { ...DEFAULTS.lsp, jdtls: { path: jdtls } };
  assert.equal(pickServer({ ...base, server: 'off' }).kind, null);
  const missing = pickServer({ ...base, server: 'cafebabe', cafebabe: { ...base.cafebabe, dir: none } });
  assert.equal(missing.kind, null);
  assert.match(missing.why, /cafebabe: not found/);
  const auto = pickServer({ ...base, server: 'auto', cafebabe: { ...base.cafebabe, dir: none } });
  assert.equal(auto.kind, 'jdtls', 'no cafebabe: jdtls');
  assert.match(auto.why, /^auto: cafebabe not found/);

  const dir = fakeCafebabe(path.join(tmp, 'cafe-pick'));
  fs.rmSync(path.join(dir, 'dist'), { recursive: true });
  assert.match(findCafebabe({ ...base.cafebabe, dir }).problem, /not built yet/);
  assert.equal(pickServer({ ...base, cafebabe: { ...base.cafebabe, dir } }).kind, 'jdtls', 'not built: jdtls');
  fakeCafebabe(dir);
  const pick = pickServer({ ...base, cafebabe: { ...base.cafebabe, dir } });
  assert.equal(pick.kind, 'cafebabe');
  assert.equal(pick.launcher.cmd, path.join(dir, 'bin', 'cafebabe-lsp'));
  assert.equal(pickServer({ ...base, server: 'jdtls', cafebabe: { ...base.cafebabe, dir } }).kind, 'jdtls', 'chosen: jdtls');
});

test('the bridge with cafebabe: its options and Java, ready on cafebabe/project, refreshes go to the pages, its cache readable', { skip: java21 }, async () => {
  const dir = fakeCafebabe(path.join(tmp, 'cafe-run'));
  const root = path.join(tmp, 'project');
  fs.mkdirSync(root, { recursive: true });
  const settings = normalize({ lsp: { server: 'cafebabe', cafebabe: { dir, profiles: 'dev', spring: false, jvmOpts: '-Xmx1g', javaHome: java.home } } });
  const bridge = new LspBridge({ root, log: {}, settings });
  const seen = [];
  const client = { send: (m) => seen.push(m) };
  bridge.attach(client);
  assert.equal(bridge.kind, 'cafebabe');
  await bridge.start();
  for (let i = 0; i < 50 && bridge.state !== 'ready'; i++) await new Promise((r) => setTimeout(r, 50));
  const st = bridge.status();
  assert.equal(st.state, 'ready');
  assert.equal(st.message, 'Ready · 2 modules · JDK 21');
  assert.deepEqual(st.languages, ['java', 'groovy', 'pom', 'spring']);
  const init = JSON.parse(fs.readFileSync(path.join(dir, 'init.json'), 'utf8'));
  assert.deepEqual(init.options.profiles, ['dev']);
  assert.equal(init.options.spring, 'off');
  assert.equal(init.options.jdk, java.home);
  assert.equal(init.env.opts, '-Xmx1g');
  assert.equal(init.env.java, java.home);
  assert.ok(seen.some((m) => m.type === 'lspStatus' && m.state === 'starting' && m.message === 'Resolving dependencies'), 'its status while importing');
  for (let i = 0; i < 20 && !seen.some((m) => m.type === 'lspRefresh'); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(seen.some((m) => m.type === 'lspRefresh' && m.what === 'semanticTokens'));
  assert.deepEqual(bridge.readableRoots(), [path.join(os.homedir(), '.cache', 'cafebabe')]);
  bridge.stop();
  await new Promise((r) => setTimeout(r, 300));
});
