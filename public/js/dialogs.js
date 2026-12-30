// Popups: Search Everywhere (classes / files / symbols / actions),
// Recent Files, Find in Files with live preview, Open Project, and small
// prompt / confirm / choice dialogs.

import { api } from './api.js';
import { cloneDialog } from './clone.js';
import { display, fromEvent, reserved, parseQuery, findByKey, searchPress } from './keymap.js';

/**
 * A search field that also searches by key (keymap.js): keys pressed in it (⌘B; modifiers alone
 * while it is empty or holds a search by key: ⌘, ⌥⌘) become the search, as the IDE shows them.
 * `onKey()`: after it did. ⌘V still pastes (over a search by key); a letter typed after a search
 * by modifiers starts a search by words.
 */
function keySearchField(input, onKey) {
  const keyQuery = () => parseQuery(input.value, isMac);
  input.addEventListener('keydown', (e) => {
    const free = !input.value.trim() || !!keyQuery();
    if (free && (isMac ? e.metaKey : e.ctrlKey) && e.code === 'KeyV') return;
    const t = searchPress(e, isMac, free);
    if (t) {
      e.preventDefault();
      e.stopImmediatePropagation();
      input.value = t;
      onKey();
      return;
    }
    const q = keyQuery();
    if (q && !q.key && e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) input.value = '';
  });
  input.addEventListener('paste', () => { if (keyQuery()) input.value = ''; });
}
import { h, esc, basename, dirname, fileIconClass, symIcon, fuzzy, highlight, markRange, debounce, localGet, localSet, splitter, isMac, toast } from './util.js';

export class Dialogs {
  constructor(ide) {
    this.ide = ide;
    this.overlay = document.getElementById('overlay');
    this.files = null;
    this.closeFn = null;
    this.overlay.addEventListener('mousedown', (e) => { if (e.target === this.overlay) this.close(); });
  }

  open(dialog, onClose) {
    this.close();
    this.overlay.innerHTML = '';
    this.overlay.append(dialog);
    this.overlay.hidden = false;
    this.closeFn = onClose || null;
    this.restoreFocus = document.activeElement;
  }
  close() {
    if (this.overlay.hidden) return;
    this.overlay.hidden = true;
    this.overlay.classList.remove('light');
    this.overlay.innerHTML = '';
    const fn = this.closeFn; this.closeFn = null;
    if (fn) fn();
    if (this.restoreFocus && this.restoreFocus.focus) this.restoreFocus.focus();
  }
  get isOpen() { return !this.overlay.hidden; }

  /**
   * An open dialog the mouse moves (by its title row) and resizes (the grip in its corner), so
   * what it covers can be seen; where it was and its size are kept under `key` (double-click
   * the title row: back to the middle). The overlay behind it is lighter.
   */
  movable(dlg, key) {
    const head = dlg.querySelector('.dlg-head');
    dlg.classList.add('movable');
    const initial = dlg.getAttribute('style') || '';
    this.overlay.classList.add('light');
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const place = ({ left, top, width, height }) => {
      width = clamp(width, 360, innerWidth - 8);
      height = clamp(height, 220, innerHeight - 8);
      Object.assign(dlg.style, { position: 'fixed', margin: '0', maxHeight: 'none', maxWidth: 'none', width: `${width}px`, height: `${height}px`,
        left: `${clamp(left, 80 - width, innerWidth - 80)}px`, top: `${clamp(top, 0, innerHeight - 36)}px` });
    };
    const save = () => { const r = dlg.getBoundingClientRect(); localSet(key, { left: r.left, top: r.top, width: r.width, height: r.height }); };
    const saved = localGet(key, null);
    if (saved) place(saved);
    const drag = (e, how, onMove) => {
      e.preventDefault();
      const r = dlg.getBoundingClientRect();
      place(r); // from where it is now (also out of the middle)
      document.body.classList.add('dragging', how);
      const move = (ev) => onMove(ev, r);
      const up = () => { removeEventListener('mousemove', move); removeEventListener('mouseup', up); document.body.classList.remove('dragging', how); save(); };
      addEventListener('mousemove', move);
      addEventListener('mouseup', up);
    };
    head.title = 'Drag to move; double-click: back to the middle';
    head.addEventListener('mousedown', (e) => {
      if (e.button || e.target.closest('button, input, select, a, label')) return;
      drag(e, 'move', (ev, r) => place({ left: r.left + ev.clientX - e.clientX, top: r.top + ev.clientY - e.clientY, width: r.width, height: r.height }));
    });
    head.addEventListener('dblclick', (e) => {
      if (e.target.closest('button, input, select, a, label')) return;
      dlg.setAttribute('style', initial);
      localSet(key, null);
    });
    const grip = h('div', { class: 'dlg-grip', title: 'Drag to resize' });
    grip.addEventListener('mousedown', (e) => {
      if (e.button) return;
      drag(e, 'resize', (ev, r) => place({ left: r.left, top: r.top, width: r.width + ev.clientX - e.clientX, height: r.height + ev.clientY - e.clientY }));
    });
    dlg.append(grip);
  }

