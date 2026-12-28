// The keys in effect (keymap.js: one key text per action): the actions' own, a preset's, the
// person's changes (kept in the IDE's settings, /api/keymap). They go to two places, again
// whenever they change:
//   - scope 'global': a key press anywhere in the IDE (caught before the editor and the panels);
//   - scope 'editor': the editor's own keybinding (Monaco), when the editor has the focus;
//   - `builtin`: a key Monaco itself has (⌘/ comment, …): changed, its rule goes and a new one comes.
// `when` (an action's): only then does its key do something (the debugger's F7/F8/F9: when
// the program is stopped); else the key goes on to whatever else has it.

import { isMac } from './util.js';
import { keyPlace } from './contexts.js';
import { resolve, presetKeys, toMonaco, display, matches, normalize, PRESETS } from './keymap.js';

export class Keys {
  /** `actions`: the IDE's actions (createActions); `menu`: {id: [group, order]} for the editor's context menu. */
  constructor(ide, actions, { menu = {} } = {}) {
    this.ide = ide;
    this.actions = actions;
    this.menu = menu;
    this.listeners = new Set();
    this.config = { preset: 'intellij', keys: {} };
    this.disposables = [];
    // every action that can have a key: its own (none: ''; `keysOther`: off the Mac, where it differs)
    this.defaults = Object.fromEntries(actions.filter((a) => this.rebindable(a)).map((a) => [a.id, normalize((isMac ? a.keys : a.keysOther ?? a.keys) || '', isMac)]));
    this.keys = resolve(this.defaults, this.config, isMac);
    this.installGlobal();
  }
  rebindable(a) { return !!(a.scope || a.builtin || a.context); }
  /** Where its key counts (contexts.js): 'ide', or a context's name. */
  place(a) { return keyPlace(a, (id) => !!this.ide.ctx.defs.get(id)?.always); }
  /** The key text of an action ('' none). */
  key(id) { return this.keys[id] || ''; }
  /** As shown: ⇧⌘O / Ctrl+Shift+O ('' none; a fixed key as it is). */
  label(id) {
    const a = this.actions.find((x) => x.id === id);
    if (a?.fixed) return a.fixed;
    return display(this.key(id), isMac);
  }
  /** The keys the preset alone gives (what Reset goes back to). */
  presetKey(id, preset = this.config.preset) { return presetKeys(this.defaults, preset, isMac)[id] || ''; }
  isChanged(id) { return id in (this.config.keys || {}); }
  presets() { return Object.entries(PRESETS).map(([id, p]) => ({ id, label: p.label })); }
  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  /** The keymap from the settings (or as the Keymap dialog changed it): in effect at once. */
  set(config) {
    this.config = { preset: PRESETS[config?.preset] ? config.preset : 'intellij', keys: { ...(config?.keys || {}) } };
    this.keys = resolve(this.defaults, this.config, isMac);
    this.apply();
    for (const fn of this.listeners) fn();
  }
  /** The editor's keybindings, again. */
  apply() {
    for (const d of this.disposables.splice(0)) d.dispose();
    const ed = this.ide.editors.editor;
    const { KeyMod: KM, KeyCode: KC } = monaco;
    for (const a of this.actions) {
      if (a.scope === 'editor' || this.menu[a.id]) {
        const [group, order, when] = this.menu[a.id] || [];
        // a key the editor uses itself stays its own there: F2 on a variable in the code renames
        const k = this.place(a) !== 'ide' && this.inEditor(this.key(a.id)) ? '' : this.key(a.id);
        this.disposables.push(ed.addAction({
          id: 'ide.' + a.id, label: a.label, keybindings: k ? [toMonaco(k, KM, KC, isMac)] : [],
          contextMenuGroupId: group, contextMenuOrder: order, precondition: when,
          run: () => this.ide.actions.run(a, when ? this.ide.debugger.codeTarget() : null),
        }));
      } else if (a.builtin) {
        const k = this.key(a.id), d = this.defaults[a.id];
        if (k === d) continue;
        // Monaco's own key for it goes; the new one comes
        const rules = [];
        if (d) rules.push({ keybinding: toMonaco(d, KM, KC, isMac), command: '-' + a.builtin });
        if (k) rules.push({ keybinding: toMonaco(k, KM, KC, isMac), command: a.builtin });
        this.disposables.push(monaco.editor.addKeybindingRules(rules));
      }
    }
  }
  /** Whether the editor has an action with this key (F2: Monaco's own Rename Symbol, in its menu). */
  inEditor(k) { return k === 'F2' || !!k && this.actions.some((a) => (a.scope === 'editor' || a.builtin) && this.key(a.id) === k); }
  /** Monaco's keybindings of an action, for another editor's addAction. */
  monaco(id) { const k = this.key(id); return k ? [toMonaco(k, monaco.KeyMod, monaco.KeyCode, isMac)] : []; }
  /**
   * Keys that work anywhere in the IDE: caught first, as IntelliJ's. Those of a context menu's
   * actions come before: they count while there is something they can act on.
   */
  installGlobal() {
    window.addEventListener('keydown', (e) => {
      if (this.ide.dialogs?.isOpen || e.repeat && e.key === 'Shift') return;
      const hit = this.actions.filter((a) => (a.scope === 'global' || (a.context && !a.scope)) && matches(e, this.key(a.id), isMac) && (!a.when || a.when()));
      if (!hit.length) return;
      const take = (a, target) => { e.preventDefault(); e.stopPropagation(); this.ide.actions.run(a, target); };
      const inCode = !!e.target.closest?.('.monaco-editor');
      const typing = !inCode && !!e.target.closest?.('input, textarea, select, [contenteditable]');
      for (const a of hit) {
        if (a.scope || typing) continue;
        const c = this.ide.ctx.check(a);
        if (!c.ok || (inCode && this.inEditor(this.key(a.id)))) continue;
        return take(a, c.target);
      }
      const a = hit.find((x) => x.scope === 'global');
      if (a) take(a);
    }, true);
  }
}
