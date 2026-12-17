// Tool windows: bottom (Find, Usages, Hierarchy, Problems) and the side
// Structure / Endpoints views.

import { api } from './api.js';
import { h, esc, basename, dirname, fileIconClass, symIcon, markRange, debounce } from './util.js';

const monaco = window.monaco;

// Generic grouped result list: groups of {path, items[{line,col,endCol,preview,access,container,uri}]}
function resultTree(ide, groups, { onOpen } = {}) {
  const tree = h('div', { class: 'tree', tabindex: '0' });
  const rows = [];
  const collapsed = new Set();
  let sel = -1;
  const render = () => {
    tree.innerHTML = '';
    rows.length = 0;
    for (const g of groups) {
      const open = !collapsed.has(g.key);
      const gr = h('div', { class: 'row', style: { paddingLeft: '4px' }, onclick: () => { open ? collapsed.add(g.key) : collapsed.delete(g.key); render(); } },
        h('span', { class: 'twisty' + (open ? ' open' : '') }, '▶'),
        h('span', { class: 'ico ' + fileIconClass(g.title) }),
        h('span', { class: 'label' }, g.title),
        h('span', { class: 'hint' }, g.subtitle || ''),
        h('span', { class: 'count' }, `${g.items.length}`));
      tree.append(gr);
      rows.push(null);
      if (!open) continue;
      for (const it of g.items) {
        const idx = rows.length;
        const r = h('div', {
          class: 'row' + (idx === sel ? ' selected' : ''), style: { paddingLeft: '36px' },
          onclick: () => { sel = idx; mark(); go(it); },
        },
        h('span', { class: 'lnum' }, it.line),
        it.access && it.access !== 'read' ? h('span', { class: 'acc ' + it.access }, it.access === 'declaration' ? 'decl' : it.access) : null,
        h('span', { class: 'code', html: markRange(it.preview || '', it.col, it.endCol || it.col) }),
        it.container ? h('span', { class: 'hint' }, it.container) : null);
        tree.append(r);
        rows.push(it);
      }
    }
  };
  const mark = () => [...tree.children].forEach((c, i) => c.classList.toggle('selected', i === sel));
  const go = (it) => (onOpen ? onOpen(it) : ide.editors.open(it.uri || it.path, { line: it.line, col: it.col, endCol: it.endCol, focus: false }));
  tree.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const d = e.key === 'ArrowDown' ? 1 : -1;
      let i = sel;
      do { i += d; } while (i >= 0 && i < rows.length && !rows[i]);
      if (i >= 0 && i < rows.length) { sel = i; mark(); tree.children[i].scrollIntoView({ block: 'nearest' }); go(rows[i]); }
      e.preventDefault();
    } else if (e.key === 'Enter' && rows[sel]) { ide.editors.open(rows[sel].uri || rows[sel].path, { line: rows[sel].line, col: rows[sel].col }); e.preventDefault(); }
  });
  render();
  return tree;
}

export function groupByFile(items) {
  const map = new Map();
  for (const it of items) {
    const key = it.path || (it.uri && it.uri.toString());
    if (!map.has(key)) map.set(key, { key, title: basename(key), subtitle: dirname(key), items: [] });
    map.get(key).items.push(it);
  }
  return [...map.values()];
}

