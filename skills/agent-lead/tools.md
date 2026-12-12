# Tools for the lead and the worker

Small command-line tools in `<skill>/tools/` that make the item loop cheap and repeatable in any project. Each one
prints a few lines, not pages, so they save tokens as well as time. They run from anywhere inside the project (the
git top level is the project root) and read one optional settings file, `.agent-lead/config.json`. Without it they
detect what they need: the plan file, and the checks from `package.json` scripts, `tsconfig.json`,
`pyproject.toml`, `Cargo.toml` or `go.mod`.

`<skill>` is this skill's folder: `~/.claude/plugins/cache/agent-lead/agent-lead/<version>/skills/agent-lead` in
Claude Code, `~/.agents/skills/agent-lead` when installed for Codex, Gemini CLI, OpenCode or Cursor (README).
Write the full path into the project's LEAD.md and briefs (section 4, Commands), so workers can run them too.

## Setup in a project (once, during project setup)

1. Run `node <skill>/tools/check.mjs`. If it finds the right checks, nothing else is needed.
2. Otherwise copy `tools/config.example.json` to `.agent-lead/config.json` and keep only the keys that differ from
   the defaults: `plan`, `checks` (each `{ "name", "run" }`), `page` (checklist page title, lede, `sections`),
   `commitPaths`, `progressLog`, `notes` and `sources` (folders `next.mjs` searches), `devUrl`, `reference` (the
   product being matched), `locks`, `map`, `maxWorkers` (no limit unless set), `portBase`, `sharedFiles` (paths every task may append to, such as message catalogs: they never block two workers), `workerSetup` (run in each new worker
   checkout, for example `pnpm install`). Commit it: it is project knowledge, not a secret.
3. Put the commands in LEAD.md section 4.

## The hub (`hub.mjs`, `workflows/hub.md`)

