// Language registration (Groovy Monarch grammar), file → language mapping
// and IntelliJ-like editor themes.

const monaco = window.monaco;

export function registerLanguages() {
  monaco.languages.register({ id: 'groovy', extensions: ['.groovy', '.gradle', '.gvy', '.gy', '.gsh'], aliases: ['Groovy', 'groovy'], filenames: ['Jenkinsfile'] });
  monaco.languages.setMonarchTokensProvider('groovy', groovyGrammar);
  monaco.languages.setLanguageConfiguration('groovy', {
    comments: { lineComment: '//', blockComment: ['/*', '*/'] },
    brackets: [['{', '}'], ['[', ']'], ['(', ')']],
    autoClosingPairs: [
      { open: '{', close: '}' }, { open: '[', close: ']' }, { open: '(', close: ')' },
      { open: '"', close: '"', notIn: ['string'] }, { open: "'", close: "'", notIn: ['string'] },
      { open: '/**', close: ' */', notIn: ['string'] },
    ],
    surroundingPairs: [{ open: '{', close: '}' }, { open: '[', close: ']' }, { open: '(', close: ')' }, { open: '"', close: '"' }, { open: "'", close: "'" }],
    folding: { markers: { start: /^\s*\/\/\s*(?:region\b)/, end: /^\s*\/\/\s*(?:endregion\b)/ } },
    indentationRules: { increaseIndentPattern: /^.*\{[^}"']*$|^.*\([^)"']*$/, decreaseIndentPattern: /^\s*[}\])].*$/ },
    onEnterRules: [
      { beforeText: /^\s*\/\*\*(?!\/)([^*]|\*(?!\/))*$/, afterText: /^\s*\*\/$/, action: { indentAction: monaco.languages.IndentAction.IndentOutdent, appendText: ' * ' } },
      { beforeText: /^\s*\/\*\*(?!\/)([^*]|\*(?!\/))*$/, action: { indentAction: monaco.languages.IndentAction.None, appendText: ' * ' } },
      { beforeText: /^(\t|( {2}))* \*( ([^*]|\*(?!\/))*)?$/, action: { indentAction: monaco.languages.IndentAction.None, appendText: '* ' } },
    ],
  });
}

const groovyGrammar = {
  defaultToken: '',
  tokenPostfix: '.groovy',
  keywords: [
    'abstract', 'as', 'assert', 'boolean', 'break', 'byte', 'case', 'catch', 'char', 'class', 'const', 'continue',
    'def', 'default', 'do', 'double', 'else', 'enum', 'extends', 'final', 'finally', 'float', 'for', 'goto', 'if',
    'implements', 'import', 'in', 'instanceof', 'int', 'interface', 'long', 'native', 'new', 'package', 'private',
    'protected', 'public', 'return', 'short', 'static', 'strictfp', 'super', 'switch', 'synchronized', 'this',
    'throw', 'throws', 'trait', 'transient', 'try', 'void', 'volatile', 'while', 'var', 'record', 'yield',
    'true', 'false', 'null', 'it',
  ],
  operators: [
    '=', '>', '<', '!', '~', '?', ':', '==', '<=', '>=', '!=', '&&', '||', '++', '--', '+', '-', '*', '/', '&', '|',
    '^', '%', '<<', '>>', '>>>', '+=', '-=', '*=', '/=', '&=', '|=', '^=', '%=', '<<=', '>>=', '>>>=',
    '?.', '*.', '?:', '<=>', '=~', '==~', '**', '..', '..<', '->', '.&', '.@', '::',
  ],
  symbols: /[=><!~?:&|+\-*\/\^%.@]+/,
  escapes: /\\(?:[btnfr\\"'$]|u[0-9A-Fa-f]{4}|[0-7]{1,3})/,
  digits: /\d+(_+\d+)*/,
  tokenizer: {
    root: [
      [/^#!.*$/, 'comment'],
      [/[a-zA-Z_$][\w$]*(?=\s*\()/, { cases: { '@keywords': 'keyword', '@default': 'identifier.method' } }],
      [/[A-Z][\w$]*/, { cases: { '@keywords': 'keyword', '@default': 'type.identifier' } }],
      [/[a-zA-Z_$][\w$]*/, { cases: { '@keywords': 'keyword', '@default': 'identifier' } }],
      { include: '@whitespace' },
      [/@\s*[a-zA-Z_$][\w$.]*/, 'annotation'],
      [/[{}()\[\]]/, '@brackets'],
      [/[<>](?!@symbols)/, '@brackets'],
      // slashy strings are ambiguous with division without a parser; only ~/.../ is recognised
      [/~\s*\/(?![/*])/, { token: 'string.regexp', next: '@slashy' }],
      [/\$\//, { token: 'string', next: '@dollarSlashy' }],
      [/@symbols/, { cases: { '@operators': 'operator', '@default': '' } }],
      [/(@digits)[eE]([\-+]?(@digits))?[fFdDgG]?/, 'number.float'],
      [/(@digits)\.(@digits)([eE][\-+]?(@digits))?[fFdDgG]?/, 'number.float'],
      [/0[xX][0-9a-fA-F_]+[lLgG]?/, 'number.hex'],
      [/0[bB][01_]+[lLgG]?/, 'number.binary'],
      [/(@digits)[lLiIgGfFdD]?/, 'number'],
      [/[;,.]/, 'delimiter'],
      [/"""/, { token: 'string', next: '@tripleDouble' }],
      [/'''/, { token: 'string', next: '@tripleSingle' }],
      [/"/, { token: 'string', next: '@gstring' }],
      [/'/, { token: 'string', next: '@sstring' }],
    ],
    whitespace: [
      [/[ \t\r\n]+/, ''],
      [/\/\*\*(?!\/)/, 'comment.doc', '@javadoc'],
      [/\/\*/, 'comment', '@comment'],
      [/\/\/.*$/, 'comment'],
    ],
    comment: [[/[^\/*]+/, 'comment'], [/\*\//, 'comment', '@pop'], [/[\/*]/, 'comment']],
    javadoc: [[/@\w+/, 'comment.doc.tag'], [/[^\/*@]+/, 'comment.doc'], [/\*\//, 'comment.doc', '@pop'], [/[\/*@]/, 'comment.doc']],
    gstring: [
      [/\$\{/, { token: 'delimiter.interpolation', next: '@interp' }],
      [/\$[a-zA-Z_][\w.]*/, 'variable.interpolation'],
      [/[^\\"$]+/, 'string'],
      [/@escapes/, 'string.escape'],
      [/\\./, 'string.escape.invalid'],
      [/\$/, 'string'],
      [/"/, { token: 'string', next: '@pop' }],
    ],
    tripleDouble: [
      [/\$\{/, { token: 'delimiter.interpolation', next: '@interp' }],
      [/\$[a-zA-Z_][\w.]*/, 'variable.interpolation'],
      [/"""/, { token: 'string', next: '@pop' }],
      [/[^\\"$]+/, 'string'],
      [/@escapes/, 'string.escape'],
      [/./, 'string'],
    ],
    sstring: [[/[^\\']+/, 'string'], [/@escapes/, 'string.escape'], [/\\./, 'string.escape.invalid'], [/'/, { token: 'string', next: '@pop' }]],
    tripleSingle: [[/'''/, { token: 'string', next: '@pop' }], [/[^\\']+/, 'string'], [/@escapes/, 'string.escape'], [/./, 'string']],
    slashy: [[/\$\{/, { token: 'delimiter.interpolation', next: '@interp' }], [/\\\//, 'string.regexp'], [/\//, { token: 'string.regexp', next: '@pop' }], [/[^\\/$]+/, 'string.regexp'], [/./, 'string.regexp']],
    dollarSlashy: [[/\/\$/, { token: 'string', next: '@pop' }], [/[^/]+/, 'string'], [/./, 'string']],
    interp: [
      [/\}/, { token: 'delimiter.interpolation', next: '@pop' }],
      [/\{/, { token: 'delimiter.bracket', next: '@interpNested' }],
      { include: 'root' },
    ],
    interpNested: [[/\}/, { token: 'delimiter.bracket', next: '@pop' }], { include: 'root' }],
  },
};

// filename -> Monaco language id
export function languageFor(path) {
  const name = path.split('/').pop();
  const lower = name.toLowerCase();
  if (lower.endsWith('.java')) return 'java';
  if (/\.(groovy|gradle|gvy|gy|gsh)$/.test(lower) || name === 'Jenkinsfile') return 'groovy';
  if (lower.endsWith('.kts') || lower.endsWith('.kt')) return 'kotlin';
  if (lower.endsWith('.properties') || lower.endsWith('.env')) return 'ini';
  if (lower.endsWith('.yml') || lower.endsWith('.yaml')) return 'yaml';
  if (lower === 'dockerfile' || lower.startsWith('dockerfile.')) return 'dockerfile';
  if (lower === 'mvnw' || lower === 'gradlew') return 'shell';
  for (const l of monaco.languages.getLanguages()) {
    if ((l.extensions || []).some((e) => lower.endsWith(e.toLowerCase()))) return l.id;
    if ((l.filenames || []).includes(name)) return l.id;
  }
  return 'plaintext';
}

export function defineThemes() {
  // IntelliJ "Dark" (new UI) palette
  monaco.editor.defineTheme('ide-dark', {
    base: 'vs-dark', inherit: true,
    semanticHighlighting: true,
    rules: [
      { token: '', foreground: 'BCBEC4' },
      { token: 'keyword', foreground: 'CF8E6D' },
      { token: 'type.identifier', foreground: 'BCBEC4' },
      { token: 'identifier', foreground: 'BCBEC4' },
      { token: 'identifier.method', foreground: 'BCBEC4' },
      { token: 'annotation', foreground: 'B3AE60' },
      { token: 'string', foreground: '6AAB73' },
      { token: 'string.escape', foreground: 'CF8E6D' },
      { token: 'string.regexp', foreground: '6AAB73' },
      { token: 'variable.interpolation', foreground: 'C77DBB' },
      { token: 'delimiter.interpolation', foreground: 'CF8E6D' },
      { token: 'number', foreground: '2AACB8' },
      { token: 'comment', foreground: '7A7E85', fontStyle: 'italic' },
      { token: 'comment.doc', foreground: '5F826B', fontStyle: 'italic' },
      { token: 'comment.doc.tag', foreground: '67A37C', fontStyle: 'italic bold' },
      { token: 'delimiter', foreground: 'BCBEC4' },
      { token: 'operator', foreground: 'BCBEC4' },
      { token: 'tag', foreground: 'D5B778' },
      { token: 'attribute.name', foreground: 'BABABA' },
      { token: 'attribute.value', foreground: '6AAB73' },
      { token: 'key', foreground: 'CF8E6D' },
      { token: 'type.yaml', foreground: 'CF8E6D' },
      // semantic tokens
      { token: 'property', foreground: 'C77DBB' },
      { token: 'property.static', foreground: 'C77DBB', fontStyle: 'italic' },
      { token: 'property.readonly.static', foreground: 'C77DBB', fontStyle: 'italic' },
      { token: 'property.declaration.static', foreground: 'C77DBB', fontStyle: 'italic' },
      { token: 'property.declaration.static.readonly', foreground: 'C77DBB', fontStyle: 'italic' },
      { token: 'enumMember', foreground: 'C77DBB', fontStyle: 'italic' },
      { token: 'method.declaration', foreground: '56A8F5' },
      { token: 'method.static', fontStyle: 'italic' },
      { token: 'function.declaration', foreground: '56A8F5' },
      { token: 'annotation', foreground: 'B3AE60' },
      { token: 'annotationMember', foreground: 'BCBEC4' },
      { token: 'typeParameter', foreground: '16BAAC' },
      { token: 'parameter', foreground: 'BCBEC4' },
      { token: 'recordComponent', foreground: 'C77DBB' },
      { token: 'namespace', foreground: 'BCBEC4' },
      { token: 'variable.readonly.static', foreground: 'C77DBB', fontStyle: 'italic' },
    ],
    colors: {
      'editor.background': '#1E1F22',
      // the diff: a tint, not a fill (IntelliJ-like; Monaco's default red glares in the dark)
      'diffEditor.insertedLineBackground': '#57965c1a', 'diffEditor.insertedTextBackground': '#57965c38',
      'diffEditor.removedLineBackground': '#c94f4f17', 'diffEditor.removedTextBackground': '#c94f4f33',
      'diffEditorGutter.insertedLineBackground': '#57965c2e', 'diffEditorGutter.removedLineBackground': '#c94f4f29',
      'diffEditorOverview.insertedForeground': '#57965c99', 'diffEditorOverview.removedForeground': '#c94f4f99',
      'diffEditor.diagonalFill': '#ffffff12',
      'editor.foreground': '#BCBEC4',
      'editorLineNumber.foreground': '#4B5059',
      'editorLineNumber.activeForeground': '#A1A3AB',
      'editor.lineHighlightBackground': '#26282E',
      'editor.selectionBackground': '#214283',
      'editor.inactiveSelectionBackground': '#2B3B5E',
      'editor.wordHighlightBackground': '#373B39',
      'editor.wordHighlightStrongBackground': '#40332B',
      'editorIndentGuide.background1': '#2B2D30',
      'editorIndentGuide.activeBackground1': '#3D4047',
      'editorGutter.background': '#1E1F22',
      'editorWidget.background': '#2B2D30',
      'editorWidget.border': '#393B40',
      'editorSuggestWidget.background': '#2B2D30',
      'editorSuggestWidget.selectedBackground': '#2E436E',
      'editorHoverWidget.background': '#2B2D30',
      'peekViewEditor.background': '#1E1F22',
      'peekViewResult.background': '#2B2D30',
      'peekViewTitle.background': '#2B2D30',
      'peekView.border': '#3574F0',
      'scrollbarSlider.background': '#4E515780',
      'minimap.background': '#1E1F22',
    },
  });
  // IntelliJ Light palette
  monaco.editor.defineTheme('ide-light', {
    base: 'vs', inherit: true,
    semanticHighlighting: true,
    rules: [
      { token: '', foreground: '080808' },
      { token: 'keyword', foreground: '0033B3' },
      { token: 'annotation', foreground: '9E880D' },
      { token: 'string', foreground: '067D17' },
      { token: 'string.escape', foreground: '0037A6' },
      { token: 'variable.interpolation', foreground: '871094' },
      { token: 'delimiter.interpolation', foreground: '0037A6' },
      { token: 'number', foreground: '1750EB' },
      { token: 'comment', foreground: '8C8C8C', fontStyle: 'italic' },
      { token: 'comment.doc', foreground: '8C8C8C', fontStyle: 'italic' },
      { token: 'comment.doc.tag', foreground: '8C8C8C', fontStyle: 'italic bold' },
      { token: 'type.identifier', foreground: '000000' },
      { token: 'tag', foreground: '0033B3' },
      { token: 'attribute.name', foreground: '174AD4' },
      { token: 'attribute.value', foreground: '067D17' },
      { token: 'property', foreground: '871094' },
      { token: 'property.static', foreground: '871094', fontStyle: 'italic' },
      { token: 'property.readonly.static', foreground: '871094', fontStyle: 'italic' },
      { token: 'property.declaration.static', foreground: '871094', fontStyle: 'italic' },
      { token: 'property.declaration.static.readonly', foreground: '871094', fontStyle: 'italic' },
      { token: 'enumMember', foreground: '871094', fontStyle: 'italic' },
      { token: 'method.declaration', foreground: '00627A' },
      { token: 'method.static', fontStyle: 'italic' },
      { token: 'typeParameter', foreground: '007E8A' },
      { token: 'recordComponent', foreground: '871094' },
      { token: 'variable.readonly.static', foreground: '871094', fontStyle: 'italic' },
    ],
    colors: {
      'editor.background': '#FFFFFF',
      'diffEditor.insertedLineBackground': '#3d7f3d1a', 'diffEditor.insertedTextBackground': '#3d7f3d38',
      'diffEditor.removedLineBackground': '#c0392b14', 'diffEditor.removedTextBackground': '#c0392b2e',
      'diffEditorGutter.insertedLineBackground': '#3d7f3d33', 'diffEditorGutter.removedLineBackground': '#c0392b29',
      'diffEditorOverview.insertedForeground': '#3d7f3d99', 'diffEditorOverview.removedForeground': '#c0392b99',
      'diffEditor.diagonalFill': '#00000010',
      'editor.lineHighlightBackground': '#F5F8FE',
      'editorLineNumber.foreground': '#AEB3C2',
      'editor.selectionBackground': '#A6D2FF',
      'editorIndentGuide.background1': '#EBECF0',
    },
  });
}
