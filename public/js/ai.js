// AI: the chat on the right (opened and closed from the stripe at the right edge, as
// IntelliJ's AI tool windows) and the question asked in the code (⌘I), answered in place.
//
// A chat goes to an agent harness (pi, Claude Code, Copilot, Codex, opencode: its CLI, run by
// the IDE's server, server/ai.js) or to the coordinator of an ATF plan (your message is the
// human's plan note; its replies come back). Which one, the model, the thinking level, the mode
// (Ask: reads only; Agent: changes files) and what the IDE adds as context are the chat's
// settings (⚙). References to code in answers open it in the IDE. Answers can be read aloud
// (🔊, or each new one: speech.js), with the voices of the computer the page runs on.

import { api } from './api.js';
import { CopilotUsage } from './copilot-usage.js';
import { h, $, toast, contextMenu, localGet, localSet, splitter, debounce, isMac } from './util.js';
import { renderMarkdown } from './markdown.js';
import { Speaker, voiceName } from './speech.js';
import { PiperSynth } from './piper.js';
import { autoSendText } from './autosend.js';
import { InputHistory, sentMessages } from './chat-history.js';

const monaco = window.monaco;
const DEFAULTS = {
  target: 'harness', // 'harness' | 'coordinator'
  harness: null, // the first installed one
  models: {}, // per harness
  thinking: {}, // per harness
  mode: 'default', // MODES
  ctx: { file: true, selection: true, open: false, changes: false },
  cwd: 'root', // 'root' | 'repo' | 'project'
  steps: 'show', // the agent's tool calls: 'show' | 'fold' (one line per run of them) | 'hide'
  plan: null,
  // read aloud: `on` (⚙: 🔊 on answers, the speaker under the input), `auto` (that speaker: new
  // answers are read; off: muted), `engine` ('piper': neural voices, downloaded; 'system': the
  // computer's), the Piper voice per language (null: the default), the system voice ('' by the
  // answer's language), the rate
  speech: { on: false, auto: true, engine: 'piper', piper: { de: null, en: null }, voice: '', rate: 1 },
  // auto-send: a message ending with one of the phrases (commas between them) is sent after
  // `seconds` without typing (autosend.js)
  // `on`: set up in ⚙; `active`: its ▶ next to the speaker (off: the phrase is plain text)
  autoSend: { on: false, active: true, phrases: 'send it', seconds: 5 },
  // the stop phrase: a message ending with it stops the AI's answer and the reading (■ next to
  // the speaker: on or off)
  stopPhrase: { on: false, active: true, phrases: 'stop it' },
};
/** An answer's text (its Markdown), without the tool steps, questions and notes. */
export const textOf = (m) => (m.blocks || []).filter((b) => b.kind === 'text' && b.text).map((b) => b.text).join('\n\n');
// what the harness may do; whatever its settings say to ask about, it asks in the chat
export const MODES = [
  { id: 'default', label: 'Default', title: 'The harness’s own permission settings (yours: e.g. Claude Code’s settings.json, Codex’s config.toml); it asks here for anything they do not allow' },
  { id: 'ask', label: 'Ask', title: 'Reads only; it asks here for anything more' },
  { id: 'agent', label: 'Agent', title: 'May change files and run commands; it asks here for anything more' },
];
/** Arguments as one line, quoted where a shell needs it (the server splits them back). */
const joinArgs = (list) => list.map((a) => (a === '' ? "''" : /^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`)).join(' ');
const modeLabel = (id) => (MODES.find((x) => x.id === id) || MODES[0]).label;
const MAX_CHATS = 40;
const POLL_MS = 4000;
const SPARK = '<svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M10 2.5l1.7 4.6 4.6 1.7-4.6 1.7L10 15.1l-1.7-4.6-4.6-1.7 4.6-1.7z"/><path d="M15.5 13l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z"/></svg>';
const SPEAKER = '<path d="M3 7.5h2.8L9.5 4.5v11l-3.7-3H3z" fill="currentColor" stroke="none"/>';
const SPEAKER_ON = `<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">${SPEAKER}<path d="M12.5 7.5a3.5 3.5 0 0 1 0 5"/><path d="M14.8 5.2a6.7 6.7 0 0 1 0 9.6"/></svg>`;
const SPEAKER_OFF = `<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">${SPEAKER}<path d="M12.5 7.5l5 5M17.5 7.5l-5 5"/></svg>`;
const PLAY = '<path d="M6.5 4.8v10.4L15 10z" fill="currentColor" stroke="none"/>';
const STOP = '<rect x="5.5" y="5.5" width="9" height="9" rx="1.2" fill="currentColor" stroke="none"/>';
const SLASH = '<path d="M4 16L16 4" stroke-width="1.6"/>';
const icon = (body) => `<svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" stroke-linecap="round">${body}</svg>`;
const PLAY_ON = icon(PLAY), PLAY_OFF = icon(PLAY + SLASH), STOP_ON = icon(STOP), STOP_OFF = icon(STOP + SLASH);
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

export class AI {
  constructor(ide) {
    this.ide = ide;
    this.root = ide.project.root;
    this.settings = { ...DEFAULTS, ...localGet('ai.settings', {}) };
    // chats start with the harness's own permission settings (Ask was the default before)
    if (!this.settings.modes2) { this.settings.mode = 'default'; this.settings.modes2 = true; }
    this.settings.ctx = { ...DEFAULTS.ctx, ...(this.settings.ctx || {}) };
    const sp0 = this.settings.speech || {};
    this.settings.speech = { ...DEFAULTS.speech, ...sp0, ...(sp0.on === undefined && sp0.auto ? { on: true } : {}) };
    // reading aloud: per browser (its voices are the computer's); `live`: answers of this page
    // that are read as they come (new ones with Read aloud on, one whose 🔊 was clicked)
    this.live = new Set();
    this.settings.speech.piper = { ...DEFAULTS.speech.piper, ...(this.settings.speech.piper || {}) };
    this.settings.autoSend = { ...DEFAULTS.autoSend, ...(this.settings.autoSend || {}) };
    this.settings.stopPhrase = { ...DEFAULTS.stopPhrase, ...(this.settings.stopPhrase || {}) };
    this.tts = null; // the Piper voices (/api/tts/voices)
    this.piper = new PiperSynth({ onError: (e) => toast(`Read aloud (Piper): ${e.message}`, 'error', 6000) });
    this.speaker = new Speaker({ piper: this.piper, piperVoice: (lang) => this.piperVoice(lang), settings: () => this.settings.speech, onChange: () => this.speechChanged() });
    if (this.settings.speech.on) this.loadTts();
    addEventListener('pagehide', () => this.speaker.stop());
    this.chats = localGet('ai.chats:' + this.root, []);
    this.chatId = localGet('ai.chat:' + this.root, null);
    if (!this.chats.find((c) => c.id === this.chatId)) this.chatId = this.chats[0]?.id || null;
    this.harnesses = [];
    this.plans = null;
    this.files = null;
    this.pinned = null; // a selection added to the chat (AI: Add Selection to Chat)
    this.showSettings = false;
    this.save = debounce(() => this.persist(), 400);
    this.usage = new CopilotUsage({ copilotInstalled: () => this.harnesses.some((x) => x.id === 'copilot' && x.available) });
    this.build();
    ide.socket.on('ai', ({ run, ev }) => { this.onEvent(run, ev); if (ev?.type === 'done') this.usage.afterRun(); });
    // files made or removed (an agent's edit too): the list links resolve against, again
    const refreshFiles = debounce(async () => { await this.ensureFiles(true); if (this.isOpen()) this.redrawMessages(); }, 400);
    ide.socket.on('fs', ({ changes }) => { if (changes.some((c) => c.kind !== 'changed')) refreshFiles(); });
    this.load();
    this.resumeRuns();
  }

  // ------------------------------------------------------------------ layout
  build() {
    const panel = h('aside', { id: 'aipanel', class: 'rpanel' });
    this.panel = panel;
    this.btn = this.ide.right.add('ai', {
      svg: SPARK, label: 'AI Chat', title: () => `AI Chat (${this.ide.keys?.label('aiChat') || (isMac ? '⇧⌘I' : 'Ctrl+Shift+I')})`, panel,
      onShow: ({ focus = true } = {}) => { this.draw(); if (focus) setTimeout(() => this.input.focus(), 0); this.poll(); },
    });
    this.head = h('div', { class: 'tw-header ai-head' });
    this.settingsEl = h('div', { class: 'ai-settings', hidden: true });
    this.msgs = h('div', { class: 'ai-msgs', tabindex: '-1' });
    this.input = h('textarea', { class: 'ai-input', rows: 3, placeholder: 'Ask about the code, or what to change…  (⏎ send, ⇧⏎ new line, ↑ your earlier messages)', spellcheck: 'false' });
    // ↑ / ↓: your earlier messages, of every chat of this folder (chat-history.js)
    this.inputHistory = new InputHistory(() => sentMessages(this.chats));
    this.input.addEventListener('keydown', (e) => {
      if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey && !e.isComposing) {
        const v = this.input.value;
        const next = e.key === 'ArrowUp'
          ? this.inputHistory.up(v, !v.slice(0, this.input.selectionStart).includes('\n'))
          : this.inputHistory.down(v, !v.slice(this.input.selectionEnd).includes('\n'));
        if (next !== null) {
          e.preventDefault();
          this.input.value = next;
          this.input.setSelectionRange(next.length, next.length);
          this.autosize();
          this.input.scrollTop = this.input.scrollHeight;
        }
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); this.sendFromInput(); }
      if (e.key === 'Escape' && this.autoSendAt) { e.preventDefault(); this.cancelAutoSend(); return; }
      if (e.key === 'Escape') { e.preventDefault(); this.ide.editors.editor.focus(); }
    });
    this.input.addEventListener('input', () => { this.autosize(); if (!this.checkStopPhrase()) this.armAutoSend(); });
    this.ctxRow = h('div', { class: 'ai-ctx' });
    this.footRow = h('div', { class: 'ai-foot' });
    // its buttons do not take the focus from the input (they are redrawn on a click: it would be lost)
    this.footRow.addEventListener('mousedown', (e) => { if (e.target.closest('button')) e.preventDefault(); });
    // the input's height: dragged at the line over it (kept; a double click: as tall as its text)
    this.inputH = localGet('ai.inputHeight', null);
    const grip = h('div', { class: 'ai-grip', title: 'Drag to resize the input (double-click: fit the text)' });
    grip.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const y0 = e.clientY, h0 = this.input.offsetHeight;
      grip.classList.add('drag');
      const move = (ev) => {
        const max = Math.max(80, this.panel.clientHeight * 0.7);
        this.inputH = Math.round(Math.max(36, Math.min(max, h0 + (y0 - ev.clientY))));
        this.autosize();
      };
      const up = () => { grip.classList.remove('drag'); removeEventListener('mousemove', move); removeEventListener('mouseup', up); localSet('ai.inputHeight', this.inputH); };
      addEventListener('mousemove', move); addEventListener('mouseup', up);
    });
    grip.addEventListener('dblclick', () => { this.inputH = null; localSet('ai.inputHeight', null); this.autosize(); });
    panel.append(this.head, this.settingsEl, this.msgs, h('div', { class: 'ai-compose' }, grip, this.ctxRow, this.input, this.footRow));
    // Esc in the chat while it reads: stop reading (first; the input's Esc only after that)
    panel.addEventListener('keydown', (e) => { if (e.key === 'Escape' && this.speaker.id) { e.preventDefault(); e.stopPropagation(); this.stopSpeaking(); } }, true);
    this.autosize();
    // the context row follows the editor (the file, the selection)
    const redrawCtx = debounce(() => this.drawContext(), 120);
    this.ide.editors.on('active', redrawCtx);
    this.ide.editors.on('cursor', redrawCtx);
  }

  isOpen() { return this.ide.right.isOpen('ai'); }
  toggle(show = !this.isOpen(), { focus = true } = {}) { this.ide.right.toggle('ai', show, { focus }); }

  async load() {
    try {
      const d = await api.get('/api/ai/harnesses');
      this.harnesses = d.harnesses;
      this.usage.draw();
      this.configPath = d.config;
      if (d.configError) toast(`AI config: ${d.configError}`, 'error', 8000);
      if (!this.settings.harness || !this.harnesses.find((x) => x.id === this.settings.harness)) this.settings.harness = (this.harnesses.find((x) => x.available) || this.harnesses[0])?.id || null;
    } catch (e) { this.loadError = e.message; }
    this.loadPlans();
    if (this.isOpen()) this.draw();
  }
  async loadPlans() {
    try { this.plans = await api.get('/api/ai/plans'); } catch (e) { this.plans = { plans: [], reason: e.message }; }
    if (!this.settings.plan || !this.plans.plans.find((p) => p.id === this.settings.plan)) this.settings.plan = this.plans.plan || null;
    if (this.isOpen()) this.draw();
  }
  harness(id = this.settings.harness) { return this.harnesses.find((x) => x.id === id) || null; }
  plan(id = this.settings.plan) { return this.plans?.plans.find((p) => p.id === id) || null; }

  // ------------------------------------------------------------------ chats
  chat() { return this.chats.find((c) => c.id === this.chatId) || null; }
  newChat({ show = true } = {}) {
    const c = { id: uid(), title: 'New chat', created: Date.now(), messages: [], target: null };
    this.chats.unshift(c);
    if (this.chats.length > MAX_CHATS) this.chats.length = MAX_CHATS;
    this.chatId = c.id;
    this.save();
    if (show) this.draw();
    return c;
  }
  /** A chat about a merge request: its threads, the AI review and the diff go with it (a harness, not a coordinator). */
  discussMr(mr) {
    const s = this.settings;
    const hh = this.harness();
    const c = this.newChat({ show: false });
    c.mr = mr;
    c.title = `${mr.ref} ${mr.title}`.slice(0, 60);
    c.target = { kind: 'harness', harness: s.harness, title: hh?.title || s.harness };
    this.save();
    this.toggle(true);
    this.draw();
    if (this.input) this.input.placeholder = `Ask about ${mr.ref}: its threads, the findings, what is left to do…`;
    return c;
  }
  persist() {
    // what is kept: the messages, without long tool output
    const slim = this.chats.map((c) => ({ ...c, messages: c.messages.slice(-200).map((m) => (m.blocks ? { ...m, blocks: m.blocks.map((b) => (b.output && b.output.length > 2000 ? { ...b, output: b.output.slice(0, 2000) + '\n…' } : b)) } : m)) }));
    localSet('ai.chats:' + this.root, slim);
    localSet('ai.chat:' + this.root, this.chatId);
    localSet('ai.settings', this.settings);
  }
  /** What a chat talks to: fixed with its first message (a harness's session belongs to it). */
  targetNow() {
    const s = this.settings;
    // a folder outside ATF (no plan to send to): the harness
    if (s.target === 'coordinator' && !(this.plans && !this.plans.plans.length)) return { kind: 'coordinator', plan: s.plan, title: this.plan()?.title || s.plan };
    const hh = this.harness();
    return { kind: 'harness', harness: s.harness, title: hh?.title || s.harness };
  }
  sameTarget(a, b) { return a && b && a.kind === b.kind && (a.kind === 'coordinator' ? a.plan === b.plan : a.harness === b.harness); }
  targetLabel(t) { return !t ? '' : t.kind === 'coordinator' ? `Coordinator · ${t.title || t.plan}` : t.title; }

  // ------------------------------------------------------------------ context
  /** What the IDE adds to a message: the chosen parts of the editor's state. */
  context({ forceSelection = null } = {}) {
    const s = this.settings.ctx;
    const ed = this.ide.editors;
    const tab = ed.active;
    const out = {};
    const sel = tab?.rel != null ? ed.editor.getSelection() : null;
    if (s.file && tab?.rel != null) out.file = { rel: tab.rel, line: sel?.positionLineNumber || null };
    const pin = forceSelection || this.pinned;
    if (pin) out.selection = pin;
    else if (s.selection && sel && !sel.isEmpty()) out.selection = this.selectionOf(tab, sel);
    if (s.open) out.openFiles = ed.tabs.filter((t) => t.rel != null).map((t) => t.rel);
    if (s.changes) out.changes = true;
    return out;
  }
  selectionOf(tab, sel) {
    return { rel: tab.rel, from: sel.startLineNumber, to: sel.endColumn === 1 && sel.endLineNumber > sel.startLineNumber ? sel.endLineNumber - 1 : sel.endLineNumber, text: tab.model.getValueInRange(sel), lang: tab.model.getLanguageId() };
  }
  ctxLabel(c) {
    const parts = [];
    if (c.selection) parts.push(`${c.selection.rel.split('/').pop()}:${c.selection.from}${c.selection.to !== c.selection.from ? '-' + c.selection.to : ''}`);
    else if (c.file) parts.push(c.file.rel.split('/').pop());
    if (c.openFiles) parts.push(`${c.openFiles.length} open files`);
    if (c.changes) parts.push('local changes');
    return parts.join(' · ');
  }
  addSelection() {
    const tab = this.ide.editors.active;
    const sel = this.ide.editors.editor.getSelection();
    if (!tab || tab.rel == null) return toast('Open a file of the project first');
    const range = sel.isEmpty() ? new monaco.Range(sel.startLineNumber, 1, sel.startLineNumber, tab.model.getLineMaxColumn(sel.startLineNumber)) : sel;
    this.pinned = this.selectionOf(tab, range);
    this.toggle(true);
    this.drawContext();
  }

  // ------------------------------------------------------------------ sending
  // ------------------------------------------------------------------ auto-send
  /** After each change of the input: a phrase at its end starts the countdown (again). */
  armAutoSend() {
    this.cancelAutoSend(false);
    const a = this.settings.autoSend;
    if (!a.on || !a.active) return this.drawAutoSend();
    const msg = autoSendText(this.input.value, a.phrases);
    if (!msg?.trim()) return this.drawAutoSend();
    this.autoSendAt = Date.now() + Math.max(1, Number(a.seconds) || 5) * 1000;
    const tick = () => {
      if (!this.autoSendAt) return;
      if (Date.now() >= this.autoSendAt) return this.fireAutoSend();
      this.drawAutoSend();
      this.autoSendTimer = setTimeout(tick, 200);
    };
    tick();
  }
  cancelAutoSend(draw = true) {
    clearTimeout(this.autoSendTimer);
    this.autoSendAt = null;
    this.autoSendWaiting = false;
    if (draw) this.drawAutoSend();
  }
  /** The time is up: send (the phrase left out); an answer still runs: once it is done. */
  fireAutoSend() {
    clearTimeout(this.autoSendTimer);
    const msg = autoSendText(this.input.value, this.settings.autoSend.phrases);
    if (!msg?.trim()) return this.cancelAutoSend();
    if (this.busy()) { this.autoSendAt = Date.now(); this.autoSendWaiting = true; return this.drawAutoSend(); }
    this.cancelAutoSend();
    this.input.value = msg;
    this.sendFromInput();
    this.refocusInput();
  }
  /** After a recognised phrase: on with typing (or dictating) in the input, unless you are in the editor or another field by now. */
  refocusInput() {
    const at = document.activeElement;
    if (at && at !== document.body && at !== this.input && !this.msgs.contains(at) && !this.footRow.contains(at)) return;
    this.input.focus();
    this.input.setSelectionRange(this.input.value.length, this.input.value.length);
  }
  /** Is there something a stop phrase stops: an answer, the reading, an auto-send to come. */
  stoppable() { return this.busy() || this.speaker.id !== null || !!this.autoSendAt; }
  /**
   * After each change of the input: it ends with the stop phrase and something runs → a moment
   * later (dictation may go on: "stop it now" is no stop) the answer stops, the reading stops,
   * an auto-send to come is cancelled, and the input is empty, ready to type on. With nothing
   * running, only the phrase alone is taken away (it came too late); in a text it is plain text.
   * True: it is one.
   */
  checkStopPhrase() {
    clearTimeout(this.stopTimer);
    const st = this.settings.stopPhrase;
    const stops = () => { const before = autoSendText(this.input.value, st.phrases); return before !== null && (before === '' || this.stoppable()); };
    if (!st.on || !st.active || !stops()) return false;
    this.stopTimer = setTimeout(() => {
      if (!stops()) return;
      const ran = this.stoppable();
      this.cancelAutoSend();
      this.stopSpeaking();
      if (this.busy()) this.stop();
      this.input.value = '';
      this.inputHistory.reset();
      this.autosize();
      this.refocusInput();
      if (ran) toast('Stopped (stop phrase)', 'info', 2000);
    }, 400);
    return true;
  }
  /** ▶ / ■ next to the speaker: the send or stop phrase on or off (set up in ⚙). */
  togglePhrase(which) {
    const x = this.settings[which];
    x.active = !x.active;
    this.save();
    if (which === 'autoSend') this.armAutoSend(); else clearTimeout(this.stopTimer);
    this.drawFoot();
  }
  /** Next to ↑: "sends in 4 s" (a click, or Esc, cancels). */
  drawAutoSend() {
    const el = (this.autoSendEl ||= h('button', { class: 'ai-autosend', onclick: () => { this.cancelAutoSend(); this.input.focus(); } }));
    el.hidden = !this.autoSendAt;
    if (!this.autoSendAt) return;
    el.textContent = this.autoSendWaiting ? 'sends when the answer is done' : `sends in ${Math.ceil((this.autoSendAt - Date.now()) / 1000)} s`;
    el.title = 'Auto-send (⚙): Esc or a click cancels; typing starts it again';
    if (!el.isConnected) this.drawFoot();
  }

  async sendFromInput() {
    this.cancelAutoSend();
    const text = this.input.value.trim();
    if (!text) return;
    if (this.busy()) return toast('Wait for the answer, or stop it (■)');
    const cur = this.chat();
    const target = cur?.mr ? cur.target : this.targetNow();
    if (target.kind === 'harness' && !this.harness(target.harness)?.available) return toast(`${target.title || 'No harness'}: not installed here (⚙ to pick another)`, 'error');
    if (target.kind === 'coordinator' && !target.plan) return toast(this.plans?.reason || 'No plan to send to (⚙)', 'error');
    let c = this.chat();
    if (!c || (c.messages.length && !this.sameTarget(c.target, target))) c = this.newChat({ show: false });
    this.input.value = '';
    this.inputHistory.reset();
    this.autosize();
    const ctx = this.context();
    this.pinned = null;
    await this.send(c, text, ctx);
  }

  busy(c = this.chat()) { return !!c?.messages.some((m) => m.role === 'assistant' && !m.done); }

  /** One message of a chat: to its harness (a run, its events by the socket) or its plan's coordinator. */
  async send(c, text, ctx, { mode } = {}) {
    const s = this.settings;
    c.target ||= this.targetNow();
    if (c.title === 'New chat') c.title = text.split('\n')[0].slice(0, 60);
    const t = c.target;
    const user = { id: uid(), role: 'user', text, ctx: this.ctxLabel(ctx), ts: Date.now() };
    const hh = t.kind === 'harness' ? this.harness(t.harness) : null;
    const model = t.kind === 'harness' ? s.models[t.harness] || '' : '';
    const thinking = t.kind === 'harness' ? s.thinking[t.harness] || '' : '';
    const md = mode || s.mode;
    const reply = { id: uid(), role: 'assistant', blocks: [], done: false, ts: Date.now(), meta: t.kind === 'harness' ? [hh?.title, model || 'default model', thinking, modeLabel(md)].filter(Boolean).join(' · ') : `${t.title} · coordinator` };
    c.messages.push(user, reply);
    this.speaker.stop();
    if (this.autoRead()) { this.speaker.unlock(); this.live.add(reply.id); }
    this.save();
    this.draw();
    this.scrollDown(true);
    try {
      if (t.kind === 'harness') {
        const context = c.mr ? { ...ctx, mr: { repo: c.mr.repo, number: c.mr.number, first: !c.session, findings: this.ide.mr?.findingsFor(c.mr.repo, c.mr.number) || [] } } : ctx;
        const r = await api.post('/api/ai/run', { harness: t.harness, model, thinking, mode: md, session: c.session || null, text, context, cwd: s.cwd, first: !c.session });
        reply.run = r.run;
        if (r.session) c.session = r.session;
        // events that came before the answer did
        for (const ev of this.early.get(r.run) || []) this.apply(c, reply, ev);
        this.early.delete(r.run);
      } else {
        const r = await api.post('/api/ai/coordinator', { plan: t.plan, text, context: ctx, cwd: s.cwd });
        c.after = Math.max(c.after || 0, r.seq || 0);
        reply.waiting = true;
        reply.coordinator = r.coordinator;
        this.poll();
      }
    } catch (e) {
      reply.blocks.push({ kind: 'error', text: e.message });
      reply.done = true;
    }
    this.save();
    this.drawMessage(c, reply);
  }
  early = new Map(); // run -> events that came before its POST answered

  stop() {
    const c = this.chat();
    for (const m of c?.messages || []) if (m.run && !m.done) api.post('/api/ai/stop', { run: m.run }).catch(() => {});
    for (const m of c?.messages || []) if (m.waiting) { m.waiting = false; m.done = true; m.blocks.push({ kind: 'note', text: 'stopped waiting (an answer that comes later still shows here)' }); }
    this.save();
    this.draw();
  }

  /** A run's event: into the message it answers. */
  onEvent(run, ev) {
    for (const c of this.chats) {
      const m = c.messages.find((x) => x.run === run);
      if (m) { this.apply(c, m, ev); return; }
    }
    if (this.inline?.run === run) return this.inline.onEvent(ev);
    // not yet known (the POST has not answered): kept until it has
    if (!this.early.has(run)) this.early.set(run, []);
    this.early.get(run).push(ev);
    if (this.early.size > 20) this.early.delete(this.early.keys().next().value);
  }
  apply(c, m, ev) {
    applyEvent(m, ev, c);
    if (ev.type === 'done' && this.autoSendWaiting) setTimeout(() => { if (this.autoSendWaiting && !this.busy()) this.fireAutoSend(); }, 0);
    this.readAloud(m);
    if (ev.type === 'permission' && ev.options?.length && (!this.isOpen() || c.id !== this.chatId || document.hidden))
      toast(`AI Chat asks: ${ev.tool ? ev.tool + ' — ' : ''}${ev.title || 'a permission'}`, 'info', 8000, { label: 'Show', run: () => { this.chatId = c.id; this.toggle(true); this.draw(); } });
    if (ev.type === 'done' && ev.code === 0 && m.blocks.some((b) => b.kind === 'tool' && /edit|write|patch|apply|file/i.test(b.name || ''))) this.ide.git?.refresh?.();
    this.save();
    if (this.isOpen() && c.id === this.chatId) this.drawMessage(c, m);
  }

  /** After a reload: runs still going continue (their events so far, then the socket's). */
  async resumeRuns() {
    for (const c of this.chats)
      for (const m of c.messages)
        if (m.role === 'assistant' && m.run && !m.done) {
          const r = await api.get('/api/ai/run?id=' + encodeURIComponent(m.run)).catch(() => null);
          if (!r || r.gone) { m.done = true; m.blocks.push({ kind: 'note', text: 'interrupted (the IDE’s server restarted)' }); continue; }
          m.blocks = [];
          for (const ev of r.events) applyEvent(m, ev, c);
        }
    this.save();
    if (this.isOpen()) this.draw();
  }

  /** Chats with a coordinator: what it said since (polled while the panel shows the chat). */
  poll() {
    clearTimeout(this.pollTimer);
    const c = this.chat();
    if (!this.isOpen() || !c || c.target?.kind !== 'coordinator' || !c.messages.length) return;
    const tick = async () => {
      const cc = this.chat();
      if (cc !== c || !this.isOpen()) return;
      try {
        const r = await api.get(`/api/ai/coordinator?plan=${encodeURIComponent(c.target.plan)}&after=${c.after || 0}`);
        if (r.items.length) {
          let m = [...c.messages].reverse().find((x) => x.role === 'assistant');
          for (const it of r.items) {
            if (!m || (m.done && !m.waiting)) { m = { id: uid(), role: 'assistant', blocks: [], done: true, ts: Date.now(), meta: `${c.target.title} · coordinator` }; c.messages.push(m); if (this.autoRead()) this.live.add(m.id); }
            m.blocks.push({ kind: 'text', id: 'n' + it.seq, text: it.text, who: it.actor, label: it.kind === 'reply' ? null : it.kind === 'question' ? `question ${it.id}${it.open ? '' : ' (answered)'}` : it.kind });
            if (it.kind === 'reply' || it.kind === 'question') { m.waiting = false; m.done = true; }
          }
          c.after = Math.max(c.after || 0, r.items.at(-1).seq);
          if (m) this.readAloud(m);
          this.save();
          this.draw();
          this.scrollDown();
        }
      } catch { /* the next tick */ }
      this.pollTimer = setTimeout(tick, POLL_MS);
    };
    this.pollTimer = setTimeout(tick, 300);
  }

  // ------------------------------------------------------------------ links to code
  async ensureFiles(again = false) {
    if (this.files && !again) return this.files;
    let files;
    try { files = new Set(await api.files()); } catch { files = this.files || new Set(); }
    const byName = new Map();
    for (const f of files) { const b = f.split('/').pop(); byName.set(b, [...(byName.get(b) || []), f]); }
    // swapped at once: links resolve against the old list until the new one is there
    this.files = files;
    this.byName = byName;
    return files;
  }
  /** The messages drawn again (links found now), keeping where the list is scrolled. */
  redrawMessages() {
    const c = this.chat();
    if (!c) return;
    for (const m of c.messages) if (m.role === 'assistant') this.drawMessage(c, m);
  }
  /** A path under this folder (or one in a command), shown relative to it. */
  short(p) {
    const r = this.root.endsWith('/') ? this.root : this.root + '/';
    // a path, or a command naming paths: the folder's own prefix left out
    if (typeof p !== 'string') return p;
    if (p === this.root || p === r) return '.';
    return p.split(r).join('').split(this.root).join('.');
  }
  /** A reference in an answer -> {rel, line, endLine} when it names a file of the project. */
  resolve(raw, { code = false } = {}) {
    if (!this.files || !raw) return null;
    let s = String(raw).trim().replace(/^file:\/\//, '').replace(/^["'`<(]+|[>"'`),.;]+$/g, '');
    let line = null, endLine = null;
    let m = /#L(\d+)(?:-L?(\d+))?$/.exec(s);
    if (m) { line = +m[1]; endLine = m[2] ? +m[2] : null; s = s.slice(0, m.index); }
    m = /:(\d+)(?:([-:])(\d+))?$/.exec(s);
    if (m) { line = +m[1]; if (m[2] === '-') endLine = +m[3]; s = s.slice(0, m.index); }
    try { s = decodeURIComponent(s); } catch { /* */ }
    const rootSlash = this.root.endsWith('/') ? this.root : this.root + '/';
    let rel = null;
    if (s.startsWith(rootSlash)) rel = s.slice(rootSlash.length);
    else if (s.startsWith('/')) { const i = s.indexOf('/' + this.ide.project.name + '/'); rel = i >= 0 ? s.slice(i + this.ide.project.name.length + 2) : null; }
    else rel = s.replace(/^\.\//, '');
    if (rel && this.files.has(rel)) return { rel, line, endLine };
    // a path from another folder (the repository's, the ATF project's) or a file's name alone
    if (rel && !rel.startsWith('/')) {
      const name = rel.split('/').pop();
      const hits = (this.byName.get(name) || []).filter((f) => f === rel || f.endsWith('/' + rel));
      if (hits.length === 1) return { rel: hits[0], line, endLine };
    }
    // `OrderService` in code: the class's file, when there is one
    if (code && /^[A-Z][\w$]*(?:[#.][\w$]+(?:\(\))?)?$/.test(s)) {
      const cls = s.split(/[#.]/)[0];
      const hits = [...(this.byName.get(cls + '.java') || []), ...(this.byName.get(cls + '.groovy') || []), ...(this.byName.get(cls + '.kt') || [])];
      if (hits.length === 1) return { rel: hits[0], line, endLine };
    }
    return null;
  }
  open(ref) { this.ide.editors.open(ref.rel, ref.line ? { line: ref.line, endLine: ref.endLine || ref.line } : {}); }
  mdOpts(extra = {}) {
    const mr = this.chat()?.mr;
    return { steps: this.settings.steps, open_: this.openSteps ||= new Set(), answer: (run, q, a) => this.answer(run, q, a), resolve: (t, o) => this.resolve(t, o), open: (r) => this.open(r), short: (p) => this.short(p), codeActions: (code) => this.codeActions(code),
      fence: (lang, code) => (lang === 'mr-actions' && mr && this.ide.mr ? this.ide.mr.actionsEl(code, mr) : null), ...extra };
  }
  /**
   * Your command-line arguments for the harness (saved in the server's ai.json): for every mode,
   * and per mode (shown on a click); under them the command line a message runs now.
   */
  argsFields(hh, row) {
    const s = this.settings;
    const ids = MODES.map((x) => x.id);
    const perMode = ids.some((m) => hh.modeArgs?.[m]?.length) || this.argsPerMode === hh.id;
    const err = h('div', { class: 'ai-args-error' });
    const preview = h('code', { class: 'ai-args-line' }, '…');
    const save = async () => {
      const body = { harness: hh.id, extraArgs: all.value, modeArgs: Object.fromEntries(inputs.map(([m, el]) => [m, el.value])) };
      try {
        const r = await api.post('/api/ai/args', body);
        hh.extraArgs = r.extraArgs; hh.modeArgs = r.modeArgs;
        err.textContent = '';
        toast(`${hh.title}: arguments saved`);
        show();
      } catch (e) { err.textContent = e.message; }
    };
    const field = (value, placeholder, title) => h('input', { class: 'ai-args', value: joinArgs(value || []), placeholder, title, spellcheck: 'false', onchange: save, onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); } } });
    const all = field(hh.extraArgs, 'e.g. --add-dir /srv/shared', 'Added to every message to this harness, in every mode (as a shell splits them; quotes work)');
    const inputs = perMode ? ids.map((m) => [m, field(hh.modeArgs?.[m], `only in ${MODES.find((x) => x.id === m).label}`, `Added in ${MODES.find((x) => x.id === m).label} mode, after the ones for every mode`)]) : [];
    const show = async () => {
      try {
        const r = await api.get(`/api/ai/command?harness=${encodeURIComponent(hh.id)}&mode=${encodeURIComponent(s.mode)}&model=${encodeURIComponent(s.models[hh.id] || '')}&thinking=${encodeURIComponent(s.thinking[hh.id] || '')}`);
        preview.textContent = r.line;
        preview.title = `What a message in ${modeLabel(s.mode)} mode runs (the prompt: ${r.prompt})`;
      } catch (e) { preview.textContent = e.message; }
    };
    show();
    return [
      row('Arguments', all, perMode ? null : h('button', { class: 'ai-link', title: 'Arguments for one mode only', onclick: (e) => { e.preventDefault(); this.argsPerMode = hh.id; this.drawSettings(); } }, 'per mode')),
      ...inputs.map(([m, el]) => row(h('span', { class: 'ai-args-mode' }, '… ' + MODES.find((x) => x.id === m).label), el)),
      h('div', { class: 'ai-args-foot' }, err, preview),
    ];
  }

  /** The person's answer to a harness's question (the server tells every page). */
  answer(run, question, answer) {
    api.post('/api/ai/permission', { run, question, answer }).catch((e) => toast(e.message, 'error'));
  }
  codeActions(code) {
    return [
      { label: 'Copy', run: () => navigator.clipboard.writeText(code).then(() => toast('Copied')) },
      { label: 'Insert', title: 'Insert at the cursor (replaces the selection)', run: () => this.insert(code) },
    ];
  }
  insert(code, range = null) {
    const ed = this.ide.editors.editor;
    const tab = this.ide.editors.active;
    if (!tab || tab.readOnly) return toast('No editable file open');
    const r = range || ed.getSelection();
    ed.pushUndoStop();
    ed.executeEdits('ai', [{ range: r, text: code, forceMoveMarkers: true }]);
    ed.pushUndoStop();
    ed.focus();
  }

  // ------------------------------------------------------------------ drawing
  // ------------------------------------------------------------------ reading aloud
  /** The Piper voices: which are downloaded, which download (again every ¾ s while one does). */
  async loadTts() {
    clearTimeout(this.ttsTimer);
    const before = new Set((this.tts?.voices || []).filter((v) => v.installed).map((v) => v.id));
    try { this.tts = await api.get('/api/tts/voices'); } catch { return; }
    // one just arrived: into the worker, so its first answer starts sooner
    for (const v of this.tts.voices) if (v.installed && !before.has(v.id) && this.tts.voices.some((x) => x.id === v.id && this.piperChoice(v.id.slice(0, 2)) === v.id)) this.piper.load(v.id).catch(() => {});
    if (this.showSettings && this.isOpen() && !this.settingsEl.contains(document.activeElement)) this.drawSettings();
    if (this.tts.voices.some((v) => v.download && !v.download.error)) this.ttsTimer = setTimeout(() => this.loadTts(), 750);
  }
  /** The Piper voice chosen for `lang` ('de', 'en'). */
  piperChoice(lang) { return this.settings.speech.piper?.[lang] || this.tts?.defaults?.[lang] || null; }
  /** The Piper voice to read `lang` with: the chosen one, if it is downloaded. */
  piperVoice(lang) {
    const id = this.piperChoice(lang);
    return this.tts?.voices.find((v) => v.id === id && v.installed) ? id : null;
  }
  async downloadVoice(id) {
    try { await api.post(`/api/tts/voices/${encodeURIComponent(id)}/download`); } catch (e) { toast(e.message, 'error'); }
    this.loadTts();
  }
  async removeVoice(id) {
    try { await api.del(`/api/tts/voices/${encodeURIComponent(id)}`); } catch (e) { toast(e.message, 'error'); }
    this.loadTts();
  }
  /** Read aloud is on (⚙) and this browser can. */
  speechOn() { return !!this.settings.speech.on && this.speaker.supported; }
  /** New answers are read: on, and the speaker under the input is not muted. */
  autoRead() { return this.speechOn() && !!this.settings.speech.auto; }
  /** The speaker under the input: mute (also stops what is read) or unmute. */
  toggleMute() {
    const sp = this.settings.speech;
    sp.auto = !sp.auto;
    if (!sp.auto) this.stopSpeaking();
    this.save();
    this.drawFoot();
  }
  /** An answer that is read as it comes: its new sentences. */
  readAloud(m) {
    if (!this.live.has(m.id)) return;
    const text = textOf(m);
    if (text.trim() || m.done) this.speaker.feed(m.id, text, !!m.done);
    if (m.done) this.live.delete(m.id);
  }
  /** 🔊 / ⏹ on an answer. */
  toggleSpeak(m) {
    if (this.speaker.speaking(m.id)) { this.live.delete(m.id); this.speaker.stop(); return; }
    this.speaker.unlock();
    if (!m.done) this.live.add(m.id);
    this.speaker.feed(m.id, textOf(m), !!m.done);
  }
  stopSpeaking() { this.live.clear(); this.speaker.stop(); }
  /** What speaks changed (or the voices came): the buttons, the voices in the settings. */
  speechChanged() {
    for (const b of this.msgs?.querySelectorAll('.ai-speak') || []) {
      const on = this.speaker.speaking(b.dataset.id);
      b.classList.toggle('on', on);
      b.textContent = on ? '⏹' : '🔊';
      b.title = on ? 'Stop reading (Esc)' : 'Read aloud';
    }
    if (this.showSettings && this.isOpen() && !this.settingsEl.contains(document.activeElement)) this.drawSettings();
  }

  async draw() {
    if (!this.isOpen()) return;
    // another chat: what it read stops
    if (this.speaker.id && !this.chat()?.messages.some((m) => m.id === this.speaker.id)) this.stopSpeaking();
    await this.ensureFiles();
    this.drawHead();
    this.drawSettings();
    this.drawContext();
    this.drawFoot();
    const c = this.chat();
    this.msgs.innerHTML = '';
    if (!c || !c.messages.length) { this.msgs.append(this.emptyState()); return; }
    for (const m of c.messages) this.msgs.append(this.messageEl(c, m));
    this.scrollDown(true);
  }
  drawHead() {
    const c = this.chat();
    const t = c?.messages.length ? c.target : this.targetNow();
    const chip = h('button', { class: 'ai-chip', title: 'Settings: where the chat goes, model, context', onclick: () => { this.showSettings = !this.showSettings; this.drawSettings(); } }, this.targetLabel(t) || 'No AI', ' ▾');
    this.head.replaceChildren(
      h('div', { class: 'ai-title' }, h('span', { class: 'ai-spark', html: SPARK }), h('span', { class: 'ai-chat-title', title: c?.title || '' }, c?.messages.length ? c.title : 'AI Chat')),
      h('div', { class: 'tw-actions' },
        this.usage.el,
        chip,
        h('button', { title: 'New chat', onclick: () => { this.newChat(); this.input.focus(); } }, '+'),
        h('button', { title: 'Chats', onclick: (e) => this.history(e) }, '☰'),
        h('button', { title: `Tool steps: ${{ show: 'shown', fold: 'folded', hide: 'hidden' }[this.settings.steps]} (click: ${{ show: 'fold', fold: 'hide', hide: 'show' }[this.settings.steps]} them)`, class: this.settings.steps === 'show' ? '' : 'on', onclick: () => this.setSteps({ show: 'fold', fold: 'hide', hide: 'show' }[this.settings.steps]) }, this.settings.steps === 'hide' ? '◇' : '◆'),
        h('button', { title: 'Settings', class: this.showSettings ? 'on' : '', onclick: () => { this.showSettings = !this.showSettings; this.drawSettings(); this.drawHead(); } }, '⚙'),
        h('button', { title: 'Hide', onclick: () => this.toggle(false) }, '—')));
  }
  history(e) {
    const r = e.currentTarget.getBoundingClientRect();
    const items = this.chats.filter((c) => c.messages.length).slice(0, 25).map((c) => ({ label: `${c.id === this.chatId ? '● ' : ''}${c.title}  —  ${this.targetLabel(c.target)}`, run: () => { this.chatId = c.id; this.save(); this.draw(); this.poll(); } }));
    contextMenu(Math.max(8, r.right - 360), r.bottom + 4, [
      ...(items.length ? items : [{ label: 'No chats yet', run: () => {} }]),
      '-',
      { label: 'Delete this chat', run: () => { this.chats = this.chats.filter((c) => c.id !== this.chatId); this.chatId = this.chats[0]?.id || null; this.save(); this.draw(); } },
      { label: 'Delete all chats', run: async () => { if (await this.ide.dialogs.confirm('Delete every AI chat of this folder?', 'Delete')) { this.chats = []; this.chatId = null; this.save(); this.draw(); } } },
    ]);
  }
  emptyState() {
    const t = this.targetNow();
    const hh = this.harness();
    const lines = [];
    if (this.loadError) lines.push(h('p', { class: 'err' }, this.loadError));
    else if (t.kind === 'harness' && !hh?.available) lines.push(h('p', {}, `${hh ? hh.title + ' is' : 'No harness is'} not installed here. Pick another in ⚙.`));
    lines.push(h('p', {}, t.kind === 'coordinator'
      ? `Messages go to the coordinator of “${t.title || 'no plan'}” as your plan notes; its replies show here.`
      : `Ask ${t.title || 'an agent'} about this code${this.settings.mode === 'agent' ? ', or tell it what to change: Agent mode lets it edit files and run commands' : this.settings.mode === 'ask' ? ': Ask mode only reads' : ', or tell it what to change: it may do what its own permission settings allow'}. Whatever needs your permission, it asks here.`));
    lines.push(h('p', { class: 'muted' }, `In the editor: ${isMac ? '⌘I' : 'Ctrl+I'} asks about the selection in place; the editor’s menu adds a selection to this chat.`));
    return h('div', { class: 'ai-empty' }, ...lines);
  }
  drawContext() {
    if (!this.isOpen()) return;
    const s = this.settings.ctx;
    const tab = this.ide.editors.active;
    const sel = tab?.rel != null ? this.ide.editors.editor.getSelection() : null;
    const chip = (on, label, title, toggle) => h('button', { class: 'ai-ctx-chip' + (on ? ' on' : ''), title, onclick: toggle }, label);
    const flip = (k) => () => { s[k] = !s[k]; this.save(); this.drawContext(); };
    const lines = sel && !sel.isEmpty() ? `:${sel.startLineNumber}${sel.endLineNumber !== sel.startLineNumber ? '-' + sel.endLineNumber : ''}` : '';
    const mr = this.chat()?.mr;
    this.ctxRow.replaceChildren(
      ...(mr ? [h('button', { class: 'ai-ctx-chip on mr', title: `This chat is about ${mr.ref}: its threads, the AI review's findings (and in the first message its diff) go with each message. A click opens it.`, onclick: () => this.ide.mr?.openMr(mr.number) }, `💬 ${mr.ref}`)] : []),
      ...(this.pinned ? [h('span', { class: 'ai-ctx-chip on pinned', title: 'Added to this chat: sent with the next message' }, `▤ ${this.pinned.rel.split('/').pop()}:${this.pinned.from}-${this.pinned.to}`, h('button', { class: 'x', title: 'Remove', onclick: () => { this.pinned = null; this.drawContext(); } }, '×'))] : []),
      chip(s.file, `▢ ${tab?.rel != null ? tab.title : 'current file'}`, 'Send which file is open (and the cursor’s line)', flip('file')),
      ...(this.pinned ? [] : [chip(s.selection, `▤ selection${lines}`, 'Send the selected code', flip('selection'))]),
      chip(s.open, '▦ open files', 'Send the list of open files', flip('open')),
      chip(s.changes, '± local changes', 'Send the local changes (git diff)', flip('changes')));
  }
  drawFoot() {
    const busy = this.busy();
    const s = this.settings;
    const coord = this.targetNow().kind === 'coordinator';
    const mode = h('select', { class: 'ai-mode', title: MODES.map((x) => `${x.label}: ${x.title}`).join('\n'), disabled: coord, onchange: (e) => { s.mode = e.target.value; this.save(); this.drawHead(); } },
      ...MODES.map((x) => h('option', { value: x.id, selected: s.mode === x.id, title: x.title }, x.label)));
    const hh = this.harness();
    const model = coord ? h('span', { class: 'muted ai-model' }, 'the plan’s coordinator') : h('button', { class: 'ai-model', title: 'Model (⚙ for all settings)', onclick: (e) => this.modelMenu(e) }, (s.models[s.harness] || 'default model') + (s.thinking[s.harness] ? ` · ${s.thinking[s.harness]}` : ''), ' ▾');
    const send = busy
      ? h('button', { class: 'ai-send stop', title: 'Stop', onclick: () => this.stop() }, '■')
      : h('button', { class: 'ai-send', title: 'Send (⏎)', disabled: coord ? false : !hh?.available, onclick: () => this.sendFromInput() }, '↑');
    const sp = s.speech;
    const speaker = this.speechOn()
      ? h('button', { class: 'ai-mute' + (sp.auto ? '' : ' muted'), title: sp.auto ? 'Read aloud: new answers are read (click: mute)' : 'Read aloud: muted (click: read new answers)', 'aria-pressed': String(!!sp.auto), onclick: () => this.toggleMute() })
      : null;
    if (speaker) speaker.innerHTML = sp.auto ? SPEAKER_ON : SPEAKER_OFF;
    const phrase = (which, offTitle, onTitle, svgOn, svgOff) => {
      const x = s[which];
      if (!x.on) return null;
      const b = h('button', { class: 'ai-mute ai-phrase' + (x.active ? '' : ' muted'), title: x.active ? onTitle : offTitle, 'aria-pressed': String(!!x.active), onclick: () => this.togglePhrase(which) });
      b.innerHTML = x.active ? svgOn : svgOff;
      return b;
    };
    const quote = (p) => p.split(',').map((x) => x.trim()).filter(Boolean).map((x) => `“${x}”`).join(' or ');
    const play = phrase('autoSend', `Send phrase off: ${quote(s.autoSend.phrases)} is plain text (click: on)`, `Send phrase on: a message ending with ${quote(s.autoSend.phrases)} is sent after ${s.autoSend.seconds} s (click: off)`, PLAY_ON, PLAY_OFF);
    const stopB = phrase('stopPhrase', `Stop phrase off: ${quote(s.stopPhrase.phrases)} is plain text (click: on)`, `Stop phrase on: ${quote(s.stopPhrase.phrases)} at the end stops the answer and the reading (click: off)`, STOP_ON, STOP_OFF);
    this.footRow.replaceChildren(...[mode, model, h('span', { class: 'spacer' }), this.autoSendEl, play, stopB, speaker, send].filter(Boolean));
  }
  modelMenu(e) {
    const r = e.currentTarget.getBoundingClientRect();
    const hh = this.harness();
    if (!hh) return;
    const s = this.settings;
    const pickModel = (m) => { s.models[hh.id] = m.model; if (m.thinking) s.thinking[hh.id] = m.thinking; this.save(); this.drawFoot(); this.drawSettings(); };
    contextMenu(r.left, r.top - 8 - Math.min(14, hh.models.length + 3) * 26, [
      { label: `${!s.models[hh.id] ? '● ' : ''}Default (${hh.title}’s own)`, run: () => pickModel({ model: '' }) },
      ...hh.models.slice(0, 14).map((m) => ({ label: `${s.models[hh.id] === m.model ? '● ' : ''}${m.label ? m.label + ' — ' : ''}${m.model}${m.thinking ? ' · ' + m.thinking : ''}`, run: () => pickModel(m) })),
      '-',
      { label: 'Other model, thinking level… (⚙)', run: () => { this.showSettings = true; this.drawSettings(); this.drawHead(); } },
    ]);
  }

  drawSettings() {
    const el = this.settingsEl;
    el.hidden = !this.showSettings;
    if (!this.showSettings) return;
    const s = this.settings;
    const hh = this.harness();
    const changed = () => { this.save(); this.drawHead(); this.drawFoot(); this.drawSettings(); if (!this.chat()?.messages.length) this.draw(); };
    const row = (label, ...field) => h('label', { class: 'ai-row' }, h('span', { class: 'ai-row-label' }, label), ...field);
    const radio = (name, value, label, title) => h('label', { class: 'ai-radio', title }, h('input', { type: 'radio', name, value, checked: s[name] === value, onchange: () => { s[name] = value; changed(); } }), label);
    const plans = this.plans?.plans || [];
    const hostInfo = this.ide.host?.coordinatorOf?.(window, s.plan) || null;
    const fields = [
      row('Send to', h('div', { class: 'ai-radios' }, radio('target', 'harness', 'Agent harness', 'pi, Claude Code, Copilot, Codex, opencode: run here by the IDE'), radio('target', 'coordinator', 'Plan coordinator', 'The coordinator of an ATF plan: your message is your plan note'))),
    ];
    if (s.target === 'harness') {
      const levels = hh?.levels || [];
      // Model as Thinking: default, the harness's models, Other… (any id, typed)
      const models = hh?.models || [];
      const cur = s.models[s.harness] || '';
      const other = this.modelOther === s.harness || (!!cur && !models.some((m) => m.model === cur));
      let picked = false;
      const OTHER = '\u0000other';
      const modelSel = h('select', { title: cur || 'the harness’s default model', onchange: (e) => {
        const v = e.target.value;
        if (v === OTHER) { this.modelOther = s.harness; this.drawSettings(); this.settingsEl.querySelector('.ai-model-other')?.focus(); return; }
        this.modelOther = null;
        s.models[s.harness] = v;
        changed();
      } },
      h('option', { value: '', selected: !other && !cur }, 'default'),
      ...models.map((m) => {
        const sel = !other && !picked && m.model === cur;
        if (sel) picked = true;
        return h('option', { value: m.model, selected: sel, title: m.use || '' }, m.label ? `${m.label} (${m.model})` : m.model);
      }),
      h('option', { value: OTHER, selected: other }, 'Other…'));
      const modelInput = other ? h('input', { class: 'ai-model-other', value: cur, placeholder: 'a model id', spellcheck: 'false', onchange: (e) => { s.models[s.harness] = e.target.value.trim(); changed(); } }) : null;
      fields.push(
        row('Harness', h('select', { onchange: (e) => { s.harness = e.target.value; changed(); } }, ...this.harnesses.map((x) => h('option', { value: x.id, selected: x.id === s.harness }, `${x.title}${x.available ? '' : ' (not installed)'}`)))),
        row('Model', modelSel, modelInput),
        levels.length
          ? row('Thinking', h('select', { onchange: (e) => { s.thinking[s.harness] = e.target.value; changed(); } }, h('option', { value: '' }, 'default'), ...levels.map((l) => h('option', { value: l, selected: s.thinking[s.harness] === l }, l))))
          : row('Thinking', h('span', { class: 'muted' }, s.harness === 'opencode' ? 'a model’s variant: provider/model#high' : 'not a setting of this harness')),
        row('Mode', h('div', { class: 'ai-radios' }, ...MODES.map((x) => radio('mode', x.id, x.label, x.title)))),
        ...(hh ? this.argsFields(hh, row) : []),
      );
    } else {
      fields.push(row('Plan', plans.length
        ? h('select', { onchange: (e) => { s.plan = e.target.value; changed(); } }, ...plans.map((p) => h('option', { value: p.id, selected: p.id === s.plan }, `${p.title}${p.task ? ` (${p.task}: this folder)` : p.current ? ' (current)' : ''}`)))
        : h('span', { class: 'muted' }, this.plans?.reason || 'loading…')));
      const p = this.plan();
      if (p) fields.push(row('Coordinator', h('span', { class: 'muted' }, hostInfo ? (hostInfo.coordinator ? `${hostInfo.coordinator} (running)` : hostInfo.tip || 'not running') : p.coordinator ? `${p.coordinator} (reads your note when it runs)` : 'none yet'),
        this.ide.host?.showCoordinator ? h('button', { class: 'ai-link', onclick: () => this.ide.host.showCoordinator(window, s.plan) }, 'show ↗') : null));
    }
    fields.push(
      row('Context', h('div', { class: 'ai-checks' }, ...[['file', 'Current file'], ['selection', 'Selection'], ['open', 'Open files'], ['changes', 'Local changes']].map(([k, label]) =>
        h('label', {}, h('input', { type: 'checkbox', checked: !!s.ctx[k], onchange: (e) => { s.ctx[k] = e.target.checked; changed(); } }), label)))),
      row('Tool steps', h('div', { class: 'ai-radios' }, ...[['show', 'Show', 'Each tool call on a line of its own'], ['fold', 'Fold', 'One line per run of tool calls, opened on a click'], ['hide', 'Hide', 'Only the answers']].map(([v, label, title]) =>
        h('label', { class: 'ai-radio', title }, h('input', { type: 'radio', name: 'steps', checked: s.steps === v, onchange: () => this.setSteps(v) }), label)))),
      ...this.autoSendFields(row),
      ...this.speechFields(row),
      row('Runs in', h('select', { onchange: (e) => { s.cwd = e.target.value; changed(); } },
        h('option', { value: 'root', selected: s.cwd === 'root' }, 'this folder'),
        h('option', { value: 'repo', selected: s.cwd === 'repo' }, 'the current file’s repository'),
        h('option', { value: 'project', selected: s.cwd === 'project' }, 'the ATF project'))),
      h('div', { class: 'ai-settings-foot muted' }, 'A harness or plan applies to new chats. Your own harnesses: ', h('code', {}, this.configPath || '~/.config/java-web-ide/ai.json'), ' ', h('button', { class: 'ai-link', onclick: () => { this.loadPlans(); this.load(); } }, 'reload')),
    );
    el.replaceChildren(...fields.filter(Boolean));
  }

  /** Settings › Auto-send: on, the phrases, the seconds. */
  autoSendFields(row) {
    const a = this.settings.autoSend;
    const fields = [row('Auto-send', h('div', { class: 'ai-checks' },
      h('label', { title: 'A message that ends with one of the phrases is sent after the seconds without typing (the phrase is left out): for dictating' },
        h('input', { type: 'checkbox', checked: !!a.on, onchange: (e) => { a.on = e.target.checked; if (a.on) a.active = true; this.save(); this.armAutoSend(); this.drawFoot(); this.drawSettings(); } }), 'On')))];
    if (a.on) fields.push(row('Phrases',
      h('input', { class: 'ai-autosend-phrases', value: a.phrases, placeholder: 'send it, abschicken', title: 'The message ends with one of these (commas between them): it is sent, without the phrase', spellcheck: 'false', onchange: (e) => { a.phrases = e.target.value; this.save(); this.armAutoSend(); this.drawFoot(); } }),
      h('input', { type: 'number', class: 'ai-autosend-secs', min: 1, max: 60, value: a.seconds, title: 'Seconds without typing', onchange: (e) => { a.seconds = Math.max(1, Math.min(60, Number(e.target.value) || 5)); this.save(); } }),
      h('span', { class: 'muted' }, 's')));
    const st = this.settings.stopPhrase;
    fields.push(row('Stop phrase', h('div', { class: 'ai-checks' },
      h('label', { title: 'A message that ends with one of the phrases stops the AI’s answer and the reading aloud, and empties the input' },
        h('input', { type: 'checkbox', checked: !!st.on, onchange: (e) => { st.on = e.target.checked; if (st.on) st.active = true; this.save(); this.drawFoot(); this.drawSettings(); } }), 'On'))));
    if (st.on) fields.push(row('Phrases',
      h('input', { class: 'ai-autosend-phrases', value: st.phrases, placeholder: 'stop it, aufhören', title: 'The message ends with one of these (commas between them) while the AI answers or reads: it stops', spellcheck: 'false', onchange: (e) => { st.phrases = e.target.value; this.save(); this.drawFoot(); } })));
    if (a.on || st.on) fields.push(row('', h('span', { class: 'muted ai-tts-note' }, `${[a.on ? '▶' : '', st.on ? '■' : ''].filter(Boolean).join(' and ')} next to the speaker under the input turn${a.on && st.on ? '' : 's'} ${a.on && st.on ? 'them' : 'it'} off and on.`)));
    return fields;
  }
  /** Settings › Read aloud: new answers, the voice, the rate, a test. */
  speechFields(row) {
    if (!this.speaker.supported) return [];
    const sp = this.settings.speech;
    const set = (k, v) => { sp[k] = v; this.save(); };
    const redraw = () => { this.save(); this.drawSettings(); };
    const SAMPLE = { de: 'So klingen die Antworten. Code wie `Item.java:42` wird als Dateiname gelesen.', en: 'This is how answers sound. Code such as `src/main/java/shop/Item.java:42` is read as its file name.' };
    const test = (lang) => { this.speaker.unlock(); this.speaker.feed('test', SAMPLE[lang], true); };
    const fields = [
      row('Read aloud', h('div', { class: 'ai-checks' },
        h('label', { title: 'New answers are read as they come (the speaker under the input mutes it); 🔊 on an answer reads it; Esc stops' }, h('input', { type: 'checkbox', checked: !!sp.on, onchange: (e) => {
          set('on', e.target.checked);
          if (e.target.checked) { sp.auto = true; this.speaker.unlock(); this.loadTts(); } else this.stopSpeaking();
          this.save(); this.drawFoot(); this.redrawMessages(); this.drawSettings();
        } }), 'On'))),
    ];
    if (!sp.on) return fields;
    const engineRadio = (v, label, title) => h('label', { class: 'ai-radio', title }, h('input', { type: 'radio', name: 'speech-engine', checked: (sp.engine || 'piper') === v, onchange: () => { this.stopSpeaking(); set('engine', v); if (v === 'piper') this.loadTts(); redraw(); } }), label);
    fields.push(row('Voices', h('div', { class: 'ai-radios' },
      engineRadio('piper', 'Piper (neural)', 'Natural voices that run in this browser; each is downloaded once by the IDE’s server'),
      engineRadio('system', 'This computer’s', 'The voices of the computer the browser runs on (macOS, Windows)'))));
    if ((sp.engine || 'piper') === 'piper') {
      const t = this.tts;
      if (!t) fields.push(row('', h('span', { class: 'muted' }, 'loading the voices…')));
      for (const [lang, label] of [['de', 'German'], ['en', 'English']]) {
        if (!t) break;
        const id = this.piperChoice(lang);
        const v = t.voices.find((x) => x.id === id);
        const status = !v ? null
          : v.installed ? h('span', { class: 'ai-tts-ok', title: 'Downloaded' }, '✓')
          : v.download && !v.download.error ? h('span', { class: 'muted ai-tts-progress' }, `${Math.floor((100 * v.download.loaded) / (v.download.total || 1))} %`)
          : h('button', { class: 'ai-link', title: v.download?.error || `Download ${v.name} (${v.mb} MB) once, into ${t.dir}`, onclick: () => this.downloadVoice(v.id) }, v.download?.error ? 'retry' : `download ${v.mb} MB`);
        fields.push(row(label,
          h('select', { onchange: (e) => { this.stopSpeaking(); sp.piper[lang] = e.target.value; redraw(); } },
            ...t.voices.filter((x) => x.id.startsWith(lang)).map((x) => h('option', { value: x.id, selected: x.id === id, title: x.id },
              `${x.installed ? '✓ ' : ''}${x.name} · ${x.lang.slice(3)} · ${x.gender}${x.installed ? '' : ` · ${x.mb} MB`}`))),
          status,
          v?.installed ? h('button', { class: 'ai-link', onclick: () => test(lang) }, 'test') : null,
          v?.installed ? h('button', { class: 'ai-link muted', title: `Delete it from ${t.dir}`, onclick: () => this.removeVoice(v.id) }, 'remove') : null));
      }
      if (t) fields.push(row('', h('span', { class: 'muted ai-tts-note' }, `Downloaded once by the IDE’s server into ${t.dir} (every IDE on it shares them). Until a voice is here, this computer’s voice reads.`)));
    } else {
      const voices = this.speaker.voices();
      // by language and region: German (Germany), English (United Kingdom), …
      const names = typeof Intl.DisplayNames === 'function' ? new Intl.DisplayNames(['en'], { type: 'language' }) : null;
      const groups = (list) => { const m = new Map(); for (const v of list) { if (!m.has(v.lang)) m.set(v.lang, []); m.get(v.lang).push(v); } return [...m].map(([lang, vs]) => [names?.of(lang) || lang, vs]); };
      fields.push(row('Voice', voices.length
        ? h('select', { title: 'Voices of this computer that run on it (not the network ones)', onchange: (e) => set('voice', e.target.value) },
          h('option', { value: '' }, 'by the answer’s language'),
          ...groups(voices).map(([label, list]) => h('optgroup', { label }, ...list.map((v) => h('option', { value: v.voiceURI, selected: v.voiceURI === sp.voice, title: v.name }, voiceName(v))))))
        : h('span', { class: 'muted' }, 'no local voices in this browser'),
      voices.length ? h('button', { class: 'ai-link', onclick: () => test(voices.find((v) => v.voiceURI === sp.voice)?.lang.toLowerCase().startsWith('de') ? 'de' : 'en') }, 'test') : null));
    }
    fields.push(row('Speed', h('select', { title: 'Speed', class: 'ai-rate', onchange: (e) => set('rate', Number(e.target.value)) },
      ...[0.8, 0.9, 1, 1.1, 1.2, 1.35, 1.5, 1.75].map((r) => h('option', { value: r, selected: Number(sp.rate) === r }, `${r}×`)))));
    return fields;
  }

  messageEl(c, m) {
    const el = h('div', { class: `ai-msg ai-${m.role}`, 'data-id': m.id });
    this.fillMessage(el, c, m);
    return el;
  }
  drawMessage(c, m) {
    if (!this.isOpen() || c.id !== this.chatId) return;
    const el = this.msgs.querySelector(`[data-id="${m.id}"]`);
    if (!el) return this.draw();
    const near = this.nearBottom();
    this.fillMessage(el, c, m);
    if (m.done) this.drawFoot();
    if (near) this.scrollDown(true);
  }
  fillMessage(el, c, m) {
    el.replaceChildren();
    if (m.role === 'user') {
      el.append(h('div', { class: 'ai-user-text' }, m.text));
      if (m.ctx) el.append(h('div', { class: 'ai-meta' }, m.ctx));
      return;
    }
    el.append(...renderBlocks(m, this.mdOpts()));
    const status = !m.done ? (m.waiting ? `waiting for the coordinator${m.coordinator ? ' (' + m.coordinator + ')' : ''}…` : m.blocks.some((b) => b.kind === 'ask' && !b.answered) ? 'waiting for your answer…' : 'working…') : '';
    const speak = this.speechOn() && textOf(m).trim()
      ? h('button', { class: 'ai-speak' + (this.speaker.speaking(m.id) ? ' on' : ''), 'data-id': m.id, title: this.speaker.speaking(m.id) ? 'Stop reading (Esc)' : 'Read aloud', onclick: () => this.toggleSpeak(m) }, this.speaker.speaking(m.id) ? '⏹' : '🔊')
      : null;
    el.append(h('div', { class: 'ai-meta' }, speak, m.meta || '', status ? h('span', { class: 'ai-working' }, ' · ' + status) : '', m.usage?.cost ? ` · $${m.usage.cost.toFixed(3)}` : ''));
  }
  nearBottom() { return this.msgs.scrollHeight - this.msgs.scrollTop - this.msgs.clientHeight < 60; }
  scrollDown(force) { if (force || this.nearBottom()) requestAnimationFrame(() => { this.msgs.scrollTop = this.msgs.scrollHeight; }); }
  autosize() {
    if (this.inputH) { this.input.style.height = this.inputH + 'px'; return; }
    this.input.style.height = 'auto';
    this.input.style.height = Math.min(240, Math.max(60, this.input.scrollHeight)) + 'px';
  }
  setSteps(v) { this.settings.steps = v; this.save(); this.drawHead(); this.drawSettings(); this.redrawMessages(); }

  // ------------------------------------------------------------------ asking in the code
  inlineAsk() {
    const ed = this.ide.editors.editor;
    const tab = this.ide.editors.active;
    if (!tab || tab.rel == null) return toast('Open a file of the project first');
    this.inline?.close();
    this.ensureFiles();
    this.inline = new InlineAsk(this, ed, tab);
  }
}

/** A run's event into a message's blocks. */
export function applyEvent(m, ev, c) {
  if (ev.type === 'session') { if (c) c.session = ev.id; return; }
  if (ev.type === 'info') { if (ev.model) m.model = ev.model; return; }
  if (ev.type === 'text') {
    let b = m.blocks.find((x) => x.kind === 'text' && x.id === ev.id);
    if (!b) m.blocks.push((b = { kind: 'text', id: ev.id, text: '' }));
    if (ev.delta !== undefined) b.text += ev.delta; else b.text = ev.text ?? '';
    return;
  }
  if (ev.type === 'tool') {
    const b = m.blocks.find((x) => x.kind === 'tool' && x.id === ev.id);
    const v = { ...(ev.name ? { name: ev.name } : {}), ...(ev.input !== undefined ? { input: ev.input } : {}), status: ev.status, ...(ev.output ? { output: ev.output } : {}) };
    if (b) Object.assign(b, v); else m.blocks.push({ kind: 'tool', id: ev.id, ...v });
    return;
  }
  if (ev.type === 'error') { m.blocks.push({ kind: 'error', text: ev.message }); return; }
  if (ev.type === 'note') { m.blocks.push({ kind: 'note', text: ev.text }); return; }
  if (ev.type === 'permission') {
    let b = m.blocks.find((x) => x.kind === 'ask' && x.id === ev.id);
    if (!b) m.blocks.push((b = { kind: 'ask', id: ev.id, run: m.run }));
    for (const k of ['tool', 'title', 'detail', 'reason', 'keyLabel', 'options']) if (ev[k] !== undefined) b[k] = ev[k];
    if ('answer' in ev) { b.answered = true; b.answer = ev.answer; b.by = ev.by; }
    return;
  }
  if (ev.type === 'done') { m.done = true; m.usage = ev.usage || null; for (const b of m.blocks) { if (b.kind === 'tool' && b.status === 'running') b.status = 'done'; if (b.kind === 'ask' && !b.answered) { b.answered = true; b.answer = null; b.by = 'ended'; } } }
}

/** The blocks of an answer: its text (Markdown), its tool calls (one line each, opened on a click), errors. */
export function renderBlocks(m, opts) {
  const out = [];
  const steps = opts.steps || 'show';
  const blocks = m.blocks;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.kind === 'tool' && steps !== 'show') {
      // a run of tool calls: one line (fold) or nothing (hide)
      let j = i;
      while (j + 1 < blocks.length && blocks[j + 1].kind === 'tool') j++;
      const run = blocks.slice(i, j + 1);
      if (steps === 'fold') out.push(foldedSteps(run, `${m.id}:${b.id}`, opts));
      i = j;
      continue;
    }
    if (b.kind === 'text') {
      if (b.who || b.label) out.push(h('div', { class: 'ai-who' }, [b.who, b.label].filter(Boolean).join(' · ')));
      out.push(renderMarkdown(b.text, opts));
    } else if (b.kind === 'tool') out.push(toolEl(b, opts));
    else if (b.kind === 'ask') out.push(askEl(b, m, opts));
    else if (b.kind === 'error') out.push(h('div', { class: 'ai-error' }, b.text));
    else if (b.kind === 'note') out.push(h('div', { class: 'ai-note' }, b.text));
  }
  // nothing to show yet (or only hidden steps): it is working
  if (!m.done && (!m.blocks.length || (steps === 'hide' && m.blocks.every((b) => b.kind === 'tool')))) out.push(h('div', { class: 'ai-dots' }, h('span'), h('span'), h('span')));
  return out;
}

