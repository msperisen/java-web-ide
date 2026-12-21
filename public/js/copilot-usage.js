// GitHub Copilot's usage in the AI Chat header, as github.com/settings/copilot/features shows it:
// a small pie of the main quota (premium requests or AI credits, else chat), hover: how much is
// used (x of y, the percentage, when it resets), click: every quota, the reset date, Refresh, the
// GitHub page. Without a limit of your own (a company's pooled plan) there is no share to draw:
// the ring has what you used beside it.
// The numbers come from the server (/api/ai/copilot-usage: GitHub's /copilot_internal/user, with
// gh's login or a token of Copilot's). When the server has no login that can read them, the pie
// is grey while Copilot CLI is installed (hover: why; click: what the server tried), and not
// shown otherwise.

import { api } from './api.js';
import { h } from './util.js';

const PAGE = 'https://github.com/settings/copilot/features';
const EVERY = 10 * 60000; // asked again this often (and after each answer of the AI)

const fmt = (n) => (Math.round(n * 10) / 10).toLocaleString();
const pct = (p) => `${p < 10 && p > 0 ? fmt(p) : Math.round(p)}%`;
const plural = { credits: 'credit', requests: 'request', completions: 'completion' };
const units = (n, unit) => (n === 1 ? plural[unit] || unit : unit);
/** "236 of 300 credits"; without a limit: "236 credits used · no limit of your own (pooled)". */
export const usedText = (q) => (!q.unlimited ? `${fmt(q.used)} of ${fmt(q.total)} ${units(q.total, q.unit)}`
  : `${q.used == null ? '' : `${fmt(q.used)} ${units(q.used, q.unit)} used · `}no limit of your own (pooled)`);
const level = (p) => (p >= 90 ? 'high' : p >= 75 ? 'mid' : 'low');
function resetText(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(+d)) return null;
  const days = Math.ceil((d - Date.now()) / 86400000);
  const date = d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
  return `${date}${days > 1 ? ` (in ${days} days)` : days === 1 ? ' (tomorrow)' : days === 0 ? ' (today)' : ''}`;
}
/** A pie: the used part, from 12 o'clock clockwise. */
function pie(p, size = 16) {
  const r = size / 2 - 1.5, c = size / 2;
  const a = (Math.min(99.999, Math.max(0, p)) / 100) * 2 * Math.PI;
  const x = c + r * Math.sin(a), y = c - r * Math.cos(a);
  const slice = p <= 0 ? '' : `<path d="M${c} ${c}L${c} ${c - r}A${r} ${r} 0 ${a > Math.PI ? 1 : 0} 1 ${x.toFixed(2)} ${y.toFixed(2)}Z" class="cu-used"/>`;
  return `<svg viewBox="0 0 ${size} ${size}" width="${size}" height="${size}"><circle cx="${c}" cy="${c}" r="${r}" class="cu-rest"/>${slice}<circle cx="${c}" cy="${c}" r="${r}" class="cu-ring"/></svg>`;
}

