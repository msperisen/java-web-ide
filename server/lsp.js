// Bridge between browser clients (WebSocket) and one language server process (stdio, LSP
// framing): the Eclipse JDT Language Server (jdtls, Java), or cafebabe (Java, Groovy and Spock,
// pom.xml, Spring's application files; github.com/pnirvana/nvim-cafebabe). Which one: the
// settings (server/settings.js; auto: cafebabe when it is set up, else jdtls).
//
// * The server process is started lazily and owned by this bridge, so it
//   survives page reloads (jdtls start-up / import is slow).
// * `initialize` is performed here; clients receive the server capabilities.
// * Request ids from clients are remapped so several tabs can share jdtls.
// * Requests *from* jdtls (workspace/configuration, registerCapability, ...)
//   are answered here.
// * Document open/close is reference counted per URI.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';
import { DEFAULTS, installDir } from './settings.js';

/** jdtls: the setting (a jdtls folder, or a command), else JDTLS_CMD, JDTLS_HOME, the PATH. */
export function findJdtls(setting = '') {
  if (setting) {
    const p = setting.replace(/^~(?=$|\/)/, os.homedir());
    let st = null;
    try { st = fs.statSync(p); } catch { /* none */ }
    if (st?.isFile()) return { cmd: p, args: [], via: 'settings' };
    if (!st?.isDirectory()) return null;
    const found = jdtlsHome(p);
    return found && { ...found, via: 'settings' };
  }
  if (process.env.JDTLS_CMD) return { cmd: process.env.JDTLS_CMD, args: [], via: 'JDTLS_CMD' };
  const fromHome = process.env.JDTLS_HOME && jdtlsHome(process.env.JDTLS_HOME);
  if (fromHome) return fromHome;
  const which = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['jdtls']);
  if (which.status === 0) {
    const p = which.stdout.toString().split('\n')[0].trim();
    if (p) return { cmd: p, args: [], via: 'PATH' };
  }
  return null;
}
/** A jdtls folder (its plugins/ and config_*): its java command line. */
function jdtlsHome(home) {
  if (!home || !fs.existsSync(home)) return null;
  const plugins = path.join(home, 'plugins');
  const launcher = fs.existsSync(plugins) && fs.readdirSync(plugins).find((f) => /^org\.eclipse\.equinox\.launcher_.*\.jar$/.test(f));
  if (!launcher) return null;
  const cfg = process.platform === 'darwin' ? (process.arch === 'arm64' ? 'config_mac_arm' : 'config_mac') : process.platform === 'win32' ? 'config_win' : (process.arch === 'arm64' ? 'config_linux_arm' : 'config_linux');
  const java = process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', 'java') : 'java';
  return {
    cmd: java,
    args: [
      '-Declipse.application=org.eclipse.jdt.ls.core.id1', '-Dosgi.bundles.defaultStartLevel=4',
      '-Declipse.product=org.eclipse.jdt.ls.core.product', '-Dlog.level=ALL', '-Xmx2G',
      '--add-modules=ALL-SYSTEM', '--add-opens', 'java.base/java.util=ALL-UNNAMED', '--add-opens', 'java.base/java.lang=ALL-UNNAMED',
      '-jar', path.join(plugins, launcher), '-configuration', path.join(home, cfg),
    ],
    via: 'JDTLS_HOME',
  };
}

