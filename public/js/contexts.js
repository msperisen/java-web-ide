// Actions of context menus. What a right-click offers are actions like all others (they have an
// id, are found by Find Action and can have a key), but they need something to act on: a
// variable, a file of the tree, a test. That is their `context`:
//
//   {id, label, context: 'debugVar', enabled(target)?, text(target)?, run(target)}
//
// `label` is the name in the Keymap and Find Action, `text` the one in the menu; `enabled`: whether
// it can do something with this target (else the menu leaves it out).
//
// A context says what its target is right now:
//   {label: 'a debugger variable', root(target), target()?, resolve(target)?, describe(target)?, menu, always?}
// The target is what the menu was opened on; for a key or Find Action what `target()` says (the
// selection of a tree that has the focus), else the row clicked last, for as long as its window
// shows and the focus did not go elsewhere. `menu`: action ids, '-' or {id, if(target), text(target)}.
// `always`: there is one almost any time (the file in the editor), so its keys are the IDE's own.
//
// No imports: the tests use the logic in Node.

export class Contexts {
  constructor() {
    this.defs = new Map();
    this.cur = null; // {id, target, root}: the row clicked last
    this.bound = new WeakMap(); // element -> {id, target}
  }
  define(id, def) { this.defs.set(id, def); }
  label(id) { return this.defs.get(id)?.label || id; }
  /** What an action of this context would act on now, or null. */
  target(id) {
    const d = this.defs.get(id);
    if (!d) return null;
    const own = d.target?.();
    if (own) return own;
    const c = this.cur;
    if (c?.id !== id || (c.root && !visible(c.root))) return null;
    return (d.resolve ? d.resolve(c.target) : c.target) || null;
  }
  /** The targets as they are now, for a dialog that takes the focus: id -> target | null. */
  snapshot() {
    const at = new Map([...this.defs.keys()].map((id) => [id, this.target(id)]));
    return (id) => at.get(id) || null;
  }
  /** Whether an action can run, on what, and if not, why: {ok, target, why}. */
  check(a, targetOf = (id) => this.target(id)) {
    if (!a.context) return { ok: true, target: undefined };
    const target = targetOf(a.context);
    if (!target) return { ok: false, target: null, why: `${a.label}: first select ${this.label(a.context)}` };
    if (a.enabled && !a.enabled(target)) return { ok: false, target, why: `${a.label}: not for ${this.describe(a.context, target) || 'this'}` };
    return { ok: true, target };
  }
  describe(id, target) { return (target && this.defs.get(id)?.describe?.(target)) || ''; }

  /** A context's menu for a target: contextMenu()'s items, each with the key it has now. */
  items(id, target, { byId, keyOf, menu = null }) {
    const out = [];
    for (const m of menu || this.defs.get(id).menu) {
      if (m === '-') { if (out.length && out.at(-1) !== '-') out.push('-'); continue; }
      const { id: aid, if: cond, text } = typeof m === 'string' ? { id: m } : m;
      const a = byId(aid);
      if (!a || (cond && !cond(target)) || (a.context && a.enabled && !a.enabled(target))) continue;
      out.push({ id: aid, label: text?.(target) || a.text?.(target) || a.label, key: keyOf(aid), run: () => a.run(target) });
    }
    if (out.at(-1) === '-') out.pop();
    return out;
  }

  /** `el` stands for `target`: a click on it makes it the current one. */
  bind(el, id, target) { this.bound.set(el, { id, target }); return el; }
  set(id, target) { this.cur = { id, target, root: this.defs.get(id)?.root?.(target) || null }; }
  /** Follows clicks and the focus (window: the page's). `ignore`: menus and dialogs, which act on what was there before. */
  follow(window, ignore) {
    window.addEventListener('mousedown', (e) => {
      if (e.target.closest?.(ignore)) return;
      for (let el = e.target; el; el = el.parentElement) {
        const b = this.bound.get(el);
        if (b) { this.set(b.id, b.target); return; }
      }
      this.cur = null;
    }, true);
    window.addEventListener('focusin', (e) => {
      if (this.cur && !e.target.closest?.(ignore) && !this.cur.root?.contains(e.target)) this.cur = null;
    }, true);
  }
}
const visible = (el) => el.isConnected && el.offsetParent !== null;

/**
 * Where an action's key counts: 'ide' (anywhere, or in the editor), or its context's name. Two
 * actions of different places may share a key: on a debugger variable F2 is the variable's.
 */
export function keyPlace(a, always = () => false) { return a.context && !a.scope && !always(a.context) ? a.context : 'ide'; }
