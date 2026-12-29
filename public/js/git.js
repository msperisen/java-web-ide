// Git in the IDE (server/git.js on the server), IntelliJ-style:
//  * the branch widget in the status bar → branches, tags, actions (checkout, new branch,
//    compare, new worktree);
//  * the Commit tool window (⌘0): changed files with checkboxes, message, commit (and push),
//    rollback, fetch / pull / push, file colours in the project tree;
//  * Compare (any two of branches, tags, commits, the working tree; direct or since the
//    merge base) → the files that differ → a diff viewer to step through them (F7 / ⇧F7
//    between changes, ⌥⌘↓ / ⌥⌘↑ between files);
//  * history of a file, a commit's changes;
//  * worktrees: list, open, remove, create: a plain git worktree, or (inside atf-web, in a
//    folder that belongs to an ATF plan) an ATF task directory, for an existing or a new task.

import { api } from './api.js';
import { h, esc, basename, dirname, debounce, contextMenu, toast, localGet, localSet, fileIconClass, isMac } from './util.js';
import { languageFor } from './languages.js';

const monaco = window.monaco;
const WT = 'WORKTREE';
const q = (o) => Object.entries(o).filter(([, v]) => v != null && v !== '').map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
const KIND_LETTER = { modified: 'M', added: 'A', deleted: 'D', renamed: 'R', copied: 'C', untracked: 'U', conflict: '!' };
const ago = (t) => {
  const s = (Date.now() - t) / 1000;
  if (s < 90) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 86400 * 30) return `${Math.round(s / 86400)} d ago`;
  return new Date(t).toLocaleDateString();
};
const revLabel = (r) => (r === WT ? 'Working tree' : /^[0-9a-f]{7,40}$/.test(r) ? r.slice(0, 8) : r);
const slug = (s) => String(s).replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);

export class Git {
  constructor(ide) {
    this.ide = ide;
    this.repos = [];
    this.repo = null; // the repository shown (its folder)
    this.status = null; // of this.repo
    this.statusByRel = new Map(); // IDE-relative path → kind, all repositories
    this.compareState = null; // {repo, a, b, mode, files, index}
    this.refresh = debounce(() => this.load(), 400);
    ide.socket.on('git', () => this.refresh());
    ide.socket.on('fs', () => this.refresh());
    window.addEventListener('focus', () => this.refresh());
    this.sb = document.getElementById('sb-git');
    this.sb.onclick = () => this.branchesPopup();
    // the same in the toolbar (IntelliJ's branch widget next to the project), and Commit / Compare
    this.tb = document.getElementById('btn-git');
    this.tb.onclick = () => this.branchesPopup();
    this.tbCommit = document.getElementById('btn-commit');
    this.tbCommit.onclick = () => this.showCommit();
    this.tbCompare = document.getElementById('btn-compare');
    this.tbCompare.onclick = () => this.compareDialog();
    this.diff = new DiffViewer(ide, this);
  }

  // ---------------------------------------------------------------- data
  get(path, params = {}) { return api.get(`api/git/${path}?${q({ repo: this.repo, ...params })}`); }
  post(path, body = {}) { return api.post(`api/git/${path}`, { repo: this.repo, ...body }); }
  /** A repository-relative path as a path of the IDE's folder (null: outside it). */
  ideRel(repo, p) {
    const root = this.ide.project.root;
    const abs = `${repo}/${p}`;
    return abs.startsWith(root + '/') ? abs.slice(root.length + 1) : null;
  }
  repoName(dir = this.repo) { return this.repos.find((r) => r.dir === dir)?.name || basename(dir || ''); }

  async load() {
    try {
      const r = await api.get('api/git/repos');
      this.repos = r.repos;
    } catch { this.repos = []; }
    if (!this.repos.length) { this.repo = null; this.status = null; this.renderWidget(); return; }
    const saved = localGet('git.repo:' + this.ide.project.root);
    if (!this.repos.some((r) => r.dir === this.repo)) this.repo = this.repos.some((r) => r.dir === saved) ? saved : this.repos[0].dir;
    // every repository's changes (file colours), the shown one's status in full
    const map = new Map();
    for (const r of this.repos) {
      try {
        const st = await api.get(`api/git/status?${q({ repo: r.dir })}`);
        if (r.dir === this.repo) this.status = st;
        for (const f of st.files) { const rel = this.ideRel(r.dir, f.path); if (rel != null) map.set(rel, f.kind); }
      } catch (e) { if (r.dir === this.repo) this.status = { error: e.message, files: [] }; }
    }
    const changed = JSON.stringify([...map]) !== JSON.stringify([...this.statusByRel]);
    this.statusByRel = map;
    if (changed) this.ide.tree?.render();
    this.renderWidget();
    if (this.ide.bottom.current === 'git') this.renderCommit();
  }
  setRepo(dir) {
    this.repo = dir;
    localSet('git.repo:' + this.ide.project.root, dir);
    this.load();
  }
  /** The class for a file in the project tree (IntelliJ's colours). */
  cls(rel) { const k = this.statusByRel.get(rel); return k ? ' git-' + k : ''; }

  renderWidget() {
    const st = this.status;
    const none = !this.repo || !st;
    for (const el of [this.sb, this.tb, this.tbCommit, this.tbCompare]) el.hidden = none;
    if (none) return;
    const n = st.files.length;
    this.tbCommit.textContent = n ? `✓ Commit (${n})` : '✓ Commit';
    this.tb.replaceChildren(h('span', {}, h('span', { class: 'git-icon' }, '⎇ '), st.branch || (st.commit ? `${st.commit} (detached)` : '?'),
      st.ahead ? h('span', { class: 'git-ab' }, ` ↑${st.ahead}`) : null, st.behind ? h('span', { class: 'git-ab' }, ` ↓${st.behind}`) : null,
      h('span', { class: 'caret' }, '▾')));
    const name = st.branch || (st.commit ? `${st.commit} (detached)` : '?');
    this.sb.replaceChildren(h('span', {},
      h('span', { class: 'git-icon' }, '⎇'), ' ',
      this.repos.length > 1 ? h('span', { class: 'muted' }, this.repoName() + ': ') : null,
      name,
      st.ahead ? h('span', { class: 'git-ab' }, ` ↑${st.ahead}`) : null,
      st.behind ? h('span', { class: 'git-ab' }, ` ↓${st.behind}`) : null,
      st.operation ? h('span', { class: 'git-op' }, ` ${st.operation.toUpperCase()}`) : null,
    ));
    this.sb.title = `${this.repo}\n${st.upstream ? 'tracking ' + st.upstream : 'no upstream'}${st.files.length ? `\n${st.files.length} changed files` : ''}\nClick: branches and git actions`;
  }

  // ---------------------------------------------------------------- operations
  async run(label, fn) {
    this.ide.toast(`${label}…`);
    try {
      const r = await fn();
      if (r?.output) toast(r.output.split('\n').slice(-3).join(' · ').slice(0, 300), 'info', 6000);
      else this.ide.toast(`${label}: done`);
      await this.load();
      return r;
    } catch (e) {
      toast(`${label}: ${e.message}`, 'error', 9000);
      await this.load();
      return null;
    }
  }
  fetch() { return this.run('Fetch', () => this.post('fetch')); }
  async pull() {
    const how = await this.ide.dialogs.choice(`Update ${this.status?.branch || 'this branch'} from ${this.status?.upstream || 'its upstream'}:`, ['Merge', 'Rebase', 'Fast-forward only', 'Cancel']);
    if (!how || how === 'Cancel') return;
    return this.run('Pull', () => this.post('pull', { how: how === 'Rebase' ? 'rebase' : how === 'Merge' ? 'merge' : 'ff-only' }));
  }
  async push() {
    await this.ide.editors.saveAll?.();
    return this.run('Push', () => this.post('push'));
  }
  async checkout(ref) {
    await this.ide.editors.saveAll?.();
    return this.run(`Checkout ${ref}`, () => this.post('checkout', { ref }));
  }
  async newBranch(base = null) {
    const name = await this.ide.dialogs.prompt('New Branch', `Name of the new branch${base ? ` (from ${base})` : ''}; it is checked out`, '');
    if (!name) return;
    await this.ide.editors.saveAll?.();
    return this.run(`New branch ${name}`, () => this.post('checkout', { create: name, base }));
  }

