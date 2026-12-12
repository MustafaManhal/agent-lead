#!/usr/bin/env node
// Claude Code hook for the agent-lead hub (plugin.json declares it).
//   pre:  before Edit/Write/MultiEdit/NotebookEdit, refuse the edit when another agent holds a hub lock on the file.
//   post: after any tool, remind the agent of unread hub messages and, for a worker, of a stale card or held locks.
//   busy: the session started a turn (UserPromptSubmit); idle: it ended one (Stop). The owner's page shows it.
//   idle, lead: blocks the stop while lead messages are unread, or while no `hub.mjs wait` is running to wake it.
//   idle, worker that joined: the same, unless the session runs in the wake wrapper.
// Silent and fast (no network) when the repository has no running hub.
import { spawnSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'

const mode = process.argv[2]
const readJson = (f) => {
  try {
    return JSON.parse(readFileSync(f, 'utf8'))
  } catch {
    return null
  }
}
const real = (p) => {
  try {
    return realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}

let input = ''
process.stdin.on('data', (c) => (input += c))
process.stdin.on('end', () => main().catch(() => process.exit(0)))

async function main() {
  const event = JSON.parse(input || '{}')
  const cwd = event.cwd || process.cwd()
  const top = spawnSync('git', ['rev-parse', '--show-toplevel', '--git-common-dir'], { cwd, encoding: 'utf8' })
  if (top.status !== 0) return
  const [toplevel, commonRel] = top.stdout.trim().split('\n')
  const common = path.resolve(toplevel, commonRel)
  const hub = readJson(path.join(common, 'agent-lead-hub.json'))
  if (!hub?.port || !hub.pid) return
  try {
    process.kill(hub.pid, 0)
  } catch {
    return
  }
  const me = real(toplevel)
  const workers = readJson(path.join(common, 'agent-lead-workers.json'))?.workers ?? []
  const agent = process.env.AGENT_LEAD_AGENT || workers.find((w) => real(w.path) === me)?.name || (hub.root && real(hub.root) === me ? 'lead' : null)
  if (!agent) return
  const get = async (p) => (await fetch(`http://127.0.0.1:${hub.port}${p}`, { signal: AbortSignal.timeout(1500) })).json()

  if (mode === 'pre') {
    const file = event.tool_input?.file_path ?? event.tool_input?.notebook_path
    if (!file) return
    const rel = path.relative(me, real(path.isAbsolute(file) ? file : path.join(cwd, file)))
    if (!rel || rel.startsWith('..')) return
    const r = await get(`/api/check?agent=${encodeURIComponent(agent)}&path=${encodeURIComponent(rel.split(path.sep).join('/'))}`)
    if (r.ok !== false) return
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: `${r.holder} holds a hub lock on ${r.path}${r.reason ? ` (${r.reason})` : ''}. Call hub_lock for this file (it waits for the release), edit, then hub_unlock.`,
      },
    }))
    return
  }
  if (mode === 'idle' && agent === 'lead' && !event.stop_hook_active) {
    // The lead must not go quiet with a report unread, or without a wait that wakes it when one comes.
    const r = await get(`/api/unread?agent=lead`)
    const reason = r.count
      ? `agent-lead hub: ${r.count} unread message(s) for the lead${r.last ? `, latest from ${r.last.from} (${r.last.kind}): "${r.last.text}"` : ''}. Call hub_inbox and handle them (review a report now) before you stop.`
      : !r.waiting
        ? 'agent-lead hub: nothing wakes this session when a worker reports. Before you stop, start the wait in the background: Bash with run_in_background true, command `agent-lead-hub wait` (or `node <tools>/hub.mjs wait`). When it exits, call hub_inbox and handle what it printed.'
        : null
    if (reason) return void process.stdout.write(JSON.stringify({ decision: 'block', reason }))
  }
  if (mode === 'idle' && agent !== 'lead' && !event.stop_hook_active) {
    // A worker that joined the hub may stop only when something can wake it again.
    const r = await get(`/api/unread?agent=${encodeURIComponent(agent)}`)
    const reason = !r.joined
      ? null
      : r.count
        ? `agent-lead hub: ${r.count} unread message(s) for ${agent}. Call hub_inbox and follow them before you stop.`
        : !r.waiting && !r.wrapped
          ? `agent-lead hub: nothing can wake ${agent} after this stop. Start the wait in the background: Bash with run_in_background true, command \`agent-lead-hub wait ${agent}\`. When it exits, call hub_inbox and follow what it says.`
          : null
    if (reason) return void process.stdout.write(JSON.stringify({ decision: 'block', reason }))
  }
  if (mode === 'busy' || mode === 'idle') {
    await fetch(`http://127.0.0.1:${hub.port}/api/presence`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent, state: mode, cli: 'claude' }),
      signal: AbortSignal.timeout(1500),
    })
    return
  }
  if (mode === 'post') {
    const tool = event.tool_name ?? ''
    if (/hub_inbox$/.test(tool)) return
    // A worker's hub tools already carry the reminders in their own answer.
    if (agent !== 'lead' && /__hub_[a-z_]+$/.test(tool)) return
    const r = await get(`/api/unread?agent=${encodeURIComponent(agent)}`)
    // A worker gets every reminder (unread messages, a stale card, held locks); the lead only unread messages.
    const reminders = agent === 'lead' ? [] : (r.reminders ?? [])
    const lines = reminders.length
      ? reminders
      : r.count
        ? [`${r.count} unread message(s) for ${agent}.${r.last ? ` Latest from ${r.last.from} (${r.last.kind}): "${r.last.text}"` : ''} Call hub_inbox after this step.`]
        : []
    if (!lines.length) return
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: `agent-lead hub reminders for ${agent} (do these now):\n${lines.map((l) => `- ${l}`).join('\n')}` },
    }))
  }
}
