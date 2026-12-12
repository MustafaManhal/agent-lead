// The hub's state and rules, without any I/O: agents and what each is doing, messages between them, and file locks.
// tools/hub.mjs wraps it in an HTTP server (MCP for the agents, a live board for the owner) and saves it to disk.
// Everything here is synchronous except the two waits (inbox and lock), which resolve when another call changes the
// state or the time runs out.

export const MAX_WAIT_S = 55
export const LOCK_MINUTES = 10
const MAX_MESSAGES = 500
const OFFLINE_MS = 3 * 60 * 1000
// A session's MCP bridge pings every 30 s while the session is open, even when the agent makes no hub call.
const ALIVE_MS = 90 * 1000

// A working agent whose card has not changed for this long gets a reminder on its next hub call.
export const STATUS_STALE_MS = 4 * 60 * 1000
// A lock is for the seconds of one edit: held longer than this, the holder is reminded to release it.
export const LOCK_REMIND_MS = 2 * 60 * 1000
// A worker gone this long (no hub call and no heartbeat from its session's bridge) loses its locks.
export const LOCK_OFFLINE_MS = 10 * 60 * 1000

/** The text every agent gets when it connects (MCP `instructions`) and in hub_join; WORKER.md repeats it. */
export const RULES = `AGENT-LEAD HUB: THE RULES FOR THIS WHOLE SESSION
The lead plans, assigns, reviews and commits. The owner watches a live board: your card shows your state, task, the
line you are doing and a progress bar. Workers build. These rules hold until the session ends; the hub checks them and
adds "HUB REMINDERS" to its answers when you skip one. Do what a reminder says at once.

THE WORKER LOOP: every task, in this order
1. START. hub_join once with your name, then do what its "next" says. When you begin a task:
   hub_status {task: "<key>", doing: "reading the brief", progress: 5}.
2. EVERY STEP. Each time what you do changes (reading, each part you build, tests, checks, browser check,
   screenshots, the report, waiting for a lock or an answer): hub_status with a new one-line "doing" and a higher
   "progress" (0 to 100, your honest guess: reading 5 to 10, building 20 to 70, checks 75 to 85, screenshots 90,
   report 95). Never let your card go ${STATUS_STALE_MS / 60000} minutes without a hub_status while you work.
3. BETWEEN STEPS. hub_inbox {wait_seconds: 0}. Read every message and act on it before your next step: an
   instruction or answer from the lead or the owner comes before your own plan. "stop" means stop now.
4. EVERY EDIT. hub_lock {paths: [the repo-relative files of this one edit]} -> edit -> hub_unlock {paths} at once.
   A file lock is for seconds, never for a build, a test run, a wait or the whole task. If another agent holds the
   file, hub_lock waits for it; never edit a file someone else holds. A resource lock (a name in capitals such as
   HEAVY-RUN, when the project asks to run builds or test suites one at a time) is held for that one run and released
   right after it. Files git ignores (.dev.vars, .env, build output) are your checkout's own copy: a lock on them
   covers only your checkout and never blocks another worker.
5. STUCK OR UNSURE. hub_send {to: "lead", kind: "question", task, text} and hub_status {state: "blocked", doing:
   "waiting for the lead: <question>"}. Do not guess. Keep working on parts that do not depend on the answer and
   check hub_inbox between them.
6. DONE. Write the report file the brief names, then hub_report {task, summary: what is done, what is left, what
   the lead must look at}. That sets your card to reported and releases every lock you hold.
7. AFTER THE REPORT, OR WITH NO TASK. Do what the answer's "next" says. If the hub can wake you, you may end your
   turn. If not, call hub_inbox {wait_seconds: ${MAX_WAIT_S - 5}} again and again until an instruction arrives, then do
   it. Never end your turn when nothing can wake you: a worker that stops that way cannot be reached.

ALWAYS
- Follow the brief and the project's WORKER.md: work only in your checkout and only on the brief's files.
- If your session restarts or your context is compacted, call hub_whoami first: it gives your name, task and next.
- If you run out of quota or context mid-task, write the report with what is done and what is left, hub_report, stop.
- Going idle or reported releases your locks; still, unlock each edit yourself. If your session is gone for
  ${LOCK_OFFLINE_MS / 60000} minutes, the hub releases your locks too: take them again before you go on.

NEVER
- Never start a task nobody gave you, and never do a task given to another worker.
- Never commit, push, deploy or install packages (the lead does), and never edit outside your checkout.
- Never end your turn in the middle of a task without a report.
- Never put secrets, keys or passwords in a hub message, and never print env files.

THE LEAD reads hub_inbox for reports and questions, answers each one, and gives tasks with hub_assign.`

