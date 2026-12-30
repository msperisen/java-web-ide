// A merge request's review threads inside a code editor (the MR's diff, or the file itself):
// one box per line under that line, with the whole discussion as Markdown (long ones folded),
// and in place: Reply, Edit (your own comments), Resolve / Reopen, and Ask AI (its answer in
// the box, with "Post as reply"). Nothing is posted unless you click to.
//
// Each box is an overlay widget over a view zone that keeps the room for it (the zone's height
// follows the box), so it takes the keyboard and the mouse as any page element does.

import { h, toast } from './util.js';
import { renderMarkdown } from './markdown.js';
import { renderBlocks } from './ai.js';

const ago = (t) => {
  if (!t) return '';
  const s = (Date.now() - new Date(t).getTime()) / 1000;
  return s < 90 ? 'just now' : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : s < 3888000 ? `${Math.round(s / 86400)} days ago` : new Date(t).toLocaleDateString();
};
let seq = 0;

export class ThreadBoxes {
  /** mr: the MergeRequests window; ed: a code editor (a diff's side, or the editor). */
  constructor(mr, ed) {
    this.mr = mr;
    this.ed = ed;
    this.boxes = []; // {line, threads, el, zoneDom, zoneId, widget, height}
    this.subs = [
      ed.onDidScrollChange(() => this.placeAll()),
      ed.onDidLayoutChange(() => this.placeAll()),
      ed.onDidChangeModel(() => this.clear()),
    ];
  }
  dispose() { this.clear(); for (const s of this.subs) s.dispose(); }
  clear() {
    if (!this.boxes.length) return;
    this.ed.changeViewZones((acc) => { for (const b of this.boxes) acc.removeZone(b.zoneId); });
    for (const b of this.boxes) { this.ed.removeOverlayWidget(b.widget); b.ro?.disconnect(); }
    this.boxes = [];
  }
  /** The threads to show: [{thread, line}] (line: in this editor's model). */
  set(items) {
    this.clear();
    const model = this.ed.getModel();
    if (!model || !items.length) return;
    const byLine = new Map();
    for (const it of items) {
      const line = Math.max(1, Math.min(model.getLineCount(), it.line));
      if (!byLine.has(line)) byLine.set(line, []);
      byLine.get(line).push(it.thread);
    }
    for (const [line, threads] of [...byLine].sort((a, b) => a[0] - b[0])) {
      const b = { line, threads, height: 40, id: `mr.box.${++seq}` };
      b.el = h('div', { class: 'mrb' });
      b.zoneDom = h('div', { class: 'mrb-zone' });
      b.widget = { getId: () => b.id, getDomNode: () => b.el, getPosition: () => null };
      // the box takes its keys (Monaco's keybindings would otherwise act on the editor)
      b.el.addEventListener('keydown', (e) => e.stopPropagation());
      this.ed.addOverlayWidget(b.widget);
      this.draw(b);
      this.boxes.push(b);
    }
    this.ed.changeViewZones((acc) => {
      for (const b of this.boxes) {
        b.zone = { afterLineNumber: b.line, heightInPx: b.height, domNode: b.zoneDom, suppressMouseDown: true };
        b.zoneId = acc.addZone(b.zone);
      }
    });
    for (const b of this.boxes) {
      b.ro = new ResizeObserver(() => this.fit(b));
      b.ro.observe(b.el);
    }
    requestAnimationFrame(() => { for (const b of this.boxes) this.fit(b); this.placeAll(); });
  }
  /** The zone's height follows its box. */
  fit(b) {
    const hgt = Math.ceil(b.el.offsetHeight) + 8;
    if (!hgt || Math.abs(hgt - b.height) < 2 || !b.zone) return this.place(b);
    b.height = hgt;
    b.zone.heightInPx = hgt;
    this.ed.changeViewZones((acc) => acc.layoutZone(b.zoneId));
    this.placeAll();
  }
  placeAll() { for (const b of this.boxes) this.place(b); }
  place(b) {
    const li = this.ed.getLayoutInfo();
    const lh = this.ed.getOption(monaco.editor.EditorOption.lineHeight);
    const top = this.ed.getTopForLineNumber(b.line) + lh - this.ed.getScrollTop() + 3;
    const visible = top + b.height > 0 && top < li.height;
    // a narrow editor (an inline diff, a split view): the box over the line numbers too
    const narrow = li.contentWidth < 260;
    const left = narrow ? 4 : li.contentLeft + 4;
    Object.assign(b.el.style, {
      display: visible ? '' : 'none',
      top: top + 'px',
      left: left + 'px',
      width: Math.max(120, Math.min(900, li.width - left - li.verticalScrollbarWidth - 10)) + 'px',
    });
  }
  /** Redraw every box (after a reply or an AI answer: the threads come anew through set()). */
  redraw() { for (const b of this.boxes) this.draw(b); }

