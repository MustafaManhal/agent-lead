// verify, map, worker, intake, handoff and the launcher's retry: temporary git repos and a fake worker CLI only.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const repo = fileURLToPath(new URL('..', import.meta.url))
const skill = join(repo, 'skills/agent-lead')
const tool = (name) => join(skill, 'tools', `${name}.mjs`)
const PLAN = `# Demo plan\n\n## Milestones\n\n### M1. Basics\n- [x] Scaffold. \`{easy}\`\n- [ ] Settings screen (#3). \`{hard}\`\n`
// The page's HTML without its scripts (the embedded board code repeats the markup it renders).
const visible = (html) => html.replace(/<script[\s\S]*?<\/script>/g, '')
const boardData = (html) => JSON.parse(/<script type="application\/json" id="board-data">([\s\S]*?)<\/script>/.exec(html)[1])

async function run(cmd, args, opts = {}) {
  try {
    const r = await exec(cmd, args, opts)
    return { code: 0, out: r.stdout + r.stderr }
  } catch (e) {
    return { code: e.code ?? 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` }
  }
}

async function project(t, testScript = `node -e "console.log('Tests: 2 passed, 2 total')"`) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'agent-lead-tools-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const git = (...a) => exec('git', a, { cwd: dir })
  await git('init', '-q', '-b', 'main')
  await git('config', 'user.email', 'test@example.com')
  await git('config', 'user.name', 'Test')
  for (const d of ['docs', 'src', 'tests', '.agent-lead/briefs']) await mkdir(join(dir, d), { recursive: true })
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: testScript, dev: 'vite' }, dependencies: { a: '1.0.0' } }))
  await writeFile(join(dir, 'docs/06-implementation-plan.md'), PLAN)
  await writeFile(join(dir, 'src/settings.ts'), 'export const settings = { theme: "light" }\nexport function applyTheme() {}\n')
  await writeFile(join(dir, '.agent-lead/status.md'), '# Status log\n- 2026-01-01: set up. Next: settings.\n')
  await writeFile(join(dir, '.gitignore'), '.agent-lead/briefs/\n.agent-lead/checklist.html\n.agent-lead/handoff.md\n')
  await git('add', '-A')
  await git('commit', '-q', '-m', 'init')
  const brief = join(dir, '.agent-lead/briefs/01-settings.md')
  await writeFile(brief, '# Task 01\n\n## Goal\nSettings.\n\n## Files\n- `src/settings/`\n- `src/settings.ts`\n\n## Report\nWrite it.\n')
  const report = (extra = '') => writeFile(join(dir, '.agent-lead/briefs/01-settings.report.md'), `# Report\n## Built\nx\n## Check output\nOK\n## Left or unsure\nnothing${extra}\n`)
  return { dir, git, brief, report, node: (name, ...args) => run(process.execPath, [tool(name), ...args], { cwd: dir }) }
}

test('verify passes clean work and fails scope, dependency, secret and missing-report problems', async (t) => {
  const p = await project(t)
  await writeFile(join(p.dir, 'src/settings.ts'), 'export const settings = { theme: "dark" }\n')
  const noReport = await p.node('verify', p.brief)
  assert.equal(noReport.code, 1)
  assert.match(noReport.out, /FAIL no report/)
  await p.report()
  const ok = await p.node('verify', p.brief)
  assert.equal(ok.code, 0, ok.out)
  assert.match(ok.out, /PASS 1 changed file\(s\), all inside the brief's files/)
  assert.match(ok.out, /PASS OK tests 2 passed/)
  await writeFile(join(p.dir, 'src/other.ts'), 'export const key = "sk_live_abcdefghijklmnop1234"\ndocument.body.innerHTML = key\n')
  await writeFile(join(p.dir, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'node -e "0"' }, dependencies: { a: '1.0.0', b: '2.0.0' } }))
  await writeFile(join(p.dir, 'docs/06-implementation-plan.md'), PLAN + '- [x] sneaky\n')
  const bad = await p.node('verify', p.brief, '--no-check')
  assert.equal(bad.code, 1)
  assert.match(bad.out, /FAIL outside the brief's files: .*src\/other\.ts/)
  assert.match(bad.out, /FAIL dependencies changed: package\.json/)
  assert.match(bad.out, /FAIL worker touched protected files: docs\/06-implementation-plan\.md/)
  assert.match(bad.out, /FAIL something that looks like a secret/)
  assert.match(bad.out, /WARN added code uses raw HTML injection/)
})

test('verify --tests-only records tests and later fails when the build round edits them', async (t) => {
  const p = await project(t)
  await p.report()
  await writeFile(join(p.dir, 'tests/settings.test.ts'), 'test("theme", () => {})\n')
  await writeFile(join(p.dir, 'src/settings.ts'), 'export const settings = 1\n')
  const mixed = await p.node('verify', p.brief, '--tests-only')
  assert.equal(mixed.code, 1)
  assert.match(mixed.out, /tests-first round changed non-test files: src\/settings\.ts/)
  await p.git('checkout', '--', 'src/settings.ts')
  const first = await p.node('verify', p.brief, '--tests-only')
  assert.equal(first.code, 0, first.out)
  assert.ok(existsSync(join(p.dir, '.agent-lead/briefs/01-settings.tests.json')))
  await writeFile(join(p.dir, 'src/settings.ts'), 'export const settings = { theme: "dark" }\n')
  const built = await p.node('verify', join(p.dir, '.agent-lead/briefs/01-settings-2.md').replace('-2.md', '.md'))
  assert.equal(built.code, 0, built.out)
  assert.match(built.out, /PASS 1 approved test file\(s\) unchanged/)
  await writeFile(join(p.dir, 'tests/settings.test.ts'), 'test("theme", () => { /* weakened */ })\n')
  const cheated = await p.node('verify', p.brief)
  assert.equal(cheated.code, 1)
  assert.match(cheated.out, /FAIL approved tests were changed or removed: tests\/settings\.test\.ts/)
})

test('map lists source files with their exports, and ship keeps it and the handoff current', async (t) => {
  const p = await project(t)
  const m = await p.node('map')
  assert.equal(m.code, 0, m.out)
  const map = await readFile(join(p.dir, '.agent-lead/repo-map.md'), 'utf8')
  assert.match(map, /`settings\.ts` \(3\): settings, applyTheme/)
  assert.match(map, /check `tests`/)
  await writeFile(join(p.dir, 'src/export.ts'), 'export const toCsv = () => ""\n')
  const s = await p.node('ship', 'Settings screen', 'feat: settings')
  assert.equal(s.code, 0, s.out)
  const files = (await p.git('show', '--name-only', '--format=', 'HEAD')).stdout
  assert.match(files, /\.agent-lead\/repo-map\.md/)
  assert.doesNotMatch(files, /handoff\.md/)
  assert.match(await readFile(join(p.dir, '.agent-lead/repo-map.md'), 'utf8'), /`export\.ts` \(2\): toCsv/)
  const h = await readFile(join(p.dir, '.agent-lead/handoff.md'), 'utf8')
  assert.match(h, /feat: settings/)
  assert.match(h, /Every plan item is done/)
  assert.match(h, /2026-01-01: set up/)
  assert.match(h, /`01-settings\.md`: no report yet/)
})

test('worker add gives each worker a worktree, branch and port; list, here, limit and remove work', async (t) => {
  const p = await project(t)
  await writeFile(join(p.dir, '.agent-lead/config.json'), JSON.stringify({ maxWorkers: 2, workerSetup: 'echo port=$AGENT_LEAD_PORT > .port' })) // a cap only when the config sets one
  const a = await p.node('worker', 'add', 'alpha')
  assert.equal(a.code, 0, a.out)
  assert.match(a.out, /worker alpha: .*-alpha on agent-lead\/alpha, port 4100/)
  const b = await p.node('worker', 'add', 'beta')
  assert.match(b.out, /port 4101\n.*setup ok/, b.out)
  t.after(() => rm(`${p.dir}-alpha`, { recursive: true, force: true }))
  t.after(() => rm(`${p.dir}-beta`, { recursive: true, force: true }))
  assert.equal((await readFile(`${p.dir}-beta/.port`, 'utf8')).trim(), 'port=4101')
  const third = await p.node('worker', 'add', 'gamma')
  assert.equal(third.code, 1)
  assert.match(third.out, /maxWorkers 2/)
  const here = await run(process.execPath, [tool('worker'), 'here'], { cwd: `${p.dir}-beta` })
  assert.equal(here.out.trim(), 'beta 4101')
  assert.equal((await p.node('worker', 'here')).code, 1)
  const list = await p.node('worker', 'list')
  assert.match(list.out, /alpha .*port 4100  1 uncommitted file\(s\)  no run yet/)
  assert.match(list.out, /beta .*1 uncommitted file\(s\)/)
  const kept = await p.node('worker', 'remove', 'beta')
  assert.equal(kept.code, 1)
  assert.match(kept.out, /uncommitted work/)
  await rm(`${p.dir}-alpha/.port`)
  const gone = await p.node('worker', 'remove', 'alpha')
  assert.equal(gone.code, 0, gone.out)
  assert.ok(!existsSync(`${p.dir}-alpha`))
})

test('intake appends new issues once, with size tags', async (t) => {
  const p = await project(t)
  const issues = join(p.dir, 'issues.json')
  await writeFile(issues, JSON.stringify([{ number: 3, title: 'Settings screen', labels: [] }, { number: 7, title: 'Fix   typo in footer', labels: [{ name: 'easy' }] }, { number: 9, title: 'Offline sync', labels: [] }]))
  const dry = await p.node('intake', '--from', issues, '--dry')
  assert.match(dry.out, /- \[ \] Fix typo in footer \(#7\) `\{easy\}`/)
  assert.doesNotMatch(dry.out, /#3/)
  const r = await p.node('intake', '--from', issues)
  assert.equal(r.code, 0, r.out)
  const plan = await readFile(join(p.dir, 'docs/06-implementation-plan.md'), 'utf8')
  assert.match(plan, /### Inbox\n- \[ \] Fix typo in footer \(#7\) `\{easy\}`\n- \[ \] Offline sync \(#9\) `\{hard\}`\n$/)
  assert.match((await p.node('intake', '--from', issues)).out, /no new issues/)
})

test('agent-run sends failing checks back to the same session and uses a per-worker log and port', async (t) => {
  const p = await project(t, `node -e "process.exit(require('fs').existsSync('fixed') ? 0 : (console.error('Error: theme test failed'), 1))"`)
  const runtime = await mkdtemp(join(tmpdir(), 'agent-lead-rt-'))
  t.after(() => rm(runtime, { recursive: true, force: true }))
  for (const f of ['agent-run', 'run-agent.sh', 'worker-rules.md', 'agent-view.mjs']) await copyFile(join(skill, f), join(runtime, f))
  await copyFile(join(repo, 'hooks/parse.ts'), join(runtime, 'parse.ts'))
  await writeFile(join(runtime, 'tools-path'), join(skill, 'tools') + '\n')
  const add = await p.node('worker', 'add', 'w1')
  assert.equal(add.code, 0, add.out)
  const wt = `${p.dir}-w1`
  t.after(() => rm(wt, { recursive: true, force: true }))
  const bin = join(runtime, 'bin')
  await mkdir(bin)
  const calls = join(runtime, 'calls.txt')
  // The fake worker "fixes" the project only when it is resumed with the failing output.
  await writeFile(join(bin, 'claude'), `#!/usr/bin/env bash\necho "port=$AGENT_LEAD_PORT resume=$([[ "$*" == *--resume* ]] && echo yes || echo no) fail=$([[ "$*" == *"theme test failed"* ]] && echo seen || echo none)" >> "${calls}"\n[[ "$*" == *--resume* ]] && touch fixed\necho '{"type":"system","subtype":"init","session_id":"s-9","claude_code_version":"x"}'\necho '{"type":"result","duration_ms":1000,"session_id":"s-9","usage":{"input_tokens":10,"output_tokens":5}}'\n`)
  await chmod(join(bin, 'claude'), 0o755)
  const brief = join(runtime, 'brief.md')
  await writeFile(brief, '# Task 01\n')
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, AGENT_LEAD_LOG: join(runtime, 'live.log') }
  const r = await run('bash', [join(runtime, 'agent-run'), 'claude', brief, '--cd', wt], { env })
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /RETRY checks failing; sent back to the same session \(2 left\)/)
  assert.match(r.out, /CHECKS OK tests/)
  assert.deepEqual((await readFile(calls, 'utf8')).trim().split('\n'), ['port=4100 resume=no fail=none', 'port=4100 resume=yes fail=seen'])
  assert.ok(existsSync(join(runtime, 'runs/w1.log')))
  assert.ok(!existsSync(join(runtime, 'live.log')))
  const all = await run(process.execPath, [join(runtime, 'agent-view.mjs'), '--log', join(runtime, 'live.log'), '--all'])
  assert.match(all.out, /^w1 {2}claude {2}done exit 0/m)
  const off = await run('bash', [join(runtime, 'agent-run'), 'claude', brief, '--cd', p.dir], { env: { ...env, AGENT_LEAD_RETRIES: '0' } })
  assert.match(off.out, /CHECKS FAIL \(no retries left\)/)
})

test('prompts follow each brief from ready to reported to round to done, and show on the checklist page', async (t) => {
  const p = await project(t)
  await writeFile(join(p.dir, 'docs/06-implementation-plan.md'), PLAN + '- [ ] Export to CSV. `{easy}`\n- [ ] Offline sync. `{hard}`\n')
  const briefs = join(p.dir, '.agent-lead/briefs')
  await writeFile(p.brief, '# Task 01: settings\nItem: Settings screen\nWorker: worker-1\nSize: hard.\n\n## Goal\nx\n')
  await writeFile(join(briefs, '02-export.md'), '# Task 02: export\nItem: Export to CSV\nWorker: worker-2\n')
  const miss = await p.node('prompts', '--missing')
  assert.equal(miss.code, 1)
  assert.match(miss.out, /1 open item\(s\) without a brief:\n  - M1-4 Offline sync/)
  await writeFile(join(briefs, '03-sync.md'), '# Task 03: sync\nItem: Offline sync\nWorker: worker-1\n')
  assert.equal((await p.node('prompts', '--missing')).code, 0)
  const first = await p.node('prompts')
  assert.match(first.out, /worker-1: 2 open, 0 done\n  now: M1-2 01-settings\.md — paste this prompt/)
  assert.match(first.out, /Task M1-2\. You are the worker \(worker-1\)\. Read .*\/\.agent-lead\/WORKER\.md, then do the task in .*\/briefs\/01-settings\.md\. Work only in your own checkout \(worker-1\)\. Never commit\./)
  assert.match(first.out, /queued: M1-4 03-sync\.md/)
  assert.match(first.out, /worker-2: 1 open/)
  const next = await p.node('next')
  assert.match(next.out, /Brief: \.agent-lead\/briefs\/01-settings\.md · worker-1 · ready\nTask M1-2\. You are the worker/)
  await p.report()
  assert.match((await p.node('prompts', '--worker', 'worker-1')).out, /now: M1-2 01-settings\.md — reported: the lead reviews it/)
  await writeFile(join(briefs, '01-settings-2.md'), '# Review round 2\n')
  const round = await p.node('prompts', '--worker', 'worker-1')
  assert.match(round.out, /now: M1-2 01-settings\.md \(round 2\) — paste this review round/)
  assert.match(round.out, /Read .*01-settings-2\.md \(review notes\)/)
  // A review round written into the brief itself counts as a round; a Parked section takes the brief off the board.
  const exportBrief = '# Task 02: export\nItem: Export to CSV\nWorker: worker-2\n'
  await writeFile(join(briefs, '02-export.md'), exportBrief + '\n## Review round 1 (lead)\nfix x\n')
  const inRound = (await p.node('prompts', '--worker', 'worker-2')).out
  assert.match(inRound, /M1-3 02-export\.md \(round 2\)/)
  assert.match(inRound, /Read the "Review round 1" section in .*\/02-export\.md \(review notes\)/)
  assert.match(inRound, /Add a "Round 1" section to .*02-export\.report\.md/)
  assert.doesNotMatch(inRound, /02-export-2\.md/)
  await writeFile(join(briefs, '02-export.md'), exportBrief + '\n## Parked\nlater\n')
  const parked = await p.node('prompts', '--worker', 'worker-2')
  assert.match(parked.out, /worker-2: 0 open/)
  assert.doesNotMatch(parked.out, /reported/)
  await writeFile(join(briefs, '02-export.md'), exportBrief)
  const done = await p.node('done', 'Settings screen')
  assert.match(done.out, /2 worker prompt\(s\) open/)
  const page = await readFile(join(p.dir, '.agent-lead/checklist.html'), 'utf8')
  assert.match(page, /Workers · 2 · 2 open tasks/)
  assert.equal(visible(page).match(/class="copy"/g).length, 4) // one per worker card in the panel, one per open task
  assert.match(page, /<p class="by"><span class="key">M1-2<\/span>worker-1 · <code>01-settings\.md<\/code><\/p>/)
  assert.match(page, /03-sync\.md/)
  // The board data the page embeds for the owner's menus: every task, every brief with a template for any worker.
  const board = boardData(page)
  assert.deepEqual(board.tasks.map((x) => `${x.key}:${x.status}`), ['M1-1:done', 'M1-2:done', 'M1-3:todo', 'M1-4:todo'])
  assert.deepEqual(board.briefs.map((b) => `${b.brief}:${b.state}:${b.items}`), ['01-settings.md:done:M1-2', '02-export.md:ready:M1-3', '03-sync.md:ready:M1-4'])
  assert.match(board.briefs[1].template, /^Task M1-3\. You are the worker \(\{\{worker\}\}\)\. .* \{\{where\}\} Never commit\./)
  assert.match(page, /<span class="st" data-status-of="M1-3"><span class="chip todo">/)
  // Size tags show as a label, never as the task's text or as a Details fold of their own.
  assert.match(page, /CSV\.<span class="size easy" title="Size the lead gave this task">easy<\/span><\/p>/)
  assert.doesNotMatch(visible(page), /\{easy\}|\{hard\}/)
  assert.match((await p.node('prompts')).out, /worker-1: 1 open, 1 done\n  now: M1-4 03-sync\.md/)
  await writeFile(join(p.dir, 'src/x.ts'), 'export const x = 1\n')
  assert.equal((await p.node('ship', 'Export to CSV', 'feat: export')).code, 0)
  assert.doesNotMatch((await p.git('show', '--name-only', '--format=', 'HEAD')).stdout, /prompts\.json/)
})

test('prompts hand "Worker: any" tasks to free workers by needs, milestone and files', async (t) => {
  const p = await project(t)
  const plan = '# Plan\n\n## Milestones\n\n### M1. Brand\n- [x] Scaffold.\n- [ ] Brand directions.\n- [ ] Apply the brand.\n- [ ] Base components.\n- [ ] Site layout.\n\n### M2. Site\n- [ ] Home page.\n'
  await writeFile(join(p.dir, 'docs/06-implementation-plan.md'), plan)
  await writeFile(join(p.dir, '.agent-lead/config.json'), JSON.stringify({ plan: 'docs/06-implementation-plan.md', sharedFiles: ['src/i18n/messages/'] }))
  const common = join(p.dir, '.git')
  await writeFile(join(common, 'agent-lead-workers.json'), JSON.stringify({ workers: [{ name: 'w1', path: join(p.dir, '../w1'), branch: 'w1', port: 4100 }, { name: 'w2', path: join(p.dir, '../w2'), branch: 'w2', port: 4101 }] }))
  const briefs = join(p.dir, '.agent-lead/briefs')
  await rm(p.brief)
  const brief = (n, item, needs, files) => writeFile(join(briefs, n), `# Task: ${item}\nItem: ${item}\nWorker: any\nNeeds: ${needs}\n\n## Files\n${files.map((f) => `\`${f}\``).join(', ')}\n\n## Report\nx\n`)
  await brief('01-brand.md', 'Brand directions', 'none', ['research/brand/'])
  await brief('02-apply.md', 'Apply the brand', 'M1-2', ['src/tokens.css'])
  await brief('03-components.md', 'Base components', 'none', ['src/ui/', 'src/i18n/messages/'])
  await brief('04-layout.md', 'Site layout', 'M1-1', ['src/ui/layout/', 'src/i18n/messages/en.json'])
  await brief('05-home.md', 'Home page', 'M1', ['src/home/'])
  const first = await p.node('prompts')
  assert.match(first.out, /w1: 1 open, 0 done\n  now: M1-2 01-brand\.md — paste this prompt/)
  assert.match(first.out, /Task M1-2\. You are the worker \(w1\)\. .*Work only in .*\/w1 \(dev server port 4100\)\./)
  assert.match(first.out, /w2: 1 open, 0 done\n  now: M1-4 03-components\.md — paste this prompt/)
  assert.match(first.out, /M1-3 02-apply\.md — needs M1-2/)
  assert.match(first.out, /M1-5 04-layout\.md — files overlap M1-4 \(w2\): src\/ui\/layout\//)
  assert.match(first.out, /M2-1 05-home\.md — after M1; needs M1/)
  assert.deepEqual(JSON.parse(await readFile(join(briefs, '.assign.json'), 'utf8')), { '01-brand.md': 'w1', '03-components.md': 'w2' })
  // The page shows one card per worker and one for what waits.
  const json = join(p.dir, '.agent-lead/prompts.json')
  await p.node('prompts', '--json', json)
  const data = JSON.parse(await readFile(json, 'utf8'))
  assert.deepEqual(data.workers.map((w) => w.name), ['w1', 'w2'])
  assert.match(data.workers[0].where, /^Work only in .*\/w1 \(dev server port 4100\)\.$/)
  // Every open task has a prompt to copy: a waiting one names the worker it would go to.
  const apply = data.entries.find((e) => e.key === 'M1-3')
  assert.equal(apply.state, 'wait')
  assert.equal(apply.forWorker, 'w1')
  assert.match(apply.prompt, /^Task M1-3\. You are the worker \(w1\)\. .*02-apply\.md\. Work only in .*\/w1 \(dev server port 4100\)\./)
  // A task that shares files with a task in progress goes to that task's worker, and the issues say so.
  const layout = data.entries.find((e) => e.key === 'M1-5')
  // Only the real clash is named: the shared message catalog (config "sharedFiles") never counts.
  assert.deepEqual(layout.overlap, { key: 'M1-4', brief: '03-components.md', worker: 'w2', files: ['src/ui/layout/'] })
  assert.equal(layout.forWorker, 'w2')
  assert.match(data.issues.find((i) => i.kind === 'overlap').text, /^M1-5 changes the same files as M1-4 \(w2\): src\/ui\/layout\/\. They cannot run side by side, so w2 takes it after M1-4, one at a time\.$/)
  assert.match((await p.node('prompts')).out, /issues:\n  - M1-5 changes the same files as M1-4 \(w2\): src\/ui\/layout\//)
  assert.match((await p.node('prompts', '--task', 'M1-5')).out, /^M1-5 · waits \(files overlap M1-4 \(w2\): src\/ui\/layout\/\) · prompt for w2 \(suggested\)\n\nTask M1-5\. You are the worker \(w2\)/)
  assert.match((await p.node('prompts', '--task', 'M1-5', '--worker', 'w1')).out, /You are the worker \(w1\)/)
  const page = await run('node', [join(skill, 'plan-page.mjs'), join(p.dir, 'docs/06-implementation-plan.md'), join(p.dir, 'page.html'), '--prompts', json])
  assert.equal(page.code, 0, page.out)
  const html = await readFile(join(p.dir, 'page.html'), 'utf8')
  assert.match(html, /<summary>3 tasks not assigned yet<\/summary>/)
  assert.match(html, /<section class="attention" id="attention" aria-label="Needs attention"><span class="eyebrow">Needs attention<\/span><ul><li class="overlap">M1-5 changes the same files as M1-4/)
  assert.equal(visible(html).match(/class="copy"/g).length, 2 + 5 + 3) // the two workers' tasks, every open task, and the three waiting ones in the panel list
  assert.match(html, /Waits · needs M1-2/)
  // Brand directions is ticked: w1 is free and takes the task that needed it; w2 keeps its task.
  await writeFile(join(p.dir, 'docs/06-implementation-plan.md'), plan.replace('- [ ] Brand directions.', '- [x] Brand directions.'))
  const second = await p.node('prompts')
  assert.match(second.out, /w1: 1 open, 1 done\n  now: M1-3 02-apply\.md — paste this prompt/)
  assert.match(second.out, /w2: 1 open, 0 done\n  now: M1-4 03-components\.md/)
  // A task given by hand to a busy worker waits after its current task; moving that task frees the worker.
  await p.node('prompts', '--assign', 'M1-5', 'w2')
  assert.match((await p.node('prompts', '--worker', 'w2')).out, /now: M1-4 03-components\.md — paste this prompt[\s\S]*queued: M1-5 04-layout\.md/)
  await p.node('prompts', '--assign', 'M1-4', 'w1')
  assert.match((await p.node('prompts', '--worker', 'w2')).out, /now: M1-5 04-layout\.md — paste this prompt/)
  assert.match((await p.node('prompts', '--worker', 'w1')).out, /now: M1-3 02-apply\.md[\s\S]*queued: M1-4 03-components\.md/)
  assert.equal((await p.node('prompts', '--release', 'nope')).code, 2)
})

test('board apply sets statuses and workers from the owner\'s page edits, once', async (t) => {
  const p = await project(t)
  const plan = '# Plan\n\n## Milestones\n\n### M1. Basics\n- [x] Scaffold.\n- [ ] Settings screen. **In order:** [ ] a. form\n  [ ] b. save button\n- [ ] Export to CSV.\n'
  await writeFile(join(p.dir, 'docs/06-implementation-plan.md'), plan)
  await writeFile(join(join(p.dir, '.git'), 'agent-lead-workers.json'), JSON.stringify({ workers: [{ name: 'w1', path: join(p.dir, '../w1'), branch: 'w1', port: 4100 }, { name: 'w2', path: join(p.dir, '../w2'), branch: 'w2', port: 4101 }] }))
  await writeFile(p.brief, '# Task 01: settings\nItem: Settings screen\nWorker: any\n\n## Files\n`src/settings/`\n')
  await writeFile(join(p.dir, '.agent-lead/briefs/02-export.md'), '# Task 02: export\nItem: Export to CSV\nWorker: any\n\n## Files\n`src/export/`\n')
  await p.node('prompts')
  assert.deepEqual(JSON.parse(await readFile(join(p.dir, '.agent-lead/briefs/.assign.json'), 'utf8')), { '01-settings.md': 'w1', '02-export.md': 'w2' })
  const edits = join(p.dir, 'edits')
  await mkdir(edits)
  const edit = (id, body) => writeFile(join(edits, `${id}.json`), JSON.stringify(body))
  await edit('e1', { field: 'status', key: 'M1-2b', value: 'done', at: 1 })
  await edit('e2', { field: 'status', key: 'M1-3', value: 'partial', at: 2 })
  await edit('e3', { field: 'worker', brief: '02-export.md', key: 'M1-3', value: 'w1', at: 3 })
  await edit('e4', { id: 'e4', data: { field: 'status', key: 'M9-9', value: 'done', at: 4 } })
  await edit('e5', { field: 'status', key: 'M1-2', value: 'finished', at: 5 })
  const show = await p.node('board', 'show', edits)
  assert.equal(show.code, 0, show.out)
  assert.match(show.out, /would set M1-3 worker → w1/)
  assert.equal(await readFile(join(p.dir, 'docs/06-implementation-plan.md'), 'utf8'), plan)
  const r = await p.node('board', 'apply', edits)
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /set  M1-2b status → done/)
  assert.match(r.out, /set  M1-3 status → partial/)
  assert.match(r.out, /set  M1-3 \(02-export\.md\) worker → w1/)
  assert.match(r.out, /skip M9-9 status → "done": no task with that key/)
  assert.match(r.out, /skip M1-2 status → "finished": status must be todo, partial or done/)
  assert.match(r.out, /\[\{"op":"delete","collection":"edits","doc_id":"e1"\},.*"doc_id":"e5"\}\]/)
  const after = await readFile(join(p.dir, 'docs/06-implementation-plan.md'), 'utf8')
  assert.match(after, /- \[ \] Settings screen\. \*\*In order:\*\* \[ \] a\. form\n  \[x\] b\. save button\n- \[~\] Export to CSV\./)
  assert.deepEqual(JSON.parse(await readFile(join(p.dir, '.agent-lead/briefs/.assign.json'), 'utf8')), { '01-settings.md': 'w1', '02-export.md': 'w1' })
  assert.deepEqual(JSON.parse(await readFile(join(p.dir, '.agent-lead/briefs/.board.json'), 'utf8')).applied, ['e1', 'e2', 'e3', 'e4', 'e5'])
  // The rebuilt page knows the handled edits; w2 is free and w1 does export after settings.
  const page = await readFile(join(p.dir, '.agent-lead/checklist.html'), 'utf8')
  assert.deepEqual(boardData(page).applied, ['e1', 'e2', 'e3', 'e4', 'e5'])
  assert.match((await p.node('prompts', '--worker', 'w1')).out, /now: M1-2 01-settings\.md[\s\S]*queued: M1-3 02-export\.md/)
  // Edits that were applied but not deleted yet are never applied twice; "" gives a task back to automatic.
  await writeFile(join(p.dir, 'docs/06-implementation-plan.md'), after.replace('[~] Export', '[ ] Export'))
  await edit('e6', { field: 'worker', brief: '02-export.md', key: 'M1-3', value: '', at: 6 })
  const again = await p.node('board', 'apply', edits)
  assert.match(again.out, /done M1-3 status → "partial": applied before/)
  assert.match(again.out, /set  M1-3 \(02-export\.md\) worker → automatic/)
  assert.match(await readFile(join(p.dir, 'docs/06-implementation-plan.md'), 'utf8'), /- \[ \] Export to CSV\./)
  assert.deepEqual(JSON.parse(await readFile(join(p.dir, '.agent-lead/briefs/.assign.json'), 'utf8')), { '01-settings.md': 'w1', '02-export.md': 'w2' })
  // The owner adds a worker on the page and gives it a task in the same sync: the worker is made first.
  t.after(() => rm(`${p.dir}-w3`, { recursive: true, force: true }))
  await p.git('add', '-A')
  await p.git('commit', '-qm', 'wip')
  await edit('e7', { field: 'add-worker', value: 'w3', at: 7 })
  await edit('e8', { field: 'worker', brief: '02-export.md', key: 'M1-3', value: 'w3', at: 8 })
  await edit('e9', { field: 'add-worker', value: 'bad name', at: 9 })
  assert.match((await p.node('board', 'show', edits)).out, /would add worker w3 \(worker\.mjs add/)
  const added = await p.node('board', 'apply', edits)
  assert.match(added.out, /set  add worker w3: worker w3: .*-w3 on agent-lead\/w3, port 4102/)
  assert.match(added.out, /skip add worker "bad name"/)
  assert.match(added.out, /set  M1-3 \(02-export\.md\) worker → w3/)
  assert.ok(existsSync(`${p.dir}-w3`))
  const listed = boardData(await readFile(join(p.dir, '.agent-lead/checklist.html'), 'utf8'))
  assert.deepEqual(listed.workers.map((w) => w.name), ['w1', 'w2', 'w3'])
  assert.match(listed.workers[2].where, /-w3 \(dev server port 4102\)\.$/)
})

test('the board view shows the owner\'s pending edits on top of the published state', async () => {
  const { boardView } = await import(join(skill, 'board-view.mjs'))
  const V = boardView()
  const template = 'Task {{key}}. You are the worker ({{worker}}). {{where}} Never commit.'
  const data = {
    next: 'M1-2',
    workers: [{ name: 'w1', where: 'Work only in ~/w1.' }, { name: 'w2', where: 'Work only in ~/w2.' }],
    tasks: [{ key: 'M1-1', status: 'done' }, { key: 'M1-2', status: 'todo' }, { key: 'M1-3', status: 'todo' }],
    briefs: [
      { brief: '01.md', key: 'M1-2', title: 'Settings', items: ['M1-2'], worker: 'w1', state: 'ready', openState: 'ready', round: 1, now: true, started: false, needs: [], prompt: 'P1 w1', template },
      { brief: '02.md', key: 'M1-3', title: 'Export', items: ['M1-3'], worker: null, state: 'wait', openState: 'ready', round: 1, now: false, started: false, needs: ['M1-2'], waitFor: 'needs M1-2', prompt: null, template },
    ],
    applied: ['old'],
  }
  const base = V.resolve(data, [])
  assert.equal(base.pending.length, 0)
  assert.deepEqual(base.briefs.map((b) => `${b.brief}:${b.worker}:${b.state}:${b.waitFor}`), ['01.md:w1:ready:null', '02.md:null:wait:needs M1-2'])
  assert.equal(base.briefs[0].prompt, 'P1 w1')
  const edits = [
    { id: 'old', field: 'status', key: 'M1-3', value: 'done', at: 1 },
    { id: 'a', field: 'status', key: 'M1-2', value: 'done', at: 2 },
    { id: 'b', field: 'worker', brief: '02.md', key: 'M1-3', value: 'w2', at: 3 },
    { id: 'c', field: 'worker', brief: '02.md', key: 'M1-3', value: 'w9', at: 4 },
    { id: 'd', field: 'status', key: 'M1-1', value: 'partial', at: 5 },
    { id: 'e', field: 'status', key: 'M1-1', value: 'done', at: 6 },
  ]
  const v = V.resolve(data, edits)
  assert.deepEqual(v.pending.map((x) => `${x.id}:${x.from}>${x.value}`), ['status:M1-2:todo>done', 'worker:02.md:null>w2'])
  assert.deepEqual(v.pending.find((x) => x.field === 'worker').ids, ['b'])
  assert.equal(v.status.get('M1-3'), 'todo')
  assert.equal(v.briefs[0].state, 'done')
  assert.equal(v.briefs[1].state, 'ready')
  assert.equal(v.briefs[1].prompt, 'Task {{key}}. You are the worker (w2). Work only in ~/w2. Never commit.')
  const html = V.panelHtml(v, { editable: true, names: ['w1', 'w2'] })
  assert.match(html, /<span class="wk">w2<\/span><span class="pst">working<\/span>/)
  // The panel is a glance: no worker menu there (it stays with the task); a pending change says so.
  assert.doesNotMatch(html, /class="wsel/)
  assert.match(html, /<p class="wmeta">[^<]*change waits for the lead/)
  assert.match(V.pendingHtml(v, { editable: true }), /2 changes for the lead\./)
  assert.match(V.statusHtml({ key: 'M1-2', status: 'done', pending: true, editable: true }), /<select class="chip-sel done pending" data-field="status" data-key="M1-2"/)
  assert.equal(V.statusHtml({ key: 'M1-2', status: 'todo', next: true }), '<span class="chip todo">Next</span>')
  // A waiting task has its prompt ready too, for the least busy worker; a worker added on the page shows at once.
  assert.equal(base.briefs[1].forWorker, 'w2')
  assert.equal(base.briefs[1].prompt, 'Task {{key}}. You are the worker (w2). Work only in ~/w2. Never commit.')
  assert.match(V.briefHtml(base.briefs[1], { editable: true, names: ['w1', 'w2'], at: 'task' }), /<span class="for">· prompt for w2 \(copying gives it the task\)<\/span><button type="button" class="copy" data-brief="02\.md">Copy prompt<\/button>/)
  const grown = V.resolve(data, [
    { id: 'n1', field: 'add-worker', value: 'w3', at: 1 },
    { id: 'n2', field: 'add-worker', value: 'w1', at: 2 },
    { id: 'n3', field: 'add-worker', value: 'no good', at: 3 },
    { id: 'n4', field: 'worker', brief: '02.md', key: 'M1-3', value: 'w3', at: 4 },
  ])
  assert.deepEqual(grown.workerNames, ['w1', 'w2', 'w3'])
  assert.deepEqual(grown.pending.map((x) => `${x.field}:${x.value}`), ['add-worker:w3', 'worker:w3'])
  assert.equal(grown.briefs[1].prompt, 'Task {{key}}. You are the worker (w3). Work only in your own checkout (w3). Never commit.')
  const panel = V.panelHtml(grown, { editable: true })
  assert.match(panel, /<span class="wk">w3<\/span><span class="pst">new<\/span><\/div><div class="wbody">.*The lead sets up its checkout at the next sync\./)
  assert.match(panel, /<form class="addw" data-ctl="add-worker"><label for="addw-name">Add a worker<\/label><input id="addw-name" [^>]*placeholder="worker-4"/)
  assert.match(V.pendingHtml(grown, { editable: true }), /new worker <b>w3<\/b> <button type="button" class="undo" data-undo="add-worker:w3"/)
  assert.equal(V.issuesHtml({ issues: [] }), '')
  assert.match(V.issuesHtml({ issues: [{ kind: 'idle', text: 'w2 has <nothing>' }] }), /<li class="idle">w2 has &lt;nothing&gt;<\/li>/)
})

test('task keys name every checklist item and part by milestone and position', async () => {
  const { planKeys, keyFor, milestoneTag } = await import(join(skill, 'tools/keys.mjs'))
  const plan = [
    '# Plan', '', '## 3. Milestones', '', '### M0. Foundation',
    '- [x] Scaffold the repo.', '- [ ] Data layer: schema and seed. **In order:** [x] a. schema, migration [ ] b. seed data',
    '  continued on a second line', '    - [ ] Sub step under data layer', '- [ ] Deploy spike.',
    '', '### M1. Brand', '- [ ] Brand directions.', '', '## Phase 2 — Launch', '- [ ] Go live.',
    '', '## Backlog', '- [ ] Someday item.',
  ].join('\n')
  const keys = planKeys(plan)
  assert.deepEqual(keys.map((k) => k.key), ['M0-1', 'M0-2', 'M0-2.1', 'M0-3', 'M1-1', 'P2-1', '1-1'])
  assert.deepEqual(keys[1].parts.map((p) => p.key), ['M0-2a', 'M0-2b'])
  assert.match(keys[1].text, /continued on a second line$/)
  assert.equal(keyFor(keys, 'b. seed data'), 'M0-2b')
  assert.equal(keyFor(keys, 'Deploy spike'), 'M0-3')
  assert.equal(keyFor(keys, 'not in the plan'), null)
  assert.equal(milestoneTag('Sprint 4: polish'), 'S4')
  assert.equal(milestoneTag('Notes'), null)
})

test('setStatus changes one item or part marker and nothing else', async () => {
  const { setStatus } = await import(join(skill, 'tools/keys.mjs'))
  const plan = ['### M0. Foundation', '- [x] Scaffold.', '- [ ] Data layer. **In order:** [x] a. schema [ ] b. seed', '  [ ] c. backups on a second line', '- [~] Deploy.'].join('\n')
  assert.match(setStatus(plan, 'M0-1', ' '), /^- \[ \] Scaffold\.$/m)
  assert.match(setStatus(plan, 'M0-2b', 'x'), /\[x\] a\. schema \[x\] b\. seed/)
  assert.match(setStatus(plan, 'M0-2c', '~'), /^  \[~\] c\. backups/m)
  assert.match(setStatus(plan, 'M0-2', 'x'), /^- \[x\] Data layer\. \*\*In order:\*\* \[x\] a\. schema \[ \] b\. seed$/m)
  assert.equal(setStatus(plan, 'M0-3', 'x').split('\n').filter((l, i) => l !== plan.split('\n')[i]).length, 1)
  assert.equal(setStatus(plan, 'M9-1', 'x'), null)
  assert.throws(() => setStatus(plan, 'M0-1', 'y'), /mark must be/)
})

test('the checklist page and the prompts show task keys', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'keys-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'plan.md'), PLAN)
  const r = await run('node', [join(skill, 'plan-page.mjs'), join(dir, 'plan.md'), join(dir, 'plan.html')])
  assert.equal(r.code, 0, r.out)
  assert.equal(JSON.parse(r.out).nextKey, 'M1-2')
  const html = await readFile(join(dir, 'plan.html'), 'utf8')
  assert.match(html, /<li class="item done" id="M1-1">/)
  assert.match(html, /<span class="key">M1-2<\/span>Settings screen/)
})