const now = () => Date.now()

/** A lock on a named resource such as HEAVY-RUN (capitals, no path), not on a file. */
export const isResource = (p) => /^[A-Z0-9][A-Z0-9_-]*$/.test(p)

/** A repo-relative path: forward slashes, no leading "./" or "/", no "..". A trailing "/" marks a folder. */
export function normPath(p) {
  if (typeof p !== 'string') return null
  let s = p.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
  s = s.replace(/\/{2,}/g, '/')
  if (!s || s === '.' || s.split('/').includes('..')) return null
  return s
}

/** Whether two locked paths cover the same file: equal, or one is a folder ("a/") holding the other. */
export function overlaps(a, b) {
  if (a === b) return true
  if (a.endsWith('/') && b.startsWith(a)) return true
  if (b.endsWith('/') && a.startsWith(b)) return true
  return false
}

export class Hub {
  constructor(saved = {}) {
    this.agents = saved.agents ?? {}
    this.messages = saved.messages ?? []
    this.locks = saved.locks ?? {}
    this.wanted = saved.wanted ?? {}
    this.seq = saved.seq ?? 0
    this.root = saved.root ?? null
    this.version = 0
    this.listeners = new Set()
    this.waiters = new Set()
    this.listening = {} // name -> hub_inbox calls waiting right now
    this.wakers = {} // name -> until when a wake wrapper (wake.py) is polling for it
    this.waits = {} // name -> until when "hub.mjs wait" is polling for it
  }

  toJSON() {
    return { root: this.root, seq: this.seq, agents: this.agents, messages: this.messages, locks: this.locks, wanted: this.wanted }
  }

  /** Something changed: bump the version, wake every waiter so it re-checks, tell the listeners (save, board). */
  changed() {
    this.version++
    for (const w of [...this.waiters]) w()
    for (const l of this.listeners) l(this.version)
  }

  /** Waits until changed() runs or `ms` passes; resolves either way. */
  waitForChange(ms, signal) {
    return new Promise((resolve) => {
      let timer
      const done = () => {
        clearTimeout(timer)
        this.waiters.delete(done)
        signal?.removeEventListener?.('abort', done)
        resolve()
      }
      timer = setTimeout(done, ms)
      this.waiters.add(done)
      signal?.addEventListener?.('abort', done)
    })
  }

  // ---- Agents ---------------------------------------------------------------------------------------------------

  /** Records that `name` is here (every call does this) and returns its record. */
  touch(name, info = {}) {
    const a = this.agents[name] ?? {
      name,
      role: name === 'lead' ? 'lead' : name === 'owner' ? 'owner' : 'worker',
      state: 'idle',
      doing: '',
      task: null,
      files: [],
      since: now(),
    }
    for (const k of ['checkout', 'cli', 'port']) if (info[k] != null) a[k] = info[k]
    a.lastSeen = now()
    this.agents[name] = a
    return a
  }

  setStatus(name, { doing, task, files, state, progress } = {}) {
    const a = this.touch(name)
    if (typeof doing === 'string') {
      // A session whose MCP tool list predates "progress" can still send it: "[60%] building the form".
      const lead = /^\s*\[(\d{1,3})\s*%\]\s*/.exec(doing)
      if (lead) {
        doing = doing.slice(lead[0].length)
        if (progress === undefined || progress === null || progress === '') progress = Number(lead[1])
      }
      a.doing = doing.slice(0, 500)
    }
    if (task !== undefined) {
      const next = task ? String(task).slice(0, 60) : null
      // A new task starts its progress bar empty; the same task keeps the last value.
      if (next !== a.task) a.progress = next ? 0 : null
      a.task = next
    }
    if (progress !== undefined && progress !== null && progress !== '') {
      const n = Number(progress)
      if (!Number.isFinite(n)) throw new Error('progress must be a number from 0 to 100')
      a.progress = Math.max(0, Math.min(100, Math.round(n)))
    }
    if (state === 'reported' && a.task) a.progress = 100
    if (Array.isArray(files)) a.files = files.map(normPath).filter(Boolean).slice(0, 50)
    if (state) {
      if (!['working', 'idle', 'waiting', 'blocked', 'reported'].includes(state)) throw new Error('state must be working, idle, waiting, blocked or reported')
      a.state = state
    } else if (typeof doing === 'string' && doing) a.state = 'working'
    a.since = now()
    a.statusAt = now()
    // An agent that is not working holds no locks: they were for an edit that is over.
    if (a.state === 'idle' || a.state === 'reported') this.unlock(name)
    this.changed()
    return a
  }

