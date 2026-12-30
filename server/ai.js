// AI in the IDE: chats with a harness (pi, Claude Code, GitHub Copilot CLI, Codex, opencode),
// run as its CLI once per message and resumed by its session id (Claude Code, Codex, opencode
// and Copilot through a protocol that lets them ask for permissions: ai-live.js), and chats with the
// coordinator of an ATF plan (your message is the human's plan note; the coordinator's
// `atf plan reply`, notes and questions come back).
//
// Every harness's output is turned into the same events for the page:
//   {type: 'session', id}                     the harness's session (resume with it)
//   {type: 'text', id, delta | text}          a text block: appended to, or replaced whole
//   {type: 'tool', id, name, input, status, output}   a tool call (running | done | error)
//   {type: 'error', message}
//   {type: 'note', text}                      something the IDE says (e.g. a new session started)
//   {type: 'permission', id, tool, title, detail, reason, keyLabel, options}  the harness asks
//   {type: 'permission', id, answer, by}      … and the answer (an option's id, 'chat' or null)
//   {type: 'done', code, usage}               the run ended (always the last event)
//
// The mode: 'default' (the harness's own permission settings: the IDE passes none), 'ask'
// (reads only) or 'agent' (may change files and run commands). Whatever the harness's settings
// say to ask about, it asks in the chat.
//
// Your own harnesses and changes to the built-in ones: ~/.config/java-web-ide/ai.json
// (JAVA_IDE_AI_CONFIG), see README.md.

import { spawn, execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as Live from './ai-live.js';

const CONFIG_DIR = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'java-web-ide');
const CONFIG = process.env.JAVA_IDE_AI_CONFIG || path.join(CONFIG_DIR, 'ai.json');
const STATE_DIR = path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'java-web-ide', 'ai');

const opt = (flag, v) => (v ? [flag, v] : []);

/**
 * The harnesses the IDE knows. `args(run)` gets {prompt, model, thinking, session, mode}
 * (mode: 'default' = the harness's own settings, 'ask' = read only, 'agent' = may change files
 * and run commands) and returns the CLI's arguments; `parse` names the output parser;
 * `live` the protocol it is driven with (ai-live.js; the prompt then goes there, not in the
 * arguments); `levels`: the thinking levels it takes.
 */
export const BUILTIN = {
  pi: {
    title: 'pi',
    bin: 'pi',
    parse: 'pi',
    levels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'],
    // pi keeps a session in a file: the IDE names it (so the next message resumes it)
    newSession: () => path.join(STATE_DIR, 'pi', `${crypto.randomUUID()}.jsonl`),
    args: ({ prompt, model, thinking, session, mode }) => [
      '-p', '--mode', 'json', ...opt('--model', model), ...opt('--thinking', thinking), ...opt('--session', session),
      ...(mode === 'ask' ? ['--tools', 'read,grep,find,ls'] : []), prompt,
    ],
  },
  claude: {
    title: 'Claude Code',
    bin: 'claude',
    parse: 'claude',
    levels: ['low', 'medium', 'high', 'xhigh', 'max'],
    models: ['sonnet', 'opus', 'haiku', 'fable'],
    live: 'claude',
    // default: your permission mode and rules (settings.json); ask: plan mode; agent: acceptEdits
    args: Live.claudeArgs,
  },
  copilot: {
    title: 'GitHub Copilot',
    bin: 'copilot',
    parse: 'acp',
    live: 'acp',
    acpModelFlag: true,
    acpAddDir: true, // --add-dir in your arguments: sent as /add-dir (--acp ignores the flag)
    levels: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'],
    // default: your rules (~/.copilot); ask: no writing or shell; agent: every tool without asking
    args: ({ model, thinking, mode }) => [
      '--acp', ...opt('--model', model), ...opt('--reasoning-effort', thinking),
      ...(mode === 'ask' ? ['--deny-tool', 'write', '--deny-tool', 'shell'] : mode === 'agent' ? ['--allow-all-tools'] : []),
    ],
  },
  codex: {
    title: 'Codex',
    bin: 'codex',
    parse: 'codex',
    live: 'codex',
    levels: ['minimal', 'low', 'medium', 'high', 'xhigh'],
    // default: your config.toml; ask: read-only sandbox; agent: workspace-write; both ask for more
    args: () => ['app-server'],
  },
  opencode: {
    title: 'opencode',
    bin: 'opencode',
    parse: 'opencode',
    live: 'acp',
    levels: [], // a model's variant: provider/model#high
    // default: your agent and permissions; ask: the plan agent; agent: the build agent
    acpModes: { ask: 'plan', agent: 'build' },
    acpRestore: true, // its background server would keep a model or mode chosen here as your default
    args: () => ['acp'],
  },
};

// ------------------------------------------------------------------ config
let cfgCache = { at: 0, v: {} };
export function readConfig() {
  if (Date.now() - cfgCache.at < 2000) return cfgCache.v;
  let v = {};
  try { v = JSON.parse(fs.readFileSync(CONFIG, 'utf8')) || {}; } catch (e) { if (e.code !== 'ENOENT') v = { error: `${CONFIG}: ${e.message}` }; }
  cfgCache = { at: Date.now(), v };
  return v;
}

/** A template's arguments: {prompt} {model} {thinking} {session} {mode}; an element whose placeholder is empty goes, with the flag before it when the element is only the placeholder. */
function templateArgs(list, run) {
  const out = [];
  for (const a of list) {
    const m = /^\{(\w+)\}$/.exec(a);
    if (m) {
      const v = run[m[1]];
      if (v === undefined || v === null || v === '') { if (out.length && /^-/.test(out.at(-1))) out.pop(); continue; }
      out.push(String(v));
    } else out.push(a.replace(/\{(\w+)\}/g, (_, k) => run[k] ?? ''));
  }
  return out;
}

/** The harnesses: the built-in ones with your changes, and your own. */
export function harnesses() {
  const cfg = readConfig().harnesses || {};
  const out = {};
  for (const [id, h] of Object.entries(BUILTIN)) out[id] = { ...h, id };
  for (const [id, c] of Object.entries(cfg)) {
    if (!/^[a-z][\w-]{0,31}$/.test(id) || !c || typeof c !== 'object') continue;
    const base = out[id] || { id, title: c.title || id, parse: 'text', levels: [] };
    const h = { ...base, ...pick(c, ['title', 'bin', 'parse', 'levels', 'models']), env: c.env || base.env, id };
    if (Array.isArray(c.args)) {
      const tpl = c.args.map(String);
      h.args = (run) => templateArgs(tpl, run);
      h.newSession = null;
    }
    // your arguments (AI Chat's ⚙ or by hand): for every mode, and per mode; before the IDE's own
    const extra = Array.isArray(c.extraArgs) ? c.extraArgs.map(String) : [];
    const perMode = c.modeArgs && typeof c.modeArgs === 'object' ? c.modeArgs : {};
    if (extra.length || Object.values(perMode).some((v) => Array.isArray(v) && v.length)) {
      const inner = h.args;
      h.args = (run) => [...extra, ...(Array.isArray(perMode[run.mode]) ? perMode[run.mode].map(String) : []), ...inner(run)];
    }
    if (c.disabled) { delete out[id]; continue; }
    if (h.args) out[id] = h;
  }
  return out;
}
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));

