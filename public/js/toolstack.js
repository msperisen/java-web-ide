// The tool windows beside the editor, on the left (Project, Structure, Endpoints) and on the
// right (AI Chat, Merge Requests, Maven, Gradle): a button each on the stripe at that edge. A
// click shows only that window (clicked again, alone: hides it; shown with others: keeps only
// it); ⌘-click (Ctrl-click) adds it to the ones shown, or takes it out. The shown ones stack,
// top to bottom in the stripe's order, with a divider between two to drag (double-click: the
// two share their room equally). With none shown the side goes and the editor gets the room.
// What is shown and how high each is are kept in this browser, per side.

import { h, isMac, localGet, localSet } from './util.js';

export const STACK_KEY = isMac ? '⌘' : 'Ctrl';
/** Does a click add to the stack (⌘-click; Ctrl-click off the Mac)? */
const adds = (e) => !!e && (isMac ? e.metaKey : e.ctrlKey);

/**
 * The flex-grow of the shown windows, in proportion to their weights, 1 on average. (A sum below
 * 1 would leave a part of the area empty: a window dragged small, then shown alone.)
 */
export function shares(ids, weight) {
  const w = ids.map((id) => weight[id] || 1);
  const sum = w.reduce((a, b) => a + b, 0);
  return w.map((x) => (x / sum) * ids.length);
}

