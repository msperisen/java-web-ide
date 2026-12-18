// Harnesses the IDE talks to while they work, so they can ask for a permission and get the
// person's answer (AI Chat shows the question): one process per message, as before, but its
// stdin stays open for the protocol.
//   claude: `claude -p --input-format stream-json --permission-prompt-tool stdio`: the prompt is
//           a user message on stdin; `can_use_tool` control requests are the questions.
//   codex:  `codex app-server` (JSON-RPC): thread/start or thread/resume, turn/start; the
//           questions are item/commandExecution/requestApproval and item/fileChange/requestApproval.
//   acp:    the Agent Client Protocol (`opencode acp`, `copilot --acp`): session/new or
//           session/load, session/prompt; the question is session/request_permission.
//
// A driver gets ctx = {run, h, write(obj), emit(ev), ask(question, answer), end(), note(text)}
// and returns {line(msg), cancel()}. `ask` shows a question (or answers it at once: see ai.js)
// and calls `answer(optionId)` with one of question.options' ids, or null when it was cancelled.
// A question: {title, detail, tool, key, keyLabel, options: [{id, label, kind}]}; kind is
// allow_once | allow_always | deny; `key` names what "for this chat" allows (e.g. all npm commands).

const clip = (s, n = 4000) => { s = typeof s === 'string' ? s : s == null ? '' : JSON.stringify(s); return s.length > n ? s.slice(0, n) + `\n… (${s.length - n} more characters)` : s; };
const firstWord = (cmd) => String(cmd || '').trim().replace(/^(sudo|env|time|npx|bunx)\s+/, '').split(/[\s;&|<>()]+/)[0] || '';