/** The command's path on $PATH (or itself when absolute), or null. */
export function which(bin) {
  if (!bin) return null;
  if (bin.includes('/')) return fs.existsSync(bin) ? bin : null;
  for (const d of String(process.env.PATH || '').split(path.delimiter)) {
    const p = path.join(d, bin);
    try { fs.accessSync(p, fs.constants.X_OK); if (fs.statSync(p).isFile()) return p; } catch { /* */ }
  }
  return null;
}

// ------------------------------------------------------------------ models
const run = (bin, args, opts = {}) => new Promise((resolve) => {
  execFile(bin, args, { timeout: 15000, maxBuffer: 8 << 20, ...opts }, (err, stdout, stderr) => resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') }));
});
const modelCache = new Map();

// ------------------------------------------------------------------ GitHub Copilot's usage
// What github.com/settings/copilot/features shows under Usage: per quota the credits used of how
// many, and when they reset. From /copilot_internal/user (the endpoint Copilot's own editors
// read; not part of GitHub's documented REST API; the documented billing API is a cost report and
// needs the `user` scope). Asked with the first login that works:
//   1. gh (`gh api`): its token stays in gh;
//   2. COPILOT_GITHUB_TOKEN, GH_TOKEN, GITHUB_TOKEN (as Copilot CLI reads them);
//   3. Copilot CLI's ~/.copilot/config.json (COPILOT_HOME): it keeps its token there when the
//      machine has no keychain (a server); with a keychain (macOS) it is not in the file;
//   4. the editors' Copilot plugins: ~/.config/github-copilot/apps.json, hosts.json.
// A token read here is sent to api.github.com only, never to the page or the log.
const QUOTA_LABELS = { premium_interactions: 'Premium requests', chat: 'Chat', completions: 'Code completions' };
const QUOTA_ORDER = ['premium_interactions', 'chat', 'completions'];
/**
 * Copilot's answer, for the page: {plan, sku, resetDate, quotas: [{id, label, unit, used, total,
 * remaining, percentUsed, unlimited, included (not: 0 of 0, not in the plan), overage,
 * overagePermitted}], main (the quota to show: the first of premium, chat, completions that is
 * in the plan)}. unit: 'credits' where GitHub bills by tokens (AI credits), else 'requests'
 * (completions: 'completions'). unlimited: no limit of your own (a company's plan: its pool);
 * used is what you used of it, null when GitHub does not say.
 */
export function copilotQuotas(d) {
  const snaps = d?.quota_snapshots || {};
  const ids = [...QUOTA_ORDER.filter((k) => snaps[k]), ...Object.keys(snaps).filter((k) => !QUOTA_ORDER.includes(k))];
  const quotas = ids.map((id) => {
    const q = snaps[id];
    const total = Number(q.entitlement ?? 0);
    const remaining = Number(q.remaining ?? q.quota_remaining ?? 0);
    const counted = q.credits_used != null && Number.isFinite(Number(q.credits_used)) ? Number(q.credits_used) : null;
    const used = q.unlimited ? counted : counted > 0 ? counted : Math.max(0, total - remaining);
    const unit = id === 'completions' ? 'completions' : q.token_based_billing ?? d.token_based_billing ? 'credits' : 'requests';
    const percentUsed = q.unlimited || !total ? 0 : q.percent_remaining != null ? Math.max(0, Math.min(100, 100 - Number(q.percent_remaining))) : total ? Math.min(100, (used / total) * 100) : 0;
    return { id, label: id === 'premium_interactions' && unit === 'credits' ? 'AI credits' : QUOTA_LABELS[id] || id.replace(/_/g, ' '), unit, used, total, remaining, percentUsed, unlimited: !!q.unlimited, included: !!q.unlimited || total > 0, overage: Number(q.overage_count || 0), overagePermitted: !!q.overage_permitted };
  });
  const main = quotas.find((q) => q.included) || null;
  return { plan: d?.copilot_plan || null, sku: d?.access_type_sku || null, resetDate: d?.quota_reset_date_utc || d?.quota_reset_date || null, quotas, main: main?.id || null };
}
const COPILOT_URL = 'https://api.github.com/copilot_internal/user';
const TOKEN_RE = /^(?:gh[opsu]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})$/;
/** The GitHub tokens in a JSON file (any key: Copilot's files differ by version); [] when none or no file. */
export function tokensInFile(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  let d;
  try { d = JSON.parse(text.replace(/^\s*\/\/.*$/gm, '')); } catch { return []; }
  const out = [];
  const walk = (o) => { if (typeof o === 'string') { if (TOKEN_RE.test(o.trim())) out.push(o.trim()); } else if (o && typeof o === 'object') Object.values(o).forEach(walk); };
  walk(d);
  return [...new Set(out)];
}
/** Where a token may be, in order: [{via, token} | {via, problem}]. */
function copilotTokenSources() {
  const out = [];
  for (const k of ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN']) out.push(process.env[k] ? { via: k, token: process.env[k].trim() } : { via: k, problem: 'not set' });
  const home = process.env.COPILOT_HOME || path.join(os.homedir(), '.copilot');
  const cfgDir = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'github-copilot');
  for (const [file, absent] of [[path.join(home, 'config.json'), 'no Copilot CLI here'], [path.join(cfgDir, 'apps.json'), 'no Copilot editor plugin here'], [path.join(cfgDir, 'hosts.json'), 'no Copilot editor plugin here']]) {
    const shown = file.replace(os.homedir(), '~');
    const t = tokensInFile(file);
    if (t === null) out.push({ via: shown, problem: absent });
    else if (!t.length) out.push({ via: shown, problem: file.endsWith('config.json') ? 'no token in it (Copilot CLI keeps it in the system keychain when there is one)' : 'no token in it' });
    else for (const token of t) out.push({ via: shown, token });
  }
  return out;
}
async function askWithToken(token) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 15000);
  try {
    const r = await fetch(COPILOT_URL, { headers: { Authorization: `token ${token}`, Accept: 'application/json', 'User-Agent': 'java-web-ide' }, signal: ctl.signal });
    if (!r.ok) return { problem: `GitHub answered ${r.status}${r.status === 401 ? ' (the token is not valid)' : r.status === 404 || r.status === 403 ? ' (the token cannot read Copilot)' : ''}` };
    return { data: await r.json() };
  } catch (e) { return { problem: e.name === 'AbortError' ? 'GitHub did not answer' : e.message }; } finally { clearTimeout(timer); }
}
let copilotCache = null; // {at, value}
let copilotLogged = null; // what the log said last
/**
 * Copilot's usage now (asked at most once a minute, unless `fresh`): copilotQuotas() with `via`
 * (which login answered), or {available: false, reason, tried: [{via, problem}]}. The server's
 * log says which, whenever it changes.
 */