// ------------------------------------------------------------------ cafebabe
/** The Java that runs cafebabe: the setting, CAFEBABE_JAVA_HOME, JAVA_HOME, else `java` on the PATH (as its script). */
const javaCache = new Map();
export function javaFor(home = '') {
  const homes = [home, process.env.CAFEBABE_JAVA_HOME, process.env.JAVA_HOME].filter(Boolean).map((h) => h.replace(/^~(?=$|\/)/, os.homedir()));
  const bin = homes.map((h) => path.join(h, 'bin', process.platform === 'win32' ? 'java.exe' : 'java')).find((b) => fs.existsSync(b)) || 'java';
  if (!javaCache.has(bin)) {
    const r = spawnSync(bin, ['-XshowSettings:properties', '-version'], { encoding: 'utf8', timeout: 15000 });
    const out = `${r.stderr || ''}${r.stdout || ''}`;
    const spec = /java\.specification\.version = (\S+)/.exec(out)?.[1] || null;
    const javaHome = /java\.home = (.+)/.exec(out)?.[1]?.trim() || null;
    const major = spec ? Number(spec.startsWith('1.') ? spec.split('.')[1] : spec) : 0;
    javaCache.set(bin, { bin, home: javaHome, version: spec, ok: major >= 21 });
  }
  return javaCache.get(bin);
}
/** cafebabe's checkout (bin/cafebabe-lsp, dist/server.jar): the setting, CAFEBABE_HOME, else where Settings › Install puts it. */
export function findCafebabe(cfg = DEFAULTS.lsp.cafebabe) {
  const dir = (cfg.dir || process.env.CAFEBABE_HOME || installDir()).replace(/^~(?=$|\/)/, os.homedir());
  const via = cfg.dir ? 'settings' : process.env.CAFEBABE_HOME ? 'CAFEBABE_HOME' : 'installed';
  const script = path.join(dir, 'bin', process.platform === 'win32' ? 'cafebabe-lsp.cmd' : 'cafebabe-lsp');
  const base = { dir, via, installed: via === 'installed' };
  if (!fs.existsSync(script)) return { ...base, ok: false, problem: fs.existsSync(dir) ? `no bin/cafebabe-lsp in ${dir}` : `not found (${dir})` };
  if (!fs.existsSync(path.join(dir, 'dist', 'server.jar'))) return { ...base, ok: false, built: false, problem: `not built yet: ${dir}/dist is missing (Settings › Build)` };
  const java = javaFor(cfg.javaHome);
  if (!java.ok) return { ...base, ok: false, built: true, java, problem: `needs Java 21 or newer to run, found ${java.version || 'none'} (${java.bin})` };
  let version = null;
  try { version = spawnSync('git', ['-C', dir, 'log', '-1', '--format=%h %cs'], { encoding: 'utf8', timeout: 5000 }).stdout.trim() || null; } catch { /* not a checkout */ }
  return { ...base, ok: true, built: true, java, version, cmd: script };
}
/** Its settings (initializationOptions): only what differs from cafebabe's own defaults. */
export function cafebabeOptions(cfg = DEFAULTS.lsp.cafebabe) {
  const o = {};
  const profiles = (cfg.profiles || '').split(/[,\s]+/).filter(Boolean);
  if (profiles.length) o.profiles = profiles;
  if (cfg.spring === false) o.spring = 'off';
  if (cfg.inspect === false) o.inspect = false;
  if (cfg.groovyUnresolved && cfg.groovyUnresolved !== 'info') o.groovyUnresolved = cfg.groovyUnresolved;
  const java = javaFor(cfg.javaHome);
  if (cfg.javaHome && java.home) o.jdk = java.home;
  return o;
}

/** Which server runs, from the settings: { kind, launcher, why } or { kind: null, why }. */
export const SERVER_INFO = {
  jdtls: { title: 'Eclipse JDT Language Server', short: 'jdtls', languages: ['java'] },
  cafebabe: { title: 'cafebabe', short: 'cafebabe', languages: ['java', 'groovy', 'pom', 'spring'] },
};
export function pickServer(lspSettings = DEFAULTS.lsp) {
  const want = lspSettings.server || 'auto';
  if (want === 'off') return { kind: null, why: 'Turned off in Settings' };
  const cafe = want === 'jdtls' ? null : findCafebabe(lspSettings.cafebabe);
  if (cafe?.ok) return { kind: 'cafebabe', launcher: { cmd: cafe.cmd, args: [], via: cafe.via }, cafebabe: cafe, why: want === 'auto' ? 'auto: cafebabe is set up' : 'chosen in Settings' };
  if (want === 'cafebabe') return { kind: null, cafebabe: cafe, why: `cafebabe: ${cafe.problem}` };
  const jd = findJdtls(lspSettings.jdtls?.path);
  if (jd) return { kind: 'jdtls', launcher: jd, cafebabe: cafe, why: want === 'auto' ? `auto: ${cafe?.problem ? 'cafebabe ' + cafe.problem : 'jdtls'}` : 'chosen in Settings' };
  return { kind: null, cafebabe: cafe, why: lspSettings.jdtls?.path ? `jdtls not found at ${lspSettings.jdtls.path}` : 'jdtls not found (install with: brew install jdtls, or set JDTLS_HOME), and cafebabe is not set up (Settings)' };
}

