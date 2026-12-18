// Which classes are tests, and which of their methods: from the project index (indexer/), so by
// the class hierarchy, not by names. What the editor's ▶ Run links show when the language server
// cannot say (jdtls, none, cafebabe still importing: cafebabe's own cafebabe/tests is used when it
// runs, public/js/build.js), and what a run of a file or a folder plans (maven.js).
//
//   Spock       a class whose hierarchy reaches spock.lang.Specification (through the project's
//               own classes, then the import of the first one outside it). Its features: methods
//               named by a string, or with Spock's blocks (given:, when:, then:, expect:, …), not
//               the fixture methods.
//   JUnit 4/5,  methods with @Test, @ParameterizedTest, @RepeatedTest, @TestFactory,
//   TestNG      @TestTemplate (jqwik: @Property, @Example), or with an annotation of the project
//               that has one of them; TestNG's @Test on the class: its public methods.
//   JUnit 3     a class that reaches junit.framework.TestCase: its test…() methods.
//
// A class is a test when it, a class above it in the project, or one of its nested classes has
// tests. Abstract ones are listed (abstract: true) but do not run themselves: their subclasses do
// (runnersOf). Only files under src/test and src/integrationTest count.

import fs from 'node:fs';
import path from 'node:path';
import { ProjectIndex, langOf } from './indexer/index.js';

/** Where tests live: src/test, and Gradle's src/integrationTest. */
export const TEST_PATH = /(^|[/\\])src[/\\](test|integrationTest)[/\\]/;
const MARKS = new Set(['Test', 'ParameterizedTest', 'RepeatedTest', 'TestFactory', 'TestTemplate', 'Property', 'Example']);
const SPOCK = 'spock.lang.Specification';
const JUNIT3 = 'junit.framework.TestCase';
const FIXTURES = new Set(['setup', 'cleanup', 'setupSpec', 'cleanupSpec']);
const BLOCKS = new Set(['given', 'setup', 'when', 'then', 'expect', 'where', 'cleanup']);

const simple = (n) => String(n).split('.').pop();

/** The names a type outside the project may have, as `fi` writes it: by its import, else the candidates. */
function externalNames(fi, raw) {
  const name = String(raw).replace(/<.*$/s, '').trim();
  if (name.includes('.')) return [name];
  const imp = fi.imports.find((i) => !i.wildcard && !i.static && (i.alias || simple(i.name)) === name);
  if (imp) return [imp.name];
  return [...fi.imports.filter((i) => i.wildcard && !i.static).map((i) => `${i.name}.${name}`), ...(fi.pkg ? [`${fi.pkg}.${name}`] : []), name];
}

/** Whether an annotation marks a test: by its name, or an annotation of the project that carries one. */
function marks(ix, fi, a, depth = 0) {
  if (MARKS.has(simple(a.name))) return true;
  if (depth > 3) return false;
  const t = ix.resolveTypeName(fi, a.name);
  return !!t && t.kind === 'annotation' && t.annotations.some((x) => marks(ix, t.fi, x, depth + 1));
}
const marked = (ix, sym) => sym.annotations.some((a) => marks(ix, sym.fi, a));

/** Whether a method's body has Spock's blocks (a label at the start of a line, in the body itself). */
function hasBlocks(fi, m) {
  const toks = fi.toks;
  let k = m.tok + 1;
  if (toks[k]?.v !== '(') return false;
  for (let d = 0; k < toks.length; k++) {
    if (toks[k].k !== 'op') continue;
    if (toks[k].v === '(') d++;
    else if (toks[k].v === ')' && --d === 0) break;
  }
  while (++k < toks.length && !(toks[k].k === 'op' && (toks[k].v === '{' || toks[k].v === ';' || toks[k].v === '}')));
  if (toks[k]?.v !== '{') return false;
  for (let d = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t.k === 'op' && t.v === '{') d++;
    else if (t.k === 'op' && t.v === '}' && --d === 0) return false;
    else if (d === 1 && t.k === 'id' && t.nl && BLOCKS.has(t.v) && toks[k + 1]?.k === 'op' && toks[k + 1].v === ':') return true;
  }
  return false;
}

