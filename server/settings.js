// The IDE's settings: one file for the user, read by every IDE (also the ones atf-web starts),
// so they live on the server, not in the browser: the language server and its options, and how
// Maven and Gradle runs (builds and tests).
//
//   ~/.config/java-web-ide/settings.json   ($XDG_CONFIG_HOME, or JAVA_IDE_SETTINGS for the file)
//
// The keymap is here too: a preset and the keys the person changed ({actionId: 'Mod+Shift+O' |
// '' for none}); the IDE's own keys are in the browser's code (public/js/main.js, keymap.js).
//
// Environment variables stay the defaults (JDTLS_HOME, CAFEBABE_HOME, LOMBOK_JAR, …): a setting
// left empty falls back to them.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SERVERS = ['auto', 'jdtls', 'cafebabe', 'off'];
export const SEVERITIES = ['error', 'warning', 'info', 'hint', 'off'];

export const DEFAULTS = {
  lsp: {
    // auto: cafebabe when it is set up (it also does Groovy), else jdtls
    server: 'auto',
    jdtls: { path: '' }, // a jdtls folder (JDTLS_HOME) or command; empty: JDTLS_HOME, JDTLS_CMD, the PATH
    cafebabe: {
      dir: '', // its checkout, with bin/cafebabe-lsp and dist/; empty: CAFEBABE_HOME, else installDir()
      javaHome: '', // the JDK (21+) that runs the server; empty: CAFEBABE_JAVA_HOME, JAVA_HOME, the PATH
      jvmOpts: '', // empty: -Xmx2g
      profiles: '', // Maven profiles, comma separated; !name turns one off
      spring: true, // Spring diagnostics (missing beans, unknown properties)
      inspect: true, // IntelliJ-style inspections
      groovyUnresolved: 'info', // names Groovy resolves only at run time
    },
  },
  build: {
    maven: '', // a Maven folder or program; empty: the project's mvnw, mvn on the PATH, ~/.m2/wrapper's
    javaHome: '', // the JDK Maven runs with; empty: JAVA_HOME
    args: '', // more arguments for every run (-o, -Pdev, -s settings.xml, …)
    gradle: '', // a Gradle folder or program; empty: the build's gradlew, gradle on the PATH, ~/.gradle/wrapper's
    gradleArgs: '', // more arguments for every Gradle run (--offline, -Pprofile=dev, …)
  },
  // attaching to pods (server/kube.js); contexts are allowed in the Run Configurations dialog
  debug: {
    contexts: '', // the kubeconfig's contexts allowed for debugging, one per line; empty: none
    kubectl: '', // the program; empty: kubectl on the PATH
    kubeconfig: '', // empty: kubectl's own ($KUBECONFIG, ~/.kube/config)
  },
};

export const settingsFile = () => process.env.JAVA_IDE_SETTINGS || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'java-web-ide', 'settings.json');
/** Where the IDE installs cafebabe (Settings › Install). */
export const installDir = () => process.env.JAVA_IDE_CAFEBABE_INSTALL || path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'java-web-ide', 'cafebabe');

const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);
/** `value` cut to the shape and types of `shape` (unknown keys dropped, wrong types: the default). */
function clean(shape, value) {
  const out = {};
  for (const [k, d] of Object.entries(shape)) {
    const v = isObj(value) ? value[k] : undefined;
    if (isObj(d)) out[k] = clean(d, v);
    else if (typeof d === 'boolean') out[k] = typeof v === 'boolean' ? v : d;
    else out[k] = typeof v === 'string' ? v.trim() : d;
  }
  return out;
}
export const KEYMAP_PRESETS = ['intellij', 'vscode'];
const KEY_TEXT = /^((Ctrl|Alt|Shift|Mod)\+){0,4}[A-Za-z0-9]+$/;
/** A keymap as it may be kept: a known preset, at most 500 keys, each an action id and a key text (or ''). */
export function normalizeKeymap(k) {
  const out = { preset: KEYMAP_PRESETS.includes(k?.preset) ? k.preset : 'intellij', keys: {} };
  if (isObj(k?.keys)) {
    for (const [id, v] of Object.entries(k.keys).slice(0, 500)) {
      if (/^[A-Za-z][\w.-]{0,80}$/.test(id) && typeof v === 'string' && (v === '' || (v.length <= 60 && KEY_TEXT.test(v)))) out.keys[id] = v;
    }
  }
  return out;
}
export function normalize(s) {
  const out = clean(DEFAULTS, s);
  out.keymap = normalizeKeymap(s?.keymap);
  if (!SERVERS.includes(out.lsp.server)) out.lsp.server = DEFAULTS.lsp.server;
  if (!SEVERITIES.includes(out.lsp.cafebabe.groovyUnresolved)) out.lsp.cafebabe.groovyUnresolved = DEFAULTS.lsp.cafebabe.groovyUnresolved;
  return out;
}

export function loadSettings(file = settingsFile()) {
  try { return normalize(JSON.parse(fs.readFileSync(file, 'utf8'))); } catch { return normalize({}); }
}
export function saveSettings(s, file = settingsFile()) {
  const v = normalize(s);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify(v, null, 2) + '\n');
  fs.renameSync(file + '.tmp', file);
  return v;
}
