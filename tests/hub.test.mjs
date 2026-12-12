// The hub: core rules (locks, waits, messages) in memory, then the real server in a temporary repository with a
// worker worktree: MCP over HTTP and stdio, assignment sending the prompt, board moves, the Claude Code guard hook.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import http from 'node:http'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Hub, LOCK_OFFLINE_MS, LOCK_REMIND_MS, normPath, overlaps, RULES, STATUS_STALE_MS } from '../skills/agent-lead/tools/hub-core.mjs'
import { agentName, ensureCli, joinPrompt } from '../skills/agent-lead/tools/hub.mjs'
import { teamView } from '../skills/agent-lead/team-view.mjs'

const exec = promisify(execFile)
const repo = fileURLToPath(new URL('..', import.meta.url))
const HUB = join(repo, 'skills/agent-lead/tools/hub.mjs')
const GUARD = join(repo, 'hooks/hub-guard.mjs')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test('paths normalize and folders cover their files', () => {
  assert.equal(normPath('./src//a.ts'), 'src/a.ts')
  assert.equal(normPath('/src/a.ts'), 'src/a.ts')
  assert.equal(normPath('../etc/passwd'), null)
  assert.equal(normPath(''), null)
  assert.ok(overlaps('src/', 'src/a.ts'))
  assert.ok(overlaps('src/a.ts', 'src/'))
  assert.ok(!overlaps('src/a.ts', 'src/ab.ts'))
  assert.ok(!overlaps('src', 'src/a.ts'), 'a folder lock ends with /')
})

test('locks are all or none, wait for a release, and expire', async () => {
  const hub = new Hub()
  assert.equal((await hub.lock('w1', { paths: ['a.ts', 'b.ts'] })).granted, true)
  const refused = await hub.lock('w2', { paths: ['c.ts', 'b.ts'], waitS: 0 })
  assert.equal(refused.granted, false)
  assert.deepEqual(refused.heldBy.map((h) => [h.path, h.holder]), [['b.ts', 'w1']])
  assert.equal(hub.locks['c.ts'], undefined, 'nothing is taken when one path is held')
  assert.deepEqual(hub.check('w2', 'a.ts'), { ok: false, holder: 'w1', path: 'a.ts', reason: '' })
  assert.deepEqual(hub.check('w1', 'a.ts'), { ok: true })

  const started = Date.now()
  const waiting = hub.lock('w2', { paths: ['b.ts'], waitS: 10 })
  await sleep(150)
  assert.equal(hub.agents.w2.state, 'blocked')
  assert.deepEqual(hub.unlock('w1', ['b.ts']), ['b.ts'])
  const got = await waiting
  assert.equal(got.granted, true)
  assert.ok(Date.now() - started < 1500, 'granted right after the release')
  assert.notEqual(hub.agents.w2.state, 'blocked')

  hub.locks['a.ts'].until = Date.now() - 1
  assert.equal(hub.check('w2', 'a.ts').ok, true, 'an expired lock is gone')
})

test('a lock on a git-ignored file of one checkout never blocks another checkout', async () => {
  const hub = new Hub()
  const mine = await hub.lock('worker-1', { paths: ['apps/web/.dev.vars'], local: ['apps/web/.dev.vars'] })
  assert.equal(mine.granted, true)
  assert.deepEqual(mine.localOnly, ['apps/web/.dev.vars'])
  const theirs = await hub.lock('worker-2', { paths: ['apps/web/.dev.vars'], local: ['apps/web/.dev.vars'], waitS: 0 })
  assert.equal(theirs.granted, true, 'each checkout has its own copy')
  assert.equal(hub.check('worker-3', 'apps/web/.dev.vars').ok, true, 'a local lock blocks nobody else')
  assert.equal(Object.keys(hub.locks).length, 2)
  assert.deepEqual(hub.unlock('worker-1', ['apps/web/.dev.vars']), ['apps/web/.dev.vars'])
  assert.equal(Object.keys(hub.locks).length, 1, "worker-2's lock stays")
  await hub.lock('worker-1', { paths: ['src/a.ts'] })
  assert.equal((await hub.lock('worker-2', { paths: ['src/a.ts'], waitS: 0 })).granted, false, 'tracked files still block')
})

test('two agents waiting on locks do not wake each other in a loop', async () => {
  const hub = new Hub()
  await hub.lock('w1', { paths: ['x.ts'] })
  let changes = 0
  hub.listeners.add(() => changes++)
  const a = hub.lock('w2', { paths: ['x.ts'], waitS: 1 })
  const b = hub.lock('w3', { paths: ['x.ts'], waitS: 1 })
  await Promise.all([a, b])
  assert.ok(changes < 10, `only state changes notify (${changes})`)
})

test('the inbox waits for a message and marks it read; "all" reaches everyone but the sender', async () => {
  const hub = new Hub()
  const started = Date.now()
  const waiting = hub.inbox('w1', 5)
  await sleep(100)
  assert.equal(hub.agents.w1.state, 'waiting')
  hub.send('lead', { to: 'w1', text: 'do M2-1', kind: 'instruction', task: 'M2-1' })
  const got = await waiting
  assert.equal(got.length, 1)
  assert.equal(got[0].text, 'do M2-1')
  assert.ok(Date.now() - started < 1500)
  assert.deepEqual(await hub.inbox('w1'), [], 'read once')
  hub.send('w1', { to: 'all', text: 'heads up' })
  assert.equal((await hub.inbox('w2')).length, 1)
  assert.equal((await hub.inbox('w1')).length, 0)
  assert.throws(() => hub.send('w1', { to: 'w2', text: ' ' }), /empty/)
  assert.throws(() => hub.setStatus('w1', { state: 'sleeping' }), /state must be/)
})