  /**
   * What `name` (a worker) skipped, as lines to add to its next hub answer: unread messages, a card that has not
   * changed while it works, missing progress, locks held past one edit. Empty when all is well.
   */
  reminders(name) {
    const a = this.agents[name]
    if (!a || a.role !== 'worker') return []
    const out = []
    const t = now()
    const list = this.unread(name)
    if (list.length) {
      const last = list[list.length - 1]
      out.push(`You have ${list.length} unread message(s), latest from ${last.from} (${last.kind}): "${last.text.slice(0, 140).replace(/\s+/g, ' ')}". Call hub_inbox now and act on them before your next step.`)
    }
    if (a.state === 'working') {
      const age = t - (a.statusAt ?? a.since ?? t)
      if (age > STATUS_STALE_MS) out.push(`Your card has not changed for ${Math.round(age / 60000)} min. Call hub_status now with what you are doing and your progress (0 to 100).`)
      if (!a.task) out.push('Your card shows no task. Call hub_status with task set to the key you are working on.')
      else if (a.progress == null || (a.progress === 0 && age > 60 * 1000)) out.push(`Your progress bar for ${a.task} is empty. Call hub_status with progress (0 to 100) and raise it at every step.`)
    }
    // Resource locks (HEAVY-RUN) cover a whole build or test run, and a lock taken with a longer lifetime on purpose
    // is meant to last: only file locks with the default lifetime are expected back within one edit.
    const held = Object.values(this.locks).filter((l) => l.holder === name && !isResource(l.path) && !l.long && t - l.at > LOCK_REMIND_MS)
    if (held.length) out.push(`You still hold lock(s) on ${held.map((l) => l.path).join(', ')} (${Math.round((t - Math.min(...held.map((l) => l.at))) / 60000)} min). A lock is for one edit: if it is written, call hub_unlock now.`)
    return out
  }

  /** The bridge of `name`'s session is still running. Changes the board only when the agent comes back online. */
  heartbeat(name) {
    // Not touch(): a heartbeat is not a hub call, so the time of the last call stays as it was.
    const a = this.agents[name] ?? this.touch(name)
    const was = this.isOnline(a)
    a.alive = now()
    if (!was) this.changed()
  }

  isOnline(a) {
    return (a.lastSeen != null && now() - a.lastSeen < OFFLINE_MS) || (a.alive != null && now() - a.alive < ALIVE_MS)
  }

  /** Tells the listeners when an agent went offline since the last look (the board shows it at once). */
  checkOnline() {
    const on = Object.values(this.agents).filter((a) => this.isOnline(a)).map((a) => a.name).sort().join(',')
    if (this.lastOnline !== undefined && on !== this.lastOnline) {
      this.lastOnline = on
      this.changed()
    } else this.lastOnline = on
  }

  /** Every agent with its locks and unread count; "online" means its session is open or it called the hub lately. */
  list() {
    this.reap()
    return Object.values(this.agents)
      .sort((a, b) => (a.role === b.role ? a.name.localeCompare(b.name, 'en', { numeric: true }) : a.role === 'lead' ? -1 : b.role === 'lead' ? 1 : a.role.localeCompare(b.role)))
      .map((a) => ({
        ...a,
        online: this.isOnline(a),
        locks: Object.values(this.locks).filter((l) => l.holder === a.name).map((l) => l.path),
        unread: this.unread(a.name).length,
      }))
  }

  // ---- Messages -------------------------------------------------------------------------------------------------

