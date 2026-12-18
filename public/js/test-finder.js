// The tests in a source file, from its text: the test class and its test methods with their
// lines, for the editor's ▶ Run links and "Run Test at Cursor". JUnit 4/5 and TestNG (@Test,
// @ParameterizedTest, …), Spock (a Specification: its feature methods, named by strings).
// Integration tests too (*IT, *Slice, …: the server decides whether Surefire or Failsafe runs
// them, or Gradle's integrationTest task for those under src/integrationTest).
// No imports: the tests load it.

const TEST_ANNOTATION = /^\s*@(?:org\.junit(?:\.jupiter\.api|\.jupiter\.params)?\.)?(Test|ParameterizedTest|RepeatedTest|TestFactory|TestTemplate)\b/;

/** Where tests live: src/test, and Gradle's src/integrationTest. */
export const TEST_PATH = /(^|\/)src\/(test|integrationTest)\//;
/**
 * {className, simpleName, classLine, spock, methods: [{name, line}]} or null when the file has
 * no tests. `path`: the file's path (tests live under src/test; the class is named after the file).
 */
export function findTests(text, path = '') {
  if (!/\.(java|groovy)$/.test(path) || !TEST_PATH.test(path)) return null;
  const base = path.split('/').pop().replace(/\.(java|groovy)$/, '');
  const lines = String(text).split('\n');
  const pkg = /^\s*package\s+([\w.]+)/m.exec(text)?.[1] || '';
  let classLine = 0;
  const classRe = new RegExp(`^\\s*(?:(?:public|protected|private|abstract|final|static)\\s+)*class\\s+${base}\\b`);
  for (let i = 0; i < lines.length; i++) if (classRe.test(lines[i])) { classLine = i + 1; break; }
  if (!classLine) return null;
  if (/^\s*(?:\w+\s+)*abstract\s+class\b/.test(lines[classLine - 1])) return null;
  const spock = new RegExp(`class\\s+${base}\\b[^{]*\\bextends\\s+[\\w.]*(Specification|Spec)\\b`).test(lines.slice(classLine - 1, classLine + 3).join(' '));
  const methods = [];
  for (let i = classLine; i < lines.length; i++) {
    const l = lines[i];
    // Spock: def "a feature"() / void 'a feature'()
    const f = /^\s*(?:def|void|public\s+void)\s+(["'])(.+?)\1\s*\(/.exec(l);
    if (f && spock) { methods.push({ name: f[2], line: i + 1 }); continue; }
    if (TEST_ANNOTATION.test(l)) {
      // the method this annotation is on: within the next few lines
      for (let k = i; k < Math.min(lines.length, i + 8); k++) {
        const s = lines[k].replace(/@\w+(\([^)]*\))?/g, ' ');
        const m = /(?:^|\s)(?:[\w<>[\],.?\s]+\s+)?(["'])(.+?)\1\s*\(/.exec(s) || /(?:^|\s)(?:public|protected|private|static|final|\s)*(?:void|def|[\w<>[\],.?]+)\s+(\w+)\s*\(/.exec(s);
        if (m) { methods.push({ name: m[2] ?? m[1], line: k + 1 }); i = k; break; }
      }
    }
  }
  // a Spock specification without features yet still runs (as a class)
  if (!methods.length && !spock) return null;
  return { className: pkg ? `${pkg}.${base}` : base, simpleName: base, classLine, spock, methods };
}

/** The test at a line: the method whose declaration is the last one at or before it, else the class. */
export function testAt(found, line) {
  if (!found) return null;
  let best = null;
  for (const m of found.methods) if (m.line <= line) best = m;
  return best;
}
