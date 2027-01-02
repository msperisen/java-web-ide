// Push to talk: the microphone button held. Pressed, it listens at once; released soon, that was
// a click (it goes on listening); held longer, the release ends it.

/** Released within so many ms: a click. */
export const QUICK = 400;

/**
 * After a press of pointer `id`: release({quick, lost}) once, when it is let go anywhere;
 * `lost`: not by the person (another window, the system took the pointer). Esc: cancel().
 */
export function holding(win, id, { release, cancel, now = () => performance.now() }) {
  const t0 = now();
  const end = (fn) => { for (const [type, f] of on) win.removeEventListener(type, f, true); fn(); };
  const letGo = (lost) => end(() => release({ quick: now() - t0 < QUICK, lost }));
  const on = [
    ['pointerup', (e) => { if (e.pointerId === id) letGo(false); }],
    ['pointercancel', (e) => { if (e.pointerId === id) letGo(true); }],
    ['blur', (e) => { if (e.target === win) letGo(true); }], // (a field's blur passes here, too)
    ['keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); end(cancel); } }],
  ];
  for (const [type, f] of on) win.addEventListener(type, f, true);
}