  send(from, { to, text, kind = 'message', task = null }) {
    if (typeof to !== 'string' || !to.trim()) throw new Error('to: an agent name, "lead", "owner" or "all"')
    if (typeof text !== 'string' || !text.trim()) throw new Error('text is empty')
    if (!['message', 'instruction', 'question', 'answer', 'report', 'info'].includes(kind)) throw new Error('kind must be message, instruction, question, answer, report or info')
    if (from !== 'hub') this.touch(from)
    const m = { id: ++this.seq, from, to: to.trim(), kind, text: text.slice(0, 20000), task: task ?? null, at: now(), readBy: [] }
    this.messages.push(m)
    if (this.messages.length > MAX_MESSAGES) this.messages.splice(0, this.messages.length - MAX_MESSAGES)
    this.changed()
    return m
  }

  unread(name) {
    return this.messages.filter((m) => (m.to === name || (m.to === 'all' && m.from !== name)) && !m.readBy.includes(name))
  }

  /** Unread messages for `name`, marked read. With waitS > 0 and nothing unread, waits for one (or the time). */
  async inbox(name, waitS = 0, signal) {
    this.touch(name)
    const until = now() + Math.min(Math.max(Number(waitS) || 0, 0), MAX_WAIT_S) * 1000
    const agent = this.agents[name]
    const before = agent.state
    if (waitS > 0 && before !== 'working' && before !== 'waiting') {
      agent.state = 'waiting'
      this.changed()
    }
    const waits = waitS > 0
    if (waits) this.listening[name] = (this.listening[name] ?? 0) + 1
    try {
      for (;;) {
        const list = this.unread(name)
        if (list.length || now() >= until || signal?.aborted) {
          for (const m of list) m.readBy.push(name)
          if (list.length) this.changed()
          return list.map(({ readBy, ...m }) => m)
        }
        await this.waitForChange(until - now(), signal)
      }
    } finally {
      if (waits) this.listening[name]--
      this.touch(name)
      if (agent.state === 'waiting' && before !== 'waiting') agent.state = before
    }
  }

  // ---- Waking ---------------------------------------------------------------------------------------------------

  /** How a message reaches `name` without its owner: 'inbox' (waiting now), 'wrapper', 'wait', or null (it cannot). */
  reach(name) {
    if (this.listening[name] > 0) return 'inbox'
    if ((this.wakers[name] ?? 0) > now()) return 'wrapper'
    if ((this.waits[name] ?? 0) > now()) return 'wait'
    return null
  }

  /**
   * Whether a wrapper should type into `name`'s session now: { id, force } or null. Never while it waits in hub_inbox
   * (the message arrives by itself) and, unless the lead forced it (hub_wake), never while it says it is working: a
   * line typed into a working session could answer a question the CLI is asking its owner.
   */
  wake(name) {
    if (this.listening[name] > 0) return null
    const list = this.unread(name)
    if (!list.length) return null
    const force = list.some((m) => m.wake)
    if (!force && this.agents[name]?.state === 'working') return null
    return { id: list[list.length - 1].id, force }
  }

  /** The last messages to or from `name` (or all of them), newest last, for the board and the lead. */
  history({ name = null, limit = 50 } = {}) {
    const list = name ? this.messages.filter((m) => m.from === name || m.to === name || m.to === 'all') : this.messages
    return list.slice(-limit)
  }

  // ---- Locks ----------------------------------------------------------------------------------------------------

  reap() {
    let gone = false
    const freed = {}
    for (const [p, l] of Object.entries(this.locks)) {
      const holder = this.agents[l.holder]
      // A worker whose session has been gone for LOCK_OFFLINE_MS (no hub call, no bridge heartbeat) cannot unlock:
      // its locks go, however long it asked for, so nobody waits on a closed session.
      const lastSign = holder ? Math.max(holder.lastSeen ?? 0, holder.alive ?? 0) : 0
      const gonePast = holder?.role === 'worker' && lastSign > 0 && now() - lastSign > LOCK_OFFLINE_MS
      if (l.until <= now() || gonePast) {
        delete this.locks[p]
        gone = true
        if (gonePast) (freed[l.holder] ??= []).push(p)
      }
    }
    for (const [name, paths] of Object.entries(freed)) {
      this.send('hub', { to: 'lead', kind: 'info', text: `${name} has been offline for ${Math.round(LOCK_OFFLINE_MS / 60000)} min: released its locks on ${paths.join(', ')}.` })
      this.send('hub', { to: name, kind: 'info', text: `You were offline for ${Math.round(LOCK_OFFLINE_MS / 60000)} min, so the hub released your locks on ${paths.join(', ')}. Take them again (hub_lock) before you edit or run.` })
    }
    if (gone) this.changed()
  }

