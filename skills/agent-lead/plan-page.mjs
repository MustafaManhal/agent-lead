#!/usr/bin/env node
// Turns a markdown checklist (the implementation plan) into one self-contained HTML page: overall progress, the
// next item, and one collapsible card per milestone. Finished milestones and finished items fold away. No
// dependencies.
//
//   node plan-page.mjs <plan.md> [out.html] [--title "Project plan"] [--lede "One sentence."] [--sections "<regex>"]
//                      [--prompts prompts.json]   worker prompts from tools/prompts.mjs: shown at each task with a
//                                                 Copy button, and in a "Workers" panel at the top (who does what)
//                      [--agents team.json]       the team strip (team-view.mjs): one card per agent, as of the snapshot;
//                                                 served by the hub, the page follows the team live
//
// The board (board-view.mjs): published with the db and user capabilities, the page lets the owner set each task's
// status and pick the worker for each brief. The page saves those changes in its db; tools/board.mjs applies them to
// the plan and the assignments, and the page shows them as waiting for the lead until then. Without the
// capabilities (or for a viewer who cannot write) the page is read-only.
//
// Markers: "- [x]" done, "- [~]" in progress, "- [ ]" not started. Indented lines continue an item. Inline
// "[x] a. …" markers inside an item are its parts. "## …" headings are milestones (only those that hold items, or
// those matching --sections); "### …" headings, or a short plain line right before items, group items inside one.
// Every item shows its task key (tools/keys.mjs): "M0-3" is the third item of milestone M0, "M0-4a" a part of M0-4.
// Prints a JSON summary: { out, sections, done, partial, todo, percent, prompts, next, nextKey }.
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { boardClient, boardView } from './board-view.mjs'
import { teamClient, teamView } from './team-view.mjs'
import { keyFor, planKeys } from './tools/keys.mjs'

const args = process.argv.slice(2)
const flag = (name) => {
  const at = args.indexOf(name)
  return at >= 0 ? args.splice(at, 2)[1] : null
}
const titleArg = flag('--title')
const ledeArg = flag('--lede')
const sectionsArg = flag('--sections')
const promptsArg = flag('--prompts')
const agentsArg = flag('--agents')
const [src, out = src?.replace(/\.md$/i, '') + '.html'] = args
if (!src) {
  console.error('usage: node plan-page.mjs <plan.md> [out.html] [--title "…"] [--lede "…"] [--sections "<regex>"]')
  process.exit(2)
}
const sectionFilter = sectionsArg ? new RegExp(sectionsArg) : null

const STATUS = { x: 'done', '~': 'partial', ' ': 'todo' }
const LABEL = { done: 'Done', partial: 'In progress', todo: 'Not started' }
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const inline = (s) =>
  esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[(x|~| )\]/g, (_, m) => `<i class="dot ${STATUS[m]}" title="${LABEL[STATUS[m]]}"></i>`)

// Worker prompts (tools/prompts.mjs --json): each one belongs to the plan item its brief names.
let PROMPT_DATA = null
try {
  if (promptsArg) PROMPT_DATA = JSON.parse(readFileSync(promptsArg, 'utf8'))
} catch {}
const PROMPTS = PROMPT_DATA?.entries ?? []
// Older prompts.json files list workers as plain names.
const WORKERS = (PROMPT_DATA?.workers ?? [])
  .map((w) => (typeof w === 'string' ? { name: w, where: `Work only in your own checkout (${w}).` } : w))
  .filter((w) => w && typeof w.name === 'string')
