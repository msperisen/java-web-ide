// Merge Requests, a tool window on the right: the repository's merge requests (GitLab) or
// pull requests (GitHub), a new one from the current branch, and one MR with
//   Discussion  its comment threads: reply, resolve, comment on the MR; AI: what each thread
//               needs (addressed or not) and a reply to post, only when you choose to
//   Changes     its files; a click opens the diff (the MR's code fetched as refs/ide/mr/<n>),
//               where its comments show under their lines and any line takes a new one
//   AI Review   an AI's findings, by severity (must fix first), each linked to its code, each
//               with "Add as comment" (nothing is posted otherwise)
// The AI is the AI Chat's harness and model (its ⚙), asked in Ask mode (it only reads).

import { api } from './api.js';
import { h, toast, localGet, localSet, debounce, basename, dirname } from './util.js';
import { renderMarkdown } from './markdown.js';
import { applyEvent, renderBlocks } from './ai.js';

const ICON = '<svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="5.5" cy="4.5" r="1.8"/><circle cx="5.5" cy="15.5" r="1.8"/><circle cx="14.5" cy="15.5" r="1.8"/><path d="M5.5 6.3v7.4M14.5 13.7V9.5c0-2-1.5-3.5-3.5-3.5H8.5"/><path d="M10 4l-1.8 2 1.8 2"/></svg>';
const SEV = {
  'must-fix': { label: 'Must fix', cls: 'sev-must' },
  'should-fix': { label: 'Should fix', cls: 'sev-should' },
  consider: { label: 'Consider', cls: 'sev-consider' },
  nit: { label: 'Nit', cls: 'sev-nit' },
};
const STATUS = { addressed: 'addressed', open: 'still open', question: 'a question', disagree: 'disagree', outdated: 'outdated' };
const ago = (t) => {
  if (!t) return '';
  const s = (Date.now() - new Date(t).getTime()) / 1000;
  return s < 90 ? 'just now' : s < 3600 * 1.5 ? `${Math.round(s / 60)} min ago` : s < 86400 * 1.5 ? `${Math.round(s / 3600)} h ago` : s < 86400 * 45 ? `${Math.round(s / 86400)} days ago` : new Date(t).toLocaleDateString();
};
const q = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v != null && v !== '')).toString();

export class MergeRequests {
  constructor(ide) {
    this.ide = ide;
    this.view = 'list'; // 'list' | 'mr' | 'new'
    this.filter = localGet('mr.filter', { state: 'opened', scope: 'all' });
    this.items = null;
    this.forge = null;
    this.error = null;
    this.cur = null; // {number, mr, threads, me, code, files, tab}
    this.runs = new Map(); // ai run -> handler
    this.panel = h('aside', { id: 'mrpanel', class: 'rpanel' });
    this.head = h('div', { class: 'tw-header mr-head' });
    this.body = h('div', { class: 'mr-body' });
    this.panel.append(this.head, this.body);
    ide.right.add('mr', { svg: ICON, label: 'Merge Requests', title: 'Merge Requests: list, create, review (with AI)', panel: this.panel, onShow: () => this.show() });
    ide.socket.on('ai', ({ run, ev }) => this.runs.get(run)?.(ev));
  }
  repo() { return this.ide.git.repo; }
  isOpen() { return this.ide.right.isOpen('mr'); }
  open() { if (!this.isOpen()) this.ide.right.toggle('mr', true); }
  show() {
    if (this.view === 'list' && !this.items) this.load();
    else this.draw();
  }
  get(path, params = {}) { return api.get(`/api/mr/${path}?${q({ repo: this.repo(), ...params })}`); }
  post(path, body = {}) { return api.post(`/api/mr/${path}`, { repo: this.repo(), ...body }); }

  // ------------------------------------------------------------------ the list
  async load() {
    // at start the repositories may not be known yet
    if (!this.repo()) await this.ide.git.load().catch(() => {});
    if (!this.repo()) { this.error = 'No git repository in this folder.'; return this.draw(); }
    this.loading = true;
    this.draw();
    try {
      const r = await this.get('list', this.filter);
      this.items = r.items;
      this.forge = r.forge;
      this.error = null;
    } catch (e) { this.error = e.message; this.items = []; }
    this.loading = false;
    this.draw();
  }
  draw() {
    if (!this.isOpen()) return;
    if (this.view === 'mr' && this.cur) return this.drawMr();
    if (this.view === 'new') return this.drawNew();
    this.drawList();
  }
  repoPicker() {
    const repos = this.ide.git.repos || [];
    if (repos.length < 2) return null;
    return h('select', { class: 'mr-repo', title: 'Repository', onchange: (e) => { this.ide.git.setRepo(e.target.value); this.items = null; this.view = 'list'; this.load(); } },
      ...repos.map((r) => h('option', { value: r.dir, selected: r.dir === this.repo() }, r.name)));
  }
  drawList() {
    const f = this.forge;
    this.head.replaceChildren(
      h('div', { class: 'mr-title' }, h('span', { class: 'mr-icon', html: ICON }), h('b', {}, f?.provider === 'github' ? 'Pull Requests' : 'Merge Requests'), f ? h('span', { class: 'muted mr-where', title: `${f.host}/${f.path}` }, f.path) : null),
      h('div', { class: 'tw-actions' },
        this.repoPicker(),
        h('button', { title: 'Reload', onclick: () => this.load() }, '↻'),
        h('button', { title: 'A new merge request from the current branch', onclick: () => this.startNew() }, '+ New'),
        h('button', { title: 'Hide', onclick: () => this.ide.right.toggle('mr', false) }, '—')));
    const chip = (label, set, on) => h('button', { class: 'mr-chip' + (on ? ' on' : ''), onclick: () => { Object.assign(this.filter, set); localSet('mr.filter', this.filter); this.load(); } }, label);
    const F = this.filter;
    const filters = h('div', { class: 'mr-filters' },
      chip('Open', { state: 'opened', scope: 'all' }, F.state === 'opened' && F.scope === 'all'),
      chip('Mine', { state: 'opened', scope: 'mine' }, F.scope === 'mine'),
      chip('To review', { state: 'opened', scope: 'review' }, F.scope === 'review'),
      chip('Merged', { state: 'merged', scope: 'all' }, F.state === 'merged' && F.scope === 'all'),
      chip('Closed', { state: 'closed', scope: 'all' }, F.state === 'closed' && F.scope === 'all'));
    const list = h('div', { class: 'mr-list' });
    if (this.loading) list.append(h('div', { class: 'mr-empty' }, 'Loading…'));
    else if (this.error) list.append(h('div', { class: 'mr-error' }, this.error));
    else if (!this.items?.length) list.append(h('div', { class: 'mr-empty' }, 'None.'));
    else for (const m of this.items) list.append(this.row(m));
    this.body.replaceChildren(filters, list);
  }
  row(m) {
    return h('div', { class: 'mr-row', onclick: () => this.openMr(m.number) },
      h('div', { class: 'mr-row-top' },
        h('span', { class: 'mr-ref' }, m.ref),
        m.draft ? h('span', { class: 'mr-badge draft' }, 'Draft') : null,
        m.state !== 'opened' ? h('span', { class: `mr-badge ${m.state}` }, m.state) : null,
        h('span', { class: 'mr-row-title' }, m.title)),
      h('div', { class: 'mr-row-meta' },
        m.source ? `${m.source} → ${m.target}` : '',
        m.author ? ` · ${m.author.login}` : '',
        ` · ${ago(m.updated)}`,
        m.comments ? h('span', { class: 'mr-count', title: 'Comments' }, ` · 💬 ${m.comments}`) : null));
  }