  /** The locks held by others that cover any of `paths`. */
  /**
   * The locks held by others that cover any of `paths`. `local` paths are files of the caller's own checkout that git
   * ignores (.dev.vars, .env, build output): every checkout has its own copy, so nobody else's lock covers them, and a
   * lock on them (local: true) never blocks anyone else.
   */
  conflicts(name, paths, local = []) {
    this.reap()
    const own = new Set(local)
    return Object.values(this.locks).filter((l) => l.holder !== name && !l.local && paths.some((p) => !own.has(p) && overlaps(p, l.path)))
  }

  /**
   * Locks all of `paths` for `name` at once, or none: when another agent holds one, waits up to waitS for it to be
   * released. Returns { granted, paths, heldBy }. Locks expire after `minutes` (default 10) unless renewed.
   */
  async lock(name, { paths, reason = '', waitS = 20, minutes = LOCK_MINUTES, local = [] } = {}, signal) {
    const list = [...new Set((Array.isArray(paths) ? paths : [paths]).map(normPath))]
    const own = new Set((local ?? []).map(normPath).filter(Boolean))
    if (!list.length || list.includes(null)) throw new Error('paths: one or more repo-relative paths (a folder ends with "/")')
    const ttl = Math.min(Math.max(Number(minutes) || LOCK_MINUTES, 1), 120) * 60 * 1000
    const until = now() + Math.min(Math.max(Number(waitS) || 0, 0), MAX_WAIT_S) * 1000
    const a = this.touch(name)
    const before = a.state
    try {
      for (;;) {
        const held = this.conflicts(name, list, [...own])
        if (!held.length) {
          for (const p of list) {
            const isLocal = own.has(p)
            this.locks[isLocal ? `${name}::${p}` : p] = { path: p, holder: name, reason: String(reason).slice(0, 200), at: now(), until: now() + ttl, long: ttl > LOCK_MINUTES * 60 * 1000, ...(isLocal ? { local: true } : {}) }
          }
          if (a.state === 'blocked') a.state = before
          this.changed()
          return { granted: true, paths: list, heldBy: [], ...(own.size ? { localOnly: list.filter((p) => own.has(p)) } : {}) }
        }
        if (now() >= until || signal?.aborted) {
          return { granted: false, paths: list, heldBy: held.map(({ path, holder, reason: why, until: u }) => ({ path, holder, reason: why, expiresInS: Math.round((u - now()) / 1000) })) }
        }
        // Mark blocked once; waiting must not call changed() again, or two waiters would wake each other forever.
        if (a.state !== 'blocked') {
          a.state = 'blocked'
          this.changed()
        }
        await this.waitForChange(Math.min(until - now(), 5000), signal)
      }
    } finally {
      if (a.state === 'blocked' && before !== 'blocked') a.state = before
    }
  }

  /** Releases `paths` (all of `name`'s locks when empty); the lead and the owner may release anyone's. */
  unlock(name, paths = null, { force = false } = {}) {
    const list = paths && paths.length ? paths.map(normPath).filter(Boolean) : null
    const released = []
    for (const [key, l] of Object.entries(this.locks)) {
      const mine = l.holder === name || force
      if (!mine) continue
      if (list && !list.some((x) => x === l.path || overlaps(x, l.path))) continue
      if (list === null && l.holder !== name) continue
      delete this.locks[key]
      released.push(l.path)
    }
    this.touch(name)
    if (released.length) this.changed()
    return released
  }

  /** Whether `name` may edit `path` now: { ok } or { ok: false, holder, reason }. */
  check(name, path, { local = false } = {}) {
    const p = normPath(path)
    if (!p || local) return { ok: true }
    const held = this.conflicts(name, [p])
    return held.length ? { ok: false, holder: held[0].holder, path: held[0].path, reason: held[0].reason } : { ok: true }
  }
}
