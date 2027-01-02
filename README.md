# Java Web IDE

A browser-based code editor/viewer for **Java and Groovy Spring Boot microservices**, modelled on
IntelliJ IDEA: project view, tabs, syntax and semantic highlighting, code completion, go to
declaration / implementation, find usages, call and type hierarchy, find in files, Search
Everywhere, quick fixes, rename, and a Spring endpoints view.

Point it at a directory that holds one or more Maven/Gradle services and open it in a browser.

```bash
cd java-web-ide
npm install
node server/index.js /path/to/your/services     # then open http://127.0.0.1:8090
```

Everything is open source: [Monaco Editor](https://github.com/microsoft/monaco-editor) (MIT) for
the editor, [Eclipse JDT Language Server](https://github.com/eclipse-jdtls/eclipse.jdt.ls) (EPL)
for Java intelligence, [Express](https://expressjs.com) and [ws](https://github.com/websockets/ws)
on the server, and [ripgrep](https://github.com/BurntSushi/ripgrep) (if installed) for search.

---

## Contents

1. [Requirements & setup](#requirements--setup)
2. [Running it](#running-it)
3. [Features](#features)
4. [Keyboard shortcuts](#keyboard-shortcuts)
5. [How it works](#how-it-works)
6. [The built-in index (Groovy + fallback)](#the-built-in-index-groovy--fallback)
7. [The jdtls bridge](#the-jdtls-bridge) (and [jdtls or cafebabe](#language-server-jdtls-or-cafebabe))
8. [HTTP / WebSocket API](#http--websocket-api)
9. [Project layout](#project-layout)
10. [Security](#security)
11. [Limitations & ideas for v2](#limitations--ideas-for-v2)
12. [Troubleshooting](#troubleshooting)
13. [Inside atf-web (embedded)](#inside-atf-web-embedded)

---

## Requirements & setup

| Component | Needed for | Install |
|---|---|---|
| Node.js ≥ 20 | the server | `brew install node` |
| npm packages | UI + server | `npm install` (express, ws, monaco-editor; for the Markdown preview marked, dompurify, mermaid) |
| **jdtls** (optional, recommended) | full Java intelligence: type-aware completion, diagnostics, quick fixes, rename, formatting, library sources | `brew install jdtls`, or download a [milestone build](https://download.eclipse.org/jdtls/milestones/) and set `JDTLS_HOME` |
| **cafebabe** (optional, instead of jdtls) | the same for Java **and Groovy / Spock**, plus `pom.xml` and Spring's `application*.yml` / `.properties`; Lombok built in | ⚙ *Settings › cafebabe › Install* (clones [nvim-cafebabe](https://github.com/pnirvana/nvim-cafebabe) and builds it), see [Language server](#language-server-jdtls-or-cafebabe) |
| Java 21+ | to run jdtls or cafebabe | comes with the Homebrew formula |
| ripgrep (optional) | fast Find in Files | `brew install ripgrep` (otherwise a JS search is used) |

Without jdtls everything still works through the built-in index; you just lose
diagnostics, quick fixes, rename, formatting and library navigation.

> **iCloud Drive note:** this folder lives in iCloud Drive, so `node_modules` is a symlink to
> `node_modules.nosync` (iCloud does not sync `*.nosync`). If you clone the project elsewhere, a
> normal `npm install` is fine.

## Running it

```bash
node server/index.js [directory] [--port 8090] [--host 127.0.0.1] [--no-lsp] [--fixed-root]

npm start -- /path/to/services     # same thing via npm
npm run demo                       # opens the bundled samples/demo-services
npm test                           # unit tests for the Java/Groovy index
```

* `directory` – the workspace root (default: current directory). It may contain many services;
  every `pom.xml` / `build.gradle` below it is imported by jdtls.
* `--no-lsp` – don't start jdtls (index only, instant start-up).
* `--port 0` – any free port; started by a parent with an IPC channel (`fork`), the server
  reports it as `{type: 'listening', port}`.
* `--fixed-root` (or `IDE_FIXED_ROOT=1`) – stays on its folder (no *Open Project…*).
* Env vars: `PORT`, `HOST`, `IDE_ROOT`, `JDTLS_HOME` (unpacked jdtls), `JDTLS_CMD` (custom launcher),
  `LOMBOK_JAR` (the Lombok jar for jdtls; `off`: none; default: the newest in `~/.m2` or Gradle's cache),
  `IDE_TOKEN` (every request, the page and the WebSocket included, must carry the header
  `X-IDE-Token` with this value: for a parent that proxies to the IDE).
* The page uses relative URLs only, so the IDE also works under a sub-path behind a proxy.
* You can switch folders at runtime: click the project name (top left) → **Open Project…**.
* **Clone from GitLab or GitHub…**, in that dialog (also in Find Action), gets a project from
  its server: a tab per server (the open project's, `$GITLAB_URL`'s, github.com), your repositories
  there, last changed first, with a search; or paste any address, also of a repository's web page.
  *Folder* is where the clone goes: proposed beside the open project (later: beside your last
  clone), changed by hand or with *Browse…*. **Clone** shows git's progress and opens the clone;
  closed meanwhile, it goes on and asks to open it when it is done. The list needs the login the
  merge requests use (`gh auth login`; `$GITLAB_TOKEN`, glab or git's); the clone itself uses git's,
  over HTTPS or SSH. For GitHub over HTTPS, gh's login is set up in the clone when git has none.
  Inside atf-web it is under **+ Open**, also with no project open; the clone gets an IDE tab.
* `JAVA_IDE_RESTART` – how *Restart* and *Update* start the IDE again: `self` (started by hand,
  the default: it starts a copy of itself with the same folder and port, then exits), `exit` (it
  exits: for a service manager that restarts it, e.g. systemd's `Restart=always` or Docker's
  restart policy), `off` (it does not restart). Started by atf-web (IPC) it exits and atf-web
  starts it again.

**Updating it**: Settings (⚙) › *Java Web IDE* shows its version (`package.json`, Node) and, when
it runs from a git checkout, the branch and commit and whether its remote branch has new commits
(`git fetch` when Settings opens, every hour and on *Check*; they are listed). The status bar
shows `IDE <commit>`, with *· N new* when there are. *Update and Restart* runs
`git pull --ff-only`, `npm install` when `package.json` or its lock changed, then restarts the
IDE; the page reloads itself once the new server answers. Apps started with *Run*, debug
sessions, Maven and Gradle runs and AI answers stop. It does not update a checkout with local
changes, local commits, no remote branch or a detached HEAD (it says why): that is yours to do
by hand. *Restart* alone starts the code that is on disk (e.g. after a `git pull` of your own:
Settings then says the code changed since the IDE started). When `atf-workspace/` changed too,
atf-web itself needs a restart to load it.

On first open of a project jdtls imports the Maven/Gradle builds (downloads dependencies into
`~/.m2` / `~/.gradle`). That can take a minute; the status bar shows *Java: starting – …* and the
built-in index answers in the meantime. When it switches to **Java: ready**, jdtls takes over
for `.java` files.

## Features

**Tool windows beside the editor** – *Project*, *Structure* and *Endpoints* are buttons on the
stripe at the left edge; *AI Chat*, *Merge Requests*, *Maven* and *Gradle* on the one at the
right edge. Both sides work the same way:

| | hidden window | shown alone | shown with others |
|---|---|---|---|
| click | shows only it | hides it | keeps only it |
| ⌘-click (Ctrl-click) | adds it to the stack | hides it | takes it out of the stack |
| ⌘1 / ⌘7 / ⌘8 | shows only it, goes into it | goes into it; in it already: hides it | goes into it, the stack stays |

The shown windows stack top to bottom, in the stripe's order, with a divider between two to drag
(double-click: they share the room equally); the – in a window's header hides just that one,
⇧⌘I shows AI Chat alone or hides it.
With none shown on a side, that side goes and the editor gets its room (*Hide All Tool Windows
on the Left / Right* in the commands). What is shown, how high each is and each side's width
are kept in this browser.

**Project view** – lazily loaded tree; Maven/Gradle modules (`m` / `g` badges), source roots
(blue), test roots (green), resource roots, excluded build output (orange: `target`, `build`, …);
IntelliJ-style compacted packages (`com.example.orders`); auto-reveals the active file (toggle);
keyboard navigation; context menu with **New Java/Groovy Class** (package is derived from the
source root), New File/Directory, Rename, Delete, Find in Directory, Copy Path. Live updates via
a file watcher.

**Editor & tabs** – Monaco with an IntelliJ "Dark" / "Light" palette, multiple tabs (drag to
reorder, middle-click to close, close others/all, dirty markers), per-tab view state, breadcrumbs
(path › class › method at caret), navigation history, recent files, session
restore of open tabs, external-change reload, read-only tabs for library sources (`jdt://`).
**Markdown** (`.md`, `.markdown`) – a row above the text switches between **Source**, **Split**
(side by side, the divider moves, both sides scroll together) and **Preview**; a file opens in the
view chosen last. The preview shows unsaved changes as you type: GitHub's Markdown (tables, task
lists, `> [!NOTE]`), front matter, coloured code, images of the project, and **Mermaid** diagrams
(```` ```mermaid ````; one with a mistake shows Mermaid's message). Links to files of the project open
in the IDE (`App.java#L12` at the line, `guide.md#set-up` at the heading), web links in a new tab. In
Preview the file is read-only. The views are also in Find Action (*Markdown: …*), and the Keymap can
give them keys. The file's own HTML is cleaned (no scripts, styles or forms); images from the web
load by https only.

**Back / Forward** (⌘[ / ⌘], the toolbar's ← →, the mouse's back / forward buttons) go
through the places you jumped from: another file (opening it, Go to Declaration, a usage, a
search result, a link) and, within a file, a move of more than 10 lines (a click further down,
⌘↓, a search) or leaving a line you edited. Arrow keys and typing are not remembered.

**Highlighting** – Monarch grammars (Java built-in, Groovy custom with GStrings, `${…}`
interpolation, triple-quoted and dollar-slashy strings, Gradle files, Jenkinsfile); semantic
tokens on top: fields purple, method declarations blue, statics italic, enum constants,
annotations, parameters — from jdtls or from the built-in index.

**Code intelligence**

| Feature | Java (jdtls ready) | Java (no jdtls) / Groovy |
|---|---|---|
| Completion | ✔ type-aware, auto-import, guessed args | ✔ members via receiver type inference, locals, project types with auto-import, keywords, live templates (`psvm`, `sout`, `fori`, `iter`, `getmap`, `test` …), Spring annotations with auto-import |
| Go to declaration (⌘B / ⌘-click) | ✔ incl. JDK/Spring sources | ✔ project symbols |
| ⌘B on a declaration → usages | ✔ | ✔ |
| Go to implementation(s) | ✔ | ✔ (subtypes, overriding methods) |
| Find usages (panel, grouped by file, read/write/call) | ✔ | ✔ (+ "possible" name-based matches) |
| Call hierarchy (callers / callees, lazily expandable) | ✔ | ✔ |
| Type hierarchy | ✔ | ✔ |
| Hover (signature + Javadoc) | ✔ | ✔ |
| File structure / outline / breadcrumbs | ✔ | ✔ |
| Diagnostics + Problems view | ✔ | – |
| Quick fixes / context actions (⌥⏎) | ✔ | – |
| Rename (⇧F6, across files) | ✔ | – |
| Reformat (⌥⌘L), optimize imports, parameter info, inlay hints | ✔ | – |

**Search** – *Search Everywhere* (double ⇧) across classes (project + libraries via jdtls),
files (fuzzy, camel-hump, `File.java:42` jumps to a line), symbols and actions; *Find in Files*
(⇧⌘F) with case/word/regex toggles, file masks, live results and preview, and "Open in Find
Window" for a persistent result list. The Find in Files dialog moves (drag its title row) and
resizes (the grip in its corner), so you can see what it covers; the divider above the preview
sets its height. It reopens where you left it; double-click its title row to centre it again.

**Git** – IntelliJ-style, for every git repository in the folder (the one holding it, and
nested ones):
- the **branch widget** in the toolbar and the status bar (`⎇ main ↑1 ↓2`; the toolbar also has
  *✓ Commit (n)* and *⇆ Compare*): local and remote branches, tags,
  and actions on each: checkout (a remote one gets a tracking branch), new branch from it,
  compare with the current branch, show only what it changed since branching, diff with the
  working tree, history, new worktree from it;
- the **Commit** tool window (⌘K): changed and unversioned files with checkboxes, the commit
  message (⌘⏎), Amend, Commit / Commit and Push, Rollback; Fetch, Pull (merge, rebase or
  fast-forward only), Push (sets the upstream the first time); the project tree colours
  changed (blue), new (green) and unversioned (red) files;
- **Rollback** (⌥⌘Z, like IntelliJ's *Git › Rollback*): a changed file back to the last
  commit, from the project tree's context menu (one file, the selected files, or a folder:
  *Rollback n Changed Files…*), the editor's context menu (with *Git: Show Diff*) or the
  Commit tool window (a file's menu, or the checked files). It asks first and lists the files;
  an added file is deleted, unsaved edits in an open editor are dropped too, open editors
  show the file as it is then. Unversioned files are never touched;
- **Compare with where the branch came from**: the Compare dialog (⇆ Compare) starts with
  the current branch and the branch it was made from (its reflog says, else the nearest
  branch; pick another if that is wrong), with how many commits each side has since. *Changes
  on <branch> since it left <base>* shows everything the branch changed (with your
  uncommitted changes): what a review shows. *<base> as it is now ↔ <branch>* compares with
  the base as it is today (also `origin/<base>` when it differs from the local one).
- **Its merge request**: when the branch has an open GitLab merge request or GitHub pull
  request, the dialog shows it (title, target, author, a link) and *Compare as the merge
  request shows it*: `origin/<target>...origin/<source>` (fetched first when needed). The
  server comes from the repository's remote (`origin`, or the branch's upstream): GitHub is
  asked through `gh` (its own login). Any other host is asked as a GitLab (gitlab.com or a
  company's own), in this order:
  1. `glab`, when installed and logged in;
  2. its API through `curl` (so the system's certificates and `https_proxy` apply, as for
     git), with `$GITLAB_TOKEN`, else the login git keeps for that host (its credential
     helper, asked without a prompt, sent only to that host; `JAVA_IDE_GIT_CREDENTIALS=off`
     stops that), else none (public projects);
  3. git itself, with whatever access `git fetch` has (an SSH key is enough): GitLab keeps
     every merge request as `refs/merge-requests/<n>/head`, and the one at the branch's
     pushed commit is its MR. Git does not know its title or whether it is still open, and
     the target is guessed (the branch it was made from, else the remote's default branch).
  If none finds it, the dialog says what each way answered. `JAVA_IDE_GITLAB_API=off` skips
  the API;
- **Compare** any two of branches, tags, commits (or `HEAD~3`) and the working tree, either
  directly (`A ↔ B`) or *since branching* (`A...B`: only B's own changes). The **Compare**
  tool window lists the files with `+/−` counts, grouped by folder; a click opens the
  **diff viewer** in a tab of the editor area (⇆, Monaco's diff editor, side by side or
  unified, unchanged regions collapsible). Clicking a file tab puts the diff behind it, and
  clicking the diff's tab brings it back where it was. Moving through a comparison's files,
  and the next comparison (another branch, a commit, Commit's *Show Diff*, an MR), use this
  same tab; its menu's *Keep This Diff* leaves it as it is, and the next one opens a new tab. Its navigation is on the left, as in IntelliJ: ← → previous / next
  file (⌥⌘← / ⌥⌘→, or ↑ ↓ in the list), ↑ ↓ previous / next change (⇧F7 / F7, ⌥⌘↑ / ⌥⌘↓).
  At the last change, ↓ says so and pressing it again opens the next file at its first
  change (↑ at the first change: the previous file at its last). The list keeps its scroll
  and selects the file in view. *Open* goes to the file at that line (the diff stays in its tab), Esc or ✕ closes the tab;
- **history** of a branch or of the current file; a commit's changes in the same viewer;
  *Compare Current File with Branch…*;
- **worktrees** (*Git: Worktrees…*): list, open, remove, and create one, on a new branch (from
  any base) or an existing one, in any folder. Inside atf-web, in a repository of an ATF
  project with an open plan, a worktree can also be made **as an ATF task directory**, for an
  existing task or a new one (see [atf-workspace/README.md](atf-workspace/README.md)).

**Compare files** – without git, each in a diff tab of its own that stays until closed: select two files in the project tree
(click the first, ⌘-click the second; Ctrl-click on Linux and Windows) and choose *Compare
Files* in the context menu or press ⌘D (Ctrl+D). On one file, ⌘D or *Compare With…* asks for the
other file. *Compare with Clipboard* (the tree's context menu, the editor's context menu, *Find
Action*) compares a file, with its unsaved edits, to the clipboard. Where the browser does not
let the page read the clipboard, a field to paste it into appears.

Git runs as the server's user, non-interactively (`GIT_TERMINAL_PROMPT=0`): pull and push
need credentials that work without a prompt (SSH agent, credential helper).

**AI** – a chat on the right, opened and closed with the *AI Chat* button on the stripe at the
right edge (⇧⌘I), as IntelliJ's AI plugins have it, and questions asked in the code.

- **GitHub Copilot usage**: a small pie in the chat's header shows how much of Copilot's main
  quota is used (premium requests or, where GitHub bills by tokens, AI credits; chat on a free
  plan; orange from 75 %, red from 90 %). On a plan without a limit of your own (a company's
  pool) the pie stays empty and what you used stands beside it (*236 cr*). Hovering shows the
  percentage, *x of y* and when it resets, a click every quota with a link to
  github.com/settings/copilot/features. It is read from GitHub's `/copilot_internal/user` (the
  endpoint Copilot's editors use, not GitHub's documented API), every 10 minutes and after each
  answer, with the first login of the server that works: gh (`gh api`), else
  `COPILOT_GITHUB_TOKEN`, `GH_TOKEN` or `GITHUB_TOKEN`, else the token Copilot CLI keeps in
  `~/.copilot/config.json` (where the machine has no keychain: a server; on macOS it is in the
  keychain), else the editors' Copilot plugins (`~/.config/github-copilot`). The token is sent to
  api.github.com only. When none works and Copilot CLI is installed, the pie is grey: hovering
  says why, a click lists what was tried; the server's log has a `[copilot]` line whenever that
  changes.

- **Where it goes** (⚙ in the chat, or the chip beside its title): an **agent harness** run by
  the IDE's server – pi, Claude Code, GitHub Copilot CLI, Codex or opencode, whichever is
  installed – or the **coordinator of an ATF plan** when the folder is in an ATF project (the
  plan of the task directory it is, else the project's current plan; any open plan can be
  picked). With a coordinator, your message is your plan note (`atf plan note` as the human:
  it wakes the coordinator) and what it answers – `atf plan reply`, its notes, its questions –
  comes back into the chat. Inside atf-web the settings say whether the coordinator runs, and
  *show ↗* opens its terminal.
- **Model and thinking level** per harness, each a list: *default* (the harness's own), the
  models it offers, from ATF's model menus (`[sessions.<harness>.models]` in
  `~/.config/atf/config.toml`), Codex's configured model, `opencode models` / `pi --list-models`
  and Copilot's `copilot help config` (the models listed under its `model` setting), and
  *Other…* to type any model id.
- **Mode**: *Default* (new chats) passes no permission settings: the harness's own apply
  (Claude Code's `settings.json` rules and default mode, Codex's `config.toml`, opencode's
  agent and `permission` config, Copilot's rules, pi's tools). *Ask* only reads (Claude Code
  `--permission-mode plan`, Codex `read-only` sandbox, opencode's `plan` agent, pi with read
  tools only, Copilot without write and shell); *Agent* may edit files and run commands
  (`acceptEdits`, `workspace-write`, `build`, Copilot's `--allow-all-tools`). Files it changes
  reload in the editor and the tree.
- **Voice input** (⚙ › *Voice input › On*, or the action *AI: Voice Input*, which can get a
  key): a microphone under the input; what you say is written at the cursor while you speak.
  Correct or type in between as you like. ⏎ sends and it goes on listening, for the next
  message; a click on the microphone or Esc stops it, as does a minute without words.
  - **Push to talk**: hold the microphone while you speak; letting go sends what you said, once
    the last words are in (⚙ › *On release*: or keeps it in the input). Only inserted, too, when
    there was text in the input already, or when the window lost the focus meanwhile. Esc while
    you hold it: as if nothing was said.
  - It is recognized in this browser by [tinyasr](https://github.com/dkaraush/tinyasr)
    (Apache-2.0): no sound leaves it, and none is kept. The IDE's server downloads the
    recognizer and a model per language once (about 35 MB, *download*) from its GitHub
    repository, at a fixed version and checked, into `~/.cache/tinyasr/<commit>`
    (under `$XDG_CACHE_HOME`, if set). The folder is tinyasr's, not the IDE's, so other
    programs on that computer can use the same files (*remove* deletes a model for them,
    too). It takes about 100 MB of memory while the page is open.
  - **German or English**, one at a time: *DE* / *EN* beside the microphone switches. English
    terms in a German sentence are often misheard; **Words** (⚙) takes the few you use most
    (*Merge Request, Backend*), which are then recognized more often. With many, wrong ones
    turn up.
  - Browsers allow a microphone only on `https` or `localhost`: an IDE on another machine needs
    its port forwarded to localhost, or https.
- **Arguments** (⚙): your own command-line arguments for the harness, for every mode and
  (*per mode*) for Default, Ask or Agent only, e.g. `--add-dir /srv/shared`, Copilot's
  `--allow-tool 'shell(git:*)'`, Codex's `-c key=value`. Written as a shell would (quotes
  work), saved in the server's `ai.json` (`extraArgs`, `modeArgs`), so they apply to every
  browser. They go before the IDE's own, and under the fields is the command line a message
  runs now. Arguments the IDE gives itself to talk to the harness (`--output-format`, `--acp`,
  `app-server`, …) are refused. Copilot CLI ignores `--add-dir` when it runs as an ACP server, so the
  IDE sends each one as Copilot's `/add-dir` command at the start of every message (no model
  call). Like Copilot in a terminal, read-only shell commands (`ls`, `find` without `-exec`, `cat`)
  run without asking; the IDE opts in to that (`approveReadOnlyShellCommands`).
- **Permissions**: whatever the harness's settings say to ask about, it asks in the chat: what it
  wants to do (the command, the file, the URL) with *Allow once*, *For this chat* (e.g. all
  `npm` commands, or all file changes, for the rest of the chat; kept while the IDE's server
  runs), *Always* where the harness can save a rule (Claude Code: a rule in the project's
  `.claude/settings.local.json`; Codex: an exec-policy rule; ACP agents: their own) and
  *Deny* (the harness is told, and goes on without it). The answer stays as one line in the
  answer. A question that comes while the chat is not in view shows a message (click: the
  chat). The harness waits for the answer; *Stop* ends the run. For this the IDE talks to
  Claude Code (`--input-format stream-json --permission-prompt-tool stdio`), Codex
  (`codex app-server`), opencode (`opencode acp`) and Copilot CLI (`copilot --acp`) while they
  work; pi has no permission questions (it runs its tools without asking). AI reviews of merge
  requests are not asked: what they would ask about is denied.
- **Context**, chosen per chat with the chips over the input (or in ⚙): the current file and
  the cursor's line, the selection, the list of open files, the local changes (git diff).
  *AI: Add Selection to Chat* (editor menu) pins a selection to the next message. *Runs in*:
  this folder, the current file's repository, or the ATF project.
- **Links**: answers are Markdown; every reference to the project's code – `src/App.java:42`,
  `App.java:10-20`, links to files (also absolute ones), a class name in code like
  `OrderService` – opens it in the IDE at that line. Tool calls show as one line each (the
  files linked; a click shows the details). The ◆ button (or ⚙ › *Tool steps*) shows them,
  folds each run of them into one line ("▸ 3 steps · Read, Grep, Edit", a click opens it), or
  hides them, leaving only the answers. Code blocks: *Copy*, *Insert* at the cursor.
- **The input** grows with its text; drag the line above it to give it a height of its own
  (kept; a double click lets it follow the text again). ⏎ sends, ⇧⏎ is a new line. ↑ in the
  empty input shows your last message, ↑ again the one before, ↓ the next (past the newest the
  input is empty again), as in a shell: to send one again, changed or not, or look back. Your
  messages of every chat of this folder, by time. Changed, a message is yours (the arrows move
  the cursor); in one of several lines ↑ goes on from its first line, ↓ from its last.
- **In the code**: ⌘I (or *AI: Ask About This…* in the editor menu) asks about the selected
  lines in a box under them; the answer's code can *Replace selection* (⌘Z undoes it), and
  *Open in Chat* carries the conversation to the panel.
- A chat stays with its harness (follow-ups resume the harness's session: Claude Code
  `--resume`, Codex `thread/resume`, ACP `session/load`, pi `--session`) or its plan; another harness or plan starts a new chat. Chats are
  kept in the browser, per folder (☰ lists them). A reload keeps a running answer coming.

Your own harnesses, or changes to the built-in ones, in `~/.config/java-web-ide/ai.json`
(`JAVA_IDE_AI_CONFIG`):

```json
{ "harnesses": {
    "aider": { "title": "Aider", "bin": "aider", "parse": "text",
               "args": ["--message", "{prompt}", "--model", "{model}", "--yes"] },
    "codex": { "extraArgs": ["-c", "sandbox_workspace_write.network_access=true"] },
    "claude": { "modeArgs": { "agent": ["--allowedTools", "Bash(npm:*)"] } },
    "copilot": { "bin": "/opt/copilot/bin/copilot", "env": { "COPILOT_MODEL": "gpt-5" } },
    "pi": { "disabled": true } } }
```

`args` placeholders: `{prompt}`, `{model}`, `{thinking}`, `{session}`, `{mode}` (`default` |
`ask` | `agent`); one that is empty drops itself and the flag before it. A harness of your own
(`args`) runs once per message with the prompt in its arguments, so it cannot ask; `extraArgs`
on a built-in one keeps its protocol. `parse`: `claude`, `codex`,
`opencode`, `pi` (their JSON output) or `text` (the output as it comes). The harness runs as the
IDE's server user, in the chosen folder, with its own login, settings and permission rules,
without ATF's agent variables (it is no plan's agent). A session that cannot be resumed
(Codex, ACP) is replaced by a new one, and the chat says so. opencode's background server keeps
the last model and mode chosen as the default of its next sessions: a model or mode the IDE
sets for a message is put back when it ends.

**Merge requests** – *Merge Requests*, the second button on the stripe at the right edge (beside *AI Chat*; one of
the two is shown at a time): the merge requests of the repository's GitLab (gitlab.com or a
company's own) or the pull requests of its GitHub repository.

- **The list**: *Open*, *Mine*, *To review* (waiting for your review), *Merged*, *Closed*; with
  several repositories in the folder, a picker. *+ New* proposes the current branch.
- **One MR**: its description (Markdown), branches, author, reviewers, who approved it, and three tabs.
  - *✓ Approve* approves it with your login, after asking; *Withdraw approval* takes it back
    (on GitHub that dismisses your review, which can need write access). What is approved is
    the commit you see: with new commits since, the IDE asks you to reload first. Your own MR
    you can approve only where the server allows it (GitHub never does).
  - *Discussion*: its comment threads (general ones and those on a line, with the line linked),
    *Reply…*, *Resolve* / *Reopen* (GitLab), and a box for a new comment on the MR.
  - *Changes*: its files; a click opens the diff in the editor area, as the MR shows it (its
    code is fetched as `refs/ide/mr/<n>`, nothing is checked out). The MR's comments show under
    their lines (💬, see *The threads in the editor* below), and any line of either side takes a
    new one: right-click › *Comment on This Line…*, ⌥⌘C, or *💬 Comment* in the diff's header.
    *⎇ Check out* switches to its branch. Right-click a file for *Open File* (F4, also from the
    diff, at its line), *Select in Project View*, *Show History* (its commits up to the MR's) and
    *Copy Path*; *Open File* opens your checkout's version, and says so when the file is not there.
  - *AI Review*: an AI reviews it and **posts nothing**. Its findings come ordered by severity
    – *Must fix*, *Should fix*, *Consider*, *Nit* – each with its file and line linked (to the
    MR's diff there, where the finding's lines are marked too), what is wrong and why, and a
    suggested replacement when it is clear; plus an overall verdict. For each: *Copy*, *Add as
    comment* (on that line; a GitLab or GitHub `suggestion` block when there is a
    replacement), *Edit as comment* (into the comment box first), *Dismiss*. A field asks it to
    look at something in particular. The review is kept in the browser per MR, and says so
    when the MR got new commits since.
    - **Each finding has an id**: *F1*, *F2*, … the first review's by severity. It stays the same
      when you review again (new findings go on counting, no number is used twice, so there can
      be gaps), and it is what you call the finding in the AI Chat. The ids are only in your
      browser: a finding added as a comment does not name its id.
    - **Copying**: all text of the MR window can be selected. Right-click a finding for *Copy
      Selected Text*, *Copy F3* (all of it as Markdown), *Copy Reference* (`F3 src/App.java:42`)
      and *Ask in AI Chat* (the MR's chat, with the id in its input).
    - **What it reviews**: *The MR as pushed* (its code on GitLab / GitHub: what reviewers and
      the merge see) or *With my local changes* (your working tree on the MR's branch: unpushed
      commits, uncommitted changes, new files). The review names what it read (the commit, and
      your local work). While your checkout has local work, a review of the MR as pushed warns
      that it leaves that out; and when your checkout lacks commits of the MR.
    - **Review again** hides the last review while the new one runs (it comes back if the run
      stops without a result). The AI gets the last review's findings and says which are fixed
      and which are still there: *Since the last review: 1 fixed · 2 still there · 1 new*, each
      finding marked *new* or *still there* (keeping *Dismiss* and *added as a comment*), and
      the fixed ones listed under *Fixed since the last review*.
- **AI on the comments**: *✦ AI: go through the comments* (all open threads) or *✦ Suggest a
  reply* (one): for each thread, whether the code now addresses it (*addressed*, *still open*,
  *a question*, *disagree*, *outdated*), why, and a reply to post – *Post reply* or *Edit as
  reply*; nothing is posted by itself.
- **The threads in the editor**: in the MR's diff, and in the files you open – there where the
  file has the line the comment is on (the same as the MR's version, or the line's text found
  nearby); the others are named in a bar over the file, with *Open in the diff*. Each thread is a
  box under its line: its comments in full Markdown (a long one folded, *Show all*), foldable
  (▾), ↗ to it in the MR window, and right there *Reply*, *Edit* and *Delete* (your own comments; *Delete* also in the MR window),
  *Resolve* / *Reopen*, *✦ Ask AI* (a question about the thread: its answer in the box, with
  a reply to post – *Post as reply* or *Edit as reply*) and *✦ Suggest a reply*. ⌘⏎ posts, esc
  cancels. In the project tree, 💬 *n* marks the files with threads (blue: some are open) and
  sums them on the folders; a click opens the file at the first one. *Show its comments in the
  files and the tree* turns this off.
- **The whole review in the AI Chat**: *✦ Discuss in AI Chat* (also at the bottom of
  *Discussion* and *AI Review*) starts a chat about the MR in the AI Chat (💬 *!n* among its
  context chips): each message sends its threads (with their ids) and the AI review's findings,
  the first also its description and diff. Name findings by id (*explain F3*, *fix F2 and F5*):
  those go with their full text and suggested code, also ones the last review found fixed; an id
  in an answer is a link to the finding. Ask what is still open, have replies drafted, decide
  what to resolve: what it proposes comes as buttons – *Post reply*, *Resolve*, *Post comment*,
  *Edit first* – and **nothing is posted until you click**. In *Agent* mode, with the MR's
  branch checked out, it can change the code too.
- **A new MR**: source → target (the remote's default branch first), title and description
  from the commits, or *✦ AI: write them* from the commits and the diff; *Draft*. It says when
  the branch is not pushed (or behind) and offers *Push*.

The AI is the AI Chat's harness and model (its ⚙), run in *Ask* mode in the repository, with
the MR's diff in the prompt; it reads more with `git show refs/ide/mr/<n>:<path>`.

**Logins.** GitHub: `gh` (`gh auth login`; GitHub Enterprise: `GH_HOST`). GitLab: its REST API
through `curl` (the system's certificates and proxy, as git uses them) with `$GITLAB_TOKEN` (a
personal access token, scope `api`; `read_api` to only read), else `glab`'s token for the host,
else the HTTPS login git keeps for it (`git credential fill`, off with
`JAVA_IDE_GIT_CREDENTIALS=off`); without any, public projects can be read.
With `$GITLAB_URL` set (e.g. `https://gitlab.example.com`), it is that GitLab's address (its API
at `<GITLAB_URL>/api/v4`), `$GITLAB_TOKEN` goes only to it, and **git uses it too**: every git
command of the IDE (fetch, pull, push, the MR's code) logs in to that host as
`$GITLAB_USERNAME` (default `oauth2`) with `$GITLAB_TOKEN` (scope `read_repository`, plus
`write_repository` to push; `api` covers both) instead of the credential helpers configured
for it – other hosts keep theirs. The token stays in the environment, not on a command line.
When git cannot fetch an MR's code anyway, its changes and files come from the API: the
Changes tab and the AI review work all the same (the tab says why).
An askpass program set up on purpose (`$GIT_ASKPASS`) is kept.
`JAVA_IDE_GITLAB_API_URL` sets the API's address (default `https://<host>/api/v4`);
`JAVA_IDE_FORGE=gitlab|github` when the host does not tell. A token is passed to curl on its
standard input, never on its command line. GitHub's REST API cannot resolve a conversation:
*Resolve* is GitLab's only.

**Spring Endpoints view** – lists every `@GetMapping`/`@PostMapping`/… handler (class-level
`@RequestMapping` prefixes resolved) for `@RestController`, `@Controller` and `@FeignClient`,
grouped by service; click to jump to the handler.

**Maven** – *Maven*, the third button on the stripe at the right edge (beside *AI Chat* and
*Merge Requests*), shows the folder's Maven projects as IntelliJ does: each project with its
**Profiles** (checkboxes; *on by default* as the pom says; turning one off sends `-P !id`), its
**Lifecycle** (clean … deploy: double-click a phase, or select several with ⌘/Ctrl-click and ▶ or
Enter, e.g. `clean install`; in a module: `-pl <module> -am`) and its **Modules** (each with its
own lifecycle; those of a profile marked). Double-click a project opens its pom.xml; its menu has
*Run Maven Goal…*, `clean install`, its tests. The row on top:

- **⟳ Reload All Maven Projects**: reads the poms again (the panel also follows changes to them by
  itself), and has the language server import them again (cafebabe), or read them again (jdtls);
- **▶** runs the selected phases; **Run Maven Goal…**: any goals and options (`dependency:tree`,
  `clean install -U`, `spring-boot:run`), in the project or a module (with `-am` or not), the last
  ones offered again;
- **Offline** (`-o`) and **Skip Tests** (`-DskipTests`): toggles; **■** stops Maven.

The profiles and toggles go with every Maven run of the IDE (also Compile and test runs; Skip
Tests does not stop a test run from running its tests), kept per folder; the bottom line shows
them (`Every run: -o -P ci`). A folder without a pom at the top shows the projects below it.

**Gradle** – *Gradle*, beside *Maven* on the stripe (each shows only in a folder with that kind of
build), shows the folder's Gradle builds as IntelliJ does: each build with its **Tasks** and its
**Projects** (from `settings.gradle`; a project the root build file configures needs no build file
of its own), each project with its own tasks in Gradle's groups (*build*, *verification*,
*application*, …: what `gradle tasks --all` lists, read when a project's Tasks are opened, kept
until a build file changes). Double-click a task, or select several with ⌘/Ctrl-click and ▶ or
Enter: `build` in `:core` runs `:core:build`, at the root every project's. *Run Gradle Task…*:
any tasks and options (`dependencies --configuration runtimeClasspath`, `bootRun`, `--info`), in a
project. **⟳** reads the builds again and has the language server import them again;
**Offline** (`--offline`) and **Skip Tests** (`-x test`) are the Maven panel's toggles (one set for
both tools); **■** stops the build. Double-click a project opens its build file.

**Maven and Gradle: build and tests** – the *Build* tool window (⌘4, at the bottom) runs Maven or
Gradle, whichever builds the file or folder (the nearest `pom.xml` or `build.gradle` /
`settings.gradle`), and shows what came out (also of the panels' goals and tasks: their tests,
when they run any, as below). It uses the project's `mvnw` / `gradlew`, else `mvn` / `gradle` on
the PATH, else the newest one the wrapper downloaded (`~/.m2/wrapper`, `~/.gradle/wrapper`);
Settings (⚙, *Build*) can name another one, the JDK they run with and arguments for every run
(`-o`, `-Pdev`, `-s settings.xml`; for Gradle `--offline`, `-Penv=dev`). Gradle runs with the
IDE's init script (`server/ide-init.gradle`, `-I`): it changes nothing in the build, it announces
the test classes as they run, shows what tests print, always runs the tests asked for (not *up to
date*), makes the test JVM wait for the debugger with *Debug*, and adds the task `ideClasspath`
that *Run* uses. The descriptions below say Maven; with Gradle the commands are `gradle classes
testClasses`, `gradle :core:test --tests 'shop.DiscountsSpec.a feature'` (with `--continue`), and
the results come from `build/test-results`. Test classes under `src/integrationTest` (a source set
or JVM test suite of that name) run with the project's `integrationTest` task instead of `test`.

- **Compile** (⌘F9, `mvn test-compile`): main and test code. Each compile error (javac in any
  language, Groovy) goes to *Problems* (tagged `maven`) and into the editor as a marker, linked to
  its line; they stay until the next build.
- **Run tests**: ▶ *Run* above a test class and above each of its tests, ⌃⇧R for the test at
  the cursor (or the file's, above the first), the project tree's menu for a folder or a module
  (*Maven: Run Tests in '…'*) or a test file, *Run All Tests*. One test runs as
  `-Dtest=Class#method`. After a run, ▶ turns into ✓ or ✗.
- **Which classes are tests**: by the class hierarchy, not by names. With
  [cafebabe](#language-server-jdtls-or-cafebabe) as the language server (once it has imported the
  project), cafebabe says (`cafebabe/tests`: it knows the classpath, so a base class in a jar
  counts too). Otherwise (jdtls, no language server, cafebabe still importing) the IDE's own index
  of the project's Java and Groovy files does:
  - **Spock**: a class whose hierarchy reaches `spock.lang.Specification`, whatever its name and
    its base class's (`LoanChecks extends IntegrationBase extends Specification`); its features
    are the methods named by a string or with Spock's blocks (`def approves() { expect: … }`), not
    `setup()` and the like.
  - **JUnit, TestNG**: methods with `@Test`, `@ParameterizedTest`, `@RepeatedTest`,
    `@TestFactory`, `@TestTemplate`, or with an annotation of the project that carries one;
    test methods inherited from a class above it (`JpaRepoCheck extends AbstractRepoTest`);
    `@Nested` classes (they run with their outer class); TestNG's `@Test` on the class; JUnit 3
    (`extends TestCase`, `test…()`).
  - **Abstract test classes** show *▶ Run … in…*: their tests run in the classes that extend
    them (the only one, or pick one or all).
  - Only under `src/test` (and Gradle's `src/integrationTest`). Without cafebabe, a class whose
    tests all come from a jar's base class has no ▶ in the editor; a folder run still runs it.
- **A folder's tests**: the build finds them, by the folder's package: `mvn test -pl <its modules>
  -am -Dtest=com/shop/**/*` (above the packages `**/*`; Gradle: `--tests 'com.shop.*'` in the
  source set's task, or the task itself), so what runs is what Surefire, Failsafe or Gradle take
  for a test, by the compiled classes. Not the tests of the modules they need.
- **Integration tests** (Failsafe) run and debug like the others, Spock specs too. A test class
  is Failsafe's when the module's build has maven-failsafe-plugin (its pom, a parent pom in the
  project, or a profile that is on in the Maven panel) and the class matches its `<includes>`
  and not its `<excludes>` (the module's own lists first, then its parents'; none: Failsafe's
  defaults `**/IT*`, `**/*IT`, `**/*ITCase`). With includes such as `**/*Slice.java` and
  `**/*IT.java`, `RepoSlice` and `LoanIT.groovy` are integration tests; without Failsafe in the
  build, an `*IT` class runs with Surefire. Integration tests run up to `verify`, with the same
  filter syntax as `-Dtest`: `mvn verify -Dit.test=svc.LoanIT#approves a loan -Dtest=NoSuchTest
  -Dsurefire.failIfNoSpecifiedTests=false -Dfailsafe.failIfNoSpecifiedTests=false
  -Dmaven.test.failure.ignore=true`. A selection of both kinds (*Rerun Failed*) runs both
  filters in one `verify` (`-Dtest=<the others>`); a folder with both turns Failsafe's includes
  into patterns under its package (`-Dit.test=svc/**/*IT,…` and `-Dtest=svc/**/*,!**/*IT,…`), or,
  when they are `%regex[…]` or only some of its modules have Failsafe, runs the classes found. *Run All Tests* stays `mvn test`; *All
  Tests incl. Integration* (the Build window's *+ Integration*, the project's menu, the commands)
  runs `mvn verify` (Gradle: `test integrationTest`).
- **The results**: the run's test classes as a tree, each with its tests, green ✓, red ✗,
  skipped ⊘, live while Maven runs (● the class running now, ○ the ones still to come); Spock's
  iterations (`[a: 1, #0]`) and unrolled names (`describes tea`) under their feature. Failed
  first, opened; *Failed only* hides the others. Click a test: its failure (message and stack
  trace), its output and error output; a class: its part of Maven's log; the top row: Maven's
  whole output. Stack frames and file names link to the code (the project's own frames
  stand out); double-click a test opens it where it failed, else at its declaration.
- **Right-click** a test or a class: *Jump to Source* (F4 on the selected one, too: a failed test
  where it failed), *Run Again*, *Copy Maven Command* – the command that runs just it, as a line
  for a terminal in the project (`./mvnw … '-Dtest=shop.DiscountsSpec#fails on purpose' …`, with
  the panel's options and the Build settings; *with cd* starts with `cd <the project>`). The run's
  own row copies the command it ran.
- **Again**: ▶ on any row (a test, a class), *▶ Rerun* (the same run), *▶ Rerun Failed* (only
  the failed tests: a Spock iteration runs as its feature), *■ Stop*. One Maven runs at a time;
  starting another asks to stop it. A reload, or another window of the IDE, shows the last run.

**Find in a log** – ⌘F (Ctrl+F) after clicking into the output of the Build or Run window (or a
test's failure and logs) opens a find bar there: the matches are highlighted in place, also in
output that is still coming; Enter / ⇧Enter or ↓ / ↑ go to the next / previous one, *Aa* matches
case, *.\** takes a regular expression, Esc closes. Selected text (one line) is what it looks
for. In the editor ⌘F stays the editor's own find.

Results come from Surefire's (and Failsafe's) XML reports, or Gradle's (`build/test-results/<task>`,
the same format), read while the build runs: those written by this run only.

**Run applications** – the *Run* tool window (at the bottom) runs the project's applications: a
Spring Boot application or any class with a `main` (Java or Groovy). ▶ *Run* and *Debug* above
every `main` and `@SpringBootApplication` start one; the first time a *run configuration* is made
for it. The toolbar has the configurations with ▶, 🐞 and ■; *Edit Configurations…* (there, or in the commands) sets its main class (the ones
found under `src/main` are offered), its module, program arguments, JVM options, environment
(`NAME=value OTHER="two words"`) and Spring profiles (`-Dspring.profiles.active`); they are kept
per project in this browser. A run has two steps: Maven compiles the module with the modules it
uses and writes its classpath (`compile dependency:build-classpath -pl <module> -am`, with the
Maven panel's offline and profiles and the Build settings; with Gradle `ideClasspath`, run in the
project's folder so that Gradle finds its build itself – a top-level build, one it includes, a
build of its own – which builds the project and gives its runtime classpath), then `java -cp …` runs it in the
module's folder (with the Build settings' JDK). Several applications can run at once, each with
its output (stack traces and file names link to the code); ■ stops one, ↻ restarts it, the same
configuration started again stops its earlier run first.

**Debug** – *Debug* (on a run configuration, above a `main`, above a test or a test class, in a
test's menu in the Build window) starts the program with the JVM waiting for the debugger; the
IDE's debugger attaches, places the breakpoints and lets it go. For tests Maven runs as usual and
the test JVM waits (`-Dmaven.surefire.debug`, for integration tests `-Dmaven.failsafe.debug`;
with Gradle `-PideDebugPort`, read by the IDE's init script); the debugger attaches once the build
has compiled. A selection of unit and integration tests runs in two JVMs, one after the other:
each waits on a port of its own and gets a debug session of its own (Gradle:
`-PideDebugPort_integrationTest` for the `integrationTest` task).
- **Breakpoints**: click in the narrow strip right of the line numbers (or ⌘F8). They move with the
  lines while you edit, are kept for the project (also in this browser, so they survive a restart
  of the IDE), and every debug session gets them, also ones set while it runs. Grey: not placed
  yet (its class did not load yet, or the line has no code). They are set by source file, so they
  hit in Groovy too (closures, Spock features: classes of their own compiled from the file).
- **Stopped**: the editor shows the line; the *Debug* window (⌘5) shows the threads, the stack
  (click a frame: its line and variables; the project's own frames stand out), the frame's
  variables (`this` and the locals; objects unfold into their fields, arrays into elements,
  collections into their elements and maps into their entries, with `toString()` where a class has
  one; Groovy's captured variables show what they hold, Spock's own bookkeeping is hidden), and
  watches: a name, `.fields`, `[index]` of an array or a collection, `["key"]` of a map
  (`order.items[0].price`, `stock["tea"]`). Resting the mouse on a name in the code shows its value.
- **A variable's menu** (right-click a variable, anything unfolded from it, a watch, or a name in
  the code while the program is stopped there): *Set Value…*, *Copy Value* (a text without its
  quotes, all of it; an object's `toString()`), *Copy Name*, *Copy Path* (`items[0].price`),
  *Add to Watches*, *Remove Watch*.
- **Changing a value**: F2 or a double-click on the row, or *Set Value…*; Enter sets it, Esc leaves
  it. For numbers, `boolean`, `char`, texts, their boxed types and enums, in variables, fields,
  array and list elements and map values. Texts are written as in Java (`"a\nb"`), `null` where
  the type allows it. Not for final fields, elements of a set, or whole objects. In the code F2
  stays *Rename*; use the menu there, or give *Set Value* a key of its own.
- **Stepping**: ▶ Resume (F9), Step Over (F8), Step Into (F7), Step Out (⇧F8), ⏸ Pause, ■ Stop.
  Steps do not stop in the JDK or Groovy's runtime, nor in a lambda's generated class.
- **Remote JVM** (the toolbar's configurations → *Edit Configurations…* → *+ Add* → *Remote JVM*): attaches to a program that runs already, at a
  host and port. The dialog shows the JVM option it needs, for `java`, Docker and a remote
  machine (through an SSH tunnel), to copy. Keep the debug port on `127.0.0.1`: it has no
  password, and whoever reaches it can run code in the program. ■ detaches; the program goes on
  and is never ended from here. Only the thread at a breakpoint stops (a server goes on answering
  its health checks); several stopped threads are shown one after the other. *The whole program
  stops* can be chosen instead. ⏸ Pause works only then.
- **Kubernetes pods** (*+ Add* → *Kubernetes pods*): attaches to one or all running pods of a
  deployment or stateful set, through `kubectl port-forward`, one session each. It needs
  `kubectl` and a kubeconfig on the IDE's machine (not the browser's). Choose the context, once
  *Allow Debugging Here* (for development clusters only; no context is allowed at first) and the
  namespace; the IDE proposes the workload (★) by comparing its name, labels and image with the
  project's artifact ids, `spring.application.name` and folder. It says whether debugging is on
  there. *Apply Debug Option* turns it on, *Remove Debug Option* off again; both show the change
  and ask first, and the pods start again. The container gets a `JAVA_TOOL_OPTIONS` entry of its
  own with the options it has already – those of a config map (`envFrom`) are copied into it,
  since an entry replaces them – plus the debug option. The config map is never changed. Remove
  takes only the debug option away: the entry goes when it was made for it (the config map
  counts again), and options added meanwhile stay. What was there before is noted on the
  workload (annotation `java-web-ide/debug`). Secrets are not read; the IDE says so when one may
  hold options. Applying needs the right to patch the workload and read its config maps;
  attaching itself changes nothing in the cluster. It warns when the image was not built from your
  commit (recognized by a commit hash in the tag): breakpoints may then sit on the wrong lines.
  Not yet: scaling to one pod. `kubectl` and `kubeconfig`
  can be set in `settings.json` (`debug`).
- Not yet: conditional breakpoints, hit counts, expressions beyond names and fields (calls,
  arithmetic), exception breakpoints, changing code in the running program. The debugger
  (`debugger/IdeDebugger.java`) runs from source with the JDK's `java` (JDI): it needs a JDK,
  not only a JRE.

## Keyboard shortcuts

The IDE's own keys, as IntelliJ IDEA's Mac keymap has them (use Ctrl instead of ⌘ on
Windows/Linux; there Go to Symbol is Ctrl+Alt+Shift+N, as in IntelliJ, since Ctrl+Alt+O is
Optimize Imports). Browser-reserved keys like ⌘W/⌘T/⌘N cannot be captured by a web page, so
closing a tab is ⌥W.

**Keymap** – `?` in the toolbar (also *Keymap…* in the commands and in Settings) lists every
action that has a key, or can have one:
- **Find**: search by name, or by key – press it in the search field, or type it the way you
  write it (`⌥⌘B`, `cmd shift o`, `ctrl alt h`). A search by key finds every key with at least
  its modifiers, the closest first: ⌘B finds ⌘B and ⌥⌘B; holding ⌘ shows every key with ⌘,
  adding ⌥ narrows it to ⌥⌘ (modifiers alone count while the field is empty or holds a search by
  key; ⇧ alone does not, it starts a capital). Deleting the key from ⌥⌘B leaves ⌥⌘, still a
  search by key. Once the field holds words, ⌘A/C/V/X/Z and moving by word edit them; ⌘V always
  pastes. Search Everywhere's *Actions* (⇧⇧, ⇧⌘A) search the same way, and a key pressed in its
  field switches to *Actions*.
- **What the context menus offer** is here too, and in Find Action: named by its area (*Debug: Set
  Value…*, *Project: Rename…*, *Commit: Copy Hash*), with the place it works in beside it, which
  can be searched as well (`variable`, `commit`). Such a key counts only there: on the row selected
  last in that window, while it shows; for a variable also at the cursor in the code. So one key
  can do different things in different places (⌘D compares files in the tree, shows the diff in
  the Commit window, duplicates the line in the editor); ⓘ marks those. The menus show the keys as
  they are set. Find Action puts what fits the current selection first and names it (*Debug: Copy
  Value — note*); what has nothing to act on is grey, and says what it needs.
- **Change a key, or give one to an action without**: click the key (or *no key*) and press the new one (Esc: cancel, ⌫: no key). A key another
  action has in the same place asks first (*Assign* takes it from there); a key the browser keeps (⌘W, ⌘T, ⌘N,
  ⌘Q, …) or one that types in the editor (a letter without ⌘, ⌃ or ⌥) is refused. Keys of the
  editor itself work the same (⌘/ comment, ⌃Space completion, ⇧F12 peek usages); ⇧⇧ stays fixed.
- **Presets**: *IntelliJ IDEA* (the default, the table below) and *VS Code* (⌘P go to file,
  ⇧⌘P find action, F12 / ⌥F12 declaration / peek, F2 rename, ⌘. quick fix, F5 / F10 / F11
  debugger, …). Your own changes stay on top of the preset you choose.
- **Back to the defaults**: ↺ beside a changed key gives it the preset's key again; *Reset all*
  drops every change. Changes take effect at once and are kept with the IDE's settings
  (`settings.json`, `keymap`), for every browser that uses this IDE.

| Action | Key | | Action | Key |
|---|---|---|---|---|
| Search Everywhere | ⇧ ⇧ | | Go to Declaration | ⌘B / ⌘-click |
| Go to Class | ⌘O | | Go to Implementation | ⌥⌘B |
| Go to File | ⇧⌘O | | Find Usages | ⌥F7 |
| Go to Symbol | ⌥⌘O | | Show Usages popup | ⌥⌘F7 |
| Find Action | ⇧⌘A | | Call Hierarchy | ⌃⌥H |
| Recent Files | ⌘E | | Type Hierarchy | ⌃H |
| Find in Files | ⇧⌘F | | File Structure | ⌘F12 |
| Save / Save All | ⌘S / ⌥⌘S | | Quick Definition | ⌥Space |
| Close Tab | ⌥W | | Rename | ⇧F6 |
| Next / Prev Tab | ⌥⇧→ / ⌥⇧← | | Context Actions / Quick Fix | ⌥⏎ |
| Back / Forward | ⌘[ / ⌘], mouse back / forward |  | Reformat Code | ⌥⌘L |
| Project / Structure view (show, hide) | ⌘1 / ⌘7 | | Optimize Imports | ⌃⌥O |
| Endpoints view (show, hide) | ⌘8 | | Parameter Info | ⌘P |
| Find / Problems window | ⌘3 / ⌘6 | | Duplicate / Delete line | ⌘D / ⌘⌫ |
| Select file in project | ⌥F1 | | Move line | ⇧⌘↑ / ⇧⌘↓ |
| Git: Commit window / Push | ⌘K / ⇧⌘K | | Diff: next / prev change | F7 / ⇧F7 |
| Git: branches | click `⎇` in the toolbar | | Diff: next / prev file | ⌥⌘→ / ⌥⌘← |
| | Compare two selected files | ⌘D in the tree (⌘-click adds a file) | | Compare with Clipboard | context menu |
| Git: Rollback (tree selection or current file) | ⌥⌘Z | | | |
| Build: Compile | ⌘F9 | | Run Test at Cursor | ⌃⇧R |
| Build: Run Again | ⇧⌘F9 | | Build tool window | ⌘4 |
| Debug: toggle breakpoint | ⌘F8 | | Debug tool window | ⌘5 |
| Debug: resume / step over (when stopped) | F9 / F8 | | Debug: step into / step out | F7 / ⇧F8 |
| AI Chat: show / hide | ⇧⌘I | | AI: ask about the selection, in the code | ⌘I |
| MR diff: comment on this line | ⌥⌘C | | Debug: Set Value (on a variable) | F2 |
| Hide tool window | ⇧Esc | | Extend / shrink selection | ⌥↑ / ⌥↓ |
| Keymap (search, change keys) | `?` in the toolbar | | | |

## Language server: jdtls or cafebabe

⚙ in the toolbar opens **Settings**. Its *Language server* part picks the server that gives the
editor its intelligence:

| Choice | |
|---|---|
| **Automatic** (default) | cafebabe when it is set up (found and built, and a Java 21+ to run it), else jdtls |
| **cafebabe** | Java, Groovy and Spock, `pom.xml`, Spring's `application*.yml` / `.properties` |
| **jdtls** | Java; Groovy gets the built-in index |
| **Off** | only the built-in index |

[cafebabe](https://github.com/pnirvana/nvim-cafebabe) is a language server for Java, Groovy,
Spock and Maven with Spring and Lombok support. *Settings › cafebabe › Install* clones it into
`~/.local/share/java-web-ide/cafebabe` and builds it with its Maven wrapper (`git pull` and a new
build: *Update and build*); its output shows in the dialog. Or point *Folder* to a checkout of
your own (`$CAFEBABE_HOME` works too). Its options in the dialog: the Java that runs it (21+;
your projects may use older Java), JVM options, Maven profiles, Spring diagnostics,
inspections, and how Groovy's dynamic names are marked.

With cafebabe, Groovy files get what Java files get: completion, hover, go to declaration
(also into the Java code they use), diagnostics, rename, quick fixes, formatting, inlay hints.
Library and JDK sources open read-only from its cache (`~/.cache/cafebabe`). The status bar says
which server runs (*cafebabe: ready · 3 modules · JDK 21*); its menu has *Import the Maven
Project Again* (cafebabe) or *Clean Workspace & Restart* (jdtls), and *Language Server
Settings…*.

The settings are kept in `~/.config/java-web-ide/settings.json` (`$JAVA_IDE_SETTINGS` for another
file), so every IDE of yours uses them, also the ones atf-web starts; saving restarts the
language server of this IDE (the others when they start their server again). Environment
variables stay the defaults for what the settings leave empty (`JDTLS_HOME`, `CAFEBABE_HOME`,
`CAFEBABE_JAVA_HOME`, `LOMBOK_JAR`, …). Settings' *Build* part is for Maven ([Maven: build and tests](#features)); it
applies from the next run.

## How it works

```
 Browser (no build step; ES modules + Monaco AMD build)                     Node server (server/)
┌──────────────────────────────────────────────────────────┐   HTTP /api/*  ┌───────────────────────────────┐
│ main.js      bootstrap, actions, status bar; keys.js     │ ─────────────▶ │ index.js     Express + ws     │
│ editors.js   Monaco instance, models, tabs, history      │                │ workspace.js safe fs access,  │
│ tree.js      project view; toolstack.js the side windows │                │              tree, watcher ───┼──▶ fs.watch (recursive)
│ panels.js    Find/Usages/Hierarchy/Problems/Structure/   │                │ search.js    ripgrep / JS     │
│              Endpoints tool windows                      │                │ indexer/     Java+Groovy      │
│ dialogs.js   Search Everywhere, Find in Files, …         │                │              tokenizer,parser,│
│ intel.js     code-intelligence facade + Monaco providers │                │              ProjectIndex     │
│   ├─ jdtls available & ready for this file? ──▶ LSP      │   WebSocket    │ lsp.js       JdtlsBridge ─────┼──▶ jdtls (stdio, LSP)
│   └─ otherwise ──────────────────────────────▶ /api/index│ ◀────────────▶ │              (one process,    │
│ lsp-client.js JSON-RPC over the socket, doc sync,        │   /ws          │               shared by tabs) │
│               LSP⇄Monaco conversions                     │                └───────────────────────────────┘
│ languages.js Groovy grammar, themes                      │
└──────────────────────────────────────────────────────────┘
```

1. **The server** is pointed at a directory. It serves the UI, Monaco (`/vs/*` straight from
   `node_modules/monaco-editor/min`), a small file API, project search, the built-in index and a
   WebSocket.
2. **The UI** has a single Monaco editor; each open file is a Monaco *model* keyed by its
   `file://` URI, and switching tabs swaps the model and restores the view state.
3. **`intel.js`** is the one place that decides who answers a question: for a `.java` model it
   uses jdtls once jdtls reports *ready* (requests sent while jdtls is still importing would just
   queue), otherwise the built-in index. The same functions feed the Monaco providers
   (completion, hover, definition, references, symbols, highlights, semantic tokens, rename,
   formatting, code actions, inlay hints, signature help) **and** the IDE's own tool windows.
4. **Unsaved edits** are visible to both engines: Java models are synced to jdtls with
   incremental `didChange`; index requests carry the current buffer text, which the server
   parses as an overlay (reverted when a dirty tab is closed).
5. **File changes on disk** (git checkout, build, other editors) are picked up by a recursive
   `fs.watch`; the server reindexes, notifies jdtls (`workspace/didChangeWatchedFiles`) and
   pushes `fs` events so the tree refreshes and unmodified open tabs reload.

## The built-in index (Groovy + fallback)

`server/indexer/` is a dependency-free, "semantic-lite" engine (~1,800 lines) that makes Groovy
navigable (jdtls does not understand Groovy) and keeps Java usable before/without jdtls:

* **`tokenizer.js`** – a forgiving lexer for Java/Groovy: comments, Javadoc capture, char/strings,
  text blocks, GStrings with nested `${…}`, dollar-slashy strings, Groovy ranges and operators.
* **`parser.js`** – a structural parser over the tokens. It does not build a full AST; it
  extracts package/imports, (nested) classes, interfaces, enums, records, traits, annotation
  types, `extends`/`implements`, methods/constructors with parameters and body ranges, fields
  (Groovy newline-terminated properties included), enum constants, record components,
  annotations with their arguments, and local variable declarations with lexical scopes.
* **`index.js` – `ProjectIndex`** keeps those per file plus global maps (FQN → type, simple
  name → types, name → symbols, identifier → files). Resolution of an identifier works like a
  small compiler front-end:
  * **type names** – nested types of the enclosing chain (incl. inherited), same file, single
    imports (Groovy `as` aliases too), same package, wildcard imports, fully qualified names;
  * **receiver typing** for `a.b().c` chains – locals/params (nearest visible declaration),
    fields, `this`/`super`, static type references, method return types, `new X()`, and
    `var`/`def` initialisers;
  * **member lookup** through the project's `extends`/`implements` graph, JavaBean/Groovy
    property ↔ getter/setter mapping, record accessors, overloads by argument count;
  * a **name-based fallback** when the receiver type is unknown (e.g. a library type); such hits
    are flagged and shown as *possible* usages rather than mixed into resolved ones.
* **Find usages** scans only files that contain the identifier, resolves every candidate token
  and compares it to the target, including the *method family* (overridden and overriding
  methods), constructor calls for types, and accessor calls for fields.
* **Call hierarchy** = usages grouped by enclosing member (callers) or resolved calls inside a
  method body (callees). **Completion** = receiver members (respecting `private` and
  static-only access), locals in scope, enclosing members, project types with an
  `import` edit. **Endpoints** are read from the Spring mapping annotations.

Indexing the demo takes ~20 ms; expect well under a second for a few thousand files.
`npm test` runs `test/index.test.js` against `samples/demo-services`.

## The jdtls bridge

`server/lsp.js` runs **one** jdtls process per workspace and lets every browser tab share it:

* finds jdtls via `JDTLS_CMD`, `JDTLS_HOME` (launches the Equinox launcher jar directly) or
  `jdtls` on `PATH` (Homebrew wrapper);
* **Lombok**: jdtls sees what Lombok generates (getters, setters, builders, `log`, …) only with
  Lombok's jar as a Java agent, as VS Code's Java extension does it. The bridge adds
  `-javaagent:<lombok.jar>` (with `JDTLS_HOME`), or `--jvm-arg=-javaagent:…` (the `jdtls`
  script), using `LOMBOK_JAR` or the newest Lombok release in the local Maven repository or
  Gradle's cache. With `JDTLS_CMD`, add it to your own command. The status bar's tooltip shows
  the Lombok version in use;
* the jdtls workspace data lives in `~/.cache/java-web-ide/jdtls/<project>-<hash>`, and
  `java.import.generatesMetadataFilesAtProjectRoot=false` keeps `.project`/`.classpath`/
  `.settings` **out of your repositories**;
* performs `initialize` itself (with `classFileContentsSupport` so library classes can be
  opened as `jdt://` URIs, and settings for Maven/Gradle import, source download, favourite
  static imports for JUnit/Mockito/AssertJ/MockMvc, inlay hints);
* re-maps request ids per client, ref-counts `didOpen`/`didClose`, rewrites document versions,
  answers server→client requests (`workspace/configuration`, `registerCapability`, progress),
  forwards `workspace/applyEdit` to a browser tab, caches diagnostics for late joiners, and maps
  `language/status` to *starting → ready*;
* keeps running across page reloads (jdtls start-up is the slow part); restart or "clean
  workspace" from the status-bar menu.

## HTTP / WebSocket API

All `/api` requests must send `X-IDE: 1` (see [Security](#security)). Positions are 1-based.

| Method & path | Body / query | Returns |
|---|---|---|
| `GET /api/project` · `POST /api/project` | `{root}` to switch folder | root, name, LSP + index status |
| `GET /api/mr/local?number=` | | your checkout next to the MR: on its branch, commits ahead / behind, uncommitted files |
| `GET /api/ide/version[?fetch=1]` · `POST /api/ide/update` · `POST /api/ide/restart` | – | the IDE's version, its checkout and how far behind (`fetch`: git fetch first), why it cannot update · the update starts (its log as `ideUpdate` messages, then a restart: `ideRestart`) · `{restarting, mode}` |
| `GET /api/settings` · `PUT /api/settings` | `{settings}` | the settings, which server runs and why, what was found (jdtls, cafebabe, its Java) |
| `POST /api/settings/cafebabe/install` | | clones or updates cafebabe and builds it; its output comes as `cafebabeInstall` messages |
| `GET /api/build` | | the last Maven or Gradle run: what ran (`tool`), its output (the end), compile errors, test results |
| `GET /api/maven/projects` · `POST /api/maven/reload` | | the poms' projects, modules and profiles (reload: and the language server imports them again) |
| `GET /api/gradle/projects` · `GET /api/gradle/tasks?build=&project=` · `POST /api/gradle/reload` | `fresh=1`: list them again | the Gradle builds and their projects · a project's tasks (`gradle tasks --all`) · read again (and the language server imports them again) |
| `POST /api/build/run` · `POST /api/build/stop` | `{kind: compile \| test \| goals, tool?: maven \| gradle, scope?: all, path?, method?, tests?: [{className, method?, module?}], goals?, module?, alsoMake?, options?: {offline, skipTests, profiles}, replace?}` | the run (by the nearest build file, or `tool`: a panel's); its output, the class running, compile errors, results and its end come as `build` messages · stopped |
| `POST /api/build/command` | as `/api/build/run` | `{line, cwd, cmd, tool}`: what it would run (nothing runs) |
| `GET /api/build/where?classes=` | comma-separated class names | `{class: {path, line}}`: where they are in the project |
| `GET /api/run` · `GET /api/run/mains` · `GET /api/run/output?id=` | | the runs and the debugger's state · the classes that can run · a run's output |
| `POST /api/run/start` · `/stop` · `/remove` | `{config: {name, mainClass, module, args, vmArgs, env, profiles}, debug?, options?}` · `{id}` · `{id}` | the runs; output, status and end come as `run` messages |
| `GET/POST /api/debug/breakpoints` | `{path, lines}` | all breakpoints and sessions · a file's breakpoints (to every session) |
| `POST /api/debug/{continue,next,stepIn,stepOut,pause,threads,stack,scopes,variables,evaluate,setValue,text}` · `/api/debug/stop` | `{session, args}` · `{session, terminate}` | the adapter's answer; events (`stopped`, `continued`, `breakpoints`, `session`) come as `debug` messages |
| `POST /api/debug/attach` | `{config}`: `{kind: 'remote', name, host, port, suspend}` or `{kind: 'pod', name, context, namespace, workload: {kind, name}, container, port, pods: 'all' \| 'one', suspend}` (`suspend`: `thread`, `all`) | `{sessions, problems}` |
| `POST /api/debug/kube/option` | `{context, namespace, workload, container, port, on, expect?}`: planned only, or with `expect` (the planned value) applied | `{was, value, from, warnings, applied}` |
| `GET /api/debug/kube/{contexts,namespaces,workloads,pods}` · `POST /api/debug/kube/allow` | `context`, `namespace`, `kind`, `name` · `{context, allow}` | read with `kubectl`; only contexts allowed for debugging answer (403) |
| `GET /api/lsp/file?path=` | | a file the language server points to outside the project (cafebabe's cache only) |
| `GET /api/tree?path=` | | directory entries with module/source-root/excluded flags |
| `GET /api/files` | | all non-excluded files |
| `GET/PUT /api/file` | `?path=` / `{path,text}` | file contents / save |
| `GET /api/file/image?path=` | | an image of the project (by its extension), for the Markdown preview |
| `POST /api/file/create · rename · delete` | `{path,dir}` · `{from,to}` · `{path}` | |
| `POST /api/search` | `{query, regex, caseSensitive, wholeWord, include, exclude}` | matches |
| `POST /api/index/{definition,references,hover,completion,implementations,type-hierarchy}` | `{path, line, col, text?}` | |
| `POST /api/index/{symbols,semantic}` | `{path, text?}` | outline / semantic tokens |
| `POST /api/index/hierarchy/{prepare,incoming,outgoing}` | position or `{id}` | call hierarchy |
| `GET /api/index/workspace-symbols?q=` · `/endpoints` · `/stats` | | |
| `POST /api/lsp/restart` · `/api/lsp/clean` | | |
| `GET /api/git/repos` | | the git repositories in the folder |
| `GET /api/git/{status,refs,worktrees}?repo=` | | branch, upstream, ahead/behind, changed files · branches and tags · worktrees |
| `GET /api/git/log?repo=&rev=&file=&limit=` · `/commit?repo=&rev=` | | commits · one commit with its files |
| `GET /api/git/changes?repo=&a=&b=&mode=` | `b=WORKTREE`: the working tree; `mode=...`: since the merge base | changed files with `+/−` |
| `GET /api/git/show?repo=&rev=&path=` | `rev=WORKTREE`: from disk | a file's text at a revision |
| `GET /api/git/branch-base` · `GET /api/git/merge-request` | `{repo, base?}` · `{repo}` | where the current branch came from · its open MR / PR |
| `POST /api/git/{commit,rollback,checkout,fetch,pull,push}` | `{repo, message, paths, amend}` · `{repo, paths}` · `{repo, ref \| create, base}` · `{repo}` · `{repo, how}` · `{repo}` | |
| `POST /api/git/worktree/{add,remove}` | `{repo, dir, branch, newBranch, base}` · `{repo, dir}` | |
| `GET /api/ai/harnesses` | | the harnesses: installed or not, thinking levels, model suggestions |
| `GET /api/ai/copilot-usage` | `fresh=1`: ask GitHub now (else at most once a minute) | Copilot's quotas: used, total, unit, percentage, the reset date, the one to show |
| `POST /api/ai/run` · `POST /api/ai/stop` · `GET /api/ai/run?id=` | `{harness, model, thinking, mode, session, text, context, cwd}` · `{run}` | `{run, session}`, its events as `ai` messages on the socket · stopped · its events so far |
| `POST /api/ai/args` · `GET /api/ai/command?harness=&mode=&model=&thinking=` | `{harness, extraArgs, modeArgs: {default, ask, agent}}` (lists or command lines) · | saved in ai.json (400: an argument the IDE sets) · `{bin, args, line}` a message's command line |
| `POST /api/ai/permission` | `{run, question, answer}` (an option's id, `chat`, or `null`: cancel) | `{ok}`; the answer as a `permission` event of the run (409: answered already) |
| `GET /api/mr/changes` · `GET /api/mr/file` | `{repo, number}` · `{repo, sha, path}` | the MR's files and diff from the API (git could not fetch them) · a file at its base or head commit |
| `GET /api/mr/list` · `GET /api/mr/get` | `{repo, state, scope}` · `{repo, number}` | `{forge, items}` · `{forge, mr, threads, me}` (GitLab / GitHub) |
| `POST /api/mr/fetch` · `GET /api/mr/draft` · `POST /api/mr/create` | `{repo, number}` · `{repo, target?}` · `{repo, source, target, title, description, draft}` | its code as `refs/ide/mr/<n>`: `{base, head, ref}` · what a new MR from the branch starts with · the new MR |
| `POST /api/mr/comment` · `POST /api/mr/resolve` | `{repo, number, body, thread? \| file, line, side, otherLine?}` · `{repo, number, thread, resolved}` | a comment on the MR, on a line, or a reply · a thread resolved (GitLab) |
| `POST /api/mr/ai` · `POST /api/ai/extract` | `{repo, number, task: review \| comments \| describe, harness, model, thinking, focus?, threads?, scope?: pushed \| local, previous?: [findings]}` · `{text}` | `{run}` (a review: also `reviewed`, what it read), its events as `ai` messages · the JSON at the end of an answer (findings by severity) |
| `GET /api/asr` · `POST /api/asr/languages/<id>/download` · `DELETE /api/asr/languages/<id>` · `GET /api/asr/files/<rev>/<name>` | | voice input: the languages, downloaded or how far · starts a download · deletes a model · a file of the recognizer |
| `GET /api/ai/plans` | | the ATF project around the folder, its open plans, the folder's plan |
| `POST /api/ai/coordinator` · `GET /api/ai/coordinator?plan=&after=` | `{plan, text, context, cwd}` | the note's `seq` · what the coordinator said since |
| `WS /ws` | `{type:'lsp', payload}` both ways; server pushes `lspStatus`, `lspCapabilities`, `fs`, `git`, `index`, `projectChanged`, `ai`, `build`, `run`, `debug` | |

## Project layout

```
java-web-ide/
├── server/
│   ├── index.js          CLI, HTTP routes, WebSocket, wiring
│   ├── workspace.js      path safety, tree listing, file ops, watcher
│   ├── search.js         ripgrep / JS search
│   ├── lsp.js            the language server (jdtls or cafebabe): its process + multiplexing bridge
│   ├── settings.js       the IDE's settings (~/.config/java-web-ide/settings.json)
│   ├── self.js           the IDE itself: its version, updating its checkout, restarting
│   ├── git.js            git: status, refs, log, compare, commit, pull/push, worktrees
│   ├── ai.js             AI: harness CLIs (runs, output parsers), an ATF plan's coordinator, MR prompts
│   ├── asr.js            voice input: downloads the recognizer (tinyasr) and its models
│   ├── forge.js          merge requests: GitLab's API, GitHub through gh
│   ├── clone.js          a project from GitLab or GitHub: your repositories, git clone
│   ├── maven.js          builds and tests: which tool, the poms, what a run runs, its output and the test reports
│   ├── gradle.js         Gradle: which one, the builds' projects, its commands, `gradle tasks`
│   ├── ide-init.gradle   the init script every Gradle run of the IDE gets
│   ├── run.js            applications: what can run, run configurations, their processes and output
│   ├── debug.js          debug sessions (the adapter's process) and the breakpoints
│   └── indexer/          tokenizer.js, parser.js, index.js (ProjectIndex)
├── public/
│   ├── index.html, css/app.css
│   └── js/  main, editors, tree, panels, dialogs, git, ai, voice (its microphone: mic-worklet; recognizing: asr-worker, asr-core; into the input: dictation; held: hold), mr, build, maven-panel, gradle-panel, test-finder, run, debug, debug-expr, contexts (what actions act on), menu-actions (the context menus), log-find, rightbar, markdown (AI answers), markdown-view and md-doc (the preview of .md files), intel, lsp-client, languages, api, util
├── debugger/IdeDebugger.java  the debug adapter: JDI, JSON lines (runs from source)
├── atf-workspace/        the IDE as a workspace of atf-web (README.md there)
├── samples/demo-services/  order-service (Java/Maven) + inventory-service (Groovy/Gradle)
└── test/                index, git, ai, forge, lsp, maven, gradle, run-debug, debug-values, contexts, review-merge, markdown (*.test.js)
```

No bundler: the browser loads native ES modules and Monaco's prebuilt AMD bundle.

## Security

The server can read and **write** files, so by default it:

* binds to `127.0.0.1` only;
* rejects requests whose `Host` header is not a loopback name (DNS-rebinding protection);
* requires the custom `X-IDE: 1` header on every `/api` call — a cross-site page cannot send it
  without a CORS preflight, which the server never approves;
* rejects WebSocket connections from non-loopback origins;
* resolves every path against the workspace root (also after following symlinks) and refuses
  anything outside it; deleting the root itself is refused.

With `IDE_TOKEN` set, every request (pages included) also needs the header `X-IDE-Token`: the
mode the atf-web workspace starts it in, behind atf-web's sign-in.

The AI chat starts agent harnesses as the server's user: in *Default* mode with their own
permission rules, in *Agent* mode allowed to change files and run commands, in *Ask* mode to
only read; whatever else they want to do, they ask in the chat, and anyone who can use the IDE
can answer.
Merge requests: what the IDE posts (comments, replies, approvals, a new MR) it posts with your login, and
only when you click to; the AI's work on an MR is never posted by itself.

`--host 0.0.0.0` turns the host check off (e.g. inside a container behind your own proxy). There
is no authentication — put it behind something that adds it before exposing it on a network.

## Limitations & ideas for v2

Feature requests to build: [FEATURES.md](FEATURES.md) (and the repository's issues labelled
`enhancement`).

* **Groovy** gets type-aware intelligence only with cafebabe (see
  [Language server](#language-server-jdtls-or-cafebabe)); with jdtls or none, Groovy has the
  built-in index (no type checking, no closure delegate resolution, no Groovy diagnostics).
* The index has no generics-aware typing (`List<Order>.get(0).` is unknown) and doesn't see
  library types; the language server covers that.
* Rename, quick fixes, formatting and diagnostics require a language server (jdtls or cafebabe).
* Git has no blame/annotate, no staging of single hunks, no merge-conflict resolver (conflicted
  files are shown; resolve them in the editor), no stash UI. No
  "Replace in Files".
* Very large monorepos: the index is in memory and rebuilt at start-up; persisting it and
  making the tree virtualised would be the next optimisations.
* `application.yml`/`.properties` get Spring support (completion, hover, diagnostics) only
  with cafebabe; otherwise syntax highlighting only.

## Troubleshooting

* **Status bar stays on "Java: starting"** – first import downloads dependencies; check
  `~/.cache/java-web-ide/jdtls/<project>-*/bridge.log`. Status-bar menu → *Clean Workspace &
  Restart* wipes jdtls' metadata.
* **A Gradle project shows an import error in Problems** – jdtls runs Gradle with the JDK it was
  started with; a `java.toolchain` pinning a JDK version that isn't installed fails. Install that
  JDK or remove the toolchain block.
* **Lombok code shows errors (`cannot find symbol getName()`, `builder()`, `log`)** – jdtls runs
  without Lombok: no Lombok jar was found (the status-bar tooltip says so). Build the project
  once (`mvn -q dependency:resolve` / `gradle build`) so Lombok lands in `~/.m2` or Gradle's
  cache, or set `LOMBOK_JAR`, then *Restart* the language server from the status-bar menu.
* **"jdtls not found"** – install it (`brew install jdtls`) or set `JDTLS_HOME`. Start with
  `--no-lsp` to silence it.
* **Launching from a sandboxed tool on macOS hangs before printing anything** – the process may
  be waiting for permission to read iCloud Drive (`~/Library/Mobile Documents`). Start it from a
  terminal, or keep the project outside iCloud.
* **Find in Files is slow** – install ripgrep; the status of the engine is shown in the result
  footer (`ripgrep` / `builtin`).

## Inside atf-web (embedded)

[`atf-workspace/`](atf-workspace/README.md) makes the IDE a tab of
[ATF](https://github.com/pnirvana/agent-task-framework)'s web cockpit, atf-web. It
opens any folder on disk (ATF projects, plans' task worktrees, anything else), one IDE
process per folder behind atf-web's sign-in and port. It adds "Open in IDE" for files and
diffs in the cockpit, IDE symbols in atf-web's ⌘K search, and *Ask the ATF Coordinator
About This…* inside the IDE.

**Installing it in atf-web** (with cafebabe, and updating): see the step-by-step guide in
[atf-workspace/README.md › Install](atf-workspace/README.md#install). In short:

```bash
git clone https://github.com/msperisen/java-web-ide.git ~/tools/java-web-ide && cd ~/tools/java-web-ide && npm install
ln -s ~/tools/java-web-ide/atf-workspace ~/.config/atf/workspaces/java-ide && atf-web restart --web-only
```

then ⚙ *Settings › cafebabe › Install* in the IDE tab. The workspace's README also explains
how it works and which integration points come next.

**The theme follows atf-web's** (Settings › Yours › Theme, or *Theme: …* in its search): the
IDE takes the palette of atf-web's theme (its CSS variables) for its panels, a Monaco theme
of its own (`atf`: keywords, strings, types, … in the theme's colours) and the diff, and
switches with it. The IDE's own light/dark button is hidden then. Standalone, the IDE keeps
its own IntelliJ-like dark and light themes.
