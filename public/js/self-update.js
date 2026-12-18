// The IDE itself (Settings › Java Web IDE, and the status bar): its version, whether its git
// checkout is behind its remote branch, Update (git pull, npm install when needed, restart) and
// Restart. After a restart the page reloads itself once the new server answers.

import { api } from './api.js';
import { h, toast } from './util.js';

const CHECK_MS = 60 * 60_000; // ask the remote again every hour
const ago = (iso) => {
  const d = new Date(iso);
  return isNaN(d) ? '' : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
};
const MODES = {
  'atf-web': 'it stops; atf-web starts it again with the new code',
  self: 'it starts again by itself, with the same folder and port',
  exit: 'it stops; what started it (JAVA_IDE_RESTART=exit) starts it again',
  off: 'JAVA_IDE_RESTART=off: you restart it yourself',
};

/**
 * The link to a checkout's repository ({url, label} from the server), for a section's header;
 * `fallback` when there is none (no checkout yet). A remote that is a local path: its text.
 */
export function repoLink(remote, fallback = null) {
  const r = remote || fallback;
  if (!r) return null;
  if (!r.url) return h('span', { class: 'st-link', title: 'its git remote' }, r.label);
  return h('a', { href: r.url, target: '_blank', rel: 'noopener noreferrer', class: 'st-link', title: remote ? 'its git remote' : '' }, `${r.label} ↗`);
}

export class IdeVersion {
  constructor(ide) {
    this.ide = ide;
    this.v = null;
    this.log = [];
    this.sbEl = h('button', { class: 'sb-item sb-version', hidden: true, onclick: () => ide.settings.open() });
    document.querySelector('#statusbar .sb-right')?.prepend(this.sbEl);
    ide.socket.on('ideUpdate', (m) => {
      if (m.line) { this.log.push(m.line); if (this.log.length > 300) this.log.splice(0, 100); this.drawLog(); }
      if (m.done) {
        this.busy = false;
        if (!m.ok) toast(`IDE update: ${m.error}`, 'error', 10000);
        else if (!m.result?.commits) toast('The IDE is up to date');
        this.load();
      }
    });
    ide.socket.on('ideRestart', (m) => this.waitForRestart(m.mode));
    this.load(true);
    setInterval(() => this.load(true), CHECK_MS);
  }

  async load(fetch = false) {
    try { this.v = await api.get('/api/ide/version' + (fetch ? '?fetch=1' : '')); } catch { return; }
    if (this.v.updating) { this.busy = true; if (!this.log.length) this.log = this.v.updating.log || []; }
    this.drawStatus();
    this.drawHead();
    this.drawSection();
  }

  drawStatus() {
    const v = this.v;
    const g = v?.git;
    if (!v) return;
    this.sbEl.hidden = false;
    const behind = g?.behind || 0;
    this.sbEl.classList.toggle('behind', !!behind || !!g?.restartNeeded);
    this.sbEl.textContent = `IDE ${g ? g.commit : v.version}${behind ? ` · ${behind} new` : g?.restartNeeded ? ' · restart' : ''}`;
    this.sbEl.title = [`Java Web IDE ${v.version || ''}${g ? ` · ${g.branch || 'detached'} · ${g.commit} (${ago(g.date)})` : ''}`,
      behind ? `${behind} new commit${behind > 1 ? 's' : ''} on ${g.upstream}` : '',
      g?.restartNeeded ? 'its code changed since it started: restart it' : '', '(click: Settings)'].filter(Boolean).join('\n');
  }

