// The tool windows on the right (AI Chat, Merge Requests): a button each on the stripe at the
// right edge, one shown at a time in the area beside the editor, as IntelliJ's right side.

import { h, $, localGet, localSet, splitter } from './util.js';

export class RightBar {
  constructor() {
    this.stripe = $('#rightbar');
    this.area = $('#rightpanel');
    this.split = $('#split-right');
    this.windows = new Map(); // id -> {button, panel, onShow, onHide}
    this.current = null;
    splitter(this.split, this.area, { axis: 'x', min: 280, max: 1200, invert: true, key: 'rightWidth' });
  }
  /** A window: its button (svg, label, title) on the stripe, its panel in the area. */
  add(id, { svg, label, title, panel, onShow, onHide }) {
    const button = h('button', { class: 'rb-btn', title, onclick: () => this.toggle(id) });
    button.innerHTML = svg;
    button.append(h('span', { class: 'rb-label' }, label));
    this.stripe.append(button);
    panel.hidden = true;
    this.area.append(panel);
    this.windows.set(id, { button, panel, onShow, onHide });
    return button;
  }
  /** Shows or hides a window's button (a project without Gradle has no Gradle window). */
  setAvailable(id, on) {
    const w = this.windows.get(id);
    if (!w) return;
    w.button.hidden = !on;
    if (!on && this.current === id) this.toggle(id, false);
  }
  isOpen(id) { return this.current === id; }
  toggle(id, show = this.current !== id, opts = {}) {
    if (show) {
      if (this.current && this.current !== id) this.hideOnly(this.current);
      const w = this.windows.get(id);
      w.panel.hidden = false;
      w.button.classList.add('on');
      this.current = id;
    } else if (this.current === id) {
      this.hideOnly(id);
      this.current = null;
    }
    this.area.hidden = this.split.hidden = !this.current;
    localSet('rightOpen', this.current);
    window.dispatchEvent(new Event('ide-layout'));
    if (show) this.windows.get(id).onShow?.(opts);
  }
  hideOnly(id) {
    const w = this.windows.get(id);
    w.panel.hidden = true;
    w.button.classList.remove('on');
    w.onHide?.();
  }
  /** The window open when the page was left. */
  restore() { const id = localGet('rightOpen', localGet('ai.open', false) ? 'ai' : null); if (id && this.windows.has(id)) this.toggle(id, true, { focus: false }); }
}
