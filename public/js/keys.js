// The keys in effect (keymap.js: one key text per action): the actions' own, a preset's, the
// person's changes (kept in the IDE's settings, /api/keymap). They go to two places, again
// whenever they change:
//   - scope 'global': a key press anywhere in the IDE (caught before the editor and the panels);
//   - scope 'editor': the editor's own keybinding (Monaco), when the editor has the focus;
//   - `builtin`: a key Monaco itself has (⌘/ comment, …): changed, its rule goes and a new one comes.
// `when` (an action's): only then does its key do something (the debugger's F7/F8/F9: when
// the program is stopped); else the key goes on to whatever else has it.

import { isMac } from './util.js';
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
  rebindable(a) { return !!(a.scope || a.builtin); }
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
      if (a.scope === 'editor') {
        const k = this.key(a.id);
        const [group, order] = this.menu[a.id] || [];
        this.disposables.push(ed.addAction({
          id: 'ide.' + a.id, label: a.label, keybindings: k ? [toMonaco(k, KM, KC, isMac)] : [],
          contextMenuGroupId: group, contextMenuOrder: order,
          run: () => a.run(),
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
  /** Keys that work anywhere in the IDE: caught first, as IntelliJ's. */
  installGlobal() {
    window.addEventListener('keydown', (e) => {
      if (this.ide.dialogs?.isOpen || e.repeat && e.key === 'Shift') return;
      for (const a of this.actions) {
        if (a.scope !== 'global') continue;
        if (!matches(e, this.key(a.id), isMac)) continue;
        if (a.when && !a.when()) continue;
        e.preventDefault();
        e.stopPropagation();
        a.run();
        return;
      }
    }, true);
  }
}
