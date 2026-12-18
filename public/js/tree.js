// Project view: lazily loaded file tree with module / source-root
// decoration, compact packages, "autoscroll from source", keyboard
// navigation, context menu and file operations.

import { api } from './api.js';
import { h, basename, dirname, fileIconClass, contextMenu, toast, localGet, localSet, isMac } from './util.js';

const addKey = (e) => (isMac ? e.metaKey : e.ctrlKey); // ⌘-click on a Mac, Ctrl-click elsewhere

export class ProjectTree {
  constructor(ide, el) {
    this.ide = ide;
    this.el = el;
    this.nodes = new Map(); // path -> node
    this.expanded = new Set(localGet('expanded:' + ide.project.root, []));
    this.selected = null;
    this.autoscroll = localGet('autoscroll', true);
    this.root = { path: '', name: ide.project.name, dir: true, children: null, depth: -1 };
    el.addEventListener('keydown', (e) => this.onKey(e));
    el.addEventListener('contextmenu', (e) => { if (e.target === el) { e.preventDefault(); this.menu(e, this.root); } });
  }

  async init() {
    await this.load(this.root);
    // restore expanded folders
    const paths = [...this.expanded].sort((a, b) => a.split('/').length - b.split('/').length);
    for (const p of paths) { const n = this.nodes.get(p); if (n && n.dir) await this.load(n); }
    this.render();
  }

  actions() {
    return [
      { label: '◎', title: 'Select opened file (⌥F1)', run: () => this.ide.editors.active?.rel != null && this.reveal(this.ide.editors.active.rel, { focus: true }) },
      { label: '⇅', title: 'Always select opened file', toggle: () => { this.autoscroll = !this.autoscroll; localSet('autoscroll', this.autoscroll); return this.autoscroll; }, on: () => this.autoscroll },
      { label: '⊟', title: 'Collapse all', run: () => { this.expanded.clear(); this.saveExpanded(); this.render(); } },
      { label: '⟳', title: 'Refresh', run: () => this.refreshAll() },
    ];
  }

  async load(node) {
    let items;
    try { items = await api.tree(node.path); } catch (e) { toast(e.message, 'error'); items = []; }
    const old = new Map((node.children || []).map((c) => [c.name, c]));
    node.children = items.map((it) => {
      const prev = old.get(it.name);
      const n = prev && prev.dir === it.dir ? Object.assign(prev, it) : { ...it, children: null };
      n.parent = node;
      this.nodes.set(n.path, n);
      // compact packages: com.example.orders shown as one node
      if (it.compactPath) {
        const target = { path: it.compactPath, name: basename(it.compactPath), dir: true, children: null, parent: n, hiddenCompact: true };
        n.compact = target;
        this.nodes.set(it.compactPath, target);
        // register intermediate paths so reveal() works
        let p = it.path;
        for (const seg of it.compactPath.slice(it.path.length + 1).split('/')) { p += '/' + seg; if (!this.nodes.has(p)) this.nodes.set(p, { alias: n, path: p, dir: true }); }
        this.nodes.set(it.compactPath, target);
      }
      return n;
    });
    node.loaded = true;
  }

  // children as displayed (compact folders skip to their deepest path)
  async childrenOf(node) {
    const real = node.compact || node;
    if (!real.loaded) await this.load(real);
    return real.children;
  }

  isOpen(node) { return this.expanded.has(node.path); }
  saveExpanded() { localSet('expanded:' + this.ide.project.root, [...this.expanded]); }

  async toggle(node, open = !this.isOpen(node)) {
    if (!node.dir) return;
    if (open) { this.expanded.add(node.path); await this.childrenOf(node); }
    else this.expanded.delete(node.path);
    this.saveExpanded();
    this.render();
  }

  // ------------------------------------------------------------ rendering
  render() {
    const scroll = this.el.scrollTop;
    this.el.innerHTML = '';
    this.rows = [];
    const frag = document.createDocumentFragment();
    const walk = (nodes, depth, ctx) => {
      for (const n of nodes) {
        const inSrc = ctx.src || (n.sourceRoot && n.sourceRoot);
        frag.append(this.row(n, depth, ctx));
        this.rows.push(n);
        const real = n.compact || n;
        if (n.dir && this.isOpen(n) && real.children) walk(real.children, depth + 1, { src: inSrc, excluded: ctx.excluded || n.excluded });
      }
    };
    walk(this.root.children || [], 0, {});
    this.el.append(frag);
    this.el.scrollTop = scroll;
  }

