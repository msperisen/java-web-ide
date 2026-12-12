// Inside atf-web the IDE follows atf-web's theme (Settings › Yours › Theme): its palette (the
// page's CSS variables, Catppuccin's roles: base, mantle, text, red, green, …) becomes the
// IDE's colours (its CSS variables) and a Monaco theme 'atf' (editor, syntax, diff), again
// whenever atf-web's theme changes. Standalone, the IDE keeps its own dark / light themes.

const monaco = window.monaco;

// any CSS colour → [r, g, b, a]
const probe = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
function rgba(color) {
  probe.clearRect(0, 0, 1, 1);
  probe.fillStyle = '#000';
  probe.fillStyle = color;
  probe.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = probe.getImageData(0, 0, 1, 1).data;
  return [r, g, b, a / 255];
}
const hex2 = (n) => Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, '0');
const hex = (c) => { const [r, g, b] = rgba(c); return `#${hex2(r)}${hex2(g)}${hex2(b)}`; };
/** `c` at `alpha` (0..1), for Monaco: #rrggbbaa. */
const alpha = (c, a) => hex(c) + hex2(a * 255);
/** `a` mixed into `b`: `p` of a. */
function mix(a, b, p) {
  const x = rgba(a), y = rgba(b);
  return `#${hex2(x[0] * p + y[0] * (1 - p))}${hex2(x[1] * p + y[1] * (1 - p))}${hex2(x[2] * p + y[2] * (1 - p))}`;
}
const bare = (c) => hex(c).slice(1);

/** The diff's colours: a tint of the background, the changed text a little more (calm in dark themes). */
export function diffColors(green, red, dark) {
  return {
    'diffEditor.insertedLineBackground': alpha(green, dark ? 0.10 : 0.12),
    'diffEditor.insertedTextBackground': alpha(green, dark ? 0.20 : 0.22),
    'diffEditor.removedLineBackground': alpha(red, dark ? 0.08 : 0.10),
    'diffEditor.removedTextBackground': alpha(red, dark ? 0.18 : 0.20),
    'diffEditorGutter.insertedLineBackground': alpha(green, dark ? 0.18 : 0.20),
    'diffEditorGutter.removedLineBackground': alpha(red, dark ? 0.16 : 0.18),
    'diffEditorOverview.insertedForeground': alpha(green, 0.6),
    'diffEditorOverview.removedForeground': alpha(red, 0.6),
    'diffEditor.diagonalFill': dark ? '#ffffff12' : '#00000010',
  };
}