test('progress: a new task starts at 0, values are clamped, a report fills the bar, the card draws it', () => {
  const hub = new Hub()
  hub.setStatus('w1', { task: 'M2-1', doing: 'reading the brief' })
  assert.equal(hub.agents.w1.progress, 0)
  hub.setStatus('w1', { doing: 'building', progress: 45.4 })
  assert.equal(hub.agents.w1.progress, 45)
  hub.setStatus('w1', { doing: 'testing', progress: 250 })
  assert.equal(hub.agents.w1.progress, 100)
  hub.setStatus('w1', { task: 'M2-1', progress: 60 })
  assert.equal(hub.agents.w1.progress, 60, 'same task keeps counting')
  assert.throws(() => hub.setStatus('w1', { progress: 'lots' }), /progress must be/)
  hub.setStatus('w1', { doing: '[72%] checks' })
  assert.equal(hub.agents.w1.progress, 72, 'an old tool list can send it in front of "doing"')
  assert.equal(hub.agents.w1.doing, 'checks')
  hub.setStatus('w1', { doing: '[10%] x', progress: 80 })
  assert.equal(hub.agents.w1.progress, 80, 'the field wins')
  hub.setStatus('w1', { doing: 'contrast 50% done' })
  assert.equal(hub.agents.w1.progress, 80, 'a percent elsewhere in the line is just text')
  hub.setStatus('w1', { state: 'reported' })
  assert.equal(hub.agents.w1.progress, 100)
  hub.setStatus('w1', { task: 'M2-2', doing: 'next one' })
  assert.equal(hub.agents.w1.progress, 0, 'a new task starts empty')
  hub.setStatus('w1', { task: '' })
  assert.equal(hub.agents.w1.progress, null)

  const T = teamView()
  const base = { role: 'worker', online: true, state: 'working', task: 'M2-2', doing: 'building', locks: [] }
  const half = T.html({ at: Date.now(), agents: [{ ...base, name: 'worker-1', progress: 40 }] }, { now: Date.now() })
  assert.match(half, /role="progressbar"[^>]*aria-valuenow="40"/)
  assert.match(half, /width:40%/)
  assert.match(half, />40%</)
  const done = T.html({ at: Date.now(), agents: [{ ...base, name: 'worker-1', progress: 100 }] }, { now: Date.now() })
  assert.match(done, /t-prog full/)
  const none = T.html({ at: Date.now(), agents: [{ ...base, name: 'worker-1', progress: null }] }, { now: Date.now() })
  assert.doesNotMatch(none, /progressbar/)
})

test('reminders: a worker is told what it skipped; going idle or reported releases its locks', async () => {
  const hub = new Hub()
  hub.touch('lead')
  hub.setStatus('worker-1', { task: 'M2-1', doing: 'reading the brief', progress: 5 })
  assert.deepEqual(hub.reminders('worker-1'), [], 'all is well right after a status')
  assert.deepEqual(hub.reminders('lead'), [], 'the lead gets none')

  hub.send('lead', { to: 'worker-1', kind: 'instruction', text: 'Also fix the footer.' })
  assert.match(hub.reminders('worker-1').join('\n'), /1 unread message\(s\), latest from lead \(instruction\): "Also fix the footer\."/)
  await hub.inbox('worker-1')
  assert.deepEqual(hub.reminders('worker-1'), [])

  hub.agents['worker-1'].statusAt = Date.now() - STATUS_STALE_MS - 60 * 1000
  assert.match(hub.reminders('worker-1').join('\n'), /Your card has not changed for 5 min/)
  hub.setStatus('worker-1', { doing: 'building', progress: 30 })
  assert.deepEqual(hub.reminders('worker-1'), [])

  hub.setStatus('worker-1', { task: 'M2-2', doing: 'reading' })
  hub.agents['worker-1'].statusAt = Date.now() - 2 * 60 * 1000
  assert.match(hub.reminders('worker-1').join('\n'), /progress bar for M2-2 is empty/)
  hub.setStatus('worker-1', { task: '', doing: 'something' })
  assert.match(hub.reminders('worker-1').join('\n'), /shows no task/)
  hub.setStatus('worker-1', { task: 'M2-2', progress: 40 })

  await hub.lock('worker-1', { paths: ['src/a.ts', 'src/b.ts'] })
  assert.deepEqual(hub.reminders('worker-1'), [], 'a fresh lock is fine')
  for (const l of Object.values(hub.locks)) l.at = Date.now() - LOCK_REMIND_MS - 60 * 1000
  assert.match(hub.reminders('worker-1').join('\n'), /still hold lock\(s\) on src\/a\.ts, src\/b\.ts \(3 min\)/)

  hub.unlock('worker-1')
  await hub.lock('worker-1', { paths: ['HEAVY-RUN'] })
  await hub.lock('worker-1', { paths: ['src/long.ts'], minutes: 30 })
  for (const l of Object.values(hub.locks)) l.at = Date.now() - 20 * 60 * 1000
  assert.deepEqual(hub.reminders('worker-1'), [], 'a resource lock and a lock taken long on purpose are not nagged')

  hub.agents['worker-1'].lastSeen = Date.now() - 5 * 60 * 1000
  hub.agents['worker-1'].alive = Date.now() - 5 * 60 * 1000
  hub.reap()
  assert.equal(Object.keys(hub.locks).length, 2, 'a short absence keeps the locks (a long build without hub calls)')
  hub.agents['worker-1'].lastSeen = Date.now() - LOCK_OFFLINE_MS - 1000
  hub.agents['worker-1'].alive = Date.now() - LOCK_OFFLINE_MS - 1000
  await hub.lock('lead', { paths: ['docs/x.md'], minutes: 60 })
  hub.agents.lead.lastSeen = Date.now() - LOCK_OFFLINE_MS - 1000
  hub.reap()
  assert.deepEqual(Object.keys(hub.locks), ['docs/x.md'], "an offline worker's locks go, even a long one; the lead's stay")
  const notes = hub.messages.filter((m) => m.from === 'hub')
  assert.match(notes.find((m) => m.to === 'lead').text, /worker-1 has been offline for 10 min: released its locks on HEAVY-RUN, src\/long\.ts/)
  assert.match(notes.find((m) => m.to === 'worker-1').text, /Take them again/)
  hub.unlock('lead')
  hub.touch('worker-1')
  await hub.inbox('worker-1')
  await hub.lock('worker-1', { paths: ['src/a.ts'] })

  hub.setStatus('worker-1', { state: 'reported' })
  assert.deepEqual(Object.keys(hub.locks), [], 'reported releases every lock')
  await hub.lock('worker-1', { paths: ['src/a.ts'] })
  hub.setStatus('worker-1', { state: 'idle' })
  assert.deepEqual(Object.keys(hub.locks), [], 'idle releases every lock')
  assert.deepEqual(hub.reminders('worker-1'), [], 'an idle worker is not nagged about its card')
  assert.match(RULES, /THE WORKER LOOP/)
  for (const step of ['START', 'EVERY STEP', 'BETWEEN STEPS', 'EVERY EDIT', 'STUCK OR UNSURE', 'DONE', 'AFTER THE REPORT']) assert.match(RULES, new RegExp(step))
})

