// Structural parser for Java / Groovy built on top of the token stream.
// Extracts: package, imports, type declarations (incl. nested), methods,
// constructors, fields, enum constants, record components, method params,
// local variable declarations and identifier references.
//
// It deliberately does not build a full AST: method bodies are skipped
// structurally and only scanned for local variable declarations.

import { tokenize, NON_TYPE_KEYWORDS, PRIMITIVES, MODIFIERS, JAVA_KEYWORDS, GROOVY_KEYWORDS } from './tokenizer.js';

const TYPE_KINDS = new Set(['class', 'interface', 'enum', 'record', 'trait']);
const CONTINUATION_OPS = new Set([
  '=', ',', '.', '?.', '*.', '(', '<', '+', '-', '*', '/', '&&', '||', '?', ':', '->', '?:', '&', '|',
  '==', '!=', '+=', '-=', '[', '::', '@',
]);

/** A string literal's text: 'a', "a", '''a''', """a""". */
const unquote = (v) => v.replace(/^('''|"""|'|")([\s\S]*)\1$/, '$2');

export function parseSource(text, lang = 'java') {
  const toks = tokenize(text, lang);
  return new Parser(text, toks, lang).parse();
}

class Parser {
  constructor(text, toks, lang) {
    this.text = text;
    this.toks = toks;
    this.lang = lang;
    this.groovy = lang === 'groovy';
    this.keywords = this.groovy ? GROOVY_KEYWORDS : JAVA_KEYWORDS;
    this.pkg = '';
    this.imports = [];
    this.symbols = [];   // flat list of declarations
    this.types = [];     // type symbols only
    this.methods = [];   // method + ctor symbols (with bodies)
    this.varDecls = [];  // locals + params
  }

  parse() {
    const toks = this.toks;
    let i = 0;
    // package / imports first (they can be interleaved with annotations in package-info)
    i = this.parseBody(0, null);
    this.scanLocals();
    const refs = new Map();
    for (let k = 0; k < toks.length; k++) {
      const t = toks[k];
      if (t.k !== 'id' || this.keywords.has(t.v) && t.v !== 'it') continue;
      let arr = refs.get(t.v);
      if (!arr) refs.set(t.v, arr = []);
      arr.push(k);
    }
    return {
      lang: this.lang,
      pkg: this.pkg,
      imports: this.imports,
      symbols: this.symbols,
      types: this.types,
      methods: this.methods,
      varDecls: this.varDecls,
      toks,
      refs,
    };
  }

  // ---------------------------------------------------------------- helpers
  t(i) { return this.toks[i]; }
  isOp(i, v) { const t = this.toks[i]; return !!t && t.k === 'op' && t.v === v; }
  isId(i, v) { const t = this.toks[i]; return !!t && t.k === 'id' && (v === undefined || t.v === v); }
  src(a, b) { // text of tokens a..b inclusive
    if (a > b || !this.toks[a]) return '';
    return this.text.slice(this.toks[a].s, this.toks[b].e).replace(/\s+/g, ' ');
  }

  // index just after the bracket matching the one at i
  skipBalanced(i) {
    const open = this.toks[i].v;
    const close = open === '(' ? ')' : open === '[' ? ']' : '}';
    let depth = 0;
    for (let j = i; j < this.toks.length; j++) {
      const t = this.toks[j];
      if (t.k !== 'op') continue;
      if (t.v === open) depth++;
      else if (t.v === close) { depth--; if (depth === 0) return j + 1; }
    }
    return this.toks.length;
  }

  // Try to skip generic type arguments starting at '<'. Returns index after '>' or -1.
  skipGenerics(i) {
    if (!this.isOp(i, '<')) return -1;
    let depth = 0;
    for (let j = i; j < this.toks.length && j < i + 200; j++) {
      const t = this.toks[j];
      if (t.k === 'op') {
        if (t.v === '<') depth++;
        else if (t.v === '>') { depth--; if (depth === 0) return j + 1; }
        else if (![',', '.', '?', '[', ']', '&', '@'].includes(t.v)) return -1;
      } else if (t.k !== 'id') return -1;
    }
    return -1;
  }

  // Parse a type expression at i: Name(.Name)*<...>?([])*(...)? Returns end index (exclusive) or -1.
  typeExprEnd(i) {
    const t = this.toks[i];
    if (!t || t.k !== 'id') return -1;
    if (NON_TYPE_KEYWORDS.has(t.v)) return -1;
    let j = i + 1;
    while (this.isOp(j, '.') && this.isId(j + 1)) j += 2;
    const g = this.skipGenerics(j);
    if (g > 0) {
      j = g;
      while (this.isOp(j, '.') && this.isId(j + 1)) { j += 2; const g2 = this.skipGenerics(j); if (g2 > 0) j = g2; }
    }
    while (this.isOp(j, '[') && this.isOp(j + 1, ']')) j += 2;
    if (this.isOp(j, '.') && this.isOp(j + 1, '.') && this.isOp(j + 2, '.')) j += 3; // varargs
    else if (this.isOp(j, '..') && this.isOp(j + 1, '.')) j += 2;
    return j;
  }

  // Skip annotations starting at i; collect them into out[]. Returns new index.
  skipAnnotations(i, out) {
    while (this.isOp(i, '@') && this.isId(i + 1) && this.t(i + 1).v !== 'interface') {
      let j = i + 1;
      let name = this.t(j).v;
      j++;
      while (this.isOp(j, '.') && this.isId(j + 1)) { name += '.' + this.t(j + 1).v; j += 2; }
      let args = '';
      if (this.isOp(j, '(')) {
        const end = this.skipBalanced(j);
        args = this.text.slice(this.t(j).e, this.t(end - 1).s);
        j = end;
      }
      out && out.push({ name: name.split('.').pop(), qname: name, args });
      i = j;
    }
    return i;
  }

  // -------------------------------------------------------- declarations
  parseBody(i, owner) {
    const toks = this.toks;
    const n = toks.length;
    if (owner && owner.kind === 'enum') i = this.parseEnumConstants(i, owner);
    while (i < n) {
      const t = toks[i];
      if (t.k === 'op' && t.v === '}') { if (owner) return i + 1; i++; continue; }
      if (t.k === 'op' && t.v === ';') { i++; continue; }
      if (!owner && t.k === 'id' && t.v === 'package' && this.pkg === '') { i = this.parsePackage(i); continue; }
      if (!owner && t.k === 'id' && t.v === 'import') { i = this.parseImport(i); continue; }

      // ---- collect a member header
      const start = i;
      let j = i;
      let paren = 0;
      let end = 'eof';
      let isTypeHeader = false;
      while (j < n) {
        const tk = toks[j];
        if (paren === 0 && tk.k === 'op') {
          if (tk.v === ';') { end = 'semi'; break; }
          if (tk.v === '{') { end = 'brace'; break; }
          if (tk.v === '}') { end = 'close'; break; }
        }
        if (paren === 0 && tk.k === 'id' && TYPE_KINDS.has(tk.v) && !this.isOp(j - 1, '.')) isTypeHeader = true;
        if (this.groovy && paren === 0 && j > start && tk.nl && !isTypeHeader && this.headerComplete(start, j)) { end = 'nl'; break; }
        if (tk.k === 'op') {
          if (tk.v === '(' || tk.v === '[') paren++;
          else if (tk.v === ')' || tk.v === ']') paren = Math.max(0, paren - 1);
        }
        j++;
      }
      const decl = this.analyzeHeader(start, j, owner, end);
      if (end === 'brace') {
        if (decl && decl.kind && TYPE_KINDS.has(decl.kind) || decl && decl.kind === 'annotation') {
          decl.bodyStart = toks[j].s;
          const after = this.parseBody(j + 1, decl);
          decl.bodyEnd = toks[after - 1] ? toks[after - 1].e : this.text.length;
          decl.rangeEnd = decl.bodyEnd;
          i = after;
        } else if (decl && (decl.kind === 'method' || decl.kind === 'constructor')) {
          const after = this.skipBalanced(j);
          decl.bodyStart = toks[j].s;
          decl.bodyEnd = toks[after - 1] ? toks[after - 1].e : this.text.length;
          decl.rangeEnd = decl.bodyEnd;
          i = after;
        } else {
          // initializer block, closure/array initializer of a field, or a script statement
          let k = this.skipBalanced(j);
          if (decl && decl.kind === 'field') {
            // consume the rest of the field statement
            let p = 0;
            while (k < n) {
              const tk = toks[k];
              if (p === 0 && tk.k === 'op' && (tk.v === ';' || tk.v === '}')) break;
              if (this.groovy && p === 0 && tk.nl && !CONTINUATION_OPS.has(tk.v)) break;
              if (tk.k === 'op' && (tk.v === '(' || tk.v === '{' || tk.v === '[')) p++;
              if (tk.k === 'op' && (tk.v === ')' || tk.v === '}' || tk.v === ']')) p--;
              k++;
            }
            decl.rangeEnd = toks[k - 1].e;
          }
          i = k;
        }
      } else if (end === 'semi') {
        i = j + 1;
      } else if (end === 'close' || end === 'nl' || end === 'eof') {
        i = j === start ? j + 1 : j;
      }
    }
    return n;
  }

  headerComplete(start, j) {
    const next = this.toks[j];
    if (next.k === 'op' && (CONTINUATION_OPS.has(next.v) || next.v === ')' || next.v === ']')) return false;
    if (next.k === 'id' && ['extends', 'implements', 'throws'].includes(next.v)) return false;
    const last = this.toks[j - 1];
    if (last.k === 'op' && CONTINUATION_OPS.has(last.v)) return false;
    // only annotations / modifiers so far?
    let k = this.skipAnnotations(start, null);
    while (k < j && this.isId(k) && MODIFIERS.has(this.t(k).v)) k++;
    return k < j;
  }

  parsePackage(i) {
    let j = i + 1;
    const parts = [];
    while (this.isId(j)) { parts.push(this.t(j).v); j++; if (this.isOp(j, '.')) j++; else break; }
    this.pkg = parts.join('.');
    if (this.isOp(j, ';')) j++;
    return j;
  }

  parseImport(i) {
    const line = this.t(i).l;
    let j = i + 1;
    let isStatic = false;
    if (this.isId(j, 'static')) { isStatic = true; j++; }
    const parts = [];
    let wildcard = false;
    const startTok = j;
    while (j < this.toks.length) {
      if (this.isId(j)) { parts.push(this.t(j).v); j++; }
      else if (this.isOp(j, '*')) { wildcard = true; j++; break; }
      else break;
      if (this.isOp(j, '.')) j++; else break;
    }
    let alias = null;
    if (this.groovy && this.isId(j, 'as') && this.isId(j + 1)) { alias = this.t(j + 1).v; j += 2; }
    if (this.isOp(j, ';')) j++;
    this.imports.push({ name: parts.join('.'), static: isStatic, wildcard, alias, line, s: this.t(i).s, e: this.t(Math.max(i, j - 1)).e, startTok, endTok: j });
    return j;
  }

  parseEnumConstants(i, owner) {
    const n = this.toks.length;
    while (i < n) {
      const ann = [];
      i = this.skipAnnotations(i, ann);
      const t = this.toks[i];
      if (!t) break;
      if (t.k === 'op' && t.v === ';') return i + 1;
      if (t.k === 'op' && t.v === '}') return i; // let parseBody close
      if (t.k !== 'id') return i;
      // A constant is "ID" followed by ( , ; { or }. Anything else means members start.
      const nx = this.toks[i + 1];
      if (nx && !(nx.k === 'op' && ['(', ',', ';', '{', '}'].includes(nx.v)) && !(this.groovy && nx.nl)) return i;
      this.addSymbol({ name: t.v, kind: 'enumConstant', tok: i, owner, type: owner.name, annotations: ann, rangeStart: t.s, rangeEnd: t.e, doc: t.doc });
      let j = i + 1;
      if (this.isOp(j, '(')) j = this.skipBalanced(j);
      if (this.isOp(j, '{')) j = this.skipBalanced(j);
      if (this.isOp(j, ',')) { i = j + 1; continue; }
      if (this.isOp(j, ';')) return j + 1;
      return j;
    }
    return i;
  }

  analyzeHeader(start, end, owner, endKind) {
    if (end <= start) return null;
    const annotations = [];
    let i = this.skipAnnotations(start, annotations);
    const modifiers = [];
    while (i < end) {
      const t = this.t(i);
      if (t.k === 'id' && MODIFIERS.has(t.v)) { modifiers.push(t.v); i++; continue; }
      if (t.k === 'id' && t.v === 'non' && this.isOp(i + 1, '-') && this.isId(i + 2, 'sealed')) { modifiers.push('non-sealed'); i += 3; continue; }
      if (this.isOp(i, '@') && this.isId(i + 1) && this.t(i + 1).v !== 'interface') { i = this.skipAnnotations(i, annotations); continue; }
      break;
    }
    if (i >= end) return null;
    const first = this.t(start);
    const doc = first.doc || this.t(i).doc;
    const t = this.t(i);

    // ---- type declaration
    let kind = null;
    if (t.k === 'id' && TYPE_KINDS.has(t.v)) kind = t.v;
    else if (this.isOp(i, '@') && this.isId(i + 1, 'interface')) { kind = 'annotation'; i++; }
    if (kind) {
      if (!this.isId(i + 1)) return null;
      const nameTok = i + 1;
      const sym = this.addSymbol({
        name: this.t(nameTok).v, kind, tok: nameTok, owner, annotations, modifiers, doc,
        rangeStart: first.s, rangeEnd: this.t(end - 1).e,
      });
      sym.supers = [];
      let j = nameTok + 1;
      const g = this.skipGenerics(j);
      if (g > 0) j = g;
      if (kind === 'record' && this.isOp(j, '(')) {
        const close = this.skipBalanced(j);
        const params = this.parseParams(j + 1, close - 2);
        sym.components = params;
        for (const p of params) {
          this.addSymbol({ name: p.name, kind: 'field', tok: p.tok, owner: sym, type: p.type, annotations: p.annotations, modifiers: ['private', 'final'], rangeStart: this.t(p.tok).s, rangeEnd: this.t(p.tok).e, component: true });
        }
        j = close;
      }
      let mode = null;
      while (j < end) {
        const tk = this.t(j);
        if (tk.k === 'id' && (tk.v === 'extends' || tk.v === 'implements' || tk.v === 'permits')) { mode = tk.v; j++; continue; }
        if (mode && mode !== 'permits' && tk.k === 'id') {
          const te = this.typeExprEnd(j);
          if (te > j) {
            let name = '';
            for (let q = j; q < te; q++) { const v = this.t(q); if (v.v === '<') break; name += v.v; }
            sym.supers.push({ name, kind: mode });
            j = te;
            continue;
          }
        }
        j++;
      }
      return sym;
    }

    // strip leading generic method type params  <T extends X>
    if (this.isOp(i, '<')) { const g = this.skipGenerics(i); if (g > 0) i = g; }

    // ---- method / constructor: find first '(' at top level of the header
    let paren = -1, eq = -1;
    for (let j = i; j < end; j++) {
      const tk = this.t(j);
      if (tk.k !== 'op') continue;
      if (tk.v === '=' && eq < 0) eq = j;
      if (tk.v === '(' && paren < 0) paren = j;
      if (tk.v === '<') { const g = this.skipGenerics(j); if (g > 0) { j = g - 1; continue; } }
    }
    // Groovy: a method named by a string (Spock's features, def "adds two numbers"())
    const quoted = this.groovy && paren > i && this.t(paren - 1)?.k === 'str' && /^(['"])/.test(this.t(paren - 1).v);
    if (paren > i && (eq < 0 || paren < eq) && (this.isId(paren - 1) || quoted)) {
      const nameTok = paren - 1;
      const name = quoted ? unquote(this.t(nameTok).v) : this.t(nameTok).v;
      if (!quoted && this.keywords.has(name) && name !== 'it') return null;
      const typeTokens = nameTok - i;
      const isCtor = owner && name === owner.name && typeTokens === 0;
      if (!isCtor) {
        if (typeTokens === 0 && modifiers.length === 0) return null; // a call, not a declaration
        if (typeTokens > 0 && this.typeExprEnd(i) !== nameTok) return null;
      }
      if (!owner && !this.groovy) return null;
      const close = this.skipBalanced(paren);
      // what follows the params must look like a declaration tail
      const after = this.t(close);
      const okTail = close >= end || (after && (after.k === 'id' && (after.v === 'throws' || after.v === 'default')));
      if (!okTail) return null;
      const params = this.parseParams(paren + 1, close - 2);
      const returnType = isCtor ? null : (typeTokens ? this.src(i, nameTok - 1) : (this.groovy ? 'def' : 'void'));
      const sym = this.addSymbol({
        name, kind: isCtor ? 'constructor' : 'method', tok: nameTok, owner, annotations, modifiers, doc,
        returnType, params, rangeStart: first.s, rangeEnd: this.t(end - 1).e,
      });
      if (quoted) sym.quoted = true;
      this.methods.push(sym);
      for (const p of params) {
        this.varDecls.push({ name: p.name, type: p.type, tok: p.tok, param: true, method: sym });
      }
      return sym;
    }

    // ---- field
    const stop = eq > 0 ? eq : end;
    // name = last identifier before stop; type = tokens before name
    let nameTok = stop - 1;
    // handle "int a, b" → take first declarator
    for (let j = i; j < stop; j++) { if (this.isOp(j, ',') && this.skipGenerics(i) < 0) { nameTok = j - 1; break; } }
    if (!this.isId(nameTok)) return null;
    const name = this.t(nameTok).v;
    if (this.keywords.has(name)) return null;
    if (nameTok === i) {
      // groovy: "def x" is caught below; bare "x = 1" in a script is an assignment
      return null;
    }
    const te = this.typeExprEnd(i);
    if (te !== nameTok) return null;
    if (!owner && !this.groovy) return null;
    if (!owner && modifiers.length === 0 && this.t(i).v !== 'def' && !/^[A-Z]/.test(this.t(i).v) && !PRIMITIVES.has(this.t(i).v)) return null;
    if (endKind === 'brace' && eq < 0) return null;
    const type = this.src(i, nameTok - 1);
    const sym = this.addSymbol({
      name, kind: 'field', tok: nameTok, owner, type, annotations, modifiers, doc,
      rangeStart: first.s, rangeEnd: this.t(end - 1).e,
      init: eq > 0 ? eq + 1 : -1,
    });
    if (!owner) sym.scriptVar = true;
    return sym;
  }

  parseParams(a, b) {
    // tokens a..b inclusive (inside the parens)
    const out = [];
    let segStart = a;
    let depth = 0;
    const flush = (s, e) => {
      if (e < s) return;
      const annotations = [];
      let i = this.skipAnnotations(s, annotations);
      while (i <= e && this.isId(i, 'final')) i++;
      let stop = e;
      for (let j = i; j <= e; j++) if (this.isOp(j, '=')) { stop = j - 1; break; }
      if (!this.isId(stop)) return;
      const name = this.t(stop).v;
      const type = stop > i ? this.src(i, stop - 1) : (this.groovy ? 'def' : '');
      out.push({ name, type, tok: stop, annotations });
    };
    for (let j = a; j <= b; j++) {
      const t = this.t(j);
      if (t.k !== 'op') continue;
      if (t.v === '(' || t.v === '<' || t.v === '[' || t.v === '{') depth++;
      else if (t.v === ')' || t.v === '>' || t.v === ']' || t.v === '}') depth--;
      else if (t.v === ',' && depth === 0) { flush(segStart, j - 1); segStart = j + 1; }
    }
    flush(segStart, b);
    return out;
  }

  addSymbol(d) {
    const t = this.t(d.tok);
    const sym = {
      name: d.name,
      kind: d.kind,
      line: t.l, col: t.c, s: t.s, e: t.e,
      tok: d.tok,
      owner: d.owner || null,
      annotations: d.annotations || [],
      modifiers: d.modifiers || [],
      doc: d.doc || null,
      rangeStart: d.rangeStart ?? t.s,
      rangeEnd: d.rangeEnd ?? t.e,
    };
    if (d.type !== undefined) sym.type = d.type;
    if (d.returnType !== undefined) sym.returnType = d.returnType;
    if (d.params) sym.params = d.params;
    if (d.component) sym.component = true;
    if (d.init !== undefined) sym.init = d.init;
    if (TYPE_KINDS.has(d.kind) || d.kind === 'annotation') {
      const outer = [];
      for (let o = d.owner; o; o = o.owner) outer.unshift(o.name);
      sym.qualifiedName = [...outer, d.name].join('.');
      sym.fqn = (this.pkg ? this.pkg + '.' : '') + sym.qualifiedName;
      this.types.push(sym);
    }
    this.symbols.push(sym);
    return sym;
  }

  // ------------------------------------------------------- local variables
  scanLocals() {
    const toks = this.toks;
    const n = toks.length;
    const methodRanges = this.methods.filter((m) => m.bodyStart !== undefined);
    const declTokens = new Set(this.symbols.map((s) => s.tok));
    // block structure to compute scope ends
    const blockEnd = new Map(); // index of '{' -> offset of matching '}'
    const stack = [];
    for (let k = 0; k < n; k++) {
      const t = toks[k];
      if (t.k !== 'op') continue;
      if (t.v === '{') stack.push(k);
      else if (t.v === '}' && stack.length) blockEnd.set(stack.pop(), t.e);
    }
    const STMT_PREV = new Set(['{', '}', ';', '(', ',']);
    for (const m of methodRanges) {
      // token range of the body
      let a = 0;
      while (a < n && toks[a].s < m.bodyStart) a++;
      let b = a;
      while (b < n && toks[b].s < m.bodyEnd) b++;
      const blockStack = [];
      for (let k = a; k < b; k++) {
        const t = toks[k];
        if (t.k === 'op' && t.v === '{') { blockStack.push(k); continue; }
        if (t.k === 'op' && t.v === '}') { blockStack.pop(); continue; }
        if (t.k !== 'id' || declTokens.has(k)) continue;
        const p = toks[k - 1];
        const okPrev = t.nl || (p && ((p.k === 'op' && STMT_PREV.has(p.v)) || (p.k === 'id' && (p.v === 'final' || (toks[k - 2] && toks[k - 2].v === '@')))));
        if (!okPrev) continue;
        const isGroovyDef = t.v === 'def' || t.v === 'var';
        const te = this.typeExprEnd(k);
        if (te < 0 || !this.isId(te)) continue;
        const nameT = toks[te];
        if (this.keywords.has(nameT.v) && nameT.v !== 'it') continue;
        const nx = toks[te + 1];
        let ok = false;
        if (!nx) ok = true;
        else if (nx.k === 'op' && ['=', ';', ':', ',', ')'].includes(nx.v)) ok = true;
        else if (nx.k === 'id' && nx.v === 'in') ok = true;
        else if (this.groovy && nx.nl && (isGroovyDef || /^[A-Z]/.test(t.v) || PRIMITIVES.has(t.v))) ok = true;
        if (!ok) continue;
        if (!isGroovyDef && !/^[A-Z]/.test(t.v) && !PRIMITIVES.has(t.v) && !t.v.includes('.')) {
          // lowercase "type": only accept if it is clearly a qualified type (a.b.C x)
          if (!(this.isOp(k + 1, '.'))) continue;
        }
        const scopeOpen = blockStack.length ? blockStack[blockStack.length - 1] : -1;
        const scopeEnd = scopeOpen >= 0 ? (blockEnd.get(scopeOpen) ?? m.bodyEnd) : m.bodyEnd;
        this.varDecls.push({
          name: nameT.v,
          type: this.src(k, te - 1),
          tok: te,
          method: m,
          scopeEnd,
          init: nx && nx.v === '=' ? te + 2 : -1,
        });
        k = te;
      }
    }
    for (const v of this.varDecls) {
      const t = toks[v.tok];
      v.s = t.s; v.e = t.e; v.line = t.l; v.col = t.c;
      if (v.scopeEnd === undefined) v.scopeEnd = v.method.bodyEnd ?? this.text.length;
      v.scopeStart = v.param ? (v.method.rangeStart) : t.s;
    }
  }
}
