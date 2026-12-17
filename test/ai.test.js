// server/ai.js: the harnesses' output parsers, a run of a harness of your own (a fake CLI),
// the prompt, ATF's model menus, and a chat with a plan's coordinator through ATF.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

let tmp, AI;
before(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ide-ai-')));
  // a harness of your own: a script that answers as Claude Code's stream-json does
  const fake = path.join(tmp, 'fake-agent');
  fs.writeFileSync(fake, `#!/usr/bin/env node
const a = process.argv.slice(2);
const say = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
if (a.includes('--slow')) { setTimeout(() => {}, 60000); return; }
const session = a.includes('--resume') ? a[a.indexOf('--resume') + 1] : 'sess-1';
say({ type: 'system', subtype: 'init', session_id: session, model: a.includes('--model') ? a[a.indexOf('--model') + 1] : 'm0' });
say({ type: 'stream_event', session_id: session, event: { type: 'message_start', message: { id: 'msg1' } } });
say({ type: 'stream_event', session_id: session, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'See src/A.java' } } });
say({ type: 'stream_event', session_id: session, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ':2 (' + process.cwd().split('/').pop() + ')' } } });
say({ type: 'assistant', session_id: session, message: { id: 'msg1', content: [{ type: 'text', text: 'See src/A.java:2' }, { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'src/A.java' } }] } });
say({ type: 'user', session_id: session, message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'class A {}' }] } });
say({ type: 'result', subtype: 'success', is_error: false, session_id: session, total_cost_usd: 0.001, num_turns: 1 });
`);
  fs.chmodSync(fake, 0o755);
  // Copilot (the built-in harness, its binary replaced): a prompt with "fail" ends at once with
  // nothing on stdout, as when it cannot start; else it answers and says which session it was
  const copilot = path.join(tmp, 'fake-copilot');
  fs.writeFileSync(copilot, `#!/usr/bin/env node
const a = process.argv.slice(2);
const p = a[a.indexOf('-p') + 1];
if (p.includes('fail')) { process.stderr.write('Error: cannot start\\n'); process.exit(1); }
const s = a.includes('--resume') ? 'resume ' + a[a.indexOf('--resume') + 1] : 'new ' + a[a.indexOf('--session-id') + 1];
process.stdout.write('ok: ' + s + '\\n');
if (p.includes('crash')) process.exit(2);
`);
  fs.chmodSync(copilot, 0o755);
  const cfg = path.join(tmp, 'ai.json');
  fs.writeFileSync(cfg, JSON.stringify({ harnesses: {
    fake: { title: 'Fake', bin: fake, parse: 'claude', args: ['-p', '{prompt}', '--model', '{model}', '--resume', '{session}', '--mode', '{mode}'] },
    slow: { title: 'Slow', bin: fake, parse: 'claude', args: ['--slow'] },
    codex: { extraArgs: ['--profile', 'x'] },
    copilot: { bin: copilot },
    gone: { title: 'Gone', bin: fake, args: ['-p', '{prompt}'], disabled: true },
  } }));
  process.env.JAVA_IDE_AI_CONFIG = cfg;
  AI = await import('../server/ai.js');
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const runToEnd = (opts) => new Promise((resolve, reject) => {
  const evs = [];
  try {
    AI.start(opts, (ev) => { evs.push(ev); if (ev.type === 'done') resolve(evs); });
  } catch (e) { reject(e); }
});

test('Claude Code stream-json: streamed text once, tools, session, errors', () => {
  const st = {};
  const evs = [
    { type: 'system', subtype: 'init', session_id: 's1', model: 'claude-x' },
    { type: 'stream_event', session_id: 's1', event: { type: 'message_start', message: { id: 'm1' } } },
    { type: 'stream_event', session_id: 's1', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi' } } },
    { type: 'assistant', session_id: 's1', message: { id: 'm1', content: [{ type: 'text', text: 'Hi' }, { type: 'tool_use', id: 'u1', name: 'Edit', input: { file_path: 'a.java' } }] } },
    { type: 'user', session_id: 's1', message: { content: [{ type: 'tool_result', tool_use_id: 'u1', is_error: true, content: [{ type: 'text', text: 'denied' }] }] } },
    { type: 'result', is_error: true, result: 'Failed to authenticate', session_id: 's1' },
  ].flatMap((o) => AI.PARSERS.claude(JSON.stringify(o), st));
  assert.deepEqual(evs.map((e) => e.type), ['session', 'info', 'text', 'tool', 'tool', 'error']);
  assert.equal(evs.filter((e) => e.type === 'text').length, 1, 'the streamed text is not repeated');
  assert.equal(evs[4].status, 'error');
  assert.equal(evs[4].output, 'denied');
});

test('Codex --json, opencode --format json and pi --mode json', () => {
  const codex = [
    { type: 'thread.started', thread_id: 'th1' },
    { type: 'item.started', item: { id: 'i1', type: 'command_execution', command: 'ls', aggregated_output: '', exit_code: null, status: 'in_progress' } },
    { type: 'item.completed', item: { id: 'i1', type: 'command_execution', command: 'ls', aggregated_output: 'a\n', exit_code: 1, status: 'completed' } },
    { type: 'item.completed', item: { id: 'i2', type: 'file_change', changes: [{ path: '/x/a.java', kind: 'update' }], status: 'completed' } },
    { type: 'item.completed', item: { id: 'i3', type: 'agent_message', text: 'Done: a.java:1' } },
    { type: 'turn.failed', error: { message: 'quota' } },
  ].flatMap((o) => AI.PARSERS.codex(JSON.stringify(o), {}));
  assert.deepEqual(codex.map((e) => `${e.type}:${e.status || e.id || e.message || ''}`), ['session:th1', 'tool:running', 'tool:error', 'tool:done', 'text:i3', 'error:quota']);
  assert.deepEqual(codex[3].input.files, [{ path: '/x/a.java', kind: 'update' }]);

  const st = {};
  const oc = [
    { type: 'step_start', sessionID: 'ses_1', part: {} },
    { type: 'tool_use', sessionID: 'ses_1', part: { callID: 'c1', tool: 'read', state: { status: 'completed', input: { filePath: '/x/a.java' }, output: 'x' } } },
    { type: 'text', sessionID: 'ses_1', part: { id: 'p1', text: 'It prints hi.' } },
  ].flatMap((o) => AI.PARSERS.opencode(JSON.stringify(o), st));
  assert.deepEqual(oc.map((e) => e.type), ['session', 'tool', 'text']);
  assert.equal(oc[1].status, 'done');

  const ps = {};
  const pi = [
    { type: 'message_start', message: { role: 'assistant' } },
    { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'He' } },
    { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'llo' } },
    { type: 'tool_execution_start', toolCallId: 'k', toolName: 'read', args: { path: 'a.java' } },
    { type: 'tool_execution_end', toolCallId: 'k', isError: false, result: { content: [{ type: 'text', text: 'body' }] } },
  ].flatMap((o) => AI.PARSERS.pi(JSON.stringify(o), ps));
  assert.deepEqual(pi.map((e) => e.delta || e.status), ['He', 'llo', 'running', 'done']);
  assert.equal(pi[3].output, 'body');
});

