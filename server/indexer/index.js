// Project-wide symbol index for Java and Groovy ("semantic-lite").
//
// Resolution strategy (per identifier):
//   * imports / same file / same package / wildcard imports for type names
//   * receiver type inference for `a.b()` chains (vars, fields, method
//     return types, `new X()`, `this`, static type refs)
//   * member lookup walking extends/implements in the project
//   * fall back to a name-based global lookup
//
// All public query methods take/return 1-based line & column numbers (Monaco style).

import { parseSource } from './parser.js';
import { PRIMITIVES, NON_TYPE_KEYWORDS as NON_TYPE } from './tokenizer.js';

const TYPE_KINDS = new Set(['class', 'interface', 'enum', 'record', 'trait', 'annotation']);
const MEMBER_OPS = new Set(['.', '?.', '*.', '::', '.@', '.&']);

export function langOf(path) {
  if (path.endsWith('.java')) return 'java';
  if (path.endsWith('.groovy') || path.endsWith('.gradle') || path.endsWith('.gvy') || path.endsWith('.gy')) return 'groovy';
  return null;
}

export class ProjectIndex {
  constructor() {
    this.files = new Map();        // path -> FileInfo
    this.typesByFqn = new Map();   // fqn -> sym
    this.typesBySimple = new Map(); // simple name -> [sym]
    this.symbolsByName = new Map(); // name -> [sym]
    this.identFiles = new Map();   // identifier -> Set<path>
    this.version = 0;
    this._subtypes = null;
  }

  // ------------------------------------------------------------ maintenance
  update(path, text) {
    const lang = langOf(path);
    if (!lang) return null;
    this.remove(path);
    let parsed;
    try {
      parsed = parseSource(text, lang);
    } catch (e) {
      console.error('[index] parse failed', path, e.message);
      return null;
    }
    const fi = { path, text, ...parsed, lines: null };
    for (const s of fi.symbols) {
      s.file = path;
      s.id = `${path}#${s.s}`;
      s.fi = fi;
      push(this.symbolsByName, s.name, s);
    }
    for (const t of fi.types) {
      this.typesByFqn.set(t.fqn, t);
      push(this.typesBySimple, t.name, t);
    }
    for (const name of fi.refs.keys()) {
      let set = this.identFiles.get(name);
      if (!set) this.identFiles.set(name, set = new Set());
      set.add(path);
    }
    this.files.set(path, fi);
    this.version++;
    this._subtypes = null;
    return fi;
  }

  remove(path) {
    const fi = this.files.get(path);
    if (!fi) return;
    for (const s of fi.symbols) pull(this.symbolsByName, s.name, s);
    for (const t of fi.types) {
      if (this.typesByFqn.get(t.fqn) === t) this.typesByFqn.delete(t.fqn);
      pull(this.typesBySimple, t.name, t);
    }
    for (const name of fi.refs.keys()) {
      const set = this.identFiles.get(name);
      if (set) { set.delete(path); if (!set.size) this.identFiles.delete(name); }
    }
    this.files.delete(path);
    this.version++;
    this._subtypes = null;
  }

  stats() {
    let symbols = 0;
    for (const fi of this.files.values()) symbols += fi.symbols.length;
    return { files: this.files.size, types: this.typesByFqn.size, symbols };
  }

