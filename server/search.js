// "Find in Project": uses ripgrep when available (fast, respects .gitignore),
// otherwise a plain JavaScript walker.

import { spawn, spawnSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { EXCLUDED, HIDDEN } from './workspace.js';

let rgPath = null;
try {
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['rg']);
  if (r.status === 0) rgPath = r.stdout.toString().split('\n')[0].trim() || null;
} catch { /* no rg */ }

export const searchEngine = () => (rgPath ? 'ripgrep' : 'builtin');

const MAX_RESULTS = 3000;

export async function searchProject(ws, { query, regex = false, caseSensitive = false, wholeWord = false, include = '', exclude = '' }) {
  if (!query) return { matches: [], truncated: false };
  if (rgPath) return rgSearch(ws, { query, regex, caseSensitive, wholeWord, include, exclude });
  return jsSearch(ws, { query, regex, caseSensitive, wholeWord, include, exclude });
}

function splitGlobs(s) {
  return String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
}

function rgSearch(ws, { query, regex, caseSensitive, wholeWord, include, exclude }) {
  const args = ['--json', '--max-columns', '400', '--max-filesize', '4M', '--max-count', '500'];
  args.push(caseSensitive ? '--case-sensitive' : '--ignore-case');
  if (!regex) args.push('--fixed-strings');
  if (wholeWord) args.push('--word-regexp');
  for (const d of [...EXCLUDED, ...HIDDEN]) args.push('--glob', `!**/${d}/**`);
  for (const g of splitGlobs(include)) args.push('--glob', g);
  for (const g of splitGlobs(exclude)) args.push('--glob', '!' + g);
  args.push('--', query, '.');
  return new Promise((resolve, reject) => {
    const proc = spawn(rgPath, args, { cwd: ws.root });
    const matches = [];
    let buf = '';
    let truncated = false;
    let err = '';
    proc.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.type !== 'match') continue;
        const d = msg.data;
        const text = d.lines.text ?? Buffer.from(d.lines.bytes || '', 'base64').toString('utf8');
        const lineBuf = Buffer.from(text, 'utf8');
        const p = (d.path.text || '').replace(/^\.\//, '');
        for (const sm of d.submatches) {
          // rg reports byte offsets; convert to UTF-16 columns
          const col = lineBuf.subarray(0, sm.start).toString('utf8').length + 1;
          const endCol = lineBuf.subarray(0, sm.end).toString('utf8').length + 1;
          matches.push({ path: p, line: d.line_number, col, endCol, preview: text.replace(/\r?\n$/, '') });
          if (matches.length >= MAX_RESULTS) { truncated = true; proc.kill(); break; }
        }
      }
    });
    proc.stderr.on('data', (c) => { err += c; });
    proc.on('close', (code) => {
      if (code === 2 && !matches.length && err) return reject(Object.assign(new Error(err.trim().split('\n').pop()), { status: 400 }));
      matches.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.col - b.col);
      resolve({ matches, truncated, engine: 'ripgrep' });
    });
    proc.on('error', reject);
  });
}

function globToRegex(g) {
  const re = g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\/?/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\u0000/g, '(?:.*/)?');
  return new RegExp((g.includes('/') ? '^' : '(?:^|/)') + re + '$');
}

async function jsSearch(ws, { query, regex, caseSensitive, wholeWord, include, exclude }) {
  let src = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (wholeWord) src = `\\b${src}\\b`;
  let re;
  try { re = new RegExp(src, caseSensitive ? 'g' : 'gi'); } catch (e) { throw Object.assign(new Error(e.message), { status: 400 }); }
  const inc = splitGlobs(include).map(globToRegex);
  const exc = splitGlobs(exclude).map(globToRegex);
  const files = await ws.files();
  const matches = [];
  let truncated = false;
  for (const f of files) {
    if (inc.length && !inc.some((r) => r.test(f))) continue;
    if (exc.some((r) => r.test(f))) continue;
    let text;
    try {
      const buf = await fsp.readFile(path.join(ws.root, f));
      if (buf.length > 4 * 1024 * 1024 || buf.subarray(0, 8000).includes(0)) continue;
      text = buf.toString('utf8');
    } catch { continue; }
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(lines[i]))) {
        matches.push({ path: f, line: i + 1, col: m.index + 1, endCol: m.index + 1 + m[0].length, preview: lines[i].slice(0, 400) });
        if (!m[0].length) re.lastIndex++;
        if (matches.length >= MAX_RESULTS) { truncated = true; break; }
      }
      if (truncated) break;
    }
    if (truncated) break;
  }
  return { matches, truncated, engine: 'builtin' };
}
