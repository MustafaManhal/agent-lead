#!/usr/bin/env node
// The hub: one local server per project that the lead, the owner and every worker share. Agents connect over MCP
// (HTTP at /mcp/<agent>, or `hub.mjs stdio` for CLIs that only speak stdio) to see what everyone is doing, message
// each other, take short file locks, and wait for instructions. The owner gets a live board at http://127.0.0.1:<port>/
// with three columns (Not started, In progress, Done) and a bar of workers: drag a task to a column to change its
// plan marker, drop it on a worker to give it to them (the hub sends the worker its prompt).
//   node <tools>/hub.mjs start [--port 4747] [--background]   run the hub for the project in this checkout (the lead's)
//   node <tools>/hub.mjs stop | status                        stop it / show the URL and every agent
//   node <tools>/hub.mjs stdio [--agent <name>] [--repo <dir>] MCP over stdio for one agent (the name comes from the
//                                                              checkout when not given: a worker's name, or "lead")
//   node <tools>/hub.mjs connect [<agent>]                    the MCP settings for each CLI, ready to paste
//   node <tools>/hub.mjs send <to> <text…> [--as lead]        a message from the command line
//   node <tools>/hub.mjs release <agent>                      drop every lock an agent holds (land.mjs does this)
//   node <tools>/hub.mjs install-shim                         ~/.claude/agent-runs/agent-lead-hub (setup.sh runs it)
//   agent-lead-hub worker <name|N> <cli> [args]               open a worker: its checkout, its CLI, the join prompt;
//                                                              the hub can wake this session later (--no-wake: not)
//   agent-lead-hub lead <cli>                                 the same for a lead in any CLI
//   agent-lead-hub join <name|N> [--print]                    the join prompt for a session already open: printed,
//                                                              copied to the clipboard; starts the hub when down
// Runtime files live in the repository's shared .git folder, so every worktree finds the same hub:
// agent-lead-hub.json (port, pid, root) and agent-lead-hub-state.json (agents, messages, locks).
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { homedir } from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import { Hub, MAX_WAIT_S, RULES, normPath } from './hub-core.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(path.join(here, '../../../.claude-plugin/plugin.json'), 'utf8')).version
  } catch {
    return '0'
  }
})()
const SHIM = path.join(homedir(), '.claude/agent-runs/agent-lead-hub')
// Every running hub on this machine, so an agent started outside a project checkout still finds its hub.
const HUBS = path.join(homedir(), '.claude/agent-runs/agent-lead-hubs.json')
const DEFAULT_PORT = 4747

// ---- Small helpers that need no project ------------------------------------------------------------------------

function opt(args, name, fallback = null) {
  const i = args.indexOf(name)
  if (i < 0) return fallback
  const v = args[i + 1]
  args.splice(i, 2)
  return v ?? fallback
}
function flag(args, name) {
  const i = args.indexOf(name)
  if (i < 0) return false
  args.splice(i, 1)
  return true
}
const gitIn = (cwd, ...a) => spawnSync('git', a, { cwd, encoding: 'utf8' })
const real = (p) => {
  try {
    return realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}
const readJson = (f) => {
  try {
    return JSON.parse(readFileSync(f, 'utf8'))
  } catch {
    return null
  }
}

/** The checkout around `dir` and the repository's shared .git folder; null outside a repository. */
export function repoOf(dir) {
  const top = gitIn(dir, 'rev-parse', '--show-toplevel')
  if (top.status !== 0) return null
  const toplevel = top.stdout.trim()
  const common = path.resolve(toplevel, gitIn(toplevel, 'rev-parse', '--git-common-dir').stdout.trim())
  return { toplevel, common }
}

const runtimeFile = (common) => path.join(common, 'agent-lead-hub.json')
const stateFile = (common) => path.join(common, 'agent-lead-hub-state.json')
export const teamFile = (common) => path.join(common, 'agent-lead-team.json')
const workersOf = (common) => readJson(path.join(common, 'agent-lead-workers.json'))?.workers ?? []

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** The running hub for a repository: { port, pid, root } or null. */
export function runningHub(common) {
  const r = readJson(runtimeFile(common))
  return r && alive(r.pid) ? r : null
}

/** A registered worker's name for `toplevel`, or "lead" in the hub's own checkout; null otherwise. */
export function knownAgent(toplevel, common, hubRoot = null) {
  const me = real(toplevel)
  const w = workersOf(common).find((x) => real(x.path) === me)
  if (w) return w.name
  const root = hubRoot ?? readJson(runtimeFile(common))?.root ?? readJson(stateFile(common))?.root
  if (root && real(root) === me) return 'lead'
  return null
}

/** Who an agent in `toplevel` is: knownAgent, else the folder name. */
export function agentFor(toplevel, common, hubRoot = null) {
  return knownAgent(toplevel, common, hubRoot) ?? (path.basename(toplevel).replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 40) || 'agent')
}

/** "1" or "w1" means worker-1; anything else is kept as given. */
export function agentName(n) {
  const s = String(n ?? '').trim()
  const m = /^(?:w|worker-?)?(\d{1,3})$/i.exec(s)
  return m ? `worker-${Number(m[1])}` : s
}

/** The running hubs on this machine: [{ common, port, pid, root }]. */
export function liveHubs() {
  const all = readJson(HUBS) ?? {}
  return Object.entries(all)
    .map(([common, h]) => ({ common, ...h }))
    .filter((h) => h.pid && alive(h.pid) && runningHub(h.common)?.pid === h.pid)
}
function registerHub(common, entry) {
  try {
    mkdirSync(path.dirname(HUBS), { recursive: true })
    const all = readJson(HUBS) ?? {}
    if (entry) all[common] = entry
    else delete all[common]
    for (const [c, h] of Object.entries(all)) if (!h?.pid || !alive(h.pid)) delete all[c]
    const tmp = `${HUBS}.${process.pid}`
    writeFileSync(tmp, JSON.stringify(all, null, 1))
    renameSync(tmp, HUBS)
  } catch {}
}

/**
 * The project an agent belongs to: the checkout around `dir` when the project has a hub (or workers); otherwise the
 * one running hub that knows `name` (or the only running hub).
 */
export function projectFor(dir, name = null) {
  const repo = dir ? repoOf(dir) : null
  if (repo && (existsSync(runtimeFile(repo.common)) || existsSync(path.join(repo.common, 'agent-lead-workers.json')))) return repo
  const hubs = liveHubs()
  const pick = (name && hubs.find((h) => name === 'lead' || workersOf(h.common).some((w) => w.name === name))) || (hubs.length === 1 ? hubs[0] : null)
  return pick ? { toplevel: pick.root, common: pick.common } : null
}

// ---- MCP tools -------------------------------------------------------------------------------------------------

const str = (description) => ({ type: 'string', description })
const strs = (description) => ({ type: 'array', items: { type: 'string' }, description })
const num = (description) => ({ type: 'number', description })
const obj = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false })
const READ = { readOnlyHint: true, openWorldHint: false }

