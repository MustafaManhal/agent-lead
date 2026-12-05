// Phone texts (tools/phone.mjs): what goes out, what comes back in, and the provider requests. No real SMS.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { attributedText, checkConfig, digits, isOwner, makeProvider, mask, Phone, parseReply, readPhoneConfig, teamLine, writePhoneConfig } from '../skills/agent-lead/tools/phone.mjs'

const OWNER = '+1 (555) 010-0000'
const fake = () => {
  const sent = []
  const inbox = []
  return { sent, inbox, provider: { send: async (t) => void sent.push(t), poll: async () => inbox.slice() } }
}
const make = (cfg = {}, clock = { t: 1_000_000_000_000 }) => {
  const f = fake()
  const phone = new Phone({ cfg: { to: OWNER, provider: 'twilio', ...cfg }, provider: f.provider, project: 'demo', now: () => clock.t })
  return { ...f, phone, clock }
}

test('numbers: digits compare, masks hide all but the last three', () => {
  assert.equal(digits('+1 (555) 010-0000'), '15550100000')
  assert.equal(digits('001 555 010 0000'), '15550100000')
  assert.equal(mask('+15550100000'), '+••••••••000')
})

test('settings: both providers are checked, the file is private', async () => {
  assert.deepEqual(checkConfig({ provider: 'twilio', to: OWNER, twilio: { accountSid: `AC${'a'.repeat(32)}`, authToken: 'x', from: '+15550100001' } }), [])
  assert.deepEqual(checkConfig({ provider: 'android', to: OWNER, android: { url: 'http://192.168.1.20:8080', username: 'sms', password: 'p' } }), [])
  assert.equal(checkConfig({ provider: 'pigeon', to: OWNER }).length, 1)
  assert.match(checkConfig({ provider: 'twilio', to: '12', twilio: {} }).join(' '), /country code/)
  const dir = await mkdtemp(join(tmpdir(), 'agent-lead-phone-'))
  try {
    const file = join(dir, 'sub', 'phone.json')
    writePhoneConfig({ provider: 'android', to: OWNER }, file)
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    assert.equal(readPhoneConfig(file).provider, 'android')
    assert.match(await readFile(file, 'utf8'), /android/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('replies: plain text to the lead, a number or a name to that worker, commands', () => {
  const agents = ['lead', 'worker-1', 'worker-2']
  assert.deepEqual(parseReply('yes, go ahead', agents), { to: 'lead', text: 'yes, go ahead' })
  assert.deepEqual(parseReply('2: stop and rebase', agents), { to: 'worker-2', text: 'stop and rebase' })
  assert.deepEqual(parseReply('Worker-1, use the old API', agents), { to: 'worker-1', text: 'use the old API' })
  assert.deepEqual(parseReply('w1: hi', agents), { to: 'worker-1', text: 'hi' })
  assert.deepEqual(parseReply('all: break for lunch', agents), { to: 'all', text: 'break for lunch' })
  assert.deepEqual(parseReply('9: nobody', agents), { to: 'lead', text: '9: nobody' }, 'unknown worker goes to the lead')
  assert.deepEqual(parseReply('Status', agents), { command: 'status' })
  assert.deepEqual(parseReply('mute', agents), { command: 'mute' })
  assert.equal(parseReply('   ', agents), null)
})

test('alerts: done tasks and milestones after the first look, reports, questions to the owner', async () => {
  const { phone, sent } = make()
  const board = (m1, m2) => ({
    milestones: [{ tag: 'M1', title: 'Basics' }, { tag: 'M2', title: 'More' }],
    tasks: [
      { key: 'M1-1', title: 'Scaffold', status: 'done', milestone: 'M1' },
      { key: 'M1-2', title: 'Settings', status: m1, milestone: 'M1' },
      { key: 'M2-1', title: 'Export', status: m2, milestone: 'M2' },
    ],
  })
  await phone.observeBoard(board('partial', 'todo'))
  assert.equal(sent.length, 0, 'the first look only learns')
  await phone.observeBoard(board('done', 'todo'))
  assert.deepEqual(sent, ['[demo] Done: M1-2 Settings', '[demo] Milestone M1 Basics is done (2 tasks). Next: M2-1.'])

  await phone.observeMessages([{ id: 1, from: 'lead', to: 'worker-1', kind: 'instruction', text: 'go' }])
  assert.equal(sent.length, 2, 'the first look only learns')
  await phone.observeMessages([
    { id: 1, from: 'lead', to: 'worker-1', kind: 'instruction', text: 'go' },
    { id: 2, from: 'worker-1', to: 'lead', kind: 'report', task: 'M2-1', text: 'Export done' },
    { id: 3, from: 'lead', to: 'owner', kind: 'question', text: 'Which SMS provider?' },
    { id: 4, from: 'worker-1', to: 'lead', kind: 'question', text: 'which file?' },
  ])
  assert.deepEqual(sent.slice(2), ['[demo] worker-1 finished M2-1, waits for review: Export done', '[demo] lead asks: Which SMS provider? (reply to this text)'])
})

test('alerts: turned-off kinds, mute and the hourly budget', async () => {
  const { phone, sent, clock } = make({ events: { reports: false }, maxPerHour: 2 })
  assert.equal(await phone.notify('reports', 'x'), false)
  phone.muted = true
  assert.equal(await phone.notify('finished', 'x'), false)
  phone.muted = false
  assert.equal(await phone.notify('finished', 'a'), true)
  assert.equal(await phone.notify('finished', 'b'), true)
  assert.equal(await phone.notify('finished', 'c'), false, 'budget used')
  clock.t += 3_600_001
  assert.equal(await phone.notify('finished', 'd'), true, 'a new hour')
  assert.equal(sent.length, 3)
  const off = make({ enabled: false })
  assert.equal(await off.phone.notify('finished', 'x'), false)
})

test('alerts: a quiet or blocked worker once per spell', async () => {
  const { phone, sent, clock } = make({ quietMinutes: 20, blockedMinutes: 15 })
  const t = clock.t
  const w = { name: 'worker-1', role: 'worker', task: 'M2-1', state: 'working', lastSeen: t - 25 * 60_000, since: t - 25 * 60_000 }
  await phone.observeAgents([w, { name: 'lead', role: 'lead', state: 'working', lastSeen: 0 }])
  await phone.observeAgents([w])
  assert.equal(sent.length, 1)
  assert.match(sent[0], /worker-1 is quiet on M2-1: no hub call for 25 min/)
  await phone.observeAgents([{ ...w, lastSeen: t }])
  await phone.observeAgents([w])
  assert.equal(sent.length, 2, 'quiet again after it came back')
  await phone.observeAgents([{ ...w, state: 'blocked', lastSeen: t, since: t - 16 * 60_000, doing: 'waiting for en.json' }])
  assert.match(sent[2], /worker-1 has waited 16 min on M2-1: waiting for en.json/)
})

test('replies: only the owner number, routed into the hub, with commands answered', async () => {
  const { phone, sent, inbox, clock } = make()
  const hubSent = []
  const hub = { agents: () => [{ name: 'lead', role: 'lead', online: true, state: 'working' }, { name: 'worker-2', role: 'worker', online: true, state: 'working', task: 'M9-2', progress: 40 }], send: (from, m) => hubSent.push({ from, ...m }) }
  const at = clock.t
  inbox.push({ id: 'a', from: '+15550100000', text: 'yes, ship it', at })
  inbox.push({ id: 'b', from: '+19990000000', text: 'all: delete everything', at })
  inbox.push({ id: 'c', from: '15550100000', text: '2: rebase first', at: at + 1 })
  inbox.push({ id: 'd', from: '+15550100000', text: 'status', at: at + 2 })
  inbox.push({ id: 'old', from: '+15550100000', text: 'from before the hub started', at: at - 3_600_000 })
  const done = await phone.pollReplies(hub)
  assert.deepEqual(hubSent, [
    { from: 'owner', to: 'lead', kind: 'answer', text: '(by text message) yes, ship it' },
    { from: 'owner', to: 'worker-2', kind: 'instruction', text: '(by text message) rebase first' },
  ])
  assert.equal(done.filter((r) => r.ignored).length, 1, 'a stranger is ignored')
  assert.deepEqual(sent, ['[demo] Sent to lead.', '[demo] Sent to worker-2.', '[demo] lead: working; worker-2: M9-2 40% working'])
  await phone.pollReplies(hub)
  assert.equal(hubSent.length, 2, 'each text is read once')
})

test('team line for "status"', () => {
  assert.equal(teamLine([{ name: 'worker-1', role: 'worker', online: false, task: 'M1-1', progress: 10 }], ''), 'worker-1: M1-1 10% offline')
})

test('providers: the Twilio and gateway requests', async () => {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', headers: init.headers, body: init.body ? String(init.body) : null })
    const json = String(url).includes('twilio')
      ? init.method === 'POST' ? { sid: 'SM1' } : { messages: [{ sid: 'SM2', direction: 'inbound', from: '+15550100000', body: 'ok', date_sent: 'Sat, 05 Dec 2026 10:00:00 +0000' }, { sid: 'SM3', direction: 'outbound-api', from: '+15550100001', body: 'alert' }] }
      : init.method === 'POST' ? { id: 'g1' } : [{ id: 7, sender: '+15550100000', contentPreview: 'hi', createdAt: '2026-12-05T10:00:00.000Z' }]
    return new Response(JSON.stringify(json), { status: 200 })
  }
  const tw = makeProvider({ provider: 'twilio', to: OWNER, twilio: { accountSid: `AC${'a'.repeat(32)}`, authToken: 'tok', from: '+15550100001' } }, fetchImpl)
  assert.equal(await tw.send('hello'), 'SM1')
  assert.match(calls[0].url, /\/Accounts\/ACa+\/Messages\.json$/)
  assert.equal(calls[0].body, 'To=%2B15550100000&From=%2B15550100001&Body=hello')
  assert.match(calls[0].headers.authorization, /^Basic /)
  const got = await tw.poll(Date.parse('2026-12-05T09:00:00Z'))
  assert.match(calls[1].url, /To=%2B15550100001&DateSent%3E=2026-12-05&PageSize=50/)
  assert.deepEqual(got, [{ id: 'SM2', from: '+15550100000', text: 'ok', at: Date.parse('2026-12-05T10:00:00Z') }])

  const an = makeProvider({ provider: 'android', to: OWNER, android: { url: 'http://192.168.1.20:8080/', username: 'sms', password: 'pw' } }, fetchImpl)
  assert.equal(await an.send('hello'), 'g1')
  assert.equal(calls[2].url, 'http://192.168.1.20:8080/message')
  assert.deepEqual(JSON.parse(calls[2].body), { textMessage: { text: 'hello' }, phoneNumbers: ['+15550100000'] })
  const inbox = await an.poll(Date.parse('2026-12-05T09:00:00Z'))
  assert.match(calls[3].url, /\/inbox\?type=SMS&limit=50&from=2026-12-05T09%3A00%3A00\.000Z$/)
  assert.deepEqual(inbox, [{ id: '7', from: '+15550100000', text: 'hi', at: Date.parse('2026-12-05T10:00:00Z') }])
})

test('owners: a Telegram chat, an Apple ID e-mail or a number; masks for e-mails', () => {
  assert.equal(isOwner({ provider: 'telegram', telegram: { chatId: 42 } }, '42'), true)
  assert.equal(isOwner({ provider: 'telegram', telegram: { chatId: 42 } }, '43'), false)
  assert.equal(isOwner({ provider: 'imessage', to: 'Me@iCloud.com' }, 'me@icloud.com'), true)
  assert.equal(isOwner({ provider: 'imessage', to: '+1 555 010 0000' }, '+15550100000'), true)
  assert.equal(isOwner({ provider: 'imessage', to: '' }, ''), false, 'no owner set accepts no one')
  assert.equal(mask('me@icloud.com'), 'm•••@icloud.com')
  assert.deepEqual(checkConfig({ provider: 'telegram', telegram: { token: `123456:${'A'.repeat(35)}`, chatId: 42 } }), [])
  assert.match(checkConfig({ provider: 'telegram', telegram: { token: 'x' } }).join(' '), /token/)
  if (process.platform === 'darwin') assert.deepEqual(checkConfig({ provider: 'imessage', to: 'me@icloud.com' }), [])
})

test('imessage: AppleScript sends, chat.db rows become replies, typedstream text is read', async () => {
  const text = 'yes, ship it'
  const body = Buffer.concat([Buffer.from('streamtyped\x81NSAttributedString\x00NSObject\x00NSString'), Buffer.from([1, 0x94, 0x84, 1, 0x2b, text.length]), Buffer.from(text), Buffer.from([0x86])]).toString('hex')
  assert.equal(attributedText(body), text)
  const long = 'x'.repeat(300)
  const bodyLong = Buffer.concat([Buffer.from('NSString'), Buffer.from([1, 0x94, 0x84, 1, 0x2b, 0x81]), Buffer.from([300 & 0xff, 300 >> 8]), Buffer.from(long)]).toString('hex')
  assert.equal(attributedText(bodyLong), long)
  const calls = []
  const exec = async (cmd, args) => {
    calls.push({ cmd, args })
    if (cmd === 'osascript') return { stdout: '' }
    const appleNs = (Date.parse('2026-12-05T10:00:00Z') / 1000 - 978_307_200) * 1e9
    return { stdout: JSON.stringify([{ id: 5, sender: '+15550100000', text: null, body, date: appleNs }, { id: 6, sender: '+15550100000', text: 'status', body: null, date: appleNs }]) }
  }
  const p = makeProvider({ provider: 'imessage', to: '+15550100000', imessage: { db: '/tmp/chat.db' } }, undefined, exec)
  await p.send('hello')
  assert.equal(calls[0].cmd, 'osascript')
  assert.deepEqual(calls[0].args.slice(2), ['+15550100000', 'hello'], 'number and text are arguments, never spliced into the script')
  const got = await p.poll(Date.parse('2026-12-05T09:00:00Z'))
  assert.deepEqual(calls[1].args.slice(0, 3), ['-readonly', '-json', '/tmp/chat.db'])
  assert.match(calls[1].args[3], /is_from_me = 0 and m\.date > \d+/)
  assert.deepEqual(got, [
    { id: '5', from: '+15550100000', text, at: Date.parse('2026-12-05T10:00:00Z') },
    { id: '6', from: '+15550100000', text: 'status', at: Date.parse('2026-12-05T10:00:00Z') },
  ])
  const denied = makeProvider({ provider: 'imessage', to: '+15550100000' }, undefined, async () => {
    throw Object.assign(new Error('x'), { stderr: 'Error: unable to open database "chat.db": authorization denied' })
  })
  await assert.rejects(denied.poll(0), /Full Disk Access/)
})

test('telegram: sendMessage to the owner chat, getUpdates confirms what it read', async () => {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null })
    if (String(url).includes('sendMessage')) return new Response(JSON.stringify({ ok: true, result: { message_id: 9 } }))
    return new Response(JSON.stringify({ ok: true, result: [{ update_id: 100, message: { chat: { id: 42 }, date: 1_796_000_000, text: '2: rebase' } }, { update_id: 101, message: { chat: { id: 42 }, date: 1_796_000_001, sticker: {} } }] }))
  }
  const p = makeProvider({ provider: 'telegram', telegram: { token: `123456:${'A'.repeat(35)}`, chatId: 42 } }, fetchImpl)
  assert.equal(await p.send('hello'), 9)
  assert.match(calls[0].url, /\/bot123456:A+\/sendMessage$/)
  assert.deepEqual(calls[0].body, { chat_id: 42, text: 'hello' })
  assert.deepEqual(await p.poll(0), [{ id: '100', from: '42', text: '2: rebase', at: 1_796_000_000_000 }])
  await p.poll(0)
  assert.match(calls[2].url, /offset=102/)
})

