// Code intelligence layer. Every feature is answered by jdtls (Java files,
// once the language server is up) or by the built-in index (Groovy, or Java
// while jdtls is starting / unavailable). Monaco providers are registered on
// top of this layer, and the IDE tool windows (usages, hierarchy) use it too.

import { api, Emitter } from './api.js';
import {
  toLspPos, toLspRange, toRange, completionKind, symbolKind, kindName, markdownOf,
} from './lsp-client.js';

const monaco = window.monaco;
const LANGS = ['java', 'groovy'];

// Union legend for semantic tokens (same lists we announce to jdtls)
const TOKEN_TYPES = ['namespace', 'type', 'class', 'enum', 'interface', 'struct', 'typeParameter', 'parameter', 'variable', 'property', 'enumMember', 'event', 'function', 'method', 'macro', 'keyword', 'modifier', 'comment', 'string', 'number', 'regexp', 'operator', 'decorator', 'annotation', 'annotationMember', 'record', 'recordComponent'];
const TOKEN_MODS = ['declaration', 'definition', 'readonly', 'static', 'deprecated', 'abstract', 'async', 'modification', 'documentation', 'defaultLibrary', 'public', 'private', 'protected', 'native', 'generic', 'typeArgument', 'importDeclaration', 'constructor'];

export class Intel extends Emitter {
  constructor(ide) {
    super();
    this.ide = ide;
    this.lsp = ide.lsp;
    this.semanticChanged = new monaco.Emitter();
    this.lsp.on('ready', () => this.semanticChanged.fire());
    this.lsp.on('capabilities', () => this.semanticChanged.fire());
    this.lsp.on('reset', () => this.semanticChanged.fire());
    this.lsp.on('refresh', (what) => { if (what === 'semanticTokens') this.semanticChanged.fire(); });
  }

  get editors() { return this.ide.editors; }

  useLsp(model) {
    // only once the server has finished importing (before that its requests block), and for
    // the files it takes (jdtls: Java; cafebabe: Java, Groovy, pom.xml, Spring's application files)
    return this.lsp.ready && (this.lsp.isSynced(model) || model.uri.scheme === 'jdt');
  }
  rel(model) { return this.editors.relOf(model.uri); }
  td(model) { return { uri: this.editors.lspUri(model) }; }
  idx(what, model, pos, extra = {}) {
    const rel = this.rel(model);
    if (rel === null) return Promise.resolve(null);
    return api.index(what, { path: rel, text: model.getValue(), line: pos?.lineNumber, col: pos?.column, ...extra });
  }
  locFromIndex(l) {
    return { uri: this.editors.uriFor(l.path), range: new monaco.Range(l.line, l.col, l.endLine || l.line, l.endCol || l.col) };
  }
  locFromLsp(l) {
    const uri = l.targetUri || l.uri;
    const range = l.targetSelectionRange || l.range;
    return { uri: this.editors.fromLspUri(uri), range: toRange(range) };
  }

  // ------------------------------------------------------------ definition
  async definition(model, pos) {
    let locs = [];
    if (this.useLsp(model)) {
      try {
        const r = await this.lsp.request('textDocument/definition', { textDocument: this.td(model), position: toLspPos(pos) });
        locs = (Array.isArray(r) ? r : r ? [r] : []).map((l) => this.locFromLsp(l));
      } catch (e) { console.warn(e); }
    }
    if (!locs.length) {
      const r = await this.idx('definition', model, pos);
      locs = (r || []).map((l) => this.locFromIndex(l));
    }
    return locs;
  }

  async implementations(model, pos) {
    if (this.useLsp(model)) {
      try {
        const r = await this.lsp.request('textDocument/implementation', { textDocument: this.td(model), position: toLspPos(pos) });
        const locs = (Array.isArray(r) ? r : r ? [r] : []).map((l) => this.locFromLsp(l));
        if (locs.length) return locs;
      } catch (e) { console.warn(e); }
    }
    const r = await this.idx('implementations', model, pos);
    return (r || []).map((l) => this.locFromIndex(l));
  }