  row(n, depth, ctx) {
    const open = this.isOpen(n);
    let icon;
    if (n.module && n.dir) icon = h('span', { class: 'ico ico-module', title: n.module + ' module' }, n.module === 'maven' ? 'm' : 'g');
    else if (n.dir) {
      const cls = n.excluded || ctx.excluded ? 'excluded' : n.sourceRoot === 'source' ? 'src' : n.sourceRoot === 'test' ? 'test' : n.sourceRoot && n.sourceRoot.toLowerCase().includes('resources') ? 'res' : ctx.src ? 'pkg' : '';
      icon = h('span', { class: 'ico ico-folder ' + cls });
    } else icon = h('span', { class: 'ico ' + fileIconClass(n.name) });
    const activeRel = this.ide.editors.active?.rel;
    let label = n.label || n.name;
    if (!n.dir && ctx.src && /\.(java|groovy|kt)$/.test(n.name)) label = n.name.replace(/\.(java|groovy|kt)$/, '');
    const dirty = !n.dir && this.ide.editors.tabs.some((t) => t.rel === n.path && this.ide.editors.isDirty(t));
    const el = h('div', {
      class: `row${this.selected === n.path || this.multi?.has(n.path) ? ' selected' : ''}${n.excluded || ctx.excluded ? ' excluded' : ''}${n.module ? ' module' : ''}${activeRel === n.path ? ' current' : ''}${dirty ? ' dirty' : ''}${!n.dir && this.ide.git ? this.ide.git.cls(n.path) : ''}`,
      style: { paddingLeft: depth * 16 + 4 + 'px' },
      title: n.path,
      onclick: (e) => { if (addKey(e)) { e.preventDefault(); this.toggleMulti(n.path); return; } this.select(n.path); if (n.dir && e.detail === 1 && e.offsetX < depth * 16 + 24) this.toggle(n); else if (!n.dir) this.ide.editors.open(n.path, { focus: false }); },
      ondblclick: () => { if (n.dir) this.toggle(n); else this.ide.editors.open(n.path); },
      oncontextmenu: (e) => { e.preventDefault(); if (!this.selection().includes(n.path)) this.select(n.path); this.menu(e, n); },
    },
    h('span', { class: `twisty${n.dir ? (open ? ' open' : '') : ' leaf'}` }, '▶'),
    icon,
    h('span', { class: 'label' }, label),
    n.module && n.dir ? h('span', { class: 'hint' }, n.module) : null,
    n.sourceRoot && n.dir ? h('span', { class: 'hint' }, n.sourceRoot === 'source' ? 'sources root' : n.sourceRoot === 'test' ? 'test sources root' : 'resources root') : null,
    this.ide.mr?.treeBadge(n) || null);
    return el;
  }

  select(path) {
    this.selected = path;
    this.multi?.clear();
    for (const r of this.el.querySelectorAll('.row.selected')) r.classList.remove('selected');
    const idx = this.rows ? this.rows.findIndex((n) => n.path === path) : -1;
    if (idx >= 0) { const el = this.el.children[idx]; el.classList.add('selected'); el.scrollIntoView({ block: 'nearest' }); }
  }

  /** ⌘-click (Ctrl-click): adds a row to the selection, or takes it out. */
  toggleMulti(path) {
    this.multi ||= new Set();
    if (path === this.selected) { const [next] = this.multi; this.selected = next ?? null; if (next) this.multi.delete(next); }
    else if (this.multi.has(path)) this.multi.delete(path);
    else if (this.selected == null) this.selected = path;
    else this.multi.add(path);
    const sel = new Set(this.selection());
    (this.rows || []).forEach((n, i) => this.el.children[i]?.classList.toggle('selected', sel.has(n.path)));
  }
  /** The selected paths: the row selected last by a plain click first. */
  selection() { return [this.selected, ...(this.multi || [])].filter((p) => p != null); }
  /** The selected files (not folders). */
  selectedFiles() {
    const byPath = new Map((this.rows || []).map((n) => [n.path, n]));
    return this.selection().filter((p) => byPath.get(p) && !byPath.get(p).dir);
  }
  /** ⌘D: two files selected → compare them; one → pick the other. */
  compareSelected() {
    const files = this.selectedFiles();
    if (files.length === 2) return this.ide.git.compareTwoFiles(files[0], files[1]);
    if (files.length === 1) return this.ide.git.compareFileWithPicked(files[0]);
    toast(`Select two files to compare (${isMac ? '⌘' : 'Ctrl'}-click the second)`, 'warn');
  }