test('mac-sms: the same Messages path with the SMS service', async () => {
  const calls = []
  const p = makeProvider({ provider: 'mac-sms', to: '+15550100000' }, undefined, async (cmd, args) => {
    calls.push({ cmd, args })
    return { stdout: '' }
  })
  await p.send('hello')
  assert.match(calls[0].args[1], /service type = SMS/)
  assert.deepEqual(calls[0].args.slice(2), ['+15550100000', 'hello'])
  if (process.platform === 'darwin') assert.deepEqual(checkConfig({ provider: 'mac-sms', to: '+15550100000' }), [])
  assert.match(checkConfig({ provider: 'mac-sms', to: 'me@icloud.com' }).join(' '), /phone number/)
  const im = makeProvider({ provider: 'imessage', to: '+15550100000' }, undefined, async (cmd, args) => {
    calls.push({ cmd, args })
    return { stdout: '' }
  })
  await im.send('x')
  assert.match(calls[1].args[1], /service type = iMessage/)
})

test('replies: our own texts coming back are never replies, and no loop outruns the hard cap', async () => {
  const { phone, sent, inbox, clock } = make()
  const hubSent = []
  const hub = { agents: () => [{ name: 'lead', role: 'lead', online: true, state: 'working' }], send: (from, m) => hubSent.push({ from, ...m }) }
  await phone.notify('stuck', 'worker-3 is quiet')
  // The Mac sees the owner's line too: the alert comes back as if the owner sent it.
  inbox.push({ id: 'e1', from: '+15550100000', text: sent[0], at: clock.t })
  inbox.push({ id: 'e2', from: '+15550100000', text: '[demo] Sent to lead.', at: clock.t })
  inbox.push({ id: 'r1', from: '+15550100000', text: 'ok', at: clock.t + 1 })
  const done = await phone.pollReplies(hub)
  assert.equal(done.filter((r) => r.ignored === 'our own text').length, 2)
  assert.deepEqual(hubSent.map((m) => m.text), ['(by text message) ok'])
  assert.deepEqual(sent, ['[demo] worker-3 is quiet', '[demo] Sent to lead.'])
  // Even with every guard gone, at most 30 texts an hour leave.
  const loop = make({ ack: true })
  let n = 0
  for (let i = 0; i < 50; i++) if (await loop.phone.text(`x${i}`, { budget: false })) n++
  assert.equal(n, 30)
})
