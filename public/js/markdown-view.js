// Markdown files: a row above the text with Source | Split | Preview. The preview is the file
// as it is in the editor (unsaved changes too), with Mermaid diagrams, coloured code and the
// project's images; in Split, both sides scroll together.
//
// The file may come from anywhere (a cloned project), and this page can write files and run
// programs: its HTML is cleaned by DOMPurify, nothing in it runs, its images come from the
// project or by https only, and a link opens a file of the project or a new browser tab.
//
// marked, DOMPurify and Mermaid are npm packages, loaded with the first preview (Mermaid with
// the first diagram).

import { api, rel as urlOf } from './api.js';
import { h, debounce, localGet, localSet, basename } from './util.js';
import { langId } from './markdown.js';
import { toHtml, slug, target, between } from './md-doc.js';

const monaco = window.monaco;
const MODES = [
  ['source', 'Source', 'The text alone', '<path d="M2 4h12M2 8h8M2 12h10"/>'],
  ['split', 'Split', 'The text and the preview, side by side', '<rect x="1.5" y="2.5" width="13" height="11" rx="1.5"/><path d="M8 2.5v11"/>'],
  ['preview', 'Preview', 'The rendered document alone', '<path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/>'],
];
const ALERTS = { NOTE: 'Note', TIP: 'Tip', IMPORTANT: 'Important', WARNING: 'Warning', CAUTION: 'Caution' };

export const isMarkdown = (tab) => !!tab && tab.kind !== 'diff' && /\.(md|markdown)$/i.test(tab.rel ?? tab.uri.path);

let libs = null;
const loadLibs = () => (libs ||= Promise.all([import(urlOf('lib/marked/marked.esm.js')), import(urlOf('lib/dompurify/purify.es.mjs'))])
  .then(([marked, purify]) => ({ marked, clean: cleaner(purify.default) })));
let mermaidLib = null;
const loadMermaid = () => (mermaidLib ||= import(urlOf('lib/mermaid/mermaid.esm.min.mjs')).then((m) => m.default));

/** The file's HTML -> a fragment without anything that runs, loads or covers the page. */
function cleaner(DOMPurify) {
  const p = DOMPurify(window); // its own: the hook is not for others
  p.addHook('afterSanitizeAttributes', (el) => {
    // no image loads before images() has seen where it comes from
    if (el.tagName !== 'IMG') return;
    el.setAttribute('data-src', el.getAttribute('src') || '');
    el.removeAttribute('src');
  });
  return (html) => p.sanitize(html, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['style', 'form', 'button', 'textarea', 'select', 'video', 'audio', 'source', 'dialog'],
    FORBID_ATTR: ['style', 'srcset', 'background', 'popover', 'popovertarget', 'tabindex', 'autofocus', 'contenteditable'],
    SANITIZE_NAMED_PROPS: true, // ids and names get a prefix: none can be one of the IDE's
    RETURN_DOM_FRAGMENT: true,
  });
}