  // ------------------------------------------------------------ references
  // returns { target, refs:[{uri, range, preview, access, container, path}] }
  async references(model, pos, { includeDeclaration = true } = {}) {
    if (this.useLsp(model)) {
      try {
        const r = await this.lsp.request('textDocument/references', { textDocument: this.td(model), position: toLspPos(pos), context: { includeDeclaration } }, { timeout: 120000 });
        const refs = (r || []).map((l) => this.locFromLsp(l));
        await this.editors.ensureModels(refs.map((x) => x.uri));
        for (const ref of refs) {
          const m = monaco.editor.getModel(ref.uri);
          ref.preview = m ? m.getLineContent(ref.range.startLineNumber) : '';
          ref.path = this.editors.relOf(ref.uri) ?? ref.uri.path;
          const from = m ? m.getLineContent(ref.range.startLineNumber).slice(ref.range.startColumn - 1) : '';
          ref.access = /^[\w$]+\s*\(/.test(from) ? 'call' : /^[\w$]+\s*(=(?!=)|\+=|-=|\+\+|--)/.test(from) ? 'write' : 'read';
        }
        const word = model.getWordAtPosition(pos);
        return { target: { name: word ? word.word : '', kind: 'symbol' }, refs, engine: 'jdtls' };
      } catch (e) { console.warn(e); }
    }
    const r = await this.idx('references', model, pos, { includeDeclaration });
    if (!r) return { target: null, refs: [] };
    return {
      target: r.target,
      refs: r.refs.map((x) => ({ ...this.locFromIndex(x), preview: x.preview, access: x.access, container: x.container, path: x.path })),
      engine: 'index',
    };
  }

  // ------------------------------------------------------------ hover
  async hover(model, pos) {
    if (this.useLsp(model)) {
      try {
        const r = await this.lsp.request('textDocument/hover', { textDocument: this.td(model), position: toLspPos(pos) });
        if (r && r.contents) {
          const contents = markdownOf(r.contents);
          if (contents.length) return { range: r.range ? toRange(r.range) : undefined, contents };
        }
      } catch (e) { console.warn(e); }
    }
    const r = await this.idx('hover', model, pos);
    if (!r) return null;
    const lang = r.lang === 'groovy' ? 'groovy' : 'java';
    const contents = [{ value: '```' + lang + '\n' + r.signature + '\n```' }];
    if (r.where) contents.push({ value: `*in* \`${r.where}\`` });
    if (r.doc) contents.push({ value: r.doc });
    if (r.more) contents.push({ value: `*${r.more} more candidate${r.more > 1 ? 's' : ''} (name-based match)*` });
    return { range: new monaco.Range(r.range.line, r.range.col, r.range.endLine, r.range.endCol), contents };
  }

  // ------------------------------------------------------------ symbols
  // normalized tree: [{name, kind, detail, range, selection, children, modifiers}]
  async documentSymbols(model) {
    if (this.useLsp(model)) {
      try {
        const r = await this.lsp.request('textDocument/documentSymbol', { textDocument: this.td(model) });
        if (r && r.length) {
          const conv = (s) => ({
            name: s.name, kind: kindName(s.kind), lspKind: s.kind, detail: s.detail || '',
            range: toRange(s.range || s.location.range), selection: toRange(s.selectionRange || s.location.range),
            children: (s.children || []).map(conv), modifiers: s.tags?.includes(1) ? ['deprecated'] : [],
          });
          return r.map(conv);
        }
      } catch (e) { console.warn(e); }
    }
    const r = await this.idx('symbols', model, null);
    const conv = (s) => ({
      name: s.name, kind: s.kind, detail: s.detail, modifiers: s.modifiers, annotations: s.annotations,
      range: new monaco.Range(s.range.line, s.range.col, s.range.endLine, s.range.endCol),
      selection: new monaco.Range(s.selection.line, s.selection.col, s.selection.endLine, s.selection.endCol),
      children: (s.children || []).map(conv),
    });
    return (r || []).map(conv);
  }

  // Search Everywhere / Go to Class symbols. Index (Java+Groovy, project only) + jdtls (libraries)
  async workspaceSymbols(query, { libraries = false } = {}) {
    const fromIndex = await api.workspaceSymbols(query, 100).catch(() => []);
    const out = fromIndex.map((s) => ({ ...s, uri: this.editors.uriFor(s.path), source: 'project' }));
    if (libraries && this.lsp.up && query.length >= 2) {
      try {
        const r = await this.lsp.request('workspace/symbol', { query }, { timeout: 8000 });
        const seen = new Set(out.map((s) => s.path + ':' + s.line));
        for (const s of r || []) {
          const loc = s.location;
          if (!loc || !loc.uri) continue;
          const uri = this.editors.fromLspUri(loc.uri);
          const rel = this.editors.relOf(uri);
          const line = loc.range ? loc.range.start.line + 1 : 1;
          if (rel !== null && seen.has(rel + ':' + line)) continue;
          out.push({ name: s.name, kind: kindName(s.kind), label: s.name, container: s.containerName || '', uri, path: rel, line, col: loc.range ? loc.range.start.character + 1 : 1, source: rel === null ? 'library' : 'project' });
        }
      } catch { /* ignore */ }
    }
    return out;
  }

  // ------------------------------------------------------------ call hierarchy
  // unified item: {name, label, kind, detail, uri, line, col, raw?, id?}
  async prepareCallHierarchy(model, pos) {
    if (this.useLsp(model) && this.lsp.capabilities.callHierarchyProvider) {
      try {
        const r = await this.lsp.request('textDocument/prepareCallHierarchy', { textDocument: this.td(model), position: toLspPos(pos) });
        if (r && r.length) return r.map((it) => this.fromLspHierarchyItem(it));
      } catch (e) { console.warn(e); }
    }
    const r = await this.idx('hierarchy/prepare', model, pos);
    return (r || []).map((d) => this.fromIndexItem(d));
  }
  fromLspHierarchyItem(it) {
    return { name: it.name, label: it.name, kind: kindName(it.kind), detail: it.detail || '', uri: this.editors.fromLspUri(it.uri), line: it.selectionRange.start.line + 1, col: it.selectionRange.start.character + 1, raw: it };
  }
  fromIndexItem(d) {
    return { name: d.name, label: d.label, kind: d.kind, detail: d.fqn || d.detail || '', uri: this.editors.uriFor(d.path), path: d.path, line: d.line, col: d.col, id: d.id };
  }
  // -> [{item, ranges:[{line,col}]}]
  async incomingCalls(item) {
    if (item.raw) {
      const r = await this.lsp.request('callHierarchy/incomingCalls', { item: item.raw }, { timeout: 120000 });
      return (r || []).map((c) => ({ item: this.fromLspHierarchyItem(c.from), ranges: c.fromRanges.map((x) => ({ line: x.start.line + 1, col: x.start.character + 1 })) }));
    }
    const r = await api.index('hierarchy/incoming', { id: item.id });
    return r.map((c) => ({ item: this.fromIndexItem(c.from), ranges: c.ranges.map((x) => ({ line: x.line, col: x.col })) }));
  }
  async outgoingCalls(item) {
    if (item.raw) {
      const r = await this.lsp.request('callHierarchy/outgoingCalls', { item: item.raw }, { timeout: 120000 });
      return (r || []).map((c) => ({ item: this.fromLspHierarchyItem(c.to), ranges: c.fromRanges.map((x) => ({ line: x.start.line + 1, col: x.start.character + 1 })) }));
    }
    const r = await api.index('hierarchy/outgoing', { id: item.id });
    return r.map((c) => ({ item: this.fromIndexItem(c.to), ranges: c.ranges.map((x) => ({ line: x.line, col: x.col })) }));
  }

  // ------------------------------------------------------------ type hierarchy
  async typeHierarchy(model, pos) {
    if (this.useLsp(model) && this.lsp.capabilities.typeHierarchyProvider) {
      try {
        const items = await this.lsp.request('textDocument/prepareTypeHierarchy', { textDocument: this.td(model), position: toLspPos(pos) });
        if (items && items.length) {
          const root = items[0];
          const [supers, subs] = await Promise.all([
            this.lsp.request('typeHierarchy/supertypes', { item: root }).catch(() => []),
            this.lsp.request('typeHierarchy/subtypes', { item: root }).catch(() => []),
          ]);
          const conv = (it) => ({ ...this.fromLspHierarchyItem(it), label: it.name, detail: it.detail || '' });
          return { type: conv(root), supers: (supers || []).map(conv), subs: (subs || []).map(conv), lsp: true };
        }
      } catch (e) { console.warn(e); }
    }
    const r = await this.idx('type-hierarchy', model, pos);
    if (!r) return null;
    const conv = (d) => this.fromIndexItem(d);
    return { type: conv(r.type), supers: r.supers.map(conv), subs: r.subs.map(conv), external: r.externalSupers };
  }

  // ------------------------------------------------------------ workspace edits
  async applyWorkspaceEdit(edit) {
    const byUri = new Map();
    const add = (uri, edits) => { const k = uri; if (!byUri.has(k)) byUri.set(k, []); byUri.get(k).push(...edits); };
    if (edit.changes) for (const [uri, edits] of Object.entries(edit.changes)) add(uri, edits);
    for (const dc of edit.documentChanges || []) {
      if (dc.kind === 'create') { const rel = this.editors.relOf(this.editors.fromLspUri(dc.uri)); if (rel !== null) await api.create(rel, false).catch(() => {}); continue; }
      if (dc.kind === 'rename') { const a = this.editors.relOf(this.editors.fromLspUri(dc.oldUri)), b = this.editors.relOf(this.editors.fromLspUri(dc.newUri)); if (a !== null && b !== null) await api.rename(a, b); continue; }
      if (dc.kind === 'delete') { const rel = this.editors.relOf(this.editors.fromLspUri(dc.uri)); if (rel !== null) await api.remove(rel); continue; }
      add(dc.textDocument.uri, dc.edits);
    }
    for (const [uriStr, edits] of byUri) {
      const uri = this.editors.fromLspUri(uriStr);
      const tab = await this.editors.open(uri, { noHistory: true, focus: false });
      if (!tab) continue;
      tab.model.pushEditOperations([], edits.map((e) => ({ range: toRange(e.range), text: e.newText, forceMoveMarkers: true })), () => null);
    }
    this.editors.renderTabs();
    return true;
  }
}

// ======================================================================
// Monaco provider registration
// ======================================================================

const LIVE_TEMPLATES = [
  { label: 'psvm', detail: 'main() method declaration', insertText: 'public static void main(String[] args) {\n\t$0\n}' },
  { label: 'main', detail: 'main() method declaration', insertText: 'public static void main(String[] args) {\n\t$0\n}' },
  { label: 'sout', detail: 'Prints a string to System.out', insertText: 'System.out.println($0);' },
  { label: 'souf', detail: 'printf to System.out', insertText: 'System.out.printf("$1%n"$2);' },
  { label: 'soutv', detail: 'Prints a value to System.out', insertText: 'System.out.println("${1:value} = " + ${1:value});' },
  { label: 'fori', detail: 'Create iteration loop', insertText: 'for (int ${1:i} = 0; ${1:i} < ${2:n}; ${1:i}++) {\n\t$0\n}' },
  { label: 'iter', detail: 'Iterate Iterable or array', insertText: 'for (${1:var} ${2:item} : ${3:items}) {\n\t$0\n}' },
  { label: 'ifn', detail: 'Inserts "if null" statement', insertText: 'if (${1:var} == null) {\n\t$0\n}' },
  { label: 'inn', detail: 'Inserts "if not null" statement', insertText: 'if (${1:var} != null) {\n\t$0\n}' },
  { label: 'thr', detail: 'throw new', insertText: 'throw new ${1:IllegalStateException}($0);' },
  { label: 'logger', detail: 'SLF4J logger field', insertText: 'private static final org.slf4j.Logger log = org.slf4j.LoggerFactory.getLogger(${1:${TM_FILENAME_BASE}}.class);' },
  { label: 'getmap', detail: 'Spring @GetMapping handler', insertText: '@GetMapping("${1:/path}")\npublic ${2:ResponseEntity<?>} ${3:handler}() {\n\t$0\n}' },
  { label: 'postmap', detail: 'Spring @PostMapping handler', insertText: '@PostMapping("${1:/path}")\npublic ${2:ResponseEntity<?>} ${3:handler}(@RequestBody ${4:Request} request) {\n\t$0\n}' },
  { label: 'test', detail: 'JUnit 5 test method', insertText: '@Test\nvoid ${1:shouldDoSomething}() {\n\t$0\n}' },
];

const SPRING_ANNOTATIONS = [
  ['RestController', 'org.springframework.web.bind.annotation'], ['Controller', 'org.springframework.stereotype'],
  ['Service', 'org.springframework.stereotype'], ['Component', 'org.springframework.stereotype'], ['Repository', 'org.springframework.stereotype'],
  ['Configuration', 'org.springframework.context.annotation'], ['Bean', 'org.springframework.context.annotation'],
  ['Autowired', 'org.springframework.beans.factory.annotation'], ['Value', 'org.springframework.beans.factory.annotation'], ['Qualifier', 'org.springframework.beans.factory.annotation'],
  ['RequestMapping', 'org.springframework.web.bind.annotation'], ['GetMapping', 'org.springframework.web.bind.annotation'], ['PostMapping', 'org.springframework.web.bind.annotation'],
  ['PutMapping', 'org.springframework.web.bind.annotation'], ['DeleteMapping', 'org.springframework.web.bind.annotation'], ['PatchMapping', 'org.springframework.web.bind.annotation'],
  ['PathVariable', 'org.springframework.web.bind.annotation'], ['RequestParam', 'org.springframework.web.bind.annotation'], ['RequestBody', 'org.springframework.web.bind.annotation'],
  ['RequestHeader', 'org.springframework.web.bind.annotation'], ['ResponseStatus', 'org.springframework.web.bind.annotation'], ['ExceptionHandler', 'org.springframework.web.bind.annotation'],
  ['RestControllerAdvice', 'org.springframework.web.bind.annotation'], ['CrossOrigin', 'org.springframework.web.bind.annotation'],
  ['SpringBootApplication', 'org.springframework.boot.autoconfigure'], ['ConfigurationProperties', 'org.springframework.boot.context.properties'],
  ['EnableConfigurationProperties', 'org.springframework.boot.context.properties'], ['ConditionalOnProperty', 'org.springframework.boot.autoconfigure.condition'],
  ['Transactional', 'org.springframework.transaction.annotation'], ['Scheduled', 'org.springframework.scheduling.annotation'], ['Async', 'org.springframework.scheduling.annotation'],
  ['EventListener', 'org.springframework.context.event'], ['Profile', 'org.springframework.context.annotation'], ['Primary', 'org.springframework.context.annotation'],
  ['Valid', 'jakarta.validation'], ['NotNull', 'jakarta.validation.constraints'], ['NotBlank', 'jakarta.validation.constraints'],
  ['Entity', 'jakarta.persistence'], ['Table', 'jakarta.persistence'], ['Id', 'jakarta.persistence'], ['GeneratedValue', 'jakarta.persistence'], ['Column', 'jakarta.persistence'],
  ['SpringBootTest', 'org.springframework.boot.test.context'], ['WebMvcTest', 'org.springframework.boot.test.autoconfigure.web.servlet'], ['MockBean', 'org.springframework.boot.test.mock.mockito'],
  ['Test', 'org.junit.jupiter.api'], ['BeforeEach', 'org.junit.jupiter.api'], ['DisplayName', 'org.junit.jupiter.api'],
  ['FeignClient', 'org.springframework.cloud.openfeign'], ['KafkaListener', 'org.springframework.kafka.annotation'],
  ['Slf4j', 'lombok.extern.slf4j'], ['Data', 'lombok'], ['Builder', 'lombok'], ['RequiredArgsConstructor', 'lombok'], ['Getter', 'lombok'], ['Setter', 'lombok'],
  ['Canonical', 'groovy.transform'], ['CompileStatic', 'groovy.transform'], ['ToString', 'groovy.transform'], ['TupleConstructor', 'groovy.transform'],
];

function importEdit(model, fqn) {
  const text = model.getValue();
  const pkg = fqn.slice(0, fqn.lastIndexOf('.'));
  const simple = fqn.slice(fqn.lastIndexOf('.') + 1);
  if (new RegExp(`^import\\s+${fqn.replace(/\./g, '\\.')}\\s*;?\\s*$`, 'm').test(text)) return [];
  if (new RegExp(`^import\\s+${pkg.replace(/\./g, '\\.')}\\.\\*\\s*;?\\s*$`, 'm').test(text)) return [];
  if (new RegExp(`^package\\s+${pkg.replace(/\./g, '\\.')}\\s*;?\\s*$`, 'm').test(text)) return [];
  if (new RegExp(`(class|interface|@interface)\\s+${simple}\\b`).test(text)) return [];
  const semi = model.getLanguageId() === 'java' ? ';' : '';
  const lines = text.split('\n');
  let last = -1, pkgLine = -1;
  lines.forEach((l, i) => { if (/^import\s/.test(l)) last = i; if (/^package\s/.test(l)) pkgLine = i; });
  const line = last >= 0 ? last + 2 : pkgLine >= 0 ? pkgLine + 2 : 1;
  const prefix = last < 0 && pkgLine >= 0 ? '\n' : '';
  return [{ range: new monaco.Range(line, 1, line, 1), text: `${prefix}import ${fqn}${semi}\n` }];
}

const IDX_KIND = () => {
  const K = monaco.languages.CompletionItemKind;
  return { method: K.Method, constructor: K.Constructor, field: K.Field, enumConstant: K.EnumMember, variable: K.Variable, class: K.Class, interface: K.Interface, enum: K.Enum, record: K.Struct, annotation: K.Interface, trait: K.Interface, keyword: K.Keyword };
};

export function registerProviders(intel) {
  const ide = intel.ide;
  const lsp = intel.lsp;
  const completionCache = new WeakMap();
  /** An LSP completion item as Monaco's. */
  const lspSuggestion = (it, range) => {
    const te = it.textEdit;
    return {
      label: it.labelDetails ? { label: it.label, detail: it.labelDetails.detail, description: it.labelDetails.description } : it.label,
      kind: completionKind(it.kind),
      detail: it.detail,
      documentation: it.documentation ? (typeof it.documentation === 'string' ? it.documentation : { value: it.documentation.value }) : undefined,
      insertText: te ? te.newText : (it.insertText || it.label),
      insertTextRules: it.insertTextFormat === 2 ? monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet : undefined,
      range: te ? (te.range ? toRange(te.range) : { insert: toRange(te.insert), replace: toRange(te.replace) }) : range,
      sortText: it.sortText, filterText: it.filterText, preselect: it.preselect,
      commitCharacters: it.commitCharacters,
      additionalTextEdits: it.additionalTextEdits ? it.additionalTextEdits.map((e) => ({ range: toRange(e.range), text: e.newText })) : undefined,
      tags: it.tags || (it.deprecated ? [1] : undefined),
    };
  };

  for (const lang of LANGS) {
    // ---------------- completion
    monaco.languages.registerCompletionItemProvider(lang, {
      triggerCharacters: ['.', '@', ':'],
      async provideCompletionItems(model, position, context, token) {
        const word = model.getWordUntilPosition(position);
        const range = new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn);
        const lineBefore = model.getLineContent(position.lineNumber).slice(0, word.startColumn - 1);
        const afterDot = /[.:]\s*$/.test(lineBefore);
        const afterAt = /@\s*$/.test(lineBefore);
        const suggestions = [];
        let incomplete = false;
        let gotLsp = false;
        if (intel.useLsp(model)) {
          try {
            const r = await lsp.request('textDocument/completion', {
              textDocument: intel.td(model), position: toLspPos(position),
              context: { triggerKind: context.triggerKind === 1 ? 2 : context.triggerKind === 2 ? 3 : 1, triggerCharacter: context.triggerCharacter },
            }, { token });
            const items = Array.isArray(r) ? r : (r && r.items) || [];
            incomplete = !!(r && r.isIncomplete);
            for (const it of items) {
              const s = lspSuggestion(it, range);
              completionCache.set(s, it);
              suggestions.push(s);
            }
            gotLsp = true;
          } catch (e) { console.warn('completion', e.message); }
        }
        if (!gotLsp) {
          const r = await intel.idx('completion', model, position).catch(() => null);
          const K = IDX_KIND();
          for (const it of (r && r.items) || []) {
            suggestions.push({
              label: it.signature ? { label: it.label, detail: it.signature.slice(it.label.length), description: it.detail } : { label: it.label, description: it.detail },
              kind: K[it.kind] ?? monaco.languages.CompletionItemKind.Text,
              detail: it.detail,
              documentation: it.doc ? { value: it.doc } : undefined,
              insertText: it.insertText,
              insertTextRules: it.snippet ? monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet : undefined,
              range,
              sortText: (it.sortText || '5') + it.label,
              additionalTextEdits: it.additionalTextEdits ? it.additionalTextEdits.map((e) => ({ range: new monaco.Range(e.line, e.col, e.endLine, e.endCol), text: e.text })) : undefined,
            });
          }
          if (!afterDot && !afterAt) {
            const K2 = monaco.languages.CompletionItemKind;
            const kws = lang === 'groovy'
              ? ['def', 'class', 'interface', 'enum', 'trait', 'return', 'if', 'else', 'for', 'while', 'switch', 'case', 'new', 'this', 'null', 'true', 'false', 'import', 'static', 'final', 'private', 'protected', 'public', 'void', 'boolean', 'int', 'long', 'String', 'in', 'as', 'try', 'catch', 'finally', 'throw']
              : ['public', 'private', 'protected', 'static', 'final', 'abstract', 'class', 'interface', 'enum', 'record', 'extends', 'implements', 'return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'default', 'break', 'continue', 'new', 'this', 'super', 'null', 'true', 'false', 'void', 'boolean', 'int', 'long', 'double', 'var', 'try', 'catch', 'finally', 'throw', 'throws', 'import', 'package', 'instanceof', 'synchronized'];
            for (const k of kws) suggestions.push({ label: k, kind: K2.Keyword, insertText: k, range, sortText: '8' + k });
            if (lang === 'java') for (const t of LIVE_TEMPLATES) suggestions.push({ label: t.label, kind: K2.Snippet, detail: t.detail, insertText: t.insertText, insertTextRules: monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet, range, sortText: '7' + t.label });
          }
        }
        if (afterAt) {
          const have = new Set(suggestions.map((s) => (typeof s.label === 'string' ? s.label : s.label.label)));
          for (const [name, pkg] of SPRING_ANNOTATIONS) {
            if (have.has(name)) continue;
            suggestions.push({
              label: { label: name, description: pkg }, kind: monaco.languages.CompletionItemKind.Interface, insertText: name, range,
              detail: `${pkg}.${name}`, sortText: '3' + name, additionalTextEdits: importEdit(model, `${pkg}.${name}`),
            });
          }
        }
        return { suggestions, incomplete };
      },
      async resolveCompletionItem(item, token) {
        const orig = completionCache.get(item);
        if (!orig || !lsp.up || !lsp.capabilities?.completionProvider?.resolveProvider) return item;
        try {
          const r = await lsp.request('completionItem/resolve', orig, { token, timeout: 5000 });
          if (r.documentation) item.documentation = typeof r.documentation === 'string' ? r.documentation : { value: r.documentation.value };
          if (r.detail) item.detail = r.detail;
          if (r.additionalTextEdits) item.additionalTextEdits = r.additionalTextEdits.map((e) => ({ range: toRange(e.range), text: e.newText }));
        } catch { /* ignore */ }
        return item;
      },
    });

    // ---------------- hover
    monaco.languages.registerHoverProvider(lang, {
      provideHover: (model, position) => intel.hover(model, position).catch(() => null),
    });

    // ---------------- definition (on a declaration: show usages, like IntelliJ)
    monaco.languages.registerDefinitionProvider(lang, {
      async provideDefinition(model, position) {
        let locs = await intel.definition(model, position);
        const word = model.getWordAtPosition(position);
        if (word && locs.length === 1 && locs[0].uri.toString() === model.uri.toString() && locs[0].range.startLineNumber === position.lineNumber &&
            locs[0].range.startColumn <= position.column && locs[0].range.endColumn >= position.column) {
          const r = await intel.references(model, position, { includeDeclaration: false });
          if (r.refs.length) locs = r.refs.map((x) => ({ uri: x.uri, range: x.range }));
        }
        await ide.editors.ensureModels(locs.map((l) => l.uri));
        return locs;
      },
    });

    monaco.languages.registerImplementationProvider(lang, {
      async provideImplementation(model, position) {
        const locs = await intel.implementations(model, position);
        await ide.editors.ensureModels(locs.map((l) => l.uri));
        return locs;
      },
    });

    monaco.languages.registerReferenceProvider(lang, {
      async provideReferences(model, position, context) {
        const r = await intel.references(model, position, { includeDeclaration: context.includeDeclaration });
        await ide.editors.ensureModels(r.refs.map((x) => x.uri));
        return r.refs.map((x) => ({ uri: x.uri, range: x.range }));
      },
    });

    monaco.languages.registerDocumentSymbolProvider(lang, {
      displayName: 'IDE',
      async provideDocumentSymbols(model) {
        const syms = await intel.documentSymbols(model);
        const S = monaco.languages.SymbolKind;
        const map = { class: S.Class, interface: S.Interface, enum: S.Enum, record: S.Struct, annotation: S.Interface, trait: S.Interface, method: S.Method, constructor: S.Constructor, field: S.Field, enumConstant: S.EnumMember, variable: S.Variable, package: S.Package, file: S.File };
        const conv = (s) => ({ name: s.name, detail: s.detail || '', kind: s.lspKind ? symbolKind(s.lspKind) : (map[s.kind] ?? S.Variable), tags: [], range: s.range, selectionRange: s.selection, children: s.children.map(conv) });
        return syms.map(conv);
      },
    });

    // word highlight (same identifier) – LSP or plain textual occurrences
    monaco.languages.registerDocumentHighlightProvider(lang, {
      async provideDocumentHighlights(model, position) {
        if (intel.useLsp(model)) {
          try {
            const r = await lsp.request('textDocument/documentHighlight', { textDocument: intel.td(model), position: toLspPos(position) });
            if (r) return r.map((x) => ({ range: toRange(x.range), kind: x.kind ? x.kind - 1 : 0 }));
          } catch { /* fall through */ }
        }
        const w = model.getWordAtPosition(position);
        if (!w || /^\d/.test(w.word)) return [];
        return model.findMatches(`\\b${w.word.replace(/\$/g, '\\$')}\\b`, false, true, true, null, false, 2000).map((m) => ({ range: m.range, kind: 0 }));
      },
    });

    // semantic highlighting
    monaco.languages.registerDocumentSemanticTokensProvider(lang, {
      onDidChange: intel.semanticChanged.event,
      getLegend: () => ({ tokenTypes: TOKEN_TYPES, tokenModifiers: TOKEN_MODS }),
      async provideDocumentSemanticTokens(model) {
        if (intel.useLsp(model) && lsp.capabilities.semanticTokensProvider && lsp.semanticLegend) {
          try {
            const r = await lsp.request('textDocument/semanticTokens/full', { textDocument: intel.td(model) });
            if (r && r.data) {
              const legend = lsp.semanticLegend;
              const typeMap = legend.tokenTypes.map((t) => Math.max(0, TOKEN_TYPES.indexOf(t)));
              const modMap = legend.tokenModifiers.map((m) => TOKEN_MODS.indexOf(m));
              const data = new Uint32Array(r.data.length);
              for (let i = 0; i < r.data.length; i += 5) {
                data[i] = r.data[i]; data[i + 1] = r.data[i + 1]; data[i + 2] = r.data[i + 2];
                data[i + 3] = typeMap[r.data[i + 3]] ?? 0;
                let mods = 0;
                for (let b = 0; b < legend.tokenModifiers.length; b++) if (r.data[i + 4] & (1 << b) && modMap[b] >= 0) mods |= 1 << modMap[b];
                data[i + 4] = mods;
              }
              return { data };
            }
          } catch { /* fall back */ }
        }
        const rel = intel.rel(model);
        if (rel === null) return null;
        const toks = await api.index('semantic', { path: rel, text: model.getValue() }).catch(() => null);
        if (!toks) return null;
        const data = new Uint32Array(toks.length * 5);
        let pl = 0, pc = 0, i = 0;
        for (const t of toks) {
          const line = t.line - 1, col = t.col - 1;
          data[i++] = line - pl;
          data[i++] = line === pl ? col - pc : col;
          data[i++] = t.length;
          data[i++] = Math.max(0, TOKEN_TYPES.indexOf(t.type));
          let mods = 0;
          for (const m of t.modifiers) { const b = TOKEN_MODS.indexOf(m); if (b >= 0) mods |= 1 << b; }
          data[i++] = mods;
          pl = line; pc = col;
        }
        return { data };
      },
      releaseDocumentSemanticTokens() {},
    });
  }

  // ---------------- LSP-only features (jdtls: Java; cafebabe: Groovy too)
  for (const lang of LANGS) monaco.languages.registerSignatureHelpProvider(lang, {
    signatureHelpTriggerCharacters: ['(', ','],
    signatureHelpRetriggerCharacters: [','],
    async provideSignatureHelp(model, position, token, context) {
      if (!intel.useLsp(model)) return null;
      try {
        const r = await lsp.request('textDocument/signatureHelp', { textDocument: intel.td(model), position: toLspPos(position), context: { triggerKind: context.triggerKind, triggerCharacter: context.triggerCharacter, isRetrigger: context.isRetrigger } }, { token });
        if (!r || !r.signatures || !r.signatures.length) return null;
        return {
          value: {
            activeSignature: r.activeSignature || 0, activeParameter: r.activeParameter || 0,
            signatures: r.signatures.map((s) => ({ label: s.label, documentation: s.documentation ? (typeof s.documentation === 'string' ? s.documentation : { value: s.documentation.value }) : undefined, parameters: (s.parameters || []).map((p) => ({ label: p.label, documentation: p.documentation ? (typeof p.documentation === 'string' ? p.documentation : { value: p.documentation.value }) : undefined })), activeParameter: s.activeParameter })),
          },
          dispose() {},
        };
      } catch { return null; }
    },
  });

  for (const lang of LANGS) monaco.languages.registerDocumentFormattingEditProvider(lang, {
    async provideDocumentFormattingEdits(model, options) {
      if (!intel.useLsp(model)) return [];
      const r = await lsp.request('textDocument/formatting', { textDocument: intel.td(model), options: { tabSize: options.tabSize, insertSpaces: options.insertSpaces } });
      return (r || []).map((e) => ({ range: toRange(e.range), text: e.newText }));
    },
  });
  for (const lang of LANGS) monaco.languages.registerDocumentRangeFormattingEditProvider(lang, {
    async provideDocumentRangeFormattingEdits(model, range, options) {
      if (!intel.useLsp(model)) return [];
      const r = await lsp.request('textDocument/rangeFormatting', { textDocument: intel.td(model), range: toLspRange(range), options: { tabSize: options.tabSize, insertSpaces: options.insertSpaces } });
      return (r || []).map((e) => ({ range: toRange(e.range), text: e.newText }));
    },
  });

  for (const lang of LANGS) monaco.languages.registerRenameProvider(lang, {
    async provideRenameEdits(model, position, newName) {
      if (!intel.useLsp(model)) return { edits: [], rejectReason: 'Rename needs the language server (not ready yet)' };
      const r = await lsp.request('textDocument/rename', { textDocument: intel.td(model), position: toLspPos(position), newName }, { timeout: 60000 });
      if (!r) return { edits: [] };
      // apply ourselves so files that are not open get opened as tabs
      await intel.applyWorkspaceEdit(r);
      return { edits: [] };
    },
    async resolveRenameLocation(model, position) {
      const w = model.getWordAtPosition(position);
      if (!w) return { range: new monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column), text: '', rejectReason: 'Nothing to rename' };
      if (!intel.useLsp(model)) return { range: new monaco.Range(position.lineNumber, w.startColumn, position.lineNumber, w.endColumn), text: w.word, rejectReason: 'Rename needs the language server' };
      try {
        const r = await lsp.request('textDocument/prepareRename', { textDocument: intel.td(model), position: toLspPos(position) });
        if (r && r.range) return { range: toRange(r.range), text: r.placeholder || w.word };
        if (r && r.start) return { range: toRange(r), text: model.getValueInRange(toRange(r)) };
      } catch { /* ignore */ }
      return { range: new monaco.Range(position.lineNumber, w.startColumn, position.lineNumber, w.endColumn), text: w.word };
    },
  });

