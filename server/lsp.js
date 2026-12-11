// Bridge between browser clients (WebSocket) and one Eclipse JDT Language
// Server process (stdio, LSP framing).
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

export function findJdtls() {
  if (process.env.JDTLS_CMD) return { cmd: process.env.JDTLS_CMD, args: [], via: 'JDTLS_CMD' };
  const home = process.env.JDTLS_HOME;
  if (home && fs.existsSync(home)) {
    const plugins = path.join(home, 'plugins');
    const launcher = fs.existsSync(plugins) && fs.readdirSync(plugins).find((f) => /^org\.eclipse\.equinox\.launcher_.*\.jar$/.test(f));
    if (launcher) {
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
  }
  const which = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['jdtls']);
  if (which.status === 0) {
    const p = which.stdout.toString().split('\n')[0].trim();
    if (p) return { cmd: p, args: [], via: 'PATH' };
  }
  return null;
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

export class JdtlsBridge extends EventEmitter {
  constructor({ root, log = console }) {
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
    this.launcher = findJdtls();
    this.lombok = this.launcher ? findLombok() : null;
    if (!this.launcher) { this.state = 'unavailable'; this.message = 'jdtls not found (install with: brew install jdtls, or set JDTLS_HOME)'; }
  }

  get available() { return !!this.launcher; }

  status() {
    return { state: this.state, message: this.message, launcher: this.launcher ? this.launcher.via : null, lombok: this.lombok ? this.lombok.version : null, lombokMissing: !!this.lombokMissing, progress: [...this.progress.values()] };
  }

  setStatus(state, message = '') {
    this.state = state;
    this.message = message;
    this.broadcast({ type: 'lspStatus', ...this.status() });
  }

  workspaceDataDir() {
    const hash = crypto.createHash('sha1').update(this.root).digest('hex').slice(0, 12);
    const dir = path.join(os.homedir(), '.cache', 'java-web-ide', 'jdtls', `${path.basename(this.root)}-${hash}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  async start() {
    if (!this.launcher || this.proc) return;
    const dataDir = this.workspaceDataDir();
    let args = [...this.launcher.args, '-data', dataDir];
    // Lombok as a Java agent: before -jar (a java command line), or through the jdtls script
    if (this.lombok) {
      const agent = `-javaagent:${this.lombok.jar}`;
      if (this.launcher.via === 'JDTLS_HOME') { const i = args.indexOf('-jar'); args.splice(i, 0, agent); }
      else if (this.launcher.via === 'PATH') args = [`--jvm-arg=${agent}`, ...args];
      else this.lombok = null; // JDTLS_CMD: its own command line
    }
    this.lombokMissing = !this.lombok && usesLombok(this.root);
    if (this.lombokMissing) this.log.warn?.('[jdtls] the project uses Lombok, but no Lombok jar was found: build it once (mvn / gradle), or set LOMBOK_JAR');
    this.log.info?.(`[jdtls] starting: ${this.launcher.cmd} ${args.join(' ')}`);
    this.setStatus('starting', 'Launching Java language server…');
    const logFile = fs.createWriteStream(path.join(dataDir, 'bridge.log'), { flags: 'a' });
    const proc = spawn(this.launcher.cmd, args, { cwd: this.root, stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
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
      this.log.warn?.(`[jdtls] exited code=${code} signal=${sig}`);
      this.proc = null;
      this.capabilities = null;
      this.openDocs.clear();
      for (const [, p] of this.pending) if (p.reject) p.reject(new Error('jdtls exited'));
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
        initializationOptions: {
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
      this.notifyServer('workspace/didChangeConfiguration', { settings: JAVA_SETTINGS });
      // "ready" means the protocol is up; project import continues (language/status)
      if (this.state === 'starting') this.setStatus('starting', 'Importing projects…');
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
          return reply((msg.params.items || []).map((it) => {
            if (!it.section) return JAVA_SETTINGS;
            return it.section.split('.').reduce((o, k) => (o ? o[k] : undefined), JAVA_SETTINGS) ?? null;
          }));
        case 'client/registerCapability':
        case 'client/unregisterCapability':
        case 'window/workDoneProgress/create':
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
    const relevant = changes.filter((c) => /\.(java|xml|gradle|kts|properties)$/.test(c.path) && !c.excluded);
    if (!relevant.length) return;
    this.notifyServer('workspace/didChangeWatchedFiles', {
      changes: relevant.map((c) => ({ uri: pathToFileURL(path.join(this.root, c.path)).href, type: c.kind === 'deleted' ? 3 : c.kind === 'created' ? 1 : 2 })),
    });
  }
}
