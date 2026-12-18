// The tool windows on the right (AI Chat, Merge Requests, Maven, Gradle): a button each on the
// stripe at the right edge, as IntelliJ's right side. A click shows one; ⌘-click stacks them
// (toolstack.js, as the left side).

import { $, localGet, splitter } from './util.js';
import { ToolStack } from './toolstack.js';

export class RightBar extends ToolStack {
  constructor() {
    // before the stack: one window at a time (`rightOpen`; before that `ai.open`)
    const was = localGet('rightOpen', localGet('ai.open', false) ? 'ai' : null);
    super({ stripe: $('#rightbar'), area: $('#rightpanel'), split: $('#split-right'), key: 'rightPanes', initial: [was], min: 120 });
    splitter(this.split, this.area, { axis: 'x', min: 280, max: 1200, invert: true, key: 'rightWidth' });
  }
}
