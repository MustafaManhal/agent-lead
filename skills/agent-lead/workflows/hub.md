# The hub: the lead, the owner and every worker connected live

The hub is one small local server per project (`tools/hub.mjs`). Every agent connects to it over MCP, and the owner
gets a live board in the browser. It replaces most pasting in Handoff mode:

- **Everyone sees everyone.** Each agent's state (working, waiting, blocked, reported, offline), its task, one line of
  what it is doing, the files it holds locked, and the files its checkout changed that are not landed yet.
- **Messages both ways.** The lead and the owner send instructions to a worker; a worker asks the lead, reports, or
  tells another worker. Messages wait in the hub until the agent reads them (`hub_inbox`).
- **Workers wait for work.** A worker that finished calls `hub_inbox` with a wait in a loop. When the lead (or the
  owner from the board) assigns its next task, the hub sends the worker its prompt and it starts. No pasting.
- **Short file locks.** Before editing a file an agent calls `hub_lock`. If another agent holds it, the call waits
  for the release (seconds) and then grants it. For Claude Code agents a hook also refuses an edit to a file someone
  else holds. `land.mjs` releases a worker's locks when its branch lands.
- **The owner's board.** `http://127.0.0.1:<port>/`: three columns (Not started, In progress, Done) from the plan's
  markers, and a bar of worker cards. Drag a task to a column to change its marker. Drop it on a worker to give it
  to them: with an open brief the hub records the assignment (`prompts.mjs --assign`) and sends the prompt; without
  one it asks the lead to write the brief first. "Add worker" runs `worker.mjs add`. Messages to any agent from the
  page.

## What locks do and do not do

Each worker has its own checkout, so two workers never write the same file on disk. A lock keeps two agents from
editing the same file in the same few seconds and tells each one who else is in it. It cannot stop two branches
from changing the same lines; that still shows up when the lead lands them. So `hub_lock` also answers with
`alsoChangedBy`: other checkouts that changed the file and have not landed. Use it to keep shared edits small, or
to ask the lead to land one branch first. In a checkout that several agents share, locks are the whole protection.

## Start it (the lead, once per session)

```
node <tools>/hub.mjs start --background     # in the lead checkout; prints the board URL
node <tools>/hub.mjs status                 # every agent, one line each
node <tools>/hub.mjs connect [<agent>]      # MCP settings for each CLI, ready to paste
```

The port is 4747 unless `.agent-lead/config.json` sets `"hub": { "port": n }` (the next free port if taken). The hub
keeps its state in the repository's shared `.git` folder (`agent-lead-hub.json`, `agent-lead-hub-state.json`), so
every worktree finds it, and it survives a restart. A worker's stdio bridge restarts the hub in the lead checkout if
it is down.

## Connect each agent (once per agent)

An agent's hub name comes from its checkout: a registered worker's name (`worker.mjs`), `lead` in the hub's own
checkout. `--agent <name>` overrides it.

- **Claude Code**: commit `.mcp.json` to the project (every worktree gets it):
  `{"mcpServers":{"agent-lead-hub":{"command":"sh","args":["-c","exec \"$HOME/.claude/agent-runs/agent-lead-hub\" stdio"]}}}`.
  Each session asks once to allow the project server.
- **Codex, Gemini CLI, Qwen Code, OpenCode, Cursor, Amp, others**: `hub.mjs connect` prints the line for each. Stdio
  (`agent-lead-hub stdio`, run from the checkout) works in every CLI; HTTP is `http://127.0.0.1:<port>/mcp/<agent>`.
- **Cloud agents** (for example a hosted Devin) cannot reach a hub on this Mac. Keep pasting prompts for them; the
  board still shows their tasks.

## The lead's loop with the hub

1. Start of session: `hub.mjs status`, `hub_inbox` (reports, questions, the owner's requests and moves).
2. Give work: `hub_assign` (task key or brief, worker). The worker gets its prompt now if it is waiting, or when it
   next reads its inbox.
3. A `report` message means the worker finished: review as usual (SKILL.md section 2), then either `hub_assign` the
   review round (the next `-N` brief, same worker) or ship and land. `land.mjs` tells the worker it landed.
4. Answer `question` messages with `hub_send` (kind `answer`). Tell the owner with `hub_send` to `owner` only when
   it needs them; the owner reads the board.
5. The owner's board moves and assignments come in as `info` and `instruction` messages from `owner`. Plan marker
   changes made from the board are in the lead checkout: commit them with the next `ship` (or `done.mjs`).

## Worker rules (WORKER.md repeats them)

`hub_status` at each step, `hub_lock` before an edit and `hub_unlock` right after, `hub_inbox` between steps,
`hub_report` when done, then `hub_inbox` with `wait_seconds` 50 again and again until the next instruction.

## Cost

A waiting worker makes one short tool call about every 50 seconds. Stop a worker (Esc in its session) when there is
no work for it for a while; its messages wait in the hub.