export class MarkdownView {
  constructor(ide) {
    this.ide = ide;
    this.tab = null;
    this.wrap = document.getElementById('editor-wrap');
    this.images = new Map(); // a project image's path -> Promise of its blob URL (failed: until the file changes)
    this.diagrams = new Map(); // theme + text -> {svg} | {error}
    this.seq = 0;
    this.leads = 'editor'; // the side the person scrolls; the other follows
    this.goal = null; // {line} | {anchor}: where the preview goes once it is drawn

    this.buttons = MODES.map(([mode, label, title, svg]) => h('button', {
      type: 'button', title, 'data-mode': mode, onclick: () => this.setMode(mode),
      html: `<svg viewBox="0 0 16 16" aria-hidden="true">${svg}</svg><span>${label}</span>`,
    }));
    this.bar = h('div', { id: 'mdbar' }, h('span', { class: 'muted' }, 'Markdown'), h('span', { class: 'spacer' }),
      h('div', { class: 'md-modes', role: 'group', 'aria-label': 'Markdown view' }, this.buttons));
    this.split = h('div', { id: 'mdsplit', class: 'splitter v', onmousedown: (e) => this.dragSplit(e), ondblclick: () => this.setSplit(50) });
    this.page = h('div', { class: 'mdv' });
    this.el = h('div', { id: 'mdpreview', tabindex: '0' }, this.page);
    this.wrap.append(this.bar, this.split, this.el);
    this.setSplit(localGet('md.split', 50));

    const { editor } = ide.editors;
    const lead = (el, side) => { for (const ev of ['wheel', 'pointerdown', 'keydown', 'touchstart']) el.addEventListener(ev, () => { this.leads = side; }, { capture: true, passive: true }); };
    lead(document.getElementById('editor'), 'editor');
    lead(this.el, 'preview');
    editor.onDidScrollChange((e) => { if (e.scrollTopChanged && this.leads === 'editor') this.followEditor(); });
    this.el.addEventListener('scroll', () => { if (this.leads === 'preview') this.followPreview(); });
    this.el.addEventListener('click', (e) => this.click(e));
    // pictures arriving, the pane's width: every height is another
    new ResizeObserver(() => { this.marks = null; if (this.leads === 'editor') this.followEditor(); }).observe(this.page);
    new MutationObserver(() => { if (this.page.querySelector('.md-mermaid')) this.render(); }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

    this.renderSoon = debounce(() => this.render(), 200);
    ide.editors.on('active', (tab) => { if (!tab) this.show(null); });
    ide.socket.on('fs', ({ changes }) => {
      const gone = changes.filter((c) => this.images.has(c.path));
      for (const c of gone) { this.images.get(c.path).then((u) => URL.revokeObjectURL(u), () => {}); this.images.delete(c.path); }
      if (gone.length) this.renderSoon();
    });
  }

  // ------------------------------------------------------------ which view
  /** The tab's view; a file not switched yet opens in the one chosen last. */
  modeOf(tab) { return !isMarkdown(tab) ? null : tab.mdMode || localGet('md.mode', 'split'); }
  get mode() { return this.modeOf(this.tab); }
  /** Only the preview shows: the text under it must not change unseen. */
  previewOnly(tab = this.tab) { return this.modeOf(tab) === 'preview'; }

  setMode(mode) {
    if (!isMarkdown(this.tab) || !MODES.some(([m]) => m === mode)) return;
    this.tab.mdMode = mode;
    localSet('md.mode', mode);
    this.ide.editors.applyReadOnly();
    this.show(this.tab);
    this.ide.editors.focus();
  }

  /** The editor shows this tab now (null: none). */
  show(tab) {
    this.tab = isMarkdown(tab) ? tab : null;
    const mode = this.mode;
    for (const [m] of MODES) this.wrap.classList.toggle('md-' + m, mode === m);
    for (const b of this.buttons) b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
    this.ide.editors.editor.layout(); // its new size now, not at its next look: scrolling needs it
    this.listener?.dispose();
    this.listener = null;
    this.renderSoon.cancel();
    this.goal = null;
    this.leads = 'editor';
    this.seq++; // a drawing on its way is for another tab
    if (this.shownFor !== this.tab) { this.page.replaceChildren(); this.marks = null; this.shownFor = this.tab; }
    if (!this.tab || mode === 'source') return;
    this.listener = this.tab.model.onDidChangeContent(() => this.renderSoon());
    this.render();
  }

  setSplit(percent) { this.at = Math.min(85, Math.max(15, percent)); this.wrap.style.setProperty('--md-at', this.at + '%'); this.ide.editors.editor.layout(); }
  dragSplit(e) {
    e.preventDefault();
    const box = this.wrap.getBoundingClientRect();
    this.split.classList.add('drag');
    const move = (ev) => this.setSplit(((ev.clientX - box.left) / box.width) * 100);
    const up = () => { this.split.classList.remove('drag'); removeEventListener('mousemove', move); removeEventListener('mouseup', up); localSet('md.split', this.at); };
    addEventListener('mousemove', move);
    addEventListener('mouseup', up);
  }

  // ------------------------------------------------------------ drawing
  async render() {
    const tab = this.tab;
    if (!tab || this.mode === 'source' || tab.model.isDisposed()) return;
    const seq = ++this.seq;
    let lib;
    try { lib = await loadLibs(); } catch (e) {
      console.error(e);
      if (seq === this.seq) this.page.replaceChildren(h('p', { class: 'md-problem' }, 'The preview’s packages are missing: run ', h('code', {}, 'npm install'), ' in the IDE’s folder, restart the IDE and reload this page.'));
      return;
    }
    if (seq !== this.seq) return;
    const { yaml, html } = toHtml(lib.marked, tab.model.getValue());
    const doc = lib.clean(html);
    if (yaml) doc.prepend(h('pre', { class: 'md-front', 'data-line': '1' }, h('code', { class: 'language-yaml' }, yaml)));
    const drawings = this.finish(doc, tab);

    const open = [...this.page.querySelectorAll('details')].map((d) => d.open);
    [...doc.querySelectorAll('details')].forEach((d, i) => { if (open[i] !== undefined) d.open = open[i]; });
    const top = this.el.scrollTop;
    this.page.replaceChildren(doc);
    this.marks = null;
    this.el.scrollTop = top;
    this.arrive();
    for (const draw of drawings) {
      await draw();
      if (seq !== this.seq) return;
    }
    if (drawings.length) { this.marks = null; this.arrive(); }
    this.goal = null;
  }

  /** Where the preview should be: at the place asked for, else where the editor is. */
  arrive() {
    if (this.goal) { this.leads = 'preview'; this.goTo(this.goal); } else if (this.leads === 'editor') this.followEditor();
  }

  /** Anchors, images, code, diagrams; returns what is still to draw. */
  finish(doc, tab) {
    const seen = new Map();
    for (const el of doc.querySelectorAll('h1, h2, h3, h4, h5, h6')) el.dataset.slug = slug(el.textContent, seen);
    for (const img of doc.querySelectorAll('img')) this.image(img, tab);
    for (const a of doc.querySelectorAll('a[href]')) {
      const to = target(a.getAttribute('href'), tab.rel);
      if (to?.url) { a.target = '_blank'; a.rel = 'noopener noreferrer'; a.title ||= to.url; } else if (to) a.title ||= to.rel != null ? `Open ${to.rel || 'the project’s folder'}${to.line ? ` at line ${to.line}` : ''}` : `Go to #${to.anchor}`;
      else { a.classList.add('md-dead'); a.title = 'Leads outside the project'; }
    }
    for (const t of doc.querySelectorAll('table')) { const box = h('div', { class: 'md-scroll' }); t.replaceWith(box); box.append(t); }
    for (const box of doc.querySelectorAll('input')) { box.disabled = true; box.closest('li')?.classList.add('md-task'); }
    for (const q of doc.querySelectorAll('blockquote')) this.alert(q);
    const drawings = [];
    const before = [...this.page.querySelectorAll('.md-mermaid')];
    for (const code of doc.querySelectorAll('pre > code')) {
      const lang = /(?:^|\s)language-(\S+)/.exec(code.className)?.[1] || '';
      const text = code.textContent.replace(/\n$/, '');
      if (lang.toLowerCase() === 'mermaid') {
        const pre = code.parentElement;
        const box = h('div', { class: 'md-mermaid', 'data-line': pre.dataset.line });
        pre.replaceWith(box);
        const draw = this.diagram(box, text, before[drawings.length]);
        drawings.push(draw);
        continue;
      }
      const id = langId(lang);
      if (id) monaco.editor.colorize(text, id, { tabSize: 4 }).then((html) => { code.innerHTML = html; }).catch(() => {});
    }
    return drawings;
  }

  /** `> [!NOTE]`: a note, as on GitHub. */
  alert(q) {
    const p = q.querySelector(':scope > p:first-child');
    const m = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\n|$)/.exec(p?.firstChild?.nodeType === 3 ? p.firstChild.data : '');
    if (!m) return;
    p.firstChild.data = p.firstChild.data.slice(m[0].length);
    if (p.firstElementChild?.tagName === 'BR' && !p.firstChild.data) p.firstElementChild.remove();
    if (!p.textContent.trim() && !p.children.length) p.remove();
    q.className = 'md-alert md-alert-' + m[1].toLowerCase();
    q.prepend(h('p', { class: 'md-alert-title' }, ALERTS[m[1]]));
  }

