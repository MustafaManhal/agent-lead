#!/usr/bin/env node
// Optional phone alerts and replies, so the owner can follow the team and answer the lead from the phone. Off until
// the owner runs `phone.mjs setup`; nothing here runs without that file.
//
// Four providers, the owner picks one. The first two are plain SMS (no internet needed on the phone):
//   twilio    a Twilio account and number (paid; a free trial sends only Twilio's fixed templates). Alerts go out
//             through the Messages API; replies are read by polling the same API (nothing exposed).
//   android   a spare Android phone with its own SIM running "SMS Gateway for Android" (sms-gate.app) in Local Server
//             mode on the same Wi-Fi. Alerts go out with POST /message; replies are read from GET /inbox.
//   mac-sms   free SMS from the Mac's Messages app through an iPhone that holds a SIM and has Text Message Forwarding
//             to this Mac (same Apple ID). The owner's other phone gets real SMS and replies without internet.
//             Same code path as imessage (AppleScript out, chat.db in), with the SMS service.
// The others are free and need internet on the phone (Wi-Fi or mobile data):
//   email     two mailboxes: the hub's own mailbox (Gmail with an app password, or any SMTP 465 / IMAP 993 account)
//             sends each alert to the owner's address and reads the owner's mail from its inbox (tools/mail.mjs).
//             All of it is one conversation ("[project] agent-lead"): each e-mail answers the newest one, and an
//             answer goes under the owner's message, in their thread. Every mail from the owner's address that does
//             not fail DKIM/DMARC is read and answered, whatever its subject.
//   imessage  the Mac's Messages app, signed in with a second Apple ID (not the iPhone's), sends iMessages to the
//             owner's iPhone through AppleScript; replies are read from ~/Library/Messages/chat.db with sqlite3
//             (macOS only; the app that runs the hub needs Full Disk Access, and Automation for Messages).
//   telegram  a Telegram bot the owner creates with @BotFather. Alerts go out with sendMessage; replies are read
//             with getUpdates (nothing exposed). Only the owner's own chat is accepted.
//
// The settings, with the keys, live in ~/.config/agent-lead/phone.json (mode 600), outside every repository, so they
// are never committed. AGENT_LEAD_PHONE_CONFIG points somewhere else (tests).
//
// The hub (hub.mjs) loads it when it starts and every minute after that, and then:
//   - texts the owner when a task is done in the plan, a worker reports, a whole milestone is done, a worker looks
//     stuck (no hub call for a while, or waiting for a file too long), and when anyone messages "owner" (the lead
//     asking a question). Each kind can be turned off; at most maxPerHour texts go out in an hour.
//   - reads the owner's replies (only from the owner's own number) and puts them in the hub: plain text goes to the
//     lead; "worker-2: …", "2: …" or "all: …" goes to that agent; "status" answers with the team; "mute" and
//     "unmute" pause the alerts; "help" lists this.
//
//   node <tools>/phone.mjs setup           ask for the provider, the numbers and the keys; write the file
//   node <tools>/phone.mjs test            send one test text
//   node <tools>/phone.mjs status          the settings, keys and numbers masked
//   node <tools>/phone.mjs on | off        turn the texts on or off without losing the settings
//   node <tools>/phone.mjs events finished,reports,needsYou,stuck,milestone   which alerts to send
import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { imapReplies, smtpSend } from './mail.mjs'

export const EVENTS = {
  finished: 'a task is marked done in the plan',
  reports: 'a worker reports a task (it waits for review)',
  needsYou: 'the lead (or anyone) messages you: a question, an approval, an owner task',
  stuck: 'a worker is quiet too long or waits for a file too long',
  milestone: 'every task of a milestone is done',
}
const DEFAULTS = { maxPerHour: 12, pollSeconds: 30, quietMinutes: 20, blockedMinutes: 15, ack: true }
// Every text counts toward this, answers to "status" and acks included, so no loop can run up a bill.
const HARD_MAX_PER_HOUR = 30
const SMS_MAX = 600
const EMAIL_MAX = 12_000

export function configPath() {
  return process.env.AGENT_LEAD_PHONE_CONFIG || path.join(homedir(), '.config', 'agent-lead', 'phone.json')
}

export function readPhoneConfig(file = configPath()) {
  if (!existsSync(file)) return null
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

export function writePhoneConfig(cfg, file = configPath()) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 })
  chmodSync(file, 0o600)
}

/** Only the digits, international form: "+1 (555) 010-0000" and "001 555 010 0000" are the same number. */
export function digits(n) {
  return String(n ?? '').replace(/\D/g, '').replace(/^00/, '')
}

/** "+15550100000" → "+•••••••000" for logs and the status line; an Apple ID e-mail keeps its first letter. */
export function mask(n) {
  if (String(n ?? '').includes('@')) {
    const [user, domain] = String(n).split('@')
    return `${user.slice(0, 1)}•••@${domain}`
  }
  const d = digits(n)
  return d ? `+${'•'.repeat(Math.max(0, d.length - 3))}${d.slice(-3)}` : '(none)'
}