  const cmdId = 'ide.lsp.command';
  monaco.editor.registerCommand(cmdId, async (_accessor, command) => {
    if (!command) return;
    if (command.command === 'java.apply.workspaceEdit' && command.arguments?.[0]) return intel.applyWorkspaceEdit(command.arguments[0]);
    try {
      await lsp.request('workspace/executeCommand', { command: command.command, arguments: command.arguments });
    } catch (e) { ide.toast(`${command.title || command.command}: ${e.message}`, 'warn'); }
  });

  const convEdit = (we) => {
    const edits = [];
    const push = (uri, list) => { const m = ide.editors.fromLspUri(uri); for (const e of list) edits.push({ resource: m, textEdit: { range: toRange(e.range), text: e.newText }, versionId: undefined }); };
    if (we.changes) for (const [u, l] of Object.entries(we.changes)) push(u, l);
    for (const dc of we.documentChanges || []) if (dc.textDocument) push(dc.textDocument.uri, dc.edits);
    return { edits };
  };
  const actionCache = new WeakMap();
  for (const lang of LANGS) monaco.languages.registerCodeActionProvider(lang, {
    providedCodeActionKinds: ['quickfix', 'refactor', 'source'],
    async provideCodeActions(model, range, context) {
      if (!intel.useLsp(model)) return { actions: [], dispose() {} };
      const diagnostics = (lsp.diagnostics.get(model.uri.toString()) || []).filter((d) => toRange(d.range).intersectRanges(range));
      try {
        const r = await lsp.request('textDocument/codeAction', { textDocument: intel.td(model), range: toLspRange(range), context: { diagnostics, only: context.only ? [context.only] : undefined, triggerKind: context.trigger } });
        const actions = [];
        for (const a of r || []) {
          if (a.command && typeof a.command === 'string') { actions.push({ title: a.title, command: { id: cmdId, title: a.title, arguments: [a] } }); continue; }
          const act = { title: a.title, kind: a.kind, isPreferred: a.isPreferred, diagnostics: undefined };
          if (a.edit) {
            await ide.editors.ensureModels([...Object.keys(a.edit.changes || {}), ...(a.edit.documentChanges || []).filter((d) => d.textDocument).map((d) => d.textDocument.uri)].map((u) => ide.editors.fromLspUri(u)));
            act.edit = convEdit(a.edit);
          }
          if (a.command) act.command = { id: cmdId, title: a.command.title, arguments: [a.command] };
          if (!a.edit && !a.command && a.data) actionCache.set(act, a);
          actions.push(act);
        }
        return { actions, dispose() {} };
      } catch { return { actions: [], dispose() {} }; }
    },
    async resolveCodeAction(action) {
      const orig = actionCache.get(action);
      if (!orig) return action;
      try {
        const r = await lsp.request('codeAction/resolve', orig);
        if (r.edit) {
          await ide.editors.ensureModels([...Object.keys(r.edit.changes || {}), ...(r.edit.documentChanges || []).filter((d) => d.textDocument).map((d) => d.textDocument.uri)].map((u) => ide.editors.fromLspUri(u)));
          action.edit = convEdit(r.edit);
        }
        if (r.command) action.command = { id: cmdId, title: r.command.title, arguments: [r.command] };
      } catch { /* ignore */ }
      return action;
    },
  });