/** A harness's question: what it wants to do and the answers it takes; once answered, one line. */
function askEl(b, m, opts) {
  const run = b.run || m.run;
  if (b.answered) {
    const opt = (b.options || []).find((o) => o.id === b.answer);
    const allowed = b.answer === 'chat' || (opt && opt.kind !== 'deny');
    const how = b.by === 'chat' ? `allowed: this chat allows ${b.keyLabel || 'it'}`
      : b.by === 'review' ? 'denied: a review is not asked'
      : b.by === 'ended' ? 'not answered: the run ended'
      : b.by === 'harness' ? 'withdrawn by the harness'
      : b.answer === 'chat' ? `allowed for this chat (${b.keyLabel})`
      : !opt ? 'cancelled'
      : opt.kind === 'deny' ? 'denied'
      : opt.kind === 'allow_always' ? `allowed always (${opt.label.replace(/^Always:\s*/, '')})`
      : 'allowed once';
    return h('div', { class: `ai-ask done ${allowed ? 'allowed' : 'denied'}`, title: b.detail || '' },
      h('span', { class: 'ai-ask-icon' }, allowed ? '✓' : '✕'), h('span', { class: 'ai-tool-name' }, b.tool || 'permission'),
      h('code', {}, (opts.short ? opts.short(String(b.detail || b.title || '')) : String(b.detail || b.title || '')).split('\n')[0].slice(0, 160)), h('span', { class: 'muted' }, ' · ' + how));
  }
  const buttons = (b.options || []).map((o) => h('button', {
    class: o.kind === 'deny' ? 'secondary' : o.kind === 'allow_once' ? 'primary' : '',
    title: o.hint || '',
    onclick: (e) => { e.currentTarget.closest('.ai-ask')?.classList.add('sent'); opts.answer?.(run, b.id, o.id); },
  }, o.label));
  return h('div', { class: 'ai-ask' },
    h('div', { class: 'ai-ask-head' }, h('span', { class: 'ai-ask-icon' }, '?'), h('b', {}, b.tool || 'Permission'), b.title && b.title !== b.detail ? h('span', {}, ' — ' + b.title) : null),
    b.detail ? h('pre', { class: 'ai-ask-detail' }, opts.short ? opts.short(String(b.detail)) : String(b.detail)) : null,
    b.reason ? h('div', { class: 'muted ai-ask-reason' }, opts.short ? opts.short(b.reason) : b.reason) : null,
    h('div', { class: 'ai-ask-buttons' }, ...buttons));
}