  // Expand all ancestors of a file and select it
  async reveal(rel, { focus = false } = {}) {
    if (rel === null || rel === undefined) return;
    let node = this.root;
    if (!node.loaded) await this.load(node);
    let selectPath = rel;
    for (let guard = 0; guard < 100; guard++) {
      const kids = await this.childrenOf(node);
      const next = kids.find((c) => {
        const p = c.compactPath || c.path;
        return rel === c.path || rel === p || rel.startsWith(p + '/') || (c.compactPath && c.compactPath.startsWith(rel + '/'));
      });
      if (!next) break;
      const p = next.compactPath || next.path;
      if (!next.dir || rel === next.path || rel === p || p.startsWith(rel + '/')) { selectPath = next.path; break; }
      this.expanded.add(next.path);
      node = next;
    }
    this.saveExpanded();
    this.render();
    this.select(selectPath);
    if (focus) { this.ide.showSide('project'); this.el.focus(); }
  }

  markActive() {
    if (!this.rows) return;
    const rel = this.ide.editors.active?.rel;
    this.rows.forEach((n, i) => this.el.children[i]?.classList.toggle('current', n.path === rel));
  }

  // ------------------------------------------------------------ fs events
  async onFsChanges(changes) {
    const dirs = new Set();
    for (const c of changes) dirs.add(dirname(c.path));
    for (const d of dirs) {
      let node = d === '' ? this.root : this.nodes.get(d);
      if (node && node.alias) node = null;
      if (node && node.loaded) await this.load(node);
      // a compact chain may have changed shape; reload its parent
      else if (!node) {
        const parent = this.nodes.get(dirname(d));
        if (parent && parent.loaded) await this.load(parent);
      }
    }
    this.render();
  }
  async refreshAll() {
    const reload = async (n) => { if (!n.loaded) return; await this.load(n); for (const c of n.children) { const r = c.compact || c; if (r.loaded) await reload(r); } };
    await reload(this.root);
    this.render();
  }