export const TOOLS = [
  {
    name: 'hub_join',
    description: 'Join the hub as the agent the owner named (for example "worker-1"). Call it first when your prompt names you. Returns the same as hub_whoami, including "next": what to do now.',
    inputSchema: obj({ agent: str('Your hub name, for example "worker-1" (or just "1").') }, ['agent']),
  },
  { name: 'hub_whoami', description: 'Your name, role, checkout and dev-server port on the hub, the hub rules, and your current task.', inputSchema: obj(), annotations: READ },
  {
    name: 'hub_status',
    description: 'Tell everyone what you are doing now. Call it when you start a task, at each new step, and when you finish (state "idle" or "reported").',
    inputSchema: obj({
      doing: str('One line: what you are doing right now.'),
      task: str('The task key you are on (for example "M3-2"), or "" for none.'),
      files: strs('Repo-relative files you are working in.'),
      progress: num('How much of the task is done, 0 to 100. The owner sees it as a progress bar on your card. Raise it at every step.'),
      state: { type: 'string', enum: ['working', 'idle', 'blocked', 'reported'], description: 'Defaults to working when "doing" is set.' },
    }),
  },
  { name: 'hub_agents', description: 'Every agent: role, online or not, state, task, what it is doing, the files it holds locked and the files its checkout has changed that are not landed yet.', inputSchema: obj(), annotations: READ },
  {
    name: 'hub_send',
    description: 'Send a message to one agent ("lead", "owner", "worker-2", …) or to "all". Use kind "instruction" for work to do, "question" when you need an answer.',
    inputSchema: obj({ to: str('Agent name, "lead", "owner" or "all".'), text: str('The message.'), kind: { type: 'string', enum: ['message', 'instruction', 'question', 'answer', 'report', 'info'] }, task: str('Task key it is about, if any.') }, ['to', 'text']),
  },
  {
    name: 'hub_inbox',
    description: `Your unread messages (instructions, answers, notices), marked read. With wait_seconds (up to ${MAX_WAIT_S}) it waits for the next message when there is none: call it again and again while you wait for an instruction.`,
    inputSchema: obj({ wait_seconds: num(`0 to ${MAX_WAIT_S}; 0 returns at once.`) }),
  },
  {
    name: 'hub_lock',
    description: 'Lock repo-relative files (a folder ends with "/") before you edit them. All or none: if another agent holds one, it waits up to wait_seconds for the release, then gives them to you. Release with hub_unlock as soon as your edit is written.',
    inputSchema: obj({
      paths: strs('Repo-relative paths, for example ["packages/i18n/messages/en.json"].'),
      reason: str('Short reason others will see.'),
      wait_seconds: num(`How long to wait for another agent's lock, 0 to ${MAX_WAIT_S}. Default 20.`),
      minutes: num('Lock lifetime if you forget to unlock, 1 to 120. Default 10.'),
    }, ['paths']),
  },
  { name: 'hub_unlock', description: 'Release your locks: the given paths, or all of them when paths is empty.', inputSchema: obj({ paths: strs('Paths to release; empty releases all your locks.') }) },
  { name: 'hub_locks', description: 'Every lock on the hub: path, holder, reason, seconds left.', inputSchema: obj(), annotations: READ },
  {
    name: 'hub_board',
    description: 'The task board from the plan: Not started, In progress and Done, with each task\'s worker, brief and state. Workers see their own prompt.',
    inputSchema: obj({ status: { type: 'string', enum: ['todo', 'partial', 'done'] }, milestone: str('Milestone tag, for example "M5".') }),
    annotations: READ,
  },
  { name: 'hub_history', description: 'The last messages on the hub, or those to and from one agent.', inputSchema: obj({ agent: str('Only this agent\'s messages.'), limit: num('How many, up to 200. Default 30.') }), annotations: READ },
  {
    name: 'hub_report',
    description: 'You finished a task or a review round: tells the lead (with your summary) and sets you to "reported". Write the report file first.',
    inputSchema: obj({ summary: str('Two or three lines: what is done, what is left, anything the lead must look at.'), task: str('Task key.') }, ['summary']),
  },
  {
    name: 'hub_assign',
    description: 'Lead only. Give a task to a worker: records it and sends the worker its prompt as an instruction. worker "" takes it back.',
    inputSchema: obj({ task: str('Task key ("M5-2") or brief file ("35-request-detail.md").'), worker: str('Worker name, or "" to unassign.'), note: str('Extra text sent with the prompt.') }, ['task', 'worker']),
  },
  {
    name: 'hub_wake',
    description: 'Lead only. Send a worker an instruction and wake it, even when its session ended its turn without reporting (quota, a crash, it simply stopped). The answer says whether it can be reached. Do not use it on a worker that is really working: it types into its session once the screen is quiet.',
    inputSchema: obj({ worker: str('Worker name.'), text: str('The instruction.'), task: str('Task key it is about, if any.') }, ['worker', 'text']),
  },
  {
    name: 'hub_move',
    description: 'Lead only. Set a task\'s status in the plan: todo (Not started), partial (In progress) or done.',
    inputSchema: obj({ task: str('Task key.'), status: { type: 'string', enum: ['todo', 'partial', 'done'] } }, ['task', 'status']),
  },
]

// ---- The server ------------------------------------------------------------------------------------------------