export async function copilotUsage({ fresh = false } = {}) {
  if (!fresh && copilotCache && Date.now() - copilotCache.at < 60000) return copilotCache.value;
  const tried = [];
  let data = null, via = null;
  const r = await run('gh', ['api', '/copilot_internal/user'], { env: harnessEnv() });
  if (r.err?.code === 'ENOENT') tried.push({ via: 'gh', problem: 'not installed' });
  else if (r.err) tried.push({ via: 'gh', problem: (r.stderr || r.err.message).trim().split('\n')[0] || 'failed' });
  else { try { data = JSON.parse(r.stdout); via = 'gh'; } catch { tried.push({ via: 'gh', problem: 'an unexpected answer' }); } }
  if (!data) {
    for (const s of copilotTokenSources()) {
      if (s.problem) { tried.push(s); continue; }
      const a = await askWithToken(s.token);
      if (a.data) { data = a.data; via = s.via; break; }
      tried.push({ via: s.via, problem: a.problem });
    }
  }
  let value;
  if (data) {
    value = { available: true, at: Date.now(), via, ...copilotQuotas(data) };
    if (!value.quotas.length) value = { available: false, reason: `no Copilot quotas for this GitHub account (asked with ${via})`, tried };
  } else value = { available: false, reason: 'no GitHub login that can read Copilot', tried };
  copilotCache = { at: Date.now(), value };
  const said = value.available ? `[copilot] usage read with ${via}` : `[copilot] usage not available: ${value.reason}${value.tried?.length ? ` — tried ${value.tried.map((t) => `${t.via}: ${t.problem}`).join('; ')}` : ''}`;
  if (said !== copilotLogged) { copilotLogged = said; console.log(said); }
  return value;
}
/**
 * Copilot's models, from `copilot help config`: the `- "name"` lines under its `model` setting
 * (they end at the next setting, or a blank line after them).
 */
export function copilotModels(text) {
  const lines = String(text || '').split('\n');
  const at = lines.findIndex((l) => /^\s*[`'"]?model[`'"]?\s*:/.test(l));
  if (at < 0) return [];
  const out = [];
  for (const l of lines.slice(at + 1)) {
    const m = /^\s*[-*]\s*[`'"]([^`'"]+)[`'"]/.exec(l);
    if (m) { out.push(m[1]); continue; }
    if (!l.trim()) { if (out.length) break; continue; }
    if (out.length || /^\s*[`'"]?[\w.-]+[`'"]?\s*:/.test(l)) break; // the next setting
  }
  return [...new Set(out)];
}
async function listedModels(h) {
  const c = modelCache.get(h.id);
  if (c && Date.now() - c.at < 10 * 60_000) return c.list;
  let list = [];
  const bin = which(h.bin);
  if (bin && h.id === 'opencode') list = (await run(bin, ['models'])).stdout.split('\n').map((s) => s.trim()).filter((s) => /^[\w.-]+\/\S+$/.test(s));
  if (bin && h.id === 'pi') {
    // a table: provider, model, …; the first line names the columns
    const lines = (await run(bin, ['--list-models'])).stdout.split('\n').map((s) => s.trim().split(/\s+/)).filter((c) => c.length >= 2 && c[0] && !/^provider$/i.test(c[0]));
    list = lines.filter((c) => /^[\w.-]+$/.test(c[0]) && /^[\w./:-]+$/.test(c[1])).map((c) => `${c[0]}/${c[1]}`);
  }
  if (bin && h.id === 'copilot') list = copilotModels((await run(bin, ['help', 'config'], { env: harnessEnv(h.env) })).stdout);
  if (h.id === 'codex') {
    try { const m = /^\s*model\s*=\s*"([^"]+)"/m.exec(fs.readFileSync(path.join(os.homedir(), '.codex', 'config.toml'), 'utf8')); if (m) list = [m[1]]; } catch { /* */ }
  }
  modelCache.set(h.id, { at: Date.now(), list });
  return list;
}

/**
 * The model menus of ATF's config ([sessions.<kind>.models], herdr's [<kind>.models]):
 * kind -> [{name, model, thinking, use}]. A small reader for the shapes ATF documents.
 */
export function atfModelMenus(text) {
  const out = {};
  let sect = null;
  const inline = (s) => {
    const o = {};
    for (const m of s.matchAll(/(\w+)\s*=\s*"((?:[^"\\]|\\.)*)"/g)) o[m[1]] = m[2];
    return o;
  };
  for (const raw of text.split('\n')) {
    const line = raw.replace(/^\s+|\s+$/g, '');
    if (!line || line.startsWith('#')) continue;
    const h = /^\[([^\]]+)\]$/.exec(line);
    if (h) { sect = h[1].split('.').map((s) => s.trim().replace(/^"|"$/g, '')); continue; }
    if (!sect) continue;
    const s = sect[0] === 'sessions' ? sect.slice(1) : sect;
    const kv = /^([\w-]+)\s*=\s*(.*)$/.exec(line);
    if (!kv) continue;
    if (s.length === 2 && s[1] === 'models' && kv[2].startsWith('{')) (out[s[0]] ??= []).push({ name: kv[1], ...inline(kv[2]) });
    else if (s.length === 3 && s[1] === 'models') {
      const list = (out[s[0]] ??= []);
      let e = list.find((x) => x.name === s[2]);
      if (!e) list.push((e = { name: s[2] }));
      const v = /^"((?:[^"\\]|\\.)*)"/.exec(kv[2]);
      if (v) e[kv[1]] = v[1];
    }
  }
  for (const k of Object.keys(out)) out[k] = out[k].filter((e) => e.model);
  return out;
}
function atfMenus() {
  const f = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'atf', 'config.toml');
  try { return atfModelMenus(fs.readFileSync(f, 'utf8')); } catch { return {}; }
}

/** What the page offers: each harness, whether it is installed, its thinking levels and models. */
export async function describe() {
  const menus = atfMenus();
  const cfg = readConfig();
  const list = await Promise.all(Object.values(harnesses()).map(async (h) => {
    const listed = await listedModels(h).catch(() => []);
    const models = [
      ...(menus[h.id] || []).map((e) => ({ model: e.model, label: e.name, thinking: e.thinking || null, use: e.use || null, from: 'atf' })),
      ...(h.models || []).map((m) => ({ model: m })),
      ...listed.map((m) => ({ model: m })),
    ];
    const seen = new Set();
    const own = (cfg.harnesses || {})[h.id] || {};
    return {
      id: h.id, title: h.title, bin: h.bin, available: !!which(h.bin), levels: h.levels || [],
      extraArgs: Array.isArray(own.extraArgs) ? own.extraArgs.map(String) : [],
      modeArgs: Object.fromEntries(MODES.map((m) => [m, Array.isArray(own.modeArgs?.[m]) ? own.modeArgs[m].map(String) : []])),
      models: models.filter((m) => !seen.has(m.model + '|' + (m.label || '')) && seen.add(m.model + '|' + (m.label || ''))),
    };
  }));
  return { harnesses: list, config: CONFIG, configError: cfg.error || null };
}