  // ---------------------------------------------------------------- branches popup
  async branchesPopup() {
    if (!this.repo) return toast('No git repository in this folder');
    let refs;
    try { refs = await this.get('refs'); } catch (e) { return toast(e.message, 'error'); }
    const cur = this.status?.branch;
    const actions = [
      { label: '＋ New Branch…', run: () => this.newBranch() },
      { label: '⇆ Compare…', hint: 'branch base, merge request, any two', run: () => this.compareDialog() },
      { label: '⎘ Worktrees…', run: () => this.worktreesDialog() },
      { label: '⟳ Fetch', run: () => this.fetch() },
      { label: '↓ Update (Pull)…', run: () => this.pull() },
      { label: '↑ Push', run: () => this.push() },
      { label: '✓ Commit…', run: () => this.showCommit() },
      ...(this.repos.length > 1 ? this.repos.filter((r) => r.dir !== this.repo).map((r) => ({ label: `⇢ Repository: ${r.name}`, hint: r.rel, run: () => this.setRepo(r.dir) })) : []),
    ];
    const refMenu = (name, kind, ev) => {
      const items = [
        kind !== 'current' && { label: kind === 'remote' ? `Checkout (track ${name})` : 'Checkout', run: () => this.checkout(name) },
        { label: `New Branch from '${name}'…`, run: () => this.newBranch(name) },
        kind !== 'current' && { label: `Compare with '${cur || 'HEAD'}'`, run: () => this.compare(cur || 'HEAD', name) },
        kind !== 'current' && { label: `Show Changes Since Branching ('${name}' only)`, run: () => this.compare(cur || 'HEAD', name, '...') },
        kind !== 'current' && kind !== 'tag' && cur && { label: `Show Changes of '${cur}' Since It Left '${name}'`, run: () => this.compare(name, WT, '...') },
        { label: 'Show Diff with Working Tree', run: () => this.compare(name, WT) },
        { label: 'Show History', run: () => this.history(name) },
        '-',
        { label: `New Worktree from '${name}'…`, run: () => this.worktreesDialog({ base: name, existing: kind === 'local' && name !== cur ? name : null }) },
        { label: 'Copy Name', run: () => navigator.clipboard.writeText(name) },
      ];
      const r = ev.currentTarget.getBoundingClientRect();
      contextMenu(r.right - 40, r.top, items);
    };
    const all = [
      ...refs.local.map((b) => ({ ...b, kind: b.current ? 'current' : 'local', group: 'Local' })),
      ...refs.remote.map((b) => ({ ...b, kind: 'remote', group: 'Remote' })),
      ...refs.tags.map((b) => ({ ...b, kind: 'tag', group: 'Tags' })),
    ];
    const input = h('input', { placeholder: 'Filter branches, tags or actions…', spellcheck: 'false' });
    const list = h('div', { class: 'dlg-list git-branches' });
    let rows = [], sel = 0;
    const render = () => {
      const f = input.value.toLowerCase();
      list.innerHTML = '';
      rows = [];
      const add = (el, act) => { rows.push({ el, act }); list.append(el); };
      const acts = actions.filter((a) => !f || a.label.toLowerCase().includes(f));
      if (acts.length) list.append(h('div', { class: 'group' }, `Actions · ${this.repoName()}`));
      for (const a of acts) add(h('div', { class: 'row', onclick: () => { this.ide.dialogs.close(); a.run(); } }, h('span', { class: 'label' }, a.label), a.hint ? h('span', { class: 'hint' }, a.hint) : null), () => { this.ide.dialogs.close(); a.run(); });
      let group = null;
      for (const b of all.filter((x) => !f || x.name.toLowerCase().includes(f))) {
        if (b.group !== group) { list.append(h('div', { class: 'group' }, b.group)); group = b.group; }
        const el = h('div', { class: 'row' + (b.kind === 'current' ? ' current' : ''), onclick: (e) => refMenu(b.name, b.kind, e) },
          h('span', { class: 'label' }, b.kind === 'current' ? '● ' : b.kind === 'tag' ? '🏷 ' : '⎇ ', b.name),
          h('span', { class: 'hint' }, `${b.upstream ? '→ ' + b.upstream + ' · ' : ''}${b.commit} · ${ago(b.when)} · ${b.subject.slice(0, 60)}`));
        add(el, () => el.click());
      }
      sel = Math.min(sel, rows.length - 1);
      mark();
    };
    const mark = () => rows.forEach((r, i) => { r.el.classList.toggle('selected', i === sel); if (i === sel) r.el.scrollIntoView({ block: 'nearest' }); });
    input.addEventListener('input', () => { sel = 0; render(); });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { sel = Math.min(rows.length - 1, sel + 1); mark(); e.preventDefault(); }
      else if (e.key === 'ArrowUp') { sel = Math.max(0, sel - 1); mark(); e.preventDefault(); }
      else if (e.key === 'Enter') { rows[sel]?.act(); e.preventDefault(); }
      else if (e.key === 'Escape') { this.ide.dialogs.close(); e.preventDefault(); }
    });
    const dlg = h('div', { class: 'dialog git-dialog' },
      h('div', { class: 'dlg-head' }, h('span', { class: 'title' }, `Git: ${this.repoName()} — ${cur || this.status?.commit || ''}`)),
      h('div', { class: 'dlg-input' }, input), list,
      h('div', { class: 'dlg-foot' }, h('span', {}, 'Click a branch or tag for its actions · Esc close')));
    this.ide.dialogs.open(dlg);
    input.focus();
    render();
  }

  // ---------------------------------------------------------------- commit tool window
  showCommit() { this.ide.bottom.show('git'); this.renderCommit(); }
  renderCommit() {
    const view = this.ide.bottom.views.git;
    const st = this.status;
    if (!this.repo) { view.replaceChildren(h('div', { class: 'empty' }, 'No git repository in this folder.')); return; }
    const keep = view.querySelector('textarea.git-msg');
    const msg = keep ? keep.value : localGet('git.msg:' + this.repo, '');
    const checked = this.checked || (this.checked = new Set());
    const files = st?.files || [];
    // new files are not checked by default (as IntelliJ: "unversioned files"), the rest is
    for (const f of files) if (!this.seen?.has(f.path) && f.kind !== 'untracked') checked.add(f.path);
    this.seen = new Set(files.map((f) => f.path));
    for (const p of [...checked]) if (!this.seen.has(p)) checked.delete(p);

    const repoSel = this.repos.length > 1
      ? h('select', { class: 'git-repo', onchange: (e) => this.setRepo(e.target.value) }, ...this.repos.map((r) => h('option', { value: r.dir, selected: r.dir === this.repo ? true : null }, `${r.name}${r.rel !== '.' ? ' (' + r.rel + ')' : ''}`)))
      : h('span', { class: 'muted' }, this.repoName());
    const btn = (label, title, run) => h('button', { title, onclick: run }, label);
    const head = h('div', { class: 'rv-head git-head' },
      repoSel,
      h('span', { class: 'git-branch', title: 'Branches (click)', onclick: () => this.branchesPopup() }, '⎇ ', st?.branch || st?.commit || '?', st?.ahead ? ` ↑${st.ahead}` : '', st?.behind ? ` ↓${st.behind}` : ''),
      st?.operation ? h('span', { class: 'git-op' }, `${st.operation} in progress`) : null,
      h('span', { class: 'spacer' }),
      btn('⟳', 'Refresh', () => this.load()),
      btn('Fetch', 'git fetch --all --prune', () => this.fetch()),
      btn('Pull…', 'Update from the upstream', () => this.pull()),
      btn('Push', 'Push the current branch', () => this.push()),
      btn('Compare…', 'Compare branches, tags, commits', () => this.compareDialog()),
      btn('History', 'History of the current branch', () => this.history(st?.branch || 'HEAD')),
      btn('Worktrees…', 'List, open and create worktrees', () => this.worktreesDialog()),
    );
    const groups = [
      ['Changes', files.filter((f) => f.kind !== 'untracked')],
      ['Unversioned Files', files.filter((f) => f.kind === 'untracked')],
    ];
    const list = h('div', { class: 'git-files', tabindex: '0' });
    for (const [title, fs] of groups) {
      if (!fs.length) continue;
      const all = fs.every((f) => checked.has(f.path));
      list.append(h('div', { class: 'git-group' },
        h('input', { type: 'checkbox', checked: all ? true : null, onchange: (e) => { for (const f of fs) e.target.checked ? checked.add(f.path) : checked.delete(f.path); this.renderCommit(); } }),
        ` ${title} `, h('span', { class: 'muted' }, `${fs.length} file${fs.length > 1 ? 's' : ''}`)));
      for (const f of fs) list.append(this.fileRow(f, {
        check: h('input', { type: 'checkbox', checked: checked.has(f.path) ? true : null, onclick: (e) => e.stopPropagation(), onchange: (e) => { e.target.checked ? checked.add(f.path) : checked.delete(f.path); count.textContent = countText(); } }),
        open: () => this.compareFiles({ repo: this.repo, a: 'HEAD', b: WT, files: files.map((x) => ({ ...x, code: x.kind === 'untracked' ? '?' : null })) }, files.indexOf(f)),
        target: { path: f.path, rel: this.ideRel(this.repo, f.path), kind: f.kind,
          diff: () => this.compareFiles({ repo: this.repo, a: 'HEAD', b: WT, files }, files.indexOf(f)),
          history: () => this.history(st?.branch || 'HEAD', f.path), rollback: f.kind !== 'untracked' ? () => this.rollback([f.path]) : null },
      }));
    }
    if (!files.length) list.append(h('div', { class: 'empty' }, st?.error ? st.error : 'No changes.'));
    const textarea = h('textarea', { class: 'git-msg', placeholder: 'Commit message', spellcheck: 'true' });
    textarea.value = msg;
    textarea.addEventListener('input', () => localSet('git.msg:' + this.repo, textarea.value));
    textarea.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); this.commit(false); } });
    const amend = h('input', { type: 'checkbox', class: 'git-amend' });
    const countText = () => `${[...checked].length} of ${files.length} selected`;
    const count = h('span', { class: 'muted' }, countText());
    const side = h('div', { class: 'git-commit' },
      textarea,
      h('div', { class: 'git-commit-bar' },
        h('label', { title: 'Replace the last commit (git commit --amend)' }, amend, ' Amend'),
        count, h('span', { class: 'spacer' }),
        h('button', { title: 'Roll back the selected tracked files', onclick: () => this.rollback([...checked].filter((p) => files.find((f) => f.path === p)?.kind !== 'untracked')) }, 'Rollback…'),
        h('button', { class: 'primary', title: `Commit the selected files (${isMac ? '⌘' : 'Ctrl+'}⏎)`, onclick: () => this.commit(false) }, 'Commit'),
        h('button', { title: 'Commit, then push', onclick: () => this.commit(true) }, 'Commit and Push')));
    this.amendBox = amend;
    const body = h('div', { class: 'git-commit-view' }, list, side);
    view.replaceChildren(h('div', { class: 'rv' }, head, body));
  }
  fileRow(f, { check = null, open, target, extra = null, selected = false }) {
    const rel = f.path;
    return this.ide.ctx.bind(h('div', { class: `git-file git-${f.kind}${selected ? ' selected' : ''}`, title: `${f.kind}${f.from ? ' from ' + f.from : ''}: ${rel}`, onclick: open, oncontextmenu: (e) => this.ide.openMenu(e, 'change', target) },
      check,
      h('span', { class: 'git-letter' }, KIND_LETTER[f.kind] || '·'),
      h('span', { class: 'ficon ' + fileIconClass(basename(rel)) }),
      h('span', { class: 'git-name' }, basename(rel)),
      h('span', { class: 'muted git-dir' }, dirname(rel) + (f.from ? `  ← ${f.from}` : '')),
      f.binary ? h('span', { class: 'muted' }, 'binary') : f.added != null ? h('span', { class: 'git-stat' }, h('span', { class: 'add' }, `+${f.added}`), ' ', h('span', { class: 'del' }, `−${f.deleted}`)) : null,
      extra), 'change', target);
  }
  async commit(andPush) {
    const view = this.ide.bottom.views.git;
    const message = view.querySelector('textarea.git-msg')?.value || '';
    const paths = [...(this.checked || [])];
    const amend = !!this.amendBox?.checked;
    if (!paths.length && !amend) return toast('Select the files to commit', 'warn');
    if (!message.trim() && !amend) return toast('Write a commit message', 'warn');
    await this.ide.editors.saveAll?.();
    const r = await this.run(amend ? 'Amend commit' : 'Commit', () => this.post('commit', { message, paths, amend }));
    if (!r) return;
    localSet('git.msg:' + this.repo, '');
    const ta = view.querySelector('textarea.git-msg');
    if (ta) ta.value = '';
    toast(`Committed ${r.commit}`, 'info');
    if (andPush) await this.push();
  }
  /** The Commit panel: files of the repository shown (`paths` relative to it). */
  rollback(paths) {
    return this.rollbackFiles(paths.map((p) => ({ repo: this.repo, path: p, kind: this.status?.files.find((f) => f.path === p)?.kind })));
  }
  /**
   * Files of the IDE's folder (`rels`, from the project tree or the editor): those with git
   * changes go back to the last commit; those with only unsaved edits in an editor lose them.
   * Files git does not track are not touched.
   */
  rollbackRel(rels) {
    const items = [];
    for (const rel of rels) {
      const r = this.repoOfRel(rel);
      const kind = this.statusByRel.get(rel);
      const tab = this.ide.editors.tabs.find((t) => t.rel === rel);
      const dirty = !!tab && this.ide.editors.isDirty(tab);
      if (r && kind && kind !== 'untracked') items.push({ repo: r.repo, path: r.path, kind, rel });
      else if (dirty) items.push({ rel, kind: 'unsaved' });
    }
    if (!items.length) return toast('Nothing to roll back: no changes under version control', 'warn');
    return this.rollbackFiles(items);
  }
  /** Changed files of the IDE's folder under `dir` that git can roll back. */
  changedUnder(dir) {
    const out = [];
    for (const [rel, kind] of this.statusByRel) if (kind !== 'untracked' && (!dir || rel.startsWith(dir + '/'))) out.push(rel);
    for (const t of this.ide.editors.tabs) if (t.rel != null && this.ide.editors.isDirty(t) && (!dir || t.rel.startsWith(dir + '/')) && !out.includes(t.rel)) out.push(t.rel);
    return out;
  }
  /** A changed file of the IDE's folder: its change against the last commit. */
  diffOfRel(rel) {
    const r = this.repoOfRel(rel);
    if (!r) return toast('Not in a git repository');
    const kind = this.statusByRel.get(rel) || 'modified';
    this.compareFiles({ repo: r.repo, a: 'HEAD', b: WT, files: [{ path: r.path, kind }], title: `${basename(rel)}: HEAD ↔ working tree` }, 0);
  }
  /** Whether a file of the IDE's folder has something to roll back. */
  canRollback(rel) {
    const k = this.statusByRel.get(rel);
    if (k && k !== 'untracked') return true;
    const tab = this.ide.editors.tabs.find((t) => t.rel === rel);
    return !!tab && this.ide.editors.isDirty(tab);
  }
  async rollbackFiles(items) {
    items = items.filter((x) => x.kind !== 'untracked');
    if (!items.length) return toast('Select files under version control to roll back', 'warn');
    const added = items.filter((x) => x.kind === 'added');
    const name = (x) => x.rel ?? x.path;
    const msg = `Roll back ${items.length} file${items.length > 1 ? 's' : ''} to the last commit? Their changes are lost, unsaved edits in the editor too.`
      + (added.length ? `\n${added.length} added file${added.length > 1 ? 's are' : ' is'} deleted (not in the last commit).` : '')
      + `\n\n${items.slice(0, 8).map((x) => `${name(x)}${x.kind === 'unsaved' ? '  (unsaved edits)' : x.kind === 'added' ? '  (added)' : ''}`).join('\n')}${items.length > 8 ? '\n…' : ''}`;
    if (!(await this.ide.dialogs.confirm(msg, 'Rollback'))) return;
    const byRepo = new Map();
    for (const x of items) if (x.repo) byRepo.set(x.repo, [...(byRepo.get(x.repo) || []), x.path]);
    let ok = true;
    for (const [repo, paths] of byRepo) {
      try { await api.post('api/git/rollback', { repo, paths }); } catch (e) { ok = false; toast(`Rollback: ${e.message}`, 'error', 9000); }
    }
    // the editors: back to the file on disk (closed when it is gone)
    for (const x of items) {
      const rel = x.rel ?? this.ideRel(x.repo, x.path);
      if (rel != null) await this.ide.editors.revertToDisk(rel);
    }
    await this.load();
    if (ok) this.ide.toast(`Rolled back ${items.length} file${items.length > 1 ? 's' : ''}`);
  }

  // ---------------------------------------------------------------- compare
  /** Revisions to offer: branches, tags, recent commits. */
  async revisions() {
    const [refs, log] = await Promise.all([this.get('refs'), this.get('log', { rev: 'HEAD', limit: 60 }).catch(() => [])]);
    return [
      ...refs.local.map((b) => ({ value: b.name, label: `${b.name}  (local branch${b.current ? ', current' : ''})` })),
      ...refs.remote.map((b) => ({ value: b.name, label: `${b.name}  (remote branch)` })),
      ...refs.tags.map((b) => ({ value: b.name, label: `${b.name}  (tag)` })),
      ...log.map((c) => ({ value: c.short, label: `${c.short}  ${c.subject.slice(0, 70)} — ${c.author}, ${ago(c.when)}` })),
    ];
  }
  async compareDialog({ a = null, b = null } = {}) {
    if (!this.repo) return toast('No git repository in this folder');
    let revs;
    try { revs = await this.revisions(); } catch (e) { return toast(e.message, 'error'); }
    const id = 'git-revs-' + Math.random().toString(36).slice(2);
    const dl = h('datalist', { id }, h('option', { value: WT }, 'Working tree (with uncommitted changes)'), ...revs.map((r) => h('option', { value: r.value }, r.label)));
    const cur = this.status?.branch || 'HEAD';
    const A = h('input', { list: id, value: a || cur, spellcheck: 'false' });
    const B = h('input', { list: id, value: b || WT, spellcheck: 'false' });
    const mode = h('select', {}, h('option', { value: '..' }, 'Direct: everything that differs (A ↔ B)'), h('option', { value: '...' }, 'Since branching: only what B changed since it left A (A...B)'));
    const swap = h('button', { class: 'secondary', title: 'Swap', onclick: () => { const t = A.value; A.value = B.value; B.value = t; } }, '⇅');
    const branchPart = this.status?.branch ? this.branchSection(() => this.ide.dialogs.close()) : null;
    return new Promise((resolve) => {
      const go = () => { const a1 = A.value.trim(), b1 = B.value.trim(); if (!a1 || !b1) return; this.ide.dialogs.close(); resolve(this.compare(a1, b1, mode.value)); };
      for (const i of [A, B]) i.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); if (e.key === 'Escape') this.ide.dialogs.close(); });
      const dlg = h('div', { class: 'dialog small git-compare-dlg' },
        h('div', { class: 'dlg-head' }, h('span', { class: 'title' }, `Compare — ${this.repoName()}`)),
        h('div', { class: 'dlg-body' },
          branchPart || '',
          branchPart ? h('div', { class: 'git-cmp-sep' }, 'or any two revisions') : '',
          h('label', {}, 'A (base): a branch, tag, commit or HEAD~n'), A,
          h('div', { style: { display: 'flex', justifyContent: 'center', margin: '4px 0' } }, swap),
          h('label', {}, `B: the same, or ${WT} (your working tree)`), B,
          h('label', { style: { marginTop: '10px' } }, 'Show'), mode, dl),
        h('div', { class: 'dlg-foot' }, h('span', { class: 'spacer' }), h('button', { class: 'secondary', onclick: () => this.ide.dialogs.close() }, 'Cancel'), h('button', { class: 'primary', onclick: go }, 'Compare')));
      this.ide.dialogs.open(dlg, () => resolve(null));
      A.focus(); A.select();
    });
  }
  /**
   * The current branch against where it came from: the branch it was made from (found by the
   * server: its reflog, else the nearest; another can be picked), compared since it branched
   * (all of this branch's changes: what a review shows) or with that branch as it is now; and
   * its open merge / pull request (GitLab, GitHub), compared as the MR shows it.
   */
  branchSection(close) {
    const cur = this.status.branch;
    const box = h('div', { class: 'git-cmp-branch' }, h('div', { class: 'dim' }, `Looking for where ${cur} came from…`));
    const mrBox = h('div', { class: 'git-cmp-mr' }, h('div', { class: 'dim' }, 'Looking for its merge request…'));
    const go = (fn) => () => { close(); fn(); };
    const row = (label, hint, run) => h('button', { class: 'git-cmp-btn', title: hint, onclick: go(run) }, label);
    const draw = (r) => {
      box.innerHTML = '';
      if (!r.base) {
        box.append(h('div', { class: 'dim' }, `${cur}: no branch found it was made from.`));
        return;
      }
      const b = r.base;
      const pick = h('select', { title: 'the branch it was made from (pick another if this is not it)', onchange: () => load(pick.value) },
        ...[...new Set([b.name, ...r.candidates])].map((n) => h('option', { value: n, selected: n === b.name ? true : null }, n)));
      const why = { reflog: 'its reflog says so', nearest: 'the nearest branch', chosen: 'chosen' }[r.how] || '';
      box.append(...[
        h('div', { class: 'git-cmp-head' }, h('b', {}, `⎇ ${cur}`), ' branched from ', pick,
          h('span', { class: 'dim' }, ` at ${b.short} (${why})`)),
        h('div', { class: 'dim git-cmp-facts' }, `${b.ours} commit${b.ours === 1 ? '' : 's'} on ${cur} since; ${b.name} moved on by ${b.moved}${b.twin && b.twin.ahead !== b.moved ? `, ${b.twin.name} by ${b.twin.ahead}` : ''}.`),
        row(`Changes on ${cur} since it left ${b.name}`, `everything this branch changed since ${b.short} (its merge base with ${b.name}), with your uncommitted changes: what a review shows`, () => this.compare(b.name, WT, '...')),
        row(`${b.name} as it is now ↔ ${cur}`, `${b.name} now against your working tree: also what ${b.name} got since (shown as the other way round)`, () => this.compare(b.name, WT, '..')),
        b.twin && b.twin.ahead !== b.moved ? row(`${b.twin.name} as it is now ↔ ${cur}`, `${b.twin.name} now against your working tree`, () => this.compare(b.twin.name, WT, '..')) : null,
      ].filter(Boolean));
    };
    const load = (base = null) => this.get('branch-base', base ? { base } : {}).then(draw).catch((e) => { box.innerHTML = ''; box.append(h('div', { class: 'dim' }, e.message)); });
    load();
    // the merge request
    const drawMr = (r) => {
      mrBox.innerHTML = '';
      const m = r.mr;
      if (!m) { mrBox.append(h('div', { class: 'dim' }, `Merge request: ${r.why || 'none'}`)); return; }
      const name = m.kind === 'MR' ? 'merge request' : 'pull request';
      const compareIt = async () => {
        let t = m.targetRef;
        if (!t) {
          await this.fetch();
          const again = await this.get('merge-request').catch(() => null);
          t = again?.mr?.targetRef;
          if (!t) return toast(`${m.remote}/${m.target} is not there after fetching`, 'error');
          m.sourceRef = again.mr.sourceRef;
        }
        this.compare(t, m.sourceRef || 'HEAD', '...');
      };
      mrBox.append(...[
        h('div', { class: 'git-cmp-head' }, h('b', {}, `${m.kind} ${m.id}`), ' ', m.draft ? h('span', { class: 'dim' }, 'Draft · ') : '', m.title,
          h('span', { class: 'dim' }, `  ${m.source} → ${m.target}${m.author ? ` · ${m.author}` : ''}`)),
        h('div', { class: 'git-cmp-mrrow' },
          row(`Compare as the ${name} shows it`, `${m.remote}/${m.target} ... ${m.sourceRef || 'HEAD'}: what ${m.source} changed since it left ${m.target}${m.sourceRef ? ' (as pushed; your unpushed commits are not in it)' : ''}${m.targetRef ? '' : '. Fetches first.'}`, compareIt),
          h('a', { class: 'git-cmp-link', href: m.url, target: '_blank', rel: 'noopener', title: m.url }, `Open ${m.id} ↗`)),
        r.why ? h('div', { class: 'dim' }, r.why) : null].filter(Boolean));
    };
    this.get('merge-request').then(drawMr).catch((e) => drawMr({ mr: null, why: e.message }));
    return h('div', {}, box, mrBox);
  }

  /** The files that differ between a and b → the Compare tool window, then the diffs. */
  async compare(a, b = WT, mode = '..') {
    const repo = this.repo;
    let r;
    try { r = await this.get('changes', { a, b, mode }); } catch (e) { return toast(e.message, 'error', 8000); }
    this.compareState = { repo, a: mode === '...' && r.base ? r.base : a, b, mode, files: r.files, index: 0, title: `${revLabel(a)} ${mode === '...' ? '…' : '↔'} ${revLabel(b)}`, labelA: mode === '...' ? `merge base of ${revLabel(a)} and ${revLabel(b)}` : revLabel(a), labelB: revLabel(b) };
    this.renderCompare();
    if (!r.files.length) toast('No differences');
  }
  /** Shows a list of files as a comparison (from Commit, from a commit) and opens one. */
  compareFiles({ repo, a, b, files, title = null }, index = 0) {
    this.compareState = { repo, a, b, mode: '..', files, index, title: title || `${revLabel(a)} ↔ ${revLabel(b)}`, labelA: revLabel(a), labelB: revLabel(b) };
    this.diff.open(index);
  }
  renderCompare() {
    const cs = this.compareState;
    if (!cs) return;
    const view = this.ide.bottom.views.compare;
    const tot = cs.files.reduce((s, f) => [s[0] + (f.added || 0), s[1] + (f.deleted || 0)], [0, 0]);
    const head = h('div', { class: 'rv-head git-head' },
      cs.kind === 'files' ? h('span', { html: `<b>${esc(cs.title)}</b> <span class="muted">${esc(cs.labelA)} ↔ ${esc(cs.labelB)}</span>` }) : h('span', { html: `<b>${esc(cs.title)}</b> — ${cs.files.length} file${cs.files.length === 1 ? '' : 's'} <span class="git-stat"><span class="add">+${tot[0]}</span> <span class="del">−${tot[1]}</span></span>${this.repos.length > 1 ? ` <span class="muted">in ${esc(this.repoName(cs.repo))}</span>` : ''}` }),
      h('span', { class: 'spacer' }),
      cs.fixed ? null : cs.kind === 'files'
        ? (cs.swap ? h('button', { title: 'Swap the sides', onclick: () => cs.swap() }, '⇄ Swap') : null)
        : h('button', { title: 'Swap the sides', onclick: () => cs.b !== WT && this.compare(cs.b, cs.a, cs.mode) }, '⇄ Swap'),
      cs.kind === 'files' || cs.fixed ? null : h('button', { onclick: () => this.compareDialog({ a: cs.a, b: cs.b }) }, 'Change…'));
    const list = h('div', { class: 'git-files', tabindex: '0' });
    // grouped by folder, as IntelliJ's changes tree
    let dir = null;
    cs.files.forEach((f, i) => {
      const d = dirname(f.path);
      if (d !== dir) { list.append(h('div', { class: 'git-group dir' }, '▾ ', d || '/')); dir = d; }
      const row = this.fileRow(f, { selected: i === cs.index && this.diff.isOpen(), open: () => this.diff.open(i), target: { path: f.path, rel: this.ideRel(cs.repo, f.path), kind: f.kind,
        diff: () => this.diff.open(i), here: this.hereOf(cs, f), history: cs.kind !== 'files' ? () => this.history(cs.b === WT ? 'HEAD' : cs.b, f.path) : null } });
      row.dataset.i = i;
      list.append(row);
    });
    list.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); const n = Math.max(0, Math.min(cs.files.length - 1, cs.index + (e.key === 'ArrowDown' ? 1 : -1))); cs.index = n; this.diff.open(n, { focusList: true }); }
      else if (e.key === 'Enter') { e.preventDefault(); this.diff.open(cs.index); }
    });
    if (!cs.files.length) list.append(h('div', { class: 'empty' }, 'No differences.'));
    view.replaceChildren(h('div', { class: 'rv' }, head, list));
    this.shownCompare = cs;
    this.ide.bottom.show('compare');
  }
  /** For a comparison whose files may not be in the checkout (a merge request's): asks that first. */
  hereOf(cs, f) { return cs.here ? () => cs.here(this.ideRel(cs.repo, f.path)) : null; }
  /** The file in view, selected in the Compare list without redrawing it (it keeps its scroll). */
  markCompare() {
    const cs = this.compareState;
    if (!cs) return;
    if (this.shownCompare !== cs || !this.ide.bottom.views.compare.querySelector('.git-files')) return this.renderCompare();
    if (this.ide.bottom.current !== 'compare') this.ide.bottom.show('compare');
    const open = this.diff.isOpen();
    for (const r of this.ide.bottom.views.compare.querySelectorAll('.git-file')) {
      const on = open && Number(r.dataset.i) === cs.index;
      r.classList.toggle('selected', on);
      if (on) r.scrollIntoView({ block: 'nearest' });
    }
  }

  // ---------------------------------------------------------------- files and the clipboard (no git)
  /** A file's text as the IDE has it: an open editor's (unsaved edits too), else from disk. */
  async textOf(rel) {
    const tab = this.ide.editors.tabs.find((t) => t.rel === rel);
    if (tab?.model) return { text: tab.model.getValue() };
    const r = await api.read(rel);
    return r.binary ? { text: null, binary: true } : { text: r.text };
  }
  /** Two files of the folder, side by side (IntelliJ: Compare Files, ⌘D on two files). */
  compareTwoFiles(a, b, tab = null) {
    const cs = this.compareState = {
      kind: 'files', own: true, tab, repo: this.ide.project.root, files: [{ path: b, kind: 'modified' }], index: 0,
      title: `${basename(a)} ↔ ${basename(b)}`, labelA: a, labelB: b,
      load: async () => Promise.all([this.textOf(a), this.textOf(b)]),
      swap: () => this.compareTwoFiles(b, a, cs.tab), // in the same tab
    };
    if (tab) tab.cs = cs;
    this.diff.open(0);
  }
  /** A file (its text in the editor, unsaved edits too) against the clipboard. */
  async compareWithClipboard(rel) {
    let clip;
    try { clip = await navigator.clipboard.readText(); } catch { clip = null; }
    if (clip == null) clip = await this.pasteDialog();
    if (clip == null) return;
    this.compareState = {
      kind: 'files', own: true, repo: this.ide.project.root, files: [{ path: rel, kind: 'modified' }], index: 0,
      title: `${basename(rel)} ↔ clipboard`, labelA: rel, labelB: 'Clipboard',
      load: async () => [await this.textOf(rel), { text: clip }],
    };
    this.diff.open(0);
  }
  /** Where the browser does not let the page read the clipboard: paste it here. */
  pasteDialog() {
    return new Promise((resolve) => {
      const ta = h('textarea', { class: 'git-paste', spellcheck: 'false', placeholder: `Paste here (${isMac ? '⌘' : 'Ctrl+'}V)` });
      let done = false;
      const finish = (v) => { if (done) return; done = true; this.ide.dialogs.close(); resolve(v); };
      const dlg = h('div', { class: 'dialog small' },
        h('div', { class: 'dlg-head' }, h('span', { class: 'title' }, 'Compare with Clipboard')),
        h('div', { class: 'dlg-body' }, h('label', {}, 'The browser does not let the page read the clipboard: paste it below.'), ta),
        h('div', { class: 'dlg-foot' }, h('span', { class: 'spacer' }), h('button', { class: 'secondary', onclick: () => finish(null) }, 'Cancel'), h('button', { class: 'primary', onclick: () => finish(ta.value) }, 'Compare')));
      this.ide.dialogs.open(dlg, () => { if (!done) { done = true; resolve(null); } });
      ta.focus();
    });
  }
  /** One file: pick the other file to compare it with (IntelliJ: Compare With…). */
  async compareFileWithPicked(rel) {
    const all = await this.ide.dialogs.fileList();
    this.ide.dialogs.listPopup({
      tabs: [{ id: 'files', title: `Compare ${basename(rel)} with…`, search: async (s) => {
        const ql = s.toLowerCase();
        return all.filter((p) => p !== rel && (!ql || p.toLowerCase().includes(ql))).slice(0, 200)
          .map((p) => ({ icon: h('span', { class: 'ico ' + fileIconClass(basename(p)) }), label: esc(basename(p)), hint: esc(dirname(p)), run: () => this.compareTwoFiles(rel, p) }));
      } }],
      placeholder: 'File name or path',
    });
  }

  // ---------------------------------------------------------------- history
  async history(rev = 'HEAD', file = null) {
    const repo = this.repo;
    let commits;
    try { commits = await this.get('log', { rev, limit: 200, file }); } catch (e) { return toast(e.message, 'error'); }
    const view = this.ide.bottom.views.compare;
    const head = h('div', { class: 'rv-head git-head' }, h('span', { html: `History of <b>${esc(file || rev)}</b>${file ? ` on ${esc(rev)}` : ''} — ${commits.length} commits` }), h('span', { class: 'spacer' }),
      h('button', { onclick: () => this.compareDialog() }, 'Compare…'));
    const list = h('div', { class: 'git-log', tabindex: '0' });
    for (const c of commits) {
      const target = { repo, commit: c, file };
      list.append(this.ide.ctx.bind(h('div', { class: 'git-commit-row', title: `${c.hash}\n${c.author}\n${new Date(c.when).toLocaleString()}`, onclick: () => this.showCommitChanges(repo, c, file),
        oncontextmenu: (e) => this.ide.openMenu(e, 'commit', target) },
        h('span', { class: 'git-hash' }, c.short),
        h('span', { class: 'git-subject' }, c.subject),
        ...c.refs.filter(Boolean).slice(0, 3).map((r) => h('span', { class: 'git-ref' }, r.replace('HEAD -> ', '● '))),
        h('span', { class: 'spacer' }),
        h('span', { class: 'muted' }, `${c.author} · ${ago(c.when)}`)), 'commit', target));
    }
    if (!commits.length) list.append(h('div', { class: 'empty' }, 'No commits.'));
    view.replaceChildren(h('div', { class: 'rv' }, head, list));
    this.ide.bottom.show('compare');
  }
  compareWithTree(rev) { return this.compare(rev, WT); }
  async showCommitChanges(repo, c, file = null) {
    let info;
    try { info = await api.get(`api/git/commit?${q({ repo, rev: c.hash })}`); } catch (e) { return toast(e.message, 'error'); }
    if (!info.parents.length) return toast('The first commit: nothing to compare it with');
    const files = info.files.files;
    const idx = Math.max(0, file ? files.findIndex((f) => f.path === file) : 0);
    this.compareState = { repo, a: info.parents[0], b: info.hash, mode: '..', files, index: idx, title: `${c.short} ${c.subject}`, labelA: `${c.short}^ (parent)`, labelB: c.short };
    this.renderCompare();
    if (files.length) this.diff.open(idx);
  }

  /** The repository holding a file of the IDE's folder, and the file's path in it. */
  repoOfRel(rel) {
    const abs = `${this.ide.project.root}/${rel}`;
    const r = this.repos.filter((x) => abs.startsWith(x.dir + '/')).sort((a, b) => b.dir.length - a.dir.length)[0];
    return r ? { repo: r.dir, path: abs.slice(r.dir.length + 1) } : null;
  }
  historyOfFile(rel) {
    const r = this.repoOfRel(rel);
    if (!r) return toast('Not in a git repository');
    if (r.repo !== this.repo) this.setRepo(r.repo);
    this.repo = r.repo;
    return this.history('HEAD', r.path);
  }
  /** The current file against a branch, tag or commit (IntelliJ: Compare with Branch). */
  async compareFileWith(rel) {
    const r = this.repoOfRel(rel);
    if (!r) return toast('Not in a git repository');
    if (r.repo !== this.repo) { this.repo = r.repo; await this.load(); }
    let revs;
    try { revs = await this.revisions(); } catch (e) { return toast(e.message, 'error'); }
    this.ide.dialogs.listPopup({
      tabs: [{ id: 'revs', title: `Compare ${basename(rel)} with…`, search: async (s) => revs.filter((x) => !s || x.label.toLowerCase().includes(s.toLowerCase())).slice(0, 200).map((x) => ({ label: esc(x.label), run: () => this.compareFiles({ repo: r.repo, a: x.value, b: WT, files: [{ path: r.path, kind: 'modified' }], title: `${basename(rel)}: ${x.value} ↔ working tree` }, 0) })) }],
      placeholder: 'Branch, tag or commit',
    });
  }

  // ---------------------------------------------------------------- worktrees
  async worktreesDialog({ base = null, existing = null } = {}) {
    if (!this.repo) return toast('No git repository in this folder');
    const repo = this.repo;
    let wt, refs, atf = null;
    try {
      [wt, refs] = await Promise.all([this.get('worktrees'), this.get('refs')]);
    } catch (e) { return toast(e.message, 'error'); }
    // inside atf-web, in a folder of an ATF project with open plans: ATF task directories too
    try { atf = (await this.ide.host?.atfContext?.(window, wt.main)) || null; } catch { atf = null; }
    const host = this.ide.host;
    const openDir = async (dir) => {
      if (host?.openFolder) { this.ide.dialogs.close(); return host.openFolder(window, dir); }
      if (!this.ide.project.fixedRoot && (await this.ide.dialogs.confirm(`Open ${dir} in this window?`, 'Open'))) { await api.openProject(dir); location.reload(); }
      else navigator.clipboard?.writeText(dir).then(() => toast('Path copied: ' + dir));
    };
    const cur = this.status?.branch || 'HEAD';
    const listEl = h('div', { class: 'git-wt-list' }, ...wt.worktrees.map((w) => h('div', { class: 'git-wt' + (w.dir === this.ide.project.root || this.ide.project.root.startsWith(w.dir + '/') ? ' current' : '') },
      h('span', { class: 'git-wt-branch' }, w.branch ? '⎇ ' + w.branch : `${w.head} (detached)`),
      h('span', { class: 'muted git-wt-dir', title: w.dir }, w.dir),
      w.main ? h('span', { class: 'git-ref' }, 'main') : null,
      atf?.dirs?.[w.dir] ? h('span', { class: 'git-ref atf' }, atf.dirs[w.dir]) : null,
      h('span', { class: 'spacer' }),
      h('button', { class: 'secondary', onclick: () => openDir(w.dir) }, host?.openFolder ? 'Open in IDE' : 'Open'),
      !w.main ? h('button', { class: 'secondary', title: 'git worktree remove (refused when it has changes)', onclick: async () => {
        if (!(await this.ide.dialogs.confirm(`Remove the worktree ${w.dir}?\nIts branch ${w.branch || ''} stays. git refuses if it has uncommitted changes.`, 'Remove'))) return;
        const r = await this.run('Remove worktree', () => this.post('worktree/remove', { dir: w.dir }));
        if (r) this.worktreesDialog();
      } }, 'Remove') : null)));

    // ---- the form for a new one
    const branchNames = refs.local.map((b) => b.name);
    const kindPlain = h('input', { type: 'radio', name: 'wtkind', value: 'plain', checked: true });
    const kindAtf = h('input', { type: 'radio', name: 'wtkind', value: 'atf', disabled: atf?.plans?.length ? null : true });
    const newBr = h('input', { type: 'radio', name: 'wtbr', value: 'new', checked: existing ? null : true });
    const oldBr = h('input', { type: 'radio', name: 'wtbr', value: 'old', checked: existing ? true : null });
    const brName = h('input', { spellcheck: 'false', placeholder: 'feature/my-change', value: existing ? '' : '' });
    const brOld = h('select', {}, ...branchNames.map((n) => h('option', { value: n, selected: n === existing ? true : null }, n)));
    const baseIn = h('input', { spellcheck: 'false', value: base || cur, list: 'git-wt-revs' });
    const dl = h('datalist', { id: 'git-wt-revs' }, ...[...refs.local, ...refs.remote, ...refs.tags].map((b) => h('option', { value: b.name })));
    const parent = dirname(wt.main);
    const dirIn = h('input', { spellcheck: 'false' });
    let dirTouched = false;
    dirIn.addEventListener('input', () => (dirTouched = true));
    const planSel = h('select', {}, ...(atf?.plans || []).map((p) => h('option', { value: p.key }, `${p.title}`)));
    const taskSel = h('select', {});
    const taskTitle = h('input', { spellcheck: 'true', placeholder: 'What the new task is about' });
    const fillTasks = () => {
      const p = (atf?.plans || []).find((x) => x.key === planSel.value);
      taskSel.replaceChildren(h('option', { value: '' }, '＋ A new task…'), ...(p?.tasks || []).map((t) => h('option', { value: t.id, disabled: t.dir ? true : null }, `${t.id} · ${t.title}${t.dir ? ' (has a directory)' : ''} — ${t.status}`)));
      sync();
    };
    planSel.onchange = fillTasks;
    const plainBox = h('div', { class: 'git-wt-sub' }, h('label', {}, 'Folder'), dirIn);
    const atfBox = h('div', { class: 'git-wt-sub' },
      h('label', {}, 'Plan'), planSel,
      h('label', {}, 'Task'), taskSel,
      h('div', { class: 'git-wt-newtask' }, h('label', {}, 'Title of the new task'), taskTitle),
      h('div', { class: 'muted small' }, 'ATF makes the task directory in the project folder, a worktree of this repository on the branch (default: atf/<plan>/<task>), and records it on the task: agents for the task start there.'));
    const brBox = h('div', {}, h('label', { class: 'git-radio' }, newBr, ' New branch '), brName, h('label', { class: 'git-radio' }, oldBr, ' Existing branch '), brOld);
    const sync = () => {
      const isAtf = kindAtf.checked;
      plainBox.hidden = isAtf;
      atfBox.hidden = !isAtf;
      atfBox.querySelector('.git-wt-newtask').hidden = !!taskSel.value;
      brName.disabled = !newBr.checked; brOld.disabled = !oldBr.checked; baseIn.disabled = !newBr.checked;
      brName.placeholder = isAtf ? 'optional: ATF names it atf/<plan>/<task>' : 'feature/my-change';
      if (!dirTouched) {
        const b = newBr.checked ? brName.value.trim() : brOld.value;
        dirIn.value = `${parent}/${basename(wt.main)}-${slug(b || 'worktree')}`;
      }
    };
    for (const el of [kindPlain, kindAtf, newBr, oldBr, brOld, taskSel]) el.addEventListener('change', sync);
    brName.addEventListener('input', sync);
    fillTasks();
    const create = async () => {
      const newBranch = newBr.checked;
      const branch = newBranch ? brName.value.trim() : brOld.value;
      if (kindAtf.checked) {
        if (!taskSel.value && !taskTitle.value.trim()) return toast('Pick a task, or give the new task a title', 'warn');
        this.ide.toast('Creating the ATF task directory…');
        try {
          const r = await host.atfWorktree(window, { plan: planSel.value, task: taskSel.value || null, title: taskSel.value ? null : taskTitle.value.trim(), repo: wt.main, branch: branch || null, base: newBranch ? baseIn.value.trim() || null : null, existing: !newBranch });
          this.ide.dialogs.close();
          toast(`${r.task}: ${r.dir}`, 'info', 6000);
          if (r.dir && (await this.ide.dialogs.confirm(`${r.task} has its directory:\n${r.dir}\n\nOpen it in the IDE?`, 'Open'))) host.openFolder(window, r.repoDir || r.dir);
        } catch (e) { toast(e.message, 'error', 9000); }
        return;
      }
      if (!branch) return toast('A branch name is needed', 'warn');
      const r = await this.run('New worktree', () => this.post('worktree/add', { dir: dirIn.value.trim(), branch, newBranch, base: newBranch ? baseIn.value.trim() || null : null }));
      if (r?.ok) {
        this.ide.dialogs.close();
        if (await this.ide.dialogs.confirm(`Worktree created:\n${r.dir}\n\nOpen it${host?.openFolder ? ' in a new IDE tab' : ''}?`, 'Open')) openDir(r.dir);
      }
    };
    const dlg = h('div', { class: 'dialog git-wt-dialog' },
      h('div', { class: 'dlg-head' }, h('span', { class: 'title' }, `Worktrees — ${basename(wt.main)}`)),
      h('div', { class: 'dlg-body' },
        listEl,
        h('h4', {}, 'New worktree'),
        h('div', { class: 'git-wt-kinds' },
          h('label', { class: 'git-radio' }, kindPlain, ' Git worktree, anywhere'),
          h('label', { class: 'git-radio', title: atf?.reason || '' }, kindAtf, ' ATF task directory'),
          !atf?.plans?.length ? h('span', { class: 'muted small' }, atf?.reason || (host ? 'This folder is not in an ATF project with open plans.' : 'Only inside atf-web.')) : null),
        brBox,
        h('label', {}, 'Base (for a new branch)'), baseIn, dl,
        plainBox, atfBox),
      h('div', { class: 'dlg-foot' }, h('span', { class: 'spacer' }), h('button', { class: 'secondary', onclick: () => this.ide.dialogs.close() }, 'Close'), h('button', { class: 'primary', onclick: create }, 'Create')));
    this.ide.dialogs.open(dlg);
    sync();
    brName.focus();
  }
}