const normText = (s) => s.toLowerCase().replace(/[`*]/g, '').replace(/\s+/g, ' ')
const promptsOf = (i) => PROMPTS.filter((p) => normText(i.text).includes(normText(p.item)))
const keyChip = (k) => (k ? `<span class="key">${esc(k)}</span>` : '')

// ---- Parse ----------------------------------------------------------------------------------------------------
const lines = readFileSync(src, 'utf8').split('\n')
let docTitle = titleArg
let lede = ledeArg
const sections = []
let section = null
let group = null
let item = null
for (let i = 0; i < lines.length; i++) {
  const line = lines[i].replace(/\s+$/, '')
  const h = /^(#{1,3})\s+(.*)$/.exec(line)
  if (h) {
    item = null
    if (h[1] === '#') {
      docTitle ??= h[2]
      continue
    }
    if (h[1] === '##') {
      section = { title: h[2], groups: [] }
      group = { name: '', items: [] }
      section.groups.push(group)
      sections.push(section)
    } else if (section) {
      group = { name: h[2], items: [] }
      section.groups.push(group)
    }
    continue
  }
  const it = /^(\s*)- \[(x|~| )\]\s+(.*)$/.exec(line)
  if (it && section) {
    item = { status: STATUS[it[2]], text: it[3], depth: Math.floor(it[1].length / 2) }
    group.items.push(item)
    continue
  }
  if (item && /^\s{2,}\S/.test(line)) {
    item.text += ' ' + line.trim()
    continue
  }
  item = null
  if (!line.trim()) continue
  if (!section) {
    // The first plain paragraph under the title is the page's lede, unless one was given.
    if (lede === null && docTitle && !/^[-*|>]/.test(line)) lede = line.trim()
    continue
  }
  const next = lines.slice(i + 1).find((l) => l.trim())
  const isLabel = line.length <= 60 && !/[.:;,]$/.test(line) && !/^[-*|>]/.test(line) && /^\s*- \[/.test(next ?? '')
  if (isLabel) {
    group = { name: line.trim(), items: [] }
    section.groups.push(group)
  }
}

// Task keys, matched to the parsed items by their full text (both parsers join continuation lines the same way).
const KEYS = planKeys(lines.join('\n'))
const keyOf = (i) => KEYS.find((k) => k.text === i.text)?.key ?? null
const partKey = (i, n) => KEYS.find((k) => k.text === i.text)?.parts[n]?.key ?? null

// A milestone is a "##" section, or a "###" group named like one ("### M1. Accounts", "### Phase 2 — …").
const MILESTONE = /^(Phase|Milestone|Stage|Sprint|M|P)\s*(\d+)\s*[.—–:-]\s*(.*)$/i
const units = sections
  .filter((s) => (sectionFilter ? sectionFilter.test(s.title) : true))
  .flatMap((s) => {
    const named = s.groups.filter((g) => MILESTONE.test(g.name))
    if (!named.length) return [s]
    const loose = s.groups.filter((g) => !MILESTONE.test(g.name))
    return [...(loose.some((g) => g.items.length) ? [{ ...s, groups: loose }] : []), ...named.map((g) => ({ title: g.name, groups: [{ ...g, name: '' }] }))]
  })
const milestones = units
  .filter((s) => s.groups.some((g) => g.items.length))
  .map((s, index) => {
    const m = MILESTONE.exec(s.title)
    const numbered = /^(\d+)\.\s+(.*)$/.exec(s.title)
    const tag = m ? `${m[1].length <= 1 ? m[1].toUpperCase() : m[1][0].toUpperCase()}${m[2]}` : numbered ? numbered[1] : String(index + 1)
    return { ...s, tag, name: m ? m[3] : numbered ? numbered[2] : s.title, id: `s-${index}` }
  })

// An item's text splits into its lead and its parts at the inline markers.
function splitParts(text) {
  const pieces = text.split(/\[(x|~| )\]\s*/)
  const lead = pieces[0].replace(/\*\*In order:\*\*\s*$/i, '').trim()
  const parts = []
  for (let i = 1; i < pieces.length; i += 2) parts.push({ status: STATUS[pieces[i]], text: pieces[i + 1].trim() })
  return { lead, parts }
}
// The first sentence (or the first 170 characters) is what a reader scans; the rest folds into "Details".
// The plan's size tags (`{easy}`, `{hard}`) are for the lead: the page shows them as a small label, never as text.
const SIZE = /\s*`?\{(easy|hard)\}`?/g
const sizeOf = (text) => /`?\{(easy|hard)\}`?/.exec(text)?.[1] ?? null
function headline(text) {
  text = text.replace(SIZE, '').trim()
  const m = /^(.{20,170}?[.!?])(\s|$)/.exec(text)
  if (m) return { head: m[1], rest: text.slice(m[1].length).trim() }
  if (text.length <= 190) return { head: text, rest: '' }
  const cut = text.lastIndexOf(' ', 170)
  return { head: text.slice(0, cut) + ' …', rest: text.slice(cut).trim() }
}

const count = (items) => {
  const c = { done: 0, partial: 0, todo: 0 }
  for (const i of items) c[i.status]++
  return c
}
const itemsOf = (s) => s.groups.flatMap((g) => g.items)
const all = milestones.flatMap(itemsOf)
const total = count(all)
const pct = (c) => {
  const n = c.done + c.partial + c.todo
  return n ? Math.round(((c.done + c.partial / 2) / n) * 100) : 0
}
const stateOf = (c) => (c.partial + c.todo === 0 ? 'done' : c.done + c.partial ? 'partial' : 'todo')
// The next item is the first one not done, in plan order (the checklist is worked top to bottom).
const nextItem = all.find((i) => i.status !== 'done') ?? null
const nextSection = nextItem ? milestones.find((s) => itemsOf(s).includes(nextItem)) : null
const inProgress = all.filter((i) => i.status === 'partial' && i !== nextItem)

// ---- Board ----------------------------------------------------------------------------------------------------
// The data the page embeds (board-view.mjs): every task's status, the workers, and every brief with its prompt and a
// template for any worker the owner picks. The build renders it with the same functions the page uses.
const tasks = []
for (const i of all) {
  const k = keyOf(i)
  if (!k) continue
  tasks.push({ key: k, status: i.status })
  splitParts(i.text).parts.forEach((p, n) => {
    const pk = partKey(i, n)
    if (pk) tasks.push({ key: pk, status: p.status, parent: k })
  })
}
const briefs = PROMPTS.map((p) => ({
  brief: p.brief,
  key: p.key ?? keyFor(KEYS, p.item),
  title: inline(headline(p.item).head),
  items: [],
  worker: p.worker ?? null,
  state: p.state,
  openState: p.openState ?? (p.state === 'done' || p.state === 'wait' ? 'ready' : p.state),
  round: p.round ?? 1,
  now: Boolean(p.now),
  started: Boolean(p.started),
  needs: p.needs ?? [],
  waitFor: p.waitFor ?? null,
  ...(p.overlap ? { overlap: p.overlap } : {}),
  forWorker: p.forWorker ?? p.worker ?? null,
  prompt: p.prompt ?? null,
  template: p.template ?? null,
}))
for (const i of all) {
  const k = keyOf(i)
  if (k) for (const p of promptsOf(i)) briefs[PROMPTS.indexOf(p)].items.push(k)
}
const BOARD = { v: 1, at: PROMPT_DATA?.at ?? null, next: nextItem ? keyOf(nextItem) : null, workers: WORKERS, tasks, briefs, applied: PROMPT_DATA?.applied ?? [], issues: PROMPT_DATA?.issues ?? [] }
const V = boardView()
const VIEW = V.resolve(BOARD, [])
const RO = { editable: false, names: VIEW.workerNames }
const statusSlot = (k, status, part, next = false) =>
  `<span class="st${part ? ' part' : ''}"${k ? ` data-status-of="${esc(k)}"` : ''}>${V.statusHtml({ key: k, status, next, part })}</span>`

// ---- Render ---------------------------------------------------------------------------------------------------
const bar = (c, cls = 'bar') => {
  const n = c.done + c.partial + c.todo || 1
  const label = `${c.done} done, ${c.partial} in progress, ${c.todo} not started`
  return `<div class="${cls}" role="img" aria-label="${label}"><span class="done" style="width:${(c.done / n) * 100}%"></span><span class="partial" style="width:${(c.partial / n) * 100}%"></span></div>`
}

function renderItem(i) {
  const { lead, parts } = splitParts(i.text)
  const { head, rest } = headline(lead || (parts[0]?.text ?? ''))
  const openPart = parts.find((p) => p.status !== 'done')
  const partList = parts.length
    ? `<ol class="parts">${parts
        .map((p, n) => {
          const h = headline(p.text)
          const cls = p === openPart && i === nextItem ? `${p.status} now` : p.status
          const k = partKey(i, n)
          const head = k ? h.head.replace(/^[a-z][.)]\s+/i, '') : h.head
          return `<li class="${cls}" id="${esc(k ?? '')}">${statusSlot(k, p.status, true)}<span>${keyChip(k)}${inline(head)}</span></li>`
        })
        .join('')}</ol>`
    : ''
  const fullParts = parts.filter((p) => headline(p.text).rest)
  const details =
    rest || fullParts.length
      ? `<details class="more"><summary>Details</summary>${rest ? `<p>${inline(rest)}</p>` : ''}${fullParts
          .map((p) => `<p><i class="dot ${p.status}"></i>${inline(p.text)}</p>`)
          .join('')}</details>`
      : ''
  const doneParts = parts.filter((p) => p.status === 'done').length
  const tally = parts.length ? `<span class="ptally">${doneParts}/${parts.length} parts</span>` : ''
  const size = sizeOf(i.text)
  const sizeTag = size ? `<span class="size ${size}" title="Size the lead gave this task">${size}</span>` : ''
  // The task's briefs sit at the task: open ones with the prompt to paste, finished ones with who did them.
  const cls = `item ${i.status}${i === nextItem ? ' next' : ''}${i.depth ? ' sub' : ''}`
  const k = keyOf(i)
  const prompts = k && briefs.some((b) => b.items.includes(k)) ? `<div class="briefs" data-briefs-of="${esc(k)}">${V.taskBriefsHtml(VIEW, k, RO)}</div>` : ''
  return `<li class="${cls}"${k ? ` id="${esc(k)}"` : ''}>${statusSlot(k, i.status, false, i === nextItem)}<div class="body"><p class="head">${keyChip(k)}${inline(head)}${tally}${sizeTag}</p>${partList}${details}${prompts}</div></li>`
}

function renderGroup(g) {
  if (!g.items.length) return ''
  const done = g.items.filter((i) => i.status === 'done')
  const rest = g.items.filter((i) => i.status !== 'done')
  const doneBlock = done.length
    ? rest.length
      ? `<details class="done-items"><summary>${done.length} done</summary><ul class="items">${done.map(renderItem).join('')}</ul></details>`
      : `<ul class="items">${done.map(renderItem).join('')}</ul>`
    : ''
  return `<div class="group">${g.name ? `<h3>${inline(g.name)}</h3>` : ''}${doneBlock}${rest.length ? `<ul class="items">${rest.map(renderItem).join('')}</ul>` : ''}</div>`
}

const sectionHtml = milestones
  .map((s) => {
    const c = count(itemsOf(s))
    const state = stateOf(c)
    // Only the milestone in progress opens by default: the rest fold to one line each.
    const open = s === nextSection || (!nextSection && state !== 'done') ? ' open' : ''
    return `<details class="milestone ${state}${s === nextSection ? ' current' : ''}" id="${s.id}"${open}>
<summary><span class="tag">${esc(s.tag)}</span><span class="name">${inline(s.name)}</span><span class="tally">${c.done}<small>/${c.done + c.partial + c.todo}</small></span>${bar(c, 'bar slim')}</summary>
<div class="content">${s.groups.map(renderGroup).join('')}</div>
</details>`
  })
  .join('\n')

const nav = milestones
  .map((s) => {
    const c = count(itemsOf(s))
    return `<a href="#${s.id}" class="${stateOf(c)}${s === nextSection ? ' current' : ''}" title="${esc(s.name)}: ${c.done} of ${c.done + c.partial + c.todo} done"><b>${esc(s.tag)}</b>${bar(c, 'bar tiny')}</a>`
  })
  .join('')

const nextHtml = nextItem
  ? (() => {
      const { lead, parts } = splitParts(nextItem.text)
      const openPart = parts.find((p) => p.status !== 'done')
      const what = openPart ? `${headline(lead).head} — ${headline(openPart.text).head}` : headline(lead).head
      const k = openPart ? partKey(nextItem, parts.indexOf(openPart)) : keyOf(nextItem)
      return `<a class="next-card" href="#${esc(k ?? nextSection.id)}"><span class="eyebrow">Next up · ${esc(nextSection.tag)} ${inline(nextSection.name)}</span><span class="what">${keyChip(k)}${inline(what)}</span>${
        inProgress.length ? `<span class="also">Also in progress: ${inProgress.length} item${inProgress.length > 1 ? 's' : ''}</span>` : ''
      }</a>`
    })()
  : `<div class="next-card all-done"><span class="eyebrow">Next up</span><span class="what">Every item is done.</span></div>`

// The Workers panel (who does what) and the bar for the owner's changes are rendered by board-view.mjs.
const panelHtml = briefs.length ? `<section class="panel" id="workers" aria-label="Workers">${V.panelHtml(VIEW, RO)}</section>` : ''
const attention = V.issuesHtml(VIEW)
const attentionHtml = `<section class="attention" id="attention" aria-label="Needs attention"${attention ? '' : ' hidden'}>${attention}</section>`
const openBriefs = VIEW.briefs.filter((b) => b.state !== 'done').length
const clientCode = `(${String(teamClient)})((${String(teamView)})());\n(${String(boardClient)})((${String(boardView)})())`
let TEAM = null
if (agentsArg) {
  try {
    TEAM = JSON.parse(readFileSync(agentsArg, 'utf8'))
  } catch {}
}
const teamHtml = TEAM && TEAM.agents && TEAM.agents.length ? teamView().html(TEAM, { live: false, now: TEAM.at }) : ''
const teamSection = `<section class="team" id="team" aria-label="Team"${teamHtml ? '' : ' hidden'}>${teamHtml}</section>`
if (/<\/script|<!--/i.test(clientCode)) throw new Error('board-view.mjs must not contain "</script" or "<!--"')

const name = docTitle ?? basename(src)
const updated = statSync(src).mtime.toISOString().slice(0, 16).replace('T', ' ')
const html = `<title>${esc(name)}</title>
<meta name="claude:viewport-fit-sides" content="cover">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Schibsted+Grotesk:wght@600;700&family=IBM+Plex+Sans:wght@400;500;600&family=IBM+Plex+Mono:wght@400;500&display=swap">
<style>
/* Layout: one reading column. Summary first (progress, next item), then one folding card per milestone. */
:root {
  --bg: #f3f5f7; --surface: #ffffff; --sunken: #eaeef2; --ink: #131a21; --muted: #5a6672; --line: #dce2e8;
  --accent: #0e6d78; --accent-soft: #e0f0f1;
  --done: #1d8a52; --done-soft: #e3f3ea; --partial: #b26b00; --partial-soft: #fbefd9; --todo: #8994a0; --todo-soft: #edf0f3;
  --font-display: "Schibsted Grotesk", "Helvetica Neue", Arial, sans-serif;
  --font-body: "IBM Plex Sans", "Segoe UI", system-ui, sans-serif;
  --font-mono: "IBM Plex Mono", ui-monospace, "SF Mono", Menlo, monospace;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    color-scheme: dark;
    --bg: #0e1216; --surface: #151b21; --sunken: #1b232b; --ink: #e6ebf0; --muted: #98a4b0; --line: #26313b;
    --accent: #55c2cc; --accent-soft: #15333a;
    --done: #4cc487; --done-soft: #14301f; --partial: #e6a74a; --partial-soft: #36280f; --todo: #687582; --todo-soft: #1e262e;
  }
}
:root[data-theme="dark"] {
  color-scheme: dark;
  --bg: #0e1216; --surface: #151b21; --sunken: #1b232b; --ink: #e6ebf0; --muted: #98a4b0; --line: #26313b;
  --accent: #55c2cc; --accent-soft: #15333a;
  --done: #4cc487; --done-soft: #14301f; --partial: #e6a74a; --partial-soft: #36280f; --todo: #687582; --todo-soft: #1e262e;
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
body {
  margin: 0; background: var(--bg); color: var(--ink); font: 15px/1.55 var(--font-body);
  padding-left: max(16px, env(safe-area-inset-left, 0px)); padding-right: max(16px, env(safe-area-inset-right, 0px));
}
main { max-width: 900px; margin: 0 auto; padding-block: 36px 64px; display: grid; gap: 22px; }
.eyebrow { font: 500 11.5px/1.3 var(--font-mono); letter-spacing: .08em; text-transform: uppercase; color: var(--muted); }
h1 { font: 700 clamp(28px, 5vw, 40px)/1.08 var(--font-display); letter-spacing: -.015em; margin: 6px 0 0; text-wrap: balance; }
.lede { margin: 8px 0 0; color: var(--muted); max-width: 64ch; }
.overview { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.25fr); gap: 14px; }
.progress, .next-card { background: var(--surface); border: 1px solid var(--line); border-radius: 12px; padding: 16px 18px; display: grid; gap: 10px; align-content: start; }
.progress .pct { font: 700 40px/1 var(--font-display); font-variant-numeric: tabular-nums; }
.progress .pct small { font-size: 16px; color: var(--muted); font-weight: 600; margin-left: 4px; }
.counts { display: flex; flex-wrap: wrap; gap: 4px 14px; font-size: 13.5px; color: var(--muted); font-variant-numeric: tabular-nums; }
.counts b { color: var(--ink); font-weight: 600; }
.counts i { display: inline-block; width: 8px; height: 8px; border-radius: 2px; margin-right: 6px; }
.counts .done i { background: var(--done); } .counts .partial i { background: var(--partial); } .counts .todo i { background: var(--todo-soft); box-shadow: inset 0 0 0 1.5px var(--todo); }
.next-card { text-decoration: none; color: inherit; border-color: color-mix(in srgb, var(--accent) 40%, var(--line)); background: linear-gradient(var(--accent-soft), var(--surface) 70%); }
.next-card:hover, .next-card:focus-visible { border-color: var(--accent); outline: none; }
.next-card .eyebrow { color: var(--accent); }
.next-card .what { font: 600 17px/1.35 var(--font-display); text-wrap: pretty; }
.next-card .also { font-size: 13px; color: var(--muted); }
.bar { height: 8px; border-radius: 4px; background: var(--todo-soft); display: flex; overflow: hidden; }
.bar span { display: block; height: 100%; } .bar .done { background: var(--done); } .bar .partial { background: var(--partial); }
.bar.slim { height: 4px; grid-column: 1 / -1; } .bar.tiny { height: 3px; }
.toolbar { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; }
nav { display: flex; flex-wrap: wrap; gap: 6px; }
nav a { display: grid; gap: 4px; min-width: 44px; padding: 6px 8px 7px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); color: var(--ink); text-decoration: none; font: 500 12px/1 var(--font-mono); text-align: center; }
nav a.done { color: var(--muted); } nav a.current { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent) inset; }
nav a:hover, nav a:focus-visible { border-color: var(--accent); outline: none; }
.actions { display: flex; gap: 6px; }
.actions button { font: 500 12.5px/1 var(--font-body); color: var(--ink); background: var(--surface); border: 1px solid var(--line); border-radius: 7px; padding: 7px 10px; cursor: pointer; }
.actions button:hover, .actions button:focus-visible { border-color: var(--accent); outline: none; }
.actions button[aria-pressed="true"] { background: var(--accent-soft); border-color: var(--accent); }
.milestones { display: grid; gap: 10px; }
.milestone { background: var(--surface); border: 1px solid var(--line); border-radius: 12px; scroll-margin-top: 16px; }
.milestone.current { border-color: color-mix(in srgb, var(--accent) 55%, var(--line)); }
.milestone > summary { list-style: none; cursor: pointer; display: grid; grid-template-columns: auto minmax(0, 1fr) auto auto; gap: 8px 12px; align-items: center; padding: 14px 18px; border-radius: 12px; }
.milestone > summary::-webkit-details-marker { display: none; }
.milestone > summary::after { content: ""; width: 8px; height: 8px; border-right: 1.5px solid var(--muted); border-bottom: 1.5px solid var(--muted); transform: rotate(-45deg); transition: transform .15s; grid-row: 1; grid-column: 4; }
.milestone[open] > summary::after { transform: rotate(45deg); }
.milestone > summary:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.tag { font: 500 12px/1 var(--font-mono); color: var(--accent); background: var(--accent-soft); padding: 5px 7px; border-radius: 6px; }
.milestone.done .tag { color: var(--done); background: var(--done-soft); }
.name { font: 600 17px/1.25 var(--font-display); text-wrap: balance; }
.milestone.done .name { color: var(--muted); }
.tally { font: 500 13px/1 var(--font-mono); font-variant-numeric: tabular-nums; }
.tally small { color: var(--muted); font-size: inherit; }
.content { padding: 0 18px 12px; display: grid; gap: 6px; }
h3 { font: 500 11.5px/1 var(--font-mono); letter-spacing: .07em; text-transform: uppercase; color: var(--muted); margin: 12px 0 2px; }
.items { list-style: none; margin: 0; padding: 0; }
.item { display: grid; grid-template-columns: 104px minmax(0, 1fr); gap: 12px; padding: 11px 0; border-top: 1px solid var(--line); }
.items > .item:first-child { border-top: 0; }
.item.sub { padding-left: 22px; }
.item.done .head { color: var(--muted); }
.item.next { background: linear-gradient(90deg, var(--accent-soft), transparent 60%); margin-inline: -18px; padding-inline: 18px; border-radius: 8px; }
.st { justify-self: start; align-self: start; margin-top: 2px; display: inline-flex; min-width: 0; max-width: 100%; }
.chip { font: 600 10.5px/1 var(--font-body); letter-spacing: .05em; text-transform: uppercase; padding: 5px 7px; border-radius: 5px; white-space: nowrap; }
.chip.done { background: var(--done-soft); color: var(--done); } .chip.partial { background: var(--partial-soft); color: var(--partial); } .chip.todo { background: var(--todo-soft); color: var(--muted); }
.item.next .chip { background: var(--accent); color: var(--surface); }
.body { display: grid; gap: 6px; min-width: 0; }
.head { margin: 0; max-width: 70ch; overflow-wrap: anywhere; }
.key { display: inline-block; font: 600 11.5px/1 var(--font-mono); color: var(--accent); background: var(--accent-soft); padding: 3px 6px; border-radius: 5px; margin-inline-end: 8px; vertical-align: 1px; white-space: nowrap; user-select: all; }
.item.done .key, .parts .done .key { color: var(--muted); background: var(--todo-soft); }
.item, .parts li { scroll-margin-top: 16px; }
.item:target, .parts li:target { outline: 2px solid var(--accent); outline-offset: 4px; border-radius: 6px; }
.ptally { font: 500 11.5px/1 var(--font-mono); color: var(--muted); margin-left: 8px; white-space: nowrap; }
.parts { list-style: none; margin: 0; padding: 0; display: grid; gap: 3px; }
.parts li { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 6px; font-size: 14px; color: var(--muted); }
.st.part { min-width: 14px; margin-top: 0; }
.parts li.partial, .parts li.todo { color: var(--ink); }
.parts li.now > span { font-weight: 600; }
.dot { display: inline-block; width: 9px; height: 9px; border-radius: 2px; margin: 0 4px 0 2px; vertical-align: baseline; }
.parts .dot { margin: 6px 0 0; }
.panel { background: var(--surface); border: 1px solid var(--line); border-radius: 12px; padding: 14px 18px 16px; display: grid; gap: 10px; }
.size { margin-left: 8px; font: 500 11px/1 var(--font-mono); color: var(--muted); border: 1px solid var(--line); border-radius: 4px; padding: 2px 5px; vertical-align: 2px; }
.wlist { display: grid; }
.wrow { display: grid; grid-template-columns: minmax(96px, 140px) minmax(0, 1fr) auto; gap: 4px 14px; align-items: center; padding: 10px 0; border-top: 1px solid var(--line); min-width: 0; }
.wrow:first-child { border-top: 0; padding-top: 2px; }
.wname { display: flex; flex-direction: column; gap: 2px; align-items: flex-start; font-size: 12.5px; }
.wrow.busy .wname .pst { color: var(--done); font-weight: 500; }
.wbody { display: grid; gap: 2px; min-width: 0; }
.wtask { margin: 0; display: flex; gap: 8px; align-items: baseline; min-width: 0; font-weight: 500; }
.wtask .key { flex: none; }
.wt { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wmeta { margin: 0; font-size: 12.5px; color: var(--muted); overflow-wrap: anywhere; }
.for { font-size: 12px; color: var(--muted); }
details.pdet { border-top: 1px solid var(--line); }
details.pdet > summary { cursor: pointer; padding: 5px 8px; font-size: 12px; color: var(--accent); }
details.pdet > summary code { color: var(--muted); }
details.pdet > summary:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.addw { display: flex; flex-wrap: wrap; gap: 6px 8px; align-items: center; padding-top: 10px; border-top: 1px solid var(--line); font-size: 13px; }
.addw label { font-weight: 600; }
.addw input { font: 13px/1 var(--font-mono); color: var(--ink); background: var(--sunken); border: 1px solid var(--line); border-radius: 6px; padding: 6px 8px; width: 12em; max-width: 100%; }
.addw input:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.addw button { font: 500 12.5px/1 var(--font-body); color: var(--surface); background: var(--accent); border: 0; border-radius: 6px; padding: 7px 12px; cursor: pointer; }
.addw .muted { flex-basis: 100%; font-size: 12px; color: var(--muted); }
.attention { background: var(--partial-soft); border: 1px solid color-mix(in srgb, var(--partial) 45%, var(--line)); border-radius: 12px; padding: 12px 16px; display: grid; gap: 6px; font-size: 14px; }
.attention ul { margin: 0; padding-left: 18px; display: grid; gap: 4px; }
@media (max-width: 640px) { .wrow { grid-template-columns: minmax(0, 1fr) auto; } .wname { flex-direction: row; gap: 8px; align-items: baseline; grid-column: 1 / -1; } .wt { white-space: normal; } }
.pitem { margin: 0; font-weight: 500; overflow-wrap: anywhere; } .pitem.muted, .by { color: var(--muted); font-weight: 400; }
.by { margin: 0; font-size: 12.5px; }
.prompt { border: 1px solid var(--line); border-radius: 8px; background: var(--sunken); min-width: 0; }
.prompt.report, .prompt.wait { border-style: dashed; }
.prompt.wait .pst { white-space: normal; }
.prow { display: flex; flex-wrap: wrap; gap: 6px 8px; align-items: center; padding: 6px 8px; font-size: 12.5px; }
.wk { font: 500 11.5px/1 var(--font-mono); color: var(--accent); background: var(--accent-soft); padding: 4px 6px; border-radius: 5px; }
.pst { color: var(--muted); }
.prompt.ready .pst, .prompt.round .pst { color: var(--ink); font-weight: 500; }
.copy { margin-left: auto; font: 500 12px/1 var(--font-body); color: var(--surface); background: var(--accent); border: 0; border-radius: 6px; padding: 6px 9px; cursor: pointer; }
.copy:focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; }
.prompt pre { margin: 0; padding: 8px 10px; font: 12px/1.5 var(--font-mono); white-space: pre-wrap; overflow-wrap: anywhere; user-select: all; }
.dot.done { background: var(--done); } .dot.partial { background: var(--partial); } .dot.todo { box-shadow: inset 0 0 0 1.5px var(--todo); }
/* The team strip (team-view.mjs): one card per agent, the lead first. */
.team { display: grid; gap: 10px; }
.t-top { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 14px; }
.t-top h2 { margin: 0; }
.t-top .muted { font-size: 13px; } .t-top a { color: var(--accent); overflow-wrap: anywhere; }
.t-live { display: inline-flex; align-items: center; gap: 6px; font: 600 12px/1 var(--font-body); color: var(--done); }
.t-live i { width: 8px; height: 8px; border-radius: 50%; background: var(--done); animation: t-pulse 2s ease-in-out infinite; }
@keyframes t-pulse { 50% { opacity: .35; } }
.t-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 250px), 1fr)); gap: 10px; }
.t-card { min-width: 0; overflow-wrap: anywhere; background: var(--surface); border: 1px solid var(--line); border-radius: 12px; padding: 12px 14px; display: grid; gap: 6px; align-content: start; border-top: 3px solid var(--todo); }
.t-card > * { min-width: 0; }
.t-card.working { border-top-color: var(--accent); } .t-card.waiting, .t-card.idle { border-top-color: var(--done); }
.t-card.blocked, .t-card.reported { border-top-color: var(--partial); } .t-card.offline { opacity: .72; }
.t-card.t-lead { background: linear-gradient(var(--accent-soft), var(--surface) 70%); }
.t-head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; min-width: 0; }
.t-dot { width: 9px; height: 9px; border-radius: 50%; background: var(--todo); flex: none; }
.working .t-dot { background: var(--accent); } .waiting .t-dot, .idle .t-dot { background: var(--done); } .blocked .t-dot, .reported .t-dot { background: var(--partial); }
.t-name { margin: 0; font: 600 15px/1.2 var(--font-body); letter-spacing: 0; text-transform: none; color: var(--ink); }
.t-cli { font: 500 11px/1 var(--font-mono); color: var(--muted); background: var(--sunken); padding: 3px 6px; border-radius: 5px; }
.t-state { margin-inline-start: auto; font: 600 11.5px/1.2 var(--font-body); color: var(--muted); background: var(--todo-soft); padding: 4px 8px; border-radius: 99px; }
.working .t-state { color: var(--accent); background: var(--accent-soft); } .waiting .t-state, .idle .t-state { color: var(--done); background: var(--done-soft); }
.blocked .t-state, .reported .t-state { color: var(--partial); background: var(--partial-soft); }
.t-task { margin: 0; display: flex; gap: 6px; align-items: baseline; font-weight: 500; font-size: 14px; min-width: 0; }
.t-task .key { flex: none; }
.t-title { min-width: 0; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.t-none { color: var(--muted); font-weight: 400; font-size: 13.5px; }
.t-prog { display: flex; align-items: center; gap: 8px; min-width: 0; }
.t-bar { flex: 1; min-width: 0; height: 8px; border-radius: 999px; background: var(--line); overflow: hidden; }
.t-bar > i { display: block; height: 100%; border-radius: inherit; background: var(--accent); transition: width .4s ease; }
.t-prog.full .t-bar > i { background: var(--done); }
.t-pct { font-size: 12px; font-variant-numeric: tabular-nums; color: var(--muted); flex: none; }
@media (prefers-reduced-motion: reduce) { .t-bar > i { transition: none; } }
.t-doing { margin: 0; font-size: 13px; color: var(--muted); overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.t-foot { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 4px 10px; margin-top: 2px; }
.t-meta { margin: 0; display: flex; flex-wrap: wrap; gap: 2px 6px; font-size: 12px; color: var(--muted); min-width: 0; }
.t-meta > span { min-width: 0; overflow-wrap: anywhere; }
.t-lock { color: var(--partial); } .t-unread { color: var(--accent); font-weight: 500; }
.t-msg > summary { cursor: pointer; font: 500 12.5px/1.4 var(--font-body); color: var(--accent); width: max-content; }
.t-msg > summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 3px; }
.t-msg[open] { flex-basis: 100%; }
.t-send { display: grid; gap: 6px; margin-top: 6px; }
.t-send textarea { font: 15px/1.4 var(--font-body); color: var(--ink); background: var(--bg); border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px; resize: vertical; min-height: 64px; }
.t-send textarea:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.t-send button { justify-self: end; min-height: 36px; font: 500 13px/1 var(--font-body); color: var(--surface); background: var(--accent); border: 0; border-radius: 8px; padding: 8px 14px; cursor: pointer; }
.t-send button:disabled { opacity: .6; cursor: default; }
.t-note { margin: 0; font-size: 13px; color: var(--partial); }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
@media (prefers-reduced-motion: reduce) { .t-live i { animation: none; } }
/* The board: the owner's status and worker menus, and the bar that lists changes waiting for the lead. */
.chip-sel, .dot-sel, .wsel { appearance: none; -webkit-appearance: none; border: 0; border-radius: 5px; cursor: pointer; max-width: 100%;
  background-repeat: no-repeat; background-image: linear-gradient(45deg, transparent 50%, currentColor 50%), linear-gradient(135deg, currentColor 50%, transparent 50%);
  background-position: calc(100% - 11px) 55%, calc(100% - 7px) 55%; background-size: 4px 4px, 4px 4px; }
.chip-sel { font: 600 10.5px/1 var(--font-body); letter-spacing: .05em; text-transform: uppercase; padding: 5px 20px 5px 7px; }
.dot-sel { font: 500 11.5px/1.2 var(--font-body); padding: 2px 19px 2px 6px; align-self: start; }
.chip-sel.done, .dot-sel.done { background-color: var(--done-soft); color: var(--done); }
.chip-sel.partial, .dot-sel.partial { background-color: var(--partial-soft); color: var(--partial); }
.chip-sel.todo, .dot-sel.todo { background-color: var(--todo-soft); color: var(--muted); }
.wsel { font: 500 11.5px/1 var(--font-mono); color: var(--accent); background-color: var(--accent-soft); padding: 4px 20px 4px 6px; }
.chip-sel:focus-visible, .dot-sel:focus-visible, .wsel:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.chip.pending, .chip-sel.pending, .dot-sel.pending, .wsel.pending, .wk.pending, .dot.pending { box-shadow: 0 0 0 2px var(--partial); }
.pending-bar { background: var(--surface); border: 1px solid var(--line); border-radius: 12px; padding: 10px 16px; display: grid; gap: 6px; font-size: 14px; }
.pending-bar.has { background: var(--partial-soft); border-color: color-mix(in srgb, var(--partial) 45%, var(--line)); }
.pending-bar p { margin: 0; } .pending-bar ul { margin: 0; padding-left: 18px; display: grid; gap: 4px; }
.pending-bar .note { color: var(--partial); font-weight: 500; }
.undo { font: 500 12px/1 var(--font-body); color: var(--ink); background: var(--surface); border: 1px solid var(--line); border-radius: 6px; padding: 4px 8px; margin-left: 6px; cursor: pointer; }
.undo:hover, .undo:focus-visible { border-color: var(--accent); outline: none; }
.loose { display: grid; gap: 4px; margin-top: 6px; }
.muted { color: var(--muted); }
details.more > summary, details.done-items > summary { cursor: pointer; font: 500 12.5px/1.4 var(--font-body); color: var(--accent); width: max-content; }
details.more > summary:focus-visible, details.done-items > summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 3px; }
details.more p { margin: 6px 0 0; font-size: 13.5px; color: var(--muted); max-width: 72ch; overflow-wrap: anywhere; }
details.done-items { padding: 8px 0 4px; }
details.done-items > summary { color: var(--done); }
details.done-items[open] > summary { margin-bottom: 4px; }
code { font: .85em var(--font-mono); background: var(--sunken); padding: 1px 5px; border-radius: 4px; overflow-wrap: anywhere; }
strong { font-weight: 600; }
body.only-open .item.done, body.only-open details.done-items, body.only-open .milestone.done { display: none; }
footer { color: var(--muted); font-size: 13px; }
@media (max-width: 640px) {
  .overview { grid-template-columns: 1fr; }
  .item { grid-template-columns: 1fr; gap: 6px; }
  .item.next { margin-inline: -12px; padding-inline: 12px; }
  .milestone > summary { padding: 12px 14px; } .content { padding: 0 14px 10px; }
}
@media (prefers-reduced-motion: reduce) { .milestone > summary::after { transition: none; } }
</style>
<main>
<header>
<span class="eyebrow">Implementation plan · updated ${updated} UTC</span>
<h1>${esc(name)}</h1>
${lede ? `<p class="lede">${inline(lede)}</p>` : ''}
</header>
${teamSection}
<div id="pending" class="pending-bar" role="status" aria-live="polite" hidden></div>
${attentionHtml}
<section class="overview" aria-label="Progress">
<div class="progress"><span class="eyebrow">Progress</span><span class="pct">${pct(total)}%<small>${total.done} of ${all.length} items</small></span>${bar(total)}<div class="counts"><span class="done"><i></i><b>${total.done}</b> done</span><span class="partial"><i></i><b>${total.partial}</b> in progress</span><span class="todo"><i></i><b>${total.todo}</b> not started</span></div></div>
${nextHtml}
</section>
${panelHtml}
<div class="toolbar"><nav aria-label="Milestones">${nav}</nav><div class="actions"><button type="button" id="expand-all">Expand all</button><button type="button" id="collapse-all">Collapse all</button><button type="button" id="only-open" aria-pressed="false">Hide done</button></div></div>
<div class="milestones">
${sectionHtml}
</div>
<footer>Generated from <code>${esc(basename(src))}</code>. Items fold away when done; open a card to see its finished work.</footer>
</main>
<script type="application/json" id="team-data">${JSON.stringify(TEAM ?? { at: 0, agents: [] }).replace(/</g, '\\u003c')}</script>
<script type="application/json" id="board-data">${JSON.stringify(BOARD).replace(/</g, '\\u003c')}</script>
<script>
${clientCode}
</script>
<script>
(() => {
  const cards = [...document.querySelectorAll('details.milestone')]
  const key = 'plan-page:' + document.title
  let saved = {}
  try { saved = JSON.parse(localStorage.getItem(key) || '{}') } catch {}
  for (const d of cards) if (d.id in saved) d.open = saved[d.id]
  const remember = () => { try { localStorage.setItem(key, JSON.stringify(Object.fromEntries(cards.map((d) => [d.id, d.open])))) } catch {} }
  for (const d of cards) d.addEventListener('toggle', remember)
  const setAll = (open) => { for (const d of document.querySelectorAll('details')) d.open = open; remember() }
  document.getElementById('expand-all').onclick = () => setAll(true)
  document.getElementById('collapse-all').onclick = () => setAll(false)
  const only = document.getElementById('only-open')
  only.onclick = () => {
    const on = only.getAttribute('aria-pressed') !== 'true'
    only.setAttribute('aria-pressed', String(on))
    document.body.classList.toggle('only-open', on)
  }
  for (const a of document.querySelectorAll('nav a, a.next-card')) a.addEventListener('click', () => {
    const d = document.querySelector(a.getAttribute('href'))
    if (d) d.open = true
  })
})()
</script>
`
mkdirSync(dirname(out), { recursive: true })
writeFileSync(out, html)
const summary = { out, sections: milestones.length, done: total.done, partial: total.partial, todo: total.todo, percent: pct(total), prompts: openBriefs, next: nextItem ? headline(splitParts(nextItem.text).lead).head : null, nextKey: nextItem ? keyOf(nextItem) : null }
console.log(JSON.stringify(summary))