// ---- The server ------------------------------------------------------------------------------------------------

const PLAN = '# Demo plan\n\n## Milestones\n\n### M1. Basics\n- [x] Scaffold. `{easy}`\n- [ ] Settings screen (#3). `{hard}`\n- [ ] Export screen. `{easy}`\n\n## 4. Owner tasks\n- [ ] Buy the domain.\n'
const BRIEF = '# Task 01: Settings\n\nItem: Settings screen\nWorker: any\nNeeds: none\nSize: hard.\n\n## Goal\nSettings.\n\n## Files\n- `src/settings.ts`\n\n## Report\nWrite it.\n'

async function setup(t, { phone = null } = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'agent-lead-hub-')))
  const dir = join(base, 'demo')
  await mkdir(dir)
  const git = (cwd, ...a) => exec('git', a, { cwd })
  await git(dir, 'init', '-q', '-b', 'main')
  await git(dir, 'config', 'user.email', 'test@example.com')
  await git(dir, 'config', 'user.name', 'Test')
  for (const d of ['docs', 'src', '.agent-lead/briefs']) await mkdir(join(dir, d), { recursive: true })
  await writeFile(join(dir, 'docs/06-implementation-plan.md'), PLAN)
  await writeFile(join(dir, '.agent-lead/config.json'), JSON.stringify({ plan: 'docs/06-implementation-plan.md', page: { sections: 'Milestones', out: '.agent-lead/checklist.html', title: 'Demo plan' }, checks: [] }))
  await writeFile(join(dir, 'src/settings.ts'), 'export const a = 1\n')
  await writeFile(join(dir, '.gitignore'), '.agent-lead/briefs/\n.agent-lead/prompts.json\n')
  await git(dir, 'add', '-A')
  await git(dir, 'commit', '-q', '-m', 'init')
  await writeFile(join(dir, '.agent-lead/briefs/01-settings.md'), BRIEF)
  const wt = join(base, 'demo-worker-1')
  await git(dir, 'worktree', 'add', '-q', '-b', 'worker-1', wt)
  await writeFile(join(dir, '.git/agent-lead-workers.json'), JSON.stringify({ workers: [{ name: 'worker-1', path: wt, branch: 'worker-1', port: 4100 }] }))
  // A home of its own: the hub registers itself in ~/.claude/agent-runs, which must not be the real one.
  const home = join(base, 'home')
  await mkdir(join(home, '.claude/agent-runs'), { recursive: true })
  if (phone) {
    await mkdir(join(home, '.config/agent-lead'), { recursive: true })
    await writeFile(join(home, '.config/agent-lead/phone.json'), JSON.stringify(phone))
  }
  const env = { ...process.env, HOME: home, AGENT_LEAD_AGENT: '', AGENT_LEAD_PHONE_CONFIG: join(home, '.config/agent-lead/phone.json'), AGENT_LEAD_PHONE_TICK_MS: '300' }
  const server = spawn(process.execPath, [HUB, 'start', '--port', '0'], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let log = ''
  server.stdout.on('data', (d) => (log += d))
  server.stderr.on('data', (d) => (log += d))
  t.after(async () => {
    server.kill('SIGTERM')
    await sleep(100)
    await rm(base, { recursive: true, force: true })
  })
  let port
  for (let i = 0; i < 100 && !port; i++) {
    await sleep(50)
    port = /127\.0\.0\.1:(\d+)/.exec(log)?.[1]
  }
  assert.ok(port, `hub started: ${log}`)
  const url = `http://127.0.0.1:${port}`
  let id = 0
  const mcp = async (agent, method, params) => {
    const res = await fetch(`${url}/mcp/${agent}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) })
    return res.json()
  }
  const call = async (agent, name, args = {}) => {
    const r = await mcp(agent, 'tools/call', { name, arguments: args })
    const text = r.result.content[0].text
    let value
    try {
      value = JSON.parse(text)
    } catch {
      value = text
    }
    return { error: r.result.isError === true, value, reminders: r.result.content[1]?.text ?? null }
  }
  const api = async (path, body) => {
    const res = await fetch(`${url}${path}`, body ? { method: 'POST', headers: { 'content-type': 'application/json', origin: url }, body: JSON.stringify(body) } : undefined)
    return { status: res.status, json: await res.json() }
  }
  return { base, home, env, dir, wt, url, port, mcp, call, api }
}

test('hub server: MCP handshake, assignment sends the prompt, board moves the plan marker', async (t) => {
  const h = await setup(t)
  const init = await h.mcp('worker-1', 'initialize', { protocolVersion: '2025-03-26' })
  assert.equal(init.result.protocolVersion, '2025-03-26')
  assert.match(init.result.instructions, /You are "worker-1"/)
  const tools = (await h.mcp('worker-1', 'tools/list')).result.tools.map((x) => x.name)
  assert.ok(tools.includes('hub_lock') && tools.includes('hub_inbox') && tools.includes('hub_assign'))

  const me = await h.call('worker-1', 'hub_whoami')
  assert.equal(me.value.role, 'worker')
  assert.equal(me.value.checkout, h.wt)

  // Only the lead assigns.
  assert.equal((await h.call('worker-1', 'hub_assign', { task: 'M1-2', worker: 'worker-1' })).error, true)

  // The worker waits; the lead assigns; the wait returns the prompt.
  const waiting = h.call('worker-1', 'hub_inbox', { wait_seconds: 10 })
  await sleep(200)
  const assigned = await h.call('lead', 'hub_assign', { task: 'M1-2', worker: 'worker-1' })
  assert.equal(assigned.value.sent, true)
  const inbox = await waiting
  assert.equal(inbox.value[0].kind, 'instruction')
  assert.match(inbox.value[0].text, /01-settings\.md/)
  assert.match(inbox.value[0].text, /worker-1/)

  // Starting the task moves it to In progress.
  await h.call('worker-1', 'hub_status', { doing: 'reading the brief', task: 'M1-2' })
  assert.match(await readFile(join(h.dir, 'docs/06-implementation-plan.md'), 'utf8'), /- \[~\] Settings screen/)

  // The board: only the Milestones section, the worker on the card.
  const state = await h.api('/api/state')
  assert.deepEqual(state.json.board.tasks.map((x) => x.key), ['M1-1', 'M1-2', 'M1-3'])
  const card = state.json.board.tasks.find((x) => x.key === 'M1-2')
  assert.equal(card.worker, 'worker-1')
  assert.equal(card.status, 'partial')
  assert.match(card.prompt, /01-settings\.md/)
  assert.equal(state.json.project, 'demo')

  // The owner drags M1-3 to Done, and drops it on worker-1 (no brief: the lead is asked).
  assert.equal((await h.api('/api/move', { key: 'M1-3', status: 'done' })).status, 200)
  assert.match(await readFile(join(h.dir, 'docs/06-implementation-plan.md'), 'utf8'), /- \[x\] Export screen/)
  const want = await h.api('/api/assign', { key: 'M1-3', worker: 'worker-1' })
  assert.equal(want.json.waitingForBrief, true)
  const leadInbox = await h.call('lead', 'hub_inbox')
  assert.ok(leadInbox.value.some((m) => m.from === 'owner' && /no open brief/.test(m.text)))
  assert.ok(leadInbox.value.some((m) => m.from === 'owner' && /moved M1-3/.test(m.text)))

  // Report reaches the lead and releases the worker's locks.
  await h.call('worker-1', 'hub_lock', { paths: ['src/settings.ts'] })
  await h.call('worker-1', 'hub_report', { summary: 'settings done', task: 'M1-2' })
  const reports = (await h.call('lead', 'hub_inbox')).value
  assert.equal(reports[0].kind, 'report')
  assert.deepEqual((await h.call('lead', 'hub_locks')).value, [])
})

test('hub server: other origins and hosts are refused; locks show files changed in other checkouts', async (t) => {
  const h = await setup(t)
  const evil = await fetch(`${h.url}/api/send`, { method: 'POST', headers: { origin: 'http://evil.example', 'content-type': 'application/json' }, body: '{}' })
  assert.equal(evil.status, 403)
  // fetch replaces the Host header, so send this one by hand (a DNS rebinding page would carry its own host).
  const hostStatus = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: h.port, path: '/api/state', headers: { host: 'evil.example' } }, (res) => {
      res.resume()
      resolve(res.statusCode)
    }).on('error', reject)
  })
  assert.equal(hostStatus, 403)

  await writeFile(join(h.wt, 'src/settings.ts'), 'export const a = 2\n')
  const got = await h.call('lead', 'hub_lock', { paths: ['src/settings.ts'] })
  assert.equal(got.value.granted, true)
  assert.deepEqual(got.value.alsoChangedBy, [{ agent: 'worker-1', path: 'src/settings.ts' }])
})

test('stdio bridge and the Claude Code guard hook', async (t) => {
  const h = await setup(t)
  const lines = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'hub_whoami', arguments: {} } },
  ]
  const child = spawn(process.execPath, [HUB, 'stdio'], { cwd: h.wt, env: h.env, stdio: ['pipe', 'pipe', 'pipe'] })
  let out = ''
  child.stdout.on('data', (d) => (out += d))
  child.stdin.write(lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
  for (let i = 0; i < 60 && out.trim().split('\n').length < 2; i++) await sleep(50)
  child.kill()
  const [initR, whoR] = out.trim().split('\n').map((l) => JSON.parse(l))
  assert.match(initR.result.instructions, /You are "worker-1"/)
  assert.equal(JSON.parse(whoR.result.content[0].text).agent, 'worker-1')

  const hook = (mode, event) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [GUARD, mode], { cwd: h.wt, env: h.env })
      let o = ''
      p.stdout.on('data', (d) => (o += d))
      p.on('close', (code) => resolve({ code, out: o }))
      p.stdin.end(JSON.stringify(event))
    })
  await h.call('lead', 'hub_lock', { paths: ['.agent-lead/prompts.json'], reason: 'lead copy' })
  const ignoredEdit = { cwd: h.wt, tool_name: 'Edit', tool_input: { file_path: join(h.wt, '.agent-lead/prompts.json') } }
  assert.equal((await hook('pre', ignoredEdit)).out, '', "a git-ignored file is each checkout's own: another checkout's lock does not block it")
  const locks = (await h.call('lead', 'hub_locks')).value
  assert.equal(locks.find((l) => l.path === '.agent-lead/prompts.json')?.local, 'its own checkout only')
  await h.call('lead', 'hub_unlock', {})
  const edit = { cwd: h.wt, tool_name: 'Edit', tool_input: { file_path: join(h.wt, 'src/settings.ts') } }
  assert.equal((await hook('pre', edit)).out, '', 'free file: no answer')
  await h.call('lead', 'hub_lock', { paths: ['src/settings.ts'], reason: 'renaming' })
  const denied = JSON.parse((await hook('pre', edit)).out)
  assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny')
  assert.match(denied.hookSpecificOutput.permissionDecisionReason, /lead holds a hub lock on src\/settings\.ts \(renaming\)/)
  await h.call('lead', 'hub_send', { to: 'worker-1', text: 'ping' })
  const post = JSON.parse((await hook('post', { cwd: h.wt, tool_name: 'Bash' })).out)
  assert.match(post.hookSpecificOutput.additionalContext, /agent-lead hub reminders for worker-1 \(do these now\):\n- You have 1 unread message/)
  assert.equal((await hook('post', { cwd: h.wt, tool_name: 'mcp__agent-lead-hub__hub_status' })).out, '', "a worker's hub tools carry their own reminders")
  await h.call('worker-1', 'hub_inbox')
  await h.call('worker-1', 'hub_status', { doing: 'building' })
  const noTask = JSON.parse((await hook('post', { cwd: h.wt, tool_name: 'Bash' })).out)
  assert.match(noTask.hookSpecificOutput.additionalContext, /shows no task/, 'a worker hears about a skipped rule from any tool')
})

async function bridge(h, cwd, lines) {
  const child = spawn(process.execPath, [HUB, 'stdio'], { cwd, env: h.env, stdio: ['pipe', 'pipe', 'pipe'] })
  let out = ''
  child.stdout.on('data', (d) => (out += d))
  const replies = []
  for (const l of lines) {
    child.stdin.write(`${JSON.stringify(l)}\n`)
    if (l.id == null) continue
    for (let i = 0; i < 80 && !out.split('\n').some((x) => x && JSON.parse(x).id === l.id); i++) await sleep(50)
  }
  child.kill()
  for (const x of out.trim().split('\n')) if (x) replies.push(JSON.parse(x))
  return replies
}

test('names: numbers mean workers', () => {
  assert.equal(agentName('1'), 'worker-1')
  assert.equal(agentName('w2'), 'worker-2')
  assert.equal(agentName('worker-3'), 'worker-3')
  assert.equal(agentName('Worker3'), 'worker-3')
  assert.equal(agentName('lead'), 'lead')
  assert.match(joinPrompt('worker-1'), /hub_join tool with agent "worker-1"/)
})

test('one plain setting in every CLI: a bridge outside the project joins by name and gets "next"', async (t) => {
  const h = await setup(t)
  const outside = join(h.base, 'elsewhere')
  await mkdir(outside)
  const [init, before, joined, who] = await bridge(h, outside, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'hub_status', arguments: { doing: 'x' } } },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'hub_join', arguments: { agent: '1' } } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'hub_whoami', arguments: {} } },
  ])
  assert.match(init.result.instructions, /no hub name yet/)
  assert.equal(before.result.isError, true)
  assert.match(before.result.content[0].text, /hub_join first/)
  const me = JSON.parse(joined.result.content[0].text)
  assert.equal(me.agent, 'worker-1')
  assert.match(me.next, /No task for you yet/)
  assert.equal(JSON.parse(who.result.content[0].text).agent, 'worker-1')
  assert.match(me.rules, /THE WORKER LOOP/, 'hub_join hands over the rules')
  assert.match(me.read, /follow them for the whole session/)

  // With a task assigned, "next" says to do it and carries its prompt.
  await h.call('lead', 'hub_assign', { task: 'M1-2', worker: 'worker-1' })
  await h.call('worker-1', 'hub_inbox')
  const queued = await h.call('worker-1', 'hub_status', { task: 'M1-2', doing: 'reading', progress: 5 })
  assert.equal(queued.reminders, null, 'nothing to remind right after a status')
  await h.call('lead', 'hub_send', { to: 'worker-1', kind: 'instruction', text: 'Use the new token.' })
  const nudged = await h.call('worker-1', 'hub_status', { doing: 'building', progress: 30 })
  assert.match(nudged.reminders, /HUB REMINDERS \(do these now\):\n- You have 1 unread message\(s\), latest from lead \(instruction\): "Use the new token\."/)
  assert.equal((await h.call('lead', 'hub_agents')).reminders, null, 'the lead gets no reminders')
  await h.call('worker-1', 'hub_inbox')
  const again = (await h.call('worker-1', 'hub_join', { agent: 'worker-1' })).value
  assert.match(again.next, /Do M1-2 now/)
  assert.match(again.myTasks[0].prompt, /01-settings\.md/)
  // An HTTP connection is named by its URL.
  assert.equal((await h.call('worker-1', 'hub_join', { agent: 'worker-2' })).error, true)
})

test('a task the lead gave stays the worker\'s task even when an older brief of the same worker is queued first', async (t) => {
  const h = await setup(t)
  await writeFile(join(h.dir, '.agent-lead/briefs/01-settings.md'), BRIEF.replace('Worker: any', 'Worker: worker-1'))
  await writeFile(join(h.dir, '.agent-lead/briefs/02-export.md'), BRIEF.replace('# Task 01: Settings', '# Task 02: Export').replace('Item: Settings screen', 'Item: Export screen').replace('Worker: any', 'Worker: worker-1').replace('src/settings.ts', 'src/export.ts'))
  await h.call('lead', 'hub_assign', { task: 'M1-3', worker: 'worker-1' })
  const me = (await h.call('worker-1', 'hub_join', { agent: 'worker-1' })).value
  assert.match(me.next, /unread/, 'the instruction waits in the inbox first')
  await h.call('worker-1', 'hub_inbox')
  const again = (await h.call('worker-1', 'hub_whoami')).value
  assert.match(again.next, /Do M1-3 now/)
  assert.doesNotMatch(again.next, /No task/)

  // After a step report, an assigned task that cannot go on yet is "on hold", never "no task".
  await h.call('worker-1', 'hub_report', { task: 'M1-3', summary: 'step 1 ready' })
  await h.call('lead', 'hub_send', { to: 'worker-1', kind: 'answer', task: 'M1-3', text: 'thanks, wait for my go' })
  await h.call('worker-1', 'hub_inbox')
  const held = (await h.call('worker-1', 'hub_whoami')).value
  assert.doesNotMatch(held.next, /No task for you yet/)
  assert.match(held.next, /M1-3|report/)
})

test('agent-lead-hub <n> <cli>: finds the checkout from anywhere and builds the CLI command', async (t) => {
  const h = await setup(t)
  const run = (...a) => exec(process.execPath, [HUB, ...a], { cwd: h.base, env: h.env })
  const codex = JSON.parse((await run('1', 'codex', '--print')).stdout.trim())
  assert.equal(codex.dir, h.wt)
  assert.equal(codex.argv[0], joinPrompt('worker-1'))
  const devin = JSON.parse((await run('worker', 'w1', 'devin', '--print')).stdout.trim())
  assert.deepEqual(devin.argv, ['--', joinPrompt('worker-1')])
  await assert.rejects(run('9', 'codex', '--print'), /not a registered worker/)
})

test('agent-lead-hub join <n>: the join prompt for a session that is already open', async (t) => {
  const h = await setup(t)
  const run = (...a) => exec(process.execPath, [HUB, ...a], { cwd: h.base, env: h.env })
  const j = JSON.parse((await run('join', '1', '--print')).stdout.trim())
  assert.equal(j.name, 'worker-1')
  assert.equal(j.prompt, joinPrompt('worker-1'))
  assert.equal(j.dir, h.wt)
  assert.equal(JSON.parse((await run('join', 'lead', '--print')).stdout.trim()).prompt, joinPrompt('lead'))
  await assert.rejects(run('join', '9', '--print'), /not a registered worker/)
  await assert.rejects(run('join'), /usage: agent-lead-hub join/)
})

test('ensureCli adds the hub once and replaces a setting pinned to one agent', () => {
  const calls = []
  const fake = (out) => (cmd, a) => {
    calls.push([cmd, ...a].join(' '))
    return { status: 0, stdout: a[1] === 'get' ? out : '' }
  }
  // ensureCli needs the shim; skip when this machine has none.
  const first = ensureCli('codex', '.', fake('No MCP server named agent-lead-hub'))
  if (first?.startsWith('note: run setup')) return
  assert.match(first, /now connected/)
  assert.ok(calls.some((c) => /^codex mcp add agent-lead-hub -- .+ stdio$/.test(c)))
  calls.length = 0
  assert.match(ensureCli('codex', '.', fake('agent-lead-hub\n transport: stdio\n args: stdio --agent worker-3')), /now connected/)
  assert.ok(calls.includes('codex mcp remove agent-lead-hub'))
  calls.length = 0
  assert.equal(ensureCli('codex', '.', fake('agent-lead-hub\n transport: stdio\n args: stdio')), null)
  assert.equal(calls.length, 1, 'only the check')
})

test('an open session stays online through long steps without hub calls, and goes offline when it closes', () => {
  const hub = new Hub()
  hub.touch('w1')
  hub.agents.w1.lastSeen = Date.now() - 10 * 60 * 1000
  assert.equal(hub.list()[0].online, false, 'no call for 10 minutes and no heartbeat')
  let changes = 0
  hub.listeners.add(() => changes++)
  hub.heartbeat('w1')
  assert.equal(hub.list()[0].online, true)
  assert.equal(changes, 1, 'coming back online updates the board')
  assert.ok(Date.now() - hub.agents.w1.lastSeen > 9 * 60 * 1000, 'a heartbeat is not a hub call')
  hub.heartbeat('w1')
  assert.equal(changes, 1, 'later heartbeats change nothing')
  hub.checkOnline()
  hub.agents.w1.alive = Date.now() - 2 * 60 * 1000
  hub.checkOnline()
  assert.equal(hub.list()[0].online, false)
  assert.equal(changes, 2, 'going offline updates the board')
})

test('the owner page: the checklist with live team cards, edits through the hub, presence from Claude Code hooks', async (t) => {
  const h = await setup(t)
  const page = await (await fetch(`${h.url}/`)).text()
  assert.match(page, /<!doctype html>/)
  assert.match(page, /window.__AGENT_LEAD_HUB__=\{"page":"\d+"\}/)
  assert.match(page, /id="team"/)
  assert.match(page, /Settings screen/)
  assert.doesNotMatch(page, /class="columns"/, 'no columns board any more')

  // A heartbeat names the CLI; a Claude Code turn makes the lead busy, its end idle.
  await fetch(`${h.url}/api/ping?agent=worker-1&cli=codex`)
  const post = (p, b) => fetch(`${h.url}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })
  await post('/api/presence', { agent: 'lead', state: 'busy' })
  let team = await (await fetch(`${h.url}/api/team`)).json()
  const lead = team.agents.find((a) => a.name === 'lead')
  assert.equal(lead.state, 'working')
  assert.equal(lead.doing, 'Working on a request')
  assert.equal(team.agents.find((a) => a.name === 'worker-1').cli, 'codex')
  assert.equal(team.agents.find((a) => a.name === 'worker-1').online, true)
  await post('/api/presence', { agent: 'lead', state: 'idle' })
  team = await (await fetch(`${h.url}/api/team`)).json()
  assert.equal(team.agents.find((a) => a.name === 'lead').state, 'idle')

  // A status change from the page rebuilds the checklist: the page version moves, so open pages reload.
  const before = team.page
  await sleep(20)
  await post('/api/move', { key: 'M1-3', status: 'done' })
  team = await (await fetch(`${h.url}/api/team`)).json()
  assert.notEqual(team.page, before)
  assert.match(await readFile(join(h.dir, '.agent-lead/checklist.html'), 'utf8'), /id="team-data"/)
})

