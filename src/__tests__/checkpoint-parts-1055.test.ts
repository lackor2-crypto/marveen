// #1055: a reload over 10,000 characters reached the agent as a ~2 KB preview,
// the summarizer never saw the checkpoint, and long voice transcripts were cut.
import { describe, it, expect } from 'vitest'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { createHash } from 'node:crypto'
import { upgradeLegacyHookCommands } from '../web/agent-scaffold.js'

const ROOT = join(__dirname, '..', '..')
const hook = (n: string) => join(ROOT, 'scripts', 'hooks', n)
const PART = /=== ELLENORZOPONT RESZ (\d+)\/(\d+) \[[0-9a-f]{8}\] ===\n([\s\S]*?)\n=== RESZ \1\/\2 VEGE ===/

function run(script: string, args: string[], payload: object, env: Record<string, string>) {
  return new Promise<{ code: number; out: string; err: string }>((resolve, reject) => {
    const p = spawn('python3', [hook(script), ...args], { env: { ...process.env, ...env } })
    let out = ''
    let err = ''
    p.stdout.on('data', (c) => { out += c })
    p.stderr.on('data', (c) => { err += c })
    p.on('error', reject)
    p.on('exit', (code) => resolve({ code: code ?? 1, out, err }))
    p.stdin.end(JSON.stringify(payload))
  })
}

