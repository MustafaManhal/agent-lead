// The checklist page's team strip: one card per agent (the lead first, then every worker) with what it is doing now.
// plan-page.mjs renders it from a snapshot (the cloud copy shows the team as of the last publish) and embeds the source
// of teamView and teamClient in the page. Served by the hub (http://127.0.0.1:<port>/), the page goes live: the
// cards follow every change, the owner can message an agent, and the board's edits apply at once through the hub.
// Both functions must stay self-contained: no imports, nothing from outside their own body.
//
// Snapshot ("team-data" in the page, GET /api/team on the hub):
//   { at, hub, agents: [{ name, role, online, state, task, taskTitle, doing, progress, locks, changedCount, unread,
//     lastCall, cli, port }] }
// progress: 0 to 100 (the worker's own estimate, sent with hub_status; 100 once it reports) or null when unknown.

/** Pure functions from a team snapshot to the strip's HTML. */
export function teamView() {
  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
  const STATE = { working: 'Working', waiting: 'Waiting for work', idle: 'Idle', blocked: 'Waiting for a file', reported: 'Reported, waits for review', offline: 'Offline' }
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`

  function ago(t, now) {
    if (!t) return 'never'
    const s = Math.max(0, Math.round((now - t) / 1000))
    if (s < 45) return 'just now'
    const m = Math.round(s / 60)
    if (m < 60) return `${m} min ago`
    const h = Math.round(m / 60)
    if (h < 24) return `${h} h ago`
    return `${Math.round(h / 24)} d ago`
  }
  const clock = (t) => {
    const d = new Date(t)
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  }

  function card(a, o) {
    const st = a.online ? a.state || 'idle' : 'offline'
    // One short meta line: when it last spoke to the hub, then only what needs a look (locks, changes, unread).
    const meta = [`<span>${esc(ago(a.lastCall, o.now))}</span>`]
    const locks = a.locks || []
    if (locks.length) meta.push(`<span class="t-lock" title="${esc(locks.join('\n'))}">editing ${esc(plural(locks.length, 'file', 'files'))}</span>`)
    if (a.changedCount) meta.push(`<span title="changed in its checkout, not landed yet">${esc(plural(a.changedCount, 'file', 'files'))} changed</span>`)
    if (a.unread) meta.push(`<span class="t-unread">${esc(a.unread)} unread</span>`)
    const task = a.task
      ? `<p class="t-task"><span class="key">${esc(a.task)}</span>${a.taskTitle ? `<span class="t-title" title="${esc(a.taskTitle)}">${esc(a.taskTitle)}</span>` : ''}</p>`
      : a.doing ? '' : `<p class="t-task t-none">${a.role === 'lead' ? 'Reviews, briefs, merges' : 'No task right now'}</p>`
    const doing = a.doing ? `<p class="t-doing" title="${esc(a.doing)}">${esc(a.doing)}</p>` : ''
    // The progress bar: only for a task with a known value. 100 reads "Done, waits for review" until the lead lands it.
    const p = a.task && typeof a.progress === 'number' ? Math.max(0, Math.min(100, Math.round(a.progress))) : null
    const bar = p == null
      ? ''
      : `<div class="t-prog${p >= 100 ? ' full' : ''}"><div class="t-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${p}" aria-label="${esc(a.task)} progress"><i style="width:${p}%"></i></div><span class="t-pct">${p >= 100 ? 'Done' : `${p}%`}</span></div>`
    const msg = o.live
      ? `<details class="t-msg" data-id="msg-${esc(a.name)}"><summary>Message</summary><form class="t-send" data-to="${esc(a.name)}"><label class="sr" for="m-${esc(a.name)}">Message to ${esc(a.name)}</label><textarea id="m-${esc(a.name)}" rows="3" required placeholder="${a.role === 'lead' ? 'Ask the lead…' : 'An instruction for ' + esc(a.name) + '…'}"></textarea><button type="submit">Send</button></form></details>`
      : ''
    return `<article class="t-card ${esc(st)}${a.role === 'lead' ? ' t-lead' : ''}">
<header class="t-head"><span class="t-dot" aria-hidden="true"></span><h3 class="t-name">${esc(a.name)}</h3>${a.cli ? `<span class="t-cli">${esc(a.cli)}</span>` : ''}<span class="t-state">${esc(STATE[st] || st)}</span></header>
${task}${bar}${doing}<div class="t-foot"><p class="t-meta">${meta.join('<span aria-hidden="true">·</span>')}</p>${msg}</div></article>`
  }

  /** The strip: a heading that says live or "as of", then one card per agent. */
  function html(snap, o) {
    const agents = (snap && snap.agents) || []
    if (!agents.length) return ''
    const order = (a) => (a.role === 'lead' ? 0 : 1)
    const list = [...agents].filter((a) => a.role !== 'owner').sort((a, b) => order(a) - order(b) || a.name.localeCompare(b.name, 'en', { numeric: true }))
    const working = list.filter((a) => a.online && a.state === 'working').length
    const head = o.live
      ? `<span class="t-live"><i aria-hidden="true"></i>Live</span><span class="muted">${esc(plural(working, 'agent', 'agents'))} working now</span>`
      : `<span class="muted">As of ${esc(clock(snap.at))}. Live on the lead's computer: <a href="${esc(snap.hub || 'http://127.0.0.1:4747/')}">${esc(snap.hub || 'http://127.0.0.1:4747/')}</a></span>`
    return `<div class="t-top"><h2 class="eyebrow">Team</h2>${head}</div><div class="t-grid">${list.map((a) => card(a, o)).join('')}</div>${o.note ? `<p class="t-note" role="status">${esc(o.note)}</p>` : ''}`
  }

  return { html, ago }
}