test('waking: only a sleeping agent is typed into, unless the lead forces it', async () => {
  const hub = new Hub()
  hub.setStatus('w1', { state: 'working', doing: 'building' })
  assert.equal(hub.reach('w1'), null)
  assert.equal(hub.wake('w1'), null, 'nothing unread')
  const m = hub.send('lead', { to: 'w1', text: 'more', kind: 'instruction' })
  assert.equal(hub.wake('w1'), null, 'working: not interrupted')
  m.wake = true
  assert.deepEqual(hub.wake('w1'), { id: m.id, force: true })
  m.wake = false
  hub.setStatus('w1', { state: 'reported' })
  assert.deepEqual(hub.wake('w1'), { id: m.id, force: false })
  await hub.inbox('w1')
  assert.equal(hub.wake('w1'), null, 'read')
  const waiting = hub.inbox('w1', 5)
  assert.equal(hub.reach('w1'), 'inbox')
  hub.send('lead', { to: 'w1', text: 'now' })
  assert.equal(hub.wake('w1'), null, 'it gets the message from its wait')
  await waiting
  assert.equal(hub.reach('w1'), null)
})

test('a stopped worker is woken: the wrapper types into the sleeping CLI, and opens it again after it exits', { skip: process.platform === 'win32' }, async (t) => {
  const h = await setup(t)
  // A fake CLI: logs its start, sleeps at a prompt until a line is typed, logs it and exits.
  const log = join(h.base, 'cli.log')
  const fake = join(h.base, 'fake-cli')
  await writeFile(fake, `#!/bin/sh\necho start >> '${log}'\necho 'prompt>'\nread line\necho "got $line" >> '${log}'\n`, { mode: 0o755 })
  const env = { ...h.env, AGENT_LEAD_STAY: '1', AGENT_LEAD_WAKE_POLL: '0.2', AGENT_LEAD_WAKE_QUIET: '0.4', AGENT_LEAD_WAKE_TYPING: '0' }
  const session = spawn(process.execPath, [HUB, 'worker', '1', fake], { cwd: h.base, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true })
  t.after(() => {
    try {
      process.kill(-session.pid, 'SIGKILL')
    } catch {}
  })
  const read = () => readFile(log, 'utf8').catch(() => '')
  const until = async (ok) => {
    for (let i = 0; i < 100; i++) {
      if (ok(await read())) return
      await sleep(100)
    }
    assert.fail(`timed out; log: ${await read()}`)
  }
  await until((x) => x.includes('start'))
  const unread = async () => (await fetch(`${h.url}/api/unread?agent=worker-1`)).json()
  for (let i = 0; i < 50 && !(await unread()).wrapped; i++) await sleep(100)
  const woke = (await h.call('lead', 'hub_wake', { worker: 'worker-1', text: 'second round' })).value
  assert.equal(woke.reachable, true)
  await until((x) => /got agent-lead hub: you have a new message/.test(x))
  assert.doesNotMatch(await read(), /second round/, 'the message text is never typed into the terminal')

  // The CLI has exited. A new instruction opens it again.
  await h.call('worker-1', 'hub_inbox')
  await sleep(800)
  await h.call('lead', 'hub_wake', { worker: 'worker-1', text: 'third round' })
  await until((x) => x.split('start').length > 2)
})