  const inlayChanged = new monaco.Emitter();
  lsp.on('ready', () => inlayChanged.fire());
  lsp.on('refresh', (what) => { if (what === 'inlayHint') inlayChanged.fire(); });
  for (const lang of LANGS) monaco.languages.registerInlayHintsProvider(lang, {
    onDidChangeInlayHints: inlayChanged.event,
    async provideInlayHints(model, range) {
      if (!intel.useLsp(model) || !lsp.capabilities.inlayHintProvider) return { hints: [], dispose() {} };
      try {
        const r = await lsp.request('textDocument/inlayHint', { textDocument: intel.td(model), range: toLspRange(range) });
        return {
          hints: (r || []).map((x) => ({
            position: { lineNumber: x.position.line + 1, column: x.position.character + 1 },
            label: typeof x.label === 'string' ? x.label : x.label.map((p) => p.value).join(''),
            kind: x.kind, paddingLeft: x.paddingLeft, paddingRight: x.paddingRight,
          })),
          dispose() {},
        };
      } catch { return { hints: [], dispose() {} }; }
    },
  });

  // ---------------- pom.xml, application*.yml / .properties: the server only (cafebabe takes them)
  for (const lang of ['xml', 'yaml', 'ini']) {
    monaco.languages.registerCompletionItemProvider(lang, {
      triggerCharacters: ['.', ':', '<', '/', '$', '{'],
      async provideCompletionItems(model, position, context, token) {
        if (!intel.useLsp(model)) return { suggestions: [] };
        const word = model.getWordUntilPosition(position);
        const range = new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn);
        try {
          const r = await lsp.request('textDocument/completion', { textDocument: intel.td(model), position: toLspPos(position), context: { triggerKind: context.triggerKind === 1 ? 2 : 1, triggerCharacter: context.triggerCharacter } }, { token });
          const items = Array.isArray(r) ? r : (r && r.items) || [];
          return { suggestions: items.map((it) => lspSuggestion(it, range)), incomplete: !!r?.isIncomplete };
        } catch { return { suggestions: [] }; }
      },
    });
    monaco.languages.registerHoverProvider(lang, { provideHover: (model, position) => (intel.useLsp(model) ? intel.hover(model, position).catch(() => null) : null) });
    monaco.languages.registerDefinitionProvider(lang, {
      async provideDefinition(model, position) {
        if (!intel.useLsp(model)) return [];
        try {
          const r = await lsp.request('textDocument/definition', { textDocument: intel.td(model), position: toLspPos(position) });
          const locs = (Array.isArray(r) ? r : r ? [r] : []).map((l) => intel.locFromLsp(l));
          await ide.editors.ensureModels(locs.map((l) => l.uri));
          return locs;
        } catch { return []; }
      },
    });
  }

  // ---------------- diagnostics -> markers
  const applyDiagnostics = (uriStr) => {
    const uri = ide.editors.fromLspUri(uriStr);
    const model = monaco.editor.getModel(uri);
    if (!model) return;
    const diags = lsp.diagnostics.get(uri.toString()) || [];
    monaco.editor.setModelMarkers(model, 'lsp', diags.map((d) => ({
      startLineNumber: d.range.start.line + 1, startColumn: d.range.start.character + 1,
      endLineNumber: d.range.end.line + 1, endColumn: d.range.end.character + 1,
      message: d.message, source: d.source, code: d.code ? String(d.code) : undefined,
      severity: [0, monaco.MarkerSeverity.Error, monaco.MarkerSeverity.Warning, monaco.MarkerSeverity.Info, monaco.MarkerSeverity.Hint][d.severity || 1],
      tags: d.tags,
    })));
  };
  lsp.on('diagnostics', (p) => applyDiagnostics(p.uri));
  monaco.editor.onDidCreateModel((m) => { if (m.uri.scheme === 'file') applyDiagnostics(m.uri.toString()); });
}
