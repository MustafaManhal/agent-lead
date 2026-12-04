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
import { Hub, normPath, overlaps } from '../skills/agent-lead/tools/hub-core.mjs'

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

// ---- The server ------------------------------------------------------------------------------------------------

const PLAN = '# Demo plan\n\n## Milestones\n\n### M1. Basics\n- [x] Scaffold. `{easy}`\n- [ ] Settings screen (#3). `{hard}`\n- [ ] Export screen. `{easy}`\n\n## 4. Owner tasks\n- [ ] Buy the domain.\n'
const BRIEF = '# Task 01: Settings\n\nItem: Settings screen\nWorker: any\nNeeds: none\nSize: hard.\n\n## Goal\nSettings.\n\n## Files\n- `src/settings.ts`\n\n## Report\nWrite it.\n'

async function setup(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'agent-lead-hub-')))
  const dir = join(base, 'demo')
  await mkdir(dir)
  const git = (cwd, ...a) => exec('git', a, { cwd })
  await git(dir, 'init', '-q', '-b', 'main')
  await git(dir, 'config', 'user.email', 'test@example.com')
  await git(dir, 'config', 'user.name', 'Test')
  for (const d of ['docs', 'src', '.agent-lead/briefs']) await mkdir(join(dir, d), { recursive: true })
  await writeFile(join(dir, 'docs/06-implementation-plan.md'), PLAN)
  await writeFile(join(dir, '.agent-lead/config.json'), JSON.stringify({ page: { sections: 'Milestones' }, checks: [] }))
  await writeFile(join(dir, 'src/settings.ts'), 'export const a = 1\n')
  await writeFile(join(dir, '.gitignore'), '.agent-lead/briefs/\n.agent-lead/prompts.json\n')
  await git(dir, 'add', '-A')
  await git(dir, 'commit', '-q', '-m', 'init')
  await writeFile(join(dir, '.agent-lead/briefs/01-settings.md'), BRIEF)
  const wt = join(base, 'demo-worker-1')
  await git(dir, 'worktree', 'add', '-q', '-b', 'worker-1', wt)
  await writeFile(join(dir, '.git/agent-lead-workers.json'), JSON.stringify({ workers: [{ name: 'worker-1', path: wt, branch: 'worker-1', port: 4100 }] }))
  const server = spawn(process.execPath, [HUB, 'start', '--port', '0'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] })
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
    return { error: r.result.isError === true, value }
  }
  const api = async (path, body) => {
    const res = await fetch(`${url}${path}`, body ? { method: 'POST', headers: { 'content-type': 'application/json', origin: url }, body: JSON.stringify(body) } : undefined)
    return { status: res.status, json: await res.json() }
  }
  return { dir, wt, url, port, mcp, call, api }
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
  const child = spawn(process.execPath, [HUB, 'stdio'], { cwd: h.wt, stdio: ['pipe', 'pipe', 'pipe'] })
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
      const p = spawn(process.execPath, [GUARD, mode], { cwd: h.wt })
      let o = ''
      p.stdout.on('data', (d) => (o += d))
      p.on('close', (code) => resolve({ code, out: o }))
      p.stdin.end(JSON.stringify(event))
    })
  const edit = { cwd: h.wt, tool_name: 'Edit', tool_input: { file_path: join(h.wt, 'src/settings.ts') } }
  assert.equal((await hook('pre', edit)).out, '', 'free file: no answer')
  await h.call('lead', 'hub_lock', { paths: ['src/settings.ts'], reason: 'renaming' })
  const denied = JSON.parse((await hook('pre', edit)).out)
  assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny')
  assert.match(denied.hookSpecificOutput.permissionDecisionReason, /lead holds a hub lock on src\/settings\.ts \(renaming\)/)
  await h.call('lead', 'hub_send', { to: 'worker-1', text: 'ping' })
  const post = JSON.parse((await hook('post', { cwd: h.wt, tool_name: 'Bash' })).out)
  assert.match(post.hookSpecificOutput.additionalContext, /1 unread message/)
})