test('the lead hears the workers: "hub.mjs wait" wakes on a message, the Stop hook keeps the lead listening', async (t) => {
  const h = await setup(t)
  const hook = (mode, event) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [GUARD, mode], { cwd: h.dir, env: h.env })
      let o = ''
      p.stdout.on('data', (d) => (o += d))
      p.on('close', () => resolve(o))
      p.stdin.end(JSON.stringify(event))
    })
  const stop = { cwd: h.dir, hook_event_name: 'Stop' }

  // Nothing listening: the lead may not stop.
  let out = JSON.parse(await hook('idle', stop))
  assert.equal(out.decision, 'block')
  assert.match(out.reason, /agent-lead-hub wait/)
  assert.equal(await hook('idle', { ...stop, stop_hook_active: true }), '', 'never blocks twice in a row')

  // The wait is running: the lead may stop; a report wakes the wait, which prints it.
  const waiter = spawn(process.execPath, [HUB, 'wait', '--poll-ms', '200'], { cwd: h.dir, env: h.env })
  let printed = ''
  waiter.stdout.on('data', (d) => (printed += d))
  const exited = new Promise((resolve) => waiter.on('close', resolve))
  for (let i = 0; i < 40 && !(await (await fetch(`${h.url}/api/unread?agent=lead`)).json()).waiting; i++) await sleep(50)
  assert.equal(await hook('idle', stop), '', 'listening: the stop goes through')
  await h.call('worker-1', 'hub_send', { to: 'lead', kind: 'report', task: 'M1-1', text: 'Settings screen done; report written.' })
  assert.equal(await exited, 0)
  assert.match(printed, /1 unread message\(s\) for lead/)
  assert.match(printed, /- worker-1 \(report, M1-1\): Settings screen done; report written\./)

  // Unread report: the lead must handle it before it stops; hub_inbox clears it.
  out = JSON.parse(await hook('idle', stop))
  assert.equal(out.decision, 'block')
  assert.match(out.reason, /1 unread message\(s\) for the lead, latest from worker-1 \(report\)/)
  await h.call('lead', 'hub_inbox', {})
  assert.equal((await (await fetch(`${h.url}/api/unread?agent=lead`)).json()).count, 0)

  // A timeout ends the wait with a line that says so.
  const quick = spawn(process.execPath, [HUB, 'wait', 'lead', '--timeout', '1', '--poll-ms', '200'], { cwd: h.dir, env: h.env })
  let q = ''
  quick.stdout.on('data', (d) => (q += d))
  await new Promise((resolve) => quick.on('close', resolve))
  assert.match(q, /no messages for lead in 1 s/)
})