/** Clone or update cafebabe and build it (Settings › Install / Build). */
let installing = null;
export function installCafebabe({ dir = installDir(), javaHome = '', onLine = () => {} } = {}) {
  if (installing) return installing;
  const run = (cmd, args, opts) => new Promise((resolve, reject) => {
    onLine(`$ ${cmd} ${args.join(' ')}`);
    const p = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
    const each = (d) => String(d).split('\n').filter((l) => l.trim()).forEach((l) => onLine(l));
    p.stdout.on('data', each);
    p.stderr.on('data', each);
    p.on('error', reject);
    p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${path.basename(cmd)} ended with ${code}`))));
  });
  installing = (async () => {
    const java = javaFor(javaHome);
    if (!java.ok) throw new Error(`building cafebabe needs Java 21 or newer, found ${java.version || 'none'} (${java.bin})`);
    if (!fs.existsSync(path.join(dir, '.git'))) {
      if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw new Error(`${dir} exists and is not a git checkout`);
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      await run('git', ['clone', '--depth', '1', 'https://github.com/pnirvana/nvim-cafebabe.git', dir], {});
    } else await run('git', ['-C', dir, 'pull', '--ff-only'], {});
    const env = { ...process.env, ...(java.home ? { JAVA_HOME: java.home } : {}) };
    await run(path.join(dir, 'jvm', process.platform === 'win32' ? 'mvnw.cmd' : 'mvnw'), ['-q', '-Dmaven.test.skip=true', 'package'], { cwd: path.join(dir, 'jvm'), env });
    onLine('built');
  })().finally(() => { installing = null; });
  return installing;
}

/**
 * Lombok for jdtls: jdtls knows what Lombok generates (getters, builders, `log`, …) only with
 * Lombok's jar as a Java agent, as VS Code's Java extension starts it. LOMBOK_JAR picks the jar
 * (`off`: none); otherwise the newest one in the local Maven repository or Gradle's cache (where
 * any build of a Lombok project puts it).
 */
const vparts = (v) => v.split(/[.-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : -1));
const vcmp = (a, b) => { const x = vparts(a), y = vparts(b); for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] ?? 0) - (y[i] ?? 0); if (d) return d; } return 0; };
export function findLombok() {
  const env = process.env.LOMBOK_JAR;
  if (env === 'off' || env === '0') return null;
  if (env) return fs.existsSync(env) ? { jar: env, version: path.basename(env).replace(/^lombok-?|\.jar$/g, '') || '?', via: 'LOMBOK_JAR' } : null;
  const found = [];
  const m2 = path.join(process.env.MAVEN_REPO || path.join(os.homedir(), '.m2', 'repository'), 'org', 'projectlombok', 'lombok');
  const gradle = path.join(process.env.GRADLE_USER_HOME || path.join(os.homedir(), '.gradle'), 'caches', 'modules-2', 'files-2.1', 'org.projectlombok', 'lombok');
  const ls = (d) => { try { return fs.readdirSync(d); } catch { return []; } };
  for (const v of ls(m2)) { const jar = path.join(m2, v, `lombok-${v}.jar`); if (fs.existsSync(jar)) found.push({ jar, version: v, via: 'maven' }); }
  for (const v of ls(gradle)) for (const h of ls(path.join(gradle, v))) { const jar = path.join(gradle, v, h, `lombok-${v}.jar`); if (fs.existsSync(jar)) found.push({ jar, version: v, via: 'gradle' }); }
  // no snapshots or edge builds when a release is there
  const releases = found.filter((f) => /^\d+(\.\d+)*$/.test(f.version));
  const pick = (releases.length ? releases : found).sort((a, b) => vcmp(b.version, a.version))[0];
  return pick || null;
}
/** Whether the folder's build mentions Lombok (its own build files and one level below). */
function usesLombok(root) {
  const files = ['pom.xml', 'build.gradle', 'build.gradle.kts'];
  const dirs = [root];
  try { for (const d of fs.readdirSync(root, { withFileTypes: true })) if (d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules') dirs.push(path.join(root, d.name)); } catch { /* none */ }
  for (const d of dirs) for (const f of files) { try { if (fs.readFileSync(path.join(d, f), 'utf8').includes('lombok')) return true; } catch { /* none */ } }
  return false;
}

const CLIENT_CAPABILITIES = {
  workspace: {
    applyEdit: true,
    workspaceEdit: { documentChanges: true, resourceOperations: ['create', 'rename', 'delete'] },
    didChangeWatchedFiles: { dynamicRegistration: false },
    symbol: { dynamicRegistration: false },
    executeCommand: { dynamicRegistration: false },
    configuration: true,
    workspaceFolders: true,
  },
  textDocument: {
    synchronization: { dynamicRegistration: false, willSave: false, didSave: true },
    completion: {
      completionItem: {
        snippetSupport: true, commitCharactersSupport: true, documentationFormat: ['markdown', 'plaintext'],
        deprecatedSupport: true, preselectSupport: true, insertReplaceSupport: false,
        resolveSupport: { properties: ['documentation', 'detail', 'additionalTextEdits'] },
        labelDetailsSupport: true, tagSupport: { valueSet: [1] },
      },
      contextSupport: true,
    },
    hover: { contentFormat: ['markdown', 'plaintext'] },
    signatureHelp: { signatureInformation: { documentationFormat: ['markdown', 'plaintext'], parameterInformation: { labelOffsetSupport: true } } },
    definition: { linkSupport: false },
    typeDefinition: { linkSupport: false },
    implementation: { linkSupport: false },
    references: {},
    documentHighlight: {},
    documentSymbol: { hierarchicalDocumentSymbolSupport: true, symbolKind: { valueSet: Array.from({ length: 26 }, (_, i) => i + 1) } },
    codeAction: {
      codeActionLiteralSupport: { codeActionKind: { valueSet: ['', 'quickfix', 'refactor', 'refactor.extract', 'refactor.inline', 'refactor.rewrite', 'source', 'source.organizeImports'] } },
      resolveSupport: { properties: ['edit'] },
      dataSupport: true,
    },
    formatting: {}, rangeFormatting: {},
    rename: { prepareSupport: true },
    publishDiagnostics: { relatedInformation: true, tagSupport: { valueSet: [1, 2] } },
    callHierarchy: {},
    inlayHint: {},
    typeHierarchy: {},
    foldingRange: { lineFoldingOnly: true },
    semanticTokens: {
      requests: { full: { delta: false }, range: false },
      tokenTypes: ['namespace', 'type', 'class', 'enum', 'interface', 'struct', 'typeParameter', 'parameter', 'variable', 'property', 'enumMember', 'event', 'function', 'method', 'macro', 'keyword', 'modifier', 'comment', 'string', 'number', 'regexp', 'operator', 'decorator', 'annotation', 'annotationMember', 'record', 'recordComponent'],
      tokenModifiers: ['declaration', 'definition', 'readonly', 'static', 'deprecated', 'abstract', 'async', 'modification', 'documentation', 'defaultLibrary', 'public', 'private', 'protected', 'native', 'generic', 'typeArgument', 'importDeclaration', 'constructor'],
      formats: ['relative'],
    },
  },
  window: { workDoneProgress: true, showMessage: {} },
};

const JAVA_SETTINGS = {
  java: {
    home: null,
    import: { generatesMetadataFilesAtProjectRoot: false, maven: { enabled: true }, gradle: { enabled: true, wrapper: { enabled: true } }, exclusions: ['**/node_modules/**', '**/.metadata/**', '**/archetype-resources/**', '**/META-INF/maven/**'] },
    configuration: { updateBuildConfiguration: 'automatic' },
    maven: { downloadSources: true },
    eclipse: { downloadSources: true },
    referencesCodeLens: { enabled: false },
    implementationsCodeLens: { enabled: false },
    signatureHelp: { enabled: true, description: { enabled: true } },
    contentProvider: { preferred: 'fernflower' },
    completion: {
      enabled: true, guessMethodArguments: 'insertBestGuessedArguments', overwrite: false,
      favoriteStaticMembers: [
        'org.junit.jupiter.api.Assertions.*', 'org.mockito.Mockito.*', 'org.mockito.ArgumentMatchers.*',
        'org.assertj.core.api.Assertions.*', 'org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*',
        'org.springframework.test.web.servlet.result.MockMvcResultMatchers.*', 'java.util.Objects.requireNonNull',
      ],
      importOrder: ['java', 'javax', 'jakarta', 'org', 'com', ''],
    },
    sources: { organizeImports: { starThreshold: 99, staticStarThreshold: 99 } },
    format: { enabled: true },
    saveActions: { organizeImports: false },
    autobuild: { enabled: true },
    symbols: { includeSourceMethodDeclarations: true },
    inlayHints: { parameterNames: { enabled: 'literals' } },
  },
};

export class LspBridge extends EventEmitter {
  constructor({ root, log = console, settings = DEFAULTS }) {
    super();
    this.root = root;
    this.log = log;
    this.proc = null;
    this.state = 'stopped'; // stopped | starting | ready | error | unavailable
    this.message = '';
    this.capabilities = null;
    this.nextId = 1;
    this.pending = new Map();    // bridge id -> { client, clientId } | { resolve, reject }
    this.clients = new Set();
    this.openDocs = new Map();   // uri -> { count, version, clients:Set }
    this.diagnostics = new Map(); // uri -> diagnostics[]
    this.progress = new Map();
    this.settings = settings.lsp || DEFAULTS.lsp;
    const pick = pickServer(this.settings);
    this.kind = pick.kind; // 'jdtls' | 'cafebabe' | null
    this.why = pick.why;
    this.cafebabe = pick.cafebabe || null;
    this.launcher = pick.launcher || null;
    this.lombok = this.kind === 'jdtls' ? findLombok() : null;
    if (!this.launcher) { this.state = 'unavailable'; this.message = pick.why; }
  }

  get available() { return !!this.launcher; }
  get tag() { return `[${this.kind || 'lsp'}]`; }

  status() {
    const info = SERVER_INFO[this.kind] || null;
    return {
      state: this.state, message: this.message, server: this.kind, title: info?.title || null, languages: info?.languages || [], why: this.why,
      version: this.kind === 'cafebabe' ? this.cafebabe?.version || null : null, java: this.kind === 'cafebabe' ? this.cafebabe?.java?.version || null : null,
      launcher: this.launcher ? this.launcher.via : null, lombok: this.lombok ? this.lombok.version : null, lombokMissing: !!this.lombokMissing, progress: [...this.progress.values()],
    };
  }

  setStatus(state, message = '') {
    this.state = state;
    this.message = message;
    this.broadcast({ type: 'lspStatus', ...this.status() });
  }

  workspaceDataDir() {
    const hash = crypto.createHash('sha1').update(this.root).digest('hex').slice(0, 12);
    const dir = path.join(process.env.JAVA_IDE_CACHE || path.join(os.homedir(), '.cache', 'java-web-ide'), this.kind || 'jdtls', `${path.basename(this.root)}-${hash}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  async start() {
    if (!this.launcher || this.proc) return;
    const dataDir = this.workspaceDataDir();
    const cafe = this.kind === 'cafebabe';
    let args = cafe ? [...this.launcher.args] : [...this.launcher.args, '-data', dataDir];
    const env = { ...process.env };
    if (cafe) {
      // its own Java and JVM options (its script reads them); Lombok it brings itself
      const c = this.settings.cafebabe || {};
      if (c.javaHome) env.CAFEBABE_JAVA_HOME = c.javaHome.replace(/^~(?=$|\/)/, os.homedir());
      if (c.jvmOpts) env.CAFEBABE_JVM_OPTS = c.jvmOpts;
    }
    // Lombok as a Java agent: before -jar (a java command line), or through the jdtls script
    if (this.lombok) {
      const agent = `-javaagent:${this.lombok.jar}`;
      if (this.launcher.via === 'JDTLS_HOME') { const i = args.indexOf('-jar'); args.splice(i, 0, agent); }
      else if (this.launcher.via === 'PATH') args = [`--jvm-arg=${agent}`, ...args];
      else this.lombok = null; // JDTLS_CMD: its own command line
    }
    this.lombokMissing = !cafe && !this.lombok && usesLombok(this.root);
    if (this.lombokMissing) this.log.warn?.('[jdtls] the project uses Lombok, but no Lombok jar was found: build it once (mvn / gradle), or set LOMBOK_JAR');
    this.log.info?.(`${this.tag} starting: ${this.launcher.cmd} ${args.join(' ')}`);
    this.setStatus('starting', `Launching ${SERVER_INFO[this.kind].short}…`);
    const logFile = fs.createWriteStream(path.join(dataDir, 'bridge.log'), { flags: 'a' });
    const proc = spawn(this.launcher.cmd, args, { cwd: this.root, stdio: ['pipe', 'pipe', 'pipe'], env });
    this.proc = proc;
    let buf = Buffer.alloc(0);
    proc.stdout.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const headerEnd = buf.indexOf('\r\n\r\n');
        if (headerEnd < 0) break;
        const header = buf.subarray(0, headerEnd).toString('ascii');
        const m = /Content-Length:\s*(\d+)/i.exec(header);
        if (!m) { buf = buf.subarray(headerEnd + 4); continue; }
        const len = Number(m[1]);
        if (buf.length < headerEnd + 4 + len) break;
        const body = buf.subarray(headerEnd + 4, headerEnd + 4 + len).toString('utf8');
        buf = buf.subarray(headerEnd + 4 + len);
        let msg;
        try { msg = JSON.parse(body); } catch { continue; }
        this.onServerMessage(msg);
      }
    });
    proc.stderr.on('data', (d) => logFile.write(d));
    proc.on('error', (e) => { this.setStatus('error', e.message); this.proc = null; });
    proc.on('exit', (code, sig) => {
      this.log.warn?.(`${this.tag} exited code=${code} signal=${sig}`);
      this.proc = null;
      this.capabilities = null;
      this.openDocs.clear();
      for (const [, p] of this.pending) if (p.reject) p.reject(new Error(`${this.kind} exited`));
      this.pending.clear();
      if (this.state !== 'stopped') this.setStatus('error', `Language server exited (${code ?? sig})`);
      this.broadcast({ type: 'lspReset' });
    });

    const rootUri = pathToFileURL(this.root).href;
    try {
      const result = await this.request('initialize', {
        processId: process.pid,
        clientInfo: { name: 'java-web-ide', version: '0.1.0' },
        rootUri,
        rootPath: this.root,
        workspaceFolders: [{ uri: rootUri, name: path.basename(this.root) }],
        capabilities: CLIENT_CAPABILITIES,
        initializationOptions: cafe ? cafebabeOptions(this.settings.cafebabe) : {
          bundles: [],
          workspaceFolders: [rootUri],
          settings: JAVA_SETTINGS,
          extendedClientCapabilities: {
            classFileContentsSupport: true,
            progressReportProvider: false,
            overrideMethodsPromptSupport: false,
            advancedOrganizeImportsSupport: false,
            generateToStringPromptSupport: false,
            inferSelectionSupport: [],
            resolveAdditionalTextEditsSupport: true,
            actionableRuntimeNotificationSupport: false,
          },
        },
        trace: 'off',
      }, 180000);
      this.capabilities = result.capabilities;
      this.notifyServer('initialized', {});
      if (!cafe) this.notifyServer('workspace/didChangeConfiguration', { settings: JAVA_SETTINGS });
      // "ready" means the protocol is up; the project's import continues (jdtls: language/status,
      // cafebabe: cafebabe/project when it is done)
      if (this.state === 'starting') this.setStatus('starting', cafe ? 'Importing the Maven project…' : 'Importing projects…');
      this.broadcast({ type: 'lspCapabilities', capabilities: this.capabilities });
    } catch (e) {
      this.setStatus('error', 'initialize failed: ' + e.message);
    }
  }

  stop() {
    this.state = 'stopped';
    if (this.proc) {
      const p = this.proc;
      this.request('shutdown', null, 3000).catch(() => {}).finally(() => { try { this.writeServer({ jsonrpc: '2.0', method: 'exit' }); } catch { /* */ } setTimeout(() => p.kill(), 1500); });
    }
  }

  // ---------------------------------------------------------- transport
  writeServer(msg) {
    if (!this.proc) throw new Error('language server not running');
    const body = Buffer.from(JSON.stringify(msg), 'utf8');
    this.proc.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
    this.proc.stdin.write(body);
  }
  notifyServer(method, params) { this.writeServer({ jsonrpc: '2.0', method, params }); }
  request(method, params, timeout = 60000) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timed out`)); }, timeout);
      this.pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      try { this.writeServer({ jsonrpc: '2.0', id, method, params }); } catch (e) { this.pending.delete(id); clearTimeout(timer); reject(e); }
    });
  }

  broadcast(msg) { for (const c of this.clients) c.send(msg); }

  onServerMessage(msg) {
    // response
    if (msg.id !== undefined && msg.method === undefined) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (p.client) {
        p.client.send({ type: 'lsp', payload: { jsonrpc: '2.0', id: p.clientId, result: msg.result, error: msg.error } });
      } else if (msg.error) p.reject(Object.assign(new Error(msg.error.message), { code: msg.error.code }));
      else p.resolve(msg.result);
      return;
    }
    // request from server
    if (msg.id !== undefined && msg.method) {
      const reply = (result) => this.writeServer({ jsonrpc: '2.0', id: msg.id, result });
      switch (msg.method) {
        case 'workspace/configuration':
          if (this.kind !== 'jdtls') return reply((msg.params.items || []).map(() => null));
          return reply((msg.params.items || []).map((it) => {
            if (!it.section) return JAVA_SETTINGS;
            return it.section.split('.').reduce((o, k) => (o ? o[k] : undefined), JAVA_SETTINGS) ?? null;
          }));
        case 'client/registerCapability':
        case 'client/unregisterCapability':
        case 'window/workDoneProgress/create':
          return reply(null);
        case 'workspace/semanticTokens/refresh':
        case 'workspace/inlayHint/refresh':
        case 'workspace/codeLens/refresh':
        case 'workspace/diagnostic/refresh':
          // after an import: the pages ask again
          this.broadcast({ type: 'lspRefresh', what: msg.method.split('/')[1] });
          return reply(null);
        case 'workspace/applyEdit': {
          // forward to the most recent client; it applies the edit to its models
          const client = [...this.clients].pop();
          if (!client) return reply({ applied: false });
          const cid = `srv-${msg.id}`;
          client.pendingServerRequests.set(cid, (result) => reply(result));
          return client.send({ type: 'lsp', payload: { jsonrpc: '2.0', id: cid, method: msg.method, params: msg.params } });
        }
        case 'window/showMessageRequest':
          this.broadcast({ type: 'lspMessage', level: msg.params.type, message: msg.params.message });
          return reply(null);
        default:
          return this.writeServer({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Unhandled: ${msg.method}` } });
      }
    }
    // notification
    switch (msg.method) {
      case 'language/status': {
        const { type, message } = msg.params || {};
        if (type === 'Started' || type === 'ServiceReady') this.setStatus('ready', message || 'Ready');
        else if (type === 'Error') this.setStatus('error', message);
        else if (this.state !== 'ready') this.setStatus('starting', message || type);
        return;
      }
      case 'cafebabe/project': {
        // the Maven import is done (after the start, and after each new import)
        const p = msg.params || {};
        this.project = p;
        const n = p.modules?.length || 0;
        if (p.error) this.setStatus('ready', `Maven import failed: ${String(p.error).split('\n')[0]}`);
        else this.setStatus('ready', p.maven === false ? 'Ready (no Maven project: loose files)' : `Ready · ${n} module${n === 1 ? '' : 's'} · JDK ${p.jdk?.version || '?'}`);
        break;
      }
      case 'cafebabe/status': {
        const text = msg.params?.text || '';
        if (this.state === 'starting') this.setStatus('starting', text || this.message);
        else this.broadcast({ type: 'lspActivity', text });
        return;
      }
      case 'textDocument/publishDiagnostics':
        this.diagnostics.set(msg.params.uri, msg.params.diagnostics);
        break;
      case '$/progress': {
        const { token, value } = msg.params;
        if (value.kind === 'end') this.progress.delete(token);
        else this.progress.set(token, { token, title: value.title ?? this.progress.get(token)?.title, message: value.message, percentage: value.percentage });
        break;
      }
      case 'language/progressReport':
      case 'language/eventNotification':
      case 'language/actionableNotification':
        break;
      case 'window/logMessage':
        return;
      default:
        break;
    }
    this.broadcast({ type: 'lsp', payload: msg });
  }

  // ---------------------------------------------------------- clients
  attach(client) {
    // client: { send(obj), pendingServerRequests: Map, openUris:Set }
    client.openUris = new Set();
    client.pendingServerRequests = new Map();
    this.clients.add(client);
    client.send({ type: 'lspStatus', ...this.status() });
    if (this.capabilities) client.send({ type: 'lspCapabilities', capabilities: this.capabilities });
    for (const [uri, diagnostics] of this.diagnostics) client.send({ type: 'lsp', payload: { jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri, diagnostics } } });
  }

  detach(client) {
    this.clients.delete(client);
    for (const uri of client.openUris) this.closeDoc(uri, client);
  }

  closeDoc(uri, client) {
    const d = this.openDocs.get(uri);
    if (!d) return;
    d.clients.delete(client);
    if (d.clients.size === 0) {
      this.openDocs.delete(uri);
      if (this.proc) this.notifyServer('textDocument/didClose', { textDocument: { uri } });
    }
  }

  // message from a browser client
  fromClient(client, msg) {
    if (!this.proc || !this.capabilities) {
      if (msg.id !== undefined) client.send({ type: 'lsp', payload: { jsonrpc: '2.0', id: msg.id, error: { code: -32002, message: 'Language server not ready' } } });
      return;
    }
    // response to a server->client request we forwarded
    if (msg.id !== undefined && msg.method === undefined) {
      const cb = client.pendingServerRequests.get(msg.id);
      if (cb) { client.pendingServerRequests.delete(msg.id); cb(msg.result ?? { applied: false }); }
      return;
    }
    const p = msg.params || {};
    switch (msg.method) {
      case 'textDocument/didOpen': {
        const uri = p.textDocument.uri;
        let d = this.openDocs.get(uri);
        client.openUris.add(uri);
        if (d) {
          d.clients.add(client);
          d.version++;
          // resync full content from this client
          return this.notifyServer('textDocument/didChange', { textDocument: { uri, version: d.version }, contentChanges: [{ text: p.textDocument.text }] });
        }
        d = { version: 1, clients: new Set([client]) };
        this.openDocs.set(uri, d);
        return this.notifyServer('textDocument/didOpen', { textDocument: { ...p.textDocument, version: 1 } });
      }
      case 'textDocument/didChange': {
        const d = this.openDocs.get(p.textDocument.uri);
        if (!d) return;
        d.version++;
        return this.notifyServer('textDocument/didChange', { ...p, textDocument: { uri: p.textDocument.uri, version: d.version } });
      }
      case 'textDocument/didClose':
        client.openUris.delete(p.textDocument.uri);
        return this.closeDoc(p.textDocument.uri, client);
      case '$/cancelRequest': {
        for (const [bid, pend] of this.pending) {
          if (pend.client === client && pend.clientId === p.id) { this.notifyServer('$/cancelRequest', { id: bid }); break; }
        }
        return;
      }
      default:
        break;
    }
    if (msg.id !== undefined) {
      const id = this.nextId++;
      this.pending.set(id, { client, clientId: msg.id });
      this.writeServer({ ...msg, id });
    } else {
      this.writeServer(msg);
    }
  }

  // file system changes detected by the workspace watcher
  filesChanged(changes) {
    if (!this.proc || !this.capabilities) return;
    const relevant = changes.filter((c) => /\.(java|groovy|xml|gradle|kts|properties|ya?ml)$/.test(c.path) && !c.excluded);
    if (!relevant.length) return;
    this.notifyServer('workspace/didChangeWatchedFiles', {
      changes: relevant.map((c) => ({ uri: pathToFileURL(path.join(this.root, c.path)).href, type: c.kind === 'deleted' ? 3 : c.kind === 'created' ? 1 : 2 })),
    });
  }
}

/** The folders whose files the pages may read besides the project: cafebabe's library and JDK sources. */
LspBridge.prototype.readableRoots = function () {
  if (this.kind !== 'cafebabe') return [];
  return [path.join(os.homedir(), '.cache', 'cafebabe')]; // cafebabe's default `cache` (it does not read XDG_CACHE_HOME)
};
/** Before: one class for jdtls. */
export const JdtlsBridge = LspBridge;
