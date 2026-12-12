# The hub: the lead, the owner and every worker connected live

The hub is one small local server per project (`tools/hub.mjs`). Every agent connects to it over MCP, and the owner
gets the checklist page live in the browser. It replaces most pasting in Handoff mode:

- **Everyone sees everyone.** Each agent's state (working, waiting, blocked, reported, offline), its task, one line of
  what it is doing, the files it holds locked, and the files its checkout changed that are not landed yet.
- **Messages both ways.** The lead and the owner send instructions to a worker; a worker asks the lead, reports, or
  tells another worker. Messages wait in the hub until the agent reads them (`hub_inbox`).
- **Workers wait for work, or sleep and get woken.** A worker either calls `hub_inbox` with a wait in a loop, or ends
  its turn when the hub can wake it. When the lead (or the owner from the page) assigns its next task, the hub sends
  the worker its prompt and it starts. No pasting.
- **Short file locks.** Before editing a file an agent calls `hub_lock`. If another agent holds it, the call waits
  for the release (seconds) and then grants it. For Claude Code agents a hook also refuses an edit to a file someone
  else holds. `land.mjs` releases a worker's locks when its branch lands.
- **The owner's page.** `http://127.0.0.1:<port>/` is the checklist page, live. On top, a card per agent: the
  lead and every worker, online or not, working / waiting / idle / waiting for a file / reported, the task and its
  title, a progress bar (the worker's own 0 to 100, sent with `hub_status`; full once it reports), the current step, the files it holds, files changed and not landed, unread messages, its CLI, and a
  "Message" box. Below, the checklist as always; its status and worker menus apply at once through the hub (a worker
  picked for a task with an open brief gets the prompt right away; without a brief the lead is asked to write one).
  The page reloads itself when the plan or a brief changes. The cloud copy of the checklist (the published artifact)
  has the same cards as of its last publish: a page on claude.ai cannot reach a server on this computer.

## Phone texts (optional)

The owner can follow the team and answer the lead from their phone. Off until the owner runs
`node <tools>/phone.mjs setup` once in their own terminal (the lead offers it at setup and never turns it on by
itself). The settings, keys included, are saved in `~/.config/agent-lead/phone.json` (mode 600), outside every
repository; the lead never reads them aloud, logs or commits them, and never sends the owner's number to any other
service.

- **Providers.** Free, need internet on the phone (Wi-Fi or mobile data):
  `email`: two mailboxes. A hub mailbox (Gmail with an app password, or any SMTP 465 / IMAP 993 account) sends one
  e-mail per alert to the owner's address and reads the owner's mail from its inbox without marking it read
  (`tools/mail.mjs`). It is one conversation, "[project] agent-lead": each e-mail replies to the newest one
  (In-Reply-To/References), and an answer goes under the owner's own message, in that thread; the thread survives a
  hub restart (`phone-thread.json` next to the settings). Every mail from the owner that does not fail DKIM/DMARC is
  read and answered, whatever its subject.
  `imessage`: the Mac's Messages app, signed in with a second Apple ID (not the iPhone's, or the phone gets no alert),
  sends iMessages through AppleScript; replies are read from `~/Library/Messages/chat.db` with `sqlite3`. macOS asks
  once for Automation (Messages), and the app that runs the hub needs Full Disk Access to read the replies.
  `telegram`: a bot the owner makes with @BotFather; `sendMessage` out, `getUpdates` in, only the owner's chat.
  Plain SMS, no internet needed on the phone: `mac-sms` (free): the Mac's Messages app sends real SMS through an
  iPhone that holds a SIM and has Text Message Forwarding to this Mac (same Apple ID); the owner's other phone gets
  the texts, replies are read from `chat.db` like `imessage`. `twilio`: a Twilio account and number (paid: a free trial sends only
  Twilio's fixed templates, so upgrade first; replies are read by polling the Twilio API, nothing exposed).
  `android`: a spare Android phone with its own SIM running "SMS Gateway for Android" (sms-gate.app) in Local Server
  mode on the same Wi-Fi (free; `POST /message` out, `GET /inbox` in).
- **Alerts** (each can be turned off with `phone.mjs events …`): `finished` a task marked done in the plan,
  `reports` a worker reported a task, `needsYou` any message to `owner` (the lead's questions, approvals and owner
  tasks), `stuck` a worker on a task with no hub call for 20 min or waiting for a file for 15 min, `milestone` every
  task of a milestone done. At most 12 texts an hour (`maxPerHour`).
- **Replies** are read only from the owner's own number, Apple ID or Telegram chat. Plain text goes to the lead as an `answer` from `owner`;
  `2: …` or `worker-2: …` goes to that worker, `all: …` to everyone; `status` answers with each agent's task, progress
  and state; `mute` / `unmute` pause the alerts; `help` lists this. Each reply is acknowledged ("Sent to lead."; by e-mail "Got it. Sent to the lead; the answer comes in this
  thread.", and an e-mail with no text above the quote is answered too).
- **The lead's side.** To reach the owner, `hub_send` to `owner` (kind `question` when an answer is needed): with
  texts on, it reaches the phone. The answer comes back as a hub message from `owner`, so `agent-lead-hub wait` wakes
  the lead for it like any report. The hub reloads the settings every minute: `phone.mjs on|off|events|setup` need no
  restart.

## What locks do and do not do

Each worker has its own checkout, so two workers never write the same file on disk. A lock keeps two agents from
editing the same file in the same few seconds and tells each one who else is in it. It cannot stop two branches
from changing the same lines; that still shows up when the lead lands them. So `hub_lock` also answers with
`alsoChangedBy`: other checkouts that changed the file and have not landed. Use it to keep shared edits small, or
to ask the lead to land one branch first. In a checkout that several agents share, locks are the whole protection.

## Start it (the lead, once per session)

```
node <tools>/hub.mjs start --background     # in the lead checkout; prints the page URL
node <tools>/hub.mjs status                 # every agent, one line each
node <tools>/hub.mjs connect [<agent>]      # MCP settings for each CLI, ready to paste
```

The port is 4747 unless `.agent-lead/config.json` sets `"hub": { "port": n }` (the next free port if taken). The hub
keeps its state in the repository's shared `.git` folder (`agent-lead-hub.json`, `agent-lead-hub-state.json`), so
every worktree finds it, and it survives a restart. A worker's stdio bridge restarts the hub in the lead checkout if
it is down.

## Open a worker: one command, every time

```
agent-lead-hub 1 codex        # worker-1 in Codex
agent-lead-hub 2 devin        # worker-2 in Devin CLI
agent-lead-hub 3 vibe         # worker-3 in Mistral Vibe
agent-lead-hub 1              # worker-1 again, in the CLI it used last
agent-lead-hub join 1         # worker-1's session is already open: the prompt to paste into it
```

Run it in any terminal: after a restart, a closed tab, or to move a worker to another CLI when one runs out of quota.
It starts the hub if it is down, connects that CLI to the hub the first time (a user-level MCP setting with no name
in it, so one CLI can be any worker), opens the worker's checkout and starts the CLI with one prompt: join the hub
as that worker and do what `hub_join` says next. `next` is the task the lead or the owner gave and the worker has
not reported yet, or "wait": an idle worker never picks its own task. Supported: vibe, devin, codex, claude,
gemini, qwen, opencode, cursor-agent; another CLI starts in the checkout with the prompt on the clipboard (connect
it once by hand: `hub.mjs connect` prints the setting).

A session that is already open (started by hand, in an IDE, before the hub existed) needs no new CLI:
`agent-lead-hub join <n>` prints the join prompt, copies it to the clipboard and starts the hub when it is down;
paste it into that session. The session must have the hub's MCP tools (Claude Code started in the worker's checkout
loads them from `.mcp.json`); if `hub_join` is missing, close it and use `agent-lead-hub <n> <cli>`. Such a session
is woken only as the table under "Waking a sleeping worker" says for a CLI opened by hand.

`setup.sh` installs `agent-lead-hub` in `~/.claude/agent-runs/` and, when `~/.local/bin` is on the PATH, there too.

How an agent gets its name: `hub_join` (the prompt calls it), else the checkout it runs in (a registered worker, or
`lead` in the hub's checkout), else `--agent` / `$AGENT_LEAD_AGENT`. A CLI that starts its MCP servers outside the
project still finds the hub: every running hub is listed in `~/.claude/agent-runs/agent-lead-hubs.json`.

- **Claude Code** in the project also reads the committed `.mcp.json`:
  `{"mcpServers":{"agent-lead-hub":{"command":"sh","args":["-c","exec \"$HOME/.claude/agent-runs/agent-lead-hub\" stdio"]}}}`.
- **HTTP only** clients: `http://127.0.0.1:<port>/mcp/<agent>` (the URL names the agent).
- **Cloud agents** (for example a hosted Devin) cannot reach a hub on this Mac. Keep pasting prompts for them; the
  page still shows their tasks.

## The worker loop and the hub's reminders

Workers get one set of rules, `RULES` in `tools/hub-core.mjs`: the MCP instructions on connect, the `rules` field of
`hub_join`, and the hub section of `templates/WORKER.md` say the same thing. It is a loop of seven steps: start (status
with progress), every step (status with a higher progress), between steps (inbox), every edit (lock, edit, unlock),
stuck (question to the lead, state blocked), done (report file, `hub_report`), after the report (wait as told).

The hub does not rely on memory. Every answer a worker gets from a hub tool ends with "HUB REMINDERS (do these now)"
when it skipped something, and in Claude Code the guard hook adds the same lines after any other tool:
- unread messages (with the latest one quoted): call `hub_inbox` now;
- a working card that has not changed for 4 minutes (`STATUS_STALE_MS`): call `hub_status`;
- a working card with no task, or a progress bar still empty after a minute: set them;
- (locks on files git ignores in the worker's checkout, such as `.dev.vars`, are local to that checkout: they never
  block another worker, and the guard hook lets every checkout edit its own copy)
- a file lock held longer than 2 minutes (`LOCK_REMIND_MS`): release it. Resource locks in capitals (`HEAVY-RUN`) and
  locks taken with a longer `minutes` on purpose are not nagged.

Going `idle` or `reported` releases every lock the worker holds, a forgotten lock still expires after its lifetime
(10 minutes by default), and a worker whose session is gone for 10 minutes (`LOCK_OFFLINE_MS`: no hub call and no
heartbeat from its bridge) loses all its locks, even one taken for longer; the hub tells the lead and the worker. The lead gets no reminders except the unread-message line.

## Waking a sleeping worker

Messages go both ways even after a worker's turn has ended.

| How the session runs | How it is woken |
| --- | --- |
| Opened with `agent-lead-hub <n> <cli>` (any CLI) | The CLI runs inside `wake.py`, a pseudo-terminal wrapper. It types one fixed line ("call hub_inbox") into the sleeping session. If the CLI exits (quota, crash, closed), the terminal stays and opens it again on the next instruction. |
| Claude Code opened by hand | The Stop hook makes the worker start `agent-lead-hub wait <name>` in the background; its exit wakes the session. |
| Any other CLI opened by hand, or a cloud agent | Cannot be woken. It must keep calling `hub_inbox`. |

- A message wakes a worker that is idle, waiting, blocked or reported. A worker whose state is still "working" is left
  alone. When it stopped without reporting (out of quota, gave up), the lead calls `hub_wake <worker> <instruction>`.
- Use `hub_wake` only on a worker that really stopped: if its CLI is showing an approval question, the typed Enter
  could answer it.
- Nothing is typed while the owner has unsent text in the input line or typed in the last 20 seconds. The message
  itself is never typed, only the fixed wake line.
- `hub_send`, `hub_assign` and `hub_wake` answer with `delivery`, and `hub_agents` shows `wakeable`.
- `--no-wake` opens a CLI without the wrapper. Without `python3` (or on Windows) there is no wrapper.
- A lead in another CLI gets the same with `agent-lead-hub lead <cli>`.

## The lead's loop with the hub

1. Start of session: `hub.mjs status`, `hub_inbox` (reports, questions, the owner's requests and moves).
2. Give work: `hub_assign` (task key or brief, worker). The worker gets its prompt now if it is waiting, or when it
   next reads its inbox.
3. A `report` message means the worker finished: review as usual (SKILL.md section 2), then either `hub_assign` the
   review round (the next `-N` brief, same worker) or ship and land. `land.mjs` tells the worker it landed.
4. Answer `question` messages with `hub_send` (kind `answer`). Tell the owner with `hub_send` to `owner` only when
   it needs them (a question, an approval, an owner task); the owner reads the page, and with phone texts on, the
   message also reaches their phone.
5. The owner's changes and assignments on the page come in as `info` and `instruction` messages from `owner`. Plan marker
   changes made from the page are in the lead checkout: commit them with the next `ship` (or `done.mjs`).
6. **Keep listening.** The workers reach the lead through the hub, but nothing wakes an idle session by itself. Before
   every stop, start `agent-lead-hub wait` (= `hub.mjs wait`) in the background (Claude Code: Bash with
   `run_in_background: true`). It blocks until the lead has unread messages, prints them and exits, and the exit
   wakes the session: call `hub_inbox`, handle every message (review a report at once), then start the wait again.
   In Claude Code the plugin's Stop hook enforces this: it blocks the lead's stop while lead messages are unread or
   no wait is running. `hub.mjs wait worker-2` works the same for any agent; `--timeout s` ends it early.

## Worker rules (WORKER.md repeats them)

An agent shows online while its session is open (its MCP bridge pings every 30 s), even during long steps with no hub call.

`hub_status` at each step with `progress` (0 to 100), `hub_lock` before an edit and `hub_unlock` right after, `hub_inbox` between steps,
`hub_report` when done, then do what its answer says: stop (the hub can wake this session) or `hub_inbox` with
`wait_seconds` 50 again and again until the next instruction.

## Cost

A sleeping worker that can be woken costs nothing. One that cannot makes one short tool call about every 50 seconds:
stop it (Esc) when there is no work for it for a while; its messages wait in the hub.