/** Problems that stop the texts, as sentences; empty when the settings can send. */
export function checkConfig(cfg) {
  const errors = []
  if (!cfg) return ['no settings: run phone.mjs setup']
  const phoneTo = digits(cfg.to).length >= 8
  if (cfg.provider === 'telegram') {
    const t = cfg.telegram ?? {}
    if (!/^\d+:[\w-]{20,}$/.test(t.token ?? '')) errors.push('telegram.token must be the token @BotFather gave you (digits, a colon, then letters)')
    if (!/^-?\d+$/.test(String(t.chatId ?? ''))) errors.push('telegram.chatId is missing: run setup again and send /start to your bot when it asks')
    return errors
  }
  if (cfg.provider === 'email') {
    const e = cfg.email ?? {}
    const mail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/
    if (!mail.test(String(cfg.to ?? ''))) errors.push('"to" must be your own e-mail address (where the alerts go)')
    if (!mail.test(String(e.user ?? ''))) errors.push('email.user must be the hub mailbox address (it sends and reads)')
    if (!e.pass) errors.push('email.pass is missing: for Gmail, an app password (Google Account → Security → App passwords)')
    if (e.user && cfg.to && String(e.user).toLowerCase() === String(cfg.to).toLowerCase()) errors.push('use two different mailboxes: the hub mailbox and your own')
    return errors
  }
  if (cfg.provider === 'mac-sms') {
    if (!phoneTo) errors.push('"to" must be the phone number that gets the texts, with its country code')
    if (process.platform !== 'darwin') errors.push('mac-sms works only on a Mac')
    return errors
  }
  if (cfg.provider === 'imessage') {
    if (!phoneTo && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(cfg.to ?? ''))) errors.push('"to" must be your iPhone\'s number with its country code, or its Apple ID e-mail')
    if (process.platform !== 'darwin') errors.push('imessage works only on a Mac')
    return errors
  }
  if (!phoneTo) errors.push('"to" must be your phone number with its country code, for example +15550100000')
  if (cfg.provider === 'twilio') {
    const t = cfg.twilio ?? {}
    if (!/^AC[0-9a-f]{32}$/i.test(t.accountSid ?? '')) errors.push('twilio.accountSid must look like AC followed by 32 hex characters')
    if (!t.authToken) errors.push('twilio.authToken is missing')
    if (digits(t.from).length < 8) errors.push('twilio.from must be your Twilio number with its country code')
  } else if (cfg.provider === 'android') {
    const a = cfg.android ?? {}
    if (!/^https?:\/\/[^/]+/.test(a.url ?? '')) errors.push('android.url must be the gateway address, for example http://192.168.1.20:8080')
    if (!a.username || !a.password) errors.push('android.username and android.password are missing (shown in the app under Local Server)')
  } else errors.push('provider must be "email", "mac-sms", "imessage", "telegram", "twilio" or "android"')
  return errors
}

/** Whether a reply came from the owner: their Telegram chat, their Apple ID e-mail, or their phone number. */
export function isOwner(cfg, from) {
  if (cfg.provider === 'telegram') return String(from) === String(cfg.telegram?.chatId ?? '')
  if (String(cfg.to ?? '').includes('@')) return String(from ?? '').trim().toLowerCase() === String(cfg.to).trim().toLowerCase()
  const d = digits(cfg.to)
  return d.length >= 8 && digits(from) === d
}

/** The text of a Messages row whose `text` column is empty: newer macOS keeps it in `attributedBody` (typedstream). */
export function attributedText(hex) {
  if (!hex) return ''
  const buf = Buffer.from(hex, 'hex')
  const at = buf.indexOf('NSString')
  if (at < 0) return ''
  let p = at + 'NSString'.length + 5
  let len = buf[p]
  if (len === 0x81) {
    len = buf.readUInt16LE(p + 1)
    p += 3
  } else p += 1
  return buf.subarray(p, p + len).toString('utf8')
}

const APPLE_EPOCH_S = 978_307_200
const sendScript = (service) => `on run argv
  tell application "Messages"
    set theService to 1st account whose service type = ${service === 'SMS' ? 'SMS' : 'iMessage'}
    set theBuddy to participant (item 1 of argv) of theService
    send (item 2 of argv) to theBuddy
  end tell
end run`

const run = promisify(execFile)