export class ToolStack {
  /**
   * `stripe`: the buttons; `area`: where the panes stack; `split`: the area's divider to the
   * editor; `key`: where the state is kept; `initial`: what is shown the first time; `min`: a
   * pane's least height (px).
   */
  constructor({ stripe, area, split, key, initial = [], min = 60 }) {
    Object.assign(this, { stripe, area, split, key, min });
    this.windows = new Map(); // id -> {button, pane, onShow, onHide, acts, actions}
    const saved = localGet(key, null);
    this.shown = new Set(saved?.shown || initial.filter(Boolean));
    this.weight = saved?.weight || {};
  }
  /**
   * A window: its button (svg, label, title) on the stripe, its pane in the area. `panel`: a
   * pane that has its own header; or `body` and `actions` (the header's buttons, [{label,
   * title, run | toggle, on}]): a header is made, with the window's label, its buttons and –.
   */
  add(id, { svg, label, title, panel, body, actions = () => [], onShow, onHide }) {
    // title: a text, or a function (a key the keymap may change: asked when the mouse comes)
    const tip = () => `${typeof title === 'function' ? title() : title}\n${STACK_KEY}-click: show it beside the others (or take it away)`;
    const button = h('button', { class: 'rb-btn', title: tip(), onclick: (e) => this.click(id, e) });
    button.addEventListener('mouseenter', () => { button.title = tip(); });
    button.innerHTML = svg;
    button.append(h('span', { class: 'rb-label' }, label));
    this.stripe.append(button);
    let pane = panel, acts = null;
    if (!pane) {
      acts = h('div', { class: 'tw-actions' });
      body.classList.add('pane-body');
      pane = h('section', { class: 'side-pane' }, h('div', { class: 'tw-header pane-head' }, h('span', { class: 'pane-title' }, label), acts), body);
    }
    pane.classList.add('stack-pane');
    pane.dataset.view = id;
    pane.hidden = true;
    this.area.append(pane);
    this.windows.set(id, { button, pane, onShow, onHide, acts, actions });
    if (acts) this.drawActions(id);
    return button;
  }
  drawActions(id) {
    const w = this.windows.get(id);
    w.acts.replaceChildren();
    for (const a of w.actions()) {
      const b = h('button', { title: a.title, class: a.on && a.on() ? 'on' : '' }, a.label);
      b.onclick = () => { if (a.toggle) b.classList.toggle('on', a.toggle()); else a.run(); };
      w.acts.append(b);
    }
    w.acts.append(h('button', { class: 'pane-hide', title: 'Hide', onclick: () => this.toggle(id, false) }, '–'));
  }
  isOpen(id) { return this.shown.has(id); }
  isShown(id) { return this.shown.has(id); }
  /** Is the focus in a window? */
  hasFocus(id) { return !!this.windows.get(id)?.pane.contains(document.activeElement); }
  /** A button's click: only this one; with ⌘ (Ctrl): beside the others. */
  click(id, e) {
    if (adds(e)) return this.set(this.shown.has(id) ? [...this.shown].filter((x) => x !== id) : [...this.shown, id]);
    if (this.shown.has(id) && this.shown.size === 1) return this.set([]);
    this.set([id]);
  }
  /**
   * For the code (commands, shortcuts, a window's own –): `show` a hidden window: it alone
   * (as a click); a shown one stays with the others. Hiding takes away only that one.
   */
  toggle(id, show = !this.shown.has(id), opts = {}) {
    if (!this.windows.has(id)) return;
    if (show) { if (!this.shown.has(id)) this.set([id], opts); } else if (this.shown.has(id)) this.set([...this.shown].filter((x) => x !== id));
  }
  /** Shows a window (alone, unless it is shown already). */
  show(id, opts) { this.toggle(id, true, opts); }
  /** Hides every window. */
  hideAll() { this.set([]); }
  /** Shows or hides a window's button (a project without Gradle has no Gradle window). */
  setAvailable(id, on) {
    const w = this.windows.get(id);
    if (!w) return;
    w.button.hidden = !on;
    if (!on && this.shown.has(id)) this.toggle(id, false);
  }
  /** These windows shown, the others not. */
  set(ids, opts = {}) {
    const next = new Set(ids.filter((id) => this.windows.has(id) && !this.windows.get(id).button.hidden));
    const gone = [...this.shown].filter((id) => !next.has(id));
    const come = [...next].filter((id) => !this.shown.has(id));
    this.shown = next;
    this.layout();
    this.save();
    for (const id of gone) this.windows.get(id).onHide?.();
    for (const id of come) this.windows.get(id).onShow?.(opts);
  }
  save() { localSet(this.key, { shown: [...this.shown], weight: this.weight }); }
  /** The shown panes in the stripe's order, a divider between two. */
  layout() {
    for (const d of this.area.querySelectorAll(':scope > .pane-split')) d.remove();
    let prev = null;
    for (const [id, w] of this.windows) {
      const on = this.shown.has(id);
      w.button.classList.toggle('on', on);
      w.pane.hidden = !on;
      if (!on) continue;
      w.pane.style.minHeight = this.min + 'px';
      if (prev) this.area.insertBefore(this.divider(prev, id), w.pane);
      prev = id;
    }
    this.size();
    this.area.hidden = this.split.hidden = !this.shown.size;
    window.dispatchEvent(new Event('ide-layout'));
  }
  /** The shown panes' heights: together always the whole area. */
  size() {
    const ids = [...this.windows.keys()].filter((id) => this.shown.has(id));
    shares(ids, this.weight).forEach((n, i) => { this.windows.get(ids[i]).pane.style.flex = `${n} 1 0`; });
  }
  /** A divider between two panes: dragging it moves height from one to the other. */
  divider(a, b) {
    const d = h('div', { class: 'splitter h pane-split', title: 'Drag to resize (double-click: the same height)' });
    d.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const A = this.windows.get(a).pane, B = this.windows.get(b).pane;
      const ha = A.offsetHeight, total = ha + B.offsetHeight;
      const wsum = (this.weight[a] || 1) + (this.weight[b] || 1);
      const y0 = e.clientY;
      d.classList.add('drag');
      const move = (ev) => {
        const na = Math.max(this.min, Math.min(total - this.min, ha + ev.clientY - y0));
        this.weight[a] = (wsum * na) / total;
        this.weight[b] = (wsum * (total - na)) / total;
        this.size();
        window.dispatchEvent(new Event('ide-layout'));
      };
      const up = () => { d.classList.remove('drag'); removeEventListener('mousemove', move); removeEventListener('mouseup', up); this.save(); };
      addEventListener('mousemove', move);
      addEventListener('mouseup', up);
    });
    d.addEventListener('dblclick', () => {
      const w = ((this.weight[a] || 1) + (this.weight[b] || 1)) / 2;
      this.weight[a] = this.weight[b] = w;
      this.layout();
      this.save();
    });
    return d;
  }
  /** What was shown when the page was left. */
  restore() {
    const ids = [...this.shown];
    this.shown = new Set();
    this.set(ids, { focus: false });
  }
}

export const LEFT_ICONS = {
  project: '<svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M2.5 5.5a1.5 1.5 0 0 1 1.5-1.5h3.6l1.8 2h6.6a1.5 1.5 0 0 1 1.5 1.5v7a1.5 1.5 0 0 1-1.5 1.5H4a1.5 1.5 0 0 1-1.5-1.5z"/></svg>',
  structure: '<svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M4 4h12M7 8.5h9M7 12.5h9M10 16.5h6M4 4v12.5"/></svg>',
  endpoints: '<svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="10" cy="10" r="7.5"/><path d="M2.5 10h15M10 2.5c2.2 2.3 2.2 12.7 0 15M10 2.5c-2.2 2.3-2.2 12.7 0 15"/></svg>',
};