/** atf-web's theme ({dark, vars}) on the IDE: its CSS variables, and Monaco's theme 'atf'. */
export function applyHostTheme(t) {
  const v = t?.vars || {};
  if (!v.base || !v.text) return false;
  const dark = t.dark !== false;
  const c = (k, d) => v[k] || d;
  const base = c('base'), mantle = c('mantle', base), crust = c('crust', mantle), text = c('text');
  const s0 = c('surface0', mantle), s1 = c('surface1', s0), s2 = c('surface2', s1);
  const o0 = c('overlay0', s2), o1 = c('overlay1', o0), o2 = c('overlay2', o1), sub0 = c('subtext0', o2);
  const red = c('red', '#e06c75'), green = c('green', '#98c379'), yellow = c('yellow', '#e5c07b'), blue = c('blue', '#61afef');
  const peach = c('peach', yellow), mauve = c('mauve', blue), teal = c('teal', green), pink = c('pink', mauve), lavender = c('lavender', blue), sky = c('sky', teal), maroon = c('maroon', red);
  const accent = c('accent', mauve);

  // the IDE's own variables (public/css/app.css)
  const css = {
    '--bg': mantle, '--bg-editor': base, '--bg-panel': mantle, '--bg-hover': s0,
    '--bg-sel': mix(accent, base, 0.30), '--bg-sel-inactive': s0, '--bg-input': dark ? crust : base,
    '--bg-tab-active': base, '--border': crust, '--border-soft': s0,
    '--fg': text, '--fg-muted': sub0, '--fg-dim': o1, '--accent': accent, '--accent-fg': dark ? crust : base,
    '--match-bg': alpha(yellow, 0.25), '--match-fg': yellow,
    '--folder': o2, '--src': blue, '--test': green, '--res': peach, '--excluded': maroon,
    '--err': red, '--warn': yellow, '--info': blue,
    '--get': green, '--post': peach, '--put': blue, '--delete': red, '--patch': mauve, '--any': o1,
    '--git-modified': blue, '--git-added': green, '--git-untracked': red, '--git-deleted': o1,
    '--git-renamed': blue, '--git-conflict': red, '--git-add': green, '--git-del': red,
  };
  const root = document.documentElement;
  root.dataset.theme = dark ? 'dark' : 'light';
  for (const [k, val] of Object.entries(css)) root.style.setProperty(k, val);
  root.style.colorScheme = dark ? 'dark' : 'light';

  // the editor: Catppuccin's syntax roles (keywords mauve, strings green, numbers peach, …)
  monaco.editor.defineTheme('atf', {
    base: dark ? 'vs-dark' : 'vs', inherit: true, semanticHighlighting: true,
    rules: [
      { token: '', foreground: bare(text) },
      { token: 'keyword', foreground: bare(mauve) },
      { token: 'type.identifier', foreground: bare(yellow) },
      { token: 'identifier', foreground: bare(text) },
      { token: 'annotation', foreground: bare(peach) },
      { token: 'string', foreground: bare(green) },
      { token: 'string.escape', foreground: bare(pink) },
      { token: 'string.regexp', foreground: bare(pink) },
      { token: 'variable.interpolation', foreground: bare(pink) },
      { token: 'delimiter.interpolation', foreground: bare(mauve) },
      { token: 'number', foreground: bare(peach) },
      { token: 'comment', foreground: bare(o1), fontStyle: 'italic' },
      { token: 'comment.doc', foreground: bare(o2), fontStyle: 'italic' },
      { token: 'comment.doc.tag', foreground: bare(teal), fontStyle: 'italic bold' },
      { token: 'delimiter', foreground: bare(o2) },
      { token: 'operator', foreground: bare(sky) },
      { token: 'tag', foreground: bare(blue) },
      { token: 'attribute.name', foreground: bare(yellow) },
      { token: 'attribute.value', foreground: bare(green) },
      { token: 'key', foreground: bare(blue) },
      { token: 'type.yaml', foreground: bare(mauve) },
      // semantic tokens (jdtls)
      { token: 'class', foreground: bare(yellow) },
      { token: 'interface', foreground: bare(yellow), fontStyle: 'italic' },
      { token: 'enum', foreground: bare(yellow) },
      { token: 'type', foreground: bare(yellow) },
      { token: 'property', foreground: bare(lavender) },
      { token: 'property.static', foreground: bare(lavender), fontStyle: 'italic' },
      { token: 'property.readonly.static', foreground: bare(peach), fontStyle: 'italic' },
      { token: 'property.declaration.static', foreground: bare(lavender), fontStyle: 'italic' },
      { token: 'property.declaration.static.readonly', foreground: bare(peach), fontStyle: 'italic' },
      { token: 'variable.readonly.static', foreground: bare(peach), fontStyle: 'italic' },
      { token: 'enumMember', foreground: bare(teal), fontStyle: 'italic' },
      { token: 'method', foreground: bare(blue) },
      { token: 'method.declaration', foreground: bare(blue) },
      { token: 'method.static', foreground: bare(blue), fontStyle: 'italic' },
      { token: 'function.declaration', foreground: bare(blue) },
      { token: 'annotationMember', foreground: bare(text) },
      { token: 'typeParameter', foreground: bare(maroon) },
      { token: 'parameter', foreground: bare(maroon) },
      { token: 'recordComponent', foreground: bare(lavender) },
      { token: 'namespace', foreground: bare(text) },
    ],
    colors: {
      'editor.background': hex(base),
      'editor.foreground': hex(text),
      'editorLineNumber.foreground': hex(o0),
      'editorLineNumber.activeForeground': hex(sub0),
      'editor.lineHighlightBackground': alpha(s0, dark ? 0.55 : 0.6),
      'editor.lineHighlightBorder': '#00000000',
      'editor.selectionBackground': alpha(accent, dark ? 0.30 : 0.25),
      'editor.inactiveSelectionBackground': alpha(accent, 0.15),
      'editor.wordHighlightBackground': alpha(s2, 0.45),
      'editor.wordHighlightStrongBackground': alpha(peach, 0.20),
      'editor.findMatchBackground': alpha(yellow, 0.35),
      'editor.findMatchHighlightBackground': alpha(yellow, 0.18),
      'editorCursor.foreground': hex(c('rosewater', text)),
      'editorIndentGuide.background1': hex(s0),
      'editorIndentGuide.activeBackground1': hex(s1),
      'editorWhitespace.foreground': alpha(o0, 0.5),
      'editorGutter.background': hex(base),
      'editorWidget.background': hex(mantle),
      'editorWidget.border': hex(s0),
      'editorHoverWidget.background': hex(mantle),
      'editorHoverWidget.border': hex(s0),
      'editorSuggestWidget.background': hex(mantle),
      'editorSuggestWidget.border': hex(s0),
      'editorSuggestWidget.selectedBackground': alpha(accent, 0.25),
      'list.hoverBackground': hex(s0),
      'input.background': hex(dark ? crust : base),
      'scrollbarSlider.background': alpha(o0, 0.3),
      'scrollbarSlider.hoverBackground': alpha(o0, 0.45),
      'editorBracketMatch.background': alpha(s2, 0.4),
      'editorBracketMatch.border': '#00000000',
      'editorError.foreground': hex(red),
      'editorWarning.foreground': hex(yellow),
      'editorInfo.foreground': hex(blue),
      'editorOverviewRuler.border': '#00000000',
      ...diffColors(green, red, dark),
    },
  });
  monaco.editor.setTheme('atf');
  return true;
}