test('your own harnesses and changes to the built-in ones (ai.json)', () => {
  const hs = AI.harnesses();
  assert.ok(hs.fake && hs.slow && hs.pi && hs.claude && hs.opencode);
  assert.equal(hs.gone, undefined, 'disabled');
  // an empty placeholder drops itself and the flag before it
  assert.deepEqual(hs.fake.args({ prompt: 'q', model: '', session: '', mode: 'ask' }), ['-p', 'q', '--mode', 'ask']);
  assert.deepEqual(hs.fake.args({ prompt: 'q', model: 'm', session: 's', mode: 'agent' }), ['-p', 'q', '--model', 'm', '--resume', 's', '--mode', 'agent']);
  // extraArgs go first; read only unless Agent; resuming
  const ask = hs.codex.args({ prompt: 'q', model: '', thinking: 'high', session: '', mode: 'ask' });
  assert.deepEqual(ask.slice(0, 3), ['--profile', 'x', 'exec']);
  assert.ok(ask.includes('sandbox_mode="read-only"') && ask.includes('model_reasoning_effort="high"') && ask.at(-1) === 'q');
  const again = hs.codex.args({ prompt: 'q', session: 'th1', mode: 'agent' });
  assert.deepEqual(again.slice(2, 4), ['exec', 'resume']);
  assert.ok(again.includes('sandbox_mode="workspace-write"') && again.at(-2) === 'th1');
  assert.ok(hs.claude.args({ prompt: 'q', mode: 'ask' }).join(' ').includes('--permission-mode plan'));
  assert.ok(hs.claude.args({ prompt: 'q', mode: 'agent' }).join(' ').includes('--permission-mode acceptEdits'));
  assert.ok(hs.pi.args({ prompt: 'q', mode: 'ask', session: '/s.jsonl' }).includes('read,grep,find,ls'));
  assert.ok(!hs.pi.args({ prompt: 'q', mode: 'agent', session: '/s.jsonl' }).includes('--tools'));
});

