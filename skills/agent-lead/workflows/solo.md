# Solo workflow: the lead does all the work

There is no worker. You plan, build, test, check in the app, review your own diff and commit, item by item, with
the same checklist, docs, tools and ship steps as the other workflows. Use it when the user wants only the lead to
work: no second agent to run or pay for, a small project, a quick fix batch, or a worker CLI that is not available.

## What stays the same

- The track (Full or Light), the six docs or the Light plan, the checklist order and the focus rule: finish the
  phase you are in before the next one starts.
- `next.mjs` to pick the item, `check.mjs` for the checks, `ship.mjs` to commit and tick the item, the status line,
  LEAD.md's "Current state", the checklist page and its republish after each ship.
- Research (`research.md`) and in-app checks (`playwright.md`): you do them yourself now.
- Never push, open a pull request, deploy or publish unless the user asks for that action.

## What changes

| Other workflows | Solo |
| --- | --- |
| A worker checkout and branch | You work in the lead checkout, on the lead branch (or a feature branch the user names). `land.mjs` is not needed. |
| A brief for every item before the loop starts (SKILL.md 2b) | Briefs are optional. `next.mjs` prints the item and the files to read; write a short plan in your head or in the conversation instead. Skip `prompts.mjs --missing`. Write a brief only for an item you want to hand to a worker later. |
| The worker builds; the lead reviews | You build, then review your own diff against `review.md` before you ship. Run `tools/verify.mjs` only when the item has a brief. |
| Review rounds as files (`<brief>-2.md`) | Fix what your review finds in place, then review again. |
| `Co-Authored-By: <worker>` trailer | No worker trailer. Use your own attribution line if your instructions give one. |
| Worker chain, models by item size | Not used. Note `Worker: none (Solo)` in LEAD.md. |

## The loop for one item

1. **Pick** the next item in checklist order (`node <skill>/tools/next.mjs`). Split a big item into parts a, b, c in
   the checklist first and tell the user the split.
2. **Read just enough**: the repo map (`.agent-lead/repo-map.md`), the doc sections the item implements, the files it
   touches. Use `outline`, `show` and `snippet` instead of reading whole large files.
3. **Build it.** For a `{hard}` item with real logic, write the failing tests from the spec first, then the code
   that makes them pass. Keep the change to the item: findings that belong elsewhere become new checklist items.
4. **Check it**: the project's checks (`node <skill>/tools/check.mjs` or LEAD.md's command), then the change in the
   running app with real input (`playwright.md`) when it has a screen.
5. **Review your own diff** with `review.md` as if a worker wrote it: `git diff` against the spec, the done-when,
   tests that would fail without the change, no leftovers, no unrelated edits. Fix and check again until it passes.
6. **Ship** (SKILL.md section 3, steps 1-3 and 6-8): `node <skill>/tools/ship.mjs "<item text>" "<subject>"` without
   `--coauthor`. The status line's cost field says `lead (Solo)`.
7. **Tell the user** what landed, the new totals and the next item, then go on to it unless the user said to stop
   after each item.

## Switching

To move to Handoff or Pane later, write the briefs for the open items (SKILL.md 2b), fill LEAD.md's worker chain and
worker checkout, and record the switch and its date in LEAD.md section 1. To move to Solo, record it the same way;
open briefs stay as notes for the items they cover.