export class BottomPanel {
  constructor(ide) {
    this.ide = ide;
    this.el = document.getElementById('bottom');
    this.splitter = document.getElementById('split-bottom');
    this.tabs = document.getElementById('bottom-tabs');
    this.tabs.addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) this.show(b.dataset.view); });
    document.getElementById('bottom-close').onclick = () => this.hide();
    this.views = { find: $v('find'), usages: $v('usages'), hierarchy: $v('hierarchy'), problems: $v('problems'), git: $v('git'), compare: $v('compare'), maven: $v('maven'), run: $v('run'), debug: $v('debug') };
    for (const [k, v] of Object.entries(this.views)) if (!['maven', 'run', 'debug'].includes(k)) v.append(h('div', { class: 'empty' }, 'Nothing to show yet.'));
    this.current = null;
    this.updateSplitter();
  }
  updateSplitter() { this.splitter.classList.toggle('hidden', this.el.classList.contains('collapsed')); }
  show(view) {
    this.el.classList.remove('collapsed');
    this.current = view;
    for (const b of this.tabs.children) b.classList.toggle('active', b.dataset.view === view);
    for (const [k, v] of Object.entries(this.views)) v.classList.toggle('active', k === view);
    this.updateSplitter();
    if (view === 'problems') this.renderProblems();
    if (view === 'git') this.ide.git?.renderCommit();
    if (view === 'maven') this.ide.build?.draw();
    if (view === 'run') this.ide.runs?.draw();
    if (view === 'debug') this.ide.debugger?.draw();
  }
  hide() { this.el.classList.add('collapsed'); this.updateSplitter(); this.ide.editors.editor.focus(); }
  toggle(view) { if (!this.el.classList.contains('collapsed') && this.current === view) this.hide(); else this.show(view); }

  setView(name, head, body) {
    const v = this.views[name];
    v.innerHTML = '';
    v.append(h('div', { class: 'rv' }, head, body));
    this.show(name);
    setTimeout(() => body.focus?.(), 0);
  }

  // ------------------------------------------------------------ find
  showFind(query, opts, res) {
    const groups = groupByFile(res.matches.map((m) => ({ ...m, uri: null })));
    const head = h('div', { class: 'rv-head' },
      h('span', { html: `Find <b>${esc(query)}</b> — ${res.matches.length}${res.truncated ? '+' : ''} matches in ${groups.length} files` }),
      h('span', { class: 'spacer' }),
      h('button', { onclick: () => this.ide.dialogs.findInFiles({ ...opts, query }) }, 'Edit search…'));
    this.setView('find', head, resultTree(this.ide, groups));
  }

  // ------------------------------------------------------------ usages
  async findUsages(model, pos) {
    const word = model.getWordAtPosition(pos);
    this.setView('usages', h('div', { class: 'rv-head' }, `Searching usages of ${word ? word.word : '…'}`), h('div', { class: 'empty' }, 'Searching…'));
    try {
      const r = await this.ide.intel.references(model, pos, { includeDeclaration: false });
      const name = r.target ? (r.target.label || r.target.name) : (word ? word.word : '');
      const items = r.refs.map((x) => ({ path: x.path, uri: x.uri, line: x.range.startLineNumber, col: x.range.startColumn, endCol: x.range.endColumn, preview: x.preview, access: x.access, container: x.container }));
      const groups = groupByFile(items);
      const possible = items.filter((i) => i.access === 'possible').length;
      const head = h('div', { class: 'rv-head' },
        h('span', { html: `Usages of <b>${esc(name)}</b>${r.target && r.target.kind && r.target.kind !== 'symbol' ? ` <span class="muted">(${esc(r.target.kind)})</span>` : ''} — ${items.length} in ${groups.length} files${possible ? ` (${possible} possible, name-based)` : ''}` }),
        h('span', { class: 'spacer' }),
        h('span', { class: 'muted' }, r.engine === 'jdtls' ? `via ${this.ide.lsp.status.server || 'the language server'}` : 'via built-in index'));
      this.setView('usages', head, items.length ? resultTree(this.ide, groups) : h('div', { class: 'empty' }, 'No usages found.'));
    } catch (e) {
      this.setView('usages', h('div', { class: 'rv-head' }, 'Find usages'), h('div', { class: 'empty' }, e.message));
    }
  }

  // ------------------------------------------------------------ call hierarchy
  async callHierarchy(model, pos, direction = 'incoming') {
    const items = await this.ide.intel.prepareCallHierarchy(model, pos);
    if (!items.length) { this.ide.toast('No method at caret'); return; }
    const root = items[0];
    let dir = direction;
    const tree = h('div', { class: 'tree', tabindex: '0' });
    const head = h('div', { class: 'rv-head' });
    const renderHead = () => {
      head.innerHTML = '';
      head.append(
        h('span', { html: `${dir === 'incoming' ? 'Callers of' : 'Callees of'} <b>${esc(root.label || root.name)}</b>` }),
        h('span', { class: 'spacer' }),
        h('button', { class: dir === 'incoming' ? 'on' : '', title: 'Caller hierarchy', onclick: () => { dir = 'incoming'; renderHead(); build(); } }, '↖ Callers'),
        h('button', { class: dir === 'outgoing' ? 'on' : '', title: 'Callee hierarchy', onclick: () => { dir = 'outgoing'; renderHead(); build(); } }, '↘ Callees'),
        h('span', { class: 'muted' }, root.raw ? `via ${this.ide.lsp.status.server || 'the language server'}` : 'via built-in index'));
    };
    const nodeEl = (item, depth, ranges, seen) => {
      const wrap = h('div');
      let open = false, loaded = false;
      const kids = h('div');
      const twisty = h('span', { class: 'twisty' }, '▶');
      const r = h('div', {
        class: 'row', style: { paddingLeft: depth * 16 + 4 + 'px' },
        onclick: (e) => { if (e.target === twisty) return toggle(); select(); const at = ranges && ranges[0] ? ranges[0] : item; this.ide.editors.open(item.uri, { line: at.line, col: at.col, focus: false }); },
        ondblclick: () => toggle(),
      }, twisty, symIcon(item.kind), h('span', { class: 'label' }, item.label || item.name),
      h('span', { class: 'hint' }, item.detail ? item.detail : ''),
      ranges && ranges.length > 1 ? h('span', { class: 'count' }, `${ranges.length} calls`) : null);
      const select = () => { for (const x of tree.querySelectorAll('.row.selected')) x.classList.remove('selected'); r.classList.add('selected'); };
      const toggle = async () => {
        open = !open;
        twisty.classList.toggle('open', open);
        if (open && !loaded) {
          loaded = true;
          kids.append(h('div', { class: 'row', style: { paddingLeft: (depth + 1) * 16 + 24 + 'px' } }, h('span', { class: 'muted' }, 'Loading…')));
          let res = [];
          try { res = dir === 'incoming' ? await this.ide.intel.incomingCalls(item) : await this.ide.intel.outgoingCalls(item); } catch (e) { res = []; this.ide.toast(e.message, 'warn'); }
          kids.innerHTML = '';
          if (!res.length) kids.append(h('div', { class: 'row', style: { paddingLeft: (depth + 1) * 16 + 24 + 'px' } }, h('span', { class: 'muted' }, dir === 'incoming' ? 'No callers' : 'No calls')));
          for (const c of res) {
            const key = (c.item.id || c.item.uri + ':' + c.item.line);
            const recursive = seen.has(key);
            const child = nodeEl(c.item, depth + 1, c.ranges, new Set([...seen, key]));
            if (recursive) child.firstChild.querySelector('.hint').textContent += '  (recursive)';
            kids.append(child);
          }
        }
        kids.hidden = !open;
      };
      wrap.append(r, kids);
      wrap.toggle = toggle;
      return wrap;
    };
    const build = () => {
      tree.innerHTML = '';
      const n = nodeEl(root, 0, null, new Set([root.id || root.uri + ':' + root.line]));
      tree.append(n);
      n.toggle();
    };
    renderHead();
    build();
    this.setView('hierarchy', head, tree);
  }

  // ------------------------------------------------------------ type hierarchy
  async typeHierarchy(model, pos) {
    const r = await this.ide.intel.typeHierarchy(model, pos);
    if (!r) { this.ide.toast('No type at caret'); return; }
    const tree = h('div', { class: 'tree', tabindex: '0' });
    const row = (item, depth, extra) => h('div', {
      class: 'row', style: { paddingLeft: depth * 16 + 4 + 'px' },
      onclick: () => item.uri && this.ide.editors.open(item.uri, { line: item.line, col: item.col, focus: false }),
    }, h('span', { class: 'twisty leaf' }), symIcon(item.kind || 'class'), h('span', { class: 'label' }, item.label || item.name), h('span', { class: 'hint' }, extra || item.detail || ''));
    tree.append(h('div', { class: 'row muted', style: { paddingLeft: '8px' } }, 'Supertypes'));
    for (const s of r.supers) tree.append(row(s, 1));
    for (const s of r.external || []) tree.append(row({ name: s, kind: 'class' }, 1, 'library'));
    if (!r.supers.length && !(r.external || []).length) tree.append(h('div', { class: 'row muted', style: { paddingLeft: '28px' } }, '—'));
    tree.append(row(r.type, 0, '(this type)'));
    tree.append(h('div', { class: 'row muted', style: { paddingLeft: '8px' } }, 'Subtypes / implementations'));
    for (const s of r.subs) tree.append(row(s, 1));
    if (!r.subs.length) tree.append(h('div', { class: 'row muted', style: { paddingLeft: '28px' } }, '—'));
    this.setView('hierarchy', h('div', { class: 'rv-head', html: `Type hierarchy of <b>${esc(r.type.label || r.type.name)}</b><span class="spacer"></span><span class="muted">${r.lsp ? 'via jdtls' : 'via built-in index'}</span>` }), tree);
  }

  // ------------------------------------------------------------ problems
  renderProblems() {
    const lsp = this.ide.lsp;
    const items = [];
    for (const [uri, diags] of lsp.diagnostics) {
      const u = monaco.Uri.parse(uri);
      const rel = this.ide.editors.relOf(u);
      if (rel === null) continue;
      for (const d of diags) items.push({ path: rel, uri: u, line: d.range.start.line + 1, col: d.range.start.character + 1, severity: d.severity || 1, message: d.message, source: d.source });
    }
    // Maven's compile errors (the last build)
    const built = this.ide.build ? this.ide.build.problemItems() : [];
    items.push(...built);
    items.sort((a, b) => a.severity - b.severity || a.path.localeCompare(b.path) || a.line - b.line);
    const errors = items.filter((i) => i.severity === 1).length;
    document.getElementById('problem-count').textContent = errors || '';
    if (this.current !== 'problems') return;
    const v = this.views.problems;
    v.innerHTML = '';
    const tree = h('div', { class: 'tree', tabindex: '0' });
    const groups = groupByFile(items);
    for (const g of groups) {
      tree.append(h('div', { class: 'row', style: { paddingLeft: '4px' } }, h('span', { class: 'twisty open' }, '▶'), h('span', { class: 'ico ' + fileIconClass(g.title) }), h('span', { class: 'label' }, g.title), h('span', { class: 'hint' }, g.subtitle), h('span', { class: 'count' }, g.items.length)));
      for (const it of g.items) {
        tree.append(h('div', { class: 'row', style: { paddingLeft: '32px' }, onclick: () => this.ide.editors.open(it.uri, { line: it.line, col: it.col, focus: false }) },
          h('span', { class: 'sev sev-' + it.severity }), h('span', { class: 'label' }, it.message.split('\n')[0]), it.source === 'maven' ? h('span', { class: 'src-tag', title: 'From the last Maven build' }, 'maven') : null, h('span', { class: 'hint' }, `:${it.line}`)));
      }
    }
    const b = this.ide.build?.job;
    const state = (lsp.up ? '' : ' — diagnostics require the Java language server') + (built.length ? ` — ${built.length} from Maven (${b?.kind === 'compile' ? 'Compile' : b?.label || 'the last build'})` : '');
    v.append(h('div', { class: 'rv' }, h('div', { class: 'rv-head', html: `<b>${errors}</b> errors, <b>${items.length - errors}</b> warnings/infos${state}` }), items.length ? tree : h('div', { class: 'empty' }, 'No problems.')));
  }
}