test('a run: its events, its session resumed, its folder; a stop', async () => {
  const proj = path.join(tmp, 'proj');
  fs.mkdirSync(proj);
  const evs = await runToEnd({ harness: 'fake', model: 'big', mode: 'ask', prompt: 'hello', cwd: proj });
  const text = evs.filter((e) => e.type === 'text').map((e) => e.delta).join('');
  assert.equal(text, 'See src/A.java:2 (proj)');
  assert.equal(evs.find((e) => e.type === 'session').id, 'sess-1');
  assert.equal(evs.find((e) => e.type === 'info').model, 'big');
  assert.deepEqual(evs.filter((e) => e.type === 'tool').map((e) => e.status), ['running', 'done']);
  assert.equal(evs.at(-1).type, 'done');
  assert.equal(evs.at(-1).code, 0);
  const again = await runToEnd({ harness: 'fake', mode: 'ask', session: 'sess-9', prompt: 'more', cwd: proj });
  assert.ok(again.filter((e) => e.type === 'session').every((e) => e.id === 'sess-9'));

  const evs2 = [];
  const done = new Promise((resolve) => {
    const r = AI.start({ harness: 'slow', prompt: 'x', cwd: proj }, (ev) => { evs2.push(ev); if (ev.type === 'done') resolve(); });
    setTimeout(() => assert.equal(AI.stop(r.run), true), 300);
  });
  await done;
  assert.deepEqual(evs2.map((e) => e.message || e.type), ['stopped', 'done']);

  assert.throws(() => AI.start({ harness: 'nope', prompt: 'x', cwd: proj }, () => {}), /unknown harness/);
  assert.throws(() => AI.start({ harness: 'claude', thinking: 'turbo', prompt: 'x', cwd: proj }, () => {}), /thinking level|not installed/);
});

