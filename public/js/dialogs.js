// Popups: Search Everywhere (classes / files / symbols / actions),
// Recent Files, Find in Files with live preview, Open Folder, and small
// prompt / confirm / choice dialogs.

import { api } from './api.js';
import { h, esc, basename, dirname, fileIconClass, symIcon, fuzzy, highlight, markRange, debounce, localGet, localSet, splitter } from './util.js';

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
  listPopup({ tabs, initialTab, placeholder, initialQuery = '' }) {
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
        const r = h('div', { class: 'row' + (i === sel ? ' selected' : ''), onmousemove: () => { if (sel !== i) { sel = i; mark(); } }, onclick: () => choose(i) },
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
    const actions = async (q) => {
      return ide.actions.list().map((a) => ({ a, m: fuzzy(q, a.label) })).filter((x) => x.m).sort((a, b) => b.m.score - a.m.score).slice(0, 40).map(({ a, m }) => ({
        group: 'Actions', icon: h('span', { class: 'ico' }, '⚡'), label: highlight(a.label, m.indices), hint: esc(a.key || ''), run: () => a.run(),
      }));
    };
    this.listPopup({
      placeholder: 'Search classes, files, symbols and actions…',
      initialTab, initialQuery,
      tabs: [
        { id: 'all', title: 'All', search: async (q) => { const [c, f, s, a] = await Promise.all([classes(q, 12), files(q, 12), symbols(q, 12), q ? actions(q) : []]); return [...c, ...f, ...s, ...a.slice(0, 6)]; } },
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

  // ------------------------------------------------------------ open folder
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
      h('div', { class: 'dlg-head' }, h('span', { class: 'title' }, 'Open Folder'), h('span', { class: 'spacer' })),
      recent.length ? h('div', { class: 'dlg-body' }, h('label', {}, 'Recent projects'), ...recent.slice(0, 6).map((p) => h('div', { class: 'row', onclick: () => { dir = p; openIt(); } }, h('span', { class: 'ico ico-folder' }), h('span', { class: 'label' }, basename(p)), h('span', { class: 'hint' }, p)))) : null,
      h('div', { class: 'dlg-input' }, pathInput),
      list,
      h('div', { class: 'dlg-foot' }, h('span', {}, 'Pick a folder containing one or more Maven/Gradle services.'), h('span', { class: 'spacer' }), h('button', { class: 'secondary', onclick: () => this.close() }, 'Cancel'), h('button', { class: 'primary', onclick: openIt }, 'Open')));
    this.open(dlg);
    await load(dir);
    pathInput.focus();
  }

  // ------------------------------------------------------------ small dialogs
  prompt(title, label, value = '', kinds = null) {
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
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); if (e.key === 'Escape') finish(null); });
      const dlg = h('div', { class: 'dialog small' },
        h('div', { class: 'dlg-head' }, h('span', { class: 'title' }, title)),
        h('div', { class: 'dlg-body' }, h('label', {}, label), input, kindRow),
        h('div', { class: 'dlg-foot' }, h('span', { class: 'spacer' }), h('button', { class: 'secondary', onclick: () => finish(null) }, 'Cancel'), h('button', { class: 'primary', onclick: submit }, 'OK')));
      this.open(dlg, () => finish(null));
      input.focus();
      const dot = value.lastIndexOf('.');
      input.setSelectionRange(0, dot > 0 ? dot : value.length);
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

  shortcuts() {
    const rows = this.ide.actions.list().filter((a) => a.key);
    const dlg = h('div', { class: 'dialog' },
      h('div', { class: 'dlg-head' }, h('span', { class: 'title' }, 'Keyboard Shortcuts'), h('span', { class: 'spacer' })),
      h('div', { class: 'dlg-list', style: { padding: '6px 0' } }, ...rows.map((a) => h('div', { class: 'row', onclick: () => { this.close(); a.run(); } }, h('span', { class: 'label' }, a.label), h('span', { class: 'hint' }, h('kbd', {}, a.key))))),
      h('div', { class: 'dlg-foot' }, h('span', {}, 'Mac keymap shown; on Windows/Linux use Ctrl for ⌘. Browser-reserved keys (⌘W, ⌘T, ⌘N) cannot be captured, so use ⌥W to close a tab.')));
    this.open(dlg);
    dlg.tabIndex = -1;
    dlg.focus();
    dlg.addEventListener('keydown', (e) => { if (e.key === 'Escape') this.close(); });
  }
}