/** Tool calls in a row as one line ("▸ 3 steps · Read, Edit"); a click shows them (kept while the page is open). */
function foldedSteps(run, key, opts) {
  const open = opts.open_?.has(key);
  const names = [...new Set(run.map((b) => b.name || 'tool'))];
  const failed = run.filter((b) => b.status === 'error').length;
  const running = run.some((b) => b.status === 'running');
  const el = h('div', { class: 'ai-steps' });
  const head = h('div', { class: 'ai-steps-head', title: open ? 'Fold the steps' : 'Show the steps' },
    h('span', { class: 'ai-steps-caret' }, open ? '▾' : '▸'),
    `${run.length} step${run.length === 1 ? '' : 's'}`,
    h('span', { class: 'ai-steps-names' }, ' · ' + names.slice(0, 5).join(', ') + (names.length > 5 ? ', …' : '')),
    running ? h('span', { class: 'ai-tool-st running' }, ' ◌') : null,
    failed ? h('span', { class: 'ai-tool-st error' }, ` ✕ ${failed}`) : null);
  head.onclick = () => {
    if (opts.open_?.has(key)) opts.open_.delete(key); else opts.open_?.add(key);
    el.replaceWith(foldedSteps(run, key, opts));
  };
  el.append(head);
  if (open) el.append(h('div', { class: 'ai-steps-body' }, ...run.map((b) => toolEl(b, opts))));
  return el;
}