  /** The section of the Settings dialog, its header included (redrawn in place when something changes). */
  section() {
    this.headEl = h('div', { class: 'st-section' }, 'Java Web IDE');
    this.sectionEl = h('div', { class: 'st-ide' });
    this.drawHead();
    this.drawSection();
    return h('div', {}, this.headEl, this.sectionEl);
  }
  drawHead() {
    if (this.headEl) this.headEl.replaceChildren('Java Web IDE', repoLink(this.v?.git?.remote));
  }
  drawSection() {
    const el = this.sectionEl;
    if (!el?.isConnected && el?.childNodes.length) return;
    if (!el) return;
    const v = this.v;
    if (!v) { el.replaceChildren(h('div', { class: 'st-hint' }, 'loading…')); return; }
    const g = v.git;
    const row = (label, ...ctl) => h('div', { class: 'st-row' }, h('label', {}, label), h('div', { class: 'st-ctl' }, ...ctl));
    const ok = (yes, msg) => h('span', { class: 'st-found ' + (yes ? 'ok' : 'bad') }, yes ? '✓ ' : '! ', msg);
    const rows = [row('Version', h('span', {}, `${v.version || '?'} · Node ${v.node}`), h('div', { class: 'st-hint' }, v.dir))];
    if (!g) rows.push(row('Updates', h('span', { class: 'st-hint' }, 'not a git checkout: update it as you installed it')));
    else {
      rows.push(row('Checkout', h('span', {}, `${g.branch || 'detached HEAD'} · `, h('code', {}, g.commit), ` · ${ago(g.date)} · ${g.subject}`),
        g.upstream ? h('div', { class: 'st-hint' }, `follows ${g.upstream}${g.fetchedAt ? ` · checked ${new Date(g.fetchedAt).toLocaleTimeString()}` : ''}`) : null));
      let state;
      if (g.fetchError) state = ok(false, `could not ask the remote: ${g.fetchError}`);
      else if (v.cannotUpdate && g.behind) state = ok(false, `${g.behind} new on ${g.upstream}, but ${v.cannotUpdate}`);
      else if (v.cannotUpdate) state = ok(false, v.cannotUpdate);
      else if (g.behind) state = ok(false, `${g.behind} new commit${g.behind > 1 ? 's' : ''} on ${g.upstream}`);
      else state = ok(true, 'up to date');
      const canUpdate = !v.cannotUpdate && g.behind > 0 && !g.fetchError;
      rows.push(row('Updates', state,
        g.incoming?.length ? h('ul', { class: 'st-commits' }, ...g.incoming.slice(0, 12).map((c) => h('li', {}, h('code', {}, c.hash), ` ${c.subject}`, h('span', { class: 'st-hint' }, ` · ${ago(c.date)}`))), g.incoming.length > 12 ? h('li', { class: 'st-hint' }, `… ${g.incoming.length - 12} more`) : null) : null,
        g.restartNeeded ? ok(false, 'the code on disk changed since the IDE started: restart it to use it') : null,
        h('div', { class: 'st-btns' },
          h('button', { class: 'secondary', disabled: this.busy, title: 'Ask the remote (git fetch)', onclick: () => this.check() }, 'Check'), ' ',
          canUpdate ? h('button', { class: 'primary', disabled: this.busy, title: 'git pull --ff-only, npm install when the dependencies changed, then restart', onclick: () => this.update() }, this.busy ? 'Updating…' : 'Update and Restart') : null, ' ',
          h('button', { class: 'secondary', disabled: this.busy || v.restart === 'off', title: `Restart the IDE: ${MODES[v.restart]}`, onclick: () => this.restart() }, 'Restart')),
        h('div', { class: 'st-hint' }, `Restart: ${MODES[v.restart] || v.restart}. Apps started with Run, debug sessions and AI answers stop.`)));
    }
    this.logEl = h('pre', { class: 'st-log', hidden: !this.log.length });
    rows.push(this.logEl);
    el.replaceChildren(...rows);
    this.drawLog();
  }
  drawLog() {
    if (!this.logEl) return;
    this.logEl.hidden = !this.log.length;
    this.logEl.textContent = this.log.slice(-60).join('\n');
    this.logEl.scrollTop = this.logEl.scrollHeight;
  }

  async check() {
    this.busy = true; this.drawSection();
    await this.load(true);
    this.busy = false; this.drawSection();
  }
  async update() {
    const g = this.v.git;
    if (!confirm(`Update the IDE to ${g.upstream} (${g.behind} new commit${g.behind > 1 ? 's' : ''}) and restart it?\n\nApps started with Run, debug sessions and AI answers stop; the page reloads.`)) return;
    this.log = [];
    this.busy = true;
    this.drawSection();
    try { await api.post('/api/ide/update'); } catch (e) { this.busy = false; this.drawSection(); toast(e.message, 'error'); }
  }
  async restart() {
    if (!confirm('Restart the IDE?\n\nApps started with Run, debug sessions and AI answers stop; the page reloads.')) return;
    try { await api.post('/api/ide/restart'); } catch (e) { toast(e.message, 'error'); }
  }

  /** The server restarts: once a new one answers, the page loads again (its code may be new too). */
  async waitForRestart(mode) {
    if (this.waiting) return;
    this.waiting = true;
    const was = this.v?.running;
    toast(`Restarting the IDE… (${MODES[mode] || mode})`, 'info', 6000);
    const msg = document.getElementById('sb-msg');
    if (msg) msg.textContent = 'Restarting the IDE…';
    let gone = false;
    const until = Date.now() + 120_000;
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, 1500));
      try {
        const v = await api.get('/api/ide/version');
        if (gone || (v.running && v.running !== was)) { location.reload(); return; }
      } catch { gone = true; }
    }
    this.waiting = false;
    if (msg) msg.textContent = 'The IDE did not come back: reload the page, or start it again';
  }
}