// ------------------------------------------------------------------ Claude Code
export function claude(ctx, parse) {
  const st = {};
  const pending = new Map(); // request_id -> question id (for control_cancel_request)
  ctx.write({ type: 'user', message: { role: 'user', content: ctx.run.prompt } });
  const respond = (requestId, response) => ctx.write({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
  return {
    line(m) {
      if (m.type === 'control_request') {
        const r = m.request || {};
        if (r.subtype !== 'can_use_tool') return ctx.write({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: `the IDE does not handle ${r.subtype}` } });
        const input = r.input || {};
        const rules = (r.permission_suggestions || []).filter((s) => s.type === 'addRules' && s.behavior === 'allow');
        const rule = rules[0]?.rules?.[0];
        const ruleText = rule ? `${rule.toolName}${rule.ruleContent ? `(${rule.ruleContent})` : ''}` : r.tool_name;
        // "for this chat": the program of a command (all git commands), else the tool (all edits)
        const word = r.tool_name === 'Bash' ? firstWord(input.command) : '';
        const edits = /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(r.tool_name);
        const key = `claude:${word ? `Bash:${word}` : edits ? 'edits' : r.tool_name}`;
        const keyLabel = word ? `${word} commands` : edits ? 'file changes' : r.tool_name;
        const options = [{ id: 'once', label: 'Allow once', kind: 'allow_once' }];
        if (rules.length) options.push({ id: 'always', label: `Always: ${ruleText}`, kind: 'allow_always', hint: 'a rule in the project’s .claude/settings.local.json' });
        options.push({ id: 'deny', label: 'Deny', kind: 'deny' });
        pending.set(m.request_id, ctx.ask({
          tool: r.display_name || r.tool_name,
          title: r.title || r.description || r.tool_name,
          detail: input.command || input.file_path || input.url || input.pattern || (Object.keys(input).length ? JSON.stringify(input, null, 2) : ''),
          reason: r.decision_reason || r.blocked_path ? [r.decision_reason, r.blocked_path && `path: ${r.blocked_path}`].filter(Boolean).join(' · ') : '',
          key, keyLabel, options,
        }, (choice) => {
          pending.delete(m.request_id);
          if (choice === 'once') respond(m.request_id, { behavior: 'allow', updatedInput: input });
          else if (choice === 'always') respond(m.request_id, { behavior: 'allow', updatedInput: input, updatedPermissions: r.permission_suggestions });
          else respond(m.request_id, { behavior: 'deny', message: choice ? 'The person denied this in the IDE.' : 'Nobody answered in the IDE.' });
        }));
        return;
      }
      if (m.type === 'control_cancel_request') { const q = pending.get(m.request_id); if (q) ctx.cancelQuestion(q); return; }
      if (m.type === 'control_response') return;
      for (const ev of parse(JSON.stringify(m), st)) ctx.emit(ev);
      if (m.type === 'result') { ctx.usage(st.usage); ctx.end(); }
    },
    cancel() { ctx.end(); },
  };
}
export const claudeArgs = ({ model, thinking, session, mode }) => [
  '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
  '--permission-prompt-tool', 'stdio',
  ...(model ? ['--model', model] : []), ...(thinking ? ['--effort', thinking] : []), ...(session ? ['--resume', session] : []),
  ...(mode === 'ask' ? ['--permission-mode', 'plan'] : mode === 'agent' ? ['--permission-mode', 'acceptEdits'] : []),
];

// ------------------------------------------------------------------ JSON-RPC (Codex, ACP)
function rpc(ctx) {
  let n = 0;
  const calls = new Map();
  return {
    call(method, params) { const id = ++n; ctx.write({ jsonrpc: '2.0', id, method, params }); return new Promise((resolve, reject) => calls.set(id, { resolve, reject, method })); },
    notify(method, params) { ctx.write({ jsonrpc: '2.0', method, params }); },
    reply(id, result) { ctx.write({ jsonrpc: '2.0', id, result }); },
    fail(id, message, code = -32601) { ctx.write({ jsonrpc: '2.0', id, error: { code, message } }); },
    /** true when m answered one of our calls */
    took(m) {
      if (m.method || m.id == null || !calls.has(m.id)) return false;
      const c = calls.get(m.id); calls.delete(m.id);
      if (m.error) c.reject(Object.assign(new Error(m.error.message || `${c.method} failed`), { rpc: m.error })); else c.resolve(m.result);
      return true;
    },
  };
}

// ------------------------------------------------------------------ Codex app-server
/** Codex's thread items as the page's events. */
export function codexItem(it, phase) {
  const status = phase === 'started' ? 'running' : it.status === 'failed' || it.status === 'declined' || (it.exitCode != null && it.exitCode !== 0) ? 'error' : 'done';
  if (it.type === 'agentMessage') return phase === 'completed' ? [{ type: 'text', id: it.id, text: it.text || '' }] : [];
  if (it.type === 'commandExecution') return [{ type: 'tool', id: it.id, name: 'shell', input: { command: it.commandActions?.[0]?.command || it.command }, status, output: clip(it.aggregatedOutput || '') }];
  if (it.type === 'fileChange') return [{ type: 'tool', id: it.id, name: 'edit', input: { files: (it.changes || []).map((c) => ({ path: c.path, kind: c.kind?.type || c.kind })) }, status, output: phase === 'completed' ? clip((it.changes || []).map((c) => c.diff).filter(Boolean).join('\n')) : '' }];
  if (it.type === 'mcpToolCall') return [{ type: 'tool', id: it.id, name: `${it.server || 'mcp'}.${it.tool || ''}`, input: it.arguments, status, output: clip(it.result ?? it.error ?? '') }];
  if (it.type === 'dynamicToolCall') return [{ type: 'tool', id: it.id, name: it.tool, input: it.arguments, status: it.success === false ? 'error' : status }];
  if (it.type === 'webSearch') return [{ type: 'tool', id: it.id, name: 'web search', input: { query: it.query }, status }];
  return [];
}
export function codex(ctx) {
  const c = rpc(ctx);
  const { run } = ctx;
  const deltas = new Set(); // agent messages streamed
  let thread = null;
  let failed = false;
  const policy = run.mode === 'ask' ? { sandbox: 'read-only', approvalPolicy: 'on-request' } : run.mode === 'agent' ? { sandbox: 'workspace-write', approvalPolicy: 'on-request' } : {};
  const opts = { cwd: run.cwd, ...(run.model ? { model: run.model } : {}), ...policy };
  (async () => {
    await c.call('initialize', { clientInfo: { name: 'java-web-ide', title: 'Java Web IDE', version: '1' }, capabilities: null });
    c.notify('initialized');
    if (run.session) {
      try { thread = (await c.call('thread/resume', { threadId: run.session, ...opts })).thread; } catch (e) { ctx.note(`Codex could not resume the chat’s thread (${e.message}): a new one starts.`); }
    }
    if (!thread) thread = (await c.call('thread/start', opts)).thread;
    ctx.emit({ type: 'session', id: thread.id });
    await c.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text: run.prompt, text_elements: [] }], ...(run.thinking ? { effort: run.thinking } : {}) });
  })().catch((e) => { ctx.emit({ type: 'error', message: `Codex: ${e.message}` }); ctx.end(); });
  const approval = (m, kind) => {
    const p = m.params || {};
    const decisions = p.availableDecisions || ['accept', 'acceptForSession', 'decline'];
    const amend = decisions.find((d) => d && typeof d === 'object' && d.acceptWithExecpolicyAmendment);
    const cmd = p.commandActions?.[0]?.command || p.command || '';
    const word = firstWord(cmd);
    const options = [{ id: 'accept', label: 'Allow once', kind: 'allow_once' }];
    if (amend) options.push({ id: 'amend', label: `Always: ${amend.acceptWithExecpolicyAmendment.execpolicy_amendment.join(' ')}`, kind: 'allow_always', hint: 'a rule in Codex’s exec policy' });
    options.push({ id: 'decline', label: 'Deny', kind: 'deny' });
    ctx.ask(kind === 'command'
      ? { tool: 'shell', title: p.reason || 'Run a command', detail: cmd, reason: p.cwd ? `in ${p.cwd}` : '', key: `codex:cmd:${word}`, keyLabel: word ? `${word} commands` : 'commands', options }
      : { tool: 'edit', title: p.reason || 'Change files', detail: p.grantRoot ? `write access under ${p.grantRoot}` : '', key: 'codex:edit', keyLabel: 'file changes', options },
    (choice) => c.reply(m.id, { decision: choice === 'accept' ? 'accept' : choice === 'amend' ? amend : choice === 'decline' ? 'decline' : 'cancel' }));
  };
  return {
    line(m) {
      if (c.took(m)) return;
      if (m.method && m.id != null) {
        if (m.method === 'item/commandExecution/requestApproval') return approval(m, 'command');
        if (m.method === 'item/fileChange/requestApproval') return approval(m, 'file');
        if (m.method === 'execCommandApproval' || m.method === 'applyPatchApproval') return c.reply(m.id, { decision: 'denied' });
        return c.fail(m.id, `the IDE does not handle ${m.method}`);
      }
      const p = m.params || {};
      if (m.method === 'item/agentMessage/delta') { deltas.add(p.itemId); return ctx.emit({ type: 'text', id: p.itemId, delta: p.delta }); }
      if (m.method === 'item/started' || m.method === 'item/completed') {
        const it = p.item || {};
        if (it.type === 'agentMessage' && deltas.has(it.id)) return;
        for (const ev of codexItem(it, m.method === 'item/started' ? 'started' : 'completed')) ctx.emit(ev);
        return;
      }
      if (m.method === 'error' && !p.willRetry) { failed = true; return ctx.emit({ type: 'error', message: p.error?.message || 'Codex failed' }); }
      if (m.method === 'thread/tokenUsage/updated') return ctx.usage(p.tokenUsage?.total || p.tokenUsage || null);
      if (m.method === 'turn/completed') {
        if (p.turn?.status === 'failed' && !failed) ctx.emit({ type: 'error', message: p.turn.error?.message || 'the turn failed' });
        ctx.end();
      }
    },
    cancel() { if (thread) c.call('turn/interrupt', { threadId: thread.id }).catch(() => {}); },
  };
}