// ==================================================================== diff viewer
// Over the editor: Monaco's diff editor for one file of the comparison, with the list of
// files in the Compare tool window. Each diff is a tab of the editor area: a comparison's files
// (branches, commits, Commit, an MR) are shown one after the other in one tab, reused by the
// next comparison; Compare Files and Compare with Clipboard get a tab each, kept until closed.
// The tabs share one diff editor; each keeps its models and where it was scrolled. Navigation, as IntelliJ's: ← → previous / next file,
// ↑ ↓ previous / next change (F7 / ⇧F7). At the last change, "next" says that pressing it
// again goes on to the next file (and at the first change, back to the previous file's last).
class DiffViewer {
  constructor(ide, git) {
    this.ide = ide;
    this.git = git;
    this.el = h('div', { id: 'diffview', hidden: true });
    this.head = h('div', { class: 'diff-head' });
    this.box = h('div', { class: 'diff-box' });
    this.hint = h('div', { class: 'diff-hint', hidden: true });
    this.el.append(this.head, this.box, this.hint);
    document.getElementById('editor-wrap').append(this.el);
    this.inline = localGet('diff.inline', false);
    this.editor = null;
    this.seq = 0;
    this.armed = null; // 'next' | 'prev': the edge was hit, once more moves to the other file
    this.el.addEventListener('keydown', (e) => {
      if (e.target.closest?.('.mrb, textarea, input')) return; // typing in a comment box: its own keys
      const mod = e.altKey && (e.metaKey || e.ctrlKey);
      if (e.key === 'Escape') { e.preventDefault(); this.close(); }
      else if (e.key === 'F7') { e.preventDefault(); this.change(e.shiftKey ? -1 : 1); }
      else if (mod && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { e.preventDefault(); e.stopPropagation(); this.change(e.key === 'ArrowDown' ? 1 : -1); }
      else if (mod && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) { e.preventDefault(); e.stopPropagation(); this.step(e.key === 'ArrowRight' ? 1 : -1); }
    }, true);
    this.box.addEventListener('mousedown', () => this.disarm());
  }
  isOpen() { return !this.el.hidden; }
  /** The diff tab in front (null: a file tab is). */
  tab() { const t = this.ide.editors.shown; return t?.kind === 'diff' && this.isOpen() ? t : null; }
  /** Closes the diff's tab (Esc, ✕). */
  close() {
    const t = this.tab();
    if (t) this.ide.editors.close(t);
    else this.hide();
  }
  /** The diff steps back (a file tab comes to the front); its tab stays. */
  hide() {
    const t = this.tab();
    if (t && this.editor) t.viewState = this.editor.saveViewState();
    this.leave(t);
    this.el.hidden = true;
    this.disarm();
    this.git.markCompare();
  }
  leave(t) { t?.cs?.onLeave?.(this); }
  /** A diff tab to the front: its comparison, its file, where it was. */
  showTab(t, { focus = true } = {}) {
    const prev = this.tab();
    if (prev && prev !== t) { prev.viewState = this.editor.saveViewState(); this.leave(prev); }
    this.ide.editors.showDiff(t);
    this.git.compareState = t.cs;
    if (!t.models) return this.open(t.cs.index);
    this.ensureEditor();
    if (this.editor.getModel()?.original !== t.models.original) this.editor.setModel(t.models);
    if (t.viewState) this.editor.restoreViewState(t.viewState);
    const f = t.cs.files[t.cs.index];
    for (const k of this.commentKeys || []) k.set(!!t.cs.comment);
    this.renderHead(f);
    this.el.hidden = false;
    this.git.markCompare();
    if (focus) this.editor.getModifiedEditor().focus();
    t.cs.onOpen?.(f, this);
  }
  /** A diff tab closed: its models go. */
  dropTab(t) {
    if (this.tab() === t || this.ide.editors.shown === t) { this.leave(t); this.el.hidden = true; this.disarm(); }
    if (t.models) {
      if (this.editor?.getModel()?.original === t.models.original) this.editor.setModel(null);
      t.models.original.dispose();
      t.models.modified.dispose();
      t.models = null;
    }
    if (t.cs?.tab === t) t.cs.tab = null;
    this.git.markCompare();
  }
  /** The tab for a comparison: its own; a new one for a comparison of two files; else the one comparisons reuse. */
  tabFor(cs) {
    const ed = this.ide.editors;
    if (cs.tab && ed.tabs.includes(cs.tab)) return cs.tab;
    let t = !cs.own && ed.tabs.find((x) => x.kind === 'diff' && x.reuse);
    if (t) {
      if (t.cs && t.cs !== cs) { this.leave(t); t.cs.tab = null; }
      if (t.models) { if (this.editor?.getModel()?.original === t.models.original) this.editor.setModel(null); t.models.original.dispose(); t.models.modified.dispose(); t.models = null; }
      t.viewState = null;
    } else t = ed.addDiffTab({ reuse: !cs.own });
    t.cs = cs;
    cs.tab = t;
    return t;
  }
  /** Previous / next file; `at`: the change to show there ('first' | 'last'). */
  step(d, at = 'first') {
    const cs = this.git.compareState;
    if (!cs) return;
    const n = cs.index + d;
    if (n < 0 || n >= cs.files.length) return this.say(d > 0 ? 'This is the last file.' : 'This is the first file.');
    this.open(n, { at });
  }
  // ---- changes
  changes() {
    // where each change starts in the modified side (a deletion: the line after which it was)
    return (this.editor?.getLineChanges() || []).map((c) => Math.max(1, c.modifiedStartLineNumber || 1));
  }
  line() { return this.editor.getModifiedEditor().getPosition()?.lineNumber || 1; }
  goLine(line) {
    const ed = this.editor.getModifiedEditor();
    ed.setPosition({ lineNumber: line, column: 1 });
    ed.revealLineInCenter(line);
    this.renderCount();
  }
  change(d) {
    if (!this.editor) return;
    const cs = this.git.compareState;
    const starts = this.changes();
    const line = this.line();
    const target = d > 0 ? starts.find((s) => s > line) : [...starts].reverse().find((s) => s < line);
    if (target != null) { this.disarm(); this.goLine(target); return; }
    // at the edge: say so first, then go on to the next / previous file
    const dir = d > 0 ? 'next' : 'prev';
    const other = cs?.files[cs.index + d];
    if (!other) { this.disarm(); return this.say(d > 0 ? 'The last change of the last file.' : 'The first change of the first file.'); }
    if (this.armed === dir) { this.disarm(); return this.step(d, d > 0 ? 'first' : 'last'); }
    this.armed = dir;
    const key = d > 0 ? '↓ (F7)' : '↑ (⇧F7)';
    this.say(h('span', {}, d > 0 ? 'Last change in this file. ' : 'First change in this file. ', `Press ${key} again to go to the ${d > 0 ? 'next' : 'previous'} file: `, h('b', {}, basename(other.path))), d > 0 ? 'bottom' : 'top', 4000);
  }
  disarm() { this.armed = null; this.hint.hidden = true; }
  say(msg, where = 'bottom', ms = 2500) {
    this.hint.replaceChildren(msg);
    this.hint.className = 'diff-hint ' + where;
    this.hint.hidden = false;
    clearTimeout(this.hintTimer);
    this.hintTimer = setTimeout(() => { this.hint.hidden = true; this.armed = null; }, ms);
  }
  renderCount() {
    const el = this.head.querySelector('.diff-changes');
    if (!el || !this.editor) return;
    const starts = this.changes();
    const line = this.line();
    let i = 0;
    starts.forEach((s, k) => { if (s <= line) i = k + 1; });
    el.textContent = starts.length ? `change ${Math.max(i, 1)}/${starts.length}` : 'no changes';
  }
  ensureEditor() {
    if (this.editor) return;
    this.editor = monaco.editor.createDiffEditor(this.box, {
      automaticLayout: true, readOnly: true, originalEditable: false, renderSideBySide: !this.inline,
      fontSize: 13, minimap: { enabled: false }, scrollBeyondLastLine: false, renderOverviewRuler: true,
      ignoreTrimWhitespace: false, hideUnchangedRegions: { enabled: localGet('diff.collapse', false) },
    });
    this.editor.getModifiedEditor().onDidChangeCursorPosition(() => this.renderCount());
    // a comparison that takes comments (a merge request's): on a line of either side
    for (const [ed, side] of [[this.editor.getModifiedEditor(), 'new'], [this.editor.getOriginalEditor(), 'old']]) {
      const key = ed.createContextKey('ideDiffComments', false);
      (this.commentKeys ||= []).push(key);
      let added = null;
      const add = () => {
        added?.dispose();
        added = ed.addAction({ id: 'ide.diffComment', label: 'Comment on This Line…', contextMenuGroupId: '0_comment', precondition: 'ideDiffComments',
          keybindings: this.git.ide.keys.monaco('diffComment'), run: () => this.commentAt(side) });
      };
      add();
      this.git.ide.keys.onChange(add); // another key in the Keymap
    }
  }
  /** The file of the diff that has the focus, as the change lists' rows have it: F4 opens it at this line. */
  fileTarget() {
    const cs = this.git.compareState, f = cs?.files[cs.index];
    if (!f || !this.editor || this.el.hidden || !this.el.contains(document.activeElement)) return null;
    const line = this.line();
    return { path: f.path, rel: this.git.ideRel(cs.repo, f.path), kind: f.kind, line, here: this.git.hereOf(cs, f), diff: () => this.editor.getModifiedEditor().focus() };
  }
  /** The side whose text has the focus, while the comparison takes comments. */
  commentSide() {
    if (!this.editor || !this.git.compareState?.comment) return null;
    return this.editor.getOriginalEditor().hasTextFocus() ? 'old' : this.editor.getModifiedEditor().hasTextFocus() ? 'new' : null;
  }
  /** The line under the cursor of one side, to comment on (cs.comment does it). */
  commentAt(side) {
    const cs = this.git.compareState;
    const f = cs?.files[cs.index];
    if (!f || !cs.comment) return;
    const ed = side === 'old' ? this.editor.getOriginalEditor() : this.editor.getModifiedEditor();
    const line = ed.getPosition()?.lineNumber || 1;
    cs.comment({ file: f.path, oldFile: f.from || f.path, side, line, otherLine: this.otherLine(side, line) });
  }
  /** An unchanged line's number on the other side (null: the line is part of a change). */
  otherLine(side, line) {
    let shift = 0;
    for (const c of this.editor.getLineChanges() || []) {
      const [s0, e0, s1, e1] = side === 'new'
        ? [c.modifiedStartLineNumber, c.modifiedEndLineNumber, c.originalStartLineNumber, c.originalEndLineNumber]
        : [c.originalStartLineNumber, c.originalEndLineNumber, c.modifiedStartLineNumber, c.modifiedEndLineNumber];
      const mine = e0 === 0 ? 0 : e0 - s0 + 1; // lines of this side in the change (0: none)
      const theirs = e1 === 0 ? 0 : e1 - s1 + 1;
      const start = mine ? s0 : s0 + 1; // a change with no lines here sits after line s0
      if (mine && line >= s0 && line <= e0) return null;
      if (line >= start) shift += theirs - mine; else break;
    }
    return line + shift;
  }
  async open(index, { focusList = false, at = 'first', line = null, side = 'new' } = {}) {
    const cs = this.git.compareState;
    if (!cs || !cs.files[index]) return;
    cs.index = index;
    this.disarm();
    const f = cs.files[index];
    const tab = this.tabFor(cs);
    const prev = this.tab();
    if (prev && prev !== tab) { prev.viewState = this.editor.saveViewState(); this.leave(prev); }
    tab.title = cs.own ? cs.title : basename(f.path);
    tab.tooltip = `${cs.title}${cs.own ? '' : ` — ${f.path}`}`;
    this.ide.editors.showDiff(tab);
    const my = ++this.seq;
    const repo = cs.repo;
    this.git.markCompare();
    const get = (rev, p) => (p ? api.get(`api/git/show?${q({ repo, rev, path: p })}`) : Promise.resolve({ text: null, missing: true }));
    const [A, B] = await (cs.load ? cs.load(f) : Promise.all([
      f.kind === 'added' || f.kind === 'untracked' ? { text: '', missing: true } : get(cs.a, f.from || f.path),
      f.kind === 'deleted' ? { text: '', missing: true } : get(cs.b, f.path),
    ])).catch((e) => { toast(e.message, 'error'); return [null, null]; });
    if (my !== this.seq || !A) return;
    this.ensureEditor();
    const lang = languageFor(f.path);
    const note = (x) => (x.binary ? '(binary file)' : x.tooLarge ? '(too large to show)' : '');
    if (this.ide.editors.shown !== tab) return; // another tab came to the front meanwhile
    const old = tab.models;
    const original = monaco.editor.createModel(A.text ?? note(A), lang);
    const modified = monaco.editor.createModel(B.text ?? note(B), lang);
    tab.models = { original, modified };
    tab.viewState = null;
    this.editor.setModel(tab.models);
    if (old) { old.original.dispose(); old.modified.dispose(); }
    this.renderHead(f);
    this.el.hidden = false;
    for (const k of this.commentKeys || []) k.set(!!cs.comment);
    if (focusList) this.ide.bottom.views.compare.querySelector('.git-files')?.focus();
    else this.editor.getModifiedEditor().focus();
    // to the first (or last) change, once the diff is computed
    const d = this.editor.onDidUpdateDiff(() => {
      d.dispose();
      if (my !== this.seq) return;
      const starts = this.changes();
      if (line) {
        // a given line (a comment's): on its side
        const ed = side === 'old' ? this.editor.getOriginalEditor() : this.editor.getModifiedEditor();
        ed.setPosition({ lineNumber: line, column: 1 });
        ed.revealLineInCenter(line);
        ed.focus();
        this.renderCount();
      } else if (starts.length) this.goLine(at === 'last' ? starts[starts.length - 1] : starts[0]);
      else this.renderCount();
      cs.onOpen?.(f, this);
    });
  }
  renderHead(f) {
    const cs = this.git.compareState;
    const rel = this.git.ideRel(cs.repo, f.path);
    const b = (label, title, run, cls = '') => h('button', { class: 'tb-btn ' + cls, title, onmousedown: (e) => e.preventDefault(), onclick: run }, label);
    const M = isMac ? '⌥⌘' : 'Ctrl+Alt+';
    this.head.replaceChildren(
      h('span', { class: 'diff-nav' },
        b('←', `Previous file (${M}←)`, () => this.step(-1)),
        b('→', `Next file (${M}→)`, () => this.step(1)),
        h('span', { class: 'diff-count', title: 'File' }, `${cs.index + 1}/${cs.files.length}`)),
      h('span', { class: 'diff-nav' },
        b('↑', `Previous change (⇧F7, ${M}↑); at the first one, again: the previous file`, () => this.change(-1)),
        b('↓', `Next change (F7, ${M}↓); at the last one, again: the next file`, () => this.change(1)),
        h('span', { class: 'diff-count diff-changes' }, '')),
      h('span', { class: `diff-file git-${f.kind}` }, basename(f.path)),
      h('span', { class: 'muted diff-dir' }, dirname(f.path) + (f.from ? `  ← ${f.from}` : '')),
      h('span', { class: 'spacer' }),
      h('span', { class: 'diff-sides' }, h('span', { class: 'side a' }, cs.labelA), ' ↔ ', h('span', { class: 'side b' }, cs.labelB)),
      b(this.inline ? '▥' : '▤', this.inline ? 'Side by side' : 'Unified (inline)', () => { this.inline = !this.inline; localSet('diff.inline', this.inline); this.editor.updateOptions({ renderSideBySide: !this.inline }); this.renderHead(f); this.renderCount(); }),
      b('⋯', 'Collapse unchanged regions', () => { const v = !localGet('diff.collapse', false); localSet('diff.collapse', v); this.editor.updateOptions({ hideUnchangedRegions: { enabled: v } }); }),
      ...(cs.headExtra ? cs.headExtra(f, this) : []),
      rel != null && f.kind !== 'deleted' ? b('Open', 'Open the file (working tree) at this line; the diff stays in its tab', async () => { const line = this.line(); if (!cs.here || (await cs.here(rel))) this.ide.editors.open(rel, { line }); }) : null,
      b('✕', 'Close this diff tab (Esc)', () => this.close()),
    );
  }
}