  image(img, tab) {
    const src = img.dataset.src;
    delete img.dataset.src;
    const missing = (why) => { img.replaceWith(h('span', { class: 'md-noimg', title: why }, `🖼 ${img.alt || basename(src) || 'image'}`)); };
    if (/^data:image\//i.test(src)) { img.src = src; return; }
    const to = target(src, tab.rel);
    if (to?.url) {
      if (!/^https:/i.test(to.url)) return missing(`Not loaded: ${src} (images come from the project or by https)`);
      img.loading = 'lazy';
      img.referrerPolicy = 'no-referrer';
      img.src = to.url;
      return;
    }
    if (to?.rel == null) return missing(`Not in the project: ${src}`);
    if (!this.images.has(to.rel)) {
      this.images.set(to.rel, fetch(urlOf('api/file/image?path=' + encodeURIComponent(to.rel)), { headers: { 'X-IDE': '1' } })
        .then(async (r) => { if (!r.ok) throw new Error(r.status === 404 ? `No such file: ${to.rel}` : `${to.rel}: ${(await r.json().catch(() => null))?.error || r.statusText}`); return URL.createObjectURL(await r.blob()); }));
    }
    this.images.get(to.rel).then((url) => { img.src = url; }, (e) => missing(e.message));
  }

  /** A diagram: at once when it was drawn before, else the returned function draws it. */
  diagram(box, text, previous) {
    const theme = document.documentElement.dataset.theme === 'light' ? 'default' : 'dark';
    const key = theme + '\n' + text;
    const put = ({ svg, error }) => {
      if (svg) box.innerHTML = svg;
      else box.replaceChildren(h('div', { class: 'md-problem' }, 'Mermaid: ' + error), h('pre', {}, h('code', {}, text)));
    };
    const known = this.diagrams.get(key);
    if (known) { put(known); return async () => {}; }
    // while it is drawn, the one it replaces: nothing jumps while typing
    if (previous) box.append(...previous.cloneNode(true).childNodes);
    return async () => {
      let out;
      try {
        const mermaid = await loadMermaid();
        mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme, suppressErrorRendering: true, fontFamily: getComputedStyle(this.page).fontFamily });
        out = { svg: (await mermaid.render('mdm' + Math.random().toString(36).slice(2), text)).svg };
      } catch (e) { out = { error: String(e?.message || e) }; }
      if (this.diagrams.size > 100) this.diagrams.delete(this.diagrams.keys().next().value);
      this.diagrams.set(key, out);
      put(out);
    };
  }

  // ------------------------------------------------------------ going somewhere
  /** To a line of the file (a search hit, a link with #L10), or a heading's anchor. */
  reveal(goal) {
    if (!this.tab || this.mode === 'source') {
      if (this.tab && goal.anchor) this.revealSource(goal.anchor);
      return;
    }
    this.goal = goal;
    if (this.page.childElementCount) this.arrive();
  }
  /** A heading in the source, when no preview shows. */
  revealSource(anchor) {
    const seen = new Map();
    const lines = this.tab.model.getLinesContent();
    let fence = null;
    for (let i = 0; i < lines.length; i++) {
      const f = /^\s*(```+|~~~+)/.exec(lines[i]);
      if (f) { if (!fence) fence = f[1]; else if (f[1].startsWith(fence)) fence = null; continue; }
      const m = !fence && /^#{1,6}\s+(.*?)\s*#*$/.exec(lines[i]);
      if (m && slug(m[1].replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[`*]/g, ''), seen) === anchor) { this.ide.editors.editor.revealLineNearTop(i + 1); this.ide.editors.editor.setPosition({ lineNumber: i + 1, column: 1 }); return; }
    }
  }
  goTo({ line, anchor }) {
    let el;
    if (anchor) {
      const id = 'user-content-' + anchor;
      const all = [...this.page.querySelectorAll('[data-slug], [id], a[name]')];
      el = all.find((x) => x.dataset.slug === anchor) || all.find((x) => x.id === id || x.getAttribute('name') === id) || all.find((x) => x.dataset.slug === anchor.toLowerCase());
      if (!el) return;
      for (let d = el.closest('details:not([open])'); d; d = d.parentElement.closest('details:not([open])')) d.open = true;
      this.el.scrollTop = this.topOf(el) - 12;
    } else {
      for (const x of this.page.querySelectorAll('[data-line]')) if (Number(x.dataset.line) <= line) el = x;
      if (!el) return;
      this.el.scrollTop = between(this.places(), line) - this.el.clientHeight / 3;
      el.classList.add('md-hit');
      setTimeout(() => el.classList.remove('md-hit'), 900);
    }
    this.followPreview();
  }

  async click(e) {
    const a = e.target.closest?.('a[href]');
    if (!a) return;
    // a diagram's links too: only to where a link of the file may go
    const to = target(a.getAttribute('href') ?? a.getAttribute('xlink:href'), this.tab?.rel);
    if (to?.url) { if (a.target !== '_blank') { e.preventDefault(); window.open(to.url, '_blank', 'noopener,noreferrer'); } return; }
    e.preventDefault();
    if (!to) return;
    if (to.rel == null) return this.reveal({ anchor: to.anchor });
    const { editors, tree, dialogs } = this.ide;
    // a folder: shown in the project tree
    const files = dialogs.files || (dialogs.files = await api.files().catch(() => null));
    if (files && !files.includes(to.rel) && (!to.rel || files.some((f) => f.startsWith(to.rel + '/')))) { this.ide.showSide('project'); tree.reveal(to.rel, { focus: true }); return; }
    const tab = await editors.open(to.rel, to.line ? { line: to.line } : {});
    if (tab && to.anchor && isMarkdown(tab) && this.tab === tab) this.reveal({ anchor: to.anchor });
  }

  // ------------------------------------------------------------ scrolling together
  topOf(el) { return el.getBoundingClientRect().top - this.el.getBoundingClientRect().top + this.el.scrollTop; }
  /** [line, top] of the preview's blocks, both growing. */
  places() {
    if (this.marks) return this.marks;
    const marks = [[1, 0]];
    for (const el of this.page.querySelectorAll('[data-line]')) {
      if (!el.offsetParent) continue; // in a closed <details>
      const at = [Number(el.dataset.line), this.topOf(el)];
      const last = marks[marks.length - 1];
      if (at[0] > last[0] && at[1] > last[1]) marks.push(at);
    }
    const end = (this.tab?.model.getLineCount() || 1) + 1;
    const last = marks[marks.length - 1];
    if (end > last[0] && this.el.scrollHeight > last[1]) marks.push([end, this.el.scrollHeight]);
    return (this.marks = marks);
  }
  get following() { return !!this.tab && this.mode !== 'source' && this.page.childElementCount > 0 && !this.goal; }
  followEditor() {
    if (!this.following) return;
    const ed = this.ide.editors.editor;
    if (ed.getModel() !== this.tab.model) return;
    const top = ed.getScrollTop();
    // at an end, the other side too
    if (top <= 0) { this.el.scrollTop = 0; return; }
    if (top >= ed.getScrollHeight() - ed.getLayoutInfo().height - 1) { this.el.scrollTop = this.el.scrollHeight; return; }
    const line = ed.getVisibleRanges()[0]?.startLineNumber || 1;
    const from = ed.getTopForLineNumber(line), to = ed.getTopForLineNumber(line + 1);
    const part = to > from ? Math.min(1, Math.max(0, (top - from) / (to - from))) : 0;
    this.el.scrollTop = between(this.places(), line + part);
  }
  followPreview() {
    if (!this.tab || this.mode === 'source' || !this.page.childElementCount) return;
    const ed = this.ide.editors.editor;
    if (ed.getModel() !== this.tab.model) return;
    const top = this.el.scrollTop;
    const type = monaco.editor.ScrollType.Immediate;
    if (top <= 0) return ed.setScrollTop(0, type);
    if (top >= this.el.scrollHeight - this.el.clientHeight - 1) return ed.setScrollTop(ed.getScrollHeight(), type);
    const at = between(this.places(), top, 1);
    const line = Math.floor(at);
    const from = ed.getTopForLineNumber(line), to = ed.getTopForLineNumber(line + 1);
    ed.setScrollTop(from + (to - from) * (at - line), type);
  }
}