  async fileList() {
    if (!this.files) this.files = await api.files();
    return this.files;
  }
  invalidateFiles() { this.files = null; }

  // ------------------------------------------------------------ list popup
  // sources: [{id, title, search(q) -> Promise<items>}] item: {icon, label(html), hint, run()}
  /**
   * A popup that searches (Search Everywhere, Recent Files, …). `keysTab`: a key press with ⌘,
   * ⌃ or ⌥ (or an F-key) in its field goes to that tab as the shortcut to find.
   */
  listPopup({ tabs, initialTab, placeholder, initialQuery = '', keysTab = null }) {
    let tabIdx = Math.max(0, tabs.findIndex((t) => t.id === initialTab));
    let items = [];
    let sel = 0;
    let seq = 0;
    const input = h('input', { placeholder, spellcheck: 'false', value: initialQuery });
    const list = h('div', { class: 'dlg-list' });
    const head = h('div', { class: 'dlg-head' });
    const foot = h('div', { class: 'dlg-foot' }, h('span', {}, '↑↓ navigate · ⏎ open · Tab switch scope · Esc close'), h('span', { class: 'spacer' }), h('span', { class: 'count' }));
    const renderHead = () => {
      head.innerHTML = '';
      head.append(h('div', { class: 'dtabs' }, ...tabs.map((t, i) => h('button', { class: i === tabIdx ? 'active' : '', onclick: () => { tabIdx = i; renderHead(); run(); input.focus(); } }, t.title))));
    };
    const render = () => {
      list.innerHTML = '';
      let lastGroup = null;
      items.forEach((it, i) => {
        if (it.group && it.group !== lastGroup) { list.append(h('div', { class: 'group' }, it.group)); lastGroup = it.group; }
        const r = h('div', { class: `row ${it.cls || ''}` + (i === sel ? ' selected' : ''), title: it.title || null, onmousemove: () => { if (sel !== i) { sel = i; mark(); } }, onclick: () => choose(i) },
          it.icon || null, h('span', { class: 'label', html: it.label }), it.hint ? h('span', { class: 'hint', html: it.hint }) : null);
        list.append(r);
      });
      if (!items.length) list.append(h('div', { class: 'empty' }, input.value ? 'Nothing found.' : 'Type to search…'));
      foot.querySelector('.count').textContent = items.length ? `${items.length} results` : '';
    };
    const mark = () => { const rows = list.querySelectorAll('.row'); rows.forEach((r, i) => r.classList.toggle('selected', i === sel)); rows[sel]?.scrollIntoView({ block: 'nearest' }); };
    const run = debounce(async () => {
      const my = ++seq;
      const q = input.value;
      const res = await tabs[tabIdx].search(q).catch((e) => { console.error(e); return []; });
      if (my !== seq) return;
      items = res; sel = 0; render();
    }, 60);
    const choose = (i) => { const it = items[i]; if (!it) return; this.close(); it.run(); };
    input.addEventListener('input', run);
    // keys pressed in the field: a search by key, in the keys' tab
    if (keysTab) keySearchField(input, () => { tabIdx = Math.max(0, tabs.findIndex((t) => t.id === keysTab)); renderHead(); run(); });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { sel = Math.min(items.length - 1, sel + 1); mark(); e.preventDefault(); }
      else if (e.key === 'ArrowUp') { sel = Math.max(0, sel - 1); mark(); e.preventDefault(); }
      else if (e.key === 'Enter') { choose(sel); e.preventDefault(); }
      else if (e.key === 'Escape') { this.close(); e.preventDefault(); }
      else if (e.key === 'Tab') { tabIdx = (tabIdx + (e.shiftKey ? tabs.length - 1 : 1)) % tabs.length; renderHead(); run(); e.preventDefault(); }
    });
    renderHead();
    const dlg = h('div', { class: 'dialog' }, head, h('div', { class: 'dlg-input' }, input), list, foot);
    this.open(dlg);
    input.focus();
    input.select();
    run();
  }

  // ------------------------------------------------------------ search everywhere
  searchEverywhere(initialTab = 'all', initialQuery = '') {
    const ide = this.ide;
    const targetOf = ide.ctx.snapshot(); // before this dialog takes the focus
    const sel = ide.editors.editor.getModel() && ide.editors.editor.getModel().getValueInRange(ide.editors.editor.getSelection());
    if (!initialQuery && sel && sel.length < 80 && !sel.includes('\n')) initialQuery = sel;
    const classes = async (q, limit = 60) => {
      const syms = await ide.intel.workspaceSymbols(q, { libraries: true });
      return syms.filter((s) => ['class', 'interface', 'enum', 'record', 'annotation', 'trait'].includes(s.kind)).slice(0, limit).map((s) => ({
        group: 'Classes',
        icon: symIcon(s.kind),
        label: highlight(s.name, fuzzy(q, s.name)?.indices) + (s.source === 'library' ? ' <span class="muted">(library)</span>' : ''),
        hint: esc(s.fqn ? s.fqn.slice(0, -s.name.length - 1) : s.container || ''),
        run: () => ide.editors.open(s.uri, { line: s.line, col: s.col }),
      }));
    };
    const files = async (q, limit = 60) => {
      const all = await this.fileList();
      let res;
      if (!q) res = ide.editors.recent.filter((r) => all.includes(r)).map((p) => ({ p, m: { indices: [] } }));
      else {
        const lineMatch = /^(.*?)(?::(\d+))?$/.exec(q);
        const query = lineMatch[1];
        res = [];
        for (const p of all) {
          const name = basename(p);
          let m = fuzzy(query, name);
          if (m) m.score += 500; else m = query.includes('/') ? fuzzy(query, p) : null;
          if (m) res.push({ p, m, name: !!fuzzy(query, name) });
        }
        res.sort((a, b) => b.m.score - a.m.score);
      }
      const line = /:(\d+)$/.exec(q)?.[1];
      return res.slice(0, limit).map(({ p, m, name }) => ({
        group: 'Files',
        icon: h('span', { class: 'ico ' + fileIconClass(p) }),
        label: name !== false && q ? highlight(basename(p), m.indices) : esc(basename(p)),
        hint: esc(dirname(p)),
        run: () => ide.editors.open(p, line ? { line: Number(line), col: 1 } : {}),
      }));
    };
    const symbols = async (q, limit = 60) => {
      if (!q) return [];
      const syms = await ide.intel.workspaceSymbols(q);
      return syms.filter((s) => ['method', 'field', 'enumConstant', 'constructor'].includes(s.kind)).slice(0, limit).map((s) => ({
        group: 'Symbols',
        icon: symIcon(s.kind),
        label: highlight(s.label || s.name, fuzzy(q, s.label || s.name)?.indices),
        hint: esc(s.container || ''),
        run: () => ide.editors.open(s.uri, { line: s.line, col: s.col }),
      }));
    };
    // actions: by name, or by key (pressed or typed: ⌘B, ⌥⌘, cmd shift o; as the Keymap searches)
    const actions = async (q) => {
      // a context menu's action: with what it would act on now; when there is nothing, it still
      // shows (that it exists, its key, where it works), and says so when chosen
      const list = ide.actions.list();
      const checks = new Map(list.map((a) => [a.id, ide.ctx.check(a, targetOf)]));
      const item = (a, label) => {
        const c = checks.get(a.id);
        const on = c.ok && a.context ? ide.ctx.describe(a.context, c.target) : '';
        return { group: 'Actions', icon: h('span', { class: 'ico' }, '⚡'), cls: c.ok ? '' : 'off', off: !c.ok, title: c.why || '',
          label: label + (on ? ` <span class="muted">— ${esc(on)}</span>` : c.ok || c.target ? '' : ` <span class="muted">needs ${esc(ide.ctx.label(a.context))}</span>`),
          hint: esc(ide.keys.label(a.id)), run: () => (c.ok ? a.run(c.target) : toast(c.why, 'warn')) };
      };
      // what applies to the selected item first, what has nothing to act on last
      const rank = (a) => (!checks.get(a.id).ok ? -2000 : ide.keys.place(a) !== 'ide' ? 150 : 0);
      const kq = parseQuery(q, isMac);
      if (kq) return findByKey(Object.fromEntries(list.map((a) => [a.id, ide.keys.key(a.id)])), kq, isMac).map((id) => list.find((a) => a.id === id)).map((a) => item(a, esc(a.label)));
      return list.map((a) => ({ a, m: fuzzy(q, a.label) })).filter((x) => x.m).sort((x, y) => y.m.score + rank(y.a) - x.m.score - rank(x.a)).slice(0, q ? 40 : 400).map(({ a, m }) => item(a, highlight(a.label, m.indices)));
    };
    this.listPopup({
      placeholder: 'Search classes, files, symbols and actions (or press a shortcut)…',
      initialTab, initialQuery, keysTab: 'actions',
      tabs: [
        { id: 'all', title: 'All', search: async (q) => { const [c, f, s, a] = await Promise.all([classes(q, 12), files(q, 12), symbols(q, 12), q ? actions(q) : []]); return [...c, ...f, ...s, ...a.filter((x) => !x.off).slice(0, 6)]; } },
        { id: 'classes', title: 'Classes', search: (q) => classes(q) },
        { id: 'files', title: 'Files', search: (q) => files(q, 100) },
        { id: 'symbols', title: 'Symbols', search: (q) => symbols(q, 100) },
        { id: 'actions', title: 'Actions', search: (q) => actions(q) },
      ],
    });
  }

  recentFiles() {
    const ide = this.ide;
    this.listPopup({
      placeholder: 'Recent files',
      tabs: [{ id: 'recent', title: 'Recent Files', search: async (q) => ide.editors.recent.map((p) => ({ p, m: fuzzy(q, basename(p)) || fuzzy(q, p) })).filter((x) => x.m).map(({ p, m }) => ({
        icon: h('span', { class: 'ico ' + fileIconClass(p) }), label: highlight(basename(p), q ? fuzzy(q, basename(p))?.indices : []), hint: esc(dirname(p)), run: () => ide.editors.open(p),
      })) }],
    });
  }

  // Chooser for several navigation targets (declarations, implementations, usages)
  async locationsPopup(title, locs) {
    const ide = this.ide;
    await ide.editors.ensureModels(locs.map((l) => l.uri));
    const items = locs.map((l) => {
      const m = window.monaco.editor.getModel(l.uri);
      const line = m ? m.getLineContent(l.range.startLineNumber) : '';
      const rel = ide.editors.relOf(l.uri) ?? basename(l.uri.path);
      return {
        icon: h('span', { class: 'ico ' + fileIconClass(rel) }),
        label: `<span class="code">${markRange(line, l.range.startColumn, l.range.endColumn)}</span>`,
        hint: esc(`${basename(rel)}:${l.range.startLineNumber}`),
        text: `${rel} ${line}`,
        run: () => ide.editors.open(l.uri, { selection: l.range }),
      };
    });
    this.listPopup({
      placeholder: 'Filter…',
      tabs: [{ id: 'locs', title: `${title} (${locs.length})`, search: async (q) => items.filter((it) => !q || fuzzy(q, it.text)) }],
    });
  }

  // ------------------------------------------------------------ find in files
  findInFiles(initial = {}) {
    const ide = this.ide;
    const saved = localGet('findOpts', {});
    const opts = { regex: false, caseSensitive: false, wholeWord: false, include: '', ...saved, ...initial };
    const ed = ide.editors.editor;
    const selText = ed.getModel() ? ed.getModel().getValueInRange(ed.getSelection()) : '';
    const input = h('input', { placeholder: 'Text to find', spellcheck: 'false', value: initial.query || (selText && !selText.includes('\n') ? selText : localGet('findQuery', '')) });
    const mask = h('input', { placeholder: 'File mask, e.g. *.java, **/service/**', spellcheck: 'false', value: opts.include, style: { flex: '0 0 230px' } });
    const toggle = (key, label, title) => {
      const b = h('button', { class: 'toggle' + (opts[key] ? ' on' : ''), title, onclick: () => { opts[key] = !opts[key]; b.classList.toggle('on', opts[key]); run(); input.focus(); } }, label);
      return b;
    };
    const list = h('div', { class: 'dlg-list' });
    const preview = h('div', { class: 'preview' });
    const previewSplit = h('div', { class: 'dlg-split', title: 'Drag: the preview’s height' });
    const status = h('span', {});
    let matches = [];
    let sel = 0;
    let seq = 0;
    const render = () => {
      list.innerHTML = '';
      matches.slice(0, 500).forEach((m, i) => {
        list.append(h('div', { class: 'row' + (i === sel ? ' selected' : ''), onclick: () => { sel = i; mark(); showPreview(); }, ondblclick: () => openMatch(i) },
          h('span', { class: 'code label', html: markRange(m.preview, m.col, m.endCol) }),
          h('span', { class: 'hint' }, `${basename(m.path)}:${m.line}`)));
      });
      if (!matches.length) list.append(h('div', { class: 'empty' }, input.value ? 'No matches.' : 'Type to search in all project files…'));
      showPreview();
    };
    const mark = () => { const rows = list.querySelectorAll('.row'); rows.forEach((r, i) => r.classList.toggle('selected', i === sel)); rows[sel]?.scrollIntoView({ block: 'nearest' }); };
    const showPreview = debounce(async () => {
      const m = matches[sel];
      preview.innerHTML = '';
      if (!m) return;
      let text;
      try { text = (await api.read(m.path)).text || ''; } catch { return; }
      const lines = text.split('\n');
      // as many lines around the match as the preview (its height can be dragged) shows
      const around = Math.max(6, Math.ceil(preview.clientHeight / 18));
      const from = Math.max(0, m.line - around), to = Math.min(lines.length, m.line + around);
      for (let i = from; i < to; i++) {
        const hit = i === m.line - 1;
        preview.append(h('div', { class: 'pl' + (hit ? ' hit' : '') }, h('span', { class: 'lnum' }, i + 1), h('span', { html: hit ? esc(lines[i].slice(0, m.col - 1)) + '<mark>' + esc(lines[i].slice(m.col - 1, m.endCol - 1)) + '</mark>' + esc(lines[i].slice(m.endCol - 1)) : esc(lines[i]) })));
      }
      preview.querySelector('.hit')?.scrollIntoView({ block: 'center' });
    }, 80);
    const openMatch = (i) => { const m = matches[i]; if (!m) return; this.close(); ide.editors.open(m.path, { line: m.line, col: m.col, endCol: m.endCol }); };
    const run = debounce(async () => {
      const my = ++seq;
      const q = input.value;
      localSet('findQuery', q);
      localSet('findOpts', { regex: opts.regex, caseSensitive: opts.caseSensitive, wholeWord: opts.wholeWord, include: mask.value });
      if (!q) { matches = []; status.textContent = ''; render(); return; }
      status.textContent = 'Searching…';
      try {
        const res = await api.search({ query: q, regex: opts.regex, caseSensitive: opts.caseSensitive, wholeWord: opts.wholeWord, include: mask.value });
        if (my !== seq) return;
        matches = res.matches; sel = 0;
        const files = new Set(matches.map((m) => m.path)).size;
        status.textContent = `${matches.length}${res.truncated ? '+' : ''} matches in ${files} files (${res.engine})`;
        this.lastFind = { q, res };
      } catch (e) { if (my !== seq) return; matches = []; status.textContent = e.message; }
      render();
    }, 200);
    input.addEventListener('input', run);
    mask.addEventListener('input', run);
    const keys = (e) => {
      if (e.key === 'ArrowDown') { sel = Math.min(matches.length - 1, sel + 1); mark(); showPreview(); e.preventDefault(); }
      else if (e.key === 'ArrowUp') { sel = Math.max(0, sel - 1); mark(); showPreview(); e.preventDefault(); }
      else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { toWindow(); e.preventDefault(); }
      else if (e.key === 'Enter') { openMatch(sel); e.preventDefault(); }
      else if (e.key === 'Escape') { this.close(); e.preventDefault(); }
    };
    input.addEventListener('keydown', keys);
    mask.addEventListener('keydown', keys);
    const toWindow = () => {
      if (!this.lastFind) return;
      this.close();
      ide.bottom.showFind(this.lastFind.q, { ...opts, include: mask.value }, this.lastFind.res);
    };
    const dlg = h('div', { class: 'dialog', style: { width: 'min(900px, 94vw)' } },
      h('div', { class: 'dlg-head' }, h('span', { class: 'title' }, 'Find in Files'), h('span', { class: 'spacer' })),
      h('div', { class: 'dlg-input' }, input, toggle('caseSensitive', 'Cc', 'Match case'), toggle('wholeWord', 'W', 'Words'), toggle('regex', '.*', 'Regex'), mask),
      list, previewSplit, preview,
      h('div', { class: 'dlg-foot' }, status, h('span', { class: 'spacer' }), h('span', {}, '⏎ open · ⌘⏎ open in Find window'), h('button', { class: 'primary', onclick: toWindow }, 'Open in Find Window')));
    this.open(dlg);
    this.movable(dlg, 'findDialog');
    splitter(previewSplit, preview, { axis: 'y', min: 60, max: 2000, invert: true, key: 'findPreviewHeight' });
    input.focus();
    input.select();
    if (input.value) run();
    else render();
  }

  // ------------------------------------------------------------ open project: a folder, or a clone
  async openFolder() {
    let dir = this.ide.project.root;
    const pathInput = h('input', { value: dir, spellcheck: 'false' });
    const list = h('div', { class: 'dlg-list', style: { minHeight: '260px' } });
    const load = async (d) => {
      try {
        const r = await api.browse(d);
        dir = r.dir; pathInput.value = r.dir;
        list.innerHTML = '';
        list.append(h('div', { class: 'row', ondblclick: () => load(r.parent), onclick: () => load(r.parent) }, h('span', { class: 'ico ico-folder' }), h('span', { class: 'label' }, '..')));
        for (const e of r.dirs) list.append(h('div', { class: 'row', onclick: () => load(e.path) }, e.module ? h('span', { class: 'ico ico-module' }, e.module === 'maven' ? 'm' : 'g') : h('span', { class: 'ico ico-folder' }), h('span', { class: 'label' }, e.name), e.module ? h('span', { class: 'hint' }, e.module) : null));
      } catch (e) { this.ide.toast(e.message, 'error'); }
    };
    pathInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') load(pathInput.value); if (e.key === 'Escape') this.close(); });
    const openIt = async () => {
      this.close();
      try { await api.openProject(dir); location.reload(); } catch (e) { this.ide.toast(e.message, 'error'); }
    };
    const recent = localGet('recentProjects', []).filter((p) => p !== this.ide.project.root);
    const dlg = h('div', { class: 'dialog' },
      h('div', { class: 'dlg-head' }, h('span', { class: 'title' }, 'Open Project'), h('span', { class: 'spacer' }), h('button', { class: 'dlg-clone', title: 'Clone one of your repositories, or any address, and open it', onclick: () => cloneDialog(this.ide) }, 'Clone from GitLab or GitHub…')),
      recent.length ? h('div', { class: 'dlg-body' }, h('label', {}, 'Recent projects'), ...recent.slice(0, 6).map((p) => h('div', { class: 'row', onclick: () => { dir = p; openIt(); } }, h('span', { class: 'ico ico-folder' }), h('span', { class: 'label' }, basename(p)), h('span', { class: 'hint' }, p)))) : null,
      h('div', { class: 'dlg-input' }, pathInput),
      list,
      h('div', { class: 'dlg-foot' }, h('span', {}, 'Pick a folder containing one or more Maven/Gradle services.'), h('span', { class: 'spacer' }), h('button', { class: 'secondary', onclick: () => this.close() }, 'Cancel'), h('button', { class: 'primary', onclick: openIt }, 'Open')));
    this.open(dlg);
    await load(dir);
    pathInput.focus();
  }

  // ------------------------------------------------------------ small dialogs
  /** `all`: the whole value selected, not only up to its last dot (a file's name). */
  prompt(title, label, value = '', kinds = null, { all = false } = {}) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (done) return; done = true; this.close(); resolve(v); };
      const input = h('input', { value, spellcheck: 'false' });
      let kind = kinds ? kinds[0] : null;
      const kindRow = kinds ? h('div', { class: 'dtabs', style: { marginTop: '8px' } }, ...kinds.map((k) => {
        const b = h('button', { class: k === kind ? 'active' : '', onclick: () => { kind = k; [...kindRow.children].forEach((c) => c.classList.toggle('active', c === b)); input.focus(); } }, k);
        return b;
      })) : null;
      const submit = () => finish(kinds ? { value: input.value.trim(), kind } : input.value.trim());
      // (prevented: closing gives the editor the focus back, and it would take the same Enter)
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } if (e.key === 'Escape') { e.preventDefault(); finish(null); } });
      const dlg = h('div', { class: 'dialog small' },
        h('div', { class: 'dlg-head' }, h('span', { class: 'title' }, title)),
        h('div', { class: 'dlg-body' }, h('label', {}, label), input, kindRow),
        h('div', { class: 'dlg-foot' }, h('span', { class: 'spacer' }), h('button', { class: 'secondary', onclick: () => finish(null) }, 'Cancel'), h('button', { class: 'primary', onclick: submit }, 'OK')));
      this.open(dlg, () => finish(null));
      input.focus();
      const dot = value.lastIndexOf('.');
      input.setSelectionRange(0, dot > 0 && !all ? dot : value.length);
    });
  }
  confirm(message, okLabel = 'OK') {
    return this.choice(message, [okLabel, 'Cancel']).then((c) => c === okLabel);
  }
  choice(message, options) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (done) return; done = true; this.close(); resolve(v); };
      const btns = options.map((o, i) => h('button', { class: i === 0 ? 'primary' : 'secondary', onclick: () => finish(o) }, o));
      const dlg = h('div', { class: 'dialog small' }, h('div', { class: 'dlg-msg' }, message), h('div', { class: 'dlg-foot' }, h('span', { class: 'spacer' }), ...btns.reverse()));
      this.open(dlg, () => finish(null));
      dlg.addEventListener('keydown', (e) => { if (e.key === 'Escape') finish(null); });
      btns[btns.length - 1].focus();
    });
  }

  /** The **?** button: the keymap. */
  shortcuts() { return this.keymap(); }

  /**
   * The actions of context menus are here too, with where they work; a key counts only there, so
   * it may be another action's elsewhere (contexts.js: keyPlace).
   *
   * The keymap (keys.js, keymap.js): every action that can have a key, searchable by its name
   * or by key, pressed or typed (⌘B finds ⌘B and ⌥⌘B; ⌥⌘ every key with both; as Search
   * Everywhere's Actions). Click a key to change it: press the
   * new one (Esc: cancel, ⌫: no key); a key another action has asks first, a key the browser
   * keeps is refused. ↺ goes back to the preset's key; *Reset all* drops every change.
   */
  keymap() {
    const ide = this.ide, keys = ide.keys;
    const targetOf = ide.ctx.snapshot();
    const all = ide.actions.list().filter((a) => keys.rebindable(a) || a.fixed);
    let editing = null; // {id, key?, clash?: [ids], error?}
    const search = h('input', { class: 'km-search', placeholder: `Search actions, or press keys: ${isMac ? '⌘, ⌥⌘, ⌥⌘B' : 'Ctrl, Ctrl+Alt, Ctrl+Alt+B'}…`, spellcheck: 'false' });
    const preset = h('select', { class: 'km-preset', title: 'Keymap preset: your own changes stay on top of it' }, ...keys.presets().map((p) => h('option', { value: p.id }, p.label)));
    const resetAll = h('button', { class: 'km-reset-all', title: 'Drop all your changes: the preset’s keys again' }, 'Reset all');
    const list = h('div', { class: 'dlg-list km-list' });
    const changed = h('span', { class: 'km-count' });
    const save = async (cfg) => {
      try { keys.set(await api.put('/api/keymap', cfg)); } catch (e) { toast(e.message, 'error'); }
      draw();
    };
    /** `id` gets `key`; the actions in `clear` (that had it) lose theirs. A key as the preset's is no change. */
    const setKey = (id, key, clear = []) => {
      const own = { ...keys.config.keys };
      for (const c of clear) { if (keys.presetKey(c) === '') delete own[c]; else own[c] = ''; }
      if (key === keys.presetKey(id)) delete own[id]; else own[id] = key;
      editing = null;
      save({ preset: keys.config.preset, keys: own });
    };
    const resetOne = (id) => { const own = { ...keys.config.keys }; delete own[id]; save({ preset: keys.config.preset, keys: own }); };
    preset.onchange = () => save({ preset: preset.value, keys: keys.config.keys });
    resetAll.onclick = () => { if (Object.keys(keys.config.keys).length) save({ preset: keys.config.preset, keys: {} }); };
    search.addEventListener('input', () => draw());
    keySearchField(search, () => draw());
    // who else has a key
    const byId = new Map(all.map((a) => [a.id, a]));
    const place = (id) => keys.place(byId.get(id));
    const placeText = (a) => (a.context && place(a.id) !== 'ide' ? ide.ctx.label(a.context).replace(/ \(.*$/, '').replace(/^an? /, '') : a.scope === 'editor' || a.builtin ? 'editor' : '');
    const holders = () => { const m = new Map(); for (const a of all) { const k = keys.key(a.id); if (k) m.set(k, [...(m.get(k) || []), a.id]); } return m; };
    const labelOf = (id) => all.find((a) => a.id === id)?.label || id;
    const draw = () => {
      preset.value = keys.config.preset;
      const n = Object.keys(keys.config.keys).length;
      changed.textContent = n ? `${n} changed` : '';
      resetAll.disabled = !n;
      const q = search.value.trim();
      const ql = q.toLowerCase();
      // by key (⌘B: also ⌥⌘B; ⌥⌘: every key with both), the closest first; else by name
      const kq = parseQuery(q, isMac);
      const rows = kq ? findByKey(Object.fromEntries(all.map((a) => [a.id, keys.key(a.id)])), kq, isMac).map((id) => all.find((a) => a.id === id))
        : all.filter((a) => !q || a.label.toLowerCase().includes(ql) || a.id.toLowerCase().includes(ql) || placeText(a).toLowerCase().includes(ql));
      const own = holders();
      list.replaceChildren(...rows.map((a) => {
        const k = keys.key(a.id);
        const same = k ? (own.get(k) || []).filter((x) => x !== a.id) : [];
        const others = same.filter((x) => place(x) === place(a.id));
        const elsewhere = same.filter((x) => place(x) !== place(a.id));
        const ed = editing?.id === a.id;
        const keyCell = a.fixed
          ? h('span', { class: 'km-key fixed', title: 'A fixed key' }, h('kbd', {}, a.fixed))
          : h('button', { class: 'km-key' + (ed ? ' editing' : ''), title: 'Change the key', onclick: (e) => { e.stopPropagation(); editing = { id: a.id }; draw(); dlg.focus(); } },
            ed ? h('span', { class: 'km-press' }, editing.key ? h('kbd', {}, display(editing.key, isMac)) : 'Press keys…') : k ? h('kbd', {}, keys.label(a.id)) : h('span', { class: 'km-none' }, 'no key'));
        const row = h('div', { class: 'row km-row' + (ed ? ' selected' : '') },
          h('span', { class: 'label', title: 'Run it', onclick: () => { if (ed) return; const c = ide.ctx.check(a, targetOf); this.close(); if (c.ok) a.run(c.target); else toast(c.why, 'warn'); } }, a.label),
          h('span', { class: 'km-scope', title: [a.context && place(a.id) !== 'ide' ? `Works on ${ide.ctx.label(a.context)}` : '', elsewhere.length ? `Elsewhere this key is: ${elsewhere.map(labelOf).join(', ')}` : ''].filter(Boolean).join('\n') || null }, placeText(a) + (elsewhere.length ? ' ⓘ' : '')),
          others.length ? h('span', { class: 'km-clash', title: 'Also: ' + others.map(labelOf).join(', ') }, '⚠') : null,
          keyCell,
          keys.isChanged(a.id) ? h('button', { class: 'km-reset', title: `Back to ${keys.presetKey(a.id) ? display(keys.presetKey(a.id), isMac) : 'no key'} (the preset’s)`, onclick: (e) => { e.stopPropagation(); resetOne(a.id); } }, '↺') : h('span', { class: 'km-reset-gap' }));
        if (!ed) return row;
        const msg = editing.error ? h('span', { class: 'km-err' }, editing.error)
          : editing.clash ? h('span', {}, h('span', { class: 'km-err' }, `${display(editing.key, isMac)} is also: ${editing.clash.map(labelOf).join(', ')}. `),
            h('button', { class: 'primary', onclick: () => setKey(a.id, editing.key, editing.clash) }, 'Assign (take it from there)'), ' ',
            h('button', { onclick: () => { editing = null; draw(); } }, 'Cancel'))
          : h('span', {}, 'Press the new keys · Esc: cancel · ⌫: no key');
        return h('div', { class: 'km-edit' }, row, h('div', { class: 'km-msg' }, msg));
      }));
      if (!rows.length) list.append(h('div', { class: 'empty' }, 'No action has that.'));
    };
    const dlg = h('div', { class: 'dialog keymap', tabindex: '-1' },
      h('div', { class: 'dlg-head' }, h('span', { class: 'title' }, 'Keymap'), preset, h('span', { class: 'spacer' }), changed, resetAll),
      h('div', { class: 'km-bar' }, search),
      list,
      h('div', { class: 'dlg-foot' }, h('span', {}, `Click a key, or “no key”, to set it. Kept with the IDE’s settings. ⌘ is Ctrl off the Mac. The browser keeps some keys (⌘W, ⌘T, ⌘N): they cannot be had.`)));
    dlg.addEventListener('keydown', (e) => {
      if (editing) {
        if (['Shift', 'Meta', 'Control', 'Alt'].includes(e.key)) return;
        e.preventDefault(); e.stopPropagation();
        const plain = !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey;
        if (e.key === 'Escape' && plain) { editing = null; draw(); return; }
        if (e.key === 'Backspace' && plain) return setKey(editing.id, '');
        if (editing.clash && e.key === 'Enter' && plain) return setKey(editing.id, editing.key, editing.clash);
        const k = fromEvent(e, isMac);
        if (!k) return;
        const why = k !== keys.presetKey(editing.id) && reserved(k, isMac); // its own (⌦ in the tree) it may have back
        if (why) { editing = { id: editing.id, key: k, error: `${display(k, isMac)}: ${why}` }; draw(); return; }
        const clash = (holders().get(k) || []).filter((x) => x !== editing.id && place(x) === place(editing.id));
        if (clash.length) { editing = { id: editing.id, key: k, clash }; draw(); return; }
        return setKey(editing.id, k);
      }
      if (e.key === 'Escape') this.close();
    });
    this.open(dlg);
    draw();
    search.focus();
  }

}