// ------------------------------------------------------------------ your arguments
const MODES = ['default', 'ask', 'agent'];
// arguments the IDE gives itself: the harness would no longer talk to it (or not as it expects)
const RESERVED = {
  claude: ['-p', '--print', '--output-format', '--input-format', '--permission-prompt-tool', '--include-partial-messages', '--resume', '-r', '--continue', '-c'],
  copilot: ['--acp', '-p', '--prompt', '-s', '--silent', '--resume', '-r', '--session-id', '--continue'],
  codex: ['app-server', 'exec', 'e', 'resume', '--json'],
  opencode: ['acp', 'run', 'serve', '--session', '-s', '--continue', '-c', '--format'],
  pi: ['-p', '--print', '--mode', '--session', '--continue', '-c'],
};
/** A command line's arguments, as a shell splits them ('…', "…", \ escapes); no expansion. */
export function splitArgs(text) {
  const out = [];
  let cur = null;
  let q = null;
  const s = String(text || '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === q) q = null;
      else if (ch === '\\' && q === '"' && i + 1 < s.length && /["\\$`]/.test(s[i + 1])) cur += s[++i];
      else cur += ch;
    } else if (/\s/.test(ch)) { if (cur !== null) out.push(cur), (cur = null); }
    else if (ch === '"' || ch === "'") { q = ch; cur ??= ''; }
    else if (ch === '\\' && i + 1 < s.length) cur = (cur ?? '') + s[++i];
    else cur = (cur ?? '') + ch;
  }
  if (q) throw Object.assign(new Error(`a ${q} is not closed`), { status: 400 });
  if (cur !== null) out.push(cur);
  return out;
}
/** Arguments as one line, quoted where a shell needs it. */
export function joinArgs(list) {
  return list.map((a) => (a === '' ? "''" : /^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`)).join(' ');
}
/** Problems with your arguments for a harness: the IDE's own ones. */
function reservedIn(id, list) {
  const own = RESERVED[id] || [];
  return [...new Set(list.map((a) => a.split('=')[0]).filter((a) => own.includes(a)))];
}
/**
 * Saves your arguments for a harness in ai.json (the rest of the file stays): `extraArgs` for
 * every mode, `modeArgs` {default, ask, agent}; each a list or a command line (text).
 */
export function setArgs(id, { extraArgs, modeArgs } = {}) {
  if (!harnesses()[id] && !BUILTIN[id]) throw Object.assign(new Error(`unknown harness: ${id}`), { status: 400 });
  const cur = readConfig();
  if (cur.error) throw Object.assign(new Error(`${cur.error}: fix the file first`), { status: 409 });
  const list = (v) => (Array.isArray(v) ? v.map(String) : splitArgs(v));
  const extra = list(extraArgs ?? []);
  const modes = Object.fromEntries(MODES.map((m) => [m, list(modeArgs?.[m] ?? [])]));
  const bad = reservedIn(id, [...extra, ...Object.values(modes).flat()]);
  if (bad.length) throw Object.assign(new Error(`${bad.join(', ')}: the IDE sets ${bad.length > 1 ? 'these' : 'this'} itself (it talks to the harness with ${bad.length > 1 ? 'them' : 'it'})`), { status: 400 });
  const cfg = JSON.parse(JSON.stringify(cur));
  cfg.harnesses ||= {};
  const h = (cfg.harnesses[id] ||= {});
  if (extra.length) h.extraArgs = extra; else delete h.extraArgs;
  if (Object.values(modes).some((v) => v.length)) h.modeArgs = Object.fromEntries(Object.entries(modes).filter(([, v]) => v.length)); else delete h.modeArgs;
  if (!Object.keys(h).length) delete cfg.harnesses[id];
  fs.mkdirSync(path.dirname(CONFIG), { recursive: true });
  const tmp = `${CONFIG}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n');
  fs.renameSync(tmp, CONFIG);
  cfgCache = { at: 0, v: {} };
  return { ok: true, extraArgs: extra, modeArgs: modes };
}
/** The command line a message to a harness runs (the prompt shown as <prompt>, or as the protocol's). */
export function commandLine({ harness, mode, model, thinking }) {
  const h = harnesses()[harness];
  if (!h) throw Object.assign(new Error(`unknown harness: ${harness}`), { status: 400 });
  const args = h.args({ prompt: '<prompt>', model: model || '', thinking: thinking || '', session: '', mode: MODES.includes(mode) ? mode : 'default', fresh: true, cwd: '.' });
  return { bin: h.bin, args, line: joinArgs([h.bin, ...args]), prompt: h.live ? 'sent over its protocol (stdin)' : 'in the arguments' };
}

// ------------------------------------------------------------------ parsers
const clip = (s, n = 4000) => { s = typeof s === 'string' ? s : s == null ? '' : JSON.stringify(s); return s.length > n ? s.slice(0, n) + `\n… (${s.length - n} more characters)` : s; };
const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => (typeof x === 'string' ? x : x?.text ?? '')).join('') : c?.text ?? '');

/** A parser per output format: line (one JSON object or text) -> events. */
export const PARSERS = {
  claude(line, st) {
    const d = JSON.parse(line);
    const out = [];
    if (d.session_id && d.session_id !== st.session) out.push({ type: 'session', id: (st.session = d.session_id) });
    if (d.type === 'system' && d.subtype === 'init' && d.model) out.push({ type: 'info', model: d.model });
    if (d.type === 'stream_event') {
      const e = d.event || {};
      if (e.type === 'message_start') { st.msg = e.message?.id; (st.streamed ??= new Set()).add(st.msg); }
      if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta') out.push({ type: 'text', id: `${st.msg}:${e.index}`, delta: e.delta.text });
    } else if (d.type === 'assistant') {
      const m = d.message || {};
      (m.content || []).forEach((c, i) => {
        if (c.type === 'text' && !st.streamed?.has(m.id)) out.push({ type: 'text', id: `${m.id}:${i}`, text: c.text });
        if (c.type === 'tool_use') out.push({ type: 'tool', id: c.id, name: c.name, input: c.input, status: 'running' });
      });
      if (d.error) st.apiError = textOf(m.content);
    } else if (d.type === 'user') {
      for (const c of d.message?.content || []) if (c.type === 'tool_result') out.push({ type: 'tool', id: c.tool_use_id, status: c.is_error ? 'error' : 'done', output: clip(textOf(c.content)) });
    } else if (d.type === 'result') {
      if (d.is_error && d.result && d.result !== st.apiError) out.push({ type: 'error', message: d.result });
      else if (d.is_error && !d.result && !st.apiError) out.push({ type: 'error', message: d.subtype || 'failed' });
      st.usage = { cost: d.total_cost_usd, turns: d.num_turns, ms: d.duration_ms };
    }
    return out;
  },
  codex(line, st) {
    const d = JSON.parse(line);
    const out = [];
    if (d.type === 'thread.started' && d.thread_id) out.push({ type: 'session', id: d.thread_id });
    const it = d.item;
    if (it && /^item\./.test(d.type)) {
      const status = d.type === 'item.completed' ? (it.status === 'failed' || (it.exit_code != null && it.exit_code !== 0) ? 'error' : 'done') : 'running';
      if (it.type === 'agent_message') out.push({ type: 'text', id: it.id, text: it.text || '' });
      else if (it.type === 'command_execution') out.push({ type: 'tool', id: it.id, name: 'shell', input: { command: it.command }, status, output: clip(it.aggregated_output || '') });
      else if (it.type === 'file_change') out.push({ type: 'tool', id: it.id, name: 'edit', input: { files: (it.changes || []).map((c) => ({ path: c.path, kind: c.kind })) }, status });
      else if (it.type === 'mcp_tool_call') out.push({ type: 'tool', id: it.id, name: `${it.server || 'mcp'}.${it.tool || ''}`, input: it.arguments, status, output: clip(it.result ?? it.error ?? '') });
      else if (it.type === 'web_search') out.push({ type: 'tool', id: it.id, name: 'web search', input: { query: it.query }, status });
      else if (it.type === 'error') out.push({ type: 'error', message: it.message });
    }
    if (d.type === 'turn.failed') out.push({ type: 'error', message: d.error?.message || 'the turn failed' });
    if (d.type === 'error' && d.message) out.push({ type: 'error', message: d.message });
    if (d.type === 'turn.completed') st.usage = d.usage;
    return out;
  },
  opencode(line, st) {
    const d = JSON.parse(line);
    const out = [];
    if (d.sessionID && d.sessionID !== st.session) out.push({ type: 'session', id: (st.session = d.sessionID) });
    const p = d.part || {};
    if (d.type === 'text') out.push({ type: 'text', id: p.id, text: p.text || '' });
    else if (d.type === 'tool_use') {
      const s = p.state || {};
      out.push({ type: 'tool', id: p.callID || p.id || p.partID, name: p.tool, input: s.input, status: s.status === 'completed' ? 'done' : s.status === 'error' ? 'error' : 'running', output: clip(s.output ?? s.error ?? '') });
    } else if (d.type === 'error') out.push({ type: 'error', message: d.error?.data?.message || d.error?.message || d.error?.name || 'error' });
    return out;
  },
  pi(line, st) {
    const d = JSON.parse(line);
    const out = [];
    if (d.type === 'message_start' && d.message?.role === 'assistant') st.n = (st.n || 0) + 1;
    const a = d.assistantMessageEvent;
    if (d.type === 'message_update' && a?.type === 'text_delta') out.push({ type: 'text', id: `m${st.n || 0}`, delta: a.delta });
    if (d.type === 'message_end' && d.message?.role === 'assistant' && (d.message.stopReason === 'error' || d.message.errorMessage)) out.push({ type: 'error', message: d.message.errorMessage || 'error' });
    if (d.type === 'tool_execution_start') out.push({ type: 'tool', id: d.toolCallId, name: d.toolName, input: d.args, status: 'running' });
    if (d.type === 'tool_execution_end') out.push({ type: 'tool', id: d.toolCallId, status: d.isError ? 'error' : 'done', output: clip(textOf(d.result?.content ?? d.result)) });
    return out;
  },
  text(line) {
    return [{ type: 'text', id: 'out', delta: line + '\n' }];
  },
};

// ------------------------------------------------------------------ runs
const runs = new Map(); // id -> {id, proc, events, done}
const KEEP_MS = 30 * 60_000;

/** The environment of a harness the IDE starts: not ATF's roles (it is not a plan's agent) or the IDE's token. */
export function harnessEnv(extra = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^ATF_(PLAN|ACTOR|ROLE|BACKEND|FOCUS|WAKE|DIR)$/.test(k) || k === 'IDE_TOKEN' || k === 'CLAUDECODE' || k === 'CLAUDE_CODE_ENTRYPOINT') delete env[k];
  return { ...env, ...extra };
}

