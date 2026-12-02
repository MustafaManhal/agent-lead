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
 * [{ key, text, depth, parts: [{ key, text }] }]. Text is the item's full text (continuation lines joined).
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
  for (const raw of planText.split('\n')) {
    const line = raw.replace(/\s+$/, '')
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
      last = { key, text: it[3], depth, parts: [] }
      out.push(last)
      continue
    }
    if (last && /^\s{2,}\S/.test(line)) {
      last.text += ' ' + line.trim()
      continue
    }
    last = null
  }
  for (const item of out) item.parts = itemParts(item.text).parts.map((p) => ({ key: item.key + p.letter, text: p.text }))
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
