// Settings (⚙ in the toolbar): kept on the server (~/.config/java-web-ide/settings.json), for
// every IDE of this user: the language server – which one, and its options – and the builds.
// On top: the IDE itself, its version and updates (self-update.js).

import { api } from './api.js';
import { h, toast } from './util.js';
import { repoLink } from './self-update.js';

// where Settings › cafebabe › Install clones it from (the link until there is a checkout)
const CAFEBABE_REPO = { url: 'https://github.com/pnirvana/nvim-cafebabe', label: 'github.com/pnirvana/nvim-cafebabe' };

const SERVERS = [
  ['auto', 'Automatic', 'cafebabe when it is set up (it also does Groovy), else jdtls'],
  ['cafebabe', 'cafebabe', 'Java, Groovy and Spock, pom.xml, Spring’s application files; Lombok built in'],
  ['jdtls', 'jdtls', 'Eclipse JDT Language Server: Java (Groovy gets the built-in index)'],
  ['off', 'Off', 'only the built-in index'],
];
const SEVERITY = [['error', 'error'], ['warning', 'warning'], ['info', 'info (default)'], ['hint', 'hint'], ['off', 'off']];

export class Settings {
  constructor(ide) {
    this.ide = ide;
    this.view = null;
    this.log = [];
    ide.socket.on('cafebabeInstall', (m) => {
      if (m.line) { this.log.push(m.line); if (this.log.length > 400) this.log.splice(0, 100); this.drawLog(); }
      if (m.done) {
        toast(m.ok ? 'cafebabe is built' : `cafebabe: ${m.error}`, m.ok ? 'info' : 'error', 8000);
        if (this.isOpen()) this.reload();
      }
    });
    ide.lsp.on('status', () => this.isOpen() && this.drawRunning());
  }
  isOpen() { return this.ide.dialogs.isOpen && this.el?.isConnected; }