/**
 * One message to a harness: starts its CLI in `cwd`, calls `emit(ev)` with its events and
 * returns {run, session}. `emit(ev, run)`. `session`: the harness's session to resume (null: a new one).
 */
export function start({ harness, model, thinking, mode, session, prompt, cwd, interactive = true }, emit) {
  const h = harnesses()[harness];
  if (!h) throw Object.assign(new Error(`unknown harness: ${harness}`), { status: 400 });
  const bin = which(h.bin);
  if (!bin) throw Object.assign(new Error(`${h.title}: \`${h.bin}\` is not installed (not on PATH)`), { status: 400 });
  if (thinking && h.levels?.length && !h.levels.includes(thinking)) throw Object.assign(new Error(`${h.title} takes no thinking level "${thinking}" (${h.levels.join(', ')})`), { status: 400 });
  let fresh = false;
  if (!session && h.newSession) { session = h.newSession(); fresh = true; }
  if (fresh && session.endsWith('.jsonl')) fs.mkdirSync(path.dirname(session), { recursive: true });
  const runArgs = { prompt, model: model || '', thinking: thinking || '', session: session || '', mode: ['ask', 'agent'].includes(mode) ? mode : 'default', fresh, cwd };
  const args = h.args(runArgs);
  const id = crypto.randomUUID();
  const r = { id, events: [], done: false, harness: h.id, started: Date.now(), questions: new Map(), session: session || null };
  runs.set(id, r);
  const send = (ev) => {
    if (ev.type === 'session') r.session = ev.id;
    r.events.push(ev); if (r.events.length > 5000) r.events.splice(0, 1000); emit(ev, id);
  };
  if (session && !h.live) send({ type: 'session', id: session });
  const live = h.live && Live[h.live];
  const proc = spawn(bin, args, { cwd, env: harnessEnv(h.env), stdio: [live ? 'pipe' : 'ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
  r.proc = proc;
  let driver = null;
  if (live) {
    proc.stdin.on('error', () => {});
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      for (const q of r.questions.values()) if (!q.done) settle(q, null, 'ended');
      try { proc.stdin.end(); } catch { /* */ }
      // a protocol server does not end by itself when the turn has: it is told to
      if (h.live !== 'claude') setTimeout(() => { if (!r.done) try { process.kill(-proc.pid, 'SIGTERM'); } catch { try { proc.kill('SIGTERM'); } catch { /* */ } } }, 300).unref?.();
    };
    const settle = (q, answer, by) => {
      if (q.done) return;
      q.done = true;
      send({ type: 'permission', id: q.id, answer, by });
      const opt = q.options.find((o) => o.id === answer);
      q.respond(answer === 'chat' ? q.options.find((o) => o.kind === 'allow_once')?.id ?? null : opt ? opt.id : null);
    };
    r.answer = (qid, answer) => {
      const q = r.questions.get(qid);
      if (!q || q.done) return false;
      if (answer === 'chat') { if (!q.key) return false; chatAllowed(r.session).add(q.key); }
      else if (answer !== null && !q.options.some((o) => o.id === answer)) return false;
      settle(q, answer, 'you');
      return true;
    };
    const ctx = {
      run: runArgs, h, args,
      write: (o) => { if (!ended && proc.stdin.writable) proc.stdin.write(JSON.stringify(o) + '\n'); },
      emit: (ev) => line.emit(ev),
      note: (text) => send({ type: 'note', text }),
      usage: (u) => { if (u) st.usage = u; },
      end,
      ask: (question, respond) => {
        const q = { ...question, id: crypto.randomUUID(), respond, done: false };
        r.questions.set(q.id, q);
        const once = q.options.find((o) => o.kind === 'allow_once');
        if (q.key && once && chatAllowed(r.session).has(q.key)) { q.done = true; send({ type: 'permission', id: q.id, tool: q.tool, title: q.title, detail: q.detail, keyLabel: q.keyLabel, options: [], answer: 'chat', by: 'chat' }); respond(once.id); return q.id; }
        if (!interactive) { const deny = q.options.find((o) => o.kind === 'deny'); q.done = true; send({ type: 'permission', id: q.id, tool: q.tool, title: q.title, detail: q.detail, options: [], answer: deny?.id ?? null, by: 'review' }); respond(deny?.id ?? null); return q.id; }
        const options = [...q.options];
        if (q.key && once) options.splice(options.indexOf(once) + 1, 0, { id: 'chat', label: `For this chat: ${q.keyLabel}`, kind: 'allow_chat' });
        send({ type: 'permission', id: q.id, tool: q.tool, title: q.title, detail: clip(q.detail || '', 3000), reason: q.reason || '', keyLabel: q.keyLabel, options: options.map(({ id: oid, label, kind, hint }) => ({ id: oid, label, kind, hint })) });
        return q.id;
      },
      cancelQuestion: (qid) => { const q = r.questions.get(qid); if (q) settle(q, null, 'harness'); },
    };
    r.cancel = () => { try { driver?.cancel(); } catch { /* */ } };
    driver = Live[h.live](ctx, PARSERS[h.parse] || PARSERS.text);
  }
  const parse = PARSERS[h.parse] || PARSERS.text;
  const st = {};
  let buf = '';
  let err = '';
  let errors = 0;
  let output = 0; // what the harness said (text, tools)
  function line(l) {
    if (!l.trim() && h.parse !== 'text') return;
    if (driver) {
      let m;
      try { m = JSON.parse(l); } catch { return; }
      try { driver.line(m); } catch (e) { line.emit({ type: 'error', message: `${h.title}: ${e.message}` }); }
      return;
    }
    let evs;
    try { evs = parse(l, st); } catch { evs = h.parse === 'text' ? [] : [{ type: 'log', text: l }]; }
    for (const ev of evs) line.emit(ev);
  }
  line.emit = (ev) => { if (ev.type === 'error') errors++; else if (ev.type === 'text' || ev.type === 'tool') output++; send(ev); };
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (s) => {
    buf += s;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { line(buf.slice(0, i)); buf = buf.slice(i + 1); }
  });
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (s) => { err = (err + s).slice(-8000); });
  const finish = (code, e) => {
    if (r.done) return;
    if (buf) line(buf), (buf = '');
    for (const q of r.questions.values()) if (!q.done) { q.done = true; send({ type: 'permission', id: q.id, answer: null, by: 'ended' }); }
    r.done = true;
    if (e) send({ type: 'error', message: e.message });
    else if (r.stopped) send({ type: 'error', message: 'stopped' });
    else if (code && !errors) send({ type: 'error', message: `${h.title} ended with code ${code}${err.trim() ? `:\n${err.trim().split('\n').slice(-12).join('\n')}` : ''}` });
    // a new session (its id chosen here, e.g. Copilot's --session-id) whose first run failed
    // before it said anything: the harness may never have saved it, so the next message must
    // not --resume it but start a new one
    if (fresh && !output && (e || r.stopped || code)) send({ type: 'session', id: null });
    send({ type: 'done', code, usage: st.usage || null });
    setTimeout(() => runs.delete(id), KEEP_MS).unref?.();
  };
  proc.on('error', (e) => finish(null, e));
  proc.on('close', (code) => finish(code));
  return { run: id, session: session || null };
}