  // ------------------------------------------------------------------ one MR
  async openMr(number, { tab = null } = {}) {
    this.open();
    const keep = this.cur?.number === number ? this.cur : null;
    this.cur = { number, tab: tab || keep?.tab || 'discussion', loading: true, code: keep?.code || null, files: keep?.files || null };
    this.view = 'mr';
    this.drawMr();
    try {
      const r = await this.get('get', { number });
      Object.assign(this.cur, r, { loading: false, error: null });
      this.cur.review = localGet(this.reviewKey(), null);
      this.cur.ai = keep?.ai || null;
    } catch (e) { Object.assign(this.cur, { loading: false, error: e.message }); }
    this.drawMr();
    if (this.cur.tab === 'changes') this.loadChanges();
  }
  reviewKey() { return `mr.review:${this.repo()}:${this.cur.number}`; }
  async refreshMr() {
    if (!this.cur) return;
    try { Object.assign(this.cur, await this.get('get', { number: this.cur.number })); } catch (e) { toast(e.message, 'error'); }
    this.drawMr();
    this.decorateOpenDiff();
  }
  drawMr() {
    if (!this.isOpen()) return;
    const c = this.cur;
    const m = c.mr;
    this.head.replaceChildren(
      h('div', { class: 'mr-title' },
        h('button', { class: 'mr-back', title: 'All merge requests', onclick: () => { this.view = 'list'; this.items ? this.drawList() : this.load(); } }, '←'),
        h('b', {}, m ? m.ref : `…${c.number}`), m ? h('span', { class: 'mr-head-title', title: m.title }, m.title) : null),
      h('div', { class: 'tw-actions' },
        m?.url ? h('a', { class: 'mr-ext', href: m.url, target: '_blank', rel: 'noopener noreferrer', title: 'Open on the server' }, '↗') : null,
        h('button', { title: 'Reload', onclick: () => this.openMr(c.number) }, '↻'),
        h('button', { title: 'Hide', onclick: () => this.ide.right.toggle('mr', false) }, '—')));
    if (c.loading) return this.body.replaceChildren(h('div', { class: 'mr-empty' }, 'Loading…'));
    if (c.error) return this.body.replaceChildren(h('div', { class: 'mr-error' }, c.error));
    const open = c.threads.filter((t) => t.resolvable && !t.resolved).length;
    const tabs = h('div', { class: 'mr-tabs' }, ...[
      ['discussion', `Discussion${c.threads.length ? ` (${c.threads.length}${open ? `, ${open} open` : ''})` : ''}`],
      ['changes', `Changes${c.files ? ` (${c.files.length})` : ''}`],
      ['review', `AI Review${c.review?.findings ? ` (${c.review.findings.length})` : ''}`],
    ].map(([id, label]) => h('button', { class: c.tab === id ? 'on' : '', onclick: () => { c.tab = id; this.drawMr(); if (id === 'changes') this.loadChanges(); } }, label)));
    const meta = h('div', { class: 'mr-meta' },
      h('div', {},
        m.draft ? h('span', { class: 'mr-badge draft' }, 'Draft') : null,
        h('span', { class: `mr-badge ${m.state}` }, m.state),
        ' ', h('code', {}, m.source), ' → ', h('code', {}, m.target)),
      h('div', { class: 'muted' }, `${m.author?.login || ''} · opened ${ago(m.created)} · updated ${ago(m.updated)}`,
        m.reviewers?.length ? ` · reviewers: ${m.reviewers.join(', ')}` : '', m.labels?.length ? ` · ${m.labels.join(', ')}` : ''),
      h('div', { class: 'mr-actions' },
        h('button', { title: 'Its files and diffs', onclick: () => { c.tab = 'changes'; this.drawMr(); this.loadChanges(); } }, '⇆ Changes'),
        h('button', { title: `Check out ${m.source}`, onclick: () => this.checkout() }, '⎇ Check out'),
        h('button', { class: 'mr-ai-btn', title: 'An AI reviews it: findings by severity, nothing posted', onclick: () => { c.tab = 'review'; this.drawMr(); this.runReview(); } }, '✦ AI Review')));
    const content = c.tab === 'changes' ? this.changesEl() : c.tab === 'review' ? this.reviewEl() : this.discussionEl();
    this.body.replaceChildren(meta, tabs, content);
  }
  async checkout() {
    const m = this.cur.mr;
    if (m.fork) return toast(`${m.ref} comes from the fork ${m.fork}: its code is in Changes (refs/ide/mr/${m.number})`);
    // the remote's branch: git makes a local one that tracks it
    await this.ide.git.fetch();
    await this.ide.git.checkout(`${this.cur.forge.remote}/${m.source}`);
  }