function toolEl(b, opts) {
  const inp = b.input && typeof b.input === 'object' ? b.input : {};
  // what it worked on: a file (linked) or a command
  const files = [inp.file_path, inp.filePath, inp.path, inp.file, inp.notebook_path, ...(Array.isArray(inp.files) ? inp.files.map((f) => f.path) : [])].filter((x) => typeof x === 'string');
  const summary = typeof inp.command === 'string' ? inp.command : Array.isArray(inp.command) ? inp.command.join(' ') : inp.pattern || inp.query || inp.url || inp.description || '';
  const icon = b.status === 'running' ? '◌' : b.status === 'error' ? '✕' : '✓';
  const what = h('span', { class: 'ai-tool-what' });
  for (const f of files.slice(0, 6)) {
    const ref = opts.resolve?.(f);
    what.append(ref ? h('a', { class: 'md-file', href: '#', onclick: (e) => { e.preventDefault(); e.stopPropagation(); opts.open(ref); } }, ref.rel) : h('span', {}, opts.short ? opts.short(f) : f), ' ');
  }
  if (summary && !files.length) what.append(h('code', {}, (opts.short ? opts.short(String(summary)) : String(summary)).slice(0, 200)));
  const head = h('div', { class: 'ai-tool-head' }, h('span', { class: `ai-tool-st ${b.status || ''}` }, icon), h('span', { class: 'ai-tool-name' }, b.name || 'tool'), what);
  const el = h('div', { class: 'ai-tool' }, head);
  if (b.output || Object.keys(inp).length) {
    head.classList.add('can-open');
    head.onclick = () => {
      const open = el.querySelector('.ai-tool-out');
      if (open) return open.remove();
      const detail = [Object.keys(inp).length ? JSON.stringify(inp, null, 2) : '', b.output || ''].filter(Boolean).join('\n\n');
      el.append(h('pre', { class: 'ai-tool-out' }, detail.slice(0, 20000)));
    };
  }
  return el;
}