function $v(name) { return document.getElementById('bview-' + name); }

// ====================================================================== side views
export class StructureView {
  constructor(ide, el) {
    this.ide = ide;
    this.el = el;
    this.syms = [];
    this.sortAlpha = false;
    this.refresh = debounce(() => this.load(), 400);
    ide.editors.on('active', () => this.load());
    ide.editors.editor.onDidChangeModelContent(() => this.refresh());
    ide.editors.on('cursor', debounce((pos) => this.markCursor(pos), 150));
  }
  async load() {
    const tab = this.ide.editors.active;
    if (!tab || !['java', 'groovy'].includes(tab.model.getLanguageId())) { this.syms = []; this.el.innerHTML = ''; this.el.append(h('div', { class: 'empty' }, tab ? 'No structure for this file type.' : 'No file open.')); return; }
    try { this.syms = await this.ide.intel.documentSymbols(tab.model); } catch { this.syms = []; }
    this.render();
  }
  render() {
    this.el.innerHTML = '';
    this.rows = [];
    const walk = (list, depth) => {
      const arr = this.sortAlpha ? [...list].sort((a, b) => kindOrder(a.kind) - kindOrder(b.kind) || a.name.localeCompare(b.name)) : list;
      for (const s of arr) {
        const r = h('div', {
          class: 'row', style: { paddingLeft: depth * 16 + 4 + 'px' },
          onclick: () => this.ide.editors.open(this.ide.editors.active.uri, { selection: { startLineNumber: s.selection.startLineNumber, startColumn: s.selection.startColumn, endLineNumber: s.selection.endLineNumber, endColumn: s.selection.endColumn }, noHistory: true }),
        }, h('span', { class: 'twisty leaf' }), symIcon(s.kind, s.modifiers || []), h('span', { class: 'label' }, s.name), h('span', { class: 'hint' }, s.detail || ''));
        this.el.append(r);
        this.rows.push({ el: r, s });
        if (s.children && s.children.length) walk(s.children, depth + 1);
      }
    };
    walk(this.syms, 0);
    if (!this.syms.length) this.el.append(h('div', { class: 'empty' }, 'No symbols.'));
    this.markCursor(this.ide.editors.editor.getPosition());
  }
  markCursor(pos) {
    if (!pos || !this.rows) return;
    let best = null;
    for (const r of this.rows) if (r.s.range.containsPosition(pos)) best = r;
    for (const r of this.rows) r.el.classList.toggle('selected', r === best);
  }
  actions() {
    return [{ label: 'a↓', title: 'Sort alphabetically', toggle: () => { this.sortAlpha = !this.sortAlpha; this.render(); return this.sortAlpha; }, on: () => this.sortAlpha }];
  }
}
const kindOrder = (k) => ({ class: 0, interface: 0, enum: 0, record: 0, field: 1, enumConstant: 1, constructor: 2, method: 3 })[k] ?? 4;

