// The tests of a file, as the editor's ▶ Run links, Run Test at Cursor and a result's "go to
// the test" use them. Who says which classes are tests: cafebabe (cafebabe/tests) when it is the
// language server and has imported the project, else the IDE's server (/api/tests/file, by the
// class hierarchy in its project index: server/tests.js). Both answers come here as
//   [{name, className, line, abstract, methods: [{name, line}], nested: [...]}]   (lines 1-based)
// No imports: the tests load it.

/** cafebabe's answer ([{name, class, kind, line, abstract, children}], lines 0-based) in the IDE's shape. */
export function fromCafebabe(list, outer = null) {
  return (list || []).filter((c) => c.kind === 'class').map((c) => {
    const className = outer ? `${outer}$${c.name}` : c.class || c.name;
    const kids = c.children || [];
    return {
      name: c.name, className, line: (c.line ?? 0) + 1, abstract: !!c.abstract,
      methods: kids.filter((k) => k.kind === 'method').map((k) => ({ name: k.name, line: (k.line ?? 0) + 1 })),
      nested: fromCafebabe(kids, className),
    };
  });
}

/** Every class of an answer, the nested ones too; a nested one with its top-level class (`top`; null: it is one). */
export function allClasses(classes, top = null) {
  return (classes || []).flatMap((c) => [{ ...c, top }, ...allClasses(c.nested, top || c)]);
}

/**
 * The test at a line: {cls, method} – the method whose declaration is the last at or before the
 * line, in the innermost class around it; method null: the class; null: no class there.
 */
export function testAt(classes, line) {
  let best = null;
  for (const c of allClasses(classes)) {
    if (c.line > line) continue;
    if (!best || c.line >= best.cls.line) best = { cls: c, method: null };
  }
  if (!best) return null;
  for (const m of best.cls.methods) if (m.line <= line && (!best.method || m.line >= best.method.line)) best.method = m;
  return best;
}