  // ------------------------------------------------------------ keyboard
  onKey(e) {
    if (!this.rows || !this.rows.length) return;
    let i = this.rows.findIndex((n) => n.path === this.selected);
    const n = this.rows[i];
    if (e.key === 'ArrowDown') { i = Math.min(this.rows.length - 1, i + 1); this.select(this.rows[i].path); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { i = Math.max(0, i - 1); this.select(this.rows[i].path); e.preventDefault(); }
    else if (e.key === 'ArrowRight' && n) { if (n.dir && !this.isOpen(n)) this.toggle(n, true); else if (n.dir) { this.select(this.rows[i + 1]?.path); } e.preventDefault(); }
    else if (e.key === 'ArrowLeft' && n) {
      if (n.dir && this.isOpen(n)) this.toggle(n, false);
      else { const parent = n.parent && n.parent !== this.root ? (n.parent.hiddenCompact ? n.parent.parent : n.parent) : null; if (parent) this.select(parent.path); }
      e.preventDefault();
    } else if (e.key === 'Enter' && n) { if (n.dir) this.toggle(n); else this.ide.editors.open(n.path); e.preventDefault(); }
    else if ((e.key === 'Delete' || e.key === 'Backspace') && (e.metaKey || e.key === 'Delete') && n) { this.deleteNode(n); e.preventDefault(); }
    else if (e.key === 'F2' || (e.shiftKey && e.key === 'F6')) { if (n) this.renameNode(n); e.preventDefault(); }
    else if (addKey(e) && !e.shiftKey && !e.altKey && e.code === 'KeyD') { this.compareSelected(); e.preventDefault(); e.stopPropagation(); }
  }

  // ------------------------------------------------------------ menu & ops
  dirOf(n) { return n.dir ? (n.compactPath || n.path) : dirname(n.path); }

  menu(e, n) {
    const dir = this.dirOf(n);
    const pkg = packageFor(dir);
    const files = this.selectedFiles();
    const M = isMac ? '⌘' : 'Ctrl+';
    const compare = files.length === 2
      ? [{ label: `Compare Files: ${basename(files[0])} ↔ ${basename(files[1])}`, key: `${M}D`, run: () => this.ide.git.compareTwoFiles(files[0], files[1]) }, '-']
      : !n.dir ? [
        { label: 'Compare With…', key: `${M}D`, run: () => this.ide.git.compareFileWithPicked(n.path) },
        { label: 'Compare with Clipboard', run: () => this.ide.git.compareWithClipboard(n.path) },
        '-'] : [];
    if (files.length > 2) compare.unshift({ label: `${files.length} files selected: compare works on two`, run: () => {} }, '-');
    // git: roll back what changed (IntelliJ: Git › Rollback…), show the change
    const git = this.ide.git;
    const sel = this.selection();
    const rollbackable = n.dir ? git.changedUnder(n.path) : sel.filter((p) => git.canRollback(p));
    const gitItems = [];
    if (!n.dir && git.statusByRel.get(n.path) && git.statusByRel.get(n.path) !== 'untracked') gitItems.push({ label: 'Git: Show Diff', run: () => git.diffOfRel(n.path) });
    if (rollbackable.length) gitItems.push({ label: n.dir ? `Git: Rollback ${rollbackable.length} Changed File${rollbackable.length > 1 ? 's' : ''}…` : rollbackable.length > 1 ? `Git: Rollback ${rollbackable.length} Files…` : 'Git: Rollback…', key: `${M}⌥Z`, run: () => git.rollbackRel(rollbackable) });
    if (!n.dir && git.repoOfRel(n.path)) gitItems.push({ label: 'Git: Show History', run: () => git.historyOfFile(n.path) });
    if (gitItems.length) gitItems.push('-');
    // Maven: a folder's tests, a test file's
    const runItems = [];
    if (n.dir) runItems.push({ label: n === this.root ? 'Maven: Run All Tests' : `Maven: Run Tests in '${basename(n.path)}'`, run: () => (n === this.root ? this.ide.build.runAll() : this.ide.build.runPath(n.path)) });
    if (n === this.root) runItems.push({ label: 'Maven: Run All Tests incl. Integration Tests', run: () => this.ide.build.runAllWithIntegration() });
    else if (!n.dir && /(^|\/)src\/(test|integrationTest)\/.*\.(java|groovy)$/.test(n.path)) runItems.push({ label: `Maven: Run '${basename(n.path).replace(/\.\w+$/, '')}'`, key: '⌃⇧R', run: () => this.ide.build.runPath(n.path) });
    if (n.dir) runItems.push({ label: 'Maven: Compile', key: `${M}F9`, run: () => this.ide.build.compile() });
    if (runItems.length) runItems.push('-');
    contextMenu(e.clientX, e.clientY, [
      ...runItems,
      ...gitItems,
      ...compare,
      pkg !== null && { label: 'New Java Class…', run: () => this.newClass(dir, pkg, 'java') },
      pkg !== null && { label: 'New Groovy Class…', run: () => this.newClass(dir, pkg, 'groovy') },
      { label: 'New File…', run: () => this.newFile(dir, false) },
      { label: 'New Directory…', run: () => this.newFile(dir, true) },
      '-',
      n !== this.root && { label: 'Rename…', key: '⇧F6', run: () => this.renameNode(n) },
      n !== this.root && { label: 'Delete…', key: '⌦', run: () => this.deleteNode(n) },
      '-',
      { label: 'Find in Directory…', key: '⇧⌘F', run: () => this.ide.dialogs.findInFiles({ include: dir ? dir + '/**' : '' }) },
      { label: 'Copy Path', run: () => navigator.clipboard.writeText(this.ide.project.root + (n.path ? '/' + n.path : '')) },
      { label: 'Copy Relative Path', run: () => navigator.clipboard.writeText(n.path) },
      n.dir && { label: 'Collapse', run: () => { for (const p of [...this.expanded]) if (p === n.path || p.startsWith(n.path + '/')) this.expanded.delete(p); this.saveExpanded(); this.render(); } },
    ]);
  }

  async newFile(dir, isDir) {
    const name = await this.ide.dialogs.prompt(isDir ? 'New Directory' : 'New File', isDir ? 'Directory name (a/b/c allowed)' : 'File name (sub/dirs allowed)', '');
    if (!name) return;
    const rel = (dir ? dir + '/' : '') + name.replace(/^\/+/, '');
    try {
      await api.create(rel, isDir);
      await this.onFsChanges([{ path: rel }]);
      if (!isDir) { await this.ide.editors.open(rel); this.reveal(rel); }
    } catch (e) { toast(e.message, 'error'); }
  }

  async newClass(dir, pkg, lang) {
    const input = await this.ide.dialogs.prompt(`New ${lang === 'java' ? 'Java' : 'Groovy'} Class`, 'Name (e.g. OrderMapper, or sub.pkg.OrderMapper)', '', [
      'class', 'interface', 'enum', 'record', ...(lang === 'groovy' ? ['trait'] : []), '@interface',
    ]);
    if (!input || !input.value) return;
    const parts = input.value.split('.');
    const cls = parts.pop();
    const subPkg = parts.join('.');
    const fullPkg = [pkg, subPkg].filter(Boolean).join('.');
    const rel = [dir, ...parts, `${cls}.${lang}`].filter(Boolean).join('/');
    const kind = input.kind || 'class';
    const semi = lang === 'java' ? ';' : '';
    const vis = lang === 'java' ? 'public ' : '';
    const body = kind === 'record' ? `${vis}record ${cls}() {\n}\n` : `${vis}${kind} ${cls} {\n\n}\n`;
    const text = (fullPkg ? `package ${fullPkg}${semi}\n\n` : '') + body;
    try {
      await api.create(rel, false);
      await api.write(rel, text);
      await this.onFsChanges([{ path: rel }]);
      await this.ide.editors.open(rel, { line: text.split('\n').length - 2, col: 5 });
      this.reveal(rel);
    } catch (e) { toast(e.message, 'error'); }
  }

  async renameNode(n) {
    const name = await this.ide.dialogs.prompt('Rename', 'New name', basename(n.compactPath || n.path));
    if (!name || name === basename(n.path)) return;
    const from = n.compactPath || n.path;
    const to = (dirname(from) ? dirname(from) + '/' : '') + name;
    try {
      // close/reopen affected tabs
      const tabs = this.ide.editors.tabs.filter((t) => t.rel && (t.rel === from || t.rel.startsWith(from + '/')));
      for (const t of tabs) if (this.ide.editors.isDirty(t)) await this.ide.editors.save(t);
      await api.rename(from, to);
      for (const t of tabs) { const nrel = to + t.rel.slice(from.length); await this.ide.editors.close(t, { force: true }); await this.ide.editors.open(nrel, { focus: false }); }
      await this.onFsChanges([{ path: from }, { path: to }]);
    } catch (e) { toast(e.message, 'error'); }
  }

  async deleteNode(n) {
    const target = n.compactPath && n.label ? n.path : n.path;
    const ok = await this.ide.dialogs.confirm(`Delete ${n.dir ? 'directory' : 'file'} "${target}"${n.dir ? ' and all of its contents' : ''}?\nThis cannot be undone.`, 'Delete');
    if (!ok) return;
    try {
      for (const t of [...this.ide.editors.tabs]) if (t.rel && (t.rel === target || t.rel.startsWith(target + '/'))) await this.ide.editors.close(t, { force: true });
      await api.remove(target);
      await this.onFsChanges([{ path: target }]);
    } catch (e) { toast(e.message, 'error'); }
  }
}

// package name for a directory inside a source root, else null
export function packageFor(dir) {
  const m = /(?:^|\/)src\/[^/]+\/(?:java|groovy|kotlin)(?:\/(.*))?$/.exec(dir || '');
  if (!m) return null;
  return (m[1] || '').split('/').filter(Boolean).join('.');
}