// ------------------------------------------------------------------ ACP (opencode, Copilot CLI)
const ACP_STATUS = { pending: 'running', in_progress: 'running', completed: 'done', failed: 'error' };
const acpText = (content) => (Array.isArray(content) ? content : [content]).map((x) => x?.content?.text ?? x?.text ?? (x?.type === 'diff' ? `${x.path}\n${x.newText ?? ''}` : '')).filter(Boolean).join('\n');
/** An ACP session/update as the page's events (st: per run). */
export function acpUpdate(u, st) {
  if (u.sessionUpdate === 'agent_message_chunk') return u.content?.type === 'text' ? [{ type: 'text', id: `m${st.n || 0}`, delta: u.content.text }] : [];
  if (u.sessionUpdate === 'tool_call') {
    st.n = (st.n || 0) + 1;
    const input = u.rawInput && typeof u.rawInput === 'object' ? u.rawInput : {};
    const files = (u.locations || []).map((l) => l.path).filter(Boolean);
    return [{ type: 'tool', id: u.toolCallId, name: u.kind && u.kind !== 'other' ? u.kind : u.title || 'tool', input: { ...(files.length && !input.path && !input.filePath ? { files: files.map((p) => ({ path: p })) } : {}), ...input, ...(u.title && !Object.keys(input).length ? { description: u.title } : {}) }, status: ACP_STATUS[u.status] || 'running', output: clip(acpText(u.content)) }];
  }
  if (u.sessionUpdate === 'tool_call_update') {
    const out = clip(acpText(u.content) || (typeof u.rawOutput === 'string' ? u.rawOutput : u.rawOutput?.content ?? u.rawOutput?.output ?? ''));
    return [{ type: 'tool', id: u.toolCallId, ...(u.status ? { status: ACP_STATUS[u.status] || 'running' } : {}), ...(u.rawInput && typeof u.rawInput === 'object' ? { input: u.rawInput } : {}), ...(out ? { output: out } : {}) }];
  }
  return [];
}
/** The folders of --add-dir arguments (--add-dir X, --add-dir=X). */
export function addDirs(args = []) {
  const out = [];
  args.forEach((a, i) => { if (a === '--add-dir' && args[i + 1]) out.push(args[i + 1]); else if (a.startsWith('--add-dir=')) out.push(a.slice(10)); });
  return out;
}
export function acp(ctx) {
  const c = rpc(ctx);
  const { run, h } = ctx;
  const st = {};
  let session = null;
  let loading = false; // session/load replays the chat as updates: not shown again
  (async () => {
    const init = await c.call('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'java-web-ide', title: 'Java Web IDE', version: '1' },
      // Copilot CLI: a person drives it; read-only shell commands run without asking, as in its terminal
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, _meta: { 'github.com/copilot': { interactive: true, approveReadOnlyShellCommands: true } } },
    });
    let res = null;
    if (run.session && init?.agentCapabilities?.loadSession) {
      loading = true;
      try { res = await c.call('session/load', { sessionId: run.session, cwd: run.cwd, mcpServers: [] }); session = run.session; } catch (e) { ctx.note(`${h.title} could not load the chat’s session (${e.message}): a new one starts.`); }
      loading = false;
    }
    if (!session) { res = await c.call('session/new', { cwd: run.cwd, mcpServers: [] }); session = res.sessionId; }
    ctx.emit({ type: 'session', id: session });
    // the model and mode, where the agent offers them as options (opencode) and the IDE was told one
    const optsOf = (r) => r?.configOptions || [];
    let options = optsOf(res);
    // opencode's server keeps the last model and mode chosen as the default of its next
    // sessions (also your terminal's): what the IDE changed is put back when the message ends
    const changed = [];
    const set = async (category, value) => {
      const o = options.find((x) => x.category === category || x.id === category);
      if (!o || !value || o.currentValue === value || !(o.options || []).some((x) => x.value === value)) return;
      changed.push({ id: o.id, value: o.currentValue });
      options = optsOf(await c.call('session/set_config_option', { sessionId: session, configId: o.id, value }));
    };
    const restore = async () => { for (const o of changed.reverse()) await c.call('session/set_config_option', { sessionId: session, configId: o.id, value: o.value }).catch(() => {}); };
    if (run.model && !h.acpModelFlag) await set('model', run.model.split('#')[0]);
    // Copilot CLI ignores --add-dir with --acp: its /add-dir command does it (no model call;
    // what it answers is not shown)
    if (h.acpAddDir) {
      for (const dir of addDirs(ctx.args)) {
        loading = true;
        try { await c.call('session/prompt', { sessionId: session, prompt: [{ type: 'text', text: `/add-dir ${dir}` }] }); } catch (e) { ctx.note(`${h.title} could not add ${dir}: ${e.message}`); }
        loading = false;
      }
    }
    const mode = h.acpModes?.[run.mode];
    if (mode) await set('mode', mode);
    let r;
    try { r = await c.call('session/prompt', { sessionId: session, prompt: [{ type: 'text', text: run.prompt }] }); } finally { if (h.acpRestore) await restore(); }
    if (r?.usage) ctx.usage(r.usage);
    if (r?.stopReason === 'refusal') ctx.emit({ type: 'error', message: `${h.title} refused` });
    ctx.end();
  })().catch((e) => { ctx.emit({ type: 'error', message: `${h.title}: ${e.message}` }); ctx.end(); });
  return {
    line(m) {
      if (c.took(m)) return;
      if (m.method === 'session/update') { if (!loading) for (const ev of acpUpdate(m.params?.update || {}, st)) ctx.emit(ev); return; }
      if (m.method === 'session/request_permission' && m.id != null) {
        const p = m.params || {};
        const t = p.toolCall || {};
        const input = t.rawInput && typeof t.rawInput === 'object' ? t.rawInput : {};
        const cmd = input.command || (Array.isArray(input.commands) && input.commands[0]) || '';
        const word = t.kind === 'execute' ? firstWord(cmd || t.title) : '';
        const kindLabel = { execute: `${word} commands`, edit: 'file changes', delete: 'deleting files', move: 'moving files', fetch: 'web requests', read: 'reading files' }[t.kind] || t.title || 'this tool';
        const ours = { allow_once: 'allow_once', allow_always: 'allow_always', reject_once: 'deny', reject_always: 'deny' };
        const options = (p.options || []).map((o) => ({ id: o.optionId, label: o.name || o.kind, kind: ours[o.kind] || 'deny' }));
        ctx.ask({
          tool: t.kind || 'tool', title: t.title || 'Use a tool',
          detail: cmd || input.path || input.filePath || input.url || (Object.keys(input).length ? JSON.stringify(input, null, 2) : ''),
          reason: (t.locations || []).map((l) => l.path).join(', '),
          key: `${h.id}:${t.kind || t.title}:${word}`, keyLabel: kindLabel, options,
        }, (choice) => c.reply(m.id, { outcome: choice ? { outcome: 'selected', optionId: choice } : { outcome: 'cancelled' } }));
        return;
      }
      if (m.method && m.id != null) return c.fail(m.id, `the IDE does not handle ${m.method}`);
    },
    cancel() { if (session) c.notify('session/cancel', { sessionId: session }); },
  };
}