export class CopilotUsage {
  /** `copilotInstalled()`: whether the server has Copilot CLI (AI Chat's harnesses). */
  constructor({ copilotInstalled = () => false } = {}) {
    this.copilotInstalled = copilotInstalled;
    this.data = null;
    this.el = h('button', { class: 'cu-pie', hidden: true, onclick: (e) => { e.stopPropagation(); this.toggleDetails(); } });
    this.load();
    setInterval(() => this.load(), EVERY);
  }
  async load(fresh = false) {
    try { this.data = await api.get(`/api/ai/copilot-usage${fresh ? '?fresh=1' : ''}`); } catch { this.data = null; }
    this.draw();
    if (this.pop) this.drawDetails();
  }
  /** After an answer of the AI: the credits it used (once a few seconds later: GitHub counts). */
  afterRun() { clearTimeout(this.soon); this.soon = setTimeout(() => this.load(true), 4000); }
  main() { const d = this.data; return d?.available ? d.quotas.find((q) => q.id === d.main) || null : null; }
  draw() {
    const q = this.main();
    const missing = this.data && !this.data.available && this.copilotInstalled();
    this.el.hidden = !q && !missing;
    if (missing) {
      this.el.className = 'cu-pie none';
      this.el.innerHTML = pie(0);
      this.el.title = `Copilot usage: not available — ${this.data.reason}\n(click: what the server tried)`;
      return;
    }
    if (!q) return;
    this.el.className = `cu-pie ${level(q.percentUsed)}`;
    this.el.innerHTML = pie(q.percentUsed);
    if (q.unlimited && q.used != null) this.el.append(h('span', { class: 'cu-count' }, `${fmt(q.used)} ${q.unit === 'credits' ? 'cr' : 'req'}`));
    const reset = resetText(this.data.resetDate);
    this.el.title = `Copilot ${q.label.replace(/^[A-Z](?=[a-z])/, (c) => c.toLowerCase())}: ${q.unlimited ? '' : `${pct(q.percentUsed)} used · `}${usedText(q)}${reset ? `\nResets ${reset}` : ''}\n(click: details)`;
  }
  toggleDetails() {
    if (this.pop) return this.closeDetails();
    this.pop = h('div', { class: 'cu-pop', onclick: (e) => e.stopPropagation() });
    document.body.append(this.pop);
    this.drawDetails();
    const r = this.el.getBoundingClientRect();
    const w = this.pop.offsetWidth;
    Object.assign(this.pop.style, { top: `${r.bottom + 6}px`, left: `${Math.max(8, Math.min(innerWidth - w - 8, r.right - w))}px` });
    this.off = (e) => { if (e.type === 'keydown' && e.key !== 'Escape') return; this.closeDetails(); };
    setTimeout(() => { addEventListener('click', this.off); addEventListener('keydown', this.off); }, 0);
  }
  closeDetails() {
    this.pop?.remove();
    this.pop = null;
    removeEventListener('click', this.off);
    removeEventListener('keydown', this.off);
  }
  drawDetails() {
    const d = this.data;
    if (!d?.available) {
      this.pop.replaceChildren(
        h('div', { class: 'cu-title' }, 'GitHub Copilot usage: not available'),
        h('div', { class: 'cu-plan' }, d?.reason || 'The server could not ask GitHub.'),
        d?.tried?.length ? h('div', { class: 'muted' }, 'The server tried, in this order:') : null,
        d?.tried?.length ? h('ul', { class: 'cu-tried' }, ...d.tried.map((t) => h('li', {}, h('code', {}, t.via), ` — ${t.problem}`))) : null,
        h('div', { class: 'muted cu-hint' }, 'On the server: log gh in (gh auth login), or give the IDE COPILOT_GITHUB_TOKEN (a token that can use Copilot), or log Copilot CLI in where it keeps its token in ~/.copilot/config.json (no keychain).'),
        h('div', { class: 'cu-foot' }, h('span', { class: 'spacer' }), h('button', { class: 'secondary', onclick: () => this.load(true) }, 'Try Again')));
      return;
    }
    const reset = resetText(d.resetDate);
    const rows = d.quotas.map((q) => h('div', { class: `cu-q ${q.id === d.main ? 'main' : ''}` },
      h('div', { class: 'cu-q-head' }, h('span', {}, q.label),
        h('span', { class: 'muted' }, !q.included ? 'not in your plan' : q.unlimited ? (q.used ? `${fmt(q.used)} ${units(q.used, q.unit)} · no limit` : 'no limit') : `${usedText(q)} · ${pct(q.percentUsed)}`)),
      q.included && !q.unlimited ? h('div', { class: `cu-bar ${level(q.percentUsed)}` }, h('span', { style: { width: `${q.percentUsed}%` } })) : null,
      q.overage ? h('div', { class: 'muted' }, `${fmt(q.overage)} over the quota${q.overagePermitted ? ' (paid)' : ''}`) : null));
    this.pop.replaceChildren(
      h('div', { class: 'cu-title' }, 'GitHub Copilot usage'),
      h('div', { class: 'muted cu-plan' }, [d.plan && `Plan: ${d.plan}`, d.sku && d.sku.replace(/_/g, ' '), d.via && `read with ${d.via}`].filter(Boolean).join(' · ')),
      ...rows,
      reset ? h('div', { class: 'cu-reset' }, `Resets ${reset}`) : null,
      h('div', { class: 'cu-foot' },
        h('span', { class: 'muted' }, d.at ? `As of ${new Date(d.at).toLocaleTimeString()}` : ''),
        h('span', { class: 'spacer' }),
        h('button', { class: 'secondary', onclick: () => this.load(true) }, 'Refresh'),
        h('a', { href: PAGE, target: '_blank', rel: 'noopener noreferrer', class: 'cu-link' }, 'Open on GitHub ↗')));
  }
}
