// Merge Requests, a tool window on the right: the repository's merge requests (GitLab) or
// pull requests (GitHub), a new one from the current branch, and one MR with
//   Discussion  its comment threads: reply, resolve, comment on the MR; AI: what each thread
//               needs (addressed or not) and a reply to post, only when you choose to
//   Changes     its files; a click opens the diff (the MR's code fetched as refs/ide/mr/<n>),
//               where its comments show under their lines and any line takes a new one
//   AI Review   an AI's findings, by severity (must fix first), each with an id that stays
//               (F3), linked to its code, with "Add as comment" (nothing is posted otherwise)
// The AI is the AI Chat's harness and model (its ⚙), asked in Ask mode (it only reads).

import { api } from './api.js';
import { h, toast, localGet, localSet, debounce, basename, dirname, copyText } from './util.js';
import { renderMarkdown } from './markdown.js';
import { applyEvent, renderBlocks } from './ai.js';
import { ThreadBoxes, matchLine } from './mrboxes.js';
import { mergeReview, numberFindings, findingId, findingPlace, findingReference, findingMarkdown } from './review-merge.js';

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
    // your checkout changed (files, commits, branch): what a review of the MR as pushed leaves out
    const localChanged = debounce(() => { if (this.cur?.local && this.view === 'mr') this.loadLocal(); }, 800);
    ide.socket.on('fs', localChanged);
    ide.socket.on('git', localChanged);
    ide.right.add('mr', { svg: ICON, label: 'Merge Requests', title: 'Merge Requests: list, create, review (with AI)', panel: this.panel, onShow: () => this.show() });
    ide.socket.on('ai', ({ run, ev }) => this.runs.get(run)?.(ev));
    // the open MR's comments in the files too (in the editor, and counted in the project tree)
    this.inFiles = localGet('mr.inFiles', true);
    this.states = new Map(); // thread id -> its box's state (folded, form open, the AI's answer)
    this.texts = new Map(); // 'head|base:path' -> the MR's version of a file
    ide.editors.on('active', () => this.fileView());
  }
  repo() { return this.ide.git.repo; }
  isOpen() { return this.ide.right.isOpen('mr'); }
  open() { if (!this.isOpen()) this.ide.right.toggle('mr', true); }
  show() {
    if (this.view === 'list' && !this.items) this.load();
    else this.draw();
  }
  get(path, params = {}) { return api.get(`/api/mr/${path}?${q({ repo: path === 'list' || path === 'draft' ? this.repo() : this.cur?.repo || this.repo(), ...params })}`); }
  post(path, body = {}) { return api.post(`/api/mr/${path}`, { repo: this.cur?.repo || this.repo(), ...body }); }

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
    this.cur = { number, repo: this.repo(), tab: tab || keep?.tab || 'discussion', loading: true, code: keep?.code || null, files: keep?.files || null };
    if (!keep) { this.states.clear(); this.texts.clear(); }
    this.view = 'mr';
    this.drawMr();
    try {
      const r = await this.get('get', { number });
      Object.assign(this.cur, r, { loading: false, error: null });
      this.cur.review = this.savedReview(this.cur.repo, number);
      this.cur.ai = keep?.ai || null;
    } catch (e) { Object.assign(this.cur, { loading: false, error: e.message }); }
    this.drawMr();
    this.afterChange();
    if (this.cur.tab === 'changes') this.loadChanges();
  }
  reviewKey() { return `mr.review:${this.cur.repo || this.repo()}:${this.cur.number}`; }
  async refreshMr() {
    if (!this.cur) return;
    try { Object.assign(this.cur, await this.get('get', { number: this.cur.number })); } catch (e) { toast(e.message, 'error'); }
    this.drawMr();
    this.afterChange();
  }
  /** The threads changed (opened, a reply, resolved): the diff, the file in the editor, the tree. */
  afterChange() {
    this.decorateOpenDiff();
    this.fileView();
    this.counts = null;
    this.ide.tree?.render();
  }
  boxState(id) {
    if (!this.states.has(id)) this.states.set(id, { folded: false, open: null, draft: '', ask: null });
    return this.states.get(id);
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
      this.approvalsEl(),
      h('div', { class: 'mr-actions' },
        h('button', { title: 'Its files and diffs', onclick: () => { c.tab = 'changes'; this.drawMr(); this.loadChanges(); } }, '⇆ Changes'),
        h('button', { title: `Check out ${m.source}`, onclick: () => this.checkout() }, '⎇ Check out'),
        this.approveButton(),
        h('button', { class: 'mr-ai-btn', title: 'An AI reviews it: findings by severity, nothing posted', onclick: () => { c.tab = 'review'; this.drawMr(); this.runReview(); } }, '✦ AI Review'),
        h('button', { class: 'mr-ai-btn', title: 'A chat about this MR in the AI Chat: its threads, the AI review, the diff; replies and resolving come as buttons', onclick: () => this.discuss() }, '✦ Discuss in AI Chat')),
      h('label', { class: 'mr-check mr-small', title: 'The MR’s comments in the files you open (where its lines can be found) and counted in the project tree' },
        h('input', { type: 'checkbox', checked: this.inFiles, onchange: (e) => { this.inFiles = e.target.checked; localSet('mr.inFiles', this.inFiles); this.afterChange(); } }), ' Show its comments in the files and the tree'));
    const content = c.tab === 'changes' ? this.changesEl() : c.tab === 'review' ? this.reviewEl() : this.discussionEl();
    this.body.replaceChildren(meta, tabs, content);
  }
  /** Who approved it, who asks for changes, how many approvals it still needs. */
  approvalsEl() {
    const a = this.cur.approvals;
    if (!a || !(a.by.length || a.changes.length || a.left)) return null;
    return h('div', { class: 'mr-approvals' },
      a.by.length ? h('span', { class: 'mr-badge approved' }, `✓ approved by ${a.by.join(', ')}`) : null,
      a.changes.length ? h('span', { class: 'mr-badge changes' }, `changes requested by ${a.changes.join(', ')}`) : null,
      a.left ? h('span', { class: 'muted' }, `${a.left} ${a.by.length ? 'more ' : ''}approval${a.left === 1 ? '' : 's'} needed`) : null);
  }
  approveButton() {
    const { mr: m, approvals: a, me, approving } = this.cur;
    if (m.state !== 'opened') return null;
    if (a?.mine) return h('button', { disabled: !!approving, title: 'Take your approval back', onclick: () => this.approve(false) }, 'Withdraw approval');
    const no = a?.can === false ? (m.author?.login === me ? 'It is your own: the server takes no approval of it from you' : 'You are not one of its approvers') : null;
    return h('button', { class: 'mr-approve', disabled: !!(no || approving), title: no || `Approve ${m.ref} with your login`, onclick: () => this.approve(true) }, '✓ Approve');
  }
  /** Your approval given (for the commit shown here, not a newer one) or taken back, once you confirm. */
  async approve(approved) {
    const c = this.cur;
    const m = c.mr;
    const open = c.threads.filter((t) => t.resolvable && !t.resolved).length;
    const msg = approved
      ? `Approve ${m.ref} “${m.title}”${c.me ? ` as ${c.me}` : ''}, at commit ${m.sha.head?.slice(0, 8)}?${m.draft ? '\nIt is a draft.' : ''}${open ? `\n${open} thread${open === 1 ? ' is' : 's are'} still open.` : ''}`
      : `Take back your approval of ${m.ref}?`;
    if (!(await this.ide.dialogs.confirm(msg, approved ? 'Approve' : 'Withdraw'))) return;
    c.approving = true;
    if (this.cur === c && this.view === 'mr') this.drawMr();
    try {
      await api.post('/api/mr/approve', { repo: c.repo, number: c.number, approved, sha: m.sha.head });
      toast(approved ? `${m.ref} approved` : `Approval of ${m.ref} withdrawn`);
    } catch (e) { toast(e.message, 'error', 8000); }
    c.approving = false;
    if (this.cur === c && this.view === 'mr') this.refreshMr();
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
    el.append(this.discussBar());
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
    for (const n of t.notes) el.append(h('div', { class: 'mr-note' },
      h('div', { class: 'mr-note-head' }, h('b', {}, n.author || '?'), h('span', { class: 'muted' }, ' · ' + ago(n.created)),
        this.canDelete(t, n) ? h('button', { class: 'mr-link mr-del', title: 'Delete your comment', onclick: () => this.deleteNote(t, n) }, 'Delete') : null),
      this.md(n.body)));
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
      return true;
    } catch (e) { toast(e.message, 'error', 8000); return false; }
  }
  /** Your own comment, its text changed. */
  async editNote(t, n, body) {
    try {
      await this.post('edit', { number: this.cur.number, thread: t.id, note: n.id, body });
      toast('Comment changed');
      this.refreshMr();
      return true;
    } catch (e) { toast(e.message, 'error', 8000); return false; }
  }
  /** Your own comment, deletable (GitHub: not a submitted review's text). */
  canDelete(t, n) { return !!(this.cur?.me && n.author === this.cur.me && !String(t.id).startsWith('review-')); }
  /** Your own comment deleted, once you confirm. */
  async deleteNote(t, n) {
    const first = n.body.replace(/\s+/g, ' ').trim();
    const last = t.notes.length === 1;
    const msg = `Delete your comment${first ? ` “${first.length > 80 ? first.slice(0, 80) + '…' : first}”` : ''} on ${this.cur.mr.ref}?\n${last ? 'It is the thread’s only comment, so the thread goes too. ' : ''}This cannot be undone.`;
    if (!(await this.ide.dialogs.confirm(msg, 'Delete'))) return false;
    try {
      await this.post('delete', { number: this.cur.number, thread: t.id, note: n.id });
      toast('Comment deleted');
      this.cur.ai?.result?.delete(t.id);
      this.refreshMr();
      return true;
    } catch (e) { toast(e.message, 'error', 8000); return false; }
  }
  /** Ask the AI about one thread (empty question: suggest a reply); its answer in the thread's box. */
  askThread(t, question, redraw) {
    const st = this.boxState(t.id);
    st.ask = { question: question || 'Suggest a reply' };
    redraw?.();
    const again = () => { redraw?.(); this.redrawBoxes(); };
    this.runAi('ask', { threads: [t.id], focus: question || 'Suggest a reply to post in this thread, if one is needed, and say why.' }, st.ask, (v) => { if (v?.reply) st.ask.reply = String(v.reply); }, { redraw: again, optional: true });
  }
  redrawBoxes() { for (const b of [this.fileBoxes, this.diffBoxes?.new, this.diffBoxes?.old]) b?.redraw(); }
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
      const target = this.fileTarget(f, i);
      el.append(this.ide.ctx.bind(h('div', { class: 'mr-file', title: f.path, onclick: () => this.openDiff(i), oncontextmenu: (e) => this.ide.openMenu(e, 'change', target) },
        h('span', { class: `git-${f.kind}` }, basename(f.path)),
        per.get(f.path) ? h('span', { class: 'mr-count' }, ` 💬 ${per.get(f.path)}`) : null,
        h('span', { class: 'spacer' }),
        h('span', { class: 'git-stat' }, f.added != null ? h('span', { class: 'add' }, `+${f.added}`) : null, ' ', f.deleted != null ? h('span', { class: 'del' }, `−${f.deleted}`) : null)), 'change', target));
    });
    return el;
  }
  /** What the menu of one of its files acts on (menu-actions.js, context `change`). */
  fileTarget(f, i) {
    const c = this.cur, git = this.ide.git, rel = git.ideRel(c.repo, f.path);
    return { path: f.path, rel, kind: f.kind, root: this.body, diff: () => this.openDiff(i), here: () => this.inCheckout(rel),
      // its commits, when git has them (not from the server's API)
      history: c.code?.ref ? () => { if (git.repo !== c.repo) git.setRepo(c.repo); return git.history(c.code.ref, f.path); } : null };
  }
  /** Whether a file of the MR is in the checkout (one it adds is not, on another branch); says so if not. */
  async inCheckout(rel) {
    try { await api.read(rel); return true; } catch (e) {
      if (e.status !== 404) { toast(e.message, 'error'); return false; }
      toast(`${basename(rel)} is not in your checkout: ⎇ Check out ${this.cur?.mr?.source || 'the branch'} first`, 'warn', 6000);
      return false;
    }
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
        here: (rel) => this.inCheckout(rel),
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
  /** The MR's comments and findings out of the diff editor (another diff tab comes to the front). */
  undecorate(viewer) {
    this.diffBoxes?.new.clear();
    this.diffBoxes?.old.clear();
    for (const d of Object.values(this.decos || {})) d?.clear();
    this.decos = {};
  }
  /** The MR's threads in the diff: marked lines, and each thread in a box under its line. */
  decorate(f, viewer) {
    const c = this.cur;
    const ed = { new: viewer.editor.getModifiedEditor(), old: viewer.editor.getOriginalEditor() };
    if (this.diffBoxes?.editor !== viewer.editor) this.diffBoxes = { editor: viewer.editor, new: new ThreadBoxes(this, ed.new), old: new ThreadBoxes(this, ed.old) };
    this.undecorate(viewer);
    this.lastDiff = { f, viewer };
    if (!c?.threads || c.number !== this.ide.git.compareState?.mr) return;
    const mine = c.threads.filter((t) => t.file && (t.file === f.path || t.file === f.from) && t.line);
    const findings = (c.review?.findings || []).filter((x) => x.file === f.path && x.line && !x.dismissed);
    for (const side of ['new', 'old']) {
      const e = ed[side];
      const ts = mine.filter((t) => (t.side || 'new') === side);
      const fs = side === 'new' ? findings.filter((x) => (x.side || 'new') === 'new') : findings.filter((x) => x.side === 'old');
      this.decos[side] = e.createDecorationsCollection([
        ...ts.map((t) => ({ range: new monaco.Range(t.line, 1, t.line, 1), options: { isWholeLine: true, className: 'mr-line-comment', glyphMarginClassName: 'mr-glyph-comment' } })),
        ...fs.map((x) => ({ range: new monaco.Range(x.line, 1, x.endLine || x.line, 1), options: { isWholeLine: true, className: `mr-line-finding ${SEV[x.severity]?.cls || ''}`, hoverMessage: { value: `**${findingId(x)} · AI · ${SEV[x.severity]?.label || x.severity}: ${x.title}**\n\n${x.body || ''}` } } })),
      ]);
      e.updateOptions({ glyphMargin: true });
      this.diffBoxes[side].set(ts.map((t) => ({ thread: t, line: t.line })));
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

  discussBar() {
    return h('div', { class: 'mr-discuss-more' },
      h('button', { class: 'mr-ai-btn', onclick: () => this.discuss() }, '✦ Discuss the whole review in the AI Chat'),
      h('div', { class: 'muted mr-small' }, 'Ask about the threads and the findings, have replies drafted, resolve what is done; in Agent mode it can change the code. It posts nothing: replies and resolving come as buttons.'));
  }

  // ------------------------------------------------------------------ the AI
  harness() {
    const ai = this.ide.ai;
    const s = ai.settings;
    const hh = ai.harness(s.harness);
    return { hh, body: { harness: s.harness, model: s.models[s.harness] || '', thinking: s.thinking[s.harness] || '' }, label: hh ? `${hh.title} · ${s.models[s.harness] || 'default model'}` : 'no harness' };
  }
  /** An AI task on this MR: its run's events into `job` (blocks, done), then its JSON. */
  async runAi(task, extra, job, onResult, { redraw: redrawFn = null, optional = false } = {}) {
    const { hh, body } = this.harness();
    if (!hh?.available) { toast(`${hh?.title || 'No harness'} is not installed here: pick one in the AI Chat’s ⚙`, 'error', 6000); return false; }
    Object.assign(job, { running: true, blocks: [], done: false, error: null, harness: this.harness().label });
    const redraw = debounce(() => (redrawFn ? redrawFn() : this.drawMr()), 150);
    try {
      const r = await this.post('ai', { number: this.cur?.number, task, ...body, ...extra, ...(this.cur?.repo ? { repo: this.cur.repo } : {}) });
      job.run = r.run;
      job.response = r;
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
          if (!value && !job.error && !optional) job.error = 'The AI’s answer had no result the IDE could read (see its answer below).';
          if (value) onResult(value);
          if (redrawFn) redrawFn();
          else { this.drawMr(); this.decorateOpenDiff(); }
          return;
        }
        redraw();
      };
      this.runs.set(r.run, onEv);
      for (const ev of early) onEv(ev);
    } catch (e) { Object.assign(job, { running: false, error: e.message }); }
    if (redrawFn) redrawFn(); else this.drawMr();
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
    if (job.showRaw && job.blocks?.length) el.append(h('div', { class: 'mr-ai-raw' }, ...renderBlocks(job, { ...this.ide.ai.mdOpts(), finding: null, steps: 'fold' })));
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
  /**
   * A new AI review: of the MR as pushed, or (scope 'local') of the working tree on the MR's
   * branch. The last review goes out of sight while it runs (it comes back if the run ends
   * without a result); the AI gets its findings and says which are fixed and which are still
   * there, and those keep their marks (dismissed, posted).
   */
  runReview() {
    const c = this.cur;
    if (c.reviewJob?.running) return;
    const scope = c.reviewScope === 'local' && c.local?.onMr ? 'local' : 'pushed';
    const prev = c.review || c.prevReview || null;
    c.prevReview = prev;
    c.review = null;
    const previous = (numberFindings(prev)?.findings || []).map((x) => ({ id: findingId(x), severity: x.severity, title: x.title, file: x.file, line: x.line, body: x.body, dismissed: !!x.dismissed, posted: !!x.posted }));
    c.reviewJob = { scope };
    this.runAi('review', { focus: c.focus || '', scope, previous }, c.reviewJob, (v) => {
      c.review = mergeReview(prev, v, { at: Date.now(), head: c.mr.sha?.head || null, by: c.reviewJob.harness, reviewed: c.reviewJob.response?.reviewed || { scope } });
      c.prevReview = null;
      localSet(this.reviewKey(), c.review);
    });
    this.loadLocal();
  }
  /** Your checkout next to the MR (for the review: what a review of the MR as pushed leaves out). */
  async loadLocal() {
    const c = this.cur;
    if (!c || c.localLoading) return;
    c.localLoading = true;
    const was = JSON.stringify(c.local);
    try { c.local = await this.get('local', { number: c.number }); } catch (e) { c.local = { error: e.message }; }
    c.localLoading = false;
    // only when it says something else: drawing again drops the text you selected
    if (this.cur === c && c.tab === 'review' && JSON.stringify(c.local) !== was) this.drawMr();
  }

  // ------------------------------------------------------------------ AI review
  reviewEl() {
    const c = this.cur;
    const el = h('div', { class: 'mr-tab' });
    const focus = h('input', { class: 'mr-focus', placeholder: 'Look especially at… (optional)', value: c.focus || '', oninput: (e) => { c.focus = e.target.value; } });
    focus.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') this.runReview(); });
    const running = !!c.reviewJob?.running;
    // the last review, out of sight while a new one ran: back when that ended without a result
    if (!running && !c.review && c.prevReview) { c.review = c.prevReview; c.prevReview = null; c.reviewJob && (c.reviewJob.restored = true); }
    if (!c.local && !c.localLoading) this.loadLocal();
    const L = c.local && !c.local.error ? c.local : null;
    const localWork = L?.onMr ? [L.ahead ? `${L.ahead} commit${L.ahead === 1 ? '' : 's'} not pushed` : '', L.changed ? `${L.changed} uncommitted file${L.changed === 1 ? '' : 's'}` : ''].filter(Boolean).join(', ') : '';
    const scope = c.reviewScope === 'local' && L?.onMr ? 'local' : 'pushed';
    const chip = (v, label, title, disabled = false) => h('button', { class: `mr-chip${scope === v ? ' on' : ''}`, title, disabled, onclick: () => { c.reviewScope = v; this.drawMr(); } }, label);
    el.append(h('div', { class: 'mr-review-scope' },
      h('span', { class: 'muted' }, 'Review'),
      chip('pushed', 'The MR as pushed', `The MR's code on ${c.mr.provider === 'github' ? 'GitHub' : 'GitLab'} (what reviewers and the merge see)`),
      chip('local', 'With my local changes', L?.onMr ? `Your working tree on ${L.branch}: the MR plus ${localWork || 'nothing more (no local changes)'}` : L ? `Check out ${L.source} first: your checkout is on ${L.branch}` : 'Looking at your checkout…', !L?.onMr)));
    el.append(h('div', { class: 'mr-review-run' },
      focus,
      h('button', { class: 'btn-primary', disabled: running, onclick: () => this.runReview() }, c.review || c.prevReview ? 'Review again' : 'Run AI review')),
      h('div', { class: 'muted mr-small' }, `${this.harness().label} (the AI Chat’s ⚙), in Ask mode: it reads the code and posts nothing. You choose what becomes a comment.`));
    if (scope === 'pushed' && localWork) el.append(h('div', { class: 'mr-warn' }, `Your local work on ${L.branch} (${localWork}) is not part of a review of the MR as pushed: push it, or review with your local changes.`));
    if (L?.onMr && L.behind) el.append(h('div', { class: 'mr-warn' }, `Your checkout lacks ${L.behind} commit${L.behind === 1 ? '' : 's'} of the MR (pull them): a review with your local changes would not see them.`));
    if (c.reviewJob && (c.reviewJob.running || c.reviewJob.error)) el.append(this.aiStatus(c.reviewJob));
    if (running && c.prevReview) el.append(h('div', { class: 'muted mr-small' }, `The last review (${ago(c.prevReview.at)}) is hidden while this one runs; this one says which of its findings are fixed.`));
    if (c.reviewJob?.restored && c.review) el.append(h('div', { class: 'mr-warn' }, 'The new review ended without a result: this is the last one.'));
    const r = c.review;
    if (!r) { el.append(this.discussBar()); return el; }
    const rv = r.reviewed;
    if (rv) el.append(h('div', { class: 'muted mr-small mr-reviewed' }, rv.scope === 'local'
      ? `Reviewed: your working tree on ${rv.local?.branch || 'the MR’s branch'} (the MR${rv.head ? ' ' + rv.head.slice(0, 8) : ''}${rv.local ? [rv.local.ahead ? ` + ${rv.local.ahead} unpushed commit${rv.local.ahead === 1 ? '' : 's'}` : '', rv.local.changed ? ` + ${rv.local.changed} uncommitted file${rv.local.changed === 1 ? '' : 's'}` : ''].join('') : ''}). Its lines are your files’ lines.`
      : `Reviewed: the MR as pushed${rv.head ? `, ${rv.head.slice(0, 8)}` : ''}${rv.viaApi ? ' (its diff from the API)' : ''}.`));
    if (r.head && c.mr.sha?.head && r.head !== c.mr.sha.head) el.append(h('div', { class: 'mr-warn' }, 'The MR changed since this review (new commits): its lines may have moved.'));
    el.append(h('div', { class: 'mr-review-sum' },
      r.verdict ? h('span', { class: `mr-verdict v-${String(r.verdict).replace(/\s+/g, '-')}` }, r.verdict) : null,
      this.reviewMd(r.summary),
      r.compared ? h('div', { class: 'mr-since' }, `Since the last review (${ago(r.compared.at)}): `,
        h('b', { class: 'since-fixed' }, `${r.fixed?.length || 0} fixed`), ' · ',
        h('b', {}, `${r.findings.filter((x) => x.since === 'still').length} still there`), ' · ',
        h('b', { class: 'since-new' }, `${r.findings.filter((x) => x.since === 'new').length} new`)) : null,
      h('div', { class: 'muted mr-small' }, `${r.by || 'AI'} · ${ago(r.at)}`)));
    const findings = r.findings.map((x, i) => ({ ...x, i }));
    if (!findings.length) el.append(h('div', { class: 'mr-empty' }, 'No findings.'));
    for (const sev of Object.keys(SEV)) {
      const list = findings.filter((x) => x.severity === sev && (!x.dismissed || x.n === c.peek));
      if (!list.length) continue;
      el.append(h('div', { class: `mr-sev-head ${SEV[sev].cls}` }, `${SEV[sev].label} · ${list.length}`));
      for (const x of list) el.append(this.findingEl(x));
    }
    const gone = findings.filter((x) => x.dismissed && x.n !== c.peek);
    if (gone.length) el.append(h('button', { class: 'mr-link', onclick: () => { for (const x of r.findings) delete x.dismissed; localSet(this.reviewKey(), r); this.drawMr(); } }, `Show ${gone.length} dismissed`));
    // the last review's findings this one no longer has
    const earlier = (list, label, title) => list?.length ? h('details', { class: 'mr-earlier' },
      h('summary', { title }, `${label} · ${list.length}`),
      ...list.map((x) => h('div', { class: `mr-earlier-item ${SEV[x.severity]?.cls || ''}`, 'data-finding': x.n },
        this.idEl(x), ' ', h('span', { class: 'mr-earlier-sev' }, SEV[x.severity]?.label || x.severity || ''), ' ', h('b', {}, x.title || '(untitled)'),
        x.file ? h('span', { class: 'muted' }, ` · ${x.file}${x.line ? ':' + x.line : ''}`) : null,
        x.dismissed ? h('span', { class: 'muted' }, ' · dismissed') : null, x.posted ? h('span', { class: 'muted' }, ' · posted') : null))) : null;
    el.append(...[earlier(r.fixed, 'Fixed since the last review', 'The AI says the code fixes these now'),
      earlier(r.unaccounted, 'Not mentioned again', 'From the last review; the AI said neither fixed nor still there')].filter(Boolean));
    el.append(this.discussBar());
    return el;
  }
  findingEl(x) {
    const c = this.cur;
    const r = c.review;
    const save = () => localSet(this.reviewKey(), r);
    const target = { n: x.n, repo: c.repo, number: c.number };
    const el = h('div', { class: `mr-finding ${SEV[x.severity]?.cls || ''}`, 'data-finding': x.n,
      oncontextmenu: (e) => this.ide.openMenu(e, 'finding', { ...target, selection: String(getSelection()) }) });
    this.ide.ctx.bind(el, 'finding', target);
    el.append(h('div', { class: 'mr-finding-head' }, this.idEl(x), ' ', h('b', {}, x.title || '(untitled)'),
      x.dismissed ? h('span', { class: 'mr-badge' }, 'dismissed') : null,
      x.since === 'new' ? h('span', { class: 'mr-badge since-new', title: 'Not in the last review' }, 'new') : x.since === 'still' ? h('span', { class: 'mr-badge since-still', title: 'The last review found it too' }, 'still there') : null),
      x.file ? h('div', { class: 'mr-finding-loc' }, this.locLink(x.file, x.line, x.side || 'new', x.endLine)) : null,
      this.reviewMd(x.body));
    if (x.suggestion) el.append(this.md('```' + (x.file?.split('.').pop() || '') + '\n' + x.suggestion + '\n```'));
    const posted = r.findings[x.i].posted;
    el.append(h('div', { class: 'mr-row-btns' },
      posted ? h('span', { class: 'mr-posted' }, '✓ added as a comment') : null,
      h('span', { class: 'spacer' }),
      h('button', { class: 'mr-link', title: 'Copy the whole finding, as Markdown', onclick: () => this.copyFinding(x) }, 'Copy'),
      x.dismissed
        ? h('button', { class: 'mr-link', title: 'Back among the findings', onclick: () => { delete r.findings[x.i].dismissed; save(); this.drawMr(); this.decorateOpenDiff(); } }, 'Restore')
        : h('button', { class: 'mr-link', title: 'Not a comment: hide it', onclick: () => { r.findings[x.i].dismissed = true; c.peek = null; save(); this.drawMr(); this.decorateOpenDiff(); } }, 'Dismiss'),
      h('button', { class: 'mr-link', title: 'Edit it in the comment box first', onclick: () => { c.draftText = this.findingComment(x); c.pending = x.file && x.line ? { file: x.file, oldFile: x.file, line: x.line, side: x.side || 'new' } : null; c.tab = 'discussion'; this.drawMr(); setTimeout(() => this.composerInput?.focus(), 0); } }, 'Edit as comment'),
      posted ? null : h('button', { class: 'btn-primary', title: x.file && x.line ? `A comment on ${x.file}:${x.line}` : 'A comment on the MR', onclick: () => this.postFinding(x) }, 'Add as comment')));
    return el;
  }
  idEl(x) { return h('span', { class: `mr-fid ${SEV[x.severity]?.cls || ''}`, title: `${findingId(x)}: this finding's id, also in the AI Chat about this MR. It stays the same when you review again.` }, findingId(x)); }
  async copyFinding(x, text = findingMarkdown(x, SEV[x.severity]?.label)) {
    if (await copyText(text)) toast(`${findingId(x)} copied`); else toast('The browser did not allow copying', 'error');
  }
  /** What the AI wrote in its review: the findings it names are links. */
  reviewMd(text) { return this.md(text || '', { finding: this.findingLinks(this.cur) }); }
  /** As a comment for others: without the id, which only this browser knows. */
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
  /** Markdown; F3 in it is a link only where our own AI wrote it (a colleague's F3 may be another review's). */
  md(text, opts = {}) { return renderMarkdown(text, { ...this.ide.ai.mdOpts(), finding: null, codeActions: (code) => [{ label: 'Copy', run: () => navigator.clipboard.writeText(code).then(() => toast('Copied')) }], ...opts }); }
  /** file:line, opening the MR's diff there (or the file, when the MR did not change it). */
  locLink(file, line, side = 'new', endLine = null) {
    return h('a', { class: 'md-file', href: '#', title: `The MR's diff at ${file}${line ? ':' + line : ''}`, onclick: (e) => { e.preventDefault(); this.openAt(file, line, side); } },
      `${file}${line ? ':' + line + (endLine && endLine !== line ? '-' + endLine : '') : ''}`);
  }
}

// ------------------------------------------------------------------ the open MR in the files
Object.assign(MergeRequests.prototype, {
  /** A file of the IDE's folder as a path of the MR's repository (null: outside it). */
  repoPath(rel) {
    const repo = this.cur?.repo;
    const abs = `${this.ide.project.root}/${rel}`;
    return repo && abs.startsWith(repo + '/') ? abs.slice(repo.length + 1) : repo === this.ide.project.root ? rel : null;
  },
  /** The MR's version of a file: 'head' (its code) or 'base' (where it started). */
  async versionText(which, path) {
    const c = this.cur;
    const key = `${which}|${path}`;
    if (this.texts.has(key)) return this.texts.get(key);
    let r;
    if (c.code.api) r = await this.get('file', { sha: which === 'head' ? c.code.head : c.code.base, path });
    else r = await api.get(`/api/git/show?${q({ repo: c.repo, rev: which === 'head' ? c.code.ref : c.code.base, path })}`);
    const text = r.text ?? null;
    this.texts.set(key, text);
    return text;
  },
  /** The comments of the file in the editor, under their lines, when its lines can be found. */
  async fileView() {
    const ed = this.ide.editors.editor;
    this.fileBoxes ||= new ThreadBoxes(this, ed);
    const my = (this.fileSeq = (this.fileSeq || 0) + 1);
    this.fileBoxes.clear();
    this.notice(null);
    const c = this.cur;
    const tab = this.ide.editors.active;
    if (!this.inFiles || !c?.threads || !tab || tab.rel == null || !tab.model) return;
    const path = this.repoPath(tab.rel);
    const ts = path ? c.threads.filter((t) => t.file === path && t.line) : [];
    if (!ts.length) return;
    if (c.codeError || !(c.code || (await this.ensureCode()))) return this.notice(ts.length, 'the MR’s code could not be loaded');
    const work = tab.model.getLinesContent();
    const items = [];
    let lost = 0;
    for (const t of ts) {
      const text = await this.versionText(t.side === 'old' ? 'base' : 'head', path).catch(() => null);
      if (text == null) { lost++; continue; }
      const lines = text.split('\n');
      const line = text === tab.model.getValue() ? t.line : matchLine(lines, work, t.line);
      if (line) items.push({ thread: t, line }); else lost++;
    }
    if (my !== this.fileSeq || this.ide.editors.active !== tab) return;
    this.fileBoxes.set(items);
    if (lost) this.notice(lost, 'this file differs from the MR’s version there');
  },
  /** A bar over the editor: comments that could not be placed in the file. */
  notice(n, why) {
    const ed = this.ide.editors.editor;
    if (this.noticeWidget) { ed.removeOverlayWidget(this.noticeWidget); this.noticeWidget = null; }
    if (!n) return;
    const c = this.cur;
    const tab = this.ide.editors.active;
    const dom = h('div', { class: 'mr-notice' },
      `💬 ${n} comment${n === 1 ? '' : 's'} of ${c.mr.ref} not shown here: ${why}. `,
      h('button', { class: 'mr-link', onclick: () => { const t = c.threads.find((x) => x.file === this.repoPath(tab.rel)); if (t) this.openAt(t.file, t.line, t.side); } }, 'Open in the diff'),
      h('button', { class: 'mr-link', title: 'Hide', onclick: () => this.notice(null) }, '×'));
    this.noticeWidget = { getId: () => 'mr.notice', getDomNode: () => dom, getPosition: () => ({ preference: monaco.editor.OverlayWidgetPositionPreference.TOP_RIGHT_CORNER }) };
    ed.addOverlayWidget(this.noticeWidget);
  },
  /** The project tree's 💬: the open MR's threads per file, a folder's in all its files. */
  treeBadge(n) {
    const c = this.cur;
    if (!this.inFiles || !c?.threads?.length) return null;
    if (!this.counts) {
      this.counts = new Map();
      for (const t of c.threads) {
        if (!t.file) continue;
        const rel = this.ide.git.ideRel(c.repo, t.file);
        if (rel == null) continue;
        const x = this.counts.get(rel) || { all: 0, open: 0, first: t };
        x.all++;
        if (t.resolvable && !t.resolved) x.open++;
        this.counts.set(rel, x);
      }
    }
    let all = 0, open = 0, first = null;
    for (const [rel, x] of this.counts) {
      if (n.dir ? !(n.path === '' || rel.startsWith(n.path + '/')) : rel !== n.path) continue;
      all += x.all; open += x.open; first ||= x.first;
    }
    if (!all) return null;
    return h('span', {
      class: 'mr-tree-badge' + (open ? ' open' : ''),
      title: `${c.mr.ref}: ${all} comment thread${all === 1 ? '' : 's'}${open ? `, ${open} open` : ''}${n.dir ? '' : ' (click: the first one)'}`,
      onclick: n.dir ? null : (e) => { e.stopPropagation(); this.ide.editors.open(n.path, { line: first.side === 'old' ? undefined : first.line }); },
    }, `💬 ${all}`);
  },

  // ------------------------------------------------------------------ the AI Chat about the MR
  discuss() {
    const c = this.cur;
    this.ide.ai.discussMr({ repo: c.repo, number: c.number, ref: c.mr.ref, title: c.mr.title });
  },
  /** The review kept in this browser for an MR (one from before the ids gets them, for good). */
  savedReview(repo, number) {
    const key = `mr.review:${repo}:${number}`;
    const r = localGet(key, null);
    if (r && !r.next) localSet(key, numberFindings(r));
    return r;
  },
  /** Every finding the review knows, also the ones gone since the last: [{…, state}]. */
  allFindings(repo, number) {
    const r = this.savedReview(repo, number);
    const as = (list, state) => (list || []).map((x) => ({ ...x, state }));
    return r ? [...as(r.findings, 'open'), ...as(r.fixed, 'fixed'), ...as(r.unaccounted, 'not mentioned again')] : [];
  },
  /** The review's findings, for the chat's prompt. */
  findingsFor(repo, number) {
    return this.allFindings(repo, number).map((x) => ({ id: findingId(x), state: x.state, severity: x.severity, title: x.title, file: x.file, line: x.line, endLine: x.endLine, side: x.side, body: x.body, suggestion: x.suggestion, posted: !!x.posted, dismissed: !!x.dismissed }));
  },
  finding({ repo, number, n }) { return this.allFindings(repo, number).find((x) => x.n === n) || null; },
  /** For Markdown about an MR: n -> what the link F<n> says and opens, or null (no such finding). */
  findingLinks({ repo, number }) {
    let all = null; // read once, and only when the text names one
    return (n) => {
      all ||= new Map(this.allFindings(repo, number).map((x) => [x.n, x]));
      const x = all.get(n);
      return x ? { title: `${SEV[x.severity]?.label || x.severity}: ${x.title || ''}${x.file ? `\n${findingPlace(x)}` : ''}${x.state === 'open' ? '' : `\n(${x.state})`}`, open: () => this.showFinding({ repo, number, n }) } : null;
    };
  },
  /** To a finding in the MR window (a dismissed one shows for now). */
  async showFinding({ repo, number, n }) {
    if (this.cur?.number !== number || this.cur?.repo !== repo) {
      if (repo !== this.repo()) return toast(`Open the MR first: it is in ${basename(repo)}`);
      await this.openMr(number, { tab: 'review' });
    }
    const c = this.cur;
    if (c.error) return;
    this.open();
    this.view = 'mr';
    c.tab = 'review';
    c.peek = n;
    this.drawMr();
    const el = this.body.querySelector(`[data-finding="${n}"]`);
    if (!el) return toast(c.reviewJob?.running ? `F${n}: a new review is running, the last one's findings are hidden until it is done` : `F${n} is not in this review any more`);
    const box = el.closest('details');
    if (box) box.open = true;
    el.scrollIntoView({ block: 'center' });
    el.classList.add('flash');
    setTimeout(() => el.classList.remove('flash'), 1500);
  },
  /** The chat about the MR, with the finding's id in its input. */
  askFinding({ repo, number, n }) {
    const m = this.cur?.number === number && this.cur.repo === repo ? this.cur.mr : null;
    if (m) this.ide.ai.askAboutMr({ repo, number, ref: m.ref, title: m.title }, `F${n}`);
  },
  copyFindingReference(x) { return this.copyFinding(x, findingReference(x)); },
  /** An mr-actions block of the chat: its proposals as buttons (posting needs your click). */
  actionsEl(code, mrOf) {
    let list;
    try { list = JSON.parse(code); } catch { return null; }
    if (!Array.isArray(list)) list = [list];
    const box = h('div', { class: 'mr-actions-box' }, h('div', { class: 'mr-small muted' }, `✦ Proposed for ${mrOf.ref} (nothing is posted until you click)`));
    for (const a of list) {
      if (!a || typeof a !== 'object') continue;
      const done = h('span', { class: 'mr-posted' });
      const label = a.action === 'reply' ? 'Post reply' : a.action === 'resolve' ? 'Resolve' : a.action === 'reopen' ? 'Reopen' : 'Post comment';
      const what = a.action === 'reply' ? `Reply in thread ${a.thread}` : a.action === 'resolve' ? `Resolve thread ${a.thread}` : a.action === 'reopen' ? `Reopen thread ${a.thread}` : a.file ? `Comment on ${a.file}${a.line ? ':' + a.line : ''}` : 'Comment on the MR';
      const btn = h('button', { class: 'btn-primary', onclick: async () => { btn.disabled = true; const ok = await this.act(a, mrOf); btn.disabled = !!ok; if (ok) done.textContent = '✓ done'; } }, label);
      box.append(h('div', { class: 'mr-action' },
        h('div', { class: 'mr-small' }, h('b', {}, what)),
        a.body ? this.md(String(a.body)) : null,
        h('div', { class: 'mr-row-btns' }, done, h('span', { class: 'spacer' }),
          a.action === 'reply' || a.action === 'comment' ? h('button', { onclick: () => this.editAction(a, mrOf) }, 'Edit first') : null,
          btn)));
    }
    return box;
  },
  async act(a, m) {
    try {
      const repo = m.repo, number = m.number;
      if (a.action === 'reply') await api.post('/api/mr/comment', { repo, number, thread: String(a.thread), body: String(a.body || '') });
      else if (a.action === 'resolve' || a.action === 'reopen') await api.post('/api/mr/resolve', { repo, number, thread: String(a.thread), resolved: a.action === 'resolve' });
      else if (a.action === 'comment') await api.post('/api/mr/comment', { repo, number, body: String(a.body || ''), ...(a.file && a.line ? { file: String(a.file), line: Number(a.line), side: a.side === 'old' ? 'old' : 'new' } : {}) });
      else { toast(`Unknown action ${a.action}`); return false; }
      toast('Done');
      if (this.cur?.number === number && this.cur?.repo === repo) this.refreshMr();
      return true;
    } catch (e) { toast(e.message, 'error', 8000); return false; }
  },
  /** A proposed reply or comment into its box in the MR window, to edit before posting. */
  async editAction(a, m) {
    if (this.cur?.number !== m.number || this.cur?.repo !== m.repo) await this.openMr(m.number);
    this.open();
    const c = this.cur;
    if (a.action === 'reply') {
      const t = c.threads.find((x) => x.id === String(a.thread));
      if (!t) return toast(`No thread ${a.thread}`);
      Object.assign(this.boxState(t.id), { open: 'reply', draft: String(a.body || ''), folded: false });
      this.redrawBoxes();
      c.tab = 'discussion';
      this.drawMr();
      this.showThread(t.id);
      const el = this.body.querySelector(`[data-thread="${CSS.escape(t.id)}"]`);
      if (el) this.replyBox(el, t, String(a.body || ''));
    } else {
      c.draftText = String(a.body || '');
      c.pending = a.file && a.line ? { file: String(a.file), oldFile: String(a.file), line: Number(a.line), side: 'new' } : null;
      c.tab = 'discussion';
      this.drawMr();
      setTimeout(() => this.composerInput?.focus(), 0);
    }
  },
});
