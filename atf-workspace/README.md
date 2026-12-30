# java-web-ide as an atf-web workspace

This folder is a **workspace plugin for atf-web**, the browser cockpit of ATF (Agent Task
Framework). It adds an **IDE** tab next to Cockpit, Files, Kubernetes and Shells. The tab
runs the full java-web-ide (Monaco editor, project tree, tabs, jdtls navigation and usages,
Groovy index, find in files) on **any folder on disk**: an ATF project, a plan's task
worktree, or any other project. Files are edited **in place**.

```
┌ atf-web ─ [Cockpit] [Files] [Kubernetes] [Shells] [IDE] ──────────────────── ⌘K ─┐
│ ● T1 · java-web-ide  ● demo-services  + Open              …/T1-…/java-web-ide >_ │
│ ┌──────────────────────────────────────────────────────────────────────────────┐ │
│ │  java-web-ide (iframe, /app/java-ide/i/<id>/)                                │ │
│ │  project tree │ tabs │ Monaco editor  (jdtls through atf-web's proxy)        │ │
│ └──────────────────────────────────────────────────────────────────────────────┘ │
├ terminal panel: coordinators, agents, shells ────────────────────────────────────┤
```

## Install

**You need:** ATF with atf-web (a version that serves workspace apps, `/app/<name>/…`:
current ATF does, see [ATF's workspace guide](https://github.com/pnirvana/agent-task-framework/blob/main/docs/workspaces.md),
"An app of its own"), Node.js 20 or newer, git, and Java 21 or newer (to build and run
cafebabe). Optional: ripgrep (`rg`) for a faster Find in Files.

**1. Get the IDE**

```sh
git clone https://github.com/msperisen/java-web-ide.git ~/tools/java-web-ide
cd ~/tools/java-web-ide && npm install
```

**2. Add it to atf-web** as the workspace `java-ide` (the link's name is the workspace's id:
it must be `java-ide`, the client and server use it in their URLs)

```sh
mkdir -p ~/.config/atf/workspaces
ln -s ~/tools/java-web-ide/atf-workspace ~/.config/atf/workspaces/java-ide
atf-web restart --web-only      # loads server.mjs; agents keep running
```

`atf-web restart` prints a sign-in link: open it in your browser, don't share it.

**3. Open it.** Reload the cockpit: the **☕ IDE** tab is there (if not, *Settings › Yours ›
Workspaces* says why). **+ Open** picks an ATF project, a plan's task directory or
any folder, or clones a repository from GitLab or GitHub.

**4. A language server: cafebabe** (Java, Groovy and Spock, `pom.xml`, Spring's
`application*.yml` / `.properties`; Lombok built in)

- In the IDE: ⚙ **Settings › cafebabe › Install**. It clones
  [nvim-cafebabe](https://github.com/pnirvana/nvim-cafebabe) into
  `~/.local/share/java-web-ide/cafebabe` and builds it with its Maven wrapper; the log shows in
  the dialog (a few minutes the first time).
- Is your default Java older than 21? Set *Java to run it* to a JDK 21+ first (your projects
  may still use older Java).
- Leave *Language server* on **Automatic**: it uses cafebabe once it is built. The status bar
  says *cafebabe: ready*.
- Or jdtls instead (Java only): `brew install jdtls`, or a
  [milestone build](https://download.eclipse.org/jdtls/milestones/) with `JDTLS_HOME`.
  Without either, the built-in index still gives navigation, usages and completion.

**5. Optional: AI Chat.** The agent CLIs on the PATH (`claude`, `codex`, `copilot`,
`opencode`, `pi`) show up in AI Chat's ⚙; Maven and Gradle builds use the project's
wrapper or the ones on the PATH (Settings › Build).

**Updating**

- **The IDE**: ⚙ **Settings › Java Web IDE › Update and Restart** (`git pull --ff-only`,
  `npm install` when the dependencies changed, then the IDE restarts: atf-web starts it again
  with the new code). The status bar shows `IDE <commit> · N new` when there is something new.
  When the log says `atf-workspace/` changed, also run `atf-web restart --web-only`: atf-web
  loads this workspace's `server.mjs` only once.
- By hand works too: `git pull` here, then reload the IDE tab. An IDE that runs older code is
  restarted the next time its page loads; a page that meets a route its server does not have
  says so ("the IDE’s server runs older code than this page") instead of "Not Found".
- **cafebabe**: ⚙ **Settings › cafebabe › Update and build**.

Settings (*Settings › Yours › Workspace: IDE*): the Java language server on or off, after
how many idle minutes an IDE stops (default 30), how many IDEs run at most (default 4).

## Using it

- **Open a project**: `+ Open` lists the open plans' **task directories** (and the
  repository worktrees in them), the **ATF projects** (and their repositories), **recent**
  folders, a **path field** (`~` works) and a **folder browser** for anything else.
- **Clone from GitLab or GitHub…**, at the top of `+ Open` (and in ⌘K), for a project that is not
  on the machine yet: your repositories or any address, the folder for it, then the clone opens
  in a tab. Go elsewhere meanwhile and it goes on; `+ Open` then lists it under *Just cloned*.
- **Tabs**: one per open folder. A task's worktree is named after its task
  (`T1 · java-web-ide`). `×` closes it and stops its IDE. The open folders survive a
  restart of atf-web; an IDE that was stopped starts again when it is shown.
- **Open in IDE** on a file or a diff in the cockpit's details (a task's *Changes*) opens
  the file in the IDE of the **git repository** that holds it. For a task directory, that is
  the task's own worktree.
- **Open in IDE** on a **task directory** (its task page, the plan's *Task directories*) and
  on a repository in the project folder (*Repositories*): atf-web offers it because the
  workspace declares `"opens": ["folder"]`. A task directory with one repository opens that
  repository; with several, the directory. Files offers the same; `▾` next to the button
  picks the other, and the last pick is remembered.
- **⌘K** (atf-web's search) also finds classes and members in the IDEs that run (☕ rows).
- **The plan in view**: an IDE on a plan's project or task directory makes that plan the
  current one. The frame's `g` (go to coordinator) and asking it go to that plan.
- **Inside the IDE** (embedded only):
  - **Ask the ATF Coordinator About This…** (`⌃⌥A`, or *Find Action*): sends your question
    with the selection (file, lines, code) to the coordinator of the plan the folder
    belongs to.
  - **Open Terminal in This File's Folder** (`⌥F12`): a shell in atf-web's terminal panel.
  - `>_ Shell` in the tab bar does the same for the IDE's folder.
- **Git** (in every IDE, see the main README): branches, commit, pull/push, compare any two
  revisions with a diff viewer, history, worktrees.
- **New worktrees** (*Git: Worktrees…*, or *New Worktree from …* on a branch or commit):
  - **a git worktree, anywhere**: on a new or an existing branch, in any folder (default
    `<repo>-<branch>` next to the repository); *Open* starts an IDE tab on it;
  - **an ATF task directory**: only offered when the repository is in an **ATF project folder
    with an open plan** (otherwise the option is greyed out, with why). Pick the plan, then
    an existing task without a directory, or a new task (its title). The workspace runs, as
    you, `atf add "<title>"` (new task) and `atf workspace <task> --repo <clone> [--branch]
    [--base]`: ATF makes the task directory in the project folder with a worktree of the
    repository (branch `atf/<plan>/<task>` unless you name one) and records it on the task,
    so agents for the task start there. The worktree list marks task directories (`T3 · plan`).

## How it works

```
browser                         atf-web (one process)                       children
───────                         ─────────────────────                       ────────
client.mjs ── atf.fetch ──────► /api/ws/java-ide/<route>  (server.mjs: default export)
  │                                   instances · open · stop · places · folders · home · symbols
  │                                                                  fork   ┌──────────────────────┐
  └ iframe /app/java-ide/i/<id>/ ► /app/java-ide/… (server.mjs: export app) │ node server/index.js │
       pages, /api/*, WebSocket ws    atf.proxy → 127.0.0.1:<port>  ──────► │ <dir> --port 0       │
                                      + X-IDE-Token, without atf's cookie   │ --fixed-root         │
                                                                            │ IDE_TOKEN=<random>   │
                                                                            └─ jdtls (per folder) ─┘
```

1. **One IDE per folder.** `server.mjs` starts `../server/index.js <dir> --port 0
   --fixed-root` with `fork`, and a random `IDE_TOKEN` in its environment. The IDE listens
   on a free port of 127.0.0.1 and reports it over IPC (`{type: 'listening', port}`). With
   the token set, it answers nothing without the header `X-IDE-Token`. Another program on
   the machine cannot use it, and only atf-web's proxy knows the token. Each IDE has its own
   jdtls (its own Eclipse workspace data, keyed by the folder).
2. **The page reaches it through atf-web.** The workspace's `app` export receives every
   request and WebSocket under `/app/java-ide/…` after atf-web's own checks (sign-in cookie,
   Host, same origin). It forwards `i/<id>/…` with `atf.proxy` (ATF's `adapters/web/proxy.mjs`).
   atf-web's cookie is not forwarded, and the IDE's `Set-Cookie` is dropped. Everything goes
   through atf-web's one port, so it also works through the SSH tunnel of a remote dev
   machine.
3. **The IDE runs under a sub-path.** Its page uses relative URLs only (`vs/`, `css/`, `js/`,
   `api/…`, the WebSocket `ws`), so `/app/java-ide/i/<id>/` works like `/`.
4. **The bridge.** The iframe has atf-web's origin, so the two pages can call each other:
   - `client.mjs` exports `openFile` and `openFolder` (`"opens": ["file", "folder"]`);
   - the workspace page sets `window.__javaIdeHost` (`ready`, `ask`, `shell`, and for git `openFolder`, `atfContext`, `atfWorktree`);
   - the IDE finds it as `window.parent.__javaIdeHost`, adds the embedded actions, and
     hands back `window.ideBridge` (`open(rel, {line})`, `active()`, `project`).

   "Open in IDE" and the search use `ideBridge.open`. The IDE's actions use the host's
   `ask` (→ `atf.askCoordinator`) and `shell` (→ `atf.newShell`).
5. **Lifecycle.** An IDE with no open WebSocket stops after the idle time (setting). At most
   *N* run: opening one more stops the one used longest ago. All of them stop with atf-web
   (and an IDE whose parent is gone exits on IPC disconnect). The list of open folders is
   kept in `~/.local/state/atf/web/ws/java-ide/open.json`, recent ones in `recent.json`.

| File | What |
|---|---|
| `workspace.json` | manifest: title, icon, `search`, `opens: ["file"]`, settings |
| `client.mjs` | tabs, folder picker, iframes, bridge, `openFile` and `search` exports, commands |
| `server.mjs` | routes (instances, open, stop, places, folders, home, log, symbols) and `app` (the proxy) |
| `ide.css` | styles (`jx-` prefix, atf-web's theme variables) |

Changes this needed in java-web-ide itself: relative URLs (`public/index.html`,
`public/js/api.js`); `--port 0` with the IPC report, `IDE_TOKEN`, and `--fixed-root`
(`server/index.js`); the embedded actions and `ideBridge` (`public/js/main.js`).

## Integration points: what is here, what could come

The options considered, and where each one needs atf-web to change.

| Integration | Status | Needs atf-web to change? |
|---|---|---|
| A workspace tab with its own layout | **done** | no (workspace API) |
| Serve a whole web app, with WebSockets, behind atf-web's sign-in and through its one port | **done**: `export app` + `atf.proxy` | **yes**: added to ATF (`/app/<name>/…`, `adapters/web/proxy.mjs`). Without it, the choices were an iframe to a second port (fails through an SSH tunnel and has no sign-in), or rewriting the IDE's LSP traffic as polling routes. |
| Any folder on disk, edited in place | **done** | no |
| Plans' task directories and ATF projects in the picker | **done** | no (`atf.projects()`, `atf.plans()` on the server) |
| "Open in IDE" from the cockpit's file and diff details | **done** | no (`opens: ["file"]`) |
| ⌘K search over the IDEs' symbols | **done** | no (`search` export) |
| The plan in view follows the open folder (`g`, ask the coordinator) | **done** | no (`atf.context`) |
| Ask the coordinator about a selection, a shell in a folder | **done** | no (`atf.askCoordinator`, `atf.newShell`) |
| **Git: status, branches, commit, pull, push, compare, history** | **done** | no: it lives in the IDE itself (`server/git.js`, `public/js/git.js`), so it works standalone too. Pull and push run non-interactively (no credential prompts); running them in an atf-web shell (`atf.newShell`) would show prompts, later. |
| **Worktrees: plain, anywhere** | **done** | no (`git worktree add` in the IDE) |
| **Worktrees as ATF task directories** (existing or new task) | **done** | **yes, small**: `atf.cli(root, args, {plan})` on the server API runs the `atf` command as the human (here `atf add`, `atf workspace`), so the workspace needs no copy of ATF's logic. Routes `atf-context` and `atf-worktree` in `server.mjs`. |
| What a task changed, marked in the IDE (gutter/tree) | later | no: `atf.changes(key)` / `atf.diff(key, task, file)` in the page, handed to the IDE through the bridge |
| Diagnostics (jdtls errors) as a badge, or a "Needs you" item | later | badge: no (`atf.badge`). Needs you items from a workspace are not in the API yet (`atf.needs`, in ATF's design) |
| Agents' edits shown live in open editors | works already | no: the IDE watches its folder and reloads files that change on disk (unsaved edits are kept and flagged) |
| Open the IDE from a task's page or a task directory | **done** | **yes, small and generic**: `"opens": ["folder"]` and `openFolder` (any workspace can declare it; Files does). Tasks name no workspace: atf-web shows "Open in …" for whatever is installed. |
| Keyboard: frame keys while the IDE has focus | limitation | keys pressed inside the iframe stay in the IDE (⌘K, `g` work once the focus is outside it). A key bridge (IDE → `atf.onKey`) would need ATF to expose the frame's key handling to iframes. |
| The IDE's theme follows atf-web's | **done** | **yes, small and generic**: `atf.theme()` and `atf.on('theme', fn)` (a workspace learns that the theme changed). The page hands atf-web's colours to each IDE (`theme`, `onTheme` hooks); the IDE builds its colours and a Monaco theme from them. |
| **AI chat** with a plan's coordinator or an agent harness, and asks in the code | **done** | no: the IDE runs the harness CLIs itself and talks to a coordinator through ATF (`atf plan note` as the human; its `atf plan reply` back), so it works standalone too. Inside atf-web the page adds two hooks: `coordinatorOf` (does the plan's coordinator run: `atf.plans()`) and `showCoordinator` (`atf.goCoordinator`). See the main README, *AI*. |
| **Merge requests**: list, create, review, comment and reply; an AI review by severity, AI on the comment threads | **done** | no: the IDE asks GitLab / GitHub itself (`gh`, GitLab's API with `$GITLAB_TOKEN`, glab's or git's login). See the main README, *Merge requests*. |

## Limits

- One process (and one jdtls) per open folder: memory grows with the number of open IDEs
  (the *IDEs running at most* setting caps it).
- The IDE is fixed to its folder in the workspace (`--fixed-root`): to switch, open another
  folder (a new tab).
- Groovy has no diagnostics or rename (as in the standalone IDE).