const basic = (user, pass) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`

/** The provider behind one interface: send(text) and poll(sinceMs) → [{ id, from, text, at }]. */
export function makeProvider(cfg, fetchImpl = globalThis.fetch, exec = run) {
  const req = async (url, init) => {
    const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(15_000) })
    const raw = await res.text()
    let json = null
    try {
      json = raw ? JSON.parse(raw) : null
    } catch {}
    if (!res.ok) {
      // Twilio's free trial sends only its own fixed templates (error 572006): no custom text until the account is upgraded.
      if (json?.code === 572006) throw new Error('twilio: a trial account can only send Twilio\'s fixed templates, not your own text. Upgrade the account (add a payment method) in the Twilio Console, or use the android provider.')
      const why = json?.message ?? json?.description
      throw new Error(`${cfg.provider} answered ${res.status}${json?.code ? ` (code ${json.code})` : ''}${why ? `: ${why}` : ''}`)
    }
    return { json, headers: res.headers }
  }
  if (cfg.provider === 'twilio') {
    const t = cfg.twilio
    const base = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(t.accountSid)}`
    const auth = basic(t.accountSid, t.authToken)
    return {
      async send(text) {
        const body = new URLSearchParams({ To: `+${digits(cfg.to)}`, From: `+${digits(t.from)}`, Body: text })
        const { json } = await req(`${base}/Messages.json`, { method: 'POST', headers: { authorization: auth, 'content-type': 'application/x-www-form-urlencoded' }, body })
        return json?.sid ?? null
      },
      async poll(sinceMs) {
        // DateSent>= takes a day; the exact time filter is ours.
        const day = new Date(sinceMs).toISOString().slice(0, 10)
        const q = new URLSearchParams({ To: `+${digits(t.from)}`, 'DateSent>': day, PageSize: '50' })
        const { json } = await req(`${base}/Messages.json?${q}`, { headers: { authorization: auth } })
        return (json?.messages ?? [])
          .filter((m) => String(m.direction ?? '').startsWith('inbound'))
          .map((m) => ({ id: m.sid, from: m.from, text: m.body ?? '', at: Date.parse(m.date_sent ?? m.date_created ?? '') || 0 }))
      },
    }
  }
  if (cfg.provider === 'email') {
    const e = cfg.email
    const smtp = { host: e.smtpHost ?? 'smtp.gmail.com', port: e.smtpPort ?? 465, secure: e.secure !== false, user: e.user, pass: e.pass }
    const imap = { host: e.imapHost ?? 'imap.gmail.com', port: e.imapPort ?? 993, secure: e.secure !== false, user: e.user, pass: e.pass }
    return {
      // One conversation: every e-mail answers the newest message in the thread (ours or the owner's), so the mail
      // app shows them under each other instead of a new subject each time. `thread` is the Phone's { subject, last, refs }.
      async send(text, thread = {}) {
        const base = thread.subject || 'agent-lead'
        const footer = '\n\n\n-- \nReply to this e-mail:\n  plain text       to the lead\n  2: …             to worker-2 (any number)\n  all: …           to everyone\n  status           the team now\n  mute / unmute    pause or resume the alerts'
        return smtpSend({ ...smtp, to: cfg.to, subject: thread.last ? `Re: ${base}` : base, text: `${text}${footer}`, fromName: e.fromName ?? 'agent-lead', inReplyTo: thread.last ?? undefined, references: thread.refs ?? [] })
      },
      async poll(sinceMs) {
        return imapReplies({ ...imap, from: cfg.to, sinceMs })
      },
    }
  }
  if (cfg.provider === 'telegram') {
    const base = `https://api.telegram.org/bot${cfg.telegram.token}`
    let offset = 0
    return {
      async send(text) {
        const { json } = await req(`${base}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: cfg.telegram.chatId, text }) })
        return json?.result?.message_id ?? null
      },
      async poll() {
        // getUpdates with the next offset also confirms the earlier updates, so Telegram drops them.
        const { json } = await req(`${base}/getUpdates?${new URLSearchParams({ offset: String(offset), timeout: '0', allowed_updates: '["message"]' })}`, {})
        const list = json?.result ?? []
        for (const u of list) offset = Math.max(offset, u.update_id + 1)
        return list
          .filter((u) => u.message?.text)
          .map((u) => ({ id: String(u.update_id), from: String(u.message.chat.id), text: u.message.text, at: (u.message.date ?? 0) * 1000 }))
      },
    }
  }
  if (cfg.provider === 'imessage' || cfg.provider === 'mac-sms') {
    const sms = cfg.provider === 'mac-sms'
    const db = cfg.imessage?.db ?? path.join(homedir(), 'Library', 'Messages', 'chat.db')
    return {
      async send(text) {
        try {
          await exec('osascript', ['-e', sendScript(sms ? 'SMS' : 'iMessage'), String(cfg.to).trim(), text], { timeout: 20_000 })
        } catch (e) {
          const msg = String(e.stderr || e.message)
          if (/-1743|not allowed|Not authorized/i.test(msg)) throw new Error('imessage: macOS did not let this app control Messages. Allow it in System Settings → Privacy & Security → Automation, then try again.')
          throw new Error(sms
            ? `mac-sms: Messages could not send an SMS (${msg.trim().split('\n').pop()}). On the iPhone with the SIM: Settings → Apps → Messages → Text Message Forwarding → turn this Mac on (same Apple ID on both).`
            : `imessage: Messages could not send (${msg.trim().split('\n').pop()}). Is Messages signed in to iMessage on this Mac?`)
        }
        return null
      },
      async poll(sinceMs) {
        const sinceNs = BigInt(Math.max(0, Math.floor(sinceMs / 1000) - APPLE_EPOCH_S)) * 1_000_000_000n
        const sql = `select m.ROWID as id, h.id as sender, m.text as text, hex(m.attributedBody) as body, m.date as date from message m join handle h on m.handle_id = h.ROWID where m.is_from_me = 0 and m.date > ${sinceNs} order by m.ROWID limit 50`
        let out
        try {
          out = await exec('sqlite3', ['-readonly', '-json', db, sql], { timeout: 15_000, maxBuffer: 4_000_000 })
        } catch (e) {
          const msg = String(e.stderr || e.message)
          if (/authorization denied|unable to open|operation not permitted/i.test(msg)) throw new Error('imessage: cannot read your replies. Give the app that runs the hub (your terminal, or Claude) Full Disk Access in System Settings → Privacy & Security, then restart the hub.')
          throw new Error(`imessage: reading Messages failed: ${msg.trim().split('\n').pop()}`)
        }
        const rows = String(out.stdout ?? '').trim() ? JSON.parse(out.stdout) : []
        return rows.map((r) => {
          const d = Number(r.date) || 0
          const seconds = d > 1e12 ? d / 1e9 : d
          return { id: String(r.id), from: r.sender ?? '', text: (r.text ?? '') || attributedText(r.body), at: Math.round((seconds + APPLE_EPOCH_S) * 1000) }
        })
      },
    }
  }
  const a = cfg.android
  const base = a.url.replace(/\/+$/, '')
  const auth = basic(a.username, a.password)
  return {
    async send(text) {
      const { json } = await req(`${base}/message`, { method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' }, body: JSON.stringify({ textMessage: { text }, phoneNumbers: [`+${digits(cfg.to)}`] }) })
      return json?.id ?? null
    },
    async poll(sinceMs) {
      const q = new URLSearchParams({ type: 'SMS', limit: '50', from: new Date(sinceMs).toISOString() })
      const { json } = await req(`${base}/inbox?${q}`, { headers: { authorization: auth } })
      const list = Array.isArray(json) ? json : (json?.messages ?? [])
      return list.map((m) => ({ id: String(m.id), from: m.sender ?? m.phoneNumber ?? '', text: m.text ?? m.message ?? m.contentPreview ?? '', at: Date.parse(m.createdAt ?? m.receivedAt ?? '') || 0 }))
    },
  }
}

/** What an SMS from the owner asks for. `agents` are the hub's names, to accept "worker-2:" and "2:". */
export function parseReply(raw, agents = []) {
  const text = String(raw ?? '').trim()
  if (!text) return null
  const word = text.toLowerCase().replace(/[.!?\s]+$/, '')
  if (word === 'status' || word === '?' || word === 's') return { command: 'status' }
  if (word === 'mute' || word === 'pause') return { command: 'mute' }
  if (word === 'unmute' || word === 'resume') return { command: 'unmute' }
  if (word === 'help' || word === 'h') return { command: 'help' }
  const m = /^(lead|all|(?:worker[-\s]?|w)?\d{1,2})\s*[:,>-]\s*([\s\S]+)$/i.exec(text)
  if (m) {
    const who = m[1].toLowerCase()
    const to = who === 'lead' || who === 'all' ? who : `worker-${who.replace(/\D/g, '')}`
    if (to === 'lead' || to === 'all' || agents.includes(to)) return { to, text: m[2].trim() }
  }
  return { to: 'lead', text }
}

/** The team in one text, for "status". */
export function teamLine(agents, project) {
  const rows = agents
    .filter((a) => a.role !== 'owner')
    .map((a) => {
      const st = a.online ? a.state || 'idle' : 'offline'
      const p = typeof a.progress === 'number' && a.task ? ` ${a.progress}%` : ''
      return `${a.name}: ${a.task ? `${a.task}${p} ` : ''}${st}`
    })
  return `${project ? `[${project}] ` : ''}${rows.join('; ') || 'no agents'}`
}

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

/** The team for an e-mail: one line per agent with its task, progress, state and what it is doing. */
export function teamBlock(agents) {
  const rows = (agents ?? [])
    .filter((a) => a.role !== 'owner')
    .map((a) => {
      const st = a.online ? a.state || 'idle' : 'offline'
      const p = typeof a.progress === 'number' && a.task ? ` ${a.progress}%` : ''
      const doing = a.online && a.doing ? `\n    ${clip(String(a.doing).replace(/\s+/g, ' '), 140)}` : ''
      return `• ${a.name}: ${a.task ? `${a.task}${p}, ` : ''}${st}${doing}`
    })
  return rows.join('\n') || 'No agents.'
}

// E-mail headings per alert kind: the first line of the body says what the e-mail is about.
const TITLES = { finished: 'Task done', reports: 'Waiting for review', needsYou: 'Message for you', stuck: 'A worker needs a look', milestone: 'Milestone done' }

/** "Re: Fwd: [demo] agent-lead" → "[demo] agent-lead": the subject a thread is known by. */
export const baseSubject = (s) => String(s ?? '').replace(/^\s*((re|fwd?|aw|sv|antw|رد)\s*(\[\d+\])?\s*:\s*)+/i, '').trim()

const REFS_MAX = 30
const addRef = (refs, id) => {
  const all = [...(refs ?? []).filter((r) => r !== id), id]
  return all.length > REFS_MAX ? [all[0], ...all.slice(-(REFS_MAX - 1))] : all
}

/**
 * The hub's side: decides what to text and turns replies into hub messages. Pure apart from the provider and the
 * clock, so tests drive it with a fake provider.
 */
export class Phone {
  constructor({ cfg, provider, project = '', now = () => Date.now(), log = () => {}, thread = null, saveThread = () => {} }) {
    // E-mail: a slower poll (IMAP logs in each time).
    const byProvider = cfg.provider === 'email' ? { pollSeconds: 60 } : {}
    this.cfg = { ...DEFAULTS, ...byProvider, ...cfg, events: { ...Object.fromEntries(Object.keys(EVENTS).map((k) => [k, true])), ...(cfg.events ?? {}) } }
    this.provider = provider
    this.project = project
    this.now = now
    this.log = log
    this.sentAt = []
    this.allSentAt = []
    this.sentTexts = new Map() // text → time, to drop our own texts when they come back (a Mac that sees both lines)
    this.alerted = new Set()
    this.seen = new Set()
    this.since = now() - 60_000
    this.board = null
    this.lastSeq = null
    this.muted = Boolean(cfg.muted)
    // E-mail only: the conversation every e-mail goes into ({ subject, last: Message-ID, refs: [Message-ID] }).
    this.thread = thread?.subject ? thread : { subject: `${project ? `[${project}] ` : ''}agent-lead`, last: null, refs: [] }
    this.saveThread = saveThread
  }

  get email() {
    return this.cfg.provider === 'email'
  }

  setThread(thread) {
    this.thread = thread
    try {
      this.saveThread(thread)
    } catch (e) {
      this.log(`phone: thread not saved: ${e.message}`)
    }
  }

  allowed(event) {
    return this.cfg.enabled !== false && !this.muted && this.cfg.events[event] !== false
  }

  /** Texts the owner when this kind of alert is on and the hour's budget allows it. Returns whether it went out. */
  async notify(event, text, { title } = {}) {
    if (!this.allowed(event)) return false
    return this.text(text, { title: title ?? TITLES[event], team: true })
  }

  /**
   * Sends one text. By e-mail it is laid out: a heading (`title`), the text, then (with `team`) the team now; the
   * subject already names the project, so no "[project]" prefix and no SMS length cap.
   */
  async text(text, { budget = true, title = null, team = false } = {}) {
    const t = this.now()
    this.sentAt = this.sentAt.filter((x) => t - x < 3_600_000)
    this.allSentAt = this.allSentAt.filter((x) => t - x < 3_600_000)
    if ((budget && this.sentAt.length >= this.cfg.maxPerHour) || this.allSentAt.length >= HARD_MAX_PER_HOUR) {
      this.log(`phone: hour budget used, not sent: ${clip(text, 60)}`)
      return false
    }
    if (budget) this.sentAt.push(t)
    this.allSentAt.push(t)
    const body = this.email
      ? clip(`${title ? `${title}\n${'─'.repeat(Math.min(40, title.length))}\n\n` : ''}${text}${team && this.agents ? `\n\n\nTeam now\n────────\n${teamBlock(this.agents)}` : ''}`, EMAIL_MAX)
      : clip(`${this.project ? `[${this.project}] ` : ''}${text}`, SMS_MAX)
    this.sentTexts.set(body.trim(), t)
    for (const [k, at] of this.sentTexts) if (t - at > 86_400_000) this.sentTexts.delete(k)
    try {
      const id = await this.provider.send(body, this.thread)
      if (this.email && typeof id === 'string') this.setThread({ ...this.thread, last: id, refs: addRef(this.thread.refs, id) })
      return true
    } catch (e) {
      this.log(`phone: send failed: ${e.message}`)
      return false
    }
  }

  /** Board snapshots ({ tasks: [{ key, title, status, milestone }], milestones: [{ tag, title }] }): new done tasks and milestones. */
  async observeBoard(board) {
    if (!board?.tasks) return
    const done = new Set(board.tasks.filter((t) => t.status === 'done').map((t) => t.key))
    const mDone = new Set((board.milestones ?? []).filter((m) => {
      const ts = board.tasks.filter((t) => t.milestone === m.tag)
      return ts.length > 0 && ts.every((t) => t.status === 'done')
    }).map((m) => m.tag))
    const before = this.board
    this.board = { done, mDone }
    if (!before) return // the first look only learns what is already done
    for (const t of board.tasks) if (done.has(t.key) && !before.done.has(t.key)) await this.notify('finished', `Done: ${t.key} ${clip(t.title ?? '', 90)}`)
    for (const m of board.milestones ?? []) {
      if (!mDone.has(m.tag) || before.mDone.has(m.tag)) continue
      const n = board.tasks.filter((t) => t.milestone === m.tag).length
      const next = board.tasks.find((t) => t.status !== 'done')
      await this.notify('milestone', `Milestone ${m.tag} ${clip(m.title ?? '', 60)} is done (${n} tasks).${next ? ` Next: ${next.key}.` : ' Every task in the plan is done.'}`)
    }
  }

  /** New hub messages: questions to the owner, and worker reports. */
  async observeMessages(messages) {
    const last = messages.length ? messages[messages.length - 1].id : 0
    if (this.lastSeq == null) return void (this.lastSeq = last)
    const fresh = messages.filter((m) => m.id > this.lastSeq)
    this.lastSeq = Math.max(this.lastSeq, last)
    for (const m of fresh) {
      if (m.to === 'owner' && m.from !== 'owner') {
        if (this.email) await this.notify('needsYou', `${m.text}${m.kind === 'question' ? '\n\n(This needs your answer: reply to this e-mail.)' : ''}`, { title: m.kind === 'question' ? `${m.from} asks you` : `From ${m.from}` })
        else await this.notify('needsYou', `${m.from}${m.kind === 'question' ? ' asks' : ''}: ${clip(m.text, 400)}${m.kind === 'question' ? ' (reply to this text)' : ''}`)
      } else if (m.kind === 'report' && m.to === 'lead') {
        if (this.email) await this.notify('reports', `${m.from} finished ${m.task ?? 'a task'}. The lead reviews it next.\n\n${clip(m.text, 1500)}`, { title: `${m.from} finished ${m.task ?? 'a task'}` })
        else await this.notify('reports', `${m.from} finished ${m.task ?? 'a task'}, waits for review: ${clip(m.text, 200)}`)
      }
    }
  }

  /** Workers that look stuck: quiet too long while on a task, or waiting for a file too long. One text per spell. */
  async observeAgents(agents) {
    this.agents = agents
    const t = this.now()
    for (const a of agents) {
      if (a.role !== 'worker' || !a.task) continue
      const quietKey = `${a.name}:${a.task}:quiet`
      const lastCall = a.lastSeen ?? a.lastCall ?? null
      const quiet = (a.state === 'working' || a.state === 'blocked') && lastCall != null && t - lastCall >= this.cfg.quietMinutes * 60_000
      if (quiet && !this.alerted.has(quietKey)) {
        this.alerted.add(quietKey)
        await this.notify('stuck', `${a.name} is quiet on ${a.task}: no hub call for ${Math.round((t - lastCall) / 60_000)} min. It may be out of quota or stopped; check its window.`)
      } else if (!quiet) this.alerted.delete(quietKey)
      const blockedKey = `${a.name}:${a.task}:blocked`
      const blocked = a.state === 'blocked' && a.since != null && t - a.since >= this.cfg.blockedMinutes * 60_000
      if (blocked && !this.alerted.has(blockedKey)) {
        this.alerted.add(blockedKey)
        await this.notify('stuck', `${a.name} has waited ${Math.round((t - a.since) / 60_000)} min on ${a.task}: ${clip(a.doing ?? 'blocked', 160)}`)
      } else if (!blocked) this.alerted.delete(blockedKey)
    }
  }

  /**
   * Reads new texts from the owner's number and acts on them. `hub` gives { agents(): [...], send(from, msg) }.
   * Returns what was done, for logs and tests.
   */
  async pollReplies(hub) {
    const list = await this.provider.poll(this.since)
    const out = []
    for (const m of list.sort((x, y) => x.at - y.at)) {
      if (this.seen.has(m.id)) continue
      this.seen.add(m.id)
      if (m.at && m.at < this.since) continue
      if (!isOwner(this.cfg, m.from)) {
        out.push({ ignored: 'not the owner' })
        continue
      }
      // E-mail: nothing that fails the sender checks. Any subject counts: a new e-mail from the owner is answered too.
      if (m.authFailed) {
        out.push({ ignored: 'failed DKIM/DMARC' })
        continue
      }
      // Our own text coming back: the Mac also holds the owner's line (same Apple ID), so what we sent shows up as
      // received. Anything we sent, or anything in our "[project] " format, is never a reply. (Mail from the owner's
      // address is never ours: the hub sends from its own mailbox.)
      const body = String(m.text ?? '').trim()
      if (!this.email && (this.sentTexts.has(body) || (this.project && body.startsWith(`[${this.project}] `)))) {
        out.push({ ignored: 'our own text' })
        continue
      }
      // The answer, and every e-mail after it, goes under the owner's message: in their thread, as a reply to it.
      if (this.email && m.messageId) {
        this.setThread({ subject: baseSubject(m.subject) || this.thread.subject, last: m.messageId, refs: addRef(m.references, m.messageId) })
      }
      const agents = hub.agents()
      const r = parseReply(m.text, agents.map((a) => a.name))
      if (!r) {
        if (this.email) {
          await this.text('Got your e-mail, but found no text above the quoted part. Write your message at the top and send it again.', { budget: false })
          out.push({ empty: true })
        }
        continue
      }
      if (r.command === 'status') await this.text(this.email ? teamBlock(agents) : teamLine(agents, ''), { budget: false, title: 'Team now' })
      else if (r.command === 'help') await this.text('Reply with plain text to answer the lead. "2: text" or "worker-2: text" to a worker, "all: text" to everyone. "status" for the team, "mute" or "unmute" for the alerts.', { budget: false, title: 'How to reply' })
      else if (r.command === 'mute') {
        this.muted = true
        await this.text('Alerts paused. Text "unmute" to turn them back on.', { budget: false })
      } else if (r.command === 'unmute') {
        this.muted = false
        await this.text('Alerts on again.', { budget: false })
      } else {
        hub.send('owner', { to: r.to, kind: r.to === 'lead' ? 'answer' : 'instruction', text: `(${this.cfg.provider === 'email' ? 'by e-mail' : 'by text message'}) ${r.text}` })
        if (this.cfg.ack) {
          const who = r.to === 'all' ? 'everyone' : r.to === 'lead' ? 'the lead' : r.to
          await this.text(this.email ? `Sent to ${who}:\n\n> ${clip(r.text, 300).replace(/\n/g, '\n> ')}\n\nThe answer comes in this thread.` : `Sent to ${r.to}.`, { budget: false, title: 'Got it' })
        }
      }
      out.push(r)
    }
    // Keep the seen set small; the time filter covers what falls out of it.
    if (this.seen.size > 500) this.seen = new Set([...this.seen].slice(-200))
    const newest = list.reduce((x, m) => Math.max(x, m.at || 0), 0)
    if (newest) this.since = Math.max(this.since, newest - 120_000)
    return out
  }
}

/**
 * Wires a Phone into a running hub: reloads the settings every minute (so `phone.mjs on|off|setup` needs no restart),
 * watches the board, the messages and the agents, and polls for replies. Returns a stop function. Never throws.
 */
// The e-mail thread per project, next to the settings, so a hub restart keeps writing into the same conversation.
const threadPath = (file) => path.join(path.dirname(file), 'phone-thread.json')
function readThread(file, project) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))[project || '-'] ?? null
  } catch {
    return null
  }
}
function writeThread(file, project, thread) {
  let all = {}
  try {
    all = JSON.parse(readFileSync(file, 'utf8'))
  } catch {}
  all[project || '-'] = thread
  writeFileSync(file, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 })
}

export function attachPhone({ hub, project, computeBoard, agentView, log: rawLog = console.log, file = configPath(), fetchImpl }) {
  const threadFile = threadPath(file)
  // The same problem every tick (no permission, no network) is logged once until it changes.
  let last = ''
  const log = (line) => {
    if (line !== last) rawLog(line)
    last = line
  }
  let phone = null
  let sig = ''
  let busy = false
  const load = () => {
    try {
      const s = existsSync(file) ? String(statSync(file).mtimeMs) : ''
      if (s === sig) return
      sig = s
      const cfg = readPhoneConfig(file)
      const problems = cfg && cfg.enabled !== false ? checkConfig(cfg) : []
      if (!cfg || cfg.enabled === false || problems.length) {
        if (phone) log('phone: texts off')
        if (problems.length) log(`phone: settings not usable: ${problems.join('; ')}`)
        phone = null
        return
      }
      const keep = phone
      phone = new Phone({ cfg, provider: makeProvider(cfg, fetchImpl), project, log, thread: keep?.thread ?? readThread(threadFile, project), saveThread: (t) => writeThread(threadFile, project, t) })
      if (keep) Object.assign(phone, { board: keep.board, lastSeq: keep.lastSeq, seen: keep.seen, since: keep.since, alerted: keep.alerted, sentAt: keep.sentAt, allSentAt: keep.allSentAt, sentTexts: keep.sentTexts, muted: keep.muted })
      log(`phone: texts on (${cfg.provider}${cfg.provider === 'telegram' ? '' : `, to ${mask(cfg.to)}`})`)
    } catch (e) {
      log(`phone: ${e.message}`)
    }
  }
  const tick = async (withReplies) => {
    if (busy) return
    load()
    if (!phone) return
    busy = true
    try {
      await phone.observeMessages(hub.messages)
      await phone.observeBoard(computeBoard())
      await phone.observeAgents(agentView())
      if (withReplies) await phone.pollReplies({ agents: agentView, send: (from, m) => hub.send(from, m) })
    } catch (e) {
      log(`phone: ${e.message}`)
    }
    busy = false
  }
  load()
  let n = 0
  let soon = null
  const onChange = () => {
    clearTimeout(soon)
    soon = setTimeout(() => tick(false), 1000)
  }
  hub.listeners.add(onChange)
  // One tick every 10 s (AGENT_LEAD_PHONE_TICK_MS in tests); replies are read every pollSeconds.
  const tickMs = Number(process.env.AGENT_LEAD_PHONE_TICK_MS) || 10_000
  const timer = setInterval(() => {
    n++
    const every = Math.max(10, Number(phone?.cfg.pollSeconds) || DEFAULTS.pollSeconds) * 1000
    tick(n % Math.max(1, Math.round(every / tickMs)) === 0 || tickMs < 10_000)
  }, tickMs)
  timer.unref?.()
  return {
    get phone() {
      return phone
    },
    tick,
    stop() {
      clearInterval(timer)
      clearTimeout(soon)
      hub.listeners.delete(onChange)
    },
  }
}

// ---- The command line -----------------------------------------------------------------------------------------

async function setup() {
  // It asks for keys: only in a real terminal, never through an agent's shell (that would put them in its transcript).
  if (!process.stdin.isTTY) {
    console.error(`phone.mjs setup asks questions, so it needs a real terminal. Open Terminal (not the agent's "!" prompt) and run:\n  node ${fileURLToPath(import.meta.url)} setup`)
    process.exitCode = 1
    return
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const ask = async (q, def = '') => (await rl.question(`${q}${def ? ` [${def}]` : ''}: `)).trim() || def
  const old = readPhoneConfig() ?? {}
  console.log(`Phone texts for agent-lead. The answers are saved in ${configPath()} (only you can read it), never in a repository.
Providers:
  email     free. Two mailboxes: a hub mailbox (Gmail + app password) sends each alert to your own address and
            reads your replies. One clean e-mail per alert. Needs internet on the phone.
  mac-sms   free real SMS. This Mac's Messages app sends through an iPhone that holds a SIM and forwards texts to
            this Mac (same Apple ID). Your other phone gets SMS and replies with no internet.
  imessage  free. iMessages from this Mac's Messages app to your iPhone. Messages on the Mac must be signed in with a
            SECOND Apple ID (not your iPhone's), or your phone gets no alert. Needs internet on the phone.
  telegram  free. A Telegram bot you make with @BotFather. Any phone with Telegram. Needs internet on the phone.
  twilio    paid SMS (works with no internet on the phone). A free trial cannot send custom text: upgrade first.
  android   free SMS through a spare Android phone with its own SIM running "SMS Gateway for Android" on your Wi-Fi.`)
  const provider = (await ask('Provider (email, mac-sms, imessage, telegram, twilio or android)', old.provider ?? 'email')).toLowerCase()
  const cfg = { enabled: true, provider, events: old.events ?? Object.fromEntries(Object.keys(EVENTS).map((k) => [k, true])), maxPerHour: old.maxPerHour ?? DEFAULTS.maxPerHour }
  if (provider === 'telegram') {
    const t = old.telegram ?? {}
    console.log('In Telegram, open @BotFather, send /newbot, pick a name; it answers with a token.')
    const token = (await ask('Bot token (press Enter to keep the saved one)', '')) || t.token || ''
    let chatId = t.chatId ?? ''
    try {
      const api = (m, q = '') => fetch(`https://api.telegram.org/bot${token}/${m}${q}`).then((r) => r.json())
      const me = await api('getMe')
      if (!me.ok) throw new Error(me.description || 'token refused')
      await ask(`Now open your bot @${me.result.username} in Telegram, press Start (or send /start), then press Enter here`)
      const up = await api('getUpdates', '?timeout=0')
      const msg = (up.result ?? []).map((u) => u.message).filter(Boolean).pop()
      if (msg) chatId = String(msg.chat.id)
      else console.log('No message from you reached the bot yet; run setup again after you press Start.')
    } catch (e) {
      console.log(`Telegram did not answer: ${e.message}`)
    }
    cfg.telegram = { token, chatId }
    cfg.to = ''
  } else {
    const label = provider === 'email' ? 'Your own e-mail address (where the alerts go and you reply from)' : provider === 'mac-sms' ? 'The phone number that gets the texts (your other phone), with the country code' : provider === 'imessage' ? "Your iPhone's number with the country code, or its Apple ID e-mail" : 'Your phone number, with the country code (for example +15550100000)'
    cfg.to = await ask(label, old.to ?? '')
  }
  if (provider === 'twilio') {
    const t = old.twilio ?? {}
    cfg.twilio = {
      accountSid: await ask('Twilio Account SID (starts with AC)', t.accountSid ?? ''),
      authToken: (await ask('Twilio Auth Token (press Enter to keep the saved one)', '')) || t.authToken || '',
      from: await ask('Your Twilio phone number (the one that sends)', t.from ?? ''),
    }
  } else if (provider === 'android') {
    const a = old.android ?? {}
    cfg.android = {
      url: await ask('Gateway address shown in the app (for example http://192.168.1.20:8080)', a.url ?? ''),
      username: await ask('Local Server username', a.username ?? 'sms'),
      password: (await ask('Local Server password (press Enter to keep the saved one)', '')) || a.password || '',
    }
  } else if (provider === 'email') {
    const e = old.email ?? {}
    console.log(`The hub mailbox sends the alerts and reads your replies; it must not be your own address. For Gmail: turn on
2-Step Verification on that account, then Google Account → Security → App passwords → create one for "agent-lead".`)
    cfg.email = {
      user: await ask('Hub mailbox address', e.user ?? ''),
      pass: ((await ask('Its app password (press Enter to keep the saved one)', '')) || e.pass || '').replace(/\s+/g, ''),
      smtpHost: await ask('SMTP server (port 465)', e.smtpHost ?? 'smtp.gmail.com'),
      imapHost: await ask('IMAP server (port 993)', e.imapHost ?? 'imap.gmail.com'),
      fromName: e.fromName ?? 'agent-lead',
    }
  } else if (provider === 'mac-sms') {
    console.log(`On the iPhone with the SIM that sends: Settings → Apps → Messages → Text Message Forwarding → turn this Mac on
(that iPhone and this Mac use the same Apple ID). Two macOS permissions, asked once: Automation for Messages (a dialog
on the first test), and Full Disk Access for the app that runs the hub, so it can read your replies.`)
  } else if (provider === 'imessage') {
    console.log(`Two macOS permissions, asked once: Automation for Messages (a dialog on the first test), and Full Disk Access
for the app that runs the hub (System Settings → Privacy & Security → Full Disk Access), so it can read your replies.`)
  }
  rl.close()
  const problems = checkConfig(cfg)
  writePhoneConfig(cfg)
  if (problems.length) {
    console.log(`Saved, but not usable yet:\n- ${problems.join('\n- ')}`)
    process.exitCode = 1
    return
  }
  console.log(`Saved. Texts go to ${provider === 'telegram' ? 'your Telegram chat' : mask(cfg.to)}. Send a test: node ${fileURLToPath(import.meta.url)} test`)
}

async function main() {
  const [cmd, arg] = process.argv.slice(2)
  const cfg = readPhoneConfig()
  if (cmd === 'setup') return setup()
  if (cmd === 'status' || !cmd) {
    if (!cfg) return console.log(`Phone texts: not set up (optional). Run: node ${fileURLToPath(import.meta.url)} setup`)
    const problems = checkConfig(cfg)
    console.log(`Phone texts: ${cfg.enabled === false ? 'off' : problems.length ? 'not usable' : 'on'}; provider ${cfg.provider}; to ${cfg.provider === 'telegram' ? 'your Telegram chat' : mask(cfg.to)}`)
    const ev = { ...Object.fromEntries(Object.keys(EVENTS).map((k) => [k, true])), ...(cfg.events ?? {}) }
    for (const [k, d] of Object.entries(EVENTS)) console.log(`  ${ev[k] ? 'on ' : 'off'}  ${k.padEnd(10)} ${d}`)
    for (const p of problems) console.log(`  problem: ${p}`)
    return
  }
  if (!cfg) throw new Error('not set up: run phone.mjs setup first')
  if (cmd === 'on' || cmd === 'off') {
    writePhoneConfig({ ...cfg, enabled: cmd === 'on' })
    return console.log(`Phone texts ${cmd}. The running hub picks it up within a minute.`)
  }
  if (cmd === 'events') {
    const want = new Set(String(arg ?? '').split(',').map((s) => s.trim()).filter(Boolean))
    const unknown = [...want].filter((k) => !(k in EVENTS))
    if (unknown.length) throw new Error(`unknown alert(s): ${unknown.join(', ')}; choose from ${Object.keys(EVENTS).join(', ')}`)
    writePhoneConfig({ ...cfg, events: Object.fromEntries(Object.keys(EVENTS).map((k) => [k, want.has(k)])) })
    return console.log(`Alerts: ${[...want].join(', ') || 'none'}`)
  }
  if (cmd === 'test') {
    const problems = checkConfig(cfg)
    if (problems.length) throw new Error(problems.join('; '))
    await makeProvider(cfg).send('[agent-lead] Test message. Reply "status" to see the team (the hub must be running).')
    if (cfg.provider === 'email') {
      try {
        await makeProvider(cfg).poll(Date.now() - 86_400_000)
        console.log('The hub mailbox can be read: replies will reach the lead.')
      } catch (e) {
        console.log(e.message)
      }
    }
    if (cfg.provider === 'imessage' || cfg.provider === 'mac-sms') {
      // Reading replies needs Full Disk Access: try now, so the owner learns it before the hub needs it.
      try {
        await makeProvider(cfg).poll(Date.now() - 60_000)
      } catch (e) {
        console.log(e.message)
      }
    }
    return console.log(`Sent a test text to ${cfg.provider === 'telegram' ? 'your Telegram chat' : mask(cfg.to)}.`)
  }
  console.error('usage: phone.mjs setup | test | status | on | off | events finished,reports,needsYou,stuck,milestone')
  process.exit(2)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(String(e.message ?? e))
    process.exit(1)
  })
}