test('the prompt: the context chosen, and to a coordinator the words first', () => {
  const p = AI.buildPrompt({ text: 'Why?', root: '/w', cwd: '/w', context: { file: { rel: 'src/A.java', line: 3 }, selection: { rel: 'src/A.java', from: 2, to: 4, text: 'int x;', lang: 'java' }, openFiles: ['src/A.java', 'pom.xml'], changes: '--- a\n+++ b' } });
  assert.match(p, /^\[java-web-ide\] .*The project is \/w\. .*path:line/);
  assert.match(p, /Current file: src\/A\.java \(cursor at line 3\)/);
  assert.match(p, /Selected in src\/A\.java:2-4:\n```java\nint x;\n```/);
  assert.match(p, /Open in the editor: src\/A\.java, pom\.xml/);
  assert.match(p, /```diff\n--- a/);
  assert.ok(p.endsWith('\n\nWhy?'));
  assert.ok(!AI.buildPrompt({ text: 'More', root: '/w', first: false }).includes('[java-web-ide]'));
  const c = AI.buildPrompt({ text: 'Merge it?', root: '/w', cwd: '/w/repo', coordinator: true });
  assert.ok(c.startsWith('Merge it?\n\n'));
  assert.match(c, /answer with atf plan reply/);
});

test('ATF model menus from its config', () => {
  const menus = AI.atfModelMenus(`
# comment
[sessions]
agent_kind = "pi"
[sessions.copilot.models]
fast = { model = "gpt-5-mini", thinking = "low", use = "mechanical edits" }
deep = { model = "claude-opus-5.5", thinking = "high" }
[sessions.pi.models.big]
model = "anthropic/claude-opus-5.5"
use = "design"
[codex.models]
quick = { model = "gpt-6-mini" }
`);
  assert.deepEqual(menus.copilot.map((m) => `${m.name}=${m.model}/${m.thinking}`), ['fast=gpt-5-mini/low', 'deep=claude-opus-5.5/high']);
  assert.deepEqual(menus.pi, [{ name: 'big', model: 'anthropic/claude-opus-5.5', use: 'design' }]);
  assert.equal(menus.codex[0].model, 'gpt-6-mini');
});

test('a chat with a plan’s coordinator: a note in, its reply and questions back', async (t) => {
  if (!AI.which('atf')) return t.skip('atf is not installed');
  const proj = path.join(tmp, 'atfproj');
  fs.mkdirSync(path.join(proj, 'svc'), { recursive: true });
  const env = { ...process.env, ATF_DIR: undefined };
  delete env.ATF_DIR; delete env.ATF_PLAN; delete env.ATF_ROLE;
  const atf = (args, actor = 'coord') => execFileSync('atf', args, { cwd: proj, env: { ...env, ATF_ACTOR: actor } }).toString();
  atf(['init']);
  const plan = JSON.parse(atf(['plan', 'new', 'Chat test', '--json'])).plan;
  // from a folder inside the project: its plan
  const ps = await AI.plans(path.join(proj, 'svc'));
  assert.equal(ps.project, proj);
  assert.equal(ps.plan, plan);
  assert.equal(ps.plans[0].coordinator, 'coord');
  const sent = await AI.tellCoordinator(path.join(proj, 'svc'), plan, 'Is svc ready?');
  assert.ok(sent.seq > 0);
  atf(['plan', 'reply', 'Yes, see svc/App.java:3']);
  atf(['plan', 'ask', 'Ship today?']);
  const said = await AI.coordinatorSaid(proj, plan, sent.seq);
  assert.deepEqual(said.items.map((i) => `${i.actor}:${i.kind}:${i.text}`), ['coord:reply:Yes, see svc/App.java:3', 'coord:question:Ship today?']);
  assert.equal((await AI.coordinatorSaid(proj, plan, said.last)).items.length, 0);
  const none = await AI.plans(tmp);
  assert.equal(none.project, null);
});

test('Copilot: a new session whose first run fails before any output is dropped, not resumed', async () => {
  const proj = path.join(tmp, 'proj-copilot');
  fs.mkdirSync(proj, { recursive: true });
  const sessions = (evs) => evs.filter((e) => e.type === 'session').map((e) => e.id);
  // fails at once: its id first (as it is chosen up front), then null before done
  const failed = await runToEnd({ harness: 'copilot', mode: 'ask', prompt: 'fail please', cwd: proj });
  const ids = sessions(failed);
  assert.equal(ids.length, 2);
  assert.match(ids[0], /^[0-9a-f-]{36}$/);
  assert.equal(ids[1], null);
  assert.ok(failed.findIndex((e) => e.type === 'session' && e.id === null) < failed.findIndex((e) => e.type === 'done'));
  assert.match(failed.find((e) => e.type === 'error').message, /ended with code 1:\nError: cannot start/);
  // a page applies the events in order: the chat has no session, so the next message starts one
  const chat = {};
  for (const ev of failed) if (ev.type === 'session') chat.session = ev.id;
  assert.equal(chat.session, null);
  const next = await runToEnd({ harness: 'copilot', mode: 'ask', session: chat.session, prompt: 'hello', cwd: proj });
  const text = next.filter((e) => e.type === 'text').map((e) => e.delta).join('');
  assert.match(text, /^ok: new [0-9a-f-]{36}\n$/, 'a new session (--session-id), not --resume');
  assert.deepEqual(sessions(next).length, 1);
  // it answered, then failed: it has the session, so it stays
  const crashed = await runToEnd({ harness: 'copilot', mode: 'ask', prompt: 'crash', cwd: proj });
  assert.ok(sessions(crashed).every(Boolean));
  // a resumed session that fails is not dropped (Copilot saved it before)
  const resumed = await runToEnd({ harness: 'copilot', mode: 'ask', session: sessions(next)[0], prompt: 'fail again', cwd: proj });
  assert.deepEqual(sessions(resumed), [sessions(next)[0]]);
});

test('Copilot’s models from `copilot help config`', () => {
  const help = `Configuration Settings:

  \`allowed_urls\`: list of URLs or domains that are allowed.

  \`model\`: AI model to use for Copilot CLI; can be changed with /model command or --model flag option.
    - "claude-sonnet-4.5"
    - "claude-haiku-4.5"
    - "gpt-5"
    - "gpt-5.1-codex"

  \`parallel_tool_execution\`: whether to run tools in parallel.
    - "true"
`;
  assert.deepEqual(AI.copilotModels(help), ['claude-sonnet-4.5', 'claude-haiku-4.5', 'gpt-5', 'gpt-5.1-codex']);
  assert.deepEqual(AI.copilotModels('model: the model\n  - "a"\n  - "b"\nstream: on\n  - "x"'), ['a', 'b']);
  assert.deepEqual(AI.copilotModels('no settings here'), []);
});

test('Copilot usage: the quotas from GitHub, the one to show, one not in the plan', async () => {
  const { copilotQuotas } = await import('../server/ai.js');
  const snap = (o) => ({ overage_count: 0, overage_permitted: false, unlimited: false, ...o });
  const u = copilotQuotas({
    copilot_plan: 'individual', access_type_sku: 'monthly_subscriber', quota_reset_date: '2027-01-01', quota_reset_date_utc: '2027-01-01T00:00:00.000Z',
    quota_snapshots: {
      completions: snap({ unlimited: true, entitlement: 0, remaining: 0, percent_remaining: 100 }),
      chat: snap({ unlimited: true, entitlement: 0, remaining: 0, percent_remaining: 100 }),
      premium_interactions: snap({ entitlement: 300, remaining: 64, percent_remaining: 21.3, credits_used: 236, overage_count: 2, overage_permitted: true }),
    },
  });
  assert.equal(u.main, 'premium_interactions');
  assert.equal(u.resetDate, '2027-01-01T00:00:00.000Z');
  assert.deepEqual(u.quotas.map((q) => q.id), ['premium_interactions', 'chat', 'completions']);
  const p = u.quotas[0];
  assert.deepEqual([p.used, p.total, Math.round(p.percentUsed * 10) / 10, p.overage, p.overagePermitted, p.included], [236, 300, 78.7, 2, true, true]);
  assert.equal(u.quotas[1].unlimited, true);
  // a free plan: no premium requests (0 of 0: not in the plan, not 100 % used), chat is shown
  const f = copilotQuotas({ quota_snapshots: { premium_interactions: snap({ entitlement: 0, remaining: 0, percent_remaining: 0 }), chat: snap({ entitlement: 200, remaining: 150, percent_remaining: 75 }) } });
  assert.equal(f.main, 'chat');
  assert.deepEqual([f.quotas[0].included, f.quotas[0].percentUsed], [false, 0]);
  assert.deepEqual([f.quotas[1].used, f.quotas[1].percentUsed], [50, 25]);
});

test('Copilot usage: a token in Copilot CLI’s or the editors’ files, under any key', async () => {
  const { tokensInFile } = await import('../server/ai.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-copilot-'));
  const f = (name, text) => { fs.writeFileSync(path.join(dir, name), text); return path.join(dir, name); };
  const fake = 'gho_' + 'a'.repeat(36);
  assert.deepEqual(tokensInFile(f('config.json', `// Copilot CLI\n{"logged_in_users": [{"login": "x"}], "copilot_tokens": {"https://github.com:x": "${fake}"}, "model": "gpt"}`)), [fake]);
  assert.deepEqual(tokensInFile(f('apps.json', `{"github.com:Iv1.b507a08c87ecfe98": {"user": "x", "oauth_token": "${fake}"}}`)), [fake]);
  assert.deepEqual(tokensInFile(f('mac.json', '// keychain\n{"firstLaunchAt": "2026-09-04"}')), []);
  assert.equal(tokensInFile(path.join(dir, 'none.json')), null);
  fs.rmSync(dir, { recursive: true, force: true });
});
