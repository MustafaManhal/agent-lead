// Minimal mail for phone.mjs's "email" provider: send with SMTP (implicit TLS, AUTH PLAIN) and read replies with IMAP
// (implicit TLS, LOGIN, UID SEARCH, UID FETCH). No dependencies; enough for Gmail with an app password and for most
// other providers that offer SMTP on 465 and IMAP on 993. `secure: false` (plain TCP) exists only for tests.
import { randomBytes } from 'node:crypto'
import net from 'node:net'
import tls from 'node:tls'

const CRLF = '\r\n'

function connect({ host, port, secure = true, timeoutMs = 20_000 }) {
  return new Promise((resolve, reject) => {
    const sock = secure ? tls.connect({ host, port, servername: host }) : net.connect({ host, port })
    sock.setTimeout(timeoutMs, () => sock.destroy(new Error(`${host}:${port} timed out`)))
    sock.once(secure ? 'secureConnect' : 'connect', () => resolve(sock))
    sock.once('error', reject)
  })
}

/** Reads from a socket as bytes; `until(buf)` returns how many bytes complete a response, or -1 to keep reading. */
function reader(sock) {
  let buf = Buffer.alloc(0)
  let waiting = null
  let failed = null
  const check = () => {
    if (!waiting) return
    if (failed) {
      const w = waiting
      waiting = null
      return w.reject(failed)
    }
    const n = waiting.until(buf)
    if (n >= 0) {
      const out = buf.subarray(0, n)
      buf = buf.subarray(n)
      const w = waiting
      waiting = null
      w.resolve(out)
    }
  }
  sock.on('data', (d) => {
    buf = Buffer.concat([buf, d])
    check()
  })
  const fail = (e) => {
    failed = e ?? new Error('connection closed')
    check()
  }
  sock.on('error', fail)
  sock.on('close', () => fail(new Error('connection closed')))
  return (until) =>
    new Promise((resolve, reject) => {
      waiting = { until, resolve, reject }
      check()
    })
}

// ---- SMTP ------------------------------------------------------------------------------------------------------

