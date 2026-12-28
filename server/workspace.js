// Workspace: the directory the IDE is pointed at. Provides safe path
// resolution, directory listings for the project view, file walking for the
// indexer, and a recursive file watcher.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';

// Never shown in the tree
export const HIDDEN = new Set(['.git', '.DS_Store', 'node_modules', 'node_modules.nosync', '.idea', '.vscode', '.project', '.classpath', '.settings', '.factorypath']);
// Shown in the tree (marked "excluded") but never indexed or searched
export const EXCLUDED = new Set(['target', 'build', 'out', '.gradle', 'bin', '.settings', 'dist', '.mvn', 'generated']);

// what the Markdown preview may show of the project
const IMAGES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.svg': 'image/svg+xml' };
const MODULE_MARKERS = ['pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'];
const SOURCE_ROOTS = [
  ['src/main/java', 'source'], ['src/main/groovy', 'source'], ['src/main/kotlin', 'source'],
  ['src/test/java', 'test'], ['src/test/groovy', 'test'], ['src/test/kotlin', 'test'],
  ['src/main/resources', 'resources'], ['src/test/resources', 'testResources'],
  ['src/integrationTest/java', 'test'], ['src/integrationTest/groovy', 'test'],
];

export class Workspace extends EventEmitter {
  constructor(root) {
    super();
    this.setRoot(root);
  }

  setRoot(root) {
    const abs = path.resolve(root);
    const st = fs.statSync(abs);
    if (!st.isDirectory()) throw new Error(`Not a directory: ${abs}`);
    this.close();
    this.root = fs.realpathSync(abs);
    this.name = path.basename(this.root);
    this._fileList = null;
    this.startWatching();
  }

  // Resolve a workspace-relative path, refusing anything that escapes the root.
  resolve(rel = '') {
    const clean = String(rel).replace(/^\/+/, '');
    const abs = path.resolve(this.root, clean);
    if (abs !== this.root && !abs.startsWith(this.root + path.sep)) throw httpError(403, 'Path outside workspace');
    // follow symlinks and check again
    try {
      const real = fs.realpathSync(abs);
      if (real !== this.root && !real.startsWith(this.root + path.sep)) throw httpError(403, 'Path outside workspace');
    } catch (e) {
      if (e.status) throw e; // ENOENT is fine for new files
    }
    return abs;
  }

  rel(abs) { return path.relative(this.root, abs).split(path.sep).join('/'); }

  isExcludedRel(rel) {
    return rel.split('/').some((seg) => EXCLUDED.has(seg) || HIDDEN.has(seg));
  }