// ====================================================================== in the code
/**
 * A question about the selection, asked in the editor (⌘I): a box under the selected lines
 * (a view zone holds the space, an overlay widget the box), the answer in it. Its code can
 * replace the selection; "Open in Chat" carries the question and answer to the chat.
 */
class InlineAsk {
  constructor(ai, ed, tab) {
    this.ai = ai;
    this.ed = ed;
    this.tab = tab;
    const sel = ed.getSelection();
    this.range = sel.isEmpty() ? new monaco.Range(sel.startLineNumber, 1, sel.startLineNumber, tab.model.getLineMaxColumn(sel.startLineNumber)) : sel;
    this.selection = ai.selectionOf(tab, this.range);
    this.decos = ed.createDecorationsCollection([{ range: this.range, options: { isWholeLine: true, className: 'ai-inline-range' } }]);
    this.msg = null;
    this.chat = { id: uid(), title: 'New chat', created: Date.now(), messages: [], target: null };
    this.box = h('div', { class: 'ai-inline' });
    this.input = h('textarea', { class: 'ai-input', rows: 1, placeholder: `Ask about ${this.selection.rel.split('/').pop()}:${this.selection.from}${this.selection.to !== this.selection.from ? '-' + this.selection.to : ''}…  (⏎ ask, esc close)`, spellcheck: 'false' });
    this.input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); this.ask(); }
      if (e.key === 'Escape') { e.preventDefault(); this.close(); ed.focus(); }
    });
    this.answer = h('div', { class: 'ai-inline-answer' });
    this.bar = h('div', { class: 'ai-inline-bar' });
    this.box.append(h('div', { class: 'ai-inline-q' }, h('span', { class: 'ai-spark', html: SPARK }), this.input), this.answer, this.bar);
    this.box.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.close(); ed.focus(); } });
    this.widget = { getId: () => 'ai.inline', getDomNode: () => this.box, getPosition: () => null };
    ed.addOverlayWidget(this.widget);
    this.zoneDom = h('div');
    this.height = 64;
    ed.changeViewZones((acc) => {
      this.zone = { afterLineNumber: this.range.endLineNumber, heightInPx: this.height, domNode: this.zoneDom, onDomNodeTop: (top) => this.place(top) };
      this.zoneId = acc.addZone(this.zone);
    });
    this.subs = [ed.onDidLayoutChange(() => this.place()), ed.onDidChangeModel(() => this.close())];
    this.drawBar();
    setTimeout(() => this.input.focus(), 0);
    ed.revealLineInCenterIfOutsideViewport(this.range.endLineNumber + 3);
  }
  place(top = this.top) {
    if (top === undefined) return;
    this.top = top;
    const li = this.ed.getLayoutInfo();
    Object.assign(this.box.style, { top: top + 'px', left: li.contentLeft + 'px', width: Math.max(160, Math.min(820, li.contentWidth - li.verticalScrollbarWidth - 12)) + 'px' });
  }
  resize() {
    const hgt = Math.min(520, this.box.offsetHeight + 8);
    if (Math.abs(hgt - this.height) < 4) return;
    this.height = hgt;
    this.zone.heightInPx = hgt;
    this.ed.changeViewZones((acc) => acc.layoutZone(this.zoneId));
  }
  async ask() {
    const text = this.input.value.trim();
    if (!text || (this.msg && !this.msg.done)) return;
    const ai = this.ai;
    const t = ai.targetNow();
    if (t.kind === 'harness' && !ai.harness()?.available) return toast(`${t.title || 'No harness'}: not installed here (AI Chat ⚙)`, 'error');
    this.chat.target ||= t;
    this.input.value = '';
    this.input.placeholder = 'Ask a follow-up…';
    const ctx = { file: { rel: this.selection.rel, line: this.selection.from }, selection: this.selection };
    // the chat's own send, with this box showing its answer
    const before = this.chat.messages.length;
    const sending = ai.sendInline(this.chat, text, ctx);
    this.msg = this.chat.messages[before + 1] || null;
    this.draw();
    await sending;
    this.msg = this.chat.messages.at(-1);
    this.run = this.msg?.run;
    this.draw();
    if (this.chat.target.kind === 'coordinator') this.pollCoordinator();
  }
  onEvent(ev) {
    applyEvent(this.msg, ev, this.chat);
    this.draw();
  }
  pollCoordinator() {
    clearTimeout(this.timer);
    const tick = async () => {
      if (this.closed) return;
      try {
        const r = await api.get(`/api/ai/coordinator?plan=${encodeURIComponent(this.chat.target.plan)}&after=${this.chat.after || 0}`);
        for (const it of r.items) {
          this.msg.blocks.push({ kind: 'text', id: 'n' + it.seq, text: it.text, who: it.actor, label: it.kind === 'reply' ? null : it.kind });
          if (it.kind === 'reply' || it.kind === 'question') { this.msg.done = true; this.msg.waiting = false; }
        }
        if (r.items.length) { this.chat.after = r.items.at(-1).seq; this.draw(); }
      } catch { /* */ }
      if (!this.msg.done) this.timer = setTimeout(tick, POLL_MS);
    };
    this.timer = setTimeout(tick, 1500);
  }
  draw() {
    const m = this.msg;
    this.answer.replaceChildren();
    if (m) {
      const q = this.chat.messages.filter((x) => x.role === 'user').at(-1);
      if (q) this.answer.append(h('div', { class: 'ai-inline-asked' }, q.text));
      this.answer.append(...renderBlocks(m, this.ai.mdOpts({ codeActions: (code) => [
        { label: 'Replace selection', title: 'Put this code in place of the selected lines', run: () => this.replace(code) },
        { label: 'Copy', run: () => navigator.clipboard.writeText(code).then(() => toast('Copied')) },
      ] })));
      if (!m.done) this.answer.append(h('div', { class: 'ai-meta' }, m.waiting ? 'waiting for the coordinator…' : 'working…'));
    }
    this.drawBar();
    requestAnimationFrame(() => this.resize());
  }
  drawBar() {
    const m = this.msg;
    const busy = m && !m.done;
    this.bar.replaceChildren(...[
      h('span', { class: 'muted' }, this.ai.targetLabel(this.chat.target || this.ai.targetNow()), ' · Ask'),
      h('span', { class: 'spacer' }),
      busy ? h('button', { onclick: () => { if (m.run) api.post('/api/ai/stop', { run: m.run }); m.done = true; this.draw(); } }, 'Stop') : null,
      this.chat.messages.length ? h('button', { title: 'Continue this conversation in the AI Chat', onclick: () => this.toChat() }, 'Open in Chat') : null,
      h('button', { title: 'Close (esc)', onclick: () => { this.close(); this.ed.focus(); } }, '✕'),
    ].filter(Boolean));
  }
  replace(code) {
    const model = this.tab.model;
    const r = this.decos.getRange(0) || this.range;
    const full = new monaco.Range(r.startLineNumber, 1, r.endLineNumber, model.getLineMaxColumn(r.endLineNumber));
    const sel = this.range;
    // whole lines selected (or none): the lines are replaced; else just the selection
    const target = sel.startColumn === 1 && (sel.endColumn === model.getLineMaxColumn(sel.endLineNumber) || sel.endColumn === 1) ? full : r;
    this.ed.pushUndoStop();
    this.ed.executeEdits('ai', [{ range: target, text: code.replace(/\n$/, ''), forceMoveMarkers: true }]);
    this.ed.pushUndoStop();
    toast('Replaced: ⌘Z undoes it');
    this.close();
    this.ed.focus();
  }
  toChat() {
    const ai = this.ai;
    const c = this.chat;
    if (!ai.chats.includes(c)) ai.chats.unshift(c);
    ai.chatId = c.id;
    ai.save();
    this.close();
    ai.toggle(true);
    ai.draw();
    ai.poll();
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.subs.forEach((s) => s.dispose());
    this.ed.removeOverlayWidget(this.widget);
    this.ed.changeViewZones((acc) => acc.removeZone(this.zoneId));
    this.decos.clear();
    if (this.ai.inline === this) this.ai.inline = null;
  }
}

// the in-code question: always Ask (it only reads), a chat of its own until opened in the panel
AI.prototype.sendInline = async function (c, text, ctx) {
  const prev = this.chatId;
  const inList = this.chats.includes(c);
  await this.send(c, text, ctx, { mode: 'ask' });
  if (!inList) {
    // send() works on chats of the panel: this one stays out of it until "Open in Chat"
    this.chats = this.chats.filter((x) => x !== c);
    this.chatId = prev;
    this.save();
    if (this.isOpen()) this.draw();
  }
};