/** "=?UTF-8?B?…?=" when the header holds anything but plain ASCII. */
export function encodeHeader(value) {
  const s = String(value).replace(/[\r\n]+/g, ' ')
  return /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s).toString('base64')}?=`
}

const wrap76 = (b64) => b64.replace(/.{1,76}/g, (l) => `${l}${CRLF}`)

const msgId = (s) => (/^<[^<>\s]+>$/.test(String(s ?? '').trim()) ? String(s).trim() : null)

/**
 * One plain-text message, UTF-8, base64 body (Arabic safe). `inReplyTo` and `references` (Message-IDs) put it in an
 * existing conversation: Gmail and Apple Mail thread on them plus the subject.
 */
export function buildMessage({ from, fromName, to, subject, text, date = new Date(), messageId, inReplyTo, references = [] }) {
  const id = messageId ?? `<${randomBytes(12).toString('hex')}@agent-lead>`
  const parent = msgId(inReplyTo)
  // A long References line is folded; the newest ids matter most, so keep the first (the root) and the last 18.
  const refs = [...new Set(references.map(msgId).filter(Boolean))]
  const keep = refs.length > 19 ? [refs[0], ...refs.slice(-18)] : refs
  const headers = [
    `From: ${fromName ? `${encodeHeader(fromName)} ` : ''}<${from}>`,
    `To: <${to}>`,
    `Subject: ${encodeHeader(subject)}`,
    `Date: ${date.toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: ${id}`,
    ...(parent ? [`In-Reply-To: ${parent}`] : []),
    ...(keep.length ? [`References: ${keep.join(`${CRLF} `)}`] : []),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
  ]
  return { id, raw: `${headers.join(CRLF)}${CRLF}${CRLF}${wrap76(Buffer.from(text).toString('base64'))}` }
}

const smtpReply = (buf) => {
  // A reply ends with a line "NNN text" (a space after the code); "NNN-text" lines continue it.
  const s = buf.toString('latin1')
  const lines = s.split(CRLF)
  let end = 0
  for (let i = 0; i < lines.length - 1; i++) {
    end += lines[i].length + 2
    if (/^\d{3} /.test(lines[i]) || /^\d{3}$/.test(lines[i])) return end
  }
  return -1
}

export async function smtpSend({ host, port = 465, secure = true, user, pass, to, subject, text, fromName, inReplyTo, references }) {
  const sock = await connect({ host, port, secure })
  const read = reader(sock)
  const expect = async (code, what) => {
    const r = (await read(smtpReply)).toString('utf8')
    if (!r.startsWith(String(code))) throw new Error(`smtp ${what}: ${r.trim().split(CRLF).pop()}`)
    return r
  }
  const cmd = async (line, code, what) => {
    sock.write(`${line}${CRLF}`)
    return expect(code, what)
  }
  try {
    await expect(220, 'greeting')
    await cmd('EHLO agent-lead', 250, 'EHLO')
    await cmd(`AUTH PLAIN ${Buffer.from(`\0${user}\0${pass}`).toString('base64')}`, 235, 'login (check the address and the app password)')
    await cmd(`MAIL FROM:<${user}>`, 250, 'MAIL FROM')
    await cmd(`RCPT TO:<${to}>`, 250, 'RCPT TO')
    await cmd('DATA', 354, 'DATA')
    const { id, raw } = buildMessage({ from: user, fromName, to, subject, text, inReplyTo, references })
    const stuffed = raw.replace(/(^|\r\n)\./g, '$1..')
    sock.write(`${stuffed}${CRLF}.${CRLF}`)
    await expect(250, 'message')
    sock.write(`QUIT${CRLF}`)
    return id
  } finally {
    setTimeout(() => sock.destroy(), 200).unref?.()
  }
}

// ---- IMAP ------------------------------------------------------------------------------------------------------

const quote = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const imapDate = (ms) => {
  const d = new Date(ms)
  return `${d.getUTCDate()}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()}`
}

/** Bytes up to and including the tagged completion line, skipping over {n} literals. */
const imapTagged = (tag) => (buf) => {
  let i = 0
  while (i < buf.length) {
    const nl = buf.indexOf('\r\n', i)
    if (nl < 0) return -1
    const line = buf.subarray(i, nl).toString('latin1')
    const lit = /\{(\d+)\}$/.exec(line)
    if (lit) {
      const next = nl + 2 + Number(lit[1])
      if (next > buf.length) return -1
      i = next
      continue
    }
    if (line.startsWith(`${tag} `)) return nl + 2
    i = nl + 2
  }
  return -1
}

/** The literal bytes of every {n} in a FETCH response, in order. */
function literals(buf) {
  const out = []
  let i = 0
  while (i < buf.length) {
    const nl = buf.indexOf('\r\n', i)
    if (nl < 0) break
    const lit = /\{(\d+)\}$/.exec(buf.subarray(i, nl).toString('latin1'))
    if (lit) {
      const start = nl + 2
      out.push(buf.subarray(start, start + Number(lit[1])))
      i = start + Number(lit[1])
    } else i = nl + 2
  }
  return out
}

function decodeWords(s) {
  return String(s ?? '').replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_, _cs, enc, data) =>
    enc.toUpperCase() === 'B' ? Buffer.from(data, 'base64').toString('utf8') : qp(data.replace(/_/g, ' ')),
  )
}

function qp(s) {
  const bytes = []
  const t = s.replace(/=\r?\n/g, '')
  for (let i = 0; i < t.length; i++) {
    if (t[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(t.slice(i + 1, i + 3))) {
      bytes.push(parseInt(t.slice(i + 1, i + 3), 16))
      i += 2
    } else bytes.push(...Buffer.from(t[i], 'utf8'))
  }
  return Buffer.from(bytes).toString('utf8')
}

function splitHeaders(raw) {
  const at = raw.indexOf('\r\n\r\n')
  const head = at < 0 ? raw : raw.slice(0, at)
  const body = at < 0 ? '' : raw.slice(at + 4)
  const headers = {}
  for (const line of head.replace(/\r\n[ \t]+/g, ' ').split('\r\n')) {
    const m = /^([^:]+):\s*(.*)$/.exec(line)
    if (m) {
      const k = m[1].toLowerCase()
      headers[k] = headers[k] ? `${headers[k]}\n${m[2]}` : m[2]
    }
  }
  return { headers, body }
}

function decodeBody(body, headers) {
  const enc = (headers['content-transfer-encoding'] ?? '').toLowerCase()
  if (enc === 'base64') return Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8')
  if (enc === 'quoted-printable') return qp(body)
  return Buffer.from(body, 'latin1').toString('utf8')
}

/** The text/plain part of a message (the first one in a multipart), decoded. */
export function plainText(raw) {
  const { headers, body } = splitHeaders(raw)
  const type = headers['content-type'] ?? 'text/plain'
  const boundary = /boundary="?([^";]+)"?/i.exec(type)?.[1]
  if (/^multipart\//i.test(type) && boundary) {
    for (const part of body.split(`--${boundary}`).slice(1)) {
      if (part.startsWith('--')) break
      const text = plainText(part.replace(/^\r\n/, ''))
      if (text != null) return text
    }
    return null
  }
  if (!/^text\/plain/i.test(type)) return null
  return decodeBody(body, headers)
}

/** The new text of a reply: everything above the quoted message ("On … wrote:", "في … كتب:", ">" lines). */
export function replyText(text) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n')
  const out = []
  for (const line of lines) {
    if (/^\s*>/.test(line)) break
    if (/^-{2,}\s*Original Message/i.test(line)) break
    out.push(line)
  }
  // Drop the "On … wrote:" / Arabic "… كتب:" line Gmail puts above the quote.
  while (out.length && (!out[out.length - 1].trim() || /(wrote|كتب)\s*:?\s*$/.test(out[out.length - 1].trim()))) out.pop()
  return out.join('\n').trim()
}

/**
 * Whether the receiving server vouches for the sender: DMARC passed (it checks the From domain), or DKIM passed with
 * a signature by the From domain. No verdict at all fails closed: mail is never taken on trust.
 */
export function authPassed(auth, fromDomain) {
  if (!fromDomain) return false
  const esc = fromDomain.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const dmarc = /\bdmarc=pass\b([^;]*)/.exec(auth)
  // DMARC checks the From domain itself; when the verdict names it (header.from=), it must be the sender's.
  if (dmarc && (!/header\.from=/.test(dmarc[1]) || new RegExp(`header\\.from=${esc}(?![\\w.-])`).test(dmarc[1]))) return true
  return new RegExp(`\\bdkim=pass\\b[^;]*header\\.(?:i=[^\\s;]*@|d=)${esc}(?![\\w.-])`).test(auth)
}

export const addressOf = (from) => (/<([^>]+)>/.exec(String(from ?? ''))?.[1] ?? String(from ?? '')).trim().toLowerCase()

/**
 * Mail from `from` in INBOX since `sinceMs` (at most `limit`, newest), as
 * { id, from, subject, text, at, authFailed, messageId, references } (references: the ids it answers, oldest first).
 * Read-only: BODY.PEEK leaves the messages unread.
 */
export async function imapReplies({ host, port = 993, secure = true, user, pass, from, sinceMs, limit = 20 }) {
  const sock = await connect({ host, port, secure })
  const read = reader(sock)
  let n = 0
  const cmd = async (line) => {
    const tag = `a${++n}`
    sock.write(`${tag} ${line}${CRLF}`)
    const buf = await read(imapTagged(tag))
    const last = buf.toString('latin1').trimEnd().split(CRLF).pop()
    if (!last.startsWith(`${tag} OK`)) throw new Error(`imap ${line.split(' ')[0]}: ${last.slice(tag.length + 1)}`)
    return buf
  }
  try {
    await read((b) => {
      const nl = b.indexOf('\r\n')
      return nl < 0 ? -1 : nl + 2
    })
    await cmd(`LOGIN ${quote(user)} ${quote(pass)}`).catch(() => {
      throw new Error('imap login failed: check the address and the app password')
    })
    await cmd('SELECT INBOX')
    const found = (await cmd(`UID SEARCH SINCE ${imapDate(sinceMs - 86_400_000)} FROM ${quote(from)}`)).toString('latin1')
    const uids = (/\* SEARCH([\d ]*)/.exec(found)?.[1] ?? '').trim().split(/\s+/).filter(Boolean).slice(-limit)
    const out = []
    for (const uid of uids) {
      const [raw] = literals(await cmd(`UID FETCH ${uid} (BODY.PEEK[])`))
      if (!raw) continue
      const msg = raw.toString('latin1')
      const { headers } = splitHeaders(msg)
      // Only the topmost Authentication-Results counts: the receiving server (the hub's own mailbox) adds it last, on
      // top. Lower ones came with the message and a forger writes whatever they like there.
      const auth = (headers['authentication-results'] ?? '').split('\n')[0].toLowerCase()
      const fromDomain = addressOf(decodeWords(headers.from)).split('@')[1] ?? ''
      out.push({
        id: `mail-${uid}`,
        from: addressOf(decodeWords(headers.from)),
        subject: decodeWords(headers.subject ?? ''),
        text: replyText(plainText(msg) ?? ''),
        at: Date.parse(headers.date ?? '') || 0,
        // A forged sender fails these; a real reply from a big provider passes dkim or dmarc.
        authFailed: !authPassed(auth, fromDomain),
        messageId: /<[^<>\s]+>/.exec(headers['message-id'] ?? '')?.[0] ?? null,
        references: [...new Set([...(headers.references ?? '').matchAll(/<[^<>\s]+>/g), ...(headers['in-reply-to'] ?? '').matchAll(/<[^<>\s]+>/g)].map((x) => x[0]))],
      })
    }
    await cmd('LOGOUT').catch(() => {})
    return out
  } finally {
    setTimeout(() => sock.destroy(), 200).unref?.()
  }
}