  async open() {
    this.ide.version.load();
    try { this.view = await api.get('/api/settings'); } catch (e) { return toast(e.message, 'error'); }
    this.draft = structuredClone(this.view.settings);
    this.log = this.view.install?.log || [];
    this.el = h('div', { class: 'dialog settings' });
    this.ide.dialogs.open(this.el);
    this.el.addEventListener('keydown', (e) => { if (e.key === 'Escape') this.ide.dialogs.close(); if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) this.save(); e.stopPropagation(); });
    this.draw();
  }
  async reload() {
    try { this.view = await api.get('/api/settings'); } catch { return; }
    this.draw();
  }

  draw() {
    const v = this.view;
    const d = this.draft.lsp;
    const c = d.cafebabe;
    const cafe = v.found.cafebabe;
    const jd = v.found.jdtls;
    const b = (this.draft.build ||= { maven: '', javaHome: '', args: '', gradle: '', gradleArgs: '' });
    const mvn = v.found.maven;
    const gr = v.found.gradle;
    const field = (label, input, hint) => h('div', { class: 'st-row' }, h('label', {}, label), h('div', { class: 'st-ctl' }, input, hint ? h('div', { class: 'st-hint' }, hint) : null));
    const text = (obj, key, placeholder) => {
      const i = h('input', { value: obj[key] || '', placeholder, spellcheck: 'false' });
      i.addEventListener('input', () => { obj[key] = i.value; });
      return i;
    };
    const check = (obj, key, label) => {
      const i = h('input', { type: 'checkbox', checked: !!obj[key] });
      i.addEventListener('change', () => { obj[key] = i.checked; });
      return h('label', { class: 'st-check' }, i, ' ', label);
    };
    const ok = (yes, msg) => h('span', { class: 'st-found ' + (yes ? 'ok' : 'bad') }, yes ? '✓ ' : '✗ ', msg);

    const servers = h('div', { class: 'st-servers' }, ...SERVERS.map(([id, label, hint]) => {
      const r = h('input', { type: 'radio', name: 'st-server', value: id, checked: d.server === id });
      r.addEventListener('change', () => { d.server = id; });
      return h('label', { class: 'st-server' }, r, h('b', {}, label), h('span', { class: 'st-hint' }, hint));
    }));

    const building = cafe.installing || v.install?.running;
    // nothing there yet: Install (clone and build); a checkout without dist/: Build; built: Update
    const action = cafe.built ? 'Update and build' : /^not found/.test(cafe.problem || '') ? 'Install' : 'Build';
    const cafeState = cafe.ok
      ? ok(true, `${cafe.dir}${cafe.version ? ' · ' + cafe.version : ''} · Java ${cafe.java?.version}`)
      : ok(false, cafe.problem || 'not set up');
    this.logEl = h('pre', { class: 'st-log', hidden: !this.log.length });

    const severity = h('select', {}, ...SEVERITY.map(([id, label]) => h('option', { value: id, selected: c.groovyUnresolved === id }, label)));
    severity.addEventListener('change', () => { c.groovyUnresolved = severity.value; });

    this.runningEl = h('div', { class: 'st-running' });
    this.el.replaceChildren(
      h('div', { class: 'dlg-head' }, h('span', { class: 'title' }, 'Settings'), h('span', { class: 'spacer' }), h('button', { class: 'x', title: 'Close (esc)', onclick: () => this.ide.dialogs.close() }, '×')),
      h('div', { class: 'dlg-body st-body' },
        this.ide.version.section(),
        h('div', { class: 'st-section' }, 'Keymap'),
        h('div', { class: 'st-row st-keymap' },
          h('span', {}, `${this.ide.keys.presets().find((p) => p.id === this.ide.keys.config.preset)?.label || ''}${Object.keys(this.ide.keys.config.keys).length ? ` · ${Object.keys(this.ide.keys.config.keys).length} key(s) changed` : ''}`),
          h('button', { class: 'secondary', onclick: () => this.ide.dialogs.keymap() }, 'Keymap…')),
        h('div', { class: 'st-section' }, 'Language server'),
        this.runningEl,
        servers,
        h('div', { class: 'st-section' }, 'cafebabe', repoLink(cafe.remote, CAFEBABE_REPO)),
        h('div', { class: 'st-row' }, h('label', {}, 'Found'), h('div', { class: 'st-ctl' }, cafeState,
          h('div', { class: 'st-btns' }, h('button', { class: 'secondary', disabled: building, title: `git clone or pull, then build it with Maven (into ${c.dir || cafe.installDir}); needs Java 21+`, onclick: () => this.install() }, building ? 'Building…' : action)),
          this.logEl)),
        field('Folder', text(c, 'dir', cafe.installDir), 'its checkout (bin/cafebabe-lsp, dist/); empty: $CAFEBABE_HOME, else the folder Install uses'),
        field('Java to run it', text(c, 'javaHome', cafe.java?.home ? `${cafe.java.home} (Java ${cafe.java.version})` : 'JAVA_HOME'), 'a JDK 21 or newer; your projects may use older Java'),
        field('JVM options', text(c, 'jvmOpts', '-Xmx2g')),
        field('Maven profiles', text(c, 'profiles', 'e.g. dev, !integration'), 'comma separated; !name turns one off'),
        field('Checks', h('div', {}, check(c, 'spring', 'Spring diagnostics (missing beans, unknown properties)'), check(c, 'inspect', 'Inspections (IntelliJ-style)'))),
        field('Groovy: dynamic names', severity, 'how names that Groovy resolves only at run time are marked'),
        h('div', { class: 'st-section' }, 'jdtls'),
        h('div', { class: 'st-row' }, h('label', {}, 'Found'), h('div', { class: 'st-ctl' }, jd.ok ? ok(true, `${jd.cmd} (${jd.via})`) : ok(false, jd.problem))),
        field('jdtls', text(d.jdtls, 'path', 'its folder or command; empty: JDTLS_HOME, the PATH'), 'Lombok: the newest lombok jar of ~/.m2 or Gradle’s cache, or $LOMBOK_JAR'),
        h('div', { class: 'st-section' }, 'Build (Maven)'),
        h('div', { class: 'st-row' }, h('label', {}, 'Found'), h('div', { class: 'st-ctl' }, mvn?.ok ? ok(true, `${mvn.version} · ${mvn.via}`) : ok(false, mvn?.problem || 'not looked for'))),
        field('Maven', text(b, 'maven', 'empty: the project’s mvnw, mvn on the PATH, a Maven in ~/.m2/wrapper'), 'a Maven folder or its mvn program'),
        field('Java for Maven', text(b, 'javaHome', 'JAVA_HOME'), 'the JDK your project builds with (its Java version, not necessarily the newest)'),
        field('Arguments', text(b, 'args', 'e.g. -o -Pdev -s ~/.m2/work.xml'), 'added to every Maven run (compile and tests)'),
        h('div', { class: 'st-section' }, 'Build (Gradle)'),
        h('div', { class: 'st-row' }, h('label', {}, 'Found'), h('div', { class: 'st-ctl' }, gr?.ok ? ok(true, `${gr.version} · ${gr.via}`) : ok(false, gr?.problem || 'not looked for'))),
        field('Gradle', text(b, 'gradle', 'empty: the build’s gradlew, gradle on the PATH, a Gradle in ~/.gradle/wrapper'), 'a Gradle folder or its gradle program'),
        field('Arguments', text(b, 'gradleArgs', 'e.g. --offline -Penv=dev'), 'added to every Gradle run (compile, tests, tasks); Java: as for Maven')),
      h('div', { class: 'dlg-foot' }, h('span', { title: v.file }, 'Saved for every IDE of yours. Changing the language server restarts it; Maven and Gradle use theirs from their next run.'), h('span', { class: 'spacer' }),
        h('button', { class: 'secondary', onclick: () => this.ide.dialogs.close() }, 'Cancel'),
        h('button', { class: 'primary', onclick: () => this.save() }, 'Save')));
    this.drawRunning();
    this.drawLog();
  }
  drawRunning() {
    if (!this.runningEl) return;
    const st = this.ide.lsp.status || {};
    const name = st.server ? `${st.title}${st.version ? ' · ' + st.version : ''}` : 'none';
    this.runningEl.replaceChildren(
      h('span', { class: `st-dot ${st.state || ''}` }, '●'), ' Running: ', h('b', {}, name), ` · ${st.state || '?'}`,
      st.message ? h('span', { class: 'st-hint' }, ` – ${st.message}`) : null,
      st.why ? h('div', { class: 'st-hint' }, `Why: ${st.why}`) : null);
  }
  drawLog() {
    if (!this.logEl) return;
    this.logEl.hidden = !this.log.length;
    this.logEl.textContent = this.log.slice(-60).join('\n');
    this.logEl.scrollTop = this.logEl.scrollHeight;
  }
  async install() {
    // the folder typed but not saved yet: save first, it is where it goes
    if (JSON.stringify(this.draft.lsp.cafebabe) !== JSON.stringify(this.view.settings.lsp.cafebabe)) {
      try { this.view = await api.put('/api/settings', { settings: this.draft }); } catch (e) { return toast(e.message, 'error'); }
    }
    this.log = [];
    try { this.view = await api.post('/api/settings/cafebabe/install'); } catch (e) { return toast(e.message, 'error'); }
    this.draw();
  }
  async save() {
    const changed = JSON.stringify(this.draft.lsp) !== JSON.stringify(this.view.settings.lsp);
    try { this.view = await api.put('/api/settings', { settings: this.draft }); } catch (e) { return toast(e.message, 'error'); }
    toast(changed ? 'Saved: the language server starts again' : 'Saved');
    this.ide.dialogs.close();
  }
}
