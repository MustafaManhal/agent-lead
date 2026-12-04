# The checklist page

Every project the lead runs gets a checklist page: one HTML page built from the implementation plan, so the user
can see progress at a glance and so can anyone they share it with. It shows the overall percent and counts, the next
item, a row of milestone buttons with their progress, and one card per milestone. Finished milestones, and the
finished items inside open ones, fold away. Long item notes sit behind "Details". Expand all, Collapse all and Hide
done work in any browser, and the page keeps which cards were open. It has light and dark themes and fits a phone.

It is part of the workflow, not an extra: set it up on the first `/lead`, rebuild it every time the checklist
changes, republish it with every ship, and give the user the link with every progress report.

## 1. Ask once (project setup)

The page is published under the user's account, so ask before the first publish. Use one AskUserQuestion (with the
setup questions if a slot is free, otherwise right after them):

- "Publish a private checklist page (recommended)": built from the plan and published with the Artifact tool to
  one link that stays the same. Private: only the user can open it until they share it from the page's Share menu.
- "Keep it as a local file": `.agent-lead/checklist.html`, rebuilt the same way; the user opens it in a browser.
- "No checklist page": the plan file is enough.

Without the Artifact tool (any lead that is not Claude Code), offer only the last two. Record the answer in LEAD.md section 2 ("Checklist page": the
URL, `local: .agent-lead/checklist.html`, or `declined <date>`). An existing project whose LEAD.md has no such row
gets the question once, at the start of the next session. A user who declined is not asked again unless they bring
it up.

## 1b. Workers on the page

With briefs in `.agent-lead/briefs/`, the page shows who does what (`tools/prompts.mjs`), top to bottom:

- **Needs attention** (only when there is something): the issues `prompts.mjs` finds, in plain words. Tasks that
  share files with a task in progress ("M2-4, M2-5 share files with M2-3 (worker-1): worker-1 takes them after M2-3,
  one at a time"), workers with nothing they can start and why, reports waiting for the lead's review.
- **Progress** and the next task.
- **Workers**: one row per worker (its task now with a Copy button, then what follows it), the tasks not assigned
  yet (folded), and on the owner's board an **Add a worker** form.
- The milestones: only the one in progress is open; each task is one row (status, key, title, worker, Copy) with the
  prompt and the task's details folded under it.

**Every open task has its prompt ready to copy**, waiting ones too: a task with a worker names that worker; a task
without one names the suggested worker (the worker whose task shares its files, since the two cannot run side by side;
else the least busy one) and says so ("prompt for worker-1"). Copying that prompt on the owner's board gives the task
to that worker, so the plan matches what was sent. A waiting task's label keeps its reason ("needs M1-2", "files
overlap M1-3a (worker-2)"): copying it early is the owner's call. A reported task shows "the lead reviews it"; a review
round replaces the prompt with the round's; a ticked task keeps only who did it. `done` and `ship` rebuild all of it.
Prompts hold file paths (the home folder is written as `~`): fine on a private page, worth a look before sharing it.

## 1c. Task keys
Every item and part shows its key (`M0-3`, `M0-4a`; `tools/keys.mjs`), the prompts start with `Task <key>.`, and
each item has the key as its anchor (`…#M0-3`). Use the key whenever you name a task to the user, in briefs and in
status lines, so everyone means the same task. Keys follow plan order: add new items at the end of a milestone.

## 1d. The owner's board: status and worker menus

Published with the `db` and `user` capabilities (section 3), the page is the owner's board. Each task has a status
menu (Not started, In progress, Done), each open brief a worker menu (Automatic or a worker's name), and the Workers
panel an **Add a worker** form (any number of workers; a new one shows at once and can be given tasks). A change is
saved in the page's own database at once and shows on the page as waiting for the lead, with Undo, until the lead
applies it. The plan stays the one source of truth: the lead applies the changes, then republishes.

- **Sync** at the start of every session, whenever the user says the board changed, before handing out prompts, and
  before every ship:
  1. Artifact `read_db` on the page's URL: `db_op` "list", `collection` "edits", `out_dir` a fresh folder in your
     scratchpad. No files means nothing changed.
  2. `node <skill>/tools/board.mjs apply <out_dir>`: status changes go to the plan's markers (`setStatus`), worker
     changes to `.agent-lead/briefs/.assign.json` (`prompts.mjs --assign` or `--release`), new workers to
     `tools/worker.mjs add <name>` (a worktree next to the repository, branch `agent-lead/<name>`, the next free port,
     `workerSetup`; made before the same sync's assignments), the page is rebuilt. It
     prints what it set or skipped, then the `write_db` batches.
  3. Republish the page to the same URL, then delete the handled edits: Artifact `write_db`, `db_op` "batch", the
     printed `writes` (50 per call). Republish first, so the page never shows a change as undone.
  4. Commit the plan change with the next ship, or alone (`chore(lead): board sync`) when nothing ships.
- **What the owner's change means:**
  - A status set to Done ticks the item or part, like `done.mjs`. The lead still reviews and ships the work: a task
    the owner ticked without a ship gets a line in `status.md` saying so.
  - A worker picked for a task is the owner's assignment: it beats the brief's `Worker:` line and automatic
    assignment. A worker given a second task does it after its first (queued), never instead of it.
  - "Automatic" gives the task back to `prompts.mjs` (the brief's pin, else the next free worker).
  - A worker added on the page is registered with its own checkout and port. Tell the owner where its checkout is;
    if `workerSetup` failed there, run it yourself (or ask the owner to, with `! <command>`).
- `board.mjs show <out_dir>` prints the same without changing anything. Handled edit ids are kept in
  `.agent-lead/briefs/.board.json`: an edit applied but not yet deleted is never applied twice.
- Without the capabilities, in local file mode or for a viewer who cannot write, the page is read-only.

## 2. Build

```bash
node <skill>/plan-page.mjs <plan.md> .agent-lead/checklist.html --title "<Project> plan" [--lede "<one sentence>"] [--sections "<regex>"]
```

- `<skill>` is this skill's folder: the plugin cache path in Claude Code
  (`~/.claude/plugins/cache/agent-lead/agent-lead/<version>/skills/agent-lead`), or `~/.agents/skills/agent-lead`
  in other agents.
- Markers: `- [x]` done, `- [~]` in progress, `- [ ]` not started; indented lines continue an item; inline
  `[x] a. …` markers are the item's parts and show as a list with their own status.
- Milestones are `##` sections that hold items, or `###` headings named like `M1. …`, `Phase 2 — …`, `Milestone 3:`.
  `###` headings (or a short plain line right before items) group items inside one. `--sections` keeps only the
  `##` sections whose title matches, for plans that mix milestones with other chapters.
- The title defaults to the plan's `#` heading and the lede to its first paragraph; give both when those read like
  internal notes.
- It prints `{ out, sections, done, partial, todo, percent, prompts, next, nextKey }`: use those numbers in your report
  to the user.
- `checklist.html` is a build output: keep it out of git (`.git/info/exclude`), or commit it if the project's own
  tooling expects it in the repo.
- A project with its own page script keeps it; prefer pointing that script at `plan-page.mjs` (copy it into the
  project and call it from a small wrapper), so every project gets the same page and the same fixes.

## 3. Publish and keep it current

- **First publish:** Artifact tool, `file_path` the built page, `icon: "checklist"`, `capabilities: {db: {}, user: {}}`
  (the owner's board, section 1d), a one-sentence `description` ("<Project>'s implementation checklist: progress,
  who does what, one card per milestone."). Put the returned URL in LEAD.md section 2 and tell the user it is
  private until they share it. Republishes omit `capabilities` (the stored ones carry over); a page first published
  without them gets them once, on its next republish.
- **Rebuild** the local file after every checklist change (`done` and `ship` do it). **Republish** to the same URL
  once per ship (step 7 in SKILL.md) and after every board sync; splits, new items and reorders go out with the next
  ship.
- **Another session or another device published in between** and the publish is refused: the page is generated, so
  read the live version once (Artifact `read`), check that the plan file is the newer source, and publish your
  rebuilt page again. Never hand-edit the published HTML; change the plan and rebuild.
- **In the report to the user:** the items that changed, the new totals (`done / in progress / not started`), the
  next item, and the link.
- **Local file mode:** rebuild the same way and give the path; offer `open .agent-lead/checklist.html` (macOS) or
  the platform's equivalent.

## 4. What the page must stay

Generated, never edited by hand. One source of truth: the plan file; the owner's board changes reach it through
`board.mjs`. No secrets, internal URLs with tokens, or personal data in the plan text it shows, because a shared link
exposes it. Anyone the page is shared with can read the board's database; only people who can edit the page change it.