/** Stops a run (its whole process group). */
export function stop(id) {
  const r = runs.get(id);
  if (!r || r.done) return false;
  r.stopped = true;
  r.cancel?.();
  try { process.kill(-r.proc.pid, 'SIGTERM'); } catch { try { r.proc.kill('SIGTERM'); } catch { /* */ } }
  setTimeout(() => { if (!r.done) try { process.kill(-r.proc.pid, 'SIGKILL'); } catch { /* */ } }, 4000).unref?.();
  return true;
}
/** A run's events so far (a page that reloaded picks it up again). */
export function events(id) {
  const r = runs.get(id);
  return r ? { done: r.done, events: r.events } : null;
}
export function stopAll() { for (const id of runs.keys()) stop(id); }
/** The person's answer to a harness's question: an option's id, 'chat' (allow it for the rest of the chat) or null (cancel). */
export function answer(runId, question, choice) {
  const r = runs.get(runId);
  if (!r?.answer) throw Object.assign(new Error('this run is over'), { status: 404 });
  if (!r.answer(question, choice)) throw Object.assign(new Error('this question was answered already, or has no such answer'), { status: 409 });
  return { ok: true };
}
// what "for this chat" allowed, per harness session (kept while the server runs)
const allowed = new Map();
function chatAllowed(session) {
  const k = session || '-';
  if (!allowed.has(k)) { allowed.set(k, new Set()); if (allowed.size > 500) allowed.delete(allowed.keys().next().value); }
  return allowed.get(k);
}

// ------------------------------------------------------------------ the prompt
/**
 * The message with the IDE's context: where the project is, how to refer to code (so the
 * IDE links it), and what the person chose to include (the file, the selection, the open
 * files, the local changes).
 */
export function buildPrompt({ text, root, cwd, context = {}, first = true, coordinator = false }) {
  const parts = [];
  const where = cwd && cwd !== root ? `${cwd} (in the IDE's folder ${root})` : root;
  const refer = 'When you refer to code, write its path relative to that folder with the line, as path:line (for example src/main/java/App.java:42) or path:from-to, so the IDE can link it.';
  // to a coordinator: a plan note people read on the board, so their words first
  if (coordinator) parts.push(text);
  else if (first) parts.push(`[java-web-ide] You are asked from an IDE. The project is ${where}. ${refer}`);
  const c = [];
  if (context.file) c.push(`- Current file: ${context.file.rel}${context.file.line ? ` (cursor at line ${context.file.line})` : ''}`);
  if (context.selection?.text) {
    const s = context.selection;
    c.push(`- Selected in ${s.rel}:${s.from}${s.to !== s.from ? '-' + s.to : ''}:\n\`\`\`${s.lang || ''}\n${clip(s.text, 60000)}\n\`\`\``);
  }
  if (context.openFiles?.length) c.push(`- Open in the editor: ${context.openFiles.slice(0, 40).join(', ')}`);
  if (context.changes) c.push(`- Local changes (git diff):\n\`\`\`diff\n${clip(context.changes, 40000)}\n\`\`\``);
  if (c.length) parts.push(`Context from the IDE:\n${c.join('\n')}`);
  if (context.mrText) parts.push(context.mrText);
  if (coordinator) parts.push(`(Sent from the IDE on ${where}: answer with atf plan reply. ${refer})`);
  else parts.push(text);
  return parts.join('\n\n');
}

// ------------------------------------------------------------------ ATF: the plan's coordinator
const ATF = () => process.env.JAVA_IDE_ATF || 'atf';
const HUMAN_ENV = { ATF_ACTOR: 'human', ATF_ROLE: 'human' };

