#!/usr/bin/env node
// The owner's changes from the checklist page. On the published page the owner sets a task's status (Not started,
// In progress, Done) and picks the worker for a brief (or "Automatic"); the page saves each change as one document in
// its shared database, collection "edits":
//   { field: "status", key: "M2-2", value: "todo" | "partial" | "done", at }
//   { field: "worker", brief: "14-home.md", key: "M2-2", value: "worker-2" | "", at }   ("" = automatic)
//   { field: "add-worker", value: "worker-4", at }   a new worker: tools/worker.mjs add makes its checkout and port
// The lead reads them with the Artifact tool (read_db, db_op "list", collection "edits", out_dir), applies them here,
// republishes the page, then deletes the applied documents (write_db, db_op "batch"). checklist-page.md section 1d.
//   node <tools>/board.mjs apply <dir|file.json>...   apply the edits, oldest first: status to the plan's marker,
//                                                    worker to .agent-lead/briefs/.assign.json; rebuild the page;
//                                                    print the write_db batch that deletes what was handled
//   node <tools>/board.mjs show <dir|file.json>...    what apply would do, changing nothing
// Handled edit ids are kept in .agent-lead/briefs/.board.json: the rebuilt page never shows them as waiting, and an
// edit that was applied but not deleted is never applied twice. Edits for a key the plan does not have, a brief that
// does not exist or an unknown value are skipped with the reason, and deleted too.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { MARKS, planKeys, setStatus } from './keys.mjs'
import { abs, buildPage, config, run, toolsDir } from './lib.mjs'

const [command, ...inputs] = process.argv.slice(2)
if (!['apply', 'show'].includes(command) || !inputs.length) {
  console.error('usage: board.mjs apply|show <dir|file.json>...   (the files Artifact read_db saves with out_dir)')
  process.exit(2)
}
if (!config.plan || !existsSync(abs(config.plan))) {
  console.error('No plan file found. Set "plan" in .agent-lead/config.json.')
  process.exit(2)
}

/** Every .json file under the inputs, as edits { id, field, key, brief, value, at }, oldest first. */
function readEdits(paths) {
  const files = []
  const walk = (p) => {
    if (!existsSync(p)) return console.error(`not found: ${p}`)
    if (statSync(p).isDirectory()) for (const f of readdirSync(p).sort()) walk(path.join(p, f))
    else if (p.endsWith('.json')) files.push(p)
  }
  for (const p of paths) walk(path.resolve(p))
  const edits = []
  for (const f of files) {
    let doc
    try { doc = JSON.parse(readFileSync(f, 'utf8')) } catch { console.error(`not JSON, skipped: ${f}`); continue }
    if (!doc || typeof doc !== 'object') continue
    // read_db saves the document body; a wrapped { id, data: {...} } is accepted too.
    const body = doc.data && typeof doc.data === 'object' && !('field' in doc) ? doc.data : doc
    const id = (typeof doc.id === 'string' && doc.id) || path.basename(f, '.json')
    edits.push({ id, field: body.field, key: body.key, brief: body.brief, value: body.value, at: Number(body.at) || 0 })
  }
  return edits.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
}

const boardFile = abs('.agent-lead/briefs/.board.json')
let handled = []
try { handled = JSON.parse(readFileSync(boardFile, 'utf8')).applied ?? [] } catch {}
const already = new Set(handled)