  // ------------------------------------------------------------------ one box
  draw(b) {
    b.el.replaceChildren(...b.threads.map((t) => this.threadEl(b, t)));
  }
  threadEl(b, t) {
    const mr = this.mr;
    const st = mr.boxState(t.id); // {folded, open: 'reply' | 'edit:<id>' | 'ask', draft, ask: job}
    const el = h('div', { class: 'mrb-thread' + (t.resolved ? ' resolved' : '') });
    const redraw = () => this.draw(b);
    el.append(h('div', { class: 'mrb-head' },
      h('button', { class: 'mrb-fold', title: st.folded ? 'Show the thread' : 'Fold it to one line', onclick: () => { st.folded = !st.folded; redraw(); } }, st.folded ? '▸' : '▾'),
      h('b', {}, t.notes[0]?.author || '?'),
      h('span', { class: 'muted' }, ` · ${ago(t.notes[0]?.created)}${t.notes.length > 1 ? ` · ${t.notes.length} comments` : ''}`),
      t.outdated ? h('span', { class: 'mr-badge outdated', title: 'On an older version of the code' }, 'outdated') : null,
      t.resolvable ? h('span', { class: 'mr-badge ' + (t.resolved ? 'resolved' : 'unresolved') }, t.resolved ? 'resolved' : 'open') : null,
      st.folded ? h('span', { class: 'mrb-peek' }, t.notes.at(-1)?.body.replace(/\s+/g, ' ').slice(0, 140)) : null,
      h('span', { class: 'spacer' }),
      h('button', { class: 'mr-link', title: 'This thread in the Merge Requests window', onclick: () => mr.showThread(t.id) }, '↗')));
    if (st.folded) return el;
    for (const n of t.notes) {
      const editing = st.open === `edit:${n.id}`;
      const mine = mr.cur?.me && n.author === mr.cur.me;
      const body = h('div', { class: 'mrb-body' + (st.full?.has(n.id) ? ' full' : '') }, mr.md(n.body));
      const note = h('div', { class: 'mrb-note' },
        h('div', { class: 'mrb-note-head' }, h('b', {}, n.author || '?'), h('span', { class: 'muted' }, ' · ' + ago(n.created)),
          mine && !editing ? h('button', { class: 'mr-link', onclick: () => { st.open = `edit:${n.id}`; st.draft = n.body; redraw(); } }, 'Edit') : null,
          !editing && mr.canDelete(t, n) ? h('button', { class: 'mr-link mr-del', title: 'Delete your comment', onclick: () => mr.deleteNote(t, n) }, 'Delete') : null),
        editing ? this.form(st, { value: n.body, label: 'Save', placeholder: 'Your comment…', run: (text) => mr.editNote(t, n, text), cancel: redraw }) : body);
      el.append(note);
      // a long comment folded, "more" opens it
      if (!editing) requestAnimationFrame(() => {
        if (body.scrollHeight > body.clientHeight + 4 && !body.classList.contains('full')) {
          body.classList.add('clipped');
          note.append(h('button', { class: 'mr-link mrb-more', onclick: () => { (st.full ||= new Set()).add(n.id); redraw(); } }, 'Show all'));
        }
      });
    }
    // the AI's answer to a question about this thread
    if (st.ask && (st.ask.blocks?.length || st.ask.running || st.ask.error)) el.append(this.askEl(st, t, redraw));
    if (st.open === 'reply') el.append(this.form(st, { value: st.draft || '', label: 'Reply', placeholder: 'Reply…  (⌘⏎ to post, esc to cancel)', run: (text) => mr.reply(t, text), cancel: redraw }));
    else if (st.open === 'ask') el.append(this.form(st, { value: '', label: 'Ask', ai: true, placeholder: 'Ask the AI about this thread or its code…  (⌘⏎, esc to cancel)', run: (text) => { st.open = null; mr.askThread(t, text, redraw); return true; }, cancel: redraw }));
    else el.append(h('div', { class: 'mrb-actions' },
      h('button', { class: 'mr-link', onclick: () => { st.open = 'reply'; st.draft = ''; redraw(); } }, 'Reply'),
      t.resolvable ? h('button', { class: 'mr-link', onclick: () => mr.resolve(t, !t.resolved) }, t.resolved ? 'Reopen' : 'Resolve') : null,
      h('button', { class: 'mr-link mrb-ai', title: 'Ask the AI about this thread (nothing is posted)', onclick: () => { st.open = 'ask'; redraw(); } }, '✦ Ask AI'),
      h('button', { class: 'mr-link mrb-ai', title: 'The AI suggests a reply (nothing is posted)', onclick: () => mr.askThread(t, '', redraw) }, '✦ Suggest a reply')));
    return el;
  }
  form(st, { value, label, placeholder, run, cancel, ai = false }) {
    const ta = h('textarea', { class: 'mr-input mrb-input', rows: 3, placeholder });
    ta.value = value;
    const go = async () => {
      const text = ta.value.trim();
      if (!text) return;
      btn.disabled = true;
      const ok = await run(text);
      btn.disabled = false;
      if (ok !== false) { st.open = null; st.draft = ''; }
    };
    const btn = h('button', { class: 'btn-primary', onclick: go }, label);
    ta.addEventListener('input', () => { st.draft = ta.value; });
    ta.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); go(); }
      if (e.key === 'Escape') { e.preventDefault(); st.open = null; cancel(); }
    });
    setTimeout(() => ta.focus(), 0);
    return h('div', { class: 'mrb-form' + (ai ? ' ai' : '') }, ta,
      h('div', { class: 'mr-row-btns' }, h('span', { class: 'muted' }, ai ? '✦ the AI only answers here' : 'Markdown'), h('span', { class: 'spacer' }),
        h('button', { onclick: () => { st.open = null; cancel(); } }, 'Cancel'), btn));
  }
  askEl(st, t, redraw) {
    const job = st.ask;
    const mr = this.mr;
    const answer = job.blocks?.filter((x) => x.kind === 'text').map((x) => x.text).join('\n\n').replace(/```json\s*\n[\s\S]*?\n```\s*$/, '').trim();
    const tools = job.blocks?.filter((x) => x.kind === 'tool').length || 0;
    return h('div', { class: 'mrb-ask' },
      h('div', { class: 'mr-row-btns' },
        h('span', { class: 'mr-ai-mark' }, '✦ AI'),
        job.question ? h('span', { class: 'muted mrb-q' }, job.question) : null,
        h('span', { class: 'spacer' }),
        job.running ? h('span', { class: 'muted' }, `working${tools ? ` (${tools} steps)` : ''}…`) : null,
        job.running ? h('button', { class: 'mr-link', onclick: () => mr.stopAi(job) }, 'Stop') : h('button', { class: 'mr-link', title: 'Remove the answer', onclick: () => { st.ask = null; redraw(); } }, '×')),
      job.error ? h('div', { class: 'mr-error' }, job.error) : null,
      answer ? mr.md(answer) : job.running && job.blocks?.length ? h('div', { class: 'mrb-steps' }, ...renderBlocks({ blocks: job.blocks.filter((x) => x.kind === 'tool') }, { ...mr.ide.ai.mdOpts(), finding: null, steps: 'fold' })) : null,
      job.reply ? h('div', { class: 'mrb-reply' }, h('div', { class: 'muted' }, 'Suggested reply:'), mr.md(job.reply),
        h('div', { class: 'mr-row-btns' }, h('span', { class: 'spacer' }),
          h('button', { onclick: () => { st.open = 'reply'; st.draft = job.reply; redraw(); } }, 'Edit as reply'),
          h('button', { class: 'btn-primary', onclick: async () => { if (await mr.reply(t, job.reply)) { st.ask = null; } } }, 'Post as reply'))) : null);
  }
}

/** The line of `line` (in `from`, a version of a file) in `to`, another version: the same text nearest it; null when none. */
export function matchLine(fromLines, toLines, line) {
  const want = (fromLines[line - 1] ?? '').trim();
  if (!want || want.length < 3) return fromLines.length === toLines.length && fromLines[line - 1] === toLines[line - 1] ? line : null;
  let best = null;
  for (let i = 0; i < toLines.length; i++) if (toLines[i].trim() === want && (best == null || Math.abs(i + 1 - line) < Math.abs(best - line))) best = i + 1;
  return best;
}