/** The binary name of a type: pkg.Outer$Inner. */
export function binaryName(t) {
  const chain = [];
  for (let x = t; x; x = x.owner) chain.unshift(x.name);
  return (t.fi.pkg ? t.fi.pkg + '.' : '') + chain.join('$');
}

/** What kind of test class a type is, by what its hierarchy reaches outside the project. */
function frameworkOf(ix, t) {
  const ext = new Set();
  for (const u of ix.hierarchyUp(t)) {
    for (const s of u.supers || []) if (!ix.resolveTypeName(u.fi, s.name, u.s)) for (const n of externalNames(u.fi, s.name)) ext.add(n);
  }
  return { spock: ext.has(SPOCK), junit3: ext.has(JUNIT3) };
}

/** A type's own test methods: [{name, line}] (1-based lines). */
function testMethods(ix, u, fw) {
  const ms = ix.membersOf(u).filter((m) => m.kind === 'method');
  const all = !fw.spock && marked(ix, u); // TestNG: @Test on the class
  const isTest = (m) => {
    if (m.modifiers.includes('static') && !fw.spock) return false;
    if (fw.spock) return !FIXTURES.has(m.name) && !m.modifiers.includes('static') && (m.quoted || hasBlocks(u.fi, m) || marked(ix, m));
    if (marked(ix, m)) return true;
    if (all && !m.modifiers.includes('private') && !m.modifiers.includes('protected')) return true;
    return fw.junit3 && /^test/.test(m.name) && !(m.params || []).length;
  };
  return ms.filter(isTest).map((m) => ({ name: m.name, line: m.line + 1 }));
}

/** One type: {name, className, line, abstract, spock, methods, inherited, nested: [...]} or null. */
function classify(ix, t) {
  if (t.kind !== 'class') return null;
  const fw = frameworkOf(ix, t);
  const methods = testMethods(ix, t, fw);
  const inherited = ix.hierarchyUp(t).slice(1).some((u) => testMethods(ix, u, fw).length > 0);
  const nested = t.fi.types.filter((x) => x.owner === t).map((x) => classify(ix, x)).filter(Boolean);
  if (!methods.length && !inherited && !nested.length) return null;
  return {
    name: t.name, className: binaryName(t), line: t.line + 1,
    abstract: t.modifiers.includes('abstract'), spock: fw.spock, methods, inherited, nested,
  };
}

/**
 * The test classes of a file (rel to the index's root): [{name, className, line, abstract, spock,
 * methods: [{name, line}], inherited, nested}], the top-level ones with their nested ones. `text`:
 * the editor's text, when it is not saved.
 */
export function testClassesOf(ix, rel, text) {
  if (!langOf(rel) || !TEST_PATH.test(rel)) return [];
  const fi = text !== undefined && text !== null ? ix.fileOrOverlay(rel, text) : ix.files.get(rel);
  if (!fi) return [];
  return fi.types.filter((t) => !t.owner).map((t) => classify(ix, t)).filter(Boolean);
}

/** The classes that run an abstract test class's tests: [{name, className, path, line}] (under test folders, not abstract). */
export function runnersOf(ix, className) {
  const t = ix.typesByFqn.get(className) || ix.typesByFqn.get(String(className).replace(/\$/g, '.'));
  if (!t) return [];
  return ix.hierarchyDown(t)
    .filter((x) => x.kind === 'class' && !x.modifiers.includes('abstract') && TEST_PATH.test(x.file))
    .map((x) => ({ name: x.name, className: binaryName(x), path: x.file, line: x.line + 1 }))
    .sort((a, b) => a.className.localeCompare(b.className));
}

const SKIP = new Set(['node_modules', 'target', 'build', 'out', 'bin']);
/** An index of the Java and Groovy files under `root` (paths relative to it): when the IDE's own is not at hand. */
export function indexOf(root) {
  const ix = new ProjectIndex();
  const walk = (d, depth) => {
    if (depth > 30) return;
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.name.startsWith('.') || SKIP.has(e.name)) continue;
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f, depth + 1);
      else if (langOf(e.name)) { try { ix.update(path.relative(root, f), fs.readFileSync(f, 'utf8')); } catch { /* vanished */ } }
    }
  };
  walk(root, 0);
  return ix;
}