/** The ATF project around `dir`: {project, root} (root: its .atf folder), or null. */
export function atfProjectOf(dir) {
  let d = path.resolve(dir);
  for (;;) {
    try { if (fs.statSync(path.join(d, '.atf')).isDirectory()) return { project: d, root: path.join(d, '.atf') }; } catch { /* */ }
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
}
async function atfJson(root, args, env = {}) {
  const r = await run(ATF(), [...args, '--json'], { cwd: path.dirname(root), env: harnessEnv({ ATF_DIR: root, ...env }) });
  if (r.err && r.err.code === 'ENOENT') throw Object.assign(new Error('`atf` is not installed (not on PATH; JAVA_IDE_ATF names it)'), { status: 400 });
  let out;
  try { out = JSON.parse(r.stdout); } catch { throw Object.assign(new Error((r.stderr || r.stdout || String(r.err?.message || 'atf failed')).trim().split('\n').slice(-3).join('\n')), { status: 400 }); }
  if (out && out.ok === false) throw Object.assign(new Error(out.message || out.error || 'atf refused'), { status: 400 });
  return out;
}

/**
 * The plans a chat can go to: the ATF project around `dir`, its open plans, and the one
 * `dir` belongs to (a task directory's plan, else the project's current one).
 */
export async function plans(dir) {
  const ctx = atfProjectOf(dir);
  if (!ctx) return { project: null, plans: [], reason: 'This folder is not in an ATF project.' };
  const list = (await atfJson(ctx.root, ['plan', 'list'])).filter((p) => !['completed', 'cancelled', 'failed', 'abandoned'].includes(p.status));
  let mine = null;
  const out = [];
  for (const p of list) {
    let show = null;
    try { show = await atfJson(ctx.root, ['plan', 'show', p.id]); } catch { /* */ }
    let task = null;
    for (const [id, t] of Object.entries(show?.tasks || {})) {
      const w = t.workspace?.name && path.join(ctx.project, t.workspace.name);
      if (w && (dir === w || dir.startsWith(w + path.sep))) task = id;
    }
    if (task && !mine) mine = p.id;
    out.push({ id: p.id, title: p.title, status: p.status, current: !!p.current, coordinator: show?.coordinator || null, task });
  }
  if (!mine) mine = (out.find((p) => p.current) || out[0])?.id || null;
  return { project: ctx.project, root: ctx.root, plans: out, plan: mine, reason: out.length ? null : 'No open plan in this ATF project.' };
}

/** Your message to the plan's coordinator: a plan note as the human (it wakes the coordinator). Returns its seq. */
export async function tellCoordinator(dir, plan, text) {
  const ctx = atfProjectOf(dir);
  if (!ctx) throw Object.assign(new Error('not in an ATF project'), { status: 400 });
  await atfJson(ctx.root, ['plan', 'note', text], { ATF_PLAN: plan, ...HUMAN_ENV });
  const show = await atfJson(ctx.root, ['plan', 'show', plan]);
  const mine = [...(show.notes || [])].reverse().find((n) => n.actor === 'human' && n.message === text);
  return { seq: mine?.seq ?? show.last_seq ?? 0, coordinator: show.coordinator || null };
}

/** What the coordinator (or anyone but the human) said on the plan after `after`: its replies, notes and questions. */
export async function coordinatorSaid(dir, plan, after = 0) {
  const ctx = atfProjectOf(dir);
  if (!ctx) throw Object.assign(new Error('not in an ATF project'), { status: 400 });
  const show = await atfJson(ctx.root, ['plan', 'show', plan]);
  const items = [];
  for (const n of show.notes || []) if (n.seq > after && n.actor !== 'human' && !['checkpoint', 'seen'].includes(n.kind)) items.push({ seq: n.seq, ts: n.ts, actor: n.actor, kind: n.kind, text: n.message });
  for (const id of show.forder || []) {
    const q = show.fquestions?.[id];
    if (q && q.seq > after && q.actor !== 'human' && (q.for === 'human' || !q.for)) items.push({ seq: q.seq, ts: q.ts, actor: q.actor, kind: 'question', id, text: q.message, open: q.status === 'open' });
  }
  items.sort((a, b) => a.seq - b.seq);
  return { items, last: show.last_seq ?? after, coordinator: show.coordinator || null, title: show.title };
}

// ------------------------------------------------------------------ merge requests
const SEVERITIES = ['must-fix', 'should-fix', 'consider', 'nit'];
const threadText = (threads) => threads.map((t) => `- thread ${t.id}${t.file ? ` on ${t.file}:${t.line} (${t.side} side)` : ' (general)'}${t.resolved ? ' [resolved]' : ''}${t.outdated ? ' [outdated]' : ''}:\n${t.notes.map((n) => `  - ${n.author}: ${n.body.replace(/\n/g, '\n    ')}`).join('\n')}`).join('\n');

/**
 * The prompt for an AI's work on a merge request: 'review' (findings by severity), 'comments'
 * (each thread: addressed or not, and a reply to suggest), 'describe' (a title and
 * description for a new MR). The answer ends with one JSON block (extractJson).
 */
export function mrPrompt(task, { mr, repo, diff, threads = [], refs: r = {}, commits = [], focus = '', previous = [] }) {
  const L = r.local;
  const where = L
    ? `The repository is ${repo}, checked out on the MR's branch (${L.branch}) with the person's local work: ${[L.ahead ? `${L.ahead} commit${L.ahead === 1 ? '' : 's'} not pushed` : '', L.changed ? `${L.changed} uncommitted file${L.changed === 1 ? '' : 's'}` : ''].filter(Boolean).join(', ') || 'nothing beyond the MR'}${L.behind ? `; it lacks ${L.behind} commit${L.behind === 1 ? '' : 's'} of the MR (not pulled)` : ''}. Review the working tree as it is on disk: read the files directly. The diff below goes from the base to the working tree; the base's version of a file: \`git show ${r.base}:<path>\`.`
    : r.unfetched
    ? `The repository is ${repo}, but the MR's code could not be fetched here (${r.unfetched.split('\n')[0].slice(0, 200)}): its diff below comes from the server's API. The checkout may be on another branch: the files on disk may not be the MR's version; read them for context, and judge the change by the diff.`
    : `The repository is ${repo}. Its checkout may be on another branch: read the MR's version of a file with \`git show ${r.head || 'HEAD'}:<path>\`${r.base ? `, the target's with \`git show ${r.base}:<path>\`` : ''}.`;
  const head = mr ? `Merge request ${mr.ref} “${mr.title}” (${mr.source} → ${mr.target}) by ${mr.author?.login || 'someone'}.\n\nIts description:\n${mr.description || '(none)'}` : '';
  const noPost = 'Do not change any file, and do not post, comment or push anything: only answer here.';
  if (task === 'review') return [
    `[java-web-ide] Review this merge request as a careful senior reviewer. ${noPost}`,
    head, where,
    threads.length ? `Comments already made (do not repeat them):\n${threadText(threads)}` : '',
    focus ? `The person asks you to look especially at: ${focus}` : '',
    previous.length ? `An earlier review of this MR found the following (each with its id). Check each one against the code now: still there, or fixed. Some were dismissed by the person [dismissed] or already posted as comments [posted]; judge those too.\n${previous.map((x, i) => `- ${x.id || 'F' + (i + 1)}${x.dismissed ? ' [dismissed]' : ''}${x.posted ? ' [posted]' : ''} ${String(x.severity || '')}: ${String(x.title || '').slice(0, 200)}${x.file ? ` (${x.file}${x.line ? ':' + x.line : ''})` : ''}\n  ${String(x.body || '').replace(/\s+/g, ' ').slice(0, 400)}`).join('\n')}` : '',
    `The diff (${L ? 'base → working tree' : 'base...head'}):\n\`\`\`diff\n${diff}\n\`\`\``,
    `Look for bugs, wrong logic, missing error handling, security problems, concurrency and data issues, missing or wrong tests, API and compatibility breaks, then readability. Read the surrounding code where the diff is not enough. Each finding must point at the line in the MR's version of the file (the new side) or, for removed code, the old side.`,
    `Answer with a short overall assessment (two or three sentences), then exactly one JSON block, the findings ordered by severity:\n\`\`\`json\n{"summary": "…", "verdict": "approve" | "approve with changes" | "request changes", "findings": [{"severity": "must-fix" | "should-fix" | "consider" | "nit", "title": "one line", "file": "path in the repository", "line": 42, "endLine": 44, "side": "new" | "old", "body": "what is wrong, why it matters, what to do (Markdown)", "suggestion": "replacement code for line..endLine, only when it is clear"}]}\n\`\`\`\nmust-fix: wrong behaviour, data loss, security, a break; should-fix: likely problems, missing tests; consider: design and maintainability; nit: style. No findings: an empty list.${previous.length ? `\nThe earlier findings: one that is still there is a finding again, with \`"previous": "<its id>"\` (its line where it is now; reword it only when it changed). Add \`"fixed": ["<id>", …]\` next to "findings" for the earlier ones the code fixes now. Every earlier finding is either in "fixed" or a finding with its id in "previous". In the summary name earlier findings by their id (F3); not in a title or body, which may be posted where nobody knows the ids. Give new ones no id: the IDE does.` : ''}`,
  ].filter(Boolean).join('\n\n');
  if (task === 'comments') return [
    `[java-web-ide] Go through the review comments of this merge request and say, for each thread, whether the MR's current code addresses it, and what to reply. ${noPost}`,
    head, where,
    `The threads:\n${threadText(threads)}`,
    `The diff (base...head):\n\`\`\`diff\n${diff}\n\`\`\``,
    `Answer with a short overview, then exactly one JSON block:\n\`\`\`json\n{"threads": [{"id": "the thread's id as given", "status": "addressed" | "open" | "question" | "disagree" | "outdated", "assessment": "what the code does about it now (Markdown, with path:line)", "reply": "a reply to post in the thread, written as the MR's author or reviewer would (empty when none is needed)"}]}\n\`\`\``,
  ].filter(Boolean).join('\n\n');
  if (task === 'ask') return [
    `[java-web-ide] A question about one review thread of this merge request. ${noPost}`,
    head, where,
    `The thread:\n${threadText(threads)}`,
    `The diff (base...head):\n\`\`\`diff\n${diff}\n\`\`\``,
    `The question: ${focus || 'What does this thread ask for, is it addressed, and what should be done?'}`,
    `Answer in Markdown, short, with path:line for code. If a reply to post in the thread would help, end with one JSON block:\n\`\`\`json\n{"reply": "the reply, written as the person asking would post it"}\n\`\`\``,
  ].filter(Boolean).join('\n\n');
  if (task === 'describe') return [
    `[java-web-ide] Write the title and description of a new merge request from ${r.source} to ${r.target}. ${noPost}`,
    where,
    commits.length ? `Its commits:\n${commits.map((c) => `- ${c.subject}${c.body ? `\n  ${c.body.replace(/\n/g, '\n  ')}` : ''}`).join('\n')}` : '',
    `The diff:\n\`\`\`diff\n${diff}\n\`\`\``,
    `The description: what changes and why, how it was tested, what reviewers should look at (Markdown, short). Answer with exactly one JSON block:\n\`\`\`json\n{"title": "…", "description": "…"}\n\`\`\``,
  ].filter(Boolean).join('\n\n');
  throw Object.assign(new Error(`unknown task ${task}`), { status: 400 });
}