  // ------------------------------------------------------------ positions
  lineStarts(fi) {
    if (!fi.lines) {
      const starts = [0];
      for (let i = 0; i < fi.text.length; i++) if (fi.text[i] === '\n') starts.push(i + 1);
      fi.lines = starts;
    }
    return fi.lines;
  }
  offsetAt(fi, line, col) {
    const ls = this.lineStarts(fi);
    return (ls[line - 1] ?? fi.text.length) + col - 1;
  }
  posOf(fi, off) {
    const ls = this.lineStarts(fi);
    let lo = 0, hi = ls.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (ls[mid] <= off) lo = mid; else hi = mid - 1; }
    return { line: lo + 1, col: off - ls[lo] + 1 };
  }
  lineText(fi, line) {
    const ls = this.lineStarts(fi);
    const a = ls[line - 1] ?? 0;
    const b = ls[line] !== undefined ? ls[line] - 1 : fi.text.length;
    return fi.text.slice(a, b);
  }
  tokenAt(fi, off) {
    const toks = fi.toks;
    let lo = 0, hi = toks.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const t = toks[mid];
      if (off < t.s) hi = mid - 1;
      else if (off >= t.e) lo = mid + 1;
      else return mid;
    }
    // cursor directly after an identifier counts too
    if (lo > 0 && toks[lo - 1] && toks[lo - 1].e === off) return lo - 1;
    return -1;
  }
  lastTokenBefore(fi, off) {
    const toks = fi.toks;
    let lo = 0, hi = toks.length - 1, ans = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (toks[mid].e <= off) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
    return ans;
  }

  location(sym) {
    const fi = sym.fi || this.files.get(sym.file);
    const a = this.posOf(fi, sym.s), b = this.posOf(fi, sym.e);
    return { path: sym.file, line: a.line, col: a.col, endLine: b.line, endCol: b.col };
  }
  tokLocation(fi, k) {
    const t = fi.toks[k];
    return { path: fi.path, line: t.l + 1, col: t.c + 1, endLine: t.l + 1, endCol: t.c + 1 + (t.e - t.s) };
  }

  // ------------------------------------------------------------ structure
  enclosing(fi, off, kinds) {
    let best = null;
    for (const s of fi.symbols) {
      if (!kinds.has(s.kind) || s.bodyStart === undefined) continue;
      if (off >= s.bodyStart && off <= s.bodyEnd) {
        if (!best || s.bodyStart >= best.bodyStart) best = s;
      }
    }
    return best;
  }
  enclosingType(fi, off) { return this.enclosing(fi, off, TYPE_KINDS); }
  enclosingMethod(fi, off) { return this.enclosing(fi, off, METHOD_KINDS); }
  // method/field whose declaration range contains off (for "caller" grouping)
  enclosingMember(fi, off) {
    let best = null;
    for (const s of fi.symbols) {
      if (s.kind !== 'method' && s.kind !== 'constructor' && s.kind !== 'field') continue;
      if (off >= s.rangeStart && off <= s.rangeEnd && (!best || s.rangeStart >= best.rangeStart)) best = s;
    }
    return best || this.enclosingType(fi, off);
  }

  membersOf(type) {
    const fi = type.fi;
    return fi.symbols.filter((s) => s.owner === type);
  }

  supertypesOf(type) {
    const out = [];
    for (const sup of type.supers || []) {
      const t = this.resolveTypeName(type.fi, sup.name, type.s);
      if (t && t !== type) out.push(t);
    }
    return out;
  }

  // All project types reachable through extends/implements (incl. self), BFS order.
  hierarchyUp(type) {
    const seen = new Set([type]);
    const out = [type];
    for (let i = 0; i < out.length && i < 64; i++) {
      for (const s of this.supertypesOf(out[i])) if (!seen.has(s)) { seen.add(s); out.push(s); }
    }
    return out;
  }

  subtypes() {
    if (this._subtypes) return this._subtypes;
    const map = new Map();
    for (const t of this.typesByFqn.values()) {
      for (const s of this.supertypesOf(t)) push(map, s.id, t);
    }
    this._subtypes = map;
    return map;
  }
  hierarchyDown(type) {
    const map = this.subtypes();
    const out = [];
    const seen = new Set([type.id]);
    const queue = [type];
    while (queue.length) {
      const t = queue.shift();
      for (const s of map.get(t.id) || []) if (!seen.has(s.id)) { seen.add(s.id); out.push(s); queue.push(s); }
    }
    return out;
  }

  // --------------------------------------------------------- type resolution
  resolveTypeName(fi, rawName, off = 0) {
    if (!rawName) return null;
    let name = String(rawName).replace(/<.*$/s, '').replace(/\[\]|\.\.\./g, '').trim();
    if (!name || PRIMITIVES.has(name) || name === 'def' || name === 'var') return null;
    if (this.typesByFqn.has(name)) return this.typesByFqn.get(name);
    const parts = name.split('.');
    const head = parts[0];
    const rest = parts.slice(1);
    const descend = (t) => {
      for (const p of rest) {
        const inner = t && t.fi.types.find((x) => x.owner === t && x.name === p);
        if (!inner) return null;
        t = inner;
      }
      return t;
    };
    // nested type visible from the enclosing type chain
    const enc = off ? this.enclosingType(fi, off) : null;
    for (let t = enc; t; t = t.owner) {
      const inner = fi.types.find((x) => x.owner === t && x.name === head);
      if (inner) return descend(inner);
      if (t.name === head) return descend(t);
      // inherited nested types
      for (const sup of this.hierarchyUp(t).slice(1)) {
        const inh = sup.fi.types.find((x) => x.owner === sup && x.name === head);
        if (inh) return descend(inh);
      }
    }
    // top-level type in same file
    const local = fi.types.find((x) => !x.owner && x.name === head);
    if (local) return descend(local);
    // explicit imports
    for (const imp of fi.imports) {
      if (imp.wildcard || imp.static) continue;
      const simple = imp.alias || imp.name.split('.').pop();
      if (simple === head) {
        const t = this.typesByFqn.get(imp.name);
        return t ? descend(t) : null; // imported but external
      }
    }
    // same package
    const samePkg = this.typesByFqn.get((fi.pkg ? fi.pkg + '.' : '') + head);
    if (samePkg) return descend(samePkg);
    // wildcard imports
    for (const imp of fi.imports) {
      if (!imp.wildcard) continue;
      const t = this.typesByFqn.get(imp.name + '.' + head);
      if (t) return descend(t);
    }
    // fully qualified with a nested part:  a.b.Outer.Inner
    for (let k = parts.length - 1; k > 0; k--) {
      const t = this.typesByFqn.get(parts.slice(0, k).join('.'));
      if (t) {
        let cur = t;
        for (const p of parts.slice(k)) cur = cur && cur.fi.types.find((x) => x.owner === cur && x.name === p);
        if (cur) return cur;
      }
    }
    return null;
  }

  // Find a member by name in a type and its supertypes.
  findMember(type, name, { methods = true, fields = true, types = true } = {}) {
    const out = [];
    for (const t of this.hierarchyUp(type)) {
      for (const m of this.membersOf(t)) {
        if (m.name !== name) continue;
        if ((methods && m.kind === 'method') || (fields && (m.kind === 'field' || m.kind === 'enumConstant')) || (types && TYPE_KINDS.has(m.kind))) out.push(m);
      }
      if (out.length) return out;
    }
    // Groovy/JavaBean property <-> accessor mapping
    const acc = /^(get|is|set)([A-Z]\w*)$/.exec(name);
    if (acc && fields) {
      const prop = acc[2][0].toLowerCase() + acc[2].slice(1);
      for (const t of this.hierarchyUp(type)) {
        const f = this.membersOf(t).find((m) => m.kind === 'field' && m.name === prop);
        if (f) return [f];
      }
    }
    if (methods && fields && /^[a-z]/.test(name)) {
      // property access to a getter:  order.status  -> getStatus()
      const cap = name[0].toUpperCase() + name.slice(1);
      for (const t of this.hierarchyUp(type)) {
        const g = this.membersOf(t).find((m) => m.kind === 'method' && (m.name === 'get' + cap || m.name === 'is' + cap));
        if (g) return [g];
      }
    }
    return out;
  }

  typeOfSymbol(sym) {
    if (!sym) return null;
    if (TYPE_KINDS.has(sym.kind)) return sym;
    const fi = sym.fi;
    if (sym.kind === 'method') return this.resolveTypeName(fi, sym.returnType, sym.s);
    if (sym.kind === 'enumConstant') return sym.owner;
    if (sym.kind === 'field') {
      if ((sym.type === 'def' || sym.type === 'var') && sym.init > 0) return this.inferInitializer(fi, sym.init);
      return this.resolveTypeName(fi, sym.type, sym.s);
    }
    if (sym.kind === 'variable') {
      const v = sym.decl;
      if ((v.type === 'def' || v.type === 'var' || !v.type) && v.init > 0) return this.inferInitializer(fi, v.init);
      return this.resolveTypeName(fi, v.type, v.s);
    }
    return null;
  }

  // ------------------------------------------------------ expression typing
  visibleVar(fi, name, off) {
    let best = null;
    for (const v of fi.varDecls) {
      if (v.name !== name) continue;
      if (off < v.scopeStart || off > v.scopeEnd) continue;
      if (!v.param && v.s > off) continue;
      if (!best || v.s > best.s) best = v;
    }
    return best;
  }

  varSymbol(fi, v) {
    return { name: v.name, kind: 'variable', file: fi.path, fi, s: v.s, e: v.e, id: `${fi.path}#${v.s}`, decl: v, type: v.type, param: !!v.param };
  }

  inferInitializer(fi, k, depth = 0) {
    const toks = fi.toks;
    if (!toks[k] || depth > 6) return null;
    // walk forward over a primary + member chain and type its last token
    let j = k;
    if (toks[j].v === 'new') {
      j++;
      let name = '';
      while (toks[j] && toks[j].k === 'id') { name += toks[j].v; if (toks[j + 1] && toks[j + 1].v === '.') { name += '.'; j += 2; } else break; }
      return this.resolveTypeName(fi, name, toks[k].s);
    }
    let last = -1;
    while (toks[j]) {
      if (toks[j].k === 'id' || toks[j].k === 'str') {
        last = j; j++;
        if (toks[j] && toks[j].v === '(') { j = matchForward(toks, j); last = j - 1; }
        if (toks[j] && MEMBER_OPS.has(toks[j].v) && toks[j + 1] && toks[j + 1].k === 'id' && !toks[j + 1].nl) { j++; continue; }
      }
      break;
    }
    if (last < 0) return null;
    return this.inferTypeEndingAt(fi, last, depth + 1);
  }

  // Type of the expression whose last token is at index k.
  inferTypeEndingAt(fi, k, depth = 0) {
    const toks = fi.toks;
    const t = toks[k];
    if (!t || depth > 8) return null;
    if (t.k === 'op' && t.v === ')') {
      const open = matchBackward(toks, k);
      const before = toks[open - 1];
      if (before && before.k === 'id') {
        if (toks[open - 2] && toks[open - 2].v === 'new') return this.resolveTypeName(fi, before.v, before.s);
        const targets = this.resolveAt(fi, open - 1, depth + 1);
        for (const m of targets) {
          const ty = this.typeOfSymbol(m);
          if (ty) return ty;
        }
      }
      return null;
    }
    if (t.k !== 'id') return null;
    const prev = toks[k - 1];
    if (prev && MEMBER_OPS.has(prev.v)) {
      const targets = this.resolveAt(fi, k, depth + 1);
      for (const m of targets) { const ty = this.typeOfSymbol(m); if (ty) return ty; }
      return null;
    }
    if (t.v === 'this') return this.enclosingType(fi, t.s);
    if (t.v === 'super') { const enc = this.enclosingType(fi, t.s); return enc ? this.supertypesOf(enc)[0] || null : null; }
    const targets = this.resolveAt(fi, k, depth + 1);
    for (const m of targets) { const ty = this.typeOfSymbol(m); if (ty) return ty; }
    return null;
  }

  // ------------------------------------------------------ core resolution
  // Returns an array of symbols the identifier token at k refers to.
  resolveAt(fi, k, depth = 0) {
    const toks = fi.toks;
    const t = toks[k];
    if (!t || t.k !== 'id' || depth > 10) return [];
    const name = t.v;
    const prev = toks[k - 1];
    const next = toks[k + 1];
    const isCall = !!next && next.v === '(';

    // declaration itself
    const self = fi.symbols.find((s) => s.tok === k);
    if (self) return [self];
    const selfVar = fi.varDecls.find((v) => v.tok === k);
    if (selfVar) return [this.varSymbol(fi, selfVar)];

    // inside an import
    const imp = fi.imports.find((im) => k >= im.startTok && k < im.endTok);
    if (imp) {
      let q = '';
      for (let j = imp.startTok; j <= k; j++) if (toks[j].k === 'id') q += (q ? '.' : '') + toks[j].v;
      const ty = this.typesByFqn.get(q);
      if (ty) return [ty];
      if (imp.static) {
        const owner = this.typesByFqn.get(q.split('.').slice(0, -1).join('.'));
        if (owner) return this.findMember(owner, name);
      }
      return [];
    }

    if (prev && MEMBER_OPS.has(prev.v)) {
      const recvEnd = k - 2;
      const recvTok = toks[recvEnd];
      let recvType = this.inferTypeEndingAt(fi, recvEnd, depth + 1);
      if (!recvType && recvTok && recvTok.k === 'id') {
        // qualified name  com.example.Foo  or Outer.Inner
        let q = name, j = k - 2;
        while (toks[j] && toks[j].k === 'id') { q = toks[j].v + '.' + q; if (toks[j - 1] && toks[j - 1].v === '.') j -= 2; else break; }
        const ty = this.typesByFqn.get(q) || this.resolveTypeName(fi, q, t.s);
        if (ty) return [ty];
      }
      if (recvType) {
        const ms = this.findMember(recvType, name, { methods: isCall || prev.v === '::' || prev.v === '.&', fields: !isCall, types: !isCall });
        if (ms.length) return this.pickOverload(ms, fi, k);
        if (isCall) {
          // implicit record accessor / groovy property getter
          const f = this.findMember(recvType, name, { methods: false, fields: true, types: false });
          if (f.length) return f;
        }
        return [];
      }
      return this.globalLookup(name, isCall ? 'method' : null);
    }

    if (isCall) {
      // method declaration inside an anonymous class / local class body:  Type name(...) {
      if (prev && (prev.k === 'id' && !NON_TYPE.has(prev.v) || prev.v === '>' || prev.v === ']')) {
        const after = fi.toks[matchForward(fi.toks, k + 1)];
        if (after && (after.v === '{' || after.v === 'throws')) return [];
      }
      if (prev && prev.v === 'new') { const ty = this.resolveTypeName(fi, name, t.s); return ty ? [this.constructorOf(ty, fi, k) || ty] : []; }
      // closure variable call in groovy:  foo()
      const v = this.visibleVar(fi, name, t.s);
      if (v && fi.lang === 'groovy') return [this.varSymbol(fi, v)];
      for (let enc = this.enclosingType(fi, t.s); enc; enc = enc.owner) {
        const ms = this.findMember(enc, name, { methods: true, fields: false, types: false });
        if (ms.length) return this.pickOverload(ms, fi, k);
      }
      // script-level methods
      const top = fi.symbols.filter((s) => s.kind === 'method' && !s.owner && s.name === name);
      if (top.length) return top;
      const st = this.staticImport(fi, name);
      if (st.length) return st;
      if (name === 'this' || name === 'super') return [];
      return this.globalLookup(name, 'method');
    }

    // plain identifier
    if (/^[A-Z]/.test(name)) {
      const ty = this.resolveTypeName(fi, name, t.s);
      if (ty) return [ty];
    }
    const v = this.visibleVar(fi, name, t.s);
    if (v) return [this.varSymbol(fi, v)];
    for (let enc = this.enclosingType(fi, t.s); enc; enc = enc.owner) {
      const ms = this.findMember(enc, name, { methods: false, fields: true, types: true });
      if (ms.length) return ms;
      if (prev && prev.v === '::') break;
    }
    const scriptVar = fi.symbols.find((s) => s.scriptVar && s.name === name);
    if (scriptVar) return [scriptVar];
    const st = this.staticImport(fi, name);
    if (st.length) return st;
    if (/^[A-Z]/.test(name)) return this.globalLookup(name, 'type');
    return [];
  }

  constructorOf(type, fi, k) {
    const ctors = this.membersOf(type).filter((m) => m.kind === 'constructor');
    if (!ctors.length) return null;
    return this.pickOverload(ctors, fi, k)[0];
  }

  // choose overloads by argument count when possible
  pickOverload(ms, fi, k) {
    if (ms.length < 2) return ms;
    const toks = fi.toks;
    let j = k + 1;
    if (!toks[j] || toks[j].v !== '(') return ms;
    const end = matchForward(toks, j) - 1;
    let argc = 0, depth = 0, any = false;
    for (let q = j + 1; q < end; q++) {
      const v = toks[q].v;
      any = true;
      if (v === '(' || v === '[' || v === '{') depth++;
      else if (v === ')' || v === ']' || v === '}') depth--;
      else if (v === ',' && depth === 0) argc++;
    }
    if (any) argc++;
    const exact = ms.filter((m) => !m.params || m.params.length === argc);
    return exact.length ? exact : ms;
  }

  staticImport(fi, name) {
    for (const imp of fi.imports) {
      if (!imp.static) continue;
      const parts = imp.name.split('.');
      if (imp.wildcard) {
        const owner = this.typesByFqn.get(imp.name);
        if (owner) { const ms = this.findMember(owner, name); if (ms.length) return ms; }
      } else if (parts[parts.length - 1] === name) {
        const owner = this.typesByFqn.get(parts.slice(0, -1).join('.'));
        if (owner) return this.findMember(owner, name);
      }
    }
    return [];
  }

  // Name-based fallback. The result is flagged `ambiguous` so callers can
  // treat it as a "possible" match rather than a resolved one.
  globalLookup(name, kind) {
    const all = this.symbolsByName.get(name) || [];
    let r;
    if (kind === 'method') r = all.filter((s) => s.kind === 'method' || s.kind === 'constructor');
    else if (kind === 'type') r = all.filter((s) => TYPE_KINDS.has(s.kind));
    else r = all.slice();
    r.ambiguous = true;
    return r;
  }

  // ======================================================== public queries
  fileOrOverlay(path, text) {
    let fi = this.files.get(path);
    if (text !== undefined && text !== null && (!fi || fi.text !== text)) fi = this.update(path, text);
    return fi;
  }

  definition(path, line, col, text) {
    const fi = this.fileOrOverlay(path, text);
    if (!fi) return [];
    const off = this.offsetAt(fi, line, col);
    const k = this.tokenAt(fi, off);
    if (k < 0) return [];
    const syms = this.resolveAt(fi, k);
    return dedupe(syms.map((s) => ({ ...this.location(s), name: s.name, kind: s.kind, isDeclaration: s.tok === k && s.file === path })));
  }

  // Method "family": the method plus overridden / overriding methods.
  methodFamily(m) {
    const fam = new Set([m]);
    if (m.kind !== 'method' || !m.owner) return fam;
    const arity = m.params ? m.params.length : -1;
    const same = (x) => x.kind === 'method' && x.name === m.name && (arity < 0 || !x.params || x.params.length === arity);
    const roots = [m.owner, ...this.hierarchyUp(m.owner).slice(1)];
    for (const t of roots) for (const x of this.membersOf(t)) if (same(x)) fam.add(x);
    for (const t of [...fam].map((x) => x.owner)) {
      for (const sub of this.hierarchyDown(t)) for (const x of this.membersOf(sub)) if (same(x)) fam.add(x);
    }
    return fam;
  }

  references(path, line, col, text, { includeDeclaration = true } = {}) {
    const fi = this.fileOrOverlay(path, text);
    if (!fi) return { target: null, refs: [] };
    const off = this.offsetAt(fi, line, col);
    const k = this.tokenAt(fi, off);
    if (k < 0) return { target: null, refs: [] };
    const targets = this.resolveAt(fi, k);
    if (!targets.length) {
      // unresolved: textual identifier usages
      return { target: { name: fi.toks[k].v, kind: 'text' }, refs: this.textualRefs(fi.toks[k].v) };
    }
    return { target: this.describe(targets[0]), refs: this.referencesTo(targets, { includeDeclaration }) };
  }

  referencesTo(targets, { includeDeclaration = true, includePossible = true } = {}) {
    const target = targets[0];
    const out = [];
    if (target.kind === 'variable') {
      const fi = target.fi;
      const v = target.decl;
      for (const k of fi.refs.get(target.name) || []) {
        const t = fi.toks[k];
        if (t.s < v.scopeStart || t.s > v.scopeEnd) continue;
        if (fi.toks[k - 1] && MEMBER_OPS.has(fi.toks[k - 1].v)) continue;
        if (k === v.tok && !includeDeclaration) continue;
        const r = this.resolveAt(fi, k);
        if (r.some((x) => x.id === target.id)) out.push(this.refEntry(fi, k, k === v.tok));
      }
      return out;
    }
    let ids = new Set(targets.map((t) => t.id));
    for (const t of targets) if (t.kind === 'method') for (const f of this.methodFamily(t)) ids.add(f.id);
    // constructors are usages of the type, too
    const typeTarget = TYPE_KINDS.has(target.kind) ? target : null;
    const names = new Set(targets.map((t) => t.name));
    const accessorNames = new Set();
    if (target.kind === 'field') {
      const cap = target.name[0].toUpperCase() + target.name.slice(1);
      ['get', 'is', 'set'].forEach((p) => accessorNames.add(p + cap));
    }
    for (const name of [...names, ...accessorNames]) {
      for (const path of this.identFiles.get(name) || []) {
        const fi = this.files.get(path);
        for (const k of fi.refs.get(name) || []) {
          const isDecl = fi.symbols.some((s) => s.tok === k && ids.has(s.id));
          if (isDecl && !includeDeclaration) continue;
          const r = isDecl ? [] : this.resolveAt(fi, k);
          let hit = isDecl || r.some((x) => ids.has(x.id) || (typeTarget && x.kind === 'constructor' && x.owner === typeTarget));
          if (!hit && accessorNames.has(name)) {
            // explicit getter calls on a property without explicit getter method
            hit = r.some((x) => x.id === target.id);
          }
          if (hit && r.ambiguous && r.length > 1) {
            if (includePossible) out.push({ ...this.refEntry(fi, k, false), access: 'possible' });
          } else if (hit) out.push(this.refEntry(fi, k, isDecl));
        }
      }
    }
    // order: by path, then line
    out.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.col - b.col);
    return out;
  }

  textualRefs(name) {
    const out = [];
    for (const path of this.identFiles.get(name) || []) {
      const fi = this.files.get(path);
      for (const k of fi.refs.get(name) || []) out.push(this.refEntry(fi, k, false));
    }
    return out;
  }

  refEntry(fi, k, isDecl) {
    const loc = this.tokLocation(fi, k);
    const member = this.enclosingMember(fi, fi.toks[k].s);
    const toks = fi.toks;
    let access = 'read';
    const nx = toks[k + 1];
    if (isDecl) access = 'declaration';
    else if (nx && nx.v === '(') access = 'call';
    else if (nx && ['=', '+=', '-=', '++', '--'].includes(nx.v)) access = 'write';
    return {
      ...loc,
      preview: this.lineText(fi, loc.line),
      access,
      container: member ? this.describe(member).label : null,
    };
  }

  describe(sym) {
    if (!sym) return null;
    const owner = sym.owner ? sym.owner.name + '.' : '';
    let label = sym.name;
    if (sym.kind === 'method' || sym.kind === 'constructor') label = `${owner}${sym.name}(${(sym.params || []).map((p) => shortType(p.type)).join(', ')})`;
    else if (TYPE_KINDS.has(sym.kind)) label = sym.qualifiedName || sym.name;
    else label = owner + sym.name;
    return { name: sym.name, kind: sym.kind, label, detail: this.signature(sym), ...this.location(sym), fqn: sym.fqn, id: sym.id };
  }

  signature(sym) {
    const mods = (sym.modifiers || []).filter((m) => m !== 'default').join(' ');
    const ann = (sym.annotations || []).map((a) => '@' + a.name + (a.args ? `(${a.args.trim()})` : '')).join('\n');
    const pre = (ann ? ann + '\n' : '') + (mods ? mods + ' ' : '');
    switch (sym.kind) {
      case 'method':
        return `${pre}${sym.returnType || 'void'} ${sym.name}(${(sym.params || []).map((p) => `${p.type} ${p.name}`.trim()).join(', ')})`;
      case 'constructor':
        return `${pre}${sym.name}(${(sym.params || []).map((p) => `${p.type} ${p.name}`.trim()).join(', ')})`;
      case 'field': return `${pre}${sym.type} ${sym.name}`;
      case 'enumConstant': return `${sym.owner ? sym.owner.name + '.' : ''}${sym.name}`;
      case 'variable': return `${sym.type || 'def'} ${sym.name}`;
      default: {
        const sup = (sym.supers || []).map((s) => `${s.kind} ${s.name}`).join(' ');
        return `${pre}${sym.kind === 'annotation' ? '@interface' : sym.kind} ${sym.fqn || sym.name}${sup ? ' ' + sup : ''}`;
      }
    }
  }

  hover(path, line, col, text) {
    const fi = this.fileOrOverlay(path, text);
    if (!fi) return null;
    const off = this.offsetAt(fi, line, col);
    const k = this.tokenAt(fi, off);
    if (k < 0) return null;
    const syms = this.resolveAt(fi, k);
    if (!syms.length) return null;
    const s = syms[0];
    const t = fi.toks[k];
    const a = this.posOf(fi, t.s), b = this.posOf(fi, t.e);
    let where = '';
    if (s.owner) where = s.owner.fqn || s.owner.name;
    else if (s.fqn) where = '';
    return {
      range: { line: a.line, col: a.col, endLine: b.line, endCol: b.col },
      signature: this.signature(s),
      lang: s.fi ? s.fi.lang : fi.lang,
      where,
      doc: s.doc ? cleanDoc(s.doc) : null,
      kind: s.kind,
      more: syms.length > 1 ? syms.length - 1 : 0,
    };
  }

  documentSymbols(path, text) {
    const fi = this.fileOrOverlay(path, text);
    if (!fi) return [];
    const build = (owner) => fi.symbols.filter((s) => s.owner === owner && s.kind !== 'variable').map((s) => {
      const r0 = this.posOf(fi, s.rangeStart), r1 = this.posOf(fi, s.rangeEnd);
      const sel = this.location(s);
      return {
        name: s.name,
        kind: s.kind,
        detail: s.kind === 'method' || s.kind === 'constructor' ? `(${(s.params || []).map((p) => shortType(p.type)).join(', ')})${s.returnType ? ' : ' + shortType(s.returnType) : ''}` : (s.type ? shortType(s.type) : ''),
        modifiers: s.modifiers,
        annotations: s.annotations.map((a) => a.name),
        range: { line: r0.line, col: r0.col, endLine: r1.line, endCol: r1.col },
        selection: { line: sel.line, col: sel.col, endLine: sel.endLine, endCol: sel.endCol },
        children: TYPE_KINDS.has(s.kind) ? build(s) : [],
      };
    });
    return build(null);
  }

  workspaceSymbols(query, limit = 200) {
    const q = (query || '').trim();
    const out = [];
    const isTypeQuery = /^[A-Z]/.test(q) || q === '';
    for (const fi of this.files.values()) {
      for (const s of fi.symbols) {
        if (s.kind === 'variable') continue;
        const score = fuzzyScore(q, s.name);
        if (score <= 0) continue;
        let bonus = TYPE_KINDS.has(s.kind) ? 30 : 0;
        if (!isTypeQuery && !TYPE_KINDS.has(s.kind)) bonus += 10;
        out.push({ score: score + bonus, s });
      }
    }
    out.sort((a, b) => b.score - a.score || a.s.name.length - b.s.name.length);
    return out.slice(0, limit).map(({ s }) => ({ ...this.describe(s), container: s.owner ? s.owner.fqn || s.owner.name : (s.fi.pkg || '') }));
  }

  // ------------------------------------------------------- call hierarchy
  prepareHierarchy(path, line, col, text) {
    const fi = this.fileOrOverlay(path, text);
    if (!fi) return [];
    const off = this.offsetAt(fi, line, col);
    const k = this.tokenAt(fi, off);
    let syms = k >= 0 ? this.resolveAt(fi, k) : [];
    syms = syms.filter((s) => s.kind === 'method' || s.kind === 'constructor');
    if (!syms.length) {
      const m = this.enclosingMethod(fi, off);
      if (m) syms = [m];
    }
    return syms.map((s) => this.describe(s));
  }

  symbolById(id) {
    const hash = id.lastIndexOf('#');
    const path = id.slice(0, hash);
    const s = Number(id.slice(hash + 1));
    const fi = this.files.get(path);
    if (!fi) return null;
    return fi.symbols.find((x) => x.s === s) || null;
  }

  incomingCalls(id) {
    const target = this.symbolById(id);
    if (!target) return [];
    const refs = this.referencesTo([target], { includeDeclaration: false, includePossible: false });
    const groups = new Map();
    for (const r of refs) {
      const fi = this.files.get(r.path);
      const off = this.offsetAt(fi, r.line, r.col);
      const caller = this.enclosingMember(fi, off);
      const key = caller ? caller.id : r.path;
      if (!groups.has(key)) groups.set(key, { from: caller ? this.describe(caller) : { name: r.path.split('/').pop(), kind: 'file', label: r.path, path: r.path, line: 1, col: 1 }, ranges: [] });
      groups.get(key).ranges.push(r);
    }
    return [...groups.values()];
  }

  outgoingCalls(id) {
    const m = this.symbolById(id);
    if (!m || m.bodyStart === undefined) return [];
    const fi = m.fi;
    const groups = new Map();
    for (let k = 0; k < fi.toks.length; k++) {
      const t = fi.toks[k];
      if (t.s < m.bodyStart) continue;
      if (t.s > m.bodyEnd) break;
      if (t.k !== 'id' || !fi.toks[k + 1] || fi.toks[k + 1].v !== '(') continue;
      const targets = this.resolveAt(fi, k).filter((s) => s.kind === 'method' || s.kind === 'constructor');
      if (!targets.length) continue;
      const to = targets[0];
      if (!groups.has(to.id)) groups.set(to.id, { to: this.describe(to), ranges: [] });
      groups.get(to.id).ranges.push(this.tokLocation(fi, k));
    }
    return [...groups.values()];
  }

  // ------------------------------------------------------- type hierarchy
  typeHierarchy(path, line, col, text) {
    const fi = this.fileOrOverlay(path, text);
    if (!fi) return null;
    const off = this.offsetAt(fi, line, col);
    const k = this.tokenAt(fi, off);
    let t = k >= 0 ? this.resolveAt(fi, k).find((s) => TYPE_KINDS.has(s.kind)) : null;
    if (!t) t = this.enclosingType(fi, off);
    if (!t) return null;
    return {
      type: this.describe(t),
      supers: this.hierarchyUp(t).slice(1).map((x) => this.describe(x)),
      externalSupers: (t.supers || []).filter((s) => !this.resolveTypeName(t.fi, s.name, t.s)).map((s) => s.name),
      subs: this.hierarchyDown(t).map((x) => this.describe(x)),
    };
  }

  // Implementations of an interface/class or overriding methods.
  implementations(path, line, col, text) {
    const fi = this.fileOrOverlay(path, text);
    if (!fi) return [];
    const k = this.tokenAt(fi, this.offsetAt(fi, line, col));
    if (k < 0) return [];
    const [s] = this.resolveAt(fi, k);
    if (!s) return [];
    if (TYPE_KINDS.has(s.kind)) return this.hierarchyDown(s).map((t) => this.describe(t));
    if (s.kind === 'method' && s.owner) {
      const subs = new Set(this.hierarchyDown(s.owner));
      return [...this.methodFamily(s)].filter((m) => subs.has(m.owner)).map((m) => this.describe(m));
    }
    return [];
  }

  // ------------------------------------------------------- completion
  completion(path, line, col, text) {
    const fi = this.fileOrOverlay(path, text);
    if (!fi) return { items: [] };
    const off = this.offsetAt(fi, line, col);
    const src = fi.text;
    // prefix being typed
    let p = off;
    while (p > 0 && /[\w$]/.test(src[p - 1])) p--;
    const prefix = src.slice(p, off);
    let q = p;
    while (q > 0 && (src[q - 1] === ' ' || src[q - 1] === '\t')) q--;
    const items = [];
    const seen = new Set();
    const add = (it) => { const key = it.label + '|' + it.kind; if (!seen.has(key)) { seen.add(key); items.push(it); } };
    const encType = this.enclosingType(fi, off);
    const isAnnotation = src[q - 1] === '@';
    const isMember = src[q - 1] === '.' || (src[q - 1] === ':' && src[q - 2] === ':');

    if (isMember) {
      const dotOff = src[q - 1] === '.' ? q - 1 : q - 2;
      const dotTok = this.lastTokenBefore(fi, dotOff + 1);
      let recv = dotTok > 0 ? this.inferTypeEndingAt(fi, dotTok - 1) : null;
      let staticOnly = false;
      if (dotTok > 0) {
        const rt = fi.toks[dotTok - 1];
        if (rt && rt.k === 'id' && /^[A-Z]/.test(rt.v) && recv && recv.name === rt.v && !this.visibleVar(fi, rt.v, rt.s)) staticOnly = true;
      }
      if (recv) {
        const seenNames = new Set();
        for (const t of this.hierarchyUp(recv)) {
          for (const m of this.membersOf(t)) {
            if (m.kind === 'constructor') continue;
            if (staticOnly && !(m.modifiers.includes('static') || m.kind === 'enumConstant' || TYPE_KINDS.has(m.kind))) continue;
            if (m.modifiers.includes('private') && (!encType || encType.fi !== m.fi)) continue;
            const key = m.kind + m.name + (m.params ? m.params.length : '');
            if (seenNames.has(key)) continue;
            seenNames.add(key);
            add(this.completionItem(m, t !== recv ? t.name : null));
          }
          // record accessor methods
          if (t.kind === 'record') for (const c of t.components || []) add({ label: c.name, kind: 'method', detail: `${shortType(c.type)} ${c.name}()`, insertText: `${c.name}()`, sortText: '1' });
          // groovy property style for getters
        }
        if (staticOnly) add({ label: 'class', kind: 'keyword', insertText: 'class', sortText: '9' });
        return { items, prefix, receiver: recv.fqn };
      }
      return { items, prefix, receiver: null };
    }

    if (isAnnotation) {
      for (const t of this.typesByFqn.values()) if (t.kind === 'annotation') add(this.typeCompletion(fi, t, off));
      return { items, prefix, annotation: true };
    }

    // locals & params in scope
    for (const v of fi.varDecls) {
      if (off < v.scopeStart || off > v.scopeEnd) continue;
      if (!v.param && v.s > off) continue;
      add({ label: v.name, kind: 'variable', detail: shortType(v.type || 'def'), insertText: v.name, sortText: '0' });
    }
    // members of enclosing types
    for (let t = encType; t; t = t.owner) {
      for (const sup of this.hierarchyUp(t)) {
        for (const m of this.membersOf(sup)) {
          if (m.kind === 'constructor') continue;
          if (m.modifiers.includes('private') && sup !== t) continue;
          add({ ...this.completionItem(m, sup !== t ? sup.name : null), sortText: '1' });
        }
      }
    }
    // script-level members
    for (const s of fi.symbols) if (!s.owner && !TYPE_KINDS.has(s.kind)) add({ ...this.completionItem(s), sortText: '1' });
    // project types (with auto-import)
    if (prefix.length >= 1) {
      for (const t of this.typesByFqn.values()) {
        if (fuzzyScore(prefix, t.name) <= 0) continue;
        add(this.typeCompletion(fi, t, off));
      }
    }
    return { items, prefix };
  }

  completionItem(m, inheritedFrom) {
    const params = m.params || [];
    const base = { label: m.name, kind: m.kind, sortText: '1' };
    if (m.kind === 'method') {
      const snippet = params.length ? `${m.name}(${params.map((p, i) => `\${${i + 1}:${p.name}}`).join(', ')})` : `${m.name}()`;
      return {
        ...base,
        detail: `${shortType(m.returnType || 'void')}${inheritedFrom ? '  (' + inheritedFrom + ')' : ''}`,
        signature: `${m.name}(${params.map((p) => `${shortType(p.type)} ${p.name}`).join(', ')})`,
        insertText: snippet,
        snippet: true,
        doc: m.doc ? cleanDoc(m.doc) : null,
      };
    }
    if (TYPE_KINDS.has(m.kind)) return { ...base, detail: m.fqn, insertText: m.name };
    return { ...base, detail: shortType(m.type || (m.owner ? m.owner.name : '')), insertText: m.name, doc: m.doc ? cleanDoc(m.doc) : null };
  }

  typeCompletion(fi, t, off) {
    const item = { label: t.name, kind: t.kind, detail: t.fqn, insertText: t.name, sortText: '2' };
    const pkgOf = t.fqn.slice(0, t.fqn.length - t.qualifiedName.length - 1);
    const visible = t.fi === fi || pkgOf === fi.pkg ||
      fi.imports.some((im) => (!im.wildcard && im.name === t.fqn) || (im.wildcard && im.name === pkgOf)) ||
      (t.owner && this.enclosingType(fi, off) && this.hierarchyUp(this.enclosingType(fi, off)).some((x) => x === t.owner));
    if (!visible && !t.owner) {
      const semi = fi.lang === 'java' ? ';' : '';
      let insertLine; let textPrefix = '';
      if (fi.imports.length) {
        const sorted = [...fi.imports].sort((a, b) => a.name.localeCompare(b.name));
        const after = sorted.filter((im) => im.name.localeCompare(t.fqn) < 0).pop();
        insertLine = (after ? after.line + 1 : sorted[0].line) + 1;
        if (!after) insertLine = sorted[0].line + 1;
      } else {
        const pk = fi.toks.findIndex((x) => x.v === 'package');
        insertLine = pk >= 0 ? fi.toks[pk].l + 2 : 1;
        textPrefix = pk >= 0 ? '\n' : '';
      }
      item.additionalTextEdits = [{ line: insertLine, col: 1, endLine: insertLine, endCol: 1, text: `${textPrefix}import ${t.fqn}${semi}\n` }];
      item.detail = `${t.fqn}  (auto-import)`;
    }
    return item;
  }

  // ------------------------------------------------------- highlighting
  // Lightweight "semantic tokens": fields, method declarations, static members,
  // enum constants, parameters. Returns [{line, col, length, type, modifiers}]
  semanticTokens(path, text) {
    const fi = this.fileOrOverlay(path, text);
    if (!fi) return [];
    const out = [];
    const toks = fi.toks;
    const declByTok = new Map(fi.symbols.map((s) => [s.tok, s]));
    const paramTok = new Set(fi.varDecls.filter((v) => v.param).map((v) => v.tok));
    const fieldNamesByType = new Map();
    for (const s of fi.symbols) if ((s.kind === 'field' || s.kind === 'enumConstant') && s.owner) push(fieldNamesByType, s.owner.id, s);
    for (let k = 0; k < toks.length; k++) {
      const t = toks[k];
      if (t.k !== 'id') continue;
      const d = declByTok.get(k);
      const emit = (type, mods = []) => out.push({ line: t.l + 1, col: t.c + 1, length: t.e - t.s, type, modifiers: mods });
      if (d) {
        const st = d.modifiers.includes('static') ? ['static'] : [];
        if (d.kind === 'method') emit('method', ['declaration', ...st]);
        else if (d.kind === 'field') emit('property', ['declaration', ...st, ...(d.modifiers.includes('final') ? ['readonly'] : [])]);
        else if (d.kind === 'enumConstant') emit('enumMember', ['declaration', 'static']);
        else if (TYPE_KINDS.has(d.kind)) emit(d.kind === 'interface' ? 'interface' : d.kind === 'enum' ? 'enum' : 'class', ['declaration']);
        continue;
      }
      if (paramTok.has(k)) { emit('parameter', ['declaration']); continue; }
      const prev = toks[k - 1];
      if (prev && prev.v === '@') { emit('annotation'); continue; }
      const nx = toks[k + 1];
      if (prev && MEMBER_OPS.has(prev.v)) {
        if (/^[A-Z][A-Z0-9_]+$/.test(t.v)) emit('enumMember', ['static']);
        else if (nx && nx.v === '(') emit('method');
        continue;
      }
      if (nx && nx.v === '(') { if (!/^[A-Z]/.test(t.v)) emit('method'); continue; }
      if (/^[a-z_$]/.test(t.v)) {
        // unqualified field use (not shadowed by a local)
        const enc = this.enclosingType(fi, t.s);
        if (!enc) continue;
        const fields = fieldNamesByType.get(enc.id);
        const f = fields && fields.find((x) => x.name === t.v);
        if (f && !this.visibleVar(fi, t.v, t.s)) emit('property', f.modifiers.includes('static') ? ['static'] : []);
        else if (this.visibleVar(fi, t.v, t.s)?.param) emit('parameter');
      } else if (/^[A-Z][A-Z0-9_]+$/.test(t.v) && !(nx && (nx.v === '.' || nx.v === '(' || nx.k === 'id')) && !fi.imports.some((im) => k >= im.startTok && k < im.endTok) && !this.resolveTypeName(fi, t.v, t.s)) {
        emit('enumMember', ['static']);
      }
    }
    return out;
  }

  // ------------------------------------------------------- Spring endpoints
  endpoints() {
    const MAP = { GetMapping: 'GET', PostMapping: 'POST', PutMapping: 'PUT', DeleteMapping: 'DELETE', PatchMapping: 'PATCH', RequestMapping: '*' };
    const out = [];
    const firstPath = (args) => {
      if (!args) return '';
      const m = /(?:value|path)\s*=\s*(?:\{\s*)?["']([^"']*)["']/.exec(args) || /^\s*(?:\{\s*)?["']([^"']*)["']/.exec(args);
      return m ? m[1] : '';
    };
    const methodOf = (a) => {
      if (a.name !== 'RequestMapping') return MAP[a.name];
      const m = /RequestMethod\.(\w+)/.exec(a.args || '');
      return m ? m[1] : '*';
    };
    for (const t of this.typesByFqn.values()) {
      const isController = t.annotations.some((a) => a.name === 'RestController' || a.name === 'Controller');
      const feign = t.annotations.find((a) => a.name === 'FeignClient');
      if (!isController && !feign) continue;
      const base = t.annotations.find((a) => a.name === 'RequestMapping');
      const prefix = base ? firstPath(base.args) : '';
      for (const m of this.membersOf(t)) {
        if (m.kind !== 'method') continue;
        const a = m.annotations.find((x) => MAP[x.name]);
        if (!a) continue;
        const p = (prefix + '/' + firstPath(a.args)).replace(/\/+/g, '/').replace(/(.)\/$/, '$1');
        out.push({
          http: methodOf(a), route: p || '/', handler: `${t.name}.${m.name}`, client: !!feign,
          module: moduleOf(t.file), ...this.location(m),
        });
      }
    }
    out.sort((a, b) => a.route.localeCompare(b.route) || a.http.localeCompare(b.http));
    return out;
  }
}

const METHOD_KINDS = new Set(['method', 'constructor']);

function moduleOf(path) {
  const i = path.indexOf('/src/');
  return i > 0 ? path.slice(0, i) : '';
}

function push(map, k, v) { let a = map.get(k); if (!a) map.set(k, a = []); a.push(v); }
function pull(map, k, v) { const a = map.get(k); if (!a) return; const i = a.indexOf(v); if (i >= 0) a.splice(i, 1); if (!a.length) map.delete(k); }
function dedupe(locs) { const seen = new Set(); return locs.filter((l) => { const k = `${l.path}:${l.line}:${l.col}`; if (seen.has(k)) return false; seen.add(k); return true; }); }

function matchForward(toks, i) {
  const open = toks[i].v;
  const close = open === '(' ? ')' : open === '[' ? ']' : '}';
  let d = 0;
  for (let j = i; j < toks.length; j++) {
    if (toks[j].k !== 'op') continue;
    if (toks[j].v === open) d++;
    else if (toks[j].v === close && --d === 0) return j + 1;
  }
  return toks.length;
}
function matchBackward(toks, i) {
  const close = toks[i].v;
  const open = close === ')' ? '(' : close === ']' ? '[' : '{';
  let d = 0;
  for (let j = i; j >= 0; j--) {
    if (toks[j].k !== 'op') continue;
    if (toks[j].v === close) d++;
    else if (toks[j].v === open && --d === 0) return j;
  }
  return 0;
}

export function shortType(t) {
  if (!t) return '';
  return String(t).replace(/\b(?:[a-z_]\w*\.)+([A-Z])/g, '$1');
}

export function cleanDoc(doc) {
  return doc
    .replace(/^\/\*\*/, '').replace(/\*\/$/, '')
    .split('\n').map((l) => l.replace(/^\s*\* ?/, '')).join('\n')
    .replace(/\{@(?:link|code|linkplain)\s+([^}]*)\}/g, '`$1`')
    .replace(/^@param\s+(\w+)/gm, '*@param* `$1`')
    .replace(/^@(return|throws|see|since|author)/gm, '*@$1*')
    .replace(/<\/?p>/g, '\n')
    .trim();
}

