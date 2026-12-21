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
  // the live harnesses (their binaries replaced): each asks one question, for `npm test`, and
  // writes its arguments to <name>.args
  const script = (name, body) => { const f = path.join(tmp, name); fs.writeFileSync(f, `#!/usr/bin/env node
require('fs').writeFileSync(__filename + '.args', JSON.stringify(process.argv.slice(2)));
const say = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let buf = '';
process.stdin.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); on(JSON.parse(l)); } });
${body}`); fs.chmodSync(f, 0o755); return f; };
  // Claude Code with --permission-prompt-tool stdio: a user message in, a can_use_tool request out
  const claude = script('fake-claude', `
const sid = process.argv.includes('--resume') ? process.argv[process.argv.indexOf('--resume') + 1] : 'cl-1';
function on(m) {
  if (m.type === 'user') {
    say({ type: 'system', subtype: 'init', session_id: sid, model: 'fake' });
    say({ type: 'assistant', session_id: sid, message: { id: 'a1', content: [{ type: 'tool_use', id: 'u1', name: 'Bash', input: { command: 'npm test' } }] } });
    say({ type: 'control_request', request_id: 'r1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'npm test' }, description: 'Run the tests', permission_suggestions: [{ type: 'addRules', behavior: 'allow', destination: 'localSettings', rules: [{ toolName: 'Bash', ruleContent: 'npm test:*' }] }] } });
  } else if (m.type === 'control_response') {
    const r = m.response.response;
    say({ type: 'user', session_id: sid, message: { content: [{ type: 'tool_result', tool_use_id: 'u1', is_error: r.behavior !== 'allow', content: r.behavior === 'allow' ? 'ok' + (r.updatedPermissions ? ' +rule' : '') : r.message }] } });
    say({ type: 'result', subtype: 'success', is_error: false, session_id: sid, num_turns: 1 });
  }
}`);
  // Codex's app-server
  const codex = script('fake-codex', `
function on(m) {
  if (m.method === 'initialize') say({ id: m.id, result: {} });
  else if (m.method === 'thread/start') say({ id: m.id, result: { thread: { id: 'th-new' } } });
  else if (m.method === 'thread/resume') say(m.params.threadId === 'gone' ? { id: m.id, error: { code: -1, message: 'no rollout' } } : { id: m.id, result: { thread: { id: m.params.threadId } } });
  else if (m.method === 'turn/start') {
    require('fs').writeFileSync(__filename + '.turn', JSON.stringify(m.params));
    say({ id: m.id, result: { turn: { id: 't1' } } });
    say({ method: 'item/started', params: { item: { type: 'commandExecution', id: 'c1', command: "/bin/zsh -lc 'npm test'", commandActions: [{ command: 'npm test' }] } } });
    say({ id: 0, method: 'item/commandExecution/requestApproval', params: { itemId: 'c1', command: "/bin/zsh -lc 'npm test'", commandActions: [{ command: 'npm test' }], availableDecisions: ['accept', 'cancel'] } });
  } else if (m.id === 0) {
    const ok = m.result.decision === 'accept';
    say({ method: 'item/completed', params: { item: { type: 'commandExecution', id: 'c1', command: 'npm test', status: ok ? 'completed' : 'declined', exitCode: ok ? 0 : null, aggregatedOutput: ok ? 'pass' : '' } } });
    say({ method: 'item/agentMessage/delta', params: { itemId: 'm1', delta: ok ? 'ran' : 'not run' } });
    say({ method: 'item/completed', params: { item: { type: 'agentMessage', id: 'm1', text: ok ? 'ran' : 'not run' } } });
    say({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
  }
}`);
  // an ACP agent (as Copilot CLI's --acp)
  const copilot = script('fake-copilot', `
function on(m) {
  const sid = 'acp-1';
  if (m.method === 'initialize') say({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  else if (m.method === 'session/new') say({ jsonrpc: '2.0', id: m.id, result: { sessionId: sid } });
  else if (m.method === 'session/load') {
    say({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD ANSWER' } } } });
    say({ jsonrpc: '2.0', id: m.id, result: {} });
  } else if (m.method === 'session/prompt') {
    global.prompt = m.id;
    say({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'k1', title: 'npm test', kind: 'execute', status: 'pending', rawInput: { command: 'npm test' } } } });
    say({ jsonrpc: '2.0', id: 'p1', method: 'session/request_permission', params: { sessionId: sid, toolCall: { toolCallId: 'k1', title: 'npm test', kind: 'execute', rawInput: { command: 'npm test' } }, options: [{ optionId: 'yes', kind: 'allow_once', name: 'Allow once' }, { optionId: 'no', kind: 'reject_once', name: 'Deny' }] } });
  } else if (m.id === 'p1') {
    const ok = m.result.outcome.optionId === 'yes';
    say({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'k1', status: ok ? 'completed' : 'failed', content: [{ type: 'content', content: { type: 'text', text: ok ? 'pass' : 'denied' } }] } } });
    say({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ok ? 'ran' : 'not run' } } } });
    say({ jsonrpc: '2.0', id: global.prompt, result: { stopReason: 'end_turn' } });
  }
}`);
  const cfg = path.join(tmp, 'ai.json');
  fs.writeFileSync(cfg, JSON.stringify({ harnesses: {
    fake: { title: 'Fake', bin: fake, parse: 'claude', args: ['-p', '{prompt}', '--model', '{model}', '--resume', '{session}', '--mode', '{mode}'] },
    slow: { title: 'Slow', bin: fake, parse: 'claude', args: ['--slow'] },
    codex: { bin: codex, extraArgs: ['--profile', 'x'] },
    copilot: { bin: copilot },
    claude: { bin: claude },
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
  // extraArgs go first
  assert.deepEqual(hs.codex.args({ mode: 'ask' }), ['--profile', 'x', 'app-server']);
  // the modes: Default passes no permission settings (the harness's own apply), Ask and Agent do
  const claude = (mode) => hs.claude.args({ prompt: 'q', mode }).join(' ');
  assert.ok(claude('ask').includes('--permission-mode plan') && claude('agent').includes('--permission-mode acceptEdits'));
  assert.ok(!claude('default').includes('--permission-mode') && claude('default').includes('--permission-prompt-tool stdio'));
  assert.ok(!claude('default').includes(' q'), 'the prompt goes to stdin');
  const copilot = (mode) => hs.copilot.args({ mode }).join(' ');
  assert.equal(copilot('default'), '--acp');
  assert.ok(copilot('ask').includes('--deny-tool write --deny-tool shell') && copilot('agent').includes('--allow-all-tools'));
  assert.ok(hs.pi.args({ prompt: 'q', mode: 'ask', session: '/s.jsonl' }).includes('read,grep,find,ls'));
  assert.ok(!hs.pi.args({ prompt: 'q', mode: 'default', session: '/s.jsonl' }).includes('--tools'));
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

/** A run whose questions are answered with answer(question) → an option id, 'chat' or null. */
const runAnswering = (opts, answer) => new Promise((resolve, reject) => {
  const evs = [];
  try {
    AI.start(opts, (ev, run) => {
      evs.push(ev);
      if (ev.type === 'permission' && ev.options?.length) setImmediate(() => AI.answer(run, ev.id, answer(ev)));
      if (ev.type === 'done') resolve(evs);
    });
  } catch (e) { reject(e); }
});
const textOf = (evs) => evs.filter((e) => e.type === 'text').map((e) => e.delta ?? e.text).join('');
const asked = (evs) => evs.filter((e) => e.type === 'permission' && e.options);
const answers = (evs) => evs.filter((e) => e.type === 'permission' && 'answer' in e).map((e) => `${e.answer}/${e.by}`);

test('Claude Code asks in the chat: once, always (its rule), denied; "for this chat" answers the next question', async () => {
  const proj = path.join(tmp, 'proj-claude');
  fs.mkdirSync(proj, { recursive: true });
  const evs = await runAnswering({ harness: 'claude', mode: 'default', prompt: 'test it', cwd: proj }, () => 'once');
  const q = asked(evs)[0];
  assert.equal(q.tool, 'Bash');
  assert.equal(q.detail, 'npm test');
  assert.deepEqual(q.options.map((o) => o.kind), ['allow_once', 'allow_chat', 'allow_always', 'deny']);
  assert.equal(q.options[1].label, 'For this chat: npm commands');
  assert.equal(q.options[2].label, 'Always: Bash(npm test:*)');
  assert.deepEqual(answers(evs), ['once/you']);
  assert.equal(evs.find((e) => e.type === 'tool' && e.status).status, 'running');
  assert.equal(evs.filter((e) => e.type === 'tool').at(-1).output, 'ok');
  assert.ok(!JSON.parse(fs.readFileSync(path.join(tmp, 'fake-claude.args'))).includes('--permission-mode'), 'Default: your own permission mode');
  const always = await runAnswering({ harness: 'claude', mode: 'ask', prompt: 'test it', cwd: proj }, () => 'always');
  assert.equal(always.filter((e) => e.type === 'tool').at(-1).output, 'ok +rule', 'Claude Code saves the rule it suggested');
  const denied = await runAnswering({ harness: 'claude', mode: 'default', prompt: 'test it', cwd: proj }, (ev) => ev.options.find((o) => o.kind === 'deny').id);
  assert.equal(denied.filter((e) => e.type === 'tool').at(-1).status, 'error');
  // for this chat: asked once, then answered by the IDE in the next message of the chat
  const first = await runAnswering({ harness: 'claude', mode: 'default', session: 'chat-1', prompt: 'test it', cwd: proj }, () => 'chat');
  assert.deepEqual(answers(first), ['chat/you']);
  const next = await runAnswering({ harness: 'claude', mode: 'default', session: 'chat-1', prompt: 'again', cwd: proj }, () => assert.fail('not asked again'));
  assert.deepEqual(answers(next), ['chat/chat']);
  assert.equal(next.filter((e) => e.type === 'tool').at(-1).output, 'ok');
  // another chat is asked
  const other = await runAnswering({ harness: 'claude', mode: 'default', session: 'chat-2', prompt: 'again', cwd: proj }, () => null);
  assert.deepEqual(answers(other), ['null/you']);
});

test('Codex (app-server): the policy per mode, a declined command, a thread that cannot be resumed', async () => {
  const proj = path.join(tmp, 'proj-codex');
  fs.mkdirSync(proj, { recursive: true });
  const evs = await runAnswering({ harness: 'codex', mode: 'agent', thinking: 'high', prompt: 'test it', cwd: proj }, () => 'accept');
  assert.equal(asked(evs)[0].detail, 'npm test');
  assert.equal(asked(evs)[0].options.find((o) => o.kind === 'allow_chat').label, 'For this chat: npm commands');
  assert.equal(textOf(evs), 'ran', 'streamed once');
  assert.equal(evs.filter((e) => e.type === 'tool').at(-1).status, 'done');
  assert.deepEqual(evs.filter((e) => e.type === 'session').map((e) => e.id), ['th-new']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, 'fake-codex.turn'))).effort, 'high');
  const declined = await runAnswering({ harness: 'codex', mode: 'default', session: 'gone', prompt: 'test it', cwd: proj }, () => 'decline');
  assert.match(declined.find((e) => e.type === 'note').text, /could not resume.*a new one starts/);
  assert.deepEqual(declined.filter((e) => e.type === 'session').map((e) => e.id), ['th-new']);
  assert.equal(declined.filter((e) => e.type === 'tool').at(-1).status, 'error');
  assert.equal(textOf(declined), 'not run');
});

test('ACP (Copilot CLI): a loaded session is not shown again; a question denied; MR reviews are not asked', async () => {
  const proj = path.join(tmp, 'proj-acp');
  fs.mkdirSync(proj, { recursive: true });
  const evs = await runAnswering({ harness: 'copilot', mode: 'ask', session: 'acp-1', prompt: 'test it', cwd: proj }, () => 'no');
  assert.ok(!textOf(evs).includes('OLD ANSWER'), 'the replayed chat is not repeated');
  assert.equal(textOf(evs), 'not run');
  assert.deepEqual(asked(evs)[0].options.map((o) => o.kind), ['allow_once', 'allow_chat', 'deny']);
  assert.equal(evs.filter((e) => e.type === 'tool').at(-1).status, 'error');
  assert.ok(JSON.parse(fs.readFileSync(path.join(tmp, 'fake-copilot.args'))).includes('--deny-tool'));
  // not interactive (an MR review): denied at once, nobody is asked
  const review = await runToEnd({ harness: 'copilot', mode: 'ask', prompt: 'review', cwd: proj, interactive: false });
  assert.deepEqual(answers(review), ['no/review']);
  assert.equal(textOf(review), 'not run');
});

test('Copilot: --add-dir in your arguments becomes /add-dir (its --acp ignores the flag)', async () => {
  const { addDirs } = await import('../server/ai-live.js');
  assert.deepEqual(addDirs(['--add-dir', '/projects', '--model', 'x', '--add-dir=/srv/a b', '--acp']), ['/projects', '/srv/a b']);
  assert.deepEqual(addDirs(['--acp']), []);
  assert.ok(AI.harnesses().copilot.acpAddDir);
});

test('answers: one per question, only while it runs, only its options', async () => {
  const proj = path.join(tmp, 'proj-answers');
  fs.mkdirSync(proj, { recursive: true });
  let run, q;
  await new Promise((resolve) => {
    ({ run } = AI.start({ harness: 'claude', mode: 'default', prompt: 'x', cwd: proj }, (ev) => {
      if (ev.type === 'permission' && ev.options) {
        q = ev;
        assert.throws(() => AI.answer(run, ev.id, 'nonsense'), { status: 409 });
        assert.throws(() => AI.answer(run, 'no-such-question', 'once'), { status: 409 });
        setImmediate(() => { AI.answer(run, ev.id, 'once'); assert.throws(() => AI.answer(run, ev.id, 'deny'), { status: 409 }); });
      }
      if (ev.type === 'done') resolve();
    }));
  });
  assert.ok(q);
  assert.throws(() => AI.answer('no-such-run', q.id, 'once'), { status: 404 });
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
  assert.deepEqual([p.label, p.unit, f.quotas[1].unit], ['Premium requests', 'requests', 'requests']);
  // billed by tokens: credits (GitHub says so per quota, or for all)
  const c = copilotQuotas({ token_based_billing: true, quota_snapshots: { premium_interactions: snap({ entitlement: 1500, remaining: 1000, percent_remaining: 66.7 }), completions: snap({ entitlement: 2000, remaining: 2000, percent_remaining: 100 }) } });
  assert.deepEqual(c.quotas.map((q) => [q.label, q.unit]), [['AI credits', 'credits'], ['Code completions', 'completions']]);
  // a company's pooled plan: no limit of your own, shown with what you used (null: not said)
  const pooled = (o) => copilotQuotas({ quota_snapshots: { premium_interactions: snap({ unlimited: true, entitlement: 0, remaining: 0, percent_remaining: 100, token_based_billing: true, ...o }), chat: snap({ entitlement: 200, remaining: 150, percent_remaining: 75 }) } });
  const w = pooled({ credits_used: 236.4 });
  assert.deepEqual([w.main, w.quotas[0].used, w.quotas[0].unit, w.quotas[0].percentUsed], ['premium_interactions', 236.4, 'credits', 0]);
  assert.equal(pooled({ credits_used: 0 }).quotas[0].used, 0);
  assert.equal(pooled({}).quotas[0].used, null);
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

test('your arguments: a command line split and joined; saved in ai.json for every mode and per mode', () => {
  assert.deepEqual(AI.splitArgs(`--allow-tool 'shell(git:*)' --deny-tool "shell(git push)" a\\ b ''`), ['--allow-tool', 'shell(git:*)', '--deny-tool', 'shell(git push)', 'a b', '']);
  assert.equal(AI.joinArgs(['--allow-tool', 'shell(git:*)', 'x y', "it's", '']), `--allow-tool 'shell(git:*)' 'x y' 'it'\\''s' ''`);
  assert.throws(() => AI.splitArgs(`'open`), /not closed/);
  const before = JSON.parse(fs.readFileSync(process.env.JAVA_IDE_AI_CONFIG, 'utf8'));
  try {
    AI.setArgs('copilot', { extraArgs: `--add-dir /srv/x`, modeArgs: { agent: `--allow-tool write`, ask: '' } });
    const cfg = JSON.parse(fs.readFileSync(process.env.JAVA_IDE_AI_CONFIG, 'utf8'));
    assert.equal(cfg.harnesses.copilot.bin, before.harnesses.copilot.bin, 'the rest of its entry stays');
    assert.ok(cfg.harnesses.fake, 'other harnesses stay');
    assert.deepEqual(cfg.harnesses.copilot.modeArgs, { agent: ['--allow-tool', 'write'] });
    assert.equal(AI.commandLine({ harness: 'copilot', mode: 'agent' }).args.join(' '), '--add-dir /srv/x --allow-tool write --acp --allow-all-tools');
    assert.equal(AI.commandLine({ harness: 'copilot', mode: 'default' }).args.join(' '), '--add-dir /srv/x --acp');
    const d = AI.harnesses().copilot;
    assert.ok(d.args({ mode: 'ask' }).includes('--deny-tool'));
    // the IDE's own arguments are refused; nothing is saved then
    assert.throws(() => AI.setArgs('claude', { extraArgs: '--output-format text' }), { status: 400, message: /--output-format: the IDE sets this itself/ });
    assert.throws(() => AI.setArgs('copilot', { modeArgs: { ask: '--acp' } }), { status: 400 });
    assert.throws(() => AI.setArgs('nope', {}), { status: 400 });
    // empty: the entry loses them
    AI.setArgs('copilot', { extraArgs: '', modeArgs: {} });
    const after = JSON.parse(fs.readFileSync(process.env.JAVA_IDE_AI_CONFIG, 'utf8'));
    assert.deepEqual(after.harnesses.copilot, before.harnesses.copilot);
  } finally { fs.writeFileSync(process.env.JAVA_IDE_AI_CONFIG, JSON.stringify(before)); }
});