async function startServer(args) {
  const portArg = opt(args, '--port')
  const rootArg = opt(args, '--root')
  if (rootArg) process.chdir(rootArg)
  const repo = repoOf(process.cwd())
  if (!repo) throw new Error('not inside a git repository: run the hub in the lead checkout')
  const existing = runningHub(repo.common)
  if (existing) {
    console.log(`hub already running: http://127.0.0.1:${existing.port}/ (pid ${existing.pid}, root ${existing.root})`)
    return null
  }
  process.chdir(repo.toplevel)
  const lib = await import('./lib.mjs')
  const keys = await import('./keys.mjs')
  const { config, abs, toolsDir, run } = lib
  const root = repo.toplevel
  const common = repo.common

  const hub = new Hub(readJson(stateFile(common)) ?? {})
  hub.root = root
  let saveTimer = null
  const save = () => {
    clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      const tmp = `${stateFile(common)}.tmp`
      writeFileSync(tmp, JSON.stringify(hub))
      renameSync(tmp, stateFile(common))
    }, 250)
  }
  hub.listeners.add(save)

  // ---- The board, from the plan and the briefs ----
  let board = { at: 0, sig: '', data: null }
  const signature = () => {
    const files = [config.plan && abs(config.plan), abs('.agent-lead/briefs'), abs('.agent-lead/briefs/.assign.json')].filter(Boolean)
    return files.map((f) => (existsSync(f) ? statSync(f).mtimeMs : 0)).join('|')
  }
  function computeBoard(force = false) {
    const sig = signature()
    if (!force && board.data && board.sig === sig && Date.now() - board.at < 60_000) return board.data
    if (!config.plan || !existsSync(abs(config.plan))) return (board = { at: Date.now(), sig, data: { tasks: [], milestones: [], workers: [] } }).data
    const promptsFile = abs('.agent-lead/prompts.json')
    run('node', [path.join(toolsDir, 'prompts.mjs'), '--json', promptsFile])
    const prompts = readJson(promptsFile) ?? { entries: [], workers: [] }
    const text = readFileSync(abs(config.plan), 'utf8')
    const rows = text.split('\n')
    // Only the plan sections the checklist page shows (config page.sections, a regex on "## " headings).
    const sectionRe = config.page?.sections ? new RegExp(config.page.sections) : null
    const inSection = []
    let section = ''
    const milestones = []
    const seen = new Set()
    rows.forEach((line, n) => {
      const h2 = /^##\s+(.*)$/.exec(line)
      if (h2) section = h2[1]
      inSection[n] = !sectionRe || sectionRe.test(section)
      const h = /^#{2,3}\s+(.*)$/.exec(line)
      const t = h && keys.milestoneTag(h[1])
      if (t && !seen.has(t) && inSection[n]) {
        seen.add(t)
        const m = keys.MILESTONE.exec(h[1])
        milestones.push({ tag: t, title: (m ? m[3] : h[1]).replace(/\s*\([^)]*\)\s*$/, '').trim() })
      }
    })
    const byKey = new Map()
    for (const e of prompts.entries ?? []) if (e.key) (byKey.get(e.key) ?? byKey.set(e.key, []).get(e.key)).push(e)
    const where = Object.fromEntries((prompts.workers ?? []).map((w) => [w.name, w.where]))
    const rank = { report: 3, round: 2, ready: 1 }
    const tasks = keys.planKeys(text).filter((i) => i.depth === 0 && inSection[i.line]).map((i) => {
      const mark = /^\s*- \[(x|~| )\]/.exec(rows[i.line])?.[1] ?? ' '
      const status = mark === 'x' ? 'done' : mark === '~' ? 'partial' : 'todo'
      const entries = byKey.get(i.key) ?? []
      // The brief being worked on wins over one still waiting for it (26a before 26, 47a before 47).
      const open = entries.filter((e) => e.state !== 'done').sort((a, b) => (rank[b.state] ?? 0) - (rank[a.state] ?? 0) || Number(Boolean(b.worker)) - Number(Boolean(a.worker)))[0] ?? null
      const last = open ?? entries[entries.length - 1] ?? null
      const size = /`\{(easy|hard)\}`/.exec(i.text)?.[1] ?? null
      const clean = keys.itemParts(i.text).lead.replace(/\s*`\{(easy|hard)\}`/g, '').trim()
      return {
        key: i.key,
        milestone: keys.tagOf(i.key),
        title: clean.replace(/\s*\((FR|NFR|D|R)-[^)]*\)\.?$/, '').split(/:\s/)[0].replace(/[.:]$/, '').slice(0, 90),
        text: clean,
        status,
        size,
        brief: last?.brief ?? null,
        briefState: open ? open.state : entries.length ? 'done' : null,
        round: last?.round ?? null,
        worker: last?.worker ?? null,
        needs: open?.needs ?? [],
        template: open?.template ?? null,
        wanted: hub.wanted[i.key] ?? null,
      }
    })
    const workers = [...new Map([...workersOf(common).map((w) => [w.name, { name: w.name, path: w.path, port: w.port, branch: w.branch }])]).values()]
    const used = new Set(tasks.map((t) => t.milestone))
    board = { at: Date.now(), sig, data: { tasks, milestones: milestones.filter((m) => used.has(m.tag)), workers, where } }
    return board.data
  }
  const promptFor = (task, worker) => {
    const b = computeBoard()
    if (!task?.template || !worker) return null
    return task.template.replaceAll('{{worker}}', worker).replaceAll('{{where}}', b.where?.[worker] ?? '')
  }
  const findTask = (ref) => {
    const b = computeBoard()
    return b.tasks.find((t) => t.key === ref || t.brief === ref) ?? null
  }

  // ---- Changed files per checkout (not landed), so agents see overlaps before they collide ----
  const changedCache = new Map()
  const leadBranch = () => gitIn(root, 'rev-parse', '--abbrev-ref', 'HEAD').stdout.trim()
  function changedFiles(dir) {
    if (!dir || !existsSync(dir)) return []
    const c = changedCache.get(dir)
    if (c && Date.now() - c.at < 15_000) return c.files
    const files = new Set()
    for (const line of gitIn(dir, 'status', '--porcelain', '-uall').stdout.split('\n')) {
      const p = line.slice(3).trim()
      if (p) files.add(p.includes(' -> ') ? p.split(' -> ')[1] : p)
    }
    const base = leadBranch()
    if (base && real(dir) !== real(root)) for (const p of gitIn(dir, 'diff', '--name-only', `${base}...HEAD`).stdout.split('\n')) if (p.trim()) files.add(p.trim())
    const list = [...files].filter((p) => !p.startsWith('.agent-lead/')).slice(0, 300)
    changedCache.set(dir, { at: Date.now(), files: list })
    return list
  }
  const registryInfo = (name) => workersOf(common).find((w) => w.name === name)
  /** The paths git ignores in `name`'s own checkout (.dev.vars and the like): each checkout has its own copy. */
  const ignoredIn = (name, paths) => {
    const dir = registryInfo(name)?.path ?? (name === 'lead' ? root : hub.agents[name]?.checkout)
    const list = paths.map(normPath).filter(Boolean)
    if (!dir || !list.length || !existsSync(dir)) return []
    const r = gitIn(dir, 'check-ignore', '--', ...list)
    const out = new Set((r.stdout ?? '').split('\n').map((x) => normPath(x)).filter(Boolean))
    return list.filter((p) => out.has(p))
  }
  const agentView = () =>
    hub.list().map((a) => {
      const w = registryInfo(a.name)
      const dir = a.checkout ?? w?.path ?? (a.role === 'lead' ? root : null)
      return { ...a, wakeable: hub.reach(a.name) != null, checkout: dir, port: a.port ?? w?.port ?? null, changed: a.role === 'owner' ? [] : changedFiles(dir) }
    })
  const touch = (name) => {
    const w = registryInfo(name)
    return hub.touch(name, w ? { checkout: w.path, port: w.port } : name === 'lead' ? { checkout: root } : {})
  }
  for (const w of workersOf(common)) if (!hub.agents[w.name]) hub.touch(w.name, { checkout: w.path, port: w.port }).lastSeen = null
  if (!hub.agents.lead) hub.touch('lead', { checkout: root }).lastSeen = null

  // ---- Owner and lead actions on the board ----
  function moveTask(by, ref, status) {
    const t = findTask(ref)
    if (!t) throw new Error(`no task ${ref} in the plan`)
    if (!['todo', 'partial', 'done'].includes(status)) throw new Error('status must be todo, partial or done')
    const file = abs(config.plan)
    const next = keys.setStatus(readFileSync(file, 'utf8'), t.key, keys.MARKS[status])
    if (next == null) throw new Error(`marker for ${t.key} not found`)
    writeFileSync(file, next)
    computeBoard(true)
    if (by !== 'lead') hub.send(by, { to: 'lead', kind: 'info', task: t.key, text: `${by} moved ${t.key} "${t.title}" to ${status === 'todo' ? 'Not started' : status === 'partial' ? 'In progress' : 'Done'} (plan marker changed; commit it with the next ship).` })
    hub.changed()
    return { key: t.key, status }
  }
  function assignTask(by, ref, worker, note = '') {
    const t = findTask(ref)
    if (!t) throw new Error(`no task ${ref} in the plan`)
    const name = (worker ?? '').trim()
    if (name && !registryInfo(name) && hub.agents[name]?.role !== 'worker') throw new Error(`no worker named ${name}: add it first`)
    const prompts = path.join(toolsDir, 'prompts.mjs')
    if (!name) {
      if (t.brief) run('node', [prompts, '--release', t.brief])
      delete hub.wanted[t.key]
      computeBoard(true)
      hub.changed()
      return { key: t.key, worker: null }
    }
    if (!t.brief || t.briefState === 'done' || !t.template) {
      hub.wanted[t.key] = name
      hub.send(by, { to: 'lead', kind: 'instruction', task: t.key, text: `${by === 'lead' ? 'Assign' : `The owner wants ${name} on`} ${t.key} "${t.title}". It has no open brief yet: write the brief (Worker: ${name}), then hub_assign ${t.key} to ${name}.` })
      return { key: t.key, worker: name, waitingForBrief: true }
    }
    const r = run('node', [prompts, '--assign', t.brief, name])
    if (r.status !== 0) throw new Error(r.out.trim().split('\n').pop())
    delete hub.wanted[t.key]
    computeBoard(true)
    const fresh = findTask(t.key)
    const prompt = promptFor(fresh, name)
    hub.send(by, { to: name, kind: 'instruction', task: t.key, text: `${prompt}${note ? `\n\n${note}` : ''}\n\nWhen you start: hub_status with task "${t.key}". When done: the report, then hub_report.` })
    if (by !== 'lead') hub.send(by, { to: 'lead', kind: 'info', task: t.key, text: `${by} gave ${t.key} "${t.title}" to ${name}; the hub sent ${name} the prompt.` })
    hub.changed()
    return { key: t.key, worker: name, brief: t.brief, sent: true }
  }
  const adding = new Set()
  function addWorker(by, name) {
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(name ?? '')) throw new Error('a worker name is letters, digits, - and _')
    if (registryInfo(name)) throw new Error(`${name} already exists`)
    if (adding.has(name)) return { name, started: false }
    adding.add(name)
    const child = spawn(process.execPath, [path.join(toolsDir, 'worker.mjs'), 'add', name], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    child.on('close', (code) => {
      adding.delete(name)
      const w = registryInfo(name)
      if (w) hub.touch(name, { checkout: w.path, port: w.port }).lastSeen = null
      computeBoard(true)
      hub.send('hub', { to: by, kind: 'info', text: code === 0 ? `${name} is ready: ${out.trim().split('\n').slice(-3).join(' · ')}` : `Adding ${name} failed: ${out.trim().split('\n').pop()}` })
      if (by !== 'lead') hub.send('hub', { to: 'lead', kind: 'info', text: `The owner added worker ${name}${code === 0 ? '' : ' (failed)'}.` })
    })
    return { name, started: true }
  }

  // ---- MCP ----
  const ok = (value) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 1) }] })
  /** A worker's answer carries what it skipped (unread messages, a stale card, held locks), so no rule is forgotten. */
  const withReminders = (agent, result) => {
    const list = hub.reminders(agent)
    if (!list.length) return result
    return { ...result, content: [...result.content, { type: 'text', text: `HUB REMINDERS (do these now):\n${list.map((r) => `- ${r}`).join('\n')}` }] }
  }
  const fail = (text) => ({ content: [{ type: 'text', text }], isError: true })
  const REACH = {
    inbox: 'delivered: it is waiting in hub_inbox',
    wrapper: 'its wake wrapper types a wake line into the session as soon as it is quiet',
    wait: 'its background "agent-lead-hub wait" wakes the session',
  }
  const delivery = (name) => REACH[hub.reach(name)] ?? `queued only: nothing can wake ${name}. The owner opens it with "agent-lead-hub ${name} <cli>" (that session can be woken).`
  /** What a worker with nothing to do is told: stop when the hub can wake it, else keep waiting. */
  const waitText = (name) => {
    const how = hub.reach(name)
    return how === 'wrapper' || how === 'wait'
      ? 'then you may end your turn: the hub wakes you when a message comes. Call hub_inbox when it does.'
      : `then hub_inbox with wait_seconds ${MAX_WAIT_S - 5}, again and again, until an instruction arrives; then do it. Do not end your turn: nothing can wake this session.`
  }
  async function callTool(agent, name, a = {}, signal) {
    const me = touch(agent)
    const lead = me.role === 'lead'
    switch (name) {
      case 'hub_join':
      case 'hub_whoami': {
        if (name === 'hub_join' && a.agent && agentName(a.agent) !== agent) return fail(`This connection is already "${agent}" (its URL or checkout names it). Use a connection for ${agentName(a.agent)} instead.`)
        const w = registryInfo(agent)
        const mine = computeBoard().tasks.filter((t) => t.worker === agent && t.briefState && t.briefState !== 'done')
        // Only work the lead or the owner gave (an instruction for it) or that this agent already started: an idle
        // worker waits for instructions, even when the plan suggests its next task.
        // An instruction counts until this agent reports that task (a review round needs a new one).
        const given = (t) => {
          const reported = Math.max(0, ...hub.messages.filter((m) => m.from === agent && m.kind === 'report' && m.task === t.key).map((m) => m.at))
          return (me.task === t.key && me.state === 'working') || hub.messages.some((m) => m.to === agent && m.kind === 'instruction' && m.task === t.key && m.at > reported)
        }
        // A task the lead or the owner gave stays this worker's task even while the plan's queue puts an older brief
        // of the same worker first ("wait"): the instruction is what counts.
        const todo = mine.find((t) => (t.briefState === 'round' || t.briefState === 'ready') && given(t)) ?? mine.find((t) => t.briefState === 'wait' && given(t))
        const waiting = mine.find((t) => t.briefState === 'report')
        // Assigned but not workable now (its needs are not done, or a step waits for the lead): say so, not "no task".
        // Only a task really given to this worker (an instruction for it), not one the plan merely suggests.
        const held = mine.find((t) => t.briefState !== 'done' && hub.messages.some((m) => m.to === agent && m.kind === 'instruction' && m.task === t.key))
        const unread = hub.unread(agent).length
        if (name === 'hub_join') me.joined = true
        const wait = waitText(agent)
        const next = me.role === 'lead'
          ? `You are the lead. hub_inbox for reports and questions${unread ? ` (${unread} unread)` : ''}, hub_agents for everyone.`
          : unread
            ? `You have ${unread} unread message(s): hub_inbox now and follow the newest instruction.`
            : todo
              ? `Do ${todo.key} now (round ${todo.round ?? 1}): follow its prompt below. First hub_status {task: "${todo.key}", doing: "reading the brief", progress: 5}, then the worker loop in the rules.`
              : waiting
                ? `Your report for ${waiting.key} waits for the lead's review. Do not change code. hub_status with state "reported" and task "${waiting.key}", ${wait}`
                : held
                  ? `Your task ${held.key} (${held.brief}) is assigned to you but on hold: ${held.needs?.length ? `it needs ${held.needs.join(', ')} first, or ` : ''}it waits for the lead's go for its next step. Do not start other work. hub_status {task: "${held.key}", state: "waiting", doing: "waiting for the lead's go"}, ${wait}`
                  : `No task for you yet. hub_status with state "idle", ${wait}`
        return ok({ agent, role: me.role, next, read: 'Read "rules" below now and follow them for the whole session; the hub adds HUB REMINDERS to its answers when you skip one.', rules: RULES, checkout: me.checkout ?? w?.path ?? null, devPort: w?.port ?? null, hub: `http://127.0.0.1:${server.address().port}/`, myTasks: mine.map((t) => ({ key: t.key, title: t.title, brief: t.brief, round: t.round, state: t.briefState, prompt: todo && t.key === todo.key ? promptFor(t, agent) : undefined })) })
      }
      case 'hub_status': {
        const a2 = hub.setStatus(agent, a)
        // An agent that starts a task moves it to In progress on the board.
        if (a.task && (a.state ?? 'working') === 'working') {
          const t = findTask(a.task)
          if (t && t.status === 'todo') moveTask('lead', t.key, 'partial')
        }
        return ok({ saved: true, state: a2.state, task: a2.task, progress: a2.progress ?? null, next: 'Call hub_status again whenever what you do changes; hub_inbox (wait_seconds 0) between steps.' })
      }
      case 'hub_agents':
        return ok(agentView().map(({ name, role, online, state, task, doing, progress, locks, changed, unread, port }) => ({ name, role, online, wakeable: hub.reach(name) != null, state, task, doing, progress: progress ?? null, locks, changedNotLanded: changed.slice(0, 40), changedCount: changed.length, unread, port })))
      case 'hub_send': {
        if (a.to !== 'all' && a.to !== 'lead' && a.to !== 'owner' && !hub.agents[a.to] && !registryInfo(a.to)) return fail(`no agent named ${a.to}; hub_agents lists them`)
        const m = hub.send(agent, a)
        return ok({ sent: m.id, to: m.to, ...(m.to === 'all' || m.to === 'owner' ? {} : { delivery: delivery(m.to) }) })
      }
      case 'hub_inbox': {
        const list = await hub.inbox(agent, Number(a.wait_seconds) || 0, signal)
        if (!list.length) return ok(`No messages${a.wait_seconds ? ` (waited ${Math.min(Number(a.wait_seconds), MAX_WAIT_S)} s)` : ''}. ${me.role === 'worker' && me.state !== 'working' ? `Waiting for an instruction: ${waitText(agent)}` : ''}`.trim())
        return ok(list.map((m) => ({ from: m.from, kind: m.kind, task: m.task, at: new Date(m.at).toISOString(), text: m.text })))
      }
      case 'hub_lock': {
        const local = ignoredIn(agent, Array.isArray(a.paths) ? a.paths : [a.paths])
        const r = await hub.lock(agent, { paths: a.paths, reason: a.reason, waitS: a.wait_seconds ?? 20, minutes: a.minutes, local }, signal)
        const others = agentView().filter((x) => x.name !== agent && x.role !== 'owner')
        const alsoChanged = []
        for (const x of others) for (const p of r.paths.filter((q) => !(r.localOnly ?? []).includes(q))) if (x.changed.some((c) => c === p || (p.endsWith('/') && c.startsWith(p)))) alsoChanged.push({ agent: x.name, path: p })
        if (!r.granted) return ok({ ...r, next: 'Still held. Work on something else, call hub_lock again, or hub_send the holder.' })
        return ok({ ...r, ...(alsoChanged.length ? { alsoChangedBy: alsoChanged, note: 'These files are also changed (not landed yet) in another checkout: keep your edit small and tell that agent or the lead.' } : {}), next: 'Edit now, then hub_unlock these paths.' })
      }
      case 'hub_unlock':
        return ok({ released: hub.unlock(agent, a.paths ?? null) })
      case 'hub_locks':
        hub.reap()
        return ok(Object.values(hub.locks).map((l) => ({ path: l.path, holder: l.holder, reason: l.reason, expiresInS: Math.round((l.until - Date.now()) / 1000), ...(l.local ? { local: 'its own checkout only' } : {}) })))
      case 'hub_board': {
        const b = computeBoard()
        const tasks = b.tasks.filter((t) => (!a.status || t.status === a.status) && (!a.milestone || t.milestone === a.milestone))
        return ok(tasks.map(({ template, text, ...t }) => ({ ...t, ...(t.worker === agent || lead ? { prompt: promptFor({ template }, t.worker ?? agent) } : {}) })))
      }
      case 'hub_history':
        return ok(hub.history({ name: a.agent ?? null, limit: Math.min(Number(a.limit) || 30, 200) }).map(({ readBy, ...m }) => ({ ...m, at: new Date(m.at).toISOString() })))
      case 'hub_report': {
        hub.setStatus(agent, { state: 'reported', doing: `reported${a.task ? ` ${a.task}` : ''}`, task: a.task ?? me.task })
        hub.send(agent, { to: 'lead', kind: 'report', task: a.task ?? me.task, text: a.summary })
        hub.unlock(agent)
        return ok({ told: 'lead', next: `Wait for the lead's answer: ${waitText(agent)}` })
      }
      case 'hub_assign':
        if (!lead) return fail('only the lead assigns tasks; ask with hub_send to "lead"')
        {
          const r = assignTask(agent, a.task, a.worker, a.note)
          return ok(r.sent ? { ...r, delivery: delivery(r.worker) } : r)
        }
      case 'hub_wake': {
        if (!lead) return fail('only the lead wakes workers; ask with hub_send to "lead"')
        const to = agentName(a.worker)
        if (!hub.agents[to] && !registryInfo(to)) return fail(`no agent named ${to}; hub_agents lists them`)
        const m = hub.send(agent, { to, text: a.text, kind: 'instruction', task: a.task ?? null })
        m.wake = true
        hub.changed()
        return ok({ sent: m.id, to, reachable: hub.reach(to) != null, delivery: delivery(to) })
      }
      case 'hub_move':
        if (!lead) return fail('only the lead moves tasks; ask with hub_send to "lead"')
        return ok(moveTask(agent, a.task, a.status))
      default:
        return fail(`unknown tool ${name}`)
    }
  }

  const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05']
  async function rpc(agent, msg, signal) {
    const { id, method, params } = msg ?? {}
    const reply = (result) => ({ jsonrpc: '2.0', id, result })
    const error = (code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })
    if (!method) return error(-32600, 'invalid request')
    if (method.startsWith('notifications/')) return null
    try {
      switch (method) {
        case 'initialize':
          touch(agent)
          hub.changed()
          return reply({ protocolVersion: PROTOCOLS.includes(params?.protocolVersion) ? params.protocolVersion : PROTOCOLS[0], capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'agent-lead-hub', version: VERSION }, instructions: `${RULES}\n\nYou are "${agent}".` })
        case 'ping':
          return reply({})
        case 'tools/list':
          return reply({ tools: TOOLS })
        case 'tools/call':
          if (!TOOLS.some((t) => t.name === params?.name)) return error(-32602, `unknown tool ${params?.name}`)
          try {
            return reply(withReminders(agent, await callTool(agent, params.name, params.arguments ?? {}, signal)))
          } catch (e) {
            return reply(withReminders(agent, fail(String(e.message ?? e))))
          }
        default:
          return error(-32601, `method not found: ${method}`)
      }
    } catch (e) {
      return error(-32603, String(e.message ?? e))
    }
  }

  // ---- HTTP ----
  // ---- The checklist page, served live: the team strip on top, the board's edits applied at once ----
  const teamSnapshot = () => {
    const titles = new Map(computeBoard().tasks.map((t) => [t.key, t.title]))
    return {
      at: Date.now(),
      hub: `http://127.0.0.1:${server.address().port}/`,
      page: pageVersion(),
      agents: agentView()
        .filter((a) => a.role !== 'owner')
        .map((a) => ({ name: a.name, role: a.role, online: a.online, state: a.state, task: a.task, taskTitle: a.task ? (titles.get(a.task) ?? null) : null, doing: a.doing, progress: a.progress ?? null, locks: a.locks, changedCount: a.changed.length, unread: a.unread, lastCall: a.lastSeen ?? null, cli: a.cli ?? null, port: a.port ?? null })),
    }
  }
  // The snapshot every page build embeds (lib.buildPage reads it while the hub runs): the cloud copy shows the team
  // as of its last publish.
  let teamTimer = null
  const writeTeam = () => {
    clearTimeout(teamTimer)
    teamTimer = setTimeout(() => {
      try {
        const tmp = `${teamFile(common)}.tmp`
        writeFileSync(tmp, JSON.stringify(teamSnapshot()))
        renameSync(tmp, teamFile(common))
      } catch {}
    }, 500)
  }
  hub.listeners.add(writeTeam)
  const pageFile = () => (config.page?.out ? abs(config.page.out) : null)
  const pageVersion = () => {
    const f = pageFile()
    return f && existsSync(f) ? String(Math.round(statSync(f).mtimeMs)) : null
  }
  let pageSig = null
  /** Rebuilds the checklist page when the plan, a brief or an assignment changed since the last build. */
  function ensurePage() {
    const f = pageFile()
    if (!f || !config.plan) return null
    const sig = signature()
    if (sig !== pageSig || !existsSync(f)) {
      try {
        writeFileSync(teamFile(common), JSON.stringify(teamSnapshot()))
      } catch {}
      lib.buildPage()
      pageSig = signature()
    }
    return existsSync(f) ? readFileSync(f, 'utf8') : null
  }
  const servePage = () => {
    const html = ensurePage()
    if (!html) return '<!doctype html><meta charset="utf-8"><title>agent-lead hub</title><p>No checklist page: set "plan" and "page.out" in .agent-lead/config.json.</p>'
    const boot = `<script>window.__AGENT_LEAD_HUB__=${JSON.stringify({ page: pageVersion() })}</script>`
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${boot}</head><body>${html}</body></html>`
  }
  const sse = new Set()
  hub.listeners.add((v) => {
    for (const res of sse) res.write(`data: ${v}\n\n`)
  })
  const body = (req) =>
    new Promise((resolve, reject) => {
      let data = ''
      req.on('data', (c) => {
        data += c
        if (data.length > 2_000_000) reject(new Error('too large'))
      })
      req.on('end', () => resolve(data))
      req.on('error', reject)
    })
  const send = (res, code, value, type = 'application/json') => {
    res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' })
    res.end(type === 'application/json' ? JSON.stringify(value) : value)
  }
  const statePayload = () => ({
    version: hub.version,
    project: path.basename(path.basename(common) === '.git' ? path.dirname(common) : root),
    root,
    board: (({ where, ...b }) => ({ ...b, tasks: b.tasks.map(({ template, ...t }) => ({ ...t, prompt: t.worker && template ? promptFor({ template }, t.worker) : null })) }))(computeBoard()),
    agents: agentView(),
    locks: Object.values(hub.locks),
    messages: hub.history({ limit: 120 }).map(({ readBy, ...m }) => ({ ...m, read: readBy })),
    adding: [...adding],
  })

  let server
  const handler = async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const port = server.address().port
    // Only this machine: reject other Host names (DNS rebinding) and cross-site browser requests.
    const host = (req.headers.host ?? '').toLowerCase()
    if (![`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(host)) return send(res, 403, { error: 'host not allowed' })
    const origin = req.headers.origin
    if (origin && !['http://127.0.0.1', 'http://localhost', 'http://[::1]'].map((o) => `${o}:${port}`).includes(origin)) return send(res, 403, { error: 'origin not allowed' })
    const ac = new AbortController()
    res.on('close', () => ac.abort())
    try {
      if (url.pathname.startsWith('/mcp')) {
        const agent = decodeURIComponent(url.pathname.split('/')[2] ?? url.searchParams.get('agent') ?? '').trim()
        if (!/^[A-Za-z0-9_-]{1,40}$/.test(agent)) return send(res, 400, { error: 'connect to /mcp/<agent>, for example /mcp/worker-1' })
        if (req.method === 'GET') return send(res, 405, { error: 'this hub answers POST only' })
        if (req.method === 'DELETE') return send(res, 200, {})
        if (req.method !== 'POST') return send(res, 405, { error: 'POST only' })
        const parsed = JSON.parse((await body(req)) || 'null')
        if (Array.isArray(parsed)) {
          const out = (await Promise.all(parsed.map((m) => rpc(agent, m, ac.signal)))).filter(Boolean)
          return out.length ? send(res, 200, out) : (res.writeHead(202), res.end())
        }
        const out = await rpc(agent, parsed, ac.signal)
        if (!out) return res.writeHead(202), res.end()
        return send(res, 200, out)
      }
      if (url.pathname === '/' && req.method === 'GET') return send(res, 200, servePage(), 'text/html; charset=utf-8')
      if (url.pathname === '/api/team') {
        ensurePage()
        return send(res, 200, teamSnapshot())
      }
      if (url.pathname === '/health') return send(res, 200, { ok: true, version: VERSION, root })
      if (url.pathname === '/api/state') return send(res, 200, statePayload())
      if (url.pathname === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' })
        res.write(`data: ${hub.version}\n\n`)
        sse.add(res)
        const beat = setInterval(() => res.write(': beat\n\n'), 25_000)
        res.on('close', () => {
          clearInterval(beat)
          sse.delete(res)
        })
        return
      }
      const named = (n) => (/^[A-Za-z0-9_-]{1,40}$/.test(n ?? '') ? n : null)
      if (url.pathname === '/api/check') {
        const agent = named(url.searchParams.get('agent'))
        if (!agent) return send(res, 400, { error: 'agent?' })
        touch(agent)
        const p = url.searchParams.get('path') ?? ''
        return send(res, 200, hub.check(agent, p, { local: ignoredIn(agent, [p]).length > 0 }))
      }
      if (url.pathname === '/api/ping') {
        const agent = named(url.searchParams.get('agent'))
        if (!agent) return send(res, 400, { error: 'agent?' })
        if (!hub.agents[agent]) touch(agent)
        const cli = url.searchParams.get('cli')
        if (cli && /^[A-Za-z0-9._-]{1,30}$/.test(cli) && hub.agents[agent].cli !== cli) {
          hub.agents[agent].cli = cli
          hub.changed()
        }
        hub.heartbeat(agent)
        return send(res, 200, { ok: true })
      }
      if (url.pathname === '/api/unread') {
        const agent = named(url.searchParams.get('agent'))
        if (!agent) return send(res, 400, { error: 'agent?' })
        const waker = url.searchParams.get('waker')
        const waiter = url.searchParams.get('waiter')
        // A wrapper or a wait only watches: it keeps the agent online without counting as a call the agent made.
        if (waker || waiter) {
          if (!hub.agents[agent]) touch(agent)
          hub.heartbeat(agent)
        } else touch(agent)
        // "hub.mjs wait" polls with waiter=1 and wake.py with waker=1: a message will then wake the session.
        if (waiter) hub.waits[agent] = Date.now() + WAITER_MS
        if (waker) hub.wakers[agent] = Date.now() + WAITER_MS
        const list = hub.unread(agent)
        const last = list[list.length - 1]
        const brief = (m, n) => ({ from: m.from, kind: m.kind, task: m.task ?? null, text: m.text.slice(0, n) })
        return send(res, 200, {
          count: list.length,
          last: last ? brief(last, 160) : null,
          messages: list.slice(-20).map((m) => brief(m, 600)),
          lastId: last?.id ?? 0,
          instructionId: list.filter((m) => m.kind === 'instruction').pop()?.id ?? 0,
          waiting: (hub.waits[agent] ?? 0) > Date.now(),
          wrapped: (hub.wakers[agent] ?? 0) > Date.now(),
          joined: Boolean(hub.agents[agent]?.joined),
          wake: hub.wake(agent),
          reminders: hub.reminders(agent),
        })
      }
      if (req.method !== 'POST') return send(res, 404, { error: 'not found' })
      const input = JSON.parse((await body(req)) || '{}')
      const by = input.as === 'lead' ? 'lead' : 'owner'
      if (url.pathname === '/api/move') return send(res, 200, moveTask(by, input.key, input.status))
      if (url.pathname === '/api/assign') return send(res, 200, assignTask(by, input.key, input.worker ?? '', input.note ?? ''))
      if (url.pathname === '/api/add-worker') return send(res, 200, addWorker(by, input.name))
      if (url.pathname === '/api/send') {
        if (input.to !== 'all' && !hub.agents[input.to] && !registryInfo(input.to)) throw new Error(`no agent named ${input.to}`)
        return send(res, 200, { id: hub.send(by, { to: input.to, text: input.text, kind: input.kind ?? 'instruction' }).id })
      }
      // Claude Code hooks (hooks/hub-guard.mjs): a session started a turn (busy) or ended one (idle).
      if (url.pathname === '/api/presence') {
        const agent = named(input.agent)
        if (!agent) throw new Error('agent?')
        const a = touch(agent)
        if (input.state === 'busy' && a.state !== 'working') hub.setStatus(agent, { state: 'working', doing: a.role === 'lead' ? 'Working on a request' : a.doing })
        else if (input.state === 'idle' && a.state === 'working') hub.setStatus(agent, { state: 'idle', doing: a.role === 'lead' ? '' : a.doing })
        if (input.cli && /^[A-Za-z0-9._-]{1,30}$/.test(input.cli)) a.cli = input.cli
        return send(res, 200, { ok: true })
      }
      if (url.pathname === '/api/release') {
        if (!named(input.agent)) throw new Error('agent?')
        return send(res, 200, { released: hub.unlock(input.agent, null) })
      }
      if (url.pathname === '/api/unlock') return send(res, 200, { released: hub.unlock(by, [input.path], { force: true }) })
      return send(res, 404, { error: 'not found' })
    } catch (e) {
      if (!res.headersSent) send(res, 400, { error: String(e.message ?? e) })
    }
  }

  server = http.createServer(handler)
  server.requestTimeout = 0
  server.headersTimeout = 30_000
  const want = Number(portArg ?? readJson(path.join(root, '.agent-lead/config.json'))?.hub?.port ?? DEFAULT_PORT)
  const port = await new Promise((resolve, reject) => {
    let p = want
    const tryPort = () => {
      server.once('error', (e) => {
        if (e.code === 'EADDRINUSE' && p < want + 20) {
          p++
          tryPort()
        } else reject(e)
      })
      server.listen(p, '127.0.0.1', () => resolve(server.address().port))
    }
    tryPort()
  })
  writeFileSync(runtimeFile(common), JSON.stringify({ port, pid: process.pid, root, startedAt: new Date().toISOString(), version: VERSION }, null, 1))
  registerHub(common, { port, pid: process.pid, root, project: path.basename(path.basename(common) === '.git' ? path.dirname(common) : root) })
  save()
  setInterval(() => {
    hub.reap()
    hub.checkOnline()
  }, 15_000).unref()
  // Optional texts to the owner's phone (tools/phone.mjs): off unless the owner ran `phone.mjs setup`.
  const { attachPhone } = await import('./phone.mjs')
  const projectName = path.basename(path.basename(common) === '.git' ? path.dirname(common) : root)
  attachPhone({
    hub,
    project: projectName,
    computeBoard: () => computeBoard(),
    agentView: () => teamSnapshot().agents.map((a) => ({ ...a, since: hub.agents[a.name]?.since ?? null, lastSeen: hub.agents[a.name]?.lastSeen ?? null })),
  })
  const stop = () => {
    try {
      if (readJson(runtimeFile(common))?.pid === process.pid) writeFileSync(runtimeFile(common), JSON.stringify({ stopped: true, root }))
    } catch {}
    registerHub(common, null)
    writeFileSync(stateFile(common), JSON.stringify(hub))
    process.exit(0)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  console.log(`agent-lead hub ${VERSION}: http://127.0.0.1:${port}/  (project ${path.basename(root)}, MCP at /mcp/<agent>)`)
  return { server, hub, port }
}

