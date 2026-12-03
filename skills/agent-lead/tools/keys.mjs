// Task keys: a short, stable name for every checklist item, so the user, the lead and the workers can say "M0-3"
// instead of quoting the item. No side effects and no dependencies, so the checklist page and the tools share it.
//
//   M0-3     the third item of milestone M0 ("### M0. Foundation", "## Phase 2 — …" gives P2, "## 4. Billing" gives 4)
//   M0-4a    part a of item M0-4 (an inline "[ ] a. …" marker; parts without a letter are lettered in order)
//   M0-4.1   an indented sub-item under M0-4
//
// Items under a heading that is not a milestone get the heading's position among the headings that hold items.
// Keys follow plan order, so inserting an item renumbers the items after it in that milestone: add new items at the
// end of a milestone when keys are already in use.

export const MILESTONE = /^(Phase|Milestone|Stage|Sprint|M|P)\s*(\d+)\s*[.—–:-]\s*(.*)$/i

/** The short tag of a milestone heading: "M0", "P2", "S3", "4", or null when the heading is not numbered. */
export function milestoneTag(title) {
  const m = MILESTONE.exec(title)
  if (m) return `${m[1].length <= 1 ? m[1].toUpperCase() : m[1][0].toUpperCase()}${m[2]}`
  const numbered = /^(\d+)\.\s+/.exec(title)
  return numbered ? numbered[1] : null
}

const norm = (s) => s.toLowerCase().replace(/[`*]/g, '').replace(/\s+/g, ' ').trim()

/** Split an item's text at its inline part markers: { lead, parts: [{ status, text, letter }] }. */
export function itemParts(text) {
  const pieces = text.split(/\[(x|~| )\]\s*/)
  const parts = []
  for (let i = 1; i < pieces.length; i += 2) {
    const t = pieces[i + 1].trim()
    const letter = /^([a-z])[.)]\s/i.exec(t)?.[1].toLowerCase() ?? String.fromCharCode(97 + parts.length)
    parts.push({ mark: pieces[i], text: t, letter })
  }
  return { lead: pieces[0].replace(/\*\*In order:\*\*\s*$/i, '').trim(), parts }
}

/**
 * Every checklist item of a plan with its key, in plan order:
 * [{ key, text, depth, done, line, end, parts: [{ key, text, done }] }]. Text is the item's full text (continuation
 * lines joined); done is true when the item (or part) is ticked [x]; line and end are the item's first and last line
 * (0-based).
 */
export function planKeys(planText) {
  const out = []
  let tag = null
  let fallback = 0
  let pendingHeading = false
  let n = 0
  const sub = new Map()
  let last = null
  let parent = null
  const rows = planText.split('\n')
  for (let at = 0; at < rows.length; at++) {
    const line = rows[at].replace(/\s+$/, '')
    const h = /^(#{2,3})\s+(.*)$/.exec(line)
    if (h) {
      last = null
      const t = milestoneTag(h[2])
      // A "##" heading starts a new unit; a "###" heading only when it names a milestone ("### M1. …").
      if (t && (h[1] === '##' || MILESTONE.test(h[2]))) {
        tag = t
        pendingHeading = false
        n = 0
      } else if (h[1] === '##') {
        tag = null
        pendingHeading = true
        n = 0
      }
      continue
    }
    const it = /^(\s*)- \[(x|~| )\]\s+(.*)$/.exec(line)
    if (it) {
      if (pendingHeading) {
        fallback++
        tag = String(fallback)
        pendingHeading = false
      }
      if (!tag) {
        fallback++
        tag = String(fallback)
      }
      const depth = Math.floor(it[1].length / 2)
      let key
      if (depth === 0 || !parent) {
        n++
        key = `${tag}-${n}`
        parent = key
        sub.set(key, 0)
      } else {
        sub.set(parent, sub.get(parent) + 1)
        key = `${parent}.${sub.get(parent)}`
      }
      last = { key, text: it[3], depth, done: it[2] === 'x', parts: [], line: at, end: at }
      out.push(last)
      continue
    }
    if (last && /^\s{2,}\S/.test(line)) {
      last.text += ' ' + line.trim()
      last.end = at
      continue
    }
    last = null
  }
  for (const item of out) item.parts = itemParts(item.text).parts.map((p) => ({ key: item.key + p.letter, text: p.text, done: p.mark === 'x' }))
  return out
}

/**
 * The key a brief's "Item:" text points at: a part's key when the text names a part ("a. schema, …"), else the
 * item's. Null when nothing in the plan contains the text.
 */
export function keyFor(keys, itemText) {
  const want = norm(itemText)
  if (!want) return null
  for (const i of keys) for (const p of i.parts) if (norm(p.text).includes(want)) return p.key
  return keys.find((i) => norm(i.text).includes(want))?.key ?? null
}

/** The milestone tag of a key: "M1" for "M1-3a". */
export const tagOf = (key) => key.replace(/-[^-]*$/, '')

/**
 * Whether a key names finished work: an item or part that is ticked, or a whole milestone ("M1") whose items are all
 * ticked. Unknown keys count as not done, so a typo in a brief's "Needs:" line keeps the task waiting.
 */
export function keyDone(keys, key) {
  const k = key.trim()
  if (!k.includes('-')) {
    const mine = keys.filter((i) => tagOf(i.key) === k)
    return mine.length > 0 && mine.every((i) => i.done)
  }
  for (const i of keys) {
    if (i.key === k) return i.done
    const part = i.parts.find((p) => p.key === k)
    if (part) return part.done || i.done
  }
  return false
}

/** The plan marker for a status name: "done" → "x", "partial" → "~", "todo" → " ". */
export const MARKS = { done: 'x', partial: '~', todo: ' ' }

/**
 * The plan text with the marker of one item or part (found by its key) set to mark ("x", "~" or " "); null when the
 * key is not in the plan. A part's marker is the n-th inline marker after the item's own, on any of its lines.
 */
export function setStatus(planText, key, mark) {
  if (!['x', '~', ' '].includes(mark)) throw new Error(`setStatus: mark must be "x", "~" or " ", not ${JSON.stringify(mark)}`)
  const lines = planText.split('\n')
  for (const item of planKeys(planText)) {
    if (item.key === key) {
      lines[item.line] = lines[item.line].replace(/^(\s*- )\[(x|~| )\]/, `$1[${mark}]`)
      return lines.join('\n')
    }
    const n = item.parts.findIndex((p) => p.key === key)
    if (n < 0) continue
    let seen = -1
    for (let i = item.line; i <= item.end; i++) {
      const start = i === item.line ? lines[i].indexOf(']') + 1 : 0
      let hit = false
      const tail = lines[i].slice(start).replace(/\[(x|~| )\]/g, (m) => {
        seen++
        if (seen !== n) return m
        hit = true
        return `[${mark}]`
      })
      if (hit) {
        lines[i] = lines[i].slice(0, start) + tail
        return lines.join('\n')
      }
    }
    return null
  }
  return null
}