  async list(rel = '') {
    const dir = this.resolve(rel);
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    const out = [];
    for (const e of entries) {
      if (HIDDEN.has(e.name)) continue;
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      let isDir = e.isDirectory();
      if (e.isSymbolicLink()) {
        try { isDir = fs.statSync(path.join(dir, e.name)).isDirectory(); } catch { continue; }
      }
      const item = { name: e.name, path: childRel, dir: isDir };
      if (isDir) {
        if (EXCLUDED.has(e.name) || this.isExcludedRel(childRel)) item.excluded = true;
        try {
          const kids = fs.readdirSync(path.join(dir, e.name));
          const marker = MODULE_MARKERS.find((m) => kids.includes(m));
          if (marker) item.module = marker.startsWith('pom') ? 'maven' : 'gradle';
        } catch { /* ignore */ }
        for (const [suffix, kind] of SOURCE_ROOTS) {
          if (childRel === suffix || childRel.endsWith('/' + suffix)) item.sourceRoot = kind;
        }
      }
      out.push(item);
    }
    out.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) : a.dir ? -1 : 1));
    // IntelliJ-style "compact middle packages": a.b.c when a dir only contains one dir
    for (const item of out) {
      if (!item.dir || item.excluded || item.module) continue;
      if (!isInsideSourceRoot(item.path)) continue;
      let p = item.path, label = item.name;
      for (let depth = 0; depth < 20; depth++) {
        let kids;
        try { kids = fs.readdirSync(this.resolve(p), { withFileTypes: true }).filter((k) => !HIDDEN.has(k.name)); } catch { break; }
        if (kids.length !== 1 || !kids[0].isDirectory()) break;
        p = `${p}/${kids[0].name}`;
        label += '.' + kids[0].name;
      }
      if (p !== item.path) { item.compactPath = p; item.label = label; }
    }
    return out;
  }

  async readFile(rel) {
    const abs = this.resolve(rel);
    const st = await fsp.stat(abs);
    if (st.isDirectory()) throw httpError(400, 'Is a directory');
    if (st.size > 8 * 1024 * 1024) throw httpError(413, 'File too large (> 8 MB)');
    const buf = await fsp.readFile(abs);
    const binary = buf.subarray(0, 8000).includes(0);
    return { path: rel, size: st.size, mtime: st.mtimeMs, binary, text: binary ? null : buf.toString('utf8') };
  }

  /** An image file (by its extension; nothing else is given): {type, data}. */
  async readImage(rel) {
    const type = IMAGES[path.extname(rel).toLowerCase()];
    if (!type) throw httpError(415, 'Not an image');
    const abs = this.resolve(rel);
    const st = await fsp.stat(abs);
    if (!st.isFile()) throw httpError(400, 'Not a file');
    if (st.size > 20 * 1024 * 1024) throw httpError(413, 'Image too large (> 20 MB)');
    return { type, data: await fsp.readFile(abs) };
  }

  async writeFile(rel, text) {
    const abs = this.resolve(rel);
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, text, 'utf8');
    const st = await fsp.stat(abs);
    this._fileList = null;
    return { path: rel, mtime: st.mtimeMs, size: st.size };
  }

  async create(rel, dir) {
    const abs = this.resolve(rel);
    if (fs.existsSync(abs)) throw httpError(409, 'Already exists');
    if (dir) await fsp.mkdir(abs, { recursive: true });
    else { await fsp.mkdir(path.dirname(abs), { recursive: true }); await fsp.writeFile(abs, '', { flag: 'wx' }); }
    this._fileList = null;
  }

  async rename(from, to) {
    const a = this.resolve(from), b = this.resolve(to);
    if (fs.existsSync(b)) throw httpError(409, 'Target exists');
    await fsp.mkdir(path.dirname(b), { recursive: true });
    await fsp.rename(a, b);
    this._fileList = null;
  }

  async remove(rel) {
    const abs = this.resolve(rel);
    if (abs === this.root) throw httpError(400, 'Refusing to delete the workspace root');
    await fsp.rm(abs, { recursive: true });
    this._fileList = null;
  }

  // All non-excluded files (relative paths). Cached until something changes.
  async files() {
    if (this._fileList) return this._fileList;
    const out = [];
    const walk = async (dirAbs, rel) => {
      let entries;
      try { entries = await fsp.readdir(dirAbs, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (HIDDEN.has(e.name) || EXCLUDED.has(e.name)) continue;
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) await walk(path.join(dirAbs, e.name), r);
        else if (e.isFile()) out.push(r);
      }
    };
    await walk(this.root, '');
    out.sort();
    this._fileList = out;
    return out;
  }

  startWatching() {
    const pending = new Map();
    try {
      this.watcher = fs.watch(this.root, { recursive: true }, (_event, filename) => {
        if (!filename) return;
        const rel = String(filename).split(path.sep).join('/');
        if (rel.split('/').some((s) => HIDDEN.has(s))) return;
        clearTimeout(pending.get(rel));
        pending.set(rel, setTimeout(() => {
          pending.delete(rel);
          let kind = 'changed', isDir = false;
          try { isDir = fs.statSync(path.join(this.root, rel)).isDirectory(); } catch { kind = 'deleted'; }
          this._fileList = null;
          this.emit('change', { path: rel, kind, dir: isDir, excluded: this.isExcludedRel(rel) });
        }, 120));
      });
      this.watcher.on('error', (e) => console.warn('[watch]', e.message));
    } catch (e) {
      console.warn('[watch] recursive file watching unavailable:', e.message);
    }
  }

  close() {
    if (this.watcher) { this.watcher.close(); this.watcher = null; }
  }
}

function isInsideSourceRoot(rel) {
  return SOURCE_ROOTS.some(([s]) => rel.includes(s + '/'));
}

export function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}