// ---- stdio bridge: MCP over stdin/stdout for one agent, forwarding tool calls to the hub -----------------------

async function stdio(args) {
  const repoDir = opt(args, '--repo', process.cwd())
  // The name: --agent, $AGENT_LEAD_AGENT, the checkout this runs in, or hub_join later (some CLIs start MCP servers
  // outside the project, so the same plain config works in every CLI and every checkout).
  let named = opt(args, '--agent', process.env.AGENT_LEAD_AGENT ?? null)
  named = named ? agentName(named) : null
  let repo = projectFor(repoDir, named)
  if (!named && repo) {
    const r0 = repoOf(repoDir)
    if (r0 && r0.common === repo.common) named = knownAgent(r0.toplevel, r0.common)
  }
  const out = (m) => process.stdout.write(`${JSON.stringify(m)}\n`)
  async function hubPort() {
    if (!repo) return null
    let r = runningHub(repo.common)
    if (r) return r.port
    // Start the hub where it ran last (the lead's checkout) when nobody has.
    const last = readJson(stateFile(repo.common))?.root ?? readJson(runtimeFile(repo.common))?.root
    if (!last || !existsSync(last)) return null
    const log = openSync(path.join(repo.common, 'agent-lead-hub.log'), 'a')
    spawn(process.execPath, [fileURLToPath(import.meta.url), 'start', '--root', last], { detached: true, stdio: ['ignore', log, log] }).unref()
    for (let i = 0; i < 30; i++) {
      await new Promise((r2) => setTimeout(r2, 100))
      r = runningHub(repo.common)
      if (r) return r.port
    }
    return null
  }
  async function forward(msg) {
    const port = await hubPort()
    if (!port) throw new Error('hub not running')
    const res = await fetch(`http://127.0.0.1:${port}/mcp/${encodeURIComponent(named)}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(msg) })
    if (res.status === 202) return null
    return res.json()
  }
  // The CLI that started this bridge (its parent process), shown on the owner's page: codex, vibe, devin, claude, …
  const cliName = (() => {
    const r = spawnSync('ps', ['-o', 'comm=', '-p', String(process.ppid)], { encoding: 'utf8' })
    const n = path.basename((r.stdout || '').trim())
    return /^[A-Za-z0-9._-]{1,30}$/.test(n) && !/^(node|sh|bash|zsh|launchd)$/.test(n) ? n : null
  })()
  // Heartbeat while the session is open: the board shows the agent online even during long steps without hub calls.
  const beat = async () => {
    if (!named) return
    try {
      const port = repo && runningHub(repo.common)?.port
      if (port) await fetch(`http://127.0.0.1:${port}/api/ping?agent=${encodeURIComponent(named)}${cliName ? `&cli=${encodeURIComponent(cliName)}` : ''}`, { signal: AbortSignal.timeout(3000) })
    } catch {}
  }
  setInterval(beat, 30_000).unref()
  setTimeout(beat, 1000).unref()
  process.stdin.on('end', () => process.exit(0))
  const toolError = (id, text) => out({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text }] } })
  const rl = readline.createInterface({ input: process.stdin })
  rl.on('line', async (line) => {
    if (!line.trim()) return
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      return out({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })
    }
    const { id, method, params } = msg
    if (!method || method.startsWith('notifications/')) return
    // Answer the handshake here so the CLI connects even while the hub is down; tool calls go to the hub.
    if (method === 'initialize') {
      if (named) forward(msg).catch(() => {})
      const who = named ? `You are "${named}".` : 'You have no hub name yet: call hub_join with the name the owner gave you (for example "worker-1").'
      return out({ jsonrpc: '2.0', id, result: { protocolVersion: ['2025-06-18', '2025-03-26', '2024-11-05'].includes(params?.protocolVersion) ? params.protocolVersion : '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'agent-lead-hub', version: VERSION }, instructions: `${RULES}\n\n${who}` } })
    }
    if (method === 'tools/list') return out({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
    if (method === 'ping') return out({ jsonrpc: '2.0', id, result: {} })
    if (method === 'tools/call' && params?.name === 'hub_join') {
      const want = agentName(params.arguments?.agent)
      if (!/^[A-Za-z0-9_-]{1,40}$/.test(want)) return toolError(id, 'agent: your hub name, for example "worker-1"')
      // The owner's name wins over the checkout's: a CLI may have started in the wrong folder.
      named = want
      if (!repo || (want !== 'lead' && !workersOf(repo.common).some((w) => w.name === want))) repo = projectFor(null, want) ?? repo
      if (!repo) return toolError(id, 'No agent-lead hub is running on this machine. Ask the lead to start it: hub.mjs start --background in the lead checkout.')
      msg = { ...msg, params: { ...params, arguments: { agent: want } } }
    } else if (method === 'tools/call' && !named) {
      return toolError(id, 'Call hub_join first with your hub name (for example "worker-1"); your prompt names you.')
    }
    try {
      const r = await forward(msg)
      if (r) out(r)
    } catch {
      out(method === 'tools/call'
        ? { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'The agent-lead hub is not running. Ask the lead (or the owner) to start it in the lead checkout: node <agent-lead tools>/hub.mjs start --background' }] } }
        : { jsonrpc: '2.0', id, error: { code: -32000, message: 'hub not running' } })
    }
  })
}