// Simple fuzzy matcher: prefix > camel-hump > subsequence.
export function fuzzyScore(q, s) {
  if (!q) return 1;
  const ql = q.toLowerCase(), sl = s.toLowerCase();
  if (s === q) return 1000;
  if (sl === ql) return 900;
  if (s.startsWith(q)) return 800 - s.length;
  if (sl.startsWith(ql)) return 700 - s.length;
  // camel humps: "OSv" matches "OrderService"
  const humps = s.replace(/[^A-Z0-9]/g, '');
  if (q.length > 1 && /[A-Z]/.test(q[0]) && humps.startsWith(q.replace(/[^A-Z0-9]/g, '')) && camelMatch(q, s)) return 600 - s.length;
  if (sl.includes(ql)) return 400 - sl.indexOf(ql) - s.length / 10;
  let i = 0;
  for (const ch of sl) if (ch === ql[i]) i++;
  if (i === ql.length) return 100 - s.length / 10;
  return 0;
}
function camelMatch(q, s) {
  // each upper-case segment of q must prefix a hump of s, in order
  const qs = q.match(/[A-Z0-9][a-z0-9]*|[a-z0-9]+/g) || [];
  const ss = s.match(/[A-Z0-9][a-z0-9_$]*|[a-z0-9_$]+/g) || [];
  let j = 0;
  for (const seg of qs) {
    while (j < ss.length && !ss[j].toLowerCase().startsWith(seg.toLowerCase())) j++;
    if (j >= ss.length) return false;
    j++;
  }
  return true;
}