/**
 * In the page: renders the embedded snapshot, and when the hub serves the page (window.__AGENT_LEAD_HUB__), follows
 * the hub live and gives the board's code a "db" that applies the owner's edits through the hub at once.
 */
export function teamClient(T) {
  const box = document.getElementById('team')
  const dataEl = document.getElementById('team-data')
  if (!box) return
  let snap = dataEl ? JSON.parse(dataEl.textContent) : null
  const hub = window.__AGENT_LEAD_HUB__ || null
  let note = ''

  function render() {
    if (!snap || !snap.agents || !snap.agents.length) return void (box.hidden = true)
    const opened = new Set([...box.querySelectorAll('details[data-id]')].filter((d) => d.open).map((d) => d.getAttribute('data-id')))
    const drafts = {}
    for (const t of box.querySelectorAll('textarea')) if (t.value) drafts[t.id] = t.value
    const focused = document.activeElement && box.contains(document.activeElement) ? document.activeElement.id : null
    box.hidden = false
    box.innerHTML = T.html(snap, { live: Boolean(hub), now: Date.now(), note })
    for (const d of box.querySelectorAll('details[data-id]')) if (opened.has(d.getAttribute('data-id'))) d.open = true
    for (const [id, v] of Object.entries(drafts)) { const t = document.getElementById(id); if (t) t.value = v }
    if (focused) { const f = document.getElementById(focused); if (f) f.focus() }
  }
  render()
  if (!hub) return

  const post = async (path, body) => {
    const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const j = await r.json().catch(() => ({}))
    if (!r.ok) throw new Error(j.error || r.statusText)
    return j
  }
  // The board's edits go straight to the hub (status marker, worker, new worker); nothing waits for the lead.
  window.__agentLeadDb = {
    collection: () => ({
      add: async (e) => {
        if (e.field === 'status') return post('/api/move', { key: e.key, status: e.value })
        if (e.field === 'worker') return post('/api/assign', { key: e.brief || e.key, worker: e.value })
        if (e.field === 'add-worker') return post('/api/add-worker', { name: e.value })
        throw new Error('unknown change')
      },
      onSnapshot: (ok) => { ok({ docs: [], metadata: { fromCache: false } }); return () => {} },
    }),
    doc: () => ({ delete: async () => {} }),
  }

  const busy = () => [...box.querySelectorAll('textarea')].some((t) => t.value.trim())
  let pendingReload = false
  async function refresh() {
    try {
      const r = await fetch('/api/team', { cache: 'no-store' })
      if (!r.ok) throw new Error(String(r.status))
      snap = await r.json()
      note = ''
      // The plan or a brief changed (a move, an assignment, a ship): load the rebuilt checklist, unless a message is
      // being written; the open cards and the scroll position come back after the reload.
      if (snap.page && hub.page && snap.page !== hub.page) {
        if (busy()) pendingReload = true
        else return void location.reload()
      }
    } catch (e) {
      note = 'The hub does not answer. Start it in the lead checkout: hub.mjs start --background'
      for (const a of (snap && snap.agents) || []) a.online = false
    }
    render()
  }
  let timer = null
  const soon = () => { clearTimeout(timer); timer = setTimeout(refresh, 250) }
  const connect = () => {
    const es = new EventSource('/api/events')
    es.onmessage = soon
    es.onerror = () => { es.close(); note = 'Reconnecting to the hub…'; render(); setTimeout(connect, 3000) }
  }
  connect()
  setInterval(() => (pendingReload && !busy() ? location.reload() : render()), 20000)

  box.addEventListener('submit', async (ev) => {
    const f = ev.target instanceof Element ? ev.target.closest('form.t-send') : null
    if (!f) return
    ev.preventDefault()
    const t = f.querySelector('textarea')
    const text = t.value.trim()
    if (!text) return
    const to = f.getAttribute('data-to')
    const b = f.querySelector('button')
    b.disabled = true
    try {
      await post('/api/send', { to, text, kind: to === 'lead' ? 'question' : 'instruction' })
      t.value = ''
      note = `Sent to ${to}.`
      const d = f.closest('details')
      if (d) d.open = false
    } catch (e) {
      note = `Not sent: ${e.message}`
    }
    b.disabled = false
    render()
  })
}
