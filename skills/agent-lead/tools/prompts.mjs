#!/usr/bin/env node
// Every paste-ready worker prompt of the project, built from the briefs, and which worker does which task now. The
// checklist page shows them at each task with a Copy button, and a "Workers" panel at the top shows what each worker
// does now and what waits. done.mjs and ship.mjs rebuild it, so a finished task frees its worker for the next one.
//   node <tools>/prompts.mjs                     each worker's current prompt, then what waits and why
//   node <tools>/prompts.mjs --all [--worker w]  every open prompt, waiting tasks included
//   node <tools>/prompts.mjs --task <key|brief> [--worker w]   one task's prompt, for its worker, the suggested one or w
//   node <tools>/prompts.mjs --missing           open plan items that have no brief yet
//   node <tools>/prompts.mjs --assign <key|brief> <worker>   hand a task to a worker by hand (--release <key|brief>
//                                                gives it back to automatic assignment). A hand-assigned task beats
//                                                the brief's "Worker:" pin; a worker given a second open task does it
//                                                after its first (queued), it is never taken off the first.
//   node <tools>/prompts.mjs --json <file>       the data the checklist page reads (written only when briefs exist):
//                                                workers with their checkout line, each brief's prompt and a template
//                                                ({{worker}}, {{where}}) so the page can show the prompt for any worker
//                                                the owner picks, and the board edits already applied (board.mjs).
// A brief names near the top: "Item: <the plan item's first words>", "Worker: any" (or a worker's name to pin it)
// and "Needs: M1-2, M1-3a" (task keys, or a milestone such as "M0"; "none" when it needs nothing).
// Assignment, for "Worker: any": every registered worker (tools/worker.mjs) without an open task gets the first brief,
// in brief order, that (1) belongs to the lowest milestone with open work (the focus rule), (2) has every "Needs:"
// key done, and (3) shares no path under "## Files" with a task another worker holds. Paths listed in the config's
// "sharedFiles" (message catalogs, an index of exports) never count as a clash: the lead merges those when landing.
// A brief with no "## Files" clashes with everything. The choice is kept in .agent-lead/briefs/.assign.json, so a
// worker keeps its task until the task is ticked in the plan. A pinned brief goes to its worker in brief order.
// Each prompt starts with the task key ("M0-3", tools/keys.mjs) and names the worker's checkout and port.
// Review rounds are <brief>-2.md, -3.md; the worker's report is <brief>.report.md.
// Every open task has a prompt ready to copy, waiting ones too: it names the task's worker, or the suggested one when
// the task has none (the worker whose task shares its files, since the two cannot run side by side; else the worker
// with the fewest open tasks). "overlap" names the task in progress that shares files with a waiting one. The issues
// list says why work waits: file overlaps, unmet needs, free workers with nothing they can start, reports to review.
// State of a brief: wait (not handed out yet: shows why) → ready (paste the prompt) → report (the worker reported:
// review it) → round (paste the review round's prompt) → done (its plan item is ticked). Paths under the home
// folder are written with "~".
import { existsSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { keyDone, keyFor, planKeys, tagOf } from './keys.mjs'
import { abs, config, git, options, root } from './lib.mjs'

const args = process.argv.slice(2)
const o = options(args)
const jsonOut = o.opt('--json')
const only = o.opt('--worker')
const all = o.flag('--all')
const missing = o.flag('--missing')
const assignArg = o.opt('--assign')
const releaseArg = o.opt('--release')
const taskArg = o.opt('--task')
const dir = abs('.agent-lead/briefs')
const assignFile = path.join(dir, '.assign.json')
const tilde = (p) => (p.startsWith(homedir() + path.sep) ? '~' + p.slice(homedir().length) : p)
const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.md') && !f.endsWith('.report.md')).sort() : []
const names = new Set(files)

// Review rounds belong to their first brief: 03-export-2.md is round 2 of 03-export.md.
const groups = new Map()
for (const f of files) {
  const stem = f.slice(0, -3)
  const m = /^(.*)-(\d+)$/.exec(stem)
  const isRound = m && names.has(m[1] + '.md')
  const base = isRound ? m[1] : stem
  const g = groups.get(base) ?? { base, round: 1 }
  if (isRound) g.round = Math.max(g.round, Number(m[2]))
  groups.set(base, g)
}

let registered = []
try {
  const common = path.resolve(root, git('rev-parse', '--git-common-dir').stdout.trim())
  registered = JSON.parse(readFileSync(path.join(common, 'agent-lead-workers.json'), 'utf8')).workers ?? []
} catch {}
const checkouts = Object.fromEntries(registered.map((w) => [w.name, w]))
const plan = config.plan && existsSync(abs(config.plan)) ? readFileSync(abs(config.plan), 'utf8') : ''
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const lead = tilde(root)
const KEYS = planKeys(plan)
const shared = (config.sharedFiles ?? []).map((f) => f.replace(/^\.\//, ''))

/** The backticked paths under "## Files", trimmed to the part before any glob; null when the brief has none. */
function filesOf(text) {
  const sec = /^## Files\s*\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(text)?.[1]
  if (!sec) return null
  const paths = [...sec.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim().replace(/^\.\//, '').replace(/[*{].*$/, ''))
  return paths.filter((f) => f && !shared.some((s) => f === s || f.startsWith(s.endsWith('/') ? s : s + '/')))
}
/** The paths two tasks both touch (the narrower of each pair); ['(no ## Files)'] when a brief lists none. */
const common = (a, b) => {
  if (a == null || b == null) return ['(no ## Files)']
  const under = (x, y) => x === y || (y.endsWith('/') ? x.startsWith(y) : x.startsWith(y + '/'))
  return [...new Set(a.flatMap((x) => b.filter((y) => under(x, y) || under(y, x)).map((y) => (under(x, y) ? x : y))))]
}
const clash = (a, b) => common(a, b).length > 0
const short = (fs) => (fs.length > 2 ? `${fs.slice(0, 2).join(', ')} +${fs.length - 2}` : fs.join(', '))

const entries = [...groups.values()].map((g) => {
  const text = readFileSync(path.join(dir, g.base + '.md'), 'utf8')
  const head = text.split('\n').slice(0, 20).join('\n')
  const named = /^Item:\s*(.+?)\s*$/m.exec(head)?.[1]
  const title = /^#\s*Task[^:]*:\s*(.+?)(?:\s*\([^)]*\))?\s*$/m.exec(head)?.[1]
  const item = (named && !named.startsWith('<') ? named : title ?? g.base).replace(/^["'`]|["'`]$/g, '')
  const key = keyFor(KEYS, item)
  const pin = /^Worker:\s*([\w-]+)/m.exec(head)?.[1] ?? 'worker-1'
  const needsLine = /^Needs:\s*(.+?)\s*$/m.exec(head)?.[1]
  const needs = !needsLine || /^none\b/i.test(needsLine) ? [] : needsLine.split(/[,\s]+/).map((s) => s.replace(/[.;]$/, '')).filter((s) => /^[\w.]+-?[\w.]*$/.test(s) && /\d/.test(s))
  const size = /^Size:\s*(easy|hard)\b/m.exec(head)?.[1] ?? null
  const reportFile = path.join(dir, g.base + '.report.md')
  const report = existsSync(reportFile) ? readFileSync(reportFile, 'utf8') : null
  // Review rounds come as new files (<brief>-2.md) or as "## Review round N" sections appended to the brief; the
  // worker answers each with a "## Round N" section in the report. A "## Parked" section takes the brief off the board.
  const inBrief = [...text.matchAll(/^##+ Review round (\d+)/gim)].map((m) => Number(m[1]))
  const answered = report == null ? [] : [...report.matchAll(/^##+ Round (\d+)/gm)].map((m) => Number(m[1]))
  const round = inBrief.length ? g.round + Math.max(...inBrief) : g.round
  const reported = report == null ? 0 : inBrief.length ? g.round + Math.max(0, ...answered) : Math.max(1, ...answered)
  const parked = /^##+ Parked\b/im.test(text)
  const done = new RegExp(`\\[x\\]( \\*\\*In order:\\*\\*)? ?${esc(item)}`).test(plan) || (key != null && keyDone(KEYS, key))
  // openState is what the brief is when its item is not ticked: the page needs it when the owner reopens a task.
  const openState = parked ? 'parked' : reported >= round ? 'report' : round > 1 ? 'round' : 'ready'
  const state = done ? 'done' : openState
  return { brief: g.base + '.md', base: g.base, key, item, pin: pin === 'any' ? null : pin, needs, files: filesOf(text), size, round, inRound: inBrief.length ? Math.max(...inBrief) : null, state, openState, started: reported > 0 || round > 1 }
})

// ---- Who does what --------------------------------------------------------------------------------------------
let saved = {}
try { saved = JSON.parse(readFileSync(assignFile, 'utf8')) } catch {}
const before = JSON.stringify(saved)
const find = (k) => entries.find((e) => e.key === k || e.brief === k || e.base === k)
if (assignArg) {
  const e = find(assignArg)
  const w = args.find((a) => !a.startsWith("--"))
  if (!e || !w || w.startsWith('--')) { console.log('usage: prompts.mjs --assign <key|brief> <worker>'); process.exit(2) }
  saved[e.brief] = w
}
if (releaseArg) {
  const e = find(releaseArg)
  if (!e) { console.log(`usage: prompts.mjs --release <key|brief> (no brief for ${releaseArg})`); process.exit(2) }
  delete saved[e.brief]
}
// Finished tasks stay in the file as a record of who did them; briefs that no longer exist leave it.
for (const b of Object.keys(saved)) if (!entries.some((e) => e.brief === b)) delete saved[b]

const open = entries.filter((e) => e.state !== 'done' && e.state !== 'parked')
const firstOpen = KEYS.find((k) => k.depth === 0 && !k.done)
const phase = firstOpen ? tagOf(firstOpen.key) : null
const unmet = (e) => e.needs.filter((k) => !keyDone(KEYS, k))
const workerNames = [...new Set([...registered.map((w) => w.name), ...entries.map((e) => e.pin).filter(Boolean)])].sort()
if (!workerNames.length) workerNames.push('worker-1')
for (const e of open) e.worker = saved[e.brief] ?? e.pin ?? null
// A worker the owner named by hand counts even before it is registered.
for (const e of open) if (e.worker && !workerNames.includes(e.worker)) workerNames.push(e.worker)
workerNames.sort()
// A worker's active task is its first open one; only active tasks block others by their files.
const active = () => workerNames.map((w) => open.find((e) => e.worker === w)).filter(Boolean)
/** Why a task cannot go to a worker now; empty when it can. */
function reasonsFor(e, busy) {
  const reasons = []
  if (e.key && phase && tagOf(e.key) !== phase) reasons.push(`after ${phase}`)
  const u = unmet(e)
  if (u.length) reasons.push(`needs ${u.join(', ')}`)
  const c = busy.find((b) => b !== e && clash(e.files, b.files))
  if (c) reasons.push(`files overlap ${c.key ?? c.brief} (${c.worker}): ${short(common(e.files, c.files))}`)
  return reasons
}
for (const w of workerNames) {
  if (open.some((e) => e.worker === w)) continue
  const busy = active()
  const pick = open.find((e) => !e.worker && reasonsFor(e, busy).length === 0)
  if (pick) { pick.worker = w; saved[pick.brief] = w }
}
// A waiting task that shares files with a task in progress can only follow it: name that task and its worker.
// Only tasks of the milestone in progress: later ones wait for the milestone anyway.
for (const e of open) {
  if (e.key && phase && tagOf(e.key) !== phase) continue
  const busy = active()
  const c = busy.find((b) => b !== e && b.worker !== e.worker && clash(e.files, b.files))
  if (c) e.overlap = { key: c.key, brief: c.brief, worker: c.worker, files: common(e.files, c.files) }
}
const load = (w) => open.filter((e) => e.worker === w).length
/** Who a prompt names when the task has no worker: the worker it overlaps with, else the least busy one. */
const suggestFor = (e) => e.overlap?.worker ?? [...workerNames].sort((a, b) => load(a) - load(b) || a.localeCompare(b))[0]
if (JSON.stringify(saved) !== before && existsSync(dir)) writeFileSync(assignFile, JSON.stringify(saved, null, 1) + '\n')

for (const e of entries) {
  if (e.state === 'done' || e.state === 'parked') { e.worker = e.worker ?? saved[e.brief] ?? e.pin ?? null; continue }
  const mine = e.worker ? open.filter((x) => x.worker === e.worker) : []
  const u = unmet(e)
  e.now = e.worker != null && mine[0] === e && (u.length === 0 || e.started)
  if (!e.now && e.state === 'ready') {
    e.state = 'wait'
    e.waitFor = e.worker && mine[0] !== e ? `after ${mine[0].key ?? mine[0].brief} (${e.worker})` : reasonsFor(e, active()).join('; ') || 'a free worker'
  }
}
/** The line that tells a worker where to work: its registered checkout and port, or its own checkout. */
const whereOf = (w) => {
  const co = checkouts[w]
  return co ? `Work only in ${tilde(co.path)}${co.port ? ` (dev server port ${co.port})` : ''}.` : `Work only in your own checkout (${w}).`
}
/** A brief's prompt for worker w; with w "{{worker}}" and where "{{where}}" it is the template the page fills in. */
function promptText(e, w, where) {
  const task = e.key ? `Task ${e.key}. ` : ''
  const briefPath = `${lead}/.agent-lead/briefs/${e.base}${e.round > 1 ? `-${e.round}` : ''}.md`
  const reportPath = `${lead}/.agent-lead/briefs/${e.base}.report.md`
  // A round written into the brief itself: point at its section, and the answer is "Round N" with the same N.
  if (e.round > 1 && e.inRound) return `${task}You are ${w}. Read the "Review round ${e.inRound}" section in ${lead}/.agent-lead/briefs/${e.base}.md (review notes) and fix those points. Follow ${lead}/.agent-lead/WORKER.md. ${where} Never commit. Add a "Round ${e.inRound}" section to ${reportPath} when done, or if you run out of quota, then stop.`
  return e.round > 1
    ? `${task}You are ${w}. Read ${briefPath} (review notes) and fix those points. Follow ${lead}/.agent-lead/WORKER.md. ${where} Never commit. Add a "Round ${e.round}" section to ${reportPath} when done, or if you run out of quota, then stop.`
    : `${task}You are the worker (${w}). Read ${lead}/.agent-lead/WORKER.md, then do the task in ${briefPath}. ${where} Never commit. When done, or if you run out of quota, write ${reportPath} as WORKER.md says, then stop.`
}
const prompts = entries.map((e) => {
  const w = e.worker
  const forWorker = e.state === 'done' ? null : w ?? suggestFor(e)
  // Every open task's prompt is ready to copy; a waiting task's prompt starts it before what it waits for.
  const prompt = forWorker ? promptText(e, forWorker, whereOf(forWorker)) : null
  // The template stays for done tasks too: the owner can reopen a task on the page and give it to any worker.
  const template = promptText(e, '{{worker}}', '{{where}}')
  return { brief: e.brief, key: e.key, item: e.item, worker: w, size: e.size, round: e.round, state: e.state, openState: e.openState, now: Boolean(e.now), started: e.started, needs: e.needs, ...(e.waitFor ? { waitFor: e.waitFor } : {}), ...(e.overlap && e.state !== 'done' ? { overlap: e.overlap } : {}), forWorker, prompt, template }
})

if (jsonOut) {
  const file = path.resolve(jsonOut)
  // Board edits (the owner's changes on the page) that board.mjs already applied: the page never shows them as pending.
  let applied = []
  try { applied = JSON.parse(readFileSync(path.join(dir, '.board.json'), 'utf8')).applied ?? [] } catch {}
  const workers = workerNames.map((n) => ({ name: n, where: whereOf(n) }))
  if (prompts.length) writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), workers, entries: prompts, applied, issues: issues() }, null, 1) + '\n')
  else rmSync(file, { force: true })
  console.log(`${prompts.length} brief(s): ${prompts.filter((e) => e.state !== 'done' && e.state !== 'parked').length} open`)
  process.exit(0)
}
const LABEL = { ready: 'paste this prompt', round: 'paste this review round', report: 'reported: the lead reviews it', wait: 'waits', parked: 'parked', done: 'done' }
/** Why work waits, in words the owner can act on. */
function issues() {
  const out = []
  const waits = prompts.filter((e) => e.state === 'wait')
  // One line per task in progress, listing the waiting tasks that share its files.
  const byTarget = new Map()
  for (const e of waits.filter((x) => x.overlap)) {
    const t = e.overlap.key ?? e.overlap.brief
    byTarget.set(t, [...(byTarget.get(t) ?? []), e])
  }
  for (const [t, list] of byTarget) {
    const w = list[0].overlap.worker
    const names = list.map((e) => e.key ?? e.brief)
    const paths = [...new Set(list.flatMap((e) => e.overlap.files ?? []))]
    const shareable = shared.length ? '' : ' If those are files every task only adds to (message catalogs, an index), list them in the config\'s "sharedFiles" and they stop blocking.'
    out.push({ kind: 'overlap', key: t, worker: w, keys: names, files: paths, text: `${names.join(', ')} ${names.length > 1 ? 'change' : 'changes'} the same files as ${t} (${w}): ${short(paths)}. They cannot run side by side, so ${w} takes ${names.length > 1 ? 'them' : 'it'} after ${t}, one at a time.${shareable}` })
  }
  const free = workerNames.filter((w) => !prompts.some((e) => e.worker === w && e.state !== 'done'))
  if (free.length && waits.length) {
    const reasons = [...new Set(waits.map((e) => (e.overlap ? 'shares files with a task in progress' : e.waitFor?.startsWith('needs') ? 'needs another task first' : e.waitFor?.startsWith('after') ? 'belongs to a later milestone' : null)).filter(Boolean))]
    out.push({ kind: 'idle', text: `${free.join(', ')} ${free.length > 1 ? 'have' : 'has'} nothing to do: each of the ${waits.length} waiting task${waits.length > 1 ? 's' : ''} ${reasons.join(' or ') || 'waits'}.` })
  }
  for (const e of prompts.filter((x) => x.state === 'report')) out.push({ kind: 'report', key: e.key ?? e.brief, text: `${e.key ?? e.brief} is reported${e.worker ? ` by ${e.worker}` : ''}: the lead reviews it next.` })
  return out
}
if (taskArg) {
  const e = prompts.find((x) => x.key === taskArg || x.brief === taskArg || x.brief === `${taskArg}.md`)
  if (!e) { console.log(`no brief for ${taskArg}`); process.exit(2) }
  if (e.state === 'done') { console.log(`${e.key ?? e.brief} is done`); process.exit(0) }
  const w = only ?? e.forWorker
  const full = entries.find((x) => x.brief === e.brief)
  console.log(`${e.key ?? e.brief} · ${LABEL[e.state]}${e.waitFor ? ` (${e.waitFor})` : ''} · prompt for ${w}${!e.worker && !only ? ' (suggested)' : ''}\n\n${promptText(full, w, whereOf(w))}`)
  process.exit(0)
}
if (missing) {
  const openItems = plan.split('\n').map((l) => /^\s*- \[( |~)\]\s+(.*)$/.exec(l)?.[2]).filter(Boolean)
  const norm = (s) => s.toLowerCase().replace(/[`*]/g, '').replace(/\s+/g, ' ')
  const none = openItems.filter((t) => !entries.some((e) => norm(t).includes(norm(e.item))))
  const keyOfText = (t) => KEYS.find((k) => k.text.startsWith(t))?.key
  console.log(none.length ? `${none.length} open item(s) without a brief:\n${none.map((t) => `  - ${keyOfText(t) ? keyOfText(t) + ' ' : ''}${t.slice(0, 110)}`).join('\n')}` : `every open item has a brief (${openItems.length} open)`)
  process.exit(none.length ? 1 : 0)
}
const name = (e) => `${e.key ? e.key + ' ' : ''}${e.brief}${e.round > 1 ? ` (round ${e.round})` : ''}`
if (!prompts.length) console.log('no briefs yet in .agent-lead/briefs/ (write them for the whole phase: SKILL.md section 2b)')
else {
  for (const w of workerNames.filter((x) => !only || x === only)) {
    const mine = prompts.filter((e) => e.worker === w && e.state !== 'done' && e.state !== 'parked')
    const now = mine.find((e) => e.now) ?? mine[0]
    console.log(`${w}: ${mine.length} open, ${prompts.filter((e) => e.worker === w && e.state === 'done').length} done`)
    if (!now) console.log('  now: nothing free for this worker (see "waiting" below)')
    else {
      console.log(`  now: ${name(now)} — ${LABEL[now.state]}${now.waitFor ? ` (${now.waitFor})` : ''}`)
      if (now.prompt && now.state !== 'report') console.log(`\n${now.prompt}\n`)
    }
    const rest = mine.filter((e) => e !== now)
    if (all) for (const e of rest) console.log(`  then: ${name(e)} — ${LABEL[e.state]}${e.prompt ? `\n\n${e.prompt}\n` : ''}`)
    else if (rest.length) console.log(`  queued: ${rest.map(name).join(', ')}`)
  }
  const waiting = prompts.filter((e) => e.state === 'wait' && !e.worker)
  if (waiting.length && !only) {
    console.log(`waiting: ${waiting.length} task(s), handed out in order as workers come free`)
    for (const e of waiting.slice(0, all ? waiting.length : 6)) console.log(`  ${name(e)} — ${e.waitFor}${all ? `\n\n  prompt for ${e.forWorker} (suggested):\n${e.prompt}\n` : ''}`)
    if (!all && waiting.length > 6) console.log(`  … ${waiting.length - 6} more (--all)`)
  }
  const list = only ? [] : issues()
  if (list.length) console.log(`issues:\n${list.map((i) => `  - ${i.text}`).join('\n')}`)
}