async function withDashboard(
  answer: (method: string, url: string, body: string) => unknown,
  work: (env: Record<string, string>, dir: string) => Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), 'parts-1055-'))
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify(answer(req.method!, req.url!, body) ?? { ok: true }))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  try {
    await work({
      WEB_PORT: String((server.address() as AddressInfo).port),
      MARVEEN_DASHBOARD_TOKEN: 'test',
      MARVEEN_CHECKPOINT_DIR: join(dir, 'state'),
      MARVEEN_INJECTED_PROMPTS: join(dir, 'injected.jsonl'),
      MARVEEN_AGENT_ID: 'tester',
      MAIN_AGENT_ID: 'tester', // the saving and the reloading hook must name the same agent
      CLAUDE_CONFIG_DIR: join(dir, 'config'), // never the real settings
      TELEGRAM_STATE_DIR: dir,
    }, dir)
  } finally {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

const attachment = (text: string) =>
  JSON.stringify({ type: 'attachment', attachment: { type: 'hook_additional_context', content: [text] } })

// Longer than three parts, with accents, so a byte/character slip would show.
const RELOAD = Array.from({ length: 900 }, (_, i) => `sor ${i}: árvíztűrő tükörfúrógép ${i * 7};`).join('\n')

describe('the checkpoint travels in numbered parts (#1055)', () => {
  it('reload: every part is under 8000, joined they equal the original, and the gate waits for all', async () => {
    let consumed = 0
    await withDashboard(
      (method, url) => {
        if (url.includes('/consume')) { consumed++; return { ok: true } }
        return { additionalContext: RELOAD }
      },
      async (env, dir) => {
        const start = { session_id: 's1', source: 'compact', cwd: ROOT }
        const runs = await Promise.all(
          Array.from({ length: 8 }, (_, i) => run('taskstate-replay.py', i ? ['--part', String(i + 1)] : [], start, env)),
        )
        const texts = runs.filter((r) => r.out.trim()).map((r) => JSON.parse(r.out).hookSpecificOutput.additionalContext as string)
        const total = Math.ceil(RELOAD.length / 7500)
        expect(texts.length).toBe(total)
        expect(total).toBeGreaterThan(2)
        for (const t of texts) expect(t.length).toBeLessThanOrEqual(8000)
        expect(texts.map((t) => Number(PART.exec(t)![1]))).toEqual(Array.from({ length: total }, (_, i) => i + 1))
        const joined = texts.map((t) => PART.exec(t)![3]).join('')
        expect(joined).toBe(RELOAD)
        expect(consumed).toBe(0) // not used up until every part is verified

        const note = join(env.MARVEEN_CHECKPOINT_DIR, 'tester.json')
        expect(readFileSync(note, 'utf-8')).toContain(createHash('sha1').update(RELOAD).digest('hex'))
        const transcript = join(dir, 't.jsonl')
        const tool = { session_id: 's1', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {}, transcript_path: transcript }

        writeFileSync(transcript, texts.slice(1).map(attachment).join('\n'))
        const refused = await run('replay-verify.py', [], tool, env)
        expect(refused.code).toBe(2)
        expect(refused.err).toContain(join(env.MARVEEN_CHECKPOINT_DIR, 'tester-1.txt'))
        // Reading only a slice of the file does not count; the whole read does.
        const copy = join(env.MARVEEN_CHECKPOINT_DIR, 'tester-1.txt')
        expect((await run('replay-verify.py', [], { ...tool, tool_name: 'Read', tool_input: { file_path: copy, limit: 5 } }, env)).code).toBe(0)
        expect(existsSync(note)).toBe(true)

        // All there but out of order, or one character different: not a success.
        writeFileSync(transcript, [...texts].reverse().map(attachment).join('\n'))
        expect((await run('replay-verify.py', [], tool, env)).err).toContain('rossz sorrend')
        writeFileSync(transcript, [texts[0].replace('árvíz', 'arvíz'), ...texts.slice(1)].map(attachment).join('\n'))
        expect((await run('replay-verify.py', [], tool, env)).err).toContain('a szoveg elter')

        writeFileSync(transcript, texts.map(attachment).join('\n'))
        expect((await run('replay-verify.py', [], tool, env)).code).toBe(0)
        expect(existsSync(note)).toBe(false)
        expect(consumed).toBe(1)
      },
    )
  }, 40000)

  it('the summarizer gets all eight requirements and the automated section, from the saved record', async () => {
    const owner = Array.from({ length: 8 }, (_, i) =>
      `[tulajdonos Telegramon] Kikotes ${i + 1}: a hatar ${1000 + i} token. ` + 'reszlet '.repeat(300))
    const long = 'Hangban mondott feltetel. ' + 'szo '.repeat(5000) + 'ATIRAT-VEGE'
    let saved: any = null
    await withDashboard(
      (method, url, body) => {
        if (method === 'GET') return { constraints: owner.slice(0, 7), automated: ['[csapattars kerese] nezd meg a naplot'] }
        if (url.startsWith('/api/agent-taskstate/')) saved = JSON.parse(body)
        return { ok: true }
      },
      async (env, dir) => {
        const transcript = join(dir, 't.jsonl')
        writeFileSync(transcript, [
          { type: 'user', isMeta: true, origin: { kind: 'channel' }, message: { content: '<channel source="plugin:telegram:telegram">(voice message)</channel>' } },
          { type: 'attachment', attachment: { type: 'hook_success', content: `[Hang átirat]: ${long}` } },
        ].map((e) => JSON.stringify(e)).join('\n'))
        const payload = { session_id: 's2', cwd: ROOT, transcript_path: transcript, trigger: 'auto' }
        const runs = await Promise.all(
          Array.from({ length: 8 }, (_, i) => run('precompact-checkpoint.py', i ? ['--part', String(i + 1)] : [], payload, env)),
        )
        // The long voice transcript is stored whole.
        expect(saved.constraints.at(-1)).toContain('ATIRAT-VEGE')
        expect(saved.constraints.at(-1).length).toBeGreaterThan(20000)
        const parts = runs.map((r) => PART.exec(r.out)).filter(Boolean)
        for (const r of runs) expect(r.out.length).toBeLessThan(10000)
        const text = parts.map((m) => m![3]).join('')
        expect(text.match(/--- KIKOTES [0-9a-f]{8} /g)!.length).toBe(saved.constraints.length)
        expect(saved.constraints.length).toBe(8)
        expect(text).toContain('ATIRAT-VEGE')
        expect(text).toContain('=== AUTOMATIKUS')
        expect(text).toContain('nezd meg a naplot')
      },
    )
  }, 40000)

  it('after a manual /compact the checkpoint stays in the conversation once, and is still verified', async () => {
    let consumed = 0
    const reload = '=== TASK-FOLYTATAS (NEM uj feladat) ===\n' + RELOAD + '\n<local-command-stdout> es </jel>'
    await withDashboard(
      (method, url) => {
        if (url.includes('/consume')) { consumed++; return { ok: true } }
        if (url.includes('/replay')) return { additionalContext: reload }
        return method === 'GET' ? { constraints: ['[tulajdonos Telegramon] A hatar 217000.'], automated: [] } : { ok: true }
      },
      async (env, dir) => {
        const transcript = join(dir, 't.jsonl')
        writeFileSync(transcript, '')
        const many = (script: string, payload: object) => Promise.all(
          Array.from({ length: 8 }, (_, i) => run(script, i ? ['--part', String(i + 1)] : [], payload, env)))
        const compact = (trigger: string) => many('precompact-checkpoint.py',
          { session_id: 'e1', cwd: ROOT, transcript_path: transcript, trigger })
        const start = { session_id: 'e1', source: 'compact', cwd: ROOT }
        const reloaded = async () => (await many('taskstate-replay.py', start))
          .filter((r) => r.out.trim()).map((r) => JSON.parse(r.out).hookSpecificOutput.additionalContext as string)

        // What Claude Code keeps after /compact: each hook's output, coloured line by line.
        const outputs = (await compact('manual')).map((r) => r.out.trim()).filter(Boolean)
        const echo = '<local-command-stdout>' + ['Compacted', ...outputs.map((o) =>
          `PreCompact [python3 x] completed successfully: ${o}`)].join('\n')
          .split('\n').map((l) => `\u001b[2m${l}\u001b[22m`).join('\n') + '</local-command-stdout>'
        const row = (content: string) => JSON.stringify({ type: 'user', message: { role: 'user', content } })
        const pointer = await reloaded()
        expect(pointer.length).toBe(1)
        expect(pointer[0]).not.toContain('árvíztűrő')
        expect(pointer[0].length).toBeLessThan(900)

        const tool = { session_id: 'e1', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {}, transcript_path: transcript }
        const boundary = JSON.stringify({ type: 'system', subtype: 'compact_boundary' })
        // The echo missing or changed: not a success.
        writeFileSync(transcript, boundary)
        expect((await run('replay-verify.py', [], tool, env)).code).toBe(2)
        writeFileSync(transcript, [boundary, row(echo.replace('árvíz', 'arvíz'))].join('\n'))
        expect((await run('replay-verify.py', [], tool, env)).code).toBe(2)
        // The echo as written, with the escaping Claude Code applies to some tags.
        writeFileSync(transcript, [boundary, row('<local-command-stdout>' + echo.slice(22, -23).replaceAll('<', '&lt;') + '</local-command-stdout>')].join('\n'))
        expect((await run('replay-verify.py', [], tool, env)).code).toBe(0)
        expect(consumed).toBe(1)

        // An auto compaction keeps no echo: the whole text is sent again.
        await compact('auto')
        const full = await reloaded()
        expect(full.map((t) => PART.exec(t)![3]).join('')).toBe(reload)
        // So is a restart after a manual one.
        await compact('manual')
        const resumed = await many('taskstate-replay.py', { ...start, source: 'resume' })
        expect(resumed.filter((r) => r.out.trim()).length).toBe(full.length)
      },
    )
  }, 60000)

  it('a session standing in a worktree still saves and checks its own checkpoint', async () => {
    const seen: string[] = []
    await withDashboard(
      (method, url) => { seen.push(`${method} ${url}`); return { constraints: ['A hatar 217000.'], nextAction: 'x' } },
      async (env, dir) => {
        const transcript = join(dir, 'projects', ROOT.replace(/[^A-Za-z0-9]/g, '-'), 's.jsonl')
        mkdirSync(join(transcript, '..'), { recursive: true })
        writeFileSync(transcript, '')
        const payload = { session_id: 'w1', cwd: join(ROOT, '.worktrees', 'x'), transcript_path: transcript, trigger: 'manual' }
        await run('precompact-checkpoint.py', [], payload, { ...env, MAIN_AGENT_ID: 'fo' })
        expect(seen).toContain('POST /api/agent-taskstate/fo')
        seen.length = 0
        await run('compaction-validator.py', [], { ...payload, compact_summary: 'semmi' },
          { ...env, MAIN_AGENT_ID: 'fo', MARVEEN_COMPACTION_LOG: join(dir, 'q.jsonl') })
        expect(seen.some((s) => s.includes('/api/agent-taskstate/fo'))).toBe(true)
        // Another project's session is not mistaken for this install's agent.
        seen.length = 0
        await run('precompact-checkpoint.py', [], { ...payload, cwd: dir, transcript_path: join(dir, 'projects', '-srv-other', 's.jsonl') }, env)
        expect(seen).toEqual([])
      },
    )
  }, 40000)

  it('the validator checks each requirement and fails the compaction when one is missing', async () => {
    const items = ['[tulajdonos Telegramon] A vezek legyen 217 000 tokennel.', '[tulajdonos Telegramon] A Drive maradjon valtozatlan.']
    const id = (s: string) => createHash('sha1').update(s).digest('hex').slice(0, 8)
    const line = (s: string, say: string) => `KIKOTES ${id(s)} | "${s.replace(/^\[[^\]]+\] /, '').slice(0, 60)}" | ${say}`
    await withDashboard(
      () => ({ constraints: items, nextAction: '' }),
      async (env) => {
        const check = (summary: string) =>
          run('compaction-validator.py', [], { cwd: ROOT, trigger: 'auto', compact_summary: summary },
            { ...env, MARVEEN_COMPACTION_LOG: join(env.MARVEEN_CHECKPOINT_DIR + '-q.jsonl') })
        const all = [line(items[0], 'vezek 217000'), `ADAT ${id(items[0])}.1 = 217000`, line(items[1], 'Drive marad')].join('\n')
        expect((await check(all)).out).not.toContain('SIKERTELEN')
        const one = await check([line(items[0], 'vezek 217000'), `ADAT ${id(items[0])}.1 = 217000`].join('\n'))
        expect(one.out).toContain('TOMORITES SIKERTELEN: 1 kikotes a 2-bol')
        expect(one.out).toContain(id(items[1]))
        expect((await check(all.replaceAll('217 000', '217').replaceAll('217000', '217'))).out).toContain('217000 megvaltozott (217)')
      },
    )
  })

  it('twelve and more parts: registrations grow with the text, nothing goes through cut', async () => {
    const owner = Array.from({ length: 8 }, (_, i) =>
      `[tulajdonos Telegramon] Hosszu kikotes ${i + 1}, hatar ${2000 + i}. ` + `reszlet${i} `.repeat(1650))
    const reload = owner.join('\n') + '\nZARO-SOR'
    let consumed = 0
    await withDashboard(
      (method, url) => {
        if (url.includes('/consume')) { consumed++; return { ok: true } }
        if (url.includes('/replay')) return { additionalContext: reload }
        return method === 'GET' ? { constraints: owner, automated: [] } : { ok: true }
      },
      async (env, dir) => {
        const settingsFile = join(env.CLAUDE_CONFIG_DIR, 'settings.json')
        mkdirSync(env.CLAUDE_CONFIG_DIR, { recursive: true })
        const entries = (s: string) => Array.from({ length: 8 }, (_, i) =>
          ({ type: 'command', command: `python3 ${hook(s)}${i ? ` --part ${i + 1}` : ''}`, timeout: 15 }))
        writeFileSync(settingsFile, JSON.stringify({ hooks: {
          SessionStart: [{ hooks: entries('taskstate-replay.py') }],
          PreCompact: [{ hooks: entries('precompact-checkpoint.py') }],
        } }))
        // Run what is registered, the way Claude Code does.
        const fire = (event: string, payload: object) => {
          const hooks = JSON.parse(readFileSync(settingsFile, 'utf-8')).hooks[event][0].hooks as { command: string }[]
          return Promise.all(hooks.map((h) => {
            const m = / --part (\d+)/.exec(h.command)
            const script = /([\w-]+\.py)/.exec(h.command)![1]
            return run(script, m ? ['--part', m[1]] : [], payload, env)
          }))
        }
        const transcript = join(dir, 't.jsonl')
        writeFileSync(transcript, '')
        const compact = { session_id: 's3', cwd: ROOT, transcript_path: transcript, trigger: 'auto' }

        // First attempt: 8 registered, more needed -> held once, registrations grow.
        const first = await fire('PreCompact', compact)
        expect(first[0].code).toBe(2)
        expect(first[0].err).toContain('visszatartva')
        const second = await fire('PreCompact', compact)
        expect(second[0].code).toBe(0)
        const given = second.map((r) => PART.exec(r.out)).filter(Boolean)
        const total = Number(given[0]![2])
        expect(total).toBeGreaterThanOrEqual(14)
        expect(given.map((m) => Number(m![1]))).toEqual(Array.from({ length: total }, (_, i) => i + 1))
        expect(given.map((m) => m![3]).join('')).toBe(reload)
        expect(second[0].out.match(/^KIKOTES [0-9a-f]{8} \| idezet/gm)!.length).toBe(8)
        for (const r of second) expect(r.out.length).toBeLessThan(10000)

        // The reload after it already has enough registrations for every part.
        const reloaded = await fire('SessionStart', { session_id: 's3', source: 'compact', cwd: ROOT })
        const texts = reloaded.filter((r) => r.out.trim()).map((r) => JSON.parse(r.out).hookSpecificOutput.additionalContext as string)
        expect(texts.length).toBeGreaterThanOrEqual(10)
        expect(texts.map((t) => PART.exec(t)![3]).join('')).toBe(reload)
        writeFileSync(transcript, texts.map(attachment).join('\n'))
        const tool = { session_id: 's3', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {}, transcript_path: transcript }
        expect((await run('replay-verify.py', [], tool, env)).code).toBe(0)
        expect(consumed).toBe(1)

        // The fallback for a very long text: every file has to be read.
        await fire('SessionStart', { session_id: 's4', source: 'compact', cwd: ROOT })
        writeFileSync(transcript, '')
        const note = JSON.parse(readFileSync(join(env.MARVEEN_CHECKPOINT_DIR, 'tester.json'), 'utf-8'))
        expect(note.copies.length).toBeGreaterThan(1)
        expect(note.copies.map((p: string) => readFileSync(p, 'utf-8')).join('')).toBe(reload)
        const t4 = { ...tool, session_id: 's4' }
        for (const [i, file] of (note.copies as string[]).entries()) {
          expect((await run('replay-verify.py', [], t4, env)).code).toBe(2)
          expect((await run('replay-verify.py', [], { ...t4, tool_name: 'Read', tool_input: { file_path: file } }, env)).code).toBe(0)
          if (i < note.copies.length - 1) expect(consumed).toBe(1)
        }
        expect((await run('replay-verify.py', [], t4, env)).code).toBe(0)
        expect(consumed).toBe(2)

        // The dashboard's hook sync leaves the added parts alone.
        const live = JSON.parse(readFileSync(settingsFile, 'utf-8')).hooks
        const count = live.PreCompact[0].hooks.length
        expect(count).toBeGreaterThan(12)
        upgradeLegacyHookCommands(live, { PreCompact: [{ hooks: entries('precompact-checkpoint.py') }] })
        expect(live.PreCompact[0].hooks.length).toBe(count)
      },
    )
  }, 90000)

  it('never touches the registrations of another checkout', async () => {
    // A test run once added parts to the live install's settings (#1055).
    await withDashboard(
      () => ({ additionalContext: 'sor '.repeat(20000) }),
      async (env) => {
        const settingsFile = join(env.CLAUDE_CONFIG_DIR, 'settings.json')
        mkdirSync(env.CLAUDE_CONFIG_DIR, { recursive: true })
        const other = JSON.stringify({ hooks: { SessionStart: [{ hooks: [
          { type: 'command', command: 'python3 /srv/other-install/scripts/hooks/taskstate-replay.py' },
        ] }] } })
        writeFileSync(settingsFile, other)
        await run('taskstate-replay.py', [], { session_id: 's5', source: 'compact', cwd: ROOT }, env)
        expect(readFileSync(settingsFile, 'utf-8')).toBe(other)
      },
    )
  })

  it('the hook sync keeps several parts of one script and still upgrades a legacy form', () => {
    const script = hook('taskstate-replay.py') // must exist: a missing script is never registered
    const tpl = { SessionStart: [{ hooks: [
      { type: 'command', command: `python3 ${script}` },
      { type: 'command', command: `python3 ${script} --part 2` },
    ] }] }
    const same = JSON.parse(JSON.stringify(tpl))
    expect(upgradeLegacyHookCommands(same, tpl)).toBe(false)
    expect(same).toEqual(tpl)
    const legacy = { SessionStart: [{ hooks: [{ type: 'command', command: `/usr/bin/python3 ${script}` }] }] }
    expect(upgradeLegacyHookCommands(legacy, tpl)).toBe(true)
    expect(legacy.SessionStart[0].hooks.length).toBe(1)
  })
})
