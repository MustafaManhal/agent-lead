// The checklist page's board: who does which task, each task's status, and the owner's changes. plan-page.mjs uses
// boardView() to build the page, and embeds the source text of boardView and boardClient in the page, so the page
// renders the same HTML in the browser once the owner's changes load. Both functions must stay self-contained: no
// imports, nothing from outside their own body.
//
// Board data (embedded in the page as JSON, id "board-data"):
//   { v, at, next, workers: [{ name, where }], tasks: [{ key, status, parent? }], briefs: [{ brief, key, title, items,
//     worker, state, openState, round, now, started, needs, waitFor, overlap?, forWorker, prompt, template }],
//     applied: [edit ids], issues: [{ kind, text }] }
// Every open brief has a prompt to copy: for its worker, else for the suggested one (forWorker).
// Owner edits (the page's db, collection "edits"; board.mjs applies them):
//   { field: "status", key, value: "todo" | "partial" | "done", at }
//   { field: "worker", brief, key, value: "<worker>" | "", at }   ("" gives the task back to automatic assignment)
//   { field: "add-worker", value: "<name>", at }                   a new worker; the lead sets up its checkout

/** Pure functions from board data (and the owner's edits) to the view and its HTML. */
export function boardView() {
  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
  const ORDER = ['todo', 'partial', 'done']
  const LABEL = { todo: 'Not started', partial: 'In progress', done: 'Done' }
  const STATE = { ready: 'Paste this prompt', round: 'Review round · with the worker', report: 'Reported · the lead reviews it', wait: 'Waits', parked: 'Parked', done: 'Done' }
  const keyChip = (k) => (k ? `<span class="key">${esc(k)}</span>` : '')
  const tagOf = (k) => k.replace(/-[^-]*$/, '')
  const NAME = /^[A-Za-z0-9_-]{1,40}$/

  /**
   * The board as the owner sees it: the published state with the owner's edits that the lead has not applied yet.
   * Mirrors tools/prompts.mjs: a worker does its open tasks in brief order; the first one is "now" once its needs are
   * done (or it has started); a task that cannot start yet waits.
   */
  function resolve(data, edits) {
    const tasks = new Map(data.tasks.map((t) => [t.key, t]))
    const applied = new Set(data.applied || [])
    // Workers the owner added on the page join the menus at once; the lead sets up their checkouts at the next sync.
    const known = data.workers.map((w) => w.name)
    const added = []
    for (const e of edits || []) {
      if (!e || typeof e.id !== 'string' || applied.has(e.id) || e.field !== 'add-worker') continue
      if (typeof e.value !== 'string' || !NAME.test(e.value) || known.includes(e.value)) continue
      const a = added.find((x) => x.target === e.value)
      if (a) a.ids.push(e.id)
      else added.push({ id: `add-worker:${e.value}`, field: 'add-worker', target: e.value, value: e.value, ids: [e.id], at: Number(e.at) || 0, from: null })
    }
    const names = [...known, ...added.map((a) => a.target)]
    const briefIds = new Set(data.briefs.map((b) => b.brief))
    // The newest edit per task status and per brief worker; every edit's id is kept for Undo.
    const latest = new Map()
    for (const e of edits || []) {
      if (!e || typeof e.id !== 'string' || applied.has(e.id)) continue
      let target = null
      if (e.field === 'status' && tasks.has(e.key) && ORDER.includes(e.value)) target = e.key
      else if (e.field === 'worker' && briefIds.has(e.brief) && (e.value === '' || names.includes(e.value))) target = e.brief
      if (target == null) continue
      const id = `${e.field}:${target}`
      const at = Number(e.at) || 0
      const p = latest.get(id) || { id, field: e.field, target, ids: [], value: null, at: -Infinity }
      p.ids.push(e.id)
      if (at >= p.at) {
        p.value = e.value
        p.at = at
      }
      latest.set(id, p)
    }
    const status = new Map(data.tasks.map((t) => [t.key, t.status]))
    const pending = [...added]
    for (const p of latest.values()) {
      if (p.field !== 'status' || status.get(p.target) === p.value) continue
      pending.push({ ...p, key: p.target, from: status.get(p.target) })
      status.set(p.target, p.value)
    }
    const changed = new Set(pending.map((p) => p.target))
    const doneKey = (k) => {
      const t = tasks.get(k)
      if (t) return status.get(k) === 'done' || (t.parent != null && status.get(t.parent) === 'done')
      if (k.includes('-')) return false
      const mine = data.tasks.filter((x) => x.parent == null && tagOf(x.key) === k)
      return mine.length > 0 && mine.every((x) => status.get(x.key) === 'done')
    }
    const briefs = data.briefs.map((b) => {
      const w = latest.get(`worker:${b.brief}`)
      const worker = w ? w.value || null : b.worker
      const workerPending = Boolean(w) && worker !== b.worker
      if (workerPending) pending.push({ ...w, key: b.key, from: b.worker })
      const parent = b.key && tasks.has(b.key) ? tasks.get(b.key).parent : null
      const touched = b.key != null && (changed.has(b.key) || (parent != null && changed.has(parent)))
      return { ...b, base: b, worker, workerPending, done: touched ? doneKey(b.key) : b.state === 'done' }
    })
    const workerNames = [...new Set([...names, ...briefs.map((b) => b.worker).filter(Boolean)])].sort()
    const where = (w) => (data.workers.find((x) => x.name === w) || {}).where || `Work only in your own checkout (${w}).`
    const open = briefs.filter((b) => !b.done)
    const load = (w) => open.filter((x) => x.worker === w).length
    // Who a prompt names when the task has no worker: the worker whose task shares its files, else the least busy.
    const suggest = (b) => (b.overlap && workerNames.includes(b.overlap.worker) ? b.overlap.worker : [...workerNames].sort((x, y) => load(x) - load(y) || x.localeCompare(y))[0] || 'worker-1')
    for (const b of briefs) {
      const base = b.base
      b.waitFor = null
      if (b.done) {
        b.state = 'done'
        b.now = false
        b.prompt = null
        b.forWorker = null
        continue
      }
      const mine = b.worker ? open.filter((x) => x.worker === b.worker) : []
      const unmet = (b.needs || []).filter((k) => !doneKey(k))
      b.now = b.worker != null && mine[0] === b && (unmet.length === 0 || Boolean(b.started))
      b.state = b.openState || 'ready'
      if (!b.worker || (!b.now && b.state === 'ready')) {
        b.state = 'wait'
        b.waitFor = b.worker && mine[0] !== b ? `after ${mine[0].key || mine[0].brief} (${b.worker})` : b.worker ? `needs ${unmet.join(', ')}` : b.workerPending ? 'the lead picks a worker at the next sync' : 'a free worker'
        // The published reason is more precise (milestone, files) while nothing about this task changed.
        if (b.worker === base.worker && base.state === 'wait' && base.waitFor && !b.workerPending) b.waitFor = base.waitFor
      }
      // Every open task has its prompt ready to copy, for its worker or the suggested one.
      b.forWorker = b.worker || suggest(b)
      const fill = (t, w) => t.split('{{worker}}').join(w).split('{{where}}').join(where(w))
      b.prompt = base.prompt && (base.forWorker || base.worker) === b.forWorker ? base.prompt : b.template ? fill(b.template, b.forWorker) : base.prompt || null
    }
    pending.sort((a, b) => a.at - b.at)
    return { status, changed, pending, briefs, workerNames, added: added.map((a) => a.target), issues: data.issues || [], next: data.next }
  }

  /** A task's status: a menu for the owner, else a chip (a dot for a part). */
  function statusHtml(o) {
    const cls = `${o.status}${o.pending ? ' pending' : ''}`
    if (o.editable && o.key) {
      return `<select class="${o.part ? 'dot-sel' : 'chip-sel'} ${cls}" data-field="status" data-key="${esc(o.key)}" data-ctl="status:${esc(o.key)}" aria-label="Status of ${esc(o.key)}">${ORDER.map((s) => `<option value="${s}"${s === o.status ? ' selected' : ''}>${LABEL[s]}</option>`).join('')}</select>`
    }
    if (o.part) return `<i class="dot ${cls}" title="${LABEL[o.status]}"></i>`
    return `<span class="chip ${cls}">${o.next && !o.pending ? 'Next' : LABEL[o.status]}</span>`
  }

  /** Who does a brief: a menu for the owner while the task is open, else a label. */
  function workerHtml(b, o) {
    if (o.editable && b.state !== 'done') {
      const list = o.names || []
      const options = [['', 'Automatic'], ...list.map((n) => [n, n])]
      if (b.worker && !list.includes(b.worker)) options.push([b.worker, b.worker])
      return `<select class="wsel${b.workerPending ? ' pending' : ''}" data-field="worker" data-brief="${esc(b.brief)}" data-key="${esc(b.key || '')}" data-ctl="worker:${esc(b.brief)}:${esc(o.at)}" aria-label="Worker for ${esc(b.key || b.brief)}">${options.map(([v, l]) => `<option value="${esc(v)}"${(b.worker || '') === v ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select>`
    }
    return `<span class="wk${b.workerPending ? ' pending' : ''}">${esc(b.worker || 'not assigned')}</span>`
  }

  /** One brief: key, worker, state, the brief's file, and the prompt to paste with its Copy button. */
  function briefHtml(b, o) {
    const label = `${STATE[b.state]}${b.round > 1 && b.state !== 'wait' ? ` · round ${b.round}` : ''}${b.state === 'wait' && b.waitFor ? ` · ${esc(b.waitFor)}` : ''}`
    const who = !b.worker && b.forWorker ? `<span class="for">· prompt for ${esc(b.forWorker)}${o.editable ? ' (copying gives it the task)' : ''}</span>` : ''
    const copy = b.prompt ? `<button type="button" class="copy" data-brief="${esc(b.brief)}">Copy prompt</button>` : ''
    const fold = b.prompt ? `<details class="pdet" data-id="p-${esc(o.at)}-${esc(b.brief)}"><summary>Show prompt · <code>${esc(b.brief)}</code></summary><pre>${esc(b.prompt)}</pre></details>` : ''
    return `<div class="prompt ${b.state}"><div class="prow">${o.key === false ? '' : keyChip(b.key)}${workerHtml(b, o)}<span class="pst">${label}</span>${who}${copy}</div>${fold}</div>`
  }

  /** The briefs at one plan item: who did the finished ones, and each open one with its prompt. */
  function taskBriefsHtml(view, itemKey, o) {
    const mine = view.briefs.filter((b) => (b.items || []).includes(itemKey))
    const done = mine.filter((b) => b.state === 'done')
    const open = mine.filter((b) => b.state !== 'done')
    const by = done.length ? `<p class="by">${done.map((b) => `${keyChip(b.key)}${esc(b.worker || '')}${b.worker ? ' · ' : ''}<code>${esc(b.brief)}</code>`).join(', ')}</p>` : ''
    return by + open.map((b) => briefHtml(b, { ...o, at: 'task', key: false })).join('')
  }

  /** The Workers panel: one row per worker (its task now, Copy, what follows), the add-worker form, then what waits. */
  function panelHtml(view, o) {
    const open = view.briefs.filter((b) => b.state !== 'done' && b.state !== 'parked')
    const p = { ...o, at: 'panel', names: view.workerNames }
    // One short row per worker: its task now, where that task stands, what follows, and Copy. The worker menu and the
    // full prompt stay with the task in the plan list below, so the panel is a glance, not a form.
    const SHORT = { ready: 'In progress', round: 'Fixing review notes', report: 'Reported, the lead reviews it', wait: 'Waits' }
    const title = (b) => String(b.title || '').replace(/[\s:;,]+$/, '')
    const rows = view.workerNames.map((w) => {
      const mine = open.filter((b) => b.worker === w)
      const now = mine.find((b) => b.now) || mine[0]
      const rest = mine.filter((b) => b !== now)
      const isNew = (view.added || []).includes(w)
      const state = isNew ? 'new' : now ? (now.now ? 'working' : 'waits') : 'free'
      const meta = now
        ? [`${SHORT[now.state] || STATE[now.state]}${now.state === 'wait' && now.waitFor ? ` · ${esc(now.waitFor)}` : ''}${now.workerPending ? ' · change waits for the lead' : ''}`]
        : [isNew ? 'The lead sets up its checkout at the next sync.' : open.length ? 'Free: give it a task with a task\'s worker menu.' : 'Nothing left.']
      if (now && isNew) meta.unshift('The lead sets up its checkout at the next sync.')
      if (rest.length) meta.push(`then ${rest.map((b) => esc(b.key || b.brief)).join(', ')}`)
      const body = now ? `<p class="wtask">${keyChip(now.key)}<span class="wt">${title(now)}</span></p>` : ''
      const copy = now && now.prompt ? `<button type="button" class="copy" data-brief="${esc(now.brief)}">Copy prompt</button>` : ''
      return `<div class="wrow${now && now.now ? ' busy' : ''}"><div class="wname"><span class="wk">${esc(w)}</span><span class="pst">${state}</span></div><div class="wbody">${body}<p class="wmeta">${meta.join(' · ')}</p></div>${copy}</div>`
    })
    const loose = open.filter((b) => !b.worker)
    const add = o.editable
      ? `<form class="addw" data-ctl="add-worker"><label for="addw-name">Add a worker</label><input id="addw-name" name="name" autocomplete="off" spellcheck="false" pattern="[A-Za-z0-9_-]{1,40}" placeholder="worker-${view.workerNames.length + 1}" aria-describedby="addw-help"><button type="submit">Add</button><span id="addw-help" class="muted">Letters, digits, - and _. ${o.instant ? 'The hub makes its checkout and port now.' : 'The lead makes its checkout and port at the next sync.'}</span></form>`
      : ''
    const waiting = loose.length
      ? `<details class="more" data-id="loose"><summary>${loose.length} task${loose.length > 1 ? 's' : ''} not assigned yet</summary>${loose.map((b) => `<div class="loose"><p class="pitem">${keyChip(b.key)}${b.title}</p>${briefHtml(b, { ...p, key: false })}</div>`).join('')}</details>`
      : ''
    return `<div class="phead"><span class="eyebrow">Workers · ${view.workerNames.length} · ${open.length} open task${open.length === 1 ? '' : 's'}</span></div><div class="wlist">${rows.join('')}</div>${waiting}${add}`
  }

  /** What needs the owner's eye: the lead's issues (file overlaps, idle workers, reports) as one short list. */
  function issuesHtml(view) {
    const list = view.issues || []
    if (!list.length) return ''
    return `<span class="eyebrow">Needs attention</span><ul>${list.map((i) => `<li class="${esc(i.kind)}">${esc(i.text)}</li>`).join('')}</ul>`
  }

  /** The owner's changes the lead has not applied yet, each with Undo; a short how-to when there are none. */
  function pendingHtml(view, o) {
    const n = view.pending.length
    const row = (c) => {
      const what =
        c.field === 'status'
          ? `status: ${esc(LABEL[c.from])} → <b>${esc(LABEL[c.value])}</b>`
          : c.field === 'add-worker'
            ? `new worker <b>${esc(c.value)}</b>`
            : `worker: ${esc(c.from || 'automatic')} → <b>${esc(c.value || 'automatic')}</b>`
      const undo = o.editable ? ` <button type="button" class="undo" data-undo="${esc(c.id)}" aria-label="Undo the ${esc(c.field)} change of ${esc(c.key || c.target)}">Undo</button>` : ''
      return `<li>${c.field === 'add-worker' ? '' : keyChip(c.key || c.target)}${what}${undo}</li>`
    }
    const head = n
      ? `<p><b>${n} change${n > 1 ? 's' : ''} for the lead.</b> The lead applies ${n > 1 ? 'them' : 'it'} at the next sync (or tell the lead "board changed"). Progress numbers update then.</p><ul>${view.pending.map(row).join('')}</ul>`
      : o.editable
        ? o.instant
          ? `<p class="muted">Set a task's status or its worker with the menus, or add a worker. Changes apply at once: a worker picked for a task with a brief gets its prompt now.</p>`
          : `<p class="muted">Set a task's status or its worker with the menus, or add a worker. The lead applies your changes at the next sync.</p>`
        : ''
    return head + (o.note ? `<p class="note">${esc(o.note)}</p>` : '')
  }

  return { esc, resolve, statusHtml, briefHtml, taskBriefsHtml, panelHtml, issuesHtml, pendingHtml }
}

/** The page side: loads the owner's edits from the page's db, re-renders the board, saves new edits. */
export function boardClient(V) {
  const el = document.getElementById('board-data')
  if (!el) return
  const data = JSON.parse(el.textContent)
  let edits = []
  let editable = false
  let note = ''
  let loadNote = ''
  let db = null
  let view = V.resolve(data, edits)

  function render() {
    view = V.resolve(data, edits)
    const active = document.activeElement
    const ctl = active && active.getAttribute ? active.getAttribute('data-ctl') : null
    const opened = new Set([...document.querySelectorAll('details[data-id]')].filter((d) => d.open).map((d) => d.getAttribute('data-id')))
    const o = { editable, names: view.workerNames, instant: Boolean(window.__agentLeadDb) }
    for (const slot of document.querySelectorAll('[data-status-of]')) {
      const k = slot.getAttribute('data-status-of')
      const st = view.status.get(k)
      if (!st) continue
      const pending = view.changed.has(k)
      slot.innerHTML = V.statusHtml({ key: k, status: st, next: k === data.next, pending, editable, part: slot.classList.contains('part') })
      const li = slot.closest('li')
      if (li) {
        li.classList.remove('done', 'partial', 'todo')
        li.classList.add(st)
        li.classList.toggle('pending', pending)
      }
    }
    for (const slot of document.querySelectorAll('[data-briefs-of]')) slot.innerHTML = V.taskBriefsHtml(view, slot.getAttribute('data-briefs-of'), o)
    const panel = document.getElementById('workers')
    if (panel) panel.innerHTML = V.panelHtml(view, o)
    const att = document.getElementById('attention')
    if (att) {
      att.innerHTML = V.issuesHtml(view)
      att.hidden = att.innerHTML === ''
    }
    const bar = document.getElementById('pending')
    if (bar) {
      bar.innerHTML = V.pendingHtml(view, { editable, instant: o.instant, note: [note, loadNote].filter(Boolean).join(' ') })
      bar.hidden = bar.innerHTML === ''
      bar.classList.toggle('has', view.pending.length > 0)
    }
    for (const d of document.querySelectorAll('details[data-id]')) if (opened.has(d.getAttribute('data-id'))) d.open = true
    if (ctl) for (const c of document.querySelectorAll('[data-ctl]')) if (c.getAttribute('data-ctl') === ctl) { c.focus(); break }
  }

  // Copy a worker prompt, with a fallback for pages where the clipboard API is not allowed. Copying the prompt of a
  // task that has no worker gives the task to the worker the prompt names, so the lead's plan matches what was sent.
  async function copy(button) {
    const pre = button.closest('.prompt') && button.closest('.prompt').querySelector('pre')
    if (!pre) return
    const b = view.briefs.find((x) => x.brief === button.getAttribute('data-brief'))
    let ok = false
    try { await navigator.clipboard.writeText(pre.textContent); ok = true } catch (e) {}
    if (!ok) {
      const t = document.createElement('textarea')
      t.value = pre.textContent
      document.body.appendChild(t)
      t.select()
      try { ok = document.execCommand('copy') } catch (e) {}
      t.remove()
    }
    button.textContent = ok ? 'Copied' : 'Open "Show prompt" and select it'
    setTimeout(() => { button.textContent = 'Copy prompt' }, 1600)
    if (ok && b && !b.worker && b.forWorker && db && editable) {
      note = ''
      try { await db.collection('edits').add({ field: 'worker', brief: b.brief, key: b.key || '', value: b.forWorker, at: Date.now() }) } catch (e) { note = problem(e); render() }
    }
  }
  const problem = (e) => {
    const code = e && e.code
    if (['not_granted', 'revoked', 'capability_disabled', 'capability_removed'].includes(code)) {
      editable = false
      return 'This view cannot save changes.'
    }
    if (code === 'quota_exceeded') return 'The board is full: ask the lead to sync, then try again.'
    if (code === 'resource_exhausted') return 'Too many changes at once: wait a moment, then try again.'
    return 'The change was not saved: try again in a moment.'
  }
  async function undo(button) {
    const p = view.pending.find((x) => x.id === button.getAttribute('data-undo'))
    if (!p || !db) return
    button.disabled = true
    note = ''
    try { for (const id of p.ids) await db.doc('edits/' + id).delete() } catch (e) { note = problem(e) }
    render()
  }
  document.addEventListener('click', (ev) => {
    const t = ev.target instanceof Element ? ev.target : null
    if (!t) return
    const c = t.closest('button.copy')
    if (c) return void copy(c)
    const u = t.closest('button[data-undo]')
    if (u) undo(u)
  })
  document.addEventListener('submit', async (ev) => {
    const f = ev.target instanceof Element ? ev.target.closest('form.addw') : null
    if (!f) return
    ev.preventDefault()
    const input = f.querySelector('input')
    const value = (input.value || input.placeholder || '').trim()
    note = ''
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(value)) note = 'A worker name is letters, digits, - and _ (up to 40).'
    else if (view.workerNames.includes(value)) note = `There is already a worker called ${value}.`
    if (note || !db) return void render()
    try {
      await db.collection('edits').add({ field: 'add-worker', value, at: Date.now() })
      input.value = ''
    } catch (e) { note = problem(e); render() }
  })
  document.addEventListener('change', async (ev) => {
    const s = ev.target instanceof Element ? ev.target.closest('select[data-field]') : null
    if (!s || !db) return
    const field = s.getAttribute('data-field')
    const body = { field, value: s.value, at: Date.now() }
    if (s.getAttribute('data-key')) body.key = s.getAttribute('data-key')
    if (field === 'worker') body.brief = s.getAttribute('data-brief')
    note = ''
    try { await db.collection('edits').add(body) } catch (e) { note = problem(e); render() }
  })

  const use = (name) => {
    try {
      return window.claude && typeof window.claude.use === 'function' ? Promise.resolve(window.claude.use(name)).catch(() => null) : Promise.resolve(null)
    } catch (e) {
      return Promise.resolve(null)
    }
  }
  ;(async () => {
    // Served by the hub (team-view.mjs), edits go straight to the hub instead of the page's db.
    db = window.__agentLeadDb || (await use('db'))
    if (!db) return
    const user = await use('user')
    let can = null
    if (user) try { can = await user.can('data.write') } catch (e) {}
    editable = can !== false
    render()
    let timer = setTimeout(() => {
      timer = null
      loadNote = 'Saved changes could not load yet: this shows the last published plan.'
      render()
    }, 10000)
    const stop = () => { if (timer) clearTimeout(timer); timer = null }
    db.collection('edits').onSnapshot(
      (snap) => {
        edits = snap.docs.map((d) => Object.assign({}, d.data() || {}, { id: d.id }))
        if (!snap.metadata.fromCache) {
          stop()
          loadNote = ''
        }
        render()
      },
      () => {
        stop()
        editable = false
        loadNote = 'Saved changes are not available right now: this shows the last published plan.'
        render()
      },
    )
  })()
}