| Command | What it does |
| --- | --- |
| `hub.mjs start [--background] [--port n]` | One local server per project (lead checkout): MCP for every agent at `/mcp/<agent>`, the owner's live checklist page at `/` (team cards on top, edits applied at once). Port 4747 or `config.hub.port`. |
| `hub.mjs wait [agent] [--timeout s]` | Blocks until the agent (default the lead) has unread hub messages, prints them (not marked read) and exits. The lead runs it in the background so a worker's report wakes the session; the lead's Stop hook blocks a stop without it. |
| `hub.mjs status` / `stop` | Every agent on one line (state, task, doing, locks, unread) / stop the server. |
| `hub.mjs stdio [--agent n]` | MCP over stdio; the agent name comes from `hub_join`, the checkout, or `--agent`. Installed as `~/.claude/agent-runs/agent-lead-hub`. |
| `agent-lead-hub <n> [cli]` (= `hub.mjs worker`) | Open worker n: start the hub if down, connect the CLI once (user-level, no name in it), start the CLI in the worker's checkout with the join prompt. No CLI: the one it used last. `--print` shows the command. |
| `agent-lead-hub join <n>` | The join prompt for a worker session that is already open: printed and copied to the clipboard; starts the hub when down; refuses an unregistered worker. `--print` gives JSON. Opens no CLI, so the hub cannot wake that session (Claude Code: the Stop hook's wait still does). |
| `hub.mjs connect [agent]` | The MCP settings for Claude Code, Codex, Gemini, Qwen, Cursor, OpenCode and Amp. |
| `phone.mjs setup \| test \| status \| on \| off \| events <list>` | Optional messages to the owner's phone (e-mail between two mailboxes, iMessage from the Mac, SMS through the Mac, Telegram bot, Twilio SMS or an Android gateway phone) and replies back into the hub; settings in `~/.config/agent-lead/phone.json`. See workflows/hub.md "Phone texts". |
| `hub.mjs send <to> <text> [--as lead]` / `release <agent>` | A message from the shell / drop an agent's locks (`land.mjs` does it after a merge). |

MCP tools: `hub_join` (name yourself; returns `next` and the worker rules), `hub_whoami`, `hub_status` (with `progress` 0 to 100 for the card's bar), `hub_agents`, `hub_send`, `hub_inbox` (waits up to 55 s), `hub_lock`
(all-or-none, waits for a release), `hub_unlock`, `hub_locks`, `hub_board`, `hub_history`, `hub_report`, and for the
lead `hub_assign` and `hub_move`. `hooks/hub-guard.mjs` (Claude Code) refuses an edit to a file another agent holds
and mentions unread messages after each tool.

## The item loop

| Tool | What it does |
| --- | --- |
| `next.mjs [--all]` | The first item not done, in plan order, its brief and the prompt to hand over, its first open part, and the notes and source files that mention its key words, ranked. Run it before writing a brief. |
| `check.mjs [--only a,b]` | Runs the project's checks and prints `OK types · lint · tests 412 passed`, or the first errors of each failing check. The worker runs it before reporting; the lead before every commit. |
| `done.mjs "<item text>" [--status x\|~] [--note …] [--log …]` | Marks an item or part in the plan, adds a note line, logs it, rebuilds the checklist page. Refuses when the text matches more than one item (give more of it, or `--first`). |
| `ship.mjs "<item text>" "<subject>" [--coauthor "Name <email>"]` | Checks, marks the plan, rebuilds the page and commits in one step; stops if a check fails or a `.env` file would be committed; prints the staged files. Trailers also come from `$AGENT_LEAD_COAUTHOR` and the lead's `$AGENT_LEAD_ATTRIBUTION`. `--no-plan "<subject>"` commits without a plan change. |
| `land.mjs <branch> [--abort]` | Merges the worker's branch into the lead branch; runs the checks on a clean merge, or prints every conflict compactly (file, line, ours, theirs) for one-pass resolution. |
| `prompts.mjs [--all] [--worker w] [--missing] [--assign key worker] [--release key]` | Who does what, and each paste-ready prompt, built from the briefs (`Item:`, `Worker:`, `Needs:` lines and `## Files`). `Worker: any` briefs go to free registered workers: the current milestone only, `Needs:` done, no file overlap with another worker's task (`sharedFiles` in the config never count). The choice is kept in `.agent-lead/briefs/.assign.json` until the task is ticked. `--assign` hands a task to a worker by hand (it beats the brief's `Worker:` pin; a busy worker does it after its current task); `--release` gives it back to automatic assignment. Every open task has a prompt (`--task <key> [--worker w]` prints one; a task without a worker names the suggested one: the worker whose task shares its files, else the least busy); `issues` (terminal and page) lists file overlaps (naming the paths both tasks change), idle workers and reports to review; a waiting task's reason names those paths too. Tasks that cannot start yet show why. States: wait, ready, reported, review round, done. `--missing` lists open items without a brief and exits 1. `--json <file>` writes what the checklist page reads. The checklist page shows the same; `done` and `ship` refresh it. |
| `board.mjs apply\|show <dir>` | Applies the owner's changes from the checklist page's menus (`checklist-page.md` 1d): the JSON files Artifact `read_db` saved from the page's "edits" collection. Status goes to the plan's markers, worker to `.assign.json` (through `prompts.mjs`), new workers through `worker.mjs add` (first), oldest first; then it rebuilds the page and prints the `write_db` batch that deletes the handled edits. Handled ids are kept in `.agent-lead/briefs/.board.json`, so nothing is applied twice. `show` changes nothing. |
| `verify.mjs <brief> [--tests-only]` | The mechanical review, no model: report sections, the brief's `## Files` scope, dependencies, plan, `.agent-lead/`, `.env`, secrets in added lines, approved tests, the checks. PASS/FAIL lines, exit 1 on any FAIL. `--tests-only` is the tests-first round: only test files may change, and their hashes are recorded. |
| `map.mjs` | Writes `.agent-lead/repo-map.md`: commands, layout, every source file with its line count and exports. `ship` rebuilds it. |
| `handoff.mjs` | Writes `.agent-lead/handoff.md`: last commits, next item, last status lines, newest briefs, workers. `ship` writes it after each commit. |
| `intake.mjs [--label l] [--to heading] [--dry]` | Appends open GitHub issues (through `gh`, read only) to the plan as items with `#number` and a size tag; skips issues already there. |
| `worker.mjs add\|list\|remove <name>` | Parallel workers in any tool: a worktree, branch, port and run log per worker; `list` shows uncommitted files and run state (running, stale, done). `maxWorkers` (no limit unless set), `portBase` (4100) and `workerSetup` in the config. |
| `../plan-page.mjs` | Builds the checklist page (`checklist-page.md`); `done` and `ship` call it for you. The board's view and page code are in `../board-view.mjs`. |
| `keys.mjs` (module) | Task keys: `M0-3` is the third item of milestone M0, `M0-4a` part a of M0-4, `M0-4.1` a sub-item. The page, `prompts` and `next` show them; every prompt starts with `Task <key>.` Keys follow plan order, so add new items at the end of a milestone once keys are in use. |

## Reading and editing code cheaply

| Tool | What it does |
| --- | --- |
| `outline.mjs <file> [--all] [--grep re]` | Declarations with line ranges (JS/TS, Python, Go, Rust, Swift, Kotlin), or numbered matching lines. Read only the ranges you need. |
| `show.mjs <file> <name>… [--head N]` | Prints one declaration by name, with line numbers. |
| `rep.mjs <file> A-B < new.txt` | Replaces lines A..B with stdin (`A+` inserts, `--delete` removes, `--expect "text"` guards stale line numbers). |
| `snippet.mjs '<code>'` | Runs a TypeScript snippet against the source through Vitest and prints what it logs or returns. |

## Seeing the app and the product being matched

On macOS, automated browser commands use chrome-headless-shell through a local CDP pipe proxy. They do not
launch Chrome/Brave application windows, including commands using the legacy `--headed` option. DOM focus,
real keyboard/pointer input, screenshots, animation, workers, frames, popups and native copy/cut/paste remain
available. Manual sign-in explicitly opens a visible browser; `observe.mjs login` starts it and `login-finish`
transfers the session in memory and closes that dedicated browser. Use the same URL/profile/port options for both.
Never fall back to a browser application or native WebSocket endpoint to recover an automated macOS run.

Keep the browser and driver matched. The verified runtime uses Playwright 1.64.0 with Chromium 156.0.8078.4.
Install it outside project dependencies:

```sh
npm install --prefix ~/.config/agent-lead/browser-runtime --save-exact --ignore-scripts playwright@1.64.0
node ~/.config/agent-lead/browser-runtime/node_modules/playwright/cli.js install chromium --only-shell
```

`AGENT_LEAD_PLAYWRIGHT_ROOT` selects another matching runtime. The helper also checks the shared runtime and
then the project. `~/.config/agent-lead/browser.json` may select a stable headless-shell executable. Profiles
and authentication stay outside Git. Clipboard keys must use `pressKey(page, keys)` from the shared helper;
this bridges HTML, plain text and PNG between the browser and the macOS pasteboard without activation.


| Tool | What it does |
| --- | --- |
| `play.mjs [--url u] [--ready js] step…` | Drives the running app with real pointer and keyboard input through Playwright: `js:`, `click:`, `drag:`, `move:`, `key:`, `type:`, `tap:role:name`, `text:`, `ui`, `wait:`, `shot:`. Fresh browser each run; prints page errors. |
| `observe.mjs start` then `observe.mjs step…` | A browser that stays open on a reference product, with its own profile (a sign-in the user does once is kept): `ui`, `aria`, `measure:`, `tap:`, `hover:`, `menu:`, `pick:`, `fill:`, `shot:`, `shotui:`, `js:` and real input. Steps refuse to run once the tab leaves the reference site. `endpoint` prints the CDP address for other tools. |
| `measure.js` | Browser snippet behind `observe`'s `measure:` step: `measureUI(label)` (sizes, colors, radii, fonts around a label) and `uiMap()` (every control as text). Paste it into any page's console too. |
| `audit-ui.mjs [--url u] [--routes "/,/x"] [--dark]` | Overflow at nine widths (320–1440 px), tap targets under 44 px on a phone, and rendered text contrast under WCAG AA, on every route. Needs only Chrome. |
| `macos/windows.swift "<app>"` | An app's windows (pid, id, title, frame) as JSON lines. |
| `macos/input.swift --pid <pid> click\|drag\|key …` | Real input for native and Electron apps; refuses unless that app is frontmost. |
| `macos/clip.swift set\|get\|types` | The clipboard as HTML or text, to check copy and paste between your app and another. |
| `macos/ax-tree.swift <pid> [max]` | Reads a macOS app's accessibility tree, window by window plus the menu bar, as JSON lines (role, name, value, enabled, frame). Reads in the background; `--foreground` explicitly switches to another Space when that is needed. Requires Accessibility permission for the app running the command. |
| `macos/ax-enable.swift <pid>` | Turns on an Electron app's accessibility tree so tools can read and press its controls. |

The app scanner (`scan.mjs`) moved to its own repo, [scan-tool](https://github.com/MustafaManhal/scan-tool); install it separately when a project matches an existing app.

## Research and shared resources

| Tool | What it does |
| --- | --- |
| `research.py search\|multi\|grep\|read\|note …` | Cheap web research: search, fetch and clean pages into a cache, print only keyword passages; `note` appends a sourced bullet to a notes file. Python standard library only. |
| `ask.mjs "<question>" [--url u] [--file f]` | Hands a small job (summarize a page, draft test data) to a cheaper model: Ollama (cloud or local) or any OpenAI-compatible endpoint, set in `~/.config/agent-lead/llm.env`. Never send secrets or private files. |
| `lock.mjs take\|release\|status <name> <holder>` | A lock for a resource two workers must not share at once (the reference-browser tab, the clipboard, a test database). Put "take the lock, release it when done" in every brief that uses one. |

## Rules

- Tools read and write only inside the project, the plugin's cache folders, `/tmp` and `~/.config/agent-lead`.
- No tool pushes, publishes or signs in. `observe.mjs` never types credentials; the user signs in once in its window.
- Keys live in `~/.config/agent-lead/llm.env` or the environment, never in the repo or a brief.
- A worker may run every tool except `ship.mjs`, `land.mjs` and `done.mjs`, which change the plan or commit. Say so in
  `WORKER.md`.