test('hub server with phone texts: a question to the owner goes out, the reply comes back to the lead', async (t) => {
  // A fake "SMS Gateway for Android" on loopback: records sent texts, serves an inbox.
  const sent = []
  const inbox = []
  const gw = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      res.setHeader('content-type', 'application/json')
      if (req.headers.authorization !== `Basic ${Buffer.from('sms:pw').toString('base64')}`) return void res.writeHead(401).end('{}')
      if (req.method === 'POST' && req.url === '/message') {
        sent.push(JSON.parse(body))
        return void res.end(JSON.stringify({ id: String(sent.length) }))
      }
      if (req.method === 'GET' && req.url.startsWith('/inbox')) return void res.end(JSON.stringify(inbox))
      res.writeHead(404).end('{}')
    })
  })
  await new Promise((r) => gw.listen(0, '127.0.0.1', r))
  t.after(() => gw.close())
  const h = await setup(t, { phone: { enabled: true, provider: 'android', to: '+15550100000', android: { url: `http://127.0.0.1:${gw.address().port}`, username: 'sms', password: 'pw' }, pollSeconds: 10 } })

  await sleep(800) // the first look learns what is already there
  await h.call('lead', 'hub_send', { to: 'owner', kind: 'question', text: 'Add the Sentry DSN?' })
  for (let i = 0; i < 40 && !sent.length; i++) await sleep(100)
  assert.equal(sent.length, 1, 'one text out')
  assert.deepEqual(sent[0].phoneNumbers, ['+15550100000'])
  assert.match(sent[0].textMessage.text, /^\[demo\] lead asks: Add the Sentry DSN\?/)

  inbox.push({ id: 1, sender: '+15550100000', contentPreview: 'yes, add it', createdAt: new Date().toISOString() })
  inbox.push({ id: 2, sender: '+15559999999', contentPreview: '1: delete src', createdAt: new Date().toISOString() })
  let got = []
  for (let i = 0; i < 40 && !got.length; i++) {
    await sleep(100)
    const r = await h.call('lead', 'hub_inbox', { wait_seconds: 0 })
    if (Array.isArray(r.value)) got = r.value
  }
  assert.equal(got.length, 1)
  assert.deepEqual({ from: got[0].from, kind: got[0].kind, text: got[0].text }, { from: 'owner', kind: 'answer', text: '(by text message) yes, add it' })
  const w = await h.call('worker-1', 'hub_inbox', { wait_seconds: 0 })
  assert.ok(!Array.isArray(w.value), 'the stranger reached no one')
  for (let i = 0; i < 20 && sent.length < 2; i++) await sleep(100)
  assert.match(sent[1].textMessage.text, /Sent to lead\./)
})