/** The last JSON object of an answer (a ```json block, else the last {...} that parses). */
export function extractJson(text) {
  const s = String(text || '');
  const blocks = [...s.matchAll(/```(?:json)?\s*\n([\s\S]*?)\n```/g)].map((m) => m[1]).reverse();
  for (const b of blocks) { try { return JSON.parse(b); } catch { /* */ } }
  for (let i = s.lastIndexOf('{'); i >= 0; i = s.lastIndexOf('{', i - 1)) {
    let depth = 0;
    for (let j = i; j < s.length; j++) {
      if (s[j] === '{') depth++;
      else if (s[j] === '}' && --depth === 0) { try { const v = JSON.parse(s.slice(i, j + 1)); if (v && typeof v === 'object' && (v.findings || v.threads || v.title)) return v; } catch { /* */ } break; }
    }
    if (i === 0) break;
  }
  return null;
}
/** Findings in order: must-fix first; unknown severities as "consider". */
export function sortFindings(list) {
  return (Array.isArray(list) ? list : [])
    .filter((f) => f && typeof f === 'object')
    .map((f) => ({ ...f, severity: SEVERITIES.includes(String(f.severity).toLowerCase()) ? String(f.severity).toLowerCase() : 'consider' }))
    .sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
}

/** Which findings a message names ("F3", "f2 and F5", "F2-F5"): (id) => boolean. */
export function namedFindings(text) {
  const ranges = [...String(text || '').matchAll(/\bF(\d+)(?:\s*(?:-|–|to)\s*F?(\d+))?\b/gi)].map((m) => [+m[1], +(m[2] || m[1])]);
  return (id) => { const n = +String(id).slice(1); return ranges.some(([a, b]) => n >= a && n <= b); };
}
/** One finding for the chat: its start, or all of it when the message names it. */
function findingText(f, i, named) {
  const id = f.id || `F${i + 1}`;
  const marks = [f.state && f.state !== 'open' ? f.state : '', f.posted ? 'posted' : '', f.dismissed ? 'dismissed' : ''].filter(Boolean).map((x) => ` [${x}]`).join('');
  const head = `${id} [${f.severity}] ${f.title}${f.file ? ` (${f.file}${f.line ? `:${f.line}${f.endLine && f.endLine !== f.line ? '-' + f.endLine : ''}` : ''}${f.side === 'old' ? ', the old side' : ''})` : ''}${marks}: `;
  const body = String(f.body || '');
  if (!named(id)) return head + body.replace(/\s+/g, ' ').slice(0, 400);
  return `${head}\n${body.slice(0, 8000)}${f.suggestion ? `\nIts suggested code:\n\`\`\`\n${String(f.suggestion).slice(0, 8000)}\n\`\`\`` : ''}`;
}

/**
 * What a chat about a merge request knows: the MR, its threads, the AI review's findings, and
 * (in its first message) the diff; how to propose actions the IDE turns into buttons.
 */
export function mrChatContext({ mr, threads, findings = [], text = '', diff = null, refs: r = {}, repo, first }) {
  const parts = [`This chat is about the merge request ${mr.ref} “${mr.title}” (${mr.source} → ${mr.target}, ${mr.state}${mr.draft ? ', draft' : ''}) by ${mr.author?.login || 'someone'}: ${mr.url}. The repository is ${repo}; paths in the MR are relative to it.`];
  if (first) {
    parts.push(`Its description:\n${mr.description || '(none)'}`);
    parts.push(r.unfetched
      ? `Its code could not be fetched here (${String(r.unfetched).split('\n')[0].slice(0, 200)}): the diff below is from the server's API, and the files on disk may be another branch's.`
      : `Read the MR's version of a file with \`git show ${r.head}:<path>\`, the target's with \`git show ${r.base}:<path>\`; the checkout may be on another branch.`);
  }
  parts.push(threads.length ? `Its review threads now (ids for actions):\n${threadText(threads)}` : 'It has no review threads yet.');
  if (findings.length) {
    const named = namedFindings(text);
    parts.push(`An AI review's findings, each with its id (not posted unless it says so). The person names them by id, "F3"; do the same, in just that form: the IDE makes it a link. The ids are only known here, so leave them out of anything to post.\n${findings.map((f, i) => findingText(f, i, named)).join('\n')}`);
  }
  if (first && diff) parts.push(`The diff (base...head):\n\`\`\`diff\n${diff}\n\`\`\``);
  if (first) parts.push('You never post anything yourself. When replies, new comments or resolving threads would help, propose them in one block the IDE shows as buttons for the person to post:\n```mr-actions\n[{"action": "reply", "thread": "<thread id>", "body": "…"}, {"action": "resolve", "thread": "<thread id>"}, {"action": "comment", "file": "<path>", "line": 12, "body": "…"}, {"action": "comment", "body": "a comment on the MR"}]\n```');
  return parts.join('\n\n');
}