const edits = readEdits(inputs)
const planPath = abs(config.plan)
let plan = readFileSync(planPath, 'utf8')
const known = (keys, k) => keys.some((i) => i.key === k || i.parts.some((p) => p.key === k))
const lines = []
const ids = []
const workerEdits = new Map()
const addEdits = new Map()
for (const e of edits) {
  ids.push(e.id)
  const who = e.brief ? `${e.key ? e.key + ' ' : ''}(${e.brief})` : e.key ?? '?'
  const label = `${who} ${e.field ?? '?'} → ${e.value === '' ? 'automatic' : JSON.stringify(e.value)}`
  if (already.has(e.id)) {
    lines.push(`done ${label}: applied before`)
    continue
  }
  if (e.field === 'status') {
    const mark = MARKS[e.value]
    if (typeof e.key !== 'string' || !known(planKeys(plan), e.key)) lines.push(`skip ${label}: no task with that key in ${config.plan}`)
    else if (mark == null) lines.push(`skip ${label}: status must be todo, partial or done`)
    else {
      const next = setStatus(plan, e.key, mark)
      if (next == null) lines.push(`skip ${label}: marker not found`)
      else {
        lines.push(`${next === plan ? 'same' : 'set '} ${e.key} status → ${e.value}`)
        plan = next
      }
    }
  } else if (e.field === 'worker') {
    const target = e.brief ?? e.key
    if (typeof target !== 'string' || typeof e.value !== 'string') lines.push(`skip ${label}: needs a brief and a worker name (or "")`)
    else {
      workerEdits.delete(target) // the newest edit for a brief wins
      workerEdits.set(target, { ...e, target })
    }
  } else if (e.field === 'add-worker') {
    if (typeof e.value !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(e.value)) lines.push(`skip add worker ${JSON.stringify(e.value)}: a name is letters, digits, - and _`)
    else addEdits.set(e.value, e)
  } else lines.push(`skip ${label}: field must be status, worker or add-worker`)
}

if (command === 'apply') {
  writeFileSync(planPath, plan)
  // New workers first, so a task given to one of them in the same sync finds it registered.
  for (const name of addEdits.keys()) {
    const r = run('node', [path.join(toolsDir, 'worker.mjs'), 'add', name])
    const out = r.out.trim()
    if (/already exists/.test(out)) lines.push(`same add worker ${name}: already registered`)
    else if (r.status !== 0) lines.push(`skip add worker ${name}: ${out.split('\n').pop()}`)
    else lines.push(`set  add worker ${name}: ${out.split('\n').join('; ')}`)
  }
  // Assignments go through prompts.mjs, which knows the briefs and keeps .assign.json.
  for (const e of workerEdits.values()) {
    const args = e.value === '' ? ['--release', e.target] : ['--assign', e.target, e.value]
    const r = run('node', [path.join(toolsDir, 'prompts.mjs'), ...args])
    const name = `${e.key ? e.key + ' ' : ''}${e.brief ? `(${e.brief})` : ''}`.trim() || e.target
    if (r.status !== 0) lines.push(`skip ${name} worker → ${e.value || 'automatic'}: no brief ${e.target}`)
    else lines.push(`set  ${name} worker → ${e.value || 'automatic'}`)
  }
  mkdirSync(path.dirname(boardFile), { recursive: true })
  // Only the ids in the window between republishing and deleting matter; keep the last 300.
  const kept = [...new Set([...handled, ...ids])].slice(-300)
  writeFileSync(boardFile, JSON.stringify({ applied: kept }, null, 1) + '\n')
} else {
  for (const name of addEdits.keys()) lines.push(`would add worker ${name} (worker.mjs add: checkout, branch, port, setup)`)
  for (const e of workerEdits.values()) lines.push(`would set ${e.key ?? e.target} worker → ${e.value || 'automatic'}`)
}

console.log(edits.length ? lines.join('\n') : 'no edits: the owner changed nothing on the page')
if (command === 'apply' && edits.length) {
  const t = buildPage()
  if (t) console.log(`checklist page rebuilt: ${t.done} done · ${t.partial} in progress · ${t.todo} not started · next: ${t.next ?? 'none'}`)
  console.log('\nRepublish the page, then delete the handled edits with Artifact write_db (db_op "batch", writes below, 50 per call):')
  for (let i = 0; i < ids.length; i += 50) {
    console.log(JSON.stringify(ids.slice(i, i + 50).map((id) => ({ op: 'delete', collection: 'edits', doc_id: id }))))
  }
}