export class EndpointsView {
  constructor(ide, el, filter) {
    this.ide = ide;
    this.el = el;
    this.filter = filter;
    this.list = [];
    filter.addEventListener('input', () => this.render());
    this.reload = debounce(() => this.load(), 800);
  }
  async load() {
    try { this.list = await api.endpoints(); } catch { this.list = []; }
    this.render();
  }
  render() {
    const q = this.filter.value.trim().toLowerCase();
    this.el.innerHTML = '';
    const byModule = new Map();
    for (const e of this.list) {
      if (q && !(`${e.http} ${e.route} ${e.handler}`.toLowerCase().includes(q))) continue;
      const m = e.module || '(root)';
      if (!byModule.has(m)) byModule.set(m, []);
      byModule.get(m).push(e);
    }
    for (const [m, eps] of byModule) {
      this.el.append(h('div', { class: 'row module', style: { paddingLeft: '4px' } }, h('span', { class: 'twisty open' }, '▶'), h('span', { class: 'ico ico-module' }, 'm'), h('span', { class: 'label' }, m), h('span', { class: 'count' }, eps.length)));
      for (const e of eps) {
        this.el.append(h('div', {
          class: 'row', style: { paddingLeft: '24px' }, title: `${e.handler}  (${e.path}:${e.line})`,
          onclick: () => this.ide.editors.open(e.path, { line: e.line, col: e.col, endCol: e.endCol }),
        }, h('span', { class: 'verb ' + (e.http === '*' ? 'ANY' : e.http) }, e.http === '*' ? 'ANY' : e.http), h('span', { class: 'label code' }, e.route), h('span', { class: 'hint' }, e.handler + (e.client ? ' (Feign)' : ''))));
      }
    }
    if (!byModule.size) this.el.append(h('div', { class: 'empty' }, this.list.length ? 'No match.' : 'No Spring MVC endpoints found (@RestController / @Controller / @FeignClient).'));
  }
  actions() { return [{ label: '⟳', title: 'Refresh', run: () => this.load() }]; }
}