  // ------------------------------------------------------------------ discussion
  discussionEl() {
    const c = this.cur;
    const el = h('div', { class: 'mr-tab' });
    el.append(h('div', { class: 'mr-desc' }, c.mr.description ? this.md(c.mr.description) : h('span', { class: 'muted' }, 'No description.')));
    const bar = h('div', { class: 'mr-discuss-bar' },
      h('span', { class: 'muted' }, c.threads.length ? `${c.threads.length} thread${c.threads.length === 1 ? '' : 's'}` : 'No comments yet'),
      h('span', { class: 'spacer' }),
      c.threads.length ? h('button', { class: 'mr-ai-btn', title: 'The AI reads each open thread and the code: addressed or not, and a reply to suggest (nothing is posted)', onclick: () => this.runComments() }, c.ai?.running ? 'AI working…' : '✦ AI: go through the comments') : null);
    el.append(bar);
    if (c.ai) el.append(this.aiStatus(c.ai));
    el.append(this.composer());
    for (const t of c.threads) el.append(this.threadEl(t));
    return el;
  }
  /** A new comment: on the MR, or on the line chosen in the diff. */
  composer() {
    const c = this.cur;
    const pos = c.pending;
    const ta = h('textarea', { class: 'mr-input', rows: 3, placeholder: pos ? `Comment on ${pos.file}:${pos.line}…` : `Comment on ${c.mr.ref}…  (⌘⏎ to post)` });
    if (c.draftText) ta.value = c.draftText;
    ta.addEventListener('input', () => { c.draftText = ta.value; });
    const post = async () => {
      const body = ta.value.trim();
      if (!body) return;
      try {
        await this.post('comment', { number: c.number, body, ...(pos ? { file: pos.file, oldFile: pos.oldFile, line: pos.line, side: pos.side, otherLine: pos.otherLine } : {}) });
        c.draftText = '';
        c.pending = null;
        toast('Comment posted');
        this.refreshMr();
      } catch (e) { toast(e.message, 'error', 8000); }
    };
    ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); post(); } e.stopPropagation(); });
    this.composerInput = ta;
    return h('div', { class: 'mr-composer' + (pos ? ' on-line' : '') },
      pos ? h('div', { class: 'mr-pos' }, 'On ', this.locLink(pos.file, pos.line, pos.side), pos.side === 'old' ? ' (old side)' : '', h('button', { class: 'x', title: 'A comment on the MR instead', onclick: () => { c.pending = null; this.drawMr(); } }, '×')) : null,
      ta,
      h('div', { class: 'mr-row-btns' }, h('span', { class: 'muted' }, 'Markdown'), h('span', { class: 'spacer' }), h('button', { class: 'btn-primary', onclick: post }, 'Comment')));
  }
  threadEl(t) {
    const c = this.cur;
    const ai = c.ai?.result?.get(t.id);
    const el = h('div', { class: 'mr-thread' + (t.resolved ? ' resolved' : ''), 'data-thread': t.id });
    el.append(h('div', { class: 'mr-thread-head' },
      t.file ? this.locLink(t.file, t.line, t.side) : h('span', { class: 'muted' }, t.kind === 'review' ? `review${t.state ? ' · ' + t.state.toLowerCase().replace('_', ' ') : ''}` : 'on the MR'),
      t.outdated ? h('span', { class: 'mr-badge outdated', title: 'On an older version of the code' }, 'outdated') : null,
      t.resolvable ? h('span', { class: 'mr-badge ' + (t.resolved ? 'resolved' : 'unresolved') }, t.resolved ? 'resolved' : 'open') : null,
      h('span', { class: 'spacer' }),
      t.resolvable ? h('button', { class: 'mr-link', onclick: () => this.resolve(t, !t.resolved) }, t.resolved ? 'Reopen' : 'Resolve') : null));
    for (const n of t.notes) el.append(h('div', { class: 'mr-note' }, h('div', { class: 'mr-note-head' }, h('b', {}, n.author || '?'), h('span', { class: 'muted' }, ' · ' + ago(n.created))), this.md(n.body)));
    if (ai) el.append(h('div', { class: `mr-ai-note st-${ai.status}` },
      h('div', { class: 'mr-ai-note-head' }, h('span', { class: 'mr-ai-mark' }, '✦ AI'), h('span', { class: 'mr-badge st' }, STATUS[ai.status] || ai.status)),
      ai.assessment ? this.md(ai.assessment) : null,
      ai.reply ? h('div', { class: 'mr-ai-reply' }, h('div', { class: 'muted' }, 'Suggested reply:'), this.md(ai.reply),
        h('div', { class: 'mr-row-btns' }, h('span', { class: 'spacer' }),
          h('button', { onclick: () => this.replyBox(el, t, ai.reply) }, 'Edit as reply'),
          h('button', { class: 'btn-primary', onclick: () => this.reply(t, ai.reply) }, 'Post reply'))) : null));
    el.append(h('div', { class: 'mr-row-btns' },
      h('button', { class: 'mr-link', onclick: () => this.replyBox(el, t) }, 'Reply…'),
      h('button', { class: 'mr-link', title: 'The AI reads this thread and the code, and suggests a reply (nothing is posted)', onclick: () => this.runComments([t.id]) }, '✦ Suggest a reply')));
    return el;
  }
  replyBox(el, t, text = '') {
    el.querySelector('.mr-reply')?.remove();
    const ta = h('textarea', { class: 'mr-input', rows: 3, placeholder: 'Reply…  (⌘⏎ to post, esc to cancel)' });
    ta.value = text;
    const box = h('div', { class: 'mr-reply' }, ta, h('div', { class: 'mr-row-btns' }, h('span', { class: 'spacer' }),
      h('button', { onclick: () => box.remove() }, 'Cancel'),
      h('button', { class: 'btn-primary', onclick: () => this.reply(t, ta.value) }, 'Reply')));
    ta.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); this.reply(t, ta.value); }
      if (e.key === 'Escape') box.remove();
    });
    el.append(box);
    ta.focus();
  }
  async reply(t, body) {
    if (!String(body || '').trim()) return;
    // GitHub's conversation comments have no replies: a new comment, quoting the first lines
    const quoted = this.cur.mr.provider === 'github' && !/^line-/.test(t.id) ? `> ${t.notes.at(-1).body.split('\n').slice(0, 3).join('\n> ')}\n\n${body}` : body;
    try {
      await this.post('comment', { number: this.cur.number, body: quoted, thread: t.id });
      toast('Reply posted');
      this.cur.ai?.result?.delete(t.id);
      this.refreshMr();
    } catch (e) { toast(e.message, 'error', 8000); }
  }
  async resolve(t, resolved) {
    try { await this.post('resolve', { number: this.cur.number, thread: t.id, resolved }); this.refreshMr(); } catch (e) { toast(e.message, 'error', 8000); }
  }
  /** From the diff viewer: a comment on that line. */
  commentOn(pos) {
    const c = this.cur;
    this.open();
    c.pending = pos;
    c.tab = 'discussion';
    this.view = 'mr';
    this.drawMr();
    setTimeout(() => { this.composerInput?.focus(); this.composerInput?.scrollIntoView({ block: 'nearest' }); }, 0);
  }

  // ------------------------------------------------------------------ changes and the diff
  async ensureCode() {
    const c = this.cur;
    if (c.code && c.files) return true;
    try {
      c.code = await this.post('fetch', { number: c.number });
      const r = await api.get(`/api/git/changes?${q({ repo: this.repo(), a: c.code.base, b: c.code.ref, mode: '..' })}`);
      c.files = r.files;
      if (c.code.stale) toast(c.code.stale, 'warn', 6000);
      return true;
    } catch (e) {
      // git could not fetch it (no login git can use): its files and diffs from the server's API
      try {
        const r = await this.get('changes', { number: c.number });
        c.code = { api: true, base: r.base, head: r.head, why: e.message };
        c.files = r.files;
        toast(`Its changes come from ${c.mr.provider === 'github' ? 'GitHub' : 'GitLab'}’s API: git could not fetch them (${e.message.split('\n')[0].slice(0, 160)})`, 'warn', 9000);
        return true;
      } catch (e2) { c.codeError = `${e.message}\n\nFrom the API neither: ${e2.message}`; toast(e2.message, 'error', 8000); return false; }
    }
  }
  async loadChanges() {
    const c = this.cur;
    if (c.files) return;
    c.loadingCode = true;
    this.drawMr();
    await this.ensureCode();
    c.loadingCode = false;
    if (this.cur === c) this.drawMr();
  }
  changesEl() {
    const c = this.cur;
    const el = h('div', { class: 'mr-tab' });
    if (c.loadingCode) return el.append(h('div', { class: 'mr-empty' }, 'Fetching its code…')), el;
    if (!c.files) return el.append(h('div', { class: 'mr-error' }, c.codeError || 'Not loaded.')), el;
    const per = new Map();
    for (const t of c.threads) if (t.file) per.set(t.file, (per.get(t.file) || 0) + 1);
    const tot = c.files.reduce((s, f) => [s[0] + (f.added || 0), s[1] + (f.deleted || 0)], [0, 0]);
    if (c.code?.api) el.append(h('div', { class: 'mr-warn', title: c.code.why }, `From the server's API: git could not fetch the MR's code (${c.code.why.split('\n')[0].slice(0, 200)}).${c.mr.provider === 'gitlab' ? ' With $GITLAB_URL and $GITLAB_TOKEN set, git uses them.' : ''}`));
    el.append(h('div', { class: 'mr-discuss-bar' }, h('span', { class: 'muted' }, `${c.files.length} files `), h('span', { class: 'git-stat' }, h('span', { class: 'add' }, `+${tot[0]}`), ' ', h('span', { class: 'del' }, `−${tot[1]}`)),
      h('span', { class: 'spacer' }), h('span', { class: 'muted', title: 'In the diff: right-click a line, or ⌥⌘C' }, 'any line in the diff takes a comment')));
    let dir = null;
    c.files.forEach((f, i) => {
      const d = dirname(f.path);
      if (d !== dir) { el.append(h('div', { class: 'mr-dir' }, d || '/')); dir = d; }
      el.append(h('div', { class: 'mr-file', onclick: () => this.openDiff(i) },
        h('span', { class: `git-${f.kind}` }, basename(f.path)),
        per.get(f.path) ? h('span', { class: 'mr-count' }, ` 💬 ${per.get(f.path)}`) : null,
        h('span', { class: 'spacer' }),
        h('span', { class: 'git-stat' }, f.added != null ? h('span', { class: 'add' }, `+${f.added}`) : null, ' ', f.deleted != null ? h('span', { class: 'del' }, `−${f.deleted}`) : null)));
    });
    return el;
  }
  /** The MR's diff of file `index` (at a line), as a comparison that takes comments. */
  async openDiff(index, { line = null, side = 'new' } = {}) {
    const c = this.cur;
    if (!(await this.ensureCode())) return;
    const git = this.ide.git;
    if (git.compareState?.mr !== c.number) {
      git.compareState = {
        repo: this.repo(), a: c.code.base, b: c.code.ref, mode: '..', files: c.files, index, mr: c.number, fixed: true,
        title: `${c.mr.ref} ${c.mr.title}`, labelA: c.mr.target, labelB: `${c.mr.ref} (${c.mr.source})`,
        comment: (pos) => this.commentOn(pos),
        // not fetched: each side of a file from the API, at the MR's base and head commits
        load: c.code.api ? (f) => Promise.all([
          f.kind === 'added' ? { text: '', missing: true } : this.get('file', { sha: c.code.base, path: f.from || f.path }),
          f.kind === 'deleted' ? { text: '', missing: true } : this.get('file', { sha: c.code.head, path: f.path }),
        ]) : null,
        onOpen: (f, viewer) => this.decorate(f, viewer),
        onLeave: (viewer) => this.undecorate(viewer),
        headExtra: (f, viewer) => [h('button', { class: 'tb-btn', title: 'Comment on the line at the cursor (⌥⌘C; or right-click a line)', onmousedown: (e) => e.preventDefault(), onclick: () => viewer.commentAt('new') }, '💬 Comment')],
      };
    }
    git.diff.open(index, { line, side });
  }
  async openAt(file, line, side = 'new') {
    if (!(await this.ensureCode())) return;
    const i = this.cur.files.findIndex((f) => f.path === file || f.from === file);
    if (i < 0) {
      // not changed by the MR: the file itself, when it is in the IDE's folder
      const rel = this.ide.git.ideRel(this.repo(), file);
      if (rel != null) return this.ide.editors.open(rel, line ? { line } : {});
      return toast(`${file} is not among the MR's changes`);
    }
    this.openDiff(i, { line, side });
  }
  /** The MR's threads in the diff: marked lines, and each thread under its line. */
  /** The MR's comments and findings out of the diff editor (another diff tab comes to the front). */
  undecorate(viewer) {
    if (!viewer?.editor) return;
    const ed = { new: viewer.editor.getModifiedEditor(), old: viewer.editor.getOriginalEditor() };
    for (const [side, e] of Object.entries(ed)) {
      e.changeViewZones((acc) => { for (const id of (this.zones?.[side] || [])) acc.removeZone(id); });
      this.decos?.[side]?.clear();
    }
    this.zones = { new: [], old: [] };
    this.decos = {};
  }
  decorate(f, viewer) {
    const c = this.cur;
    const ed = { new: viewer.editor.getModifiedEditor(), old: viewer.editor.getOriginalEditor() };
    this.undecorate(viewer);
    this.lastDiff = { f, viewer };
    if (!c || c.number !== this.ide.git.compareState?.mr) return;
    const mine = c.threads.filter((t) => t.file && (t.file === f.path || t.file === f.from) && t.line);
    const findings = (c.review?.findings || []).filter((x) => x.file === f.path && x.line && !x.dismissed);
    for (const side of ['new', 'old']) {
      const e = ed[side];
      const ts = mine.filter((t) => (t.side || 'new') === side);
      const fs = side === 'new' ? findings.filter((x) => (x.side || 'new') === 'new') : findings.filter((x) => x.side === 'old');
      this.decos[side] = e.createDecorationsCollection([
        ...ts.map((t) => ({ range: new monaco.Range(t.line, 1, t.line, 1), options: { isWholeLine: true, className: 'mr-line-comment', glyphMarginClassName: 'mr-glyph-comment', glyphMarginHoverMessage: { value: `${t.notes[0].author}: ${t.notes[0].body.slice(0, 300)}` } } })),
        ...fs.map((x) => ({ range: new monaco.Range(x.line, 1, x.endLine || x.line, 1), options: { isWholeLine: true, className: `mr-line-finding ${SEV[x.severity]?.cls || ''}`, hoverMessage: { value: `**AI · ${SEV[x.severity]?.label || x.severity}: ${x.title}**\n\n${x.body || ''}` } } })),
      ]);
      e.updateOptions({ glyphMargin: true });
      e.changeViewZones((acc) => {
        for (const t of ts) {
          const dom = h('div', { class: 'mr-zone' + (t.resolved ? ' resolved' : '') },
            ...t.notes.slice(0, 3).map((n) => h('div', { class: 'mr-zone-note' }, h('b', {}, n.author || '?'), ' ', n.body.length > 220 ? n.body.slice(0, 220) + '…' : n.body)),
            t.notes.length > 3 ? h('div', { class: 'muted' }, `… ${t.notes.length - 3} more`) : null,
            h('div', { class: 'mr-zone-btns' }, h('button', { onclick: () => this.showThread(t.id) }, 'Reply in the panel'), t.resolved ? h('span', { class: 'muted' }, ' · resolved') : null));
          const lines = Math.min(6, t.notes.slice(0, 3).length + 1 + (t.notes.length > 3 ? 1 : 0));
          this.zones[side].push(acc.addZone({ afterLineNumber: t.line, heightInLines: lines + 0.6, domNode: dom, suppressMouseDown: true }));
        }
      });
    }
  }
  decorateOpenDiff() {
    const d = this.lastDiff;
    if (d && d.viewer.isOpen() && this.ide.git.compareState?.mr === this.cur?.number) this.decorate(d.f, d.viewer);
  }
  showThread(id) {
    const c = this.cur;
    this.open();
    c.tab = 'discussion';
    this.view = 'mr';
    this.drawMr();
    const el = this.body.querySelector(`[data-thread="${CSS.escape(id)}"]`);
    if (el) { el.scrollIntoView({ block: 'center' }); el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 1200); }
  }

  // ------------------------------------------------------------------ the AI
  harness() {
    const ai = this.ide.ai;
    const s = ai.settings;
    const hh = ai.harness(s.harness);
    return { hh, body: { harness: s.harness, model: s.models[s.harness] || '', thinking: s.thinking[s.harness] || '' }, label: hh ? `${hh.title} · ${s.models[s.harness] || 'default model'}` : 'no harness' };
  }
  /** An AI task on this MR: its run's events into `job` (blocks, done), then its JSON. */
  async runAi(task, extra, job, onResult) {
    const { hh, body } = this.harness();
    if (!hh?.available) { toast(`${hh?.title || 'No harness'} is not installed here: pick one in the AI Chat’s ⚙`, 'error', 6000); return false; }
    Object.assign(job, { running: true, blocks: [], done: false, error: null, harness: this.harness().label });
    const redraw = debounce(() => this.drawMr(), 150);
    try {
      const r = await this.post('ai', { number: this.cur?.number, task, ...body, ...extra });
      job.run = r.run;
      const early = this.ide.ai.early.get(r.run) || [];
      this.ide.ai.early.delete(r.run);
      const onEv = async (ev) => {
        applyEvent(job, ev, null);
        if (ev.type === 'error') job.error = ev.message;
        if (ev.type === 'done') {
          this.runs.delete(r.run);
          job.running = false;
          const textAll = job.blocks.filter((b) => b.kind === 'text').map((b) => b.text).join('\n\n');
          const { value } = await api.post('/api/ai/extract', { text: textAll }).catch(() => ({ value: null }));
          if (!value && !job.error) job.error = 'The AI’s answer had no result the IDE could read (see its answer below).';
          if (value) onResult(value);
          this.drawMr();
          this.decorateOpenDiff();
          return;
        }
        redraw();
      };
      this.runs.set(r.run, onEv);
      for (const ev of early) onEv(ev);
    } catch (e) { Object.assign(job, { running: false, error: e.message }); }
    this.drawMr();
    return true;
  }
  stopAi(job) { if (job?.run && job.running) api.post('/api/ai/stop', { run: job.run }); }
  aiStatus(job) {
    const tools = job.blocks?.filter((b) => b.kind === 'tool').length || 0;
    const el = h('div', { class: 'mr-ai-status' },
      h('div', { class: 'mr-row-btns' },
        h('span', { class: 'mr-ai-mark' }, '✦'),
        h('span', {}, job.running ? `${job.harness}: working${tools ? ` (${tools} step${tools === 1 ? '' : 's'})` : ''}…` : job.error ? `${job.harness}: ${job.error}` : `${job.harness}: done`),
        h('span', { class: 'spacer' }),
        job.running ? h('button', { class: 'mr-link', onclick: () => this.stopAi(job) }, 'Stop') : null,
        job.blocks?.length ? h('button', { class: 'mr-link', onclick: () => { job.showRaw = !job.showRaw; this.drawMr(); } }, job.showRaw ? 'Hide its answer' : 'Its answer') : null));
    if (job.showRaw && job.blocks?.length) el.append(h('div', { class: 'mr-ai-raw' }, ...renderBlocks(job, { ...this.ide.ai.mdOpts(), steps: 'fold' })));
    return el;
  }
  /** The AI goes through the threads (all open ones, or `ids`): status, assessment, a reply to suggest. */
  runComments(ids = null) {
    const c = this.cur;
    c.ai = c.ai && ids ? c.ai : { result: c.ai?.result || new Map() };
    this.runAi('comments', ids ? { threads: ids } : {}, c.ai, (v) => {
      for (const t of v.threads || []) if (t && t.id) c.ai.result.set(String(t.id), t);
      const n = (v.threads || []).length;
      toast(n ? `The AI looked at ${n} thread${n === 1 ? '' : 's'}: its notes are under them` : 'The AI had nothing to say about the threads');
    });
  }
  runReview() {
    const c = this.cur;
    if (c.reviewJob?.running) return;
    c.reviewJob = {};
    this.runAi('review', { focus: c.focus || '' }, c.reviewJob, (v) => {
      c.review = { summary: v.summary || '', verdict: v.verdict || null, findings: v.findings || [], at: Date.now(), head: c.mr.sha?.head || null, by: c.reviewJob.harness };
      localSet(this.reviewKey(), c.review);
    });
  }

  // ------------------------------------------------------------------ AI review
  reviewEl() {
    const c = this.cur;
    const el = h('div', { class: 'mr-tab' });
    const focus = h('input', { class: 'mr-focus', placeholder: 'Look especially at… (optional)', value: c.focus || '', oninput: (e) => { c.focus = e.target.value; } });
    focus.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') this.runReview(); });
    el.append(h('div', { class: 'mr-review-run' },
      focus,
      h('button', { class: 'btn-primary', disabled: !!c.reviewJob?.running, onclick: () => this.runReview() }, c.review ? 'Review again' : 'Run AI review')),
      h('div', { class: 'muted mr-small' }, `${this.harness().label} (the AI Chat’s ⚙), in Ask mode: it reads the code and posts nothing. You choose what becomes a comment.`));
    if (c.reviewJob && (c.reviewJob.running || c.reviewJob.error)) el.append(this.aiStatus(c.reviewJob));
    const r = c.review;
    if (!r) return el;
    if (r.head && c.mr.sha?.head && r.head !== c.mr.sha.head) el.append(h('div', { class: 'mr-warn' }, 'The MR changed since this review (new commits): its lines may have moved.'));
    el.append(h('div', { class: 'mr-review-sum' },
      r.verdict ? h('span', { class: `mr-verdict v-${String(r.verdict).replace(/\s+/g, '-')}` }, r.verdict) : null,
      this.md(r.summary || ''),
      h('div', { class: 'muted mr-small' }, `${r.by || 'AI'} · ${ago(r.at)}`)));
    const findings = r.findings.map((x, i) => ({ ...x, i }));
    if (!findings.length) el.append(h('div', { class: 'mr-empty' }, 'No findings.'));
    for (const sev of Object.keys(SEV)) {
      const list = findings.filter((x) => x.severity === sev && !x.dismissed);
      if (!list.length) continue;
      el.append(h('div', { class: `mr-sev-head ${SEV[sev].cls}` }, `${SEV[sev].label} · ${list.length}`));
      for (const x of list) el.append(this.findingEl(x));
    }
    const gone = findings.filter((x) => x.dismissed);
    if (gone.length) el.append(h('button', { class: 'mr-link', onclick: () => { for (const x of r.findings) delete x.dismissed; localSet(this.reviewKey(), r); this.drawMr(); } }, `Show ${gone.length} dismissed`));
    return el;
  }
  findingEl(x) {
    const c = this.cur;
    const r = c.review;
    const save = () => localSet(this.reviewKey(), r);
    const el = h('div', { class: `mr-finding ${SEV[x.severity]?.cls || ''}` });
    el.append(h('div', { class: 'mr-finding-head' }, h('b', {}, x.title || '(untitled)')),
      x.file ? h('div', { class: 'mr-finding-loc' }, this.locLink(x.file, x.line, x.side || 'new', x.endLine)) : null,
      this.md(x.body || ''));
    if (x.suggestion) el.append(this.md('```' + (x.file?.split('.').pop() || '') + '\n' + x.suggestion + '\n```'));
    const posted = r.findings[x.i].posted;
    el.append(h('div', { class: 'mr-row-btns' },
      posted ? h('span', { class: 'mr-posted' }, '✓ added as a comment') : null,
      h('span', { class: 'spacer' }),
      h('button', { class: 'mr-link', title: 'Not a comment: hide it', onclick: () => { r.findings[x.i].dismissed = true; save(); this.drawMr(); this.decorateOpenDiff(); } }, 'Dismiss'),
      h('button', { class: 'mr-link', title: 'Edit it in the comment box first', onclick: () => { c.draftText = this.findingComment(x); c.pending = x.file && x.line ? { file: x.file, oldFile: x.file, line: x.line, side: x.side || 'new' } : null; c.tab = 'discussion'; this.drawMr(); setTimeout(() => this.composerInput?.focus(), 0); } }, 'Edit as comment'),
      posted ? null : h('button', { class: 'btn-primary', title: x.file && x.line ? `A comment on ${x.file}:${x.line}` : 'A comment on the MR', onclick: () => this.postFinding(x) }, 'Add as comment')));
    return el;
  }
  findingComment(x) {
    const sev = SEV[x.severity]?.label || x.severity;
    let s = `**${sev}: ${x.title}**\n\n${x.body || ''}`;
    if (x.suggestion) {
      const n = x.endLine && x.line && x.endLine > x.line ? x.endLine - x.line : 0;
      s += this.cur.mr.provider === 'gitlab' ? `\n\n\`\`\`suggestion:-0+${n}\n${x.suggestion}\n\`\`\`` : `\n\n\`\`\`suggestion\n${x.suggestion}\n\`\`\``;
    }
    return s;
  }
  async postFinding(x) {
    const c = this.cur;
    const body = this.findingComment(x);
    const onLine = x.file && x.line;
    try {
      // an unchanged line needs its number on the other side too: from the diff, when open on it
      let otherLine = null;
      const d = this.lastDiff;
      if (onLine && d?.viewer.isOpen() && d.f.path === x.file) otherLine = d.viewer.otherLine(x.side || 'new', x.line);
      await this.post('comment', { number: c.number, body, ...(onLine ? { file: x.file, oldFile: x.file, line: x.line, side: x.side || 'new', otherLine } : {}) });
      c.review.findings[x.i].posted = true;
      localSet(this.reviewKey(), c.review);
      toast('Added as a comment');
      this.refreshMr();
    } catch (e) {
      // a line outside the diff: GitHub and GitLab only take comments on the diff's lines
      if (onLine && /line|position|diff/i.test(e.message) && (await this.ide.dialogs.confirm(`${e.message}\n\nPost it as a comment on the MR instead (naming ${x.file}:${x.line})?`, 'Comment on the MR'))) {
        try {
          await this.post('comment', { number: c.number, body: `\`${x.file}:${x.line}\`\n\n${body}` });
          c.review.findings[x.i].posted = true;
          localSet(this.reviewKey(), c.review);
          this.refreshMr();
        } catch (e2) { toast(e2.message, 'error', 8000); }
      } else toast(e.message, 'error', 8000);
    }
  }

  // ------------------------------------------------------------------ a new MR
  async startNew() {
    this.view = 'new';
    this.newMr = { loading: true };
    this.open();
    this.drawNew();
    try {
      const d = await this.get('draft');
      const first = d.commits.at(-1);
      this.newMr = { ...d, title: d.commits.length === 1 ? first.subject : (first?.subject || d.source.replace(/[-_/]+/g, ' ')), description: d.commits.length > 1 ? d.commits.slice().reverse().map((c) => `- ${c.subject}`).join('\n') : first?.body || '', draft: false };
    } catch (e) { this.newMr = { error: e.message }; }
    this.drawNew();
  }
  drawNew() {
    if (!this.isOpen()) return;
    const n = this.newMr || {};
    this.head.replaceChildren(
      h('div', { class: 'mr-title' }, h('button', { class: 'mr-back', title: 'Back to the list', onclick: () => { this.view = 'list'; this.items ? this.drawList() : this.load(); } }, '←'), h('b', {}, 'New merge request')),
      h('div', { class: 'tw-actions' }, h('button', { title: 'Hide', onclick: () => this.ide.right.toggle('mr', false) }, '—')));
    if (n.loading) return this.body.replaceChildren(h('div', { class: 'mr-empty' }, 'Looking at the branch…'));
    if (n.error) return this.body.replaceChildren(h('div', { class: 'mr-error' }, n.error));
    const title = h('input', { class: 'mr-field', value: n.title || '', oninput: (e) => { n.title = e.target.value; } });
    const desc = h('textarea', { class: 'mr-input', rows: 10, oninput: (e) => { n.description = e.target.value; } });
    desc.value = n.description || '';
    for (const x of [title, desc]) x.addEventListener('keydown', (e) => e.stopPropagation());
    const target = h('select', { class: 'mr-field', onchange: async (e) => { n.target = e.target.value; try { const d = await this.get('draft', { target: n.target }); Object.assign(n, { commits: d.commits }); this.drawNew(); } catch { /* */ } } },
      ...n.branches.filter((b) => b !== n.source).map((b) => h('option', { value: b, selected: b === n.target }, b)));
    const notPushed = !n.pushed ? `${n.source} is not on ${n.forge.remote} yet` : !n.upToDate ? `${n.forge.remote}/${n.source} is not your latest commit` : null;
    this.body.replaceChildren(h('div', { class: 'mr-tab mr-new' },
      h('div', { class: 'mr-new-branches' }, h('code', {}, n.source), ' → ', target),
      notPushed ? h('div', { class: 'mr-warn' }, `${notPushed}: push first. `, h('button', { class: 'mr-link', onclick: async () => { await this.ide.git.push(); setTimeout(() => this.startNew(), 1500); } }, 'Push')) : null,
      h('label', { class: 'mr-label' }, 'Title'), title,
      h('label', { class: 'mr-label' }, 'Description', h('span', { class: 'spacer' }),
        h('button', { class: 'mr-link', title: 'The AI writes a title and description from the commits and the diff (you edit them before creating)', onclick: () => this.describe() }, n.ai?.running ? 'AI writing…' : '✦ AI: write them')),
      n.ai && (n.ai.running || n.ai.error) ? this.aiStatusNew(n.ai) : null,
      desc,
      h('label', { class: 'mr-check' }, h('input', { type: 'checkbox', checked: !!n.draft, onchange: (e) => { n.draft = e.target.checked; } }), ' Draft'),
      h('div', { class: 'muted mr-small' }, `${n.commits.length} commit${n.commits.length === 1 ? '' : 's'}: ${n.commits.slice(0, 5).map((c) => c.subject).join(' · ')}${n.commits.length > 5 ? ' …' : ''}`),
      h('div', { class: 'mr-row-btns' }, h('span', { class: 'spacer' }),
        h('button', { onclick: () => { this.view = 'list'; this.draw(); } }, 'Cancel'),
        h('button', { class: 'btn-primary', disabled: !n.pushed, onclick: () => this.create() }, 'Create merge request'))));
  }
  aiStatusNew(job) { return h('div', { class: 'mr-ai-status' }, h('span', { class: 'mr-ai-mark' }, '✦ '), job.running ? `${job.harness}: writing…` : `${job.harness}: ${job.error}`, job.running ? h('button', { class: 'mr-link', onclick: () => this.stopAi(job) }, ' Stop') : null); }
  async describe() {
    const n = this.newMr;
    if (n.ai?.running) return;
    n.ai = {};
    const drawNew = () => this.drawNew();
    const was = this.drawMr;
    this.drawMr = drawNew; // runAi redraws "the MR": here, the form
    await this.runAi('describe', { target: n.target }, n.ai, (v) => {
      if (v.title) n.title = v.title;
      if (v.description) n.description = v.description;
    });
    const wait = setInterval(() => { if (!n.ai.running) { clearInterval(wait); this.drawMr = was; this.drawNew(); } }, 300);
  }
  async create() {
    const n = this.newMr;
    try {
      const r = await this.post('create', { source: n.source, target: n.target, title: n.title, description: n.description, draft: n.draft });
      toast(`${r.mr.ref} created`);
      this.items = null;
      this.openMr(r.mr.number);
    } catch (e) { toast(e.message, 'error', 10000); }
  }

  // ------------------------------------------------------------------ helpers
  md(text) { return renderMarkdown(text, { ...this.ide.ai.mdOpts(), codeActions: (code) => [{ label: 'Copy', run: () => navigator.clipboard.writeText(code).then(() => toast('Copied')) }] }); }
  /** file:line, opening the MR's diff there (or the file, when the MR did not change it). */
  locLink(file, line, side = 'new', endLine = null) {
    return h('a', { class: 'md-file', href: '#', title: `The MR's diff at ${file}${line ? ':' + line : ''}`, onclick: (e) => { e.preventDefault(); this.openAt(file, line, side); } },
      `${file}${line ? ':' + line + (endLine && endLine !== line ? '-' + endLine : '') : ''}`);
  }
}