// ---- Start a worker: its checkout, its CLI, and the one prompt that joins the hub ----------------------------

/** How each CLI takes a first prompt that starts an interactive session. */
export const CLI_PROMPT = {
  claude: (p) => [p],
  codex: (p) => [p],
  vibe: (p) => [p],
  devin: (p) => ['--', p],
  gemini: (p) => ['-i', p],
  qwen: (p) => ['-i', p],
  opencode: (p) => ['--prompt', p],
  'cursor-agent': (p) => [p],
}

export const joinPrompt = (name) =>
  `You are ${name} on the agent-lead hub. Call the hub_join tool with agent "${name}". It returns "next" and "rules": read the rules once, do exactly what "next" says, and follow the rules' worker loop for the whole session (hub_status with progress at every step, hub_inbox between steps, hub_lock -> edit -> hub_unlock for every edit, report then hub_report, then wait as told). Do what every "HUB REMINDERS" line says at once.`

/**
 * Makes sure `cli` has the hub as a user-level MCP server with no name in it (the name comes from the checkout or
 * hub_join). Adds it the first time and replaces an older entry pinned to one agent. Returns a line to print, or null.
 */
export function ensureCli(cli, dir, run = spawnSync) {
  const sh = (cmd, a) => run(cmd, a, { cwd: dir, encoding: 'utf8', timeout: 30_000 })
  const text = (r) => `${r?.stdout ?? ''}${r?.stderr ?? ''}`
  const good = (t) => t.includes('agent-lead-hub') && !t.includes('--agent') && /stdio/.test(t)
  const cmd = existsSync(SHIM) ? SHIM : null
  if (!cmd) return 'note: run setup (hub.mjs install-shim) so the CLIs can start the hub bridge'
  let have
  switch (cli) {
    case 'vibe': {
      const conf = path.join(process.env.VIBE_HOME ?? path.join(homedir(), '.vibe'), 'config.toml')
      const t = existsSync(conf) ? readFileSync(conf, 'utf8') : ''
      const block = t.split(/\n(?=\[)/).find((b) => /name\s*=\s*"agent-lead-hub"/.test(b)) ?? ''
      if (block && !block.includes('--agent')) return null
      if (block) sh('vibe', ['mcp', 'remove', 'agent-lead-hub'])
      have = sh('vibe', ['mcp', 'add', 'agent-lead-hub', '--transport', 'stdio', '--command', cmd, '--arg=stdio', '--tool-timeout-sec', '90'])
      break
    }
    case 'codex':
    case 'devin':
    case 'claude': {
      const t = text(sh(cli, ['mcp', 'get', 'agent-lead-hub']))
      if (good(t)) return null
      if (t.includes('--agent')) sh(cli, cli === 'codex' ? ['mcp', 'remove', 'agent-lead-hub'] : ['mcp', 'remove', '-s', 'user', 'agent-lead-hub'])
      have = sh(cli, cli === 'codex' ? ['mcp', 'add', 'agent-lead-hub', '--', cmd, 'stdio'] : ['mcp', 'add', '-s', 'user', 'agent-lead-hub', '--', cmd, 'stdio'])
      break
    }
    case 'gemini':
    case 'qwen': {
      if (text(sh(cli, ['mcp', 'list'])).includes('agent-lead-hub')) return null
      have = sh(cli, ['mcp', 'add', '-s', 'user', 'agent-lead-hub', cmd, 'stdio'])
      break
    }
    default:
      return `note: connect ${cli} to the hub once by hand (hub.mjs connect prints the setting)`
  }
  return have?.status === 0 ? `✔ ${cli} is now connected to the hub (once; every worker shares this setting)` : `could not add the hub to ${cli}: ${text(have).trim().split('\n').pop()}`
}

/** The hub for `repo`, started in the lead checkout when it is not running. */
async function ensureHub(repo) {
  let r = runningHub(repo.common)
  if (r) return r
  const last = readJson(stateFile(repo.common))?.root ?? readJson(runtimeFile(repo.common))?.root ?? repo.toplevel
  const log = openSync(path.join(repo.common, 'agent-lead-hub.log'), 'a')
  spawn(process.execPath, [fileURLToPath(import.meta.url), 'start', '--root', last], { detached: true, stdio: ['ignore', log, log] }).unref()
  for (let i = 0; i < 50; i++) {
    await new Promise((res) => setTimeout(res, 100))
    r = runningHub(repo.common)
    if (r) return r
  }
  return null
}

async function startWorker(args) {
  const dry = flag(args, '--print')
  const noWake = flag(args, '--no-wake')
  const repoArg = opt(args, '--repo', null)
  const [who, ...rest] = args
  let cli = rest.shift() ?? null
  if (!who) throw new Error('usage: agent-lead-hub <worker number or name> [cli] [cli args…]   e.g. agent-lead-hub 1 codex')
  const name = agentName(who)
  const repo = projectFor(repoArg ?? process.cwd(), name)
  if (!repo) throw new Error('no project found: run this inside the project, pass --repo <checkout>, or start the hub first')
  const hub = runningHub(repo.common)
  const w = workersOf(repo.common).find((x) => x.name === name)
  const dir = w?.path ?? (name === 'lead' ? (hub?.root ?? repo.toplevel) : null)
  if (!dir) throw new Error(`${name} is not a registered worker here (${workersOf(repo.common).map((x) => x.name).join(', ') || 'none'}); add one with worker.mjs add`)
  const prompt = joinPrompt(name)
  const lastFile = path.join(homedir(), '.claude/agent-runs/agent-lead-hub-clis.json')
  const lastCli = readJson(lastFile) ?? {}
  if (!cli && lastCli[name]) cli = lastCli[name]
  else if (cli && !dry) {
    try {
      writeFileSync(lastFile, JSON.stringify({ ...lastCli, [name]: cli }, null, 1))
    } catch {}
  }
  const base = cli ? path.basename(cli) : null
  const argv = base && CLI_PROMPT[base] ? [...rest, ...CLI_PROMPT[base](prompt)] : rest
  const env = { ...process.env, AGENT_LEAD_AGENT: name, ...(w?.port ? { AGENT_LEAD_PORT: String(w.port) } : {}) }
  if (!base || !CLI_PROMPT[base]) {
    spawnSync('pbcopy', { input: prompt })
    console.log(`${name}: ${dir}${w?.port ? ` (dev port ${w.port})` : ''}\nPaste this first (copied to the clipboard):\n\n${prompt}\n`)
  }
  if (dry) return console.log(JSON.stringify({ name, dir, cli: cli ?? null, argv, hub: hub ? `http://127.0.0.1:${hub.port}/` : null }))
  const live = hub ?? (await ensureHub(repo))
  if (!cli) return
  const note = ensureCli(base, dir)
  if (note) console.log(note)
  console.log(`${name} in ${dir} with ${base}${live ? ` · board http://127.0.0.1:${live.port}/` : ' · the hub did not start (see agent-lead-hub.log)'}`)
  await runSession({ cli, argv, dir, env, name, repo, wake: !noWake })
}

/** Puts `text` on the clipboard when this machine has a clipboard command; returns whether it did. */
function copyToClipboard(text) {
  const tries = process.platform === 'darwin' ? [['pbcopy']] : process.platform === 'win32' ? [['clip']] : [['wl-copy'], ['xclip', '-selection', 'clipboard'], ['xsel', '--clipboard', '--input']]
  for (const [cmd, ...a] of tries) {
    const r = spawnSync(cmd, a, { input: text, timeout: 5000 })
    if (!r.error && r.status === 0) return true
  }
  return false
}

/**
 * agent-lead-hub join <n|name>: the join prompt for a session that is already open (any CLI, any terminal). Prints it
 * and copies it, and starts the hub when it is down, so pasting the prompt is all the owner does. Unlike
 * `agent-lead-hub <n> <cli>` it opens no new CLI, so the hub cannot wake that session after it ends its turn.
 */
async function joinSession(args) {
  const dry = flag(args, '--print')
  const repoArg = opt(args, '--repo', null)
  const who = args.shift()
  if (!who) throw new Error('usage: agent-lead-hub join <worker number or name>   e.g. agent-lead-hub join 1')
  const name = agentName(who)
  const prompt = joinPrompt(name)
  const repo = projectFor(repoArg ?? process.cwd(), name)
  const workers = repo ? workersOf(repo.common) : []
  const w = workers.find((x) => x.name === name)
  if (repo && !w && name !== 'lead') throw new Error(`${name} is not a registered worker here (${workers.map((x) => x.name).join(', ') || 'none'}); add one with worker.mjs add`)
  const hub = repo ? runningHub(repo.common) : null
  if (dry) return console.log(JSON.stringify({ name, prompt, dir: w?.path ?? null, hub: hub ? `http://127.0.0.1:${hub.port}/` : null }))
  const live = hub ?? (repo ? await ensureHub(repo) : null)
  const copied = copyToClipboard(prompt)
  console.log(`Paste this into the open ${name} session${copied ? ' (copied to the clipboard)' : ''}:\n\n${prompt}\n`)
  if (w?.path) console.log(`${name} works in ${w.path}${w.port ? ` (dev port ${w.port})` : ''}.`)
  console.log(live ? `Hub: http://127.0.0.1:${live.port}/` : repo ? 'The hub did not start (see agent-lead-hub.log).' : 'No project found here: run it inside the project or pass --repo <checkout> to check the name and start the hub.')
  console.log(`The session needs the hub's MCP tools (hub_join): Claude Code started in the worker's checkout loads them from .mcp.json; for another CLI run "agent-lead-hub connect ${name}". If they are missing, close the session and run "agent-lead-hub ${name.replace(/^worker-/, '')} <cli>" instead.`)
}

/** Whether wake.py can run here (python3 on macOS or Linux). */
function canWrap() {
  return process.platform !== 'win32' && spawnSync('python3', ['-c', 'import pty, termios'], { timeout: 10_000 }).status === 0
}

/**
 * Runs the CLI until it exits. With waking on, it runs inside wake.py, which types a wake line into a sleeping session;
 * and when the CLI exits altogether, this stays in the terminal and opens it again on the next instruction.
 */
async function runSession({ cli, argv, dir, env, name, repo, wake }) {
  const wrap = wake && canWrap()
  if (wake && !wrap) console.log('note: python3 not found, so this session cannot be woken after it ends its turn')
  const command = wrap ? 'python3' : cli
  const full = wrap ? [path.join(here, 'wake.py'), '--runtime', runtimeFile(repo.common), '--agent', name, '--', cli, ...argv] : argv
  const stay = wrap && (process.stdin.isTTY || process.env.AGENT_LEAD_STAY === '1')
  for (;;) {
    // The CLI owns the terminal; this process only waits for it (Ctrl-C goes to the CLI).
    const ignore = () => {}
    for (const sig of ['SIGINT', 'SIGQUIT', 'SIGTSTP']) process.on(sig, ignore)
    const code = await new Promise((resolve) => {
      const child = spawn(command, full, { cwd: dir, stdio: 'inherit', env })
      child.on('error', (e) => {
        console.error(`could not start ${cli}: ${e.message}`)
        resolve(127)
      })
      child.on('exit', (c, signal) => resolve(c ?? (signal ? 1 : 0)))
    })
    for (const sig of ['SIGINT', 'SIGQUIT', 'SIGTSTP']) process.removeListener(sig, ignore)
    if (!stay || code === 127) process.exit(code)
    console.log(`\n${name}: ${path.basename(cli)} ended (exit ${code}). Waiting for the next instruction to open it again. Ctrl-C closes this worker.`)
    await nextInstruction(repo, name)
    console.log(`${name}: new instruction, opening ${path.basename(cli)} again`)
  }
}

/** Blocks until an instruction newer than the ones already waiting arrives for `name`. */
async function nextInstruction(repo, name) {
  const pollMs = Math.max(200, Number(process.env.AGENT_LEAD_WAKE_POLL ?? 3) * 1000)
  let seen = null
  for (;;) {
    const r = runningHub(repo.common)
    if (r) {
      try {
        const j = await (await fetch(`http://127.0.0.1:${r.port}/api/unread?agent=${encodeURIComponent(name)}&waker=1`, { signal: AbortSignal.timeout(5000) })).json()
        if (seen != null && j.instructionId > seen) return
        seen ??= j.instructionId
      } catch {}
    }
    await new Promise((res) => setTimeout(res, pollMs))
  }
}

// ---- Commands --------------------------------------------------------------------------------------------------

const WAITER_MS = 20 * 1000

/**
 * hub.mjs wait [agent] [--timeout s]: blocks until the agent (default the lead) has unread hub messages, prints them
 * (without marking them read) and exits. The lead runs it in the background (Claude Code: Bash run_in_background), so
 * a worker's report or question wakes the lead session. It survives hub restarts; --timeout 0 (default) waits forever.
 */
async function waitForMessages(repo, args) {
  const agent = args[0] && !args[0].startsWith('--') ? agentName(args[0]) : 'lead'
  const timeoutS = Number(opt(args, '--timeout', '0')) || 0
  const pollMs = Math.max(200, Number(opt(args, '--poll-ms', '3000')) || 3000)
  const until = timeoutS ? Date.now() + timeoutS * 1000 : Infinity
  for (;;) {
    const r = runningHub(repo.common)
    if (r) {
      try {
        const res = await fetch(`http://127.0.0.1:${r.port}/api/unread?agent=${encodeURIComponent(agent)}&waiter=1`, { signal: AbortSignal.timeout(5000) })
        const j = await res.json()
        if (j.count) {
          console.log(`agent-lead hub: ${j.count} unread message(s) for ${agent}:`)
          for (const m of j.messages) console.log(`- ${m.from} (${m.kind}${m.task ? `, ${m.task}` : ''}): ${m.text.replace(/\s+/g, ' ')}`)
          console.log('Read them with hub_inbox (that marks them read) and handle them; then start this wait again in the background.')
          return
        }
      } catch {}
    }
    if (Date.now() >= until) return console.log(`agent-lead hub: no messages for ${agent} in ${timeoutS} s. Start the wait again.`)
    await new Promise((res) => setTimeout(res, Math.min(pollMs, Math.max(0, until - Date.now()))))
  }
}

function commandLine() {
  return existsSync(SHIM) ? `"${SHIM}"` : `node "${fileURLToPath(import.meta.url)}"`
}

async function main() {
  const args = process.argv.slice(2)
  const cmd = args.shift()
  if (cmd === 'start') {
    if (flag(args, '--background')) {
      const repo = repoOf(opt(args, '--root', process.cwd()))
      if (!repo) throw new Error('not inside a git repository')
      const r0 = runningHub(repo.common)
      if (r0) return console.log(`hub already running: http://127.0.0.1:${r0.port}/`)
      const log = openSync(path.join(repo.common, 'agent-lead-hub.log'), 'a')
      spawn(process.execPath, [fileURLToPath(import.meta.url), 'start', '--root', repo.toplevel, ...args], { detached: true, stdio: ['ignore', log, log] }).unref()
      for (let i = 0; i < 50; i++) {
        await new Promise((r) => setTimeout(r, 100))
        const r = runningHub(repo.common)
        if (r) return console.log(`agent-lead hub running: http://127.0.0.1:${r.port}/ (pid ${r.pid}; log ${path.join(repo.common, 'agent-lead-hub.log')})`)
      }
      throw new Error(`the hub did not start; see ${path.join(repo.common, 'agent-lead-hub.log')}`)
    }
    await startServer(args)
    return
  }
  if (cmd === 'stdio') return stdio(args)
  if (cmd === 'worker') return startWorker(args)
  if (cmd === 'join') return joinSession(args)
  // Short form: agent-lead-hub 1 codex (or w1, worker-1, lead); with no CLI, the one this agent used last.
  if (cmd && (/^worker-\d+$/.test(agentName(cmd)) || cmd === 'lead')) return startWorker([cmd, ...args])
  if (cmd === 'install-shim') {
    mkdirSync(path.dirname(SHIM), { recursive: true })
    writeFileSync(SHIM, `#!/bin/sh\n# agent-lead hub (installed by setup.sh for agent-lead ${VERSION})\nexec node "${fileURLToPath(import.meta.url)}" "$@"\n`)
    chmodSync(SHIM, 0o755)
    console.log(`✔ installed ${SHIM}`)
    // Also on the PATH when ~/.local/bin is there, so `agent-lead-hub worker 1 codex` works from any terminal.
    const bin = path.join(homedir(), '.local/bin')
    const link = path.join(bin, 'agent-lead-hub')
    const onPath = (process.env.PATH ?? '').split(':').some((d) => d && real(d) === real(bin))
    if (existsSync(bin) && onPath) {
      let ours = !existsSync(link)
      try {
        ours ||= readFileSync(link, 'utf8').includes('agent-lead hub')
      } catch {}
      if (ours) {
        writeFileSync(link, `#!/bin/sh\n# agent-lead hub (installed by setup.sh)\nexec "${SHIM}" "$@"\n`)
        chmodSync(link, 0o755)
        console.log(`✔ installed ${link}`)
      }
    }
    return
  }
  const repo = repoOf(opt(args, '--repo', process.cwd()))
  if (!repo) throw new Error('not inside a git repository')
  const r = runningHub(repo.common)
  const api = async (p, payload) => {
    if (!r) throw new Error('hub not running: node <tools>/hub.mjs start --background (in the lead checkout)')
    const res = await fetch(`http://127.0.0.1:${r.port}${p}`, payload ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) } : undefined)
    const json = await res.json()
    if (!res.ok) throw new Error(json.error ?? res.statusText)
    return json
  }
  if (cmd === 'stop') {
    if (!r) return console.log('hub not running')
    process.kill(r.pid, 'SIGTERM')
    return console.log(`stopped the hub (pid ${r.pid})`)
  }
  if (cmd === 'status') {
    if (!r) return console.log('hub not running')
    const s = await api('/api/state')
    console.log(`hub: http://127.0.0.1:${r.port}/  root ${s.root}`)
    for (const a of s.agents) console.log(`  ${a.name.padEnd(12)} ${a.role.padEnd(6)} ${(a.online ? a.state : 'offline').padEnd(9)} ${a.task ?? ''} ${a.doing ?? ''}${a.locks.length ? `  locks: ${a.locks.join(', ')}` : ''}${a.unread ? `  unread ${a.unread}` : ''}${a.wakeable ? '  wakeable' : ''}`)
    return
  }
  if (cmd === 'wait') return waitForMessages(repo, args)
  if (cmd === 'send') {
    const as = opt(args, '--as', 'lead')
    const [to, ...words] = args
    if (!to || !words.length) throw new Error('usage: hub.mjs send <to> <text…> [--as lead]')
    return console.log(JSON.stringify(await api('/api/send', { to, text: words.join(' '), as })))
  }
  if (cmd === 'release') {
    if (!args[0]) throw new Error('usage: hub.mjs release <agent>')
    if (!r) return
    return console.log(JSON.stringify(await api('/api/release', { agent: args[0] })))
  }
  if (cmd === 'connect') {
    const agent = args[0] ? agentName(args[0]) : agentFor(repo.toplevel, repo.common, r?.root)
    const line = commandLine()
    const esc = line.replaceAll('"', '\\"')
    const port = r?.port ?? DEFAULT_PORT
    console.log(`Connect each CLI to the hub ONCE, at user level. The setting has no name in it, so the same CLI can be any
worker: it is named by the checkout it runs in, or by hub_join (the prompt from "agent-lead-hub worker" calls it).

Mistral Vibe:     vibe mcp add agent-lead-hub --transport stdio --command ${line} --arg=stdio --tool-timeout-sec 90
Devin CLI:        devin mcp add -s user agent-lead-hub -- ${line} stdio
Codex:            codex mcp add agent-lead-hub -- ${line} stdio
Claude Code:      claude mcp add -s user agent-lead-hub -- ${line} stdio   (or the project's committed .mcp.json)
Gemini / Qwen:    ~/.gemini|~/.qwen settings.json  "mcpServers": {"agent-lead-hub": {"command": "${esc}", "args": ["stdio"]}}
Cursor:           ~/.cursor/mcp.json  {"mcpServers": {"agent-lead-hub": {"command": "${esc}", "args": ["stdio"]}}}
OpenCode:         opencode.json  "mcp": {"agent-lead-hub": {"type": "local", "command": ["${esc}", "stdio"]}}
Amp:              settings.json  "amp.mcpServers": {"agent-lead-hub": {"command": "${esc}", "args": ["stdio"]}}
HTTP only:        http://127.0.0.1:${port}/mcp/${agent}   (the URL names the agent)

Then, every time (new tab, after a restart, or another CLI when one runs out of quota):
  agent-lead-hub worker 1 codex      opens worker-1's checkout in Codex and joins the hub as worker-1
  agent-lead-hub worker 2 devin      (vibe, devin, codex, claude, gemini, qwen, opencode, cursor-agent; any other CLI
                                      starts in the checkout with the join prompt on the clipboard)
${r ? '' : '\n(The hub is not running yet: node <tools>/hub.mjs start --background in the lead checkout.)'}`)
    return
  }
  console.error('usage: hub.mjs start [--background] | stop | status | stdio | connect [agent] | wait [agent] [--timeout s] | send <to> <text> | release <agent> | install-shim | <n> [cli] | join <n>')
  process.exit(2)
}

if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  main().catch((e) => {
    console.error(String(e.message ?? e))
    process.exit(1)
  })
}
