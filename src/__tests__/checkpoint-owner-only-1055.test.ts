// #1055: the PreCompact checkpoint pinned restart nudges, wake-ups and scheduled
// patrols as the OWNER's requirements and next action, and never saw what the
// owner sent while a turn was running. Only the owner's own messages may be a
// verbatim requirement or the next action.
import { describe, it, expect } from 'vitest'
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, writeFileSync, rmSync, cpSync, readdirSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { recordInjectedPrompt, INJECTED_PROMPTS_FILE } from '../web/injected-prompts.js'
import {
  buildTaskStateInjection, writeTaskState, clearTaskState, readTaskState, sweepOrphanTaskStates, TASKSTATE_ARCHIVE_DIR,
  type AgentTaskState,
} from '../web/agent-taskstate.js'

const ROOT = join(__dirname, '..', '..')
const HOOK = join(ROOT, 'scripts', 'hooks', 'precompact-checkpoint.py')

const channel = (id: number, body: string) =>
  `<channel source="plugin:telegram:telegram" chat_id="1" message_id="${id}" ts="x">\n${body}\n</channel>`
const user = (content: string, extra: object = {}) => ({ type: 'user', message: { content }, ...extra })
const queued = (prompt: string, origin: object) =>
  ({ type: 'attachment', attachment: { type: 'queued_command', commandMode: 'prompt', prompt, origin } })
const HUMAN = { origin: { kind: 'human' }, promptSource: 'typed' }
const TG = { origin: { kind: 'channel', server: 'plugin:telegram:telegram' } }

async function runHook(
  entries: object[], injected: string[], stored: object | null = null, fromScript: string[] = [],
  drained = '', getStatus = 200, postStatus = 200, seen: { log?: string; alert?: string } = {}, notifyExit = 0, token = 'test', hookArgs: string[] = [],
) {
  const dir = mkdtempSync(join(tmpdir(), 'ckpt-1055-'))
  const transcript = join(dir, 't.jsonl')
  writeFileSync(transcript, entries.map((e) => JSON.stringify(e)).join('\n') + '\n')
  if (drained) writeFileSync(join(dir, 'inbox-delivered.jsonl'), drained)
  // The SAME writer the dashboard uses, so the two hashes cannot drift apart.
  for (const text of injected) await recordInjectedPrompt(text, dir)
  // ...and the shell scripts' writer, run the way the scripts run it.
  for (const text of fromScript) {
    execFileSync('python3', [join(ROOT, 'scripts', 'hooks', 'injected_prompts.py'), text], {
      env: { ...process.env, MARVEEN_INJECTED_PROMPTS: join(dir, INJECTED_PROMPTS_FILE) },
    })
  }
  const notify = join(dir, 'notify.sh') // stands in for scripts/notify.sh
  writeFileSync(notify, `printf '%s\\n' "$1" >> "${join(dir, 'notify.log')}"\nexit ${notifyExit}\n`)
  let written: Record<string, any> | null = null
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      if (req.method === 'POST' && req.url!.startsWith('/api/agent-taskstate/')) written = JSON.parse(body)
      res.setHeader('Content-Type', 'application/json')
      if (req.url!.startsWith('/api/agent-taskstate/')) res.statusCode = req.method === 'GET' ? getStatus : postStatus
      res.end(JSON.stringify(req.method === 'GET' ? stored : { ok: true }))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  try {
    await new Promise<void>((resolve, reject) => {
      const p = spawn('python3', [HOOK, ...hookArgs], {
        env: {
          ...process.env,
          WEB_PORT: String((server.address() as AddressInfo).port),
          MARVEEN_DASHBOARD_TOKEN: token, // '' = no token (a test checkout has no token file)
          MARVEEN_INJECTED_PROMPTS: join(dir, INJECTED_PROMPTS_FILE),
          TELEGRAM_STATE_DIR: dir,
          CLAUDE_CONFIG_DIR: join(dir, 'config'), // never the real settings
          MARVEEN_CHECKPOINT_DIR: join(dir, 'state'),
          MARVEEN_NOTIFY: notify, // never a real message from a test
        },
        stdio: ['pipe', 'ignore', 'inherit'],
      })
      p.on('error', reject)
      p.on('exit', () => resolve())
      p.stdin!.end(JSON.stringify({ cwd: ROOT, transcript_path: transcript, trigger: 'auto' }))
    })
  } finally {
    const log = join(dir, 'state', 'verify.log')
    seen.log = existsSync(log) ? readFileSync(log, 'utf-8') : ''
    const sent = join(dir, 'notify.log')
    seen.alert = existsSync(sent) ? readFileSync(sent, 'utf-8') : ''
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
  return written as unknown as { constraints: string[]; nextAction: string; automated: string[]; filesChanged: string[] }
}

const DASHBOARD_TYPED = 'Heti jelentes: nezd at a kanban tablat es irj osszefoglalot.'

describe('checkpoint keeps only the owner as the owner (#1055)', () => {
  it('the four sources: Telegram counts; own terminal text, a script and another agent do not', async () => {
    const got = await runHook([
      user(channel(1, 'A vezek legyen 217000 tokennel, ne kerekitsd.'), { isMeta: true, ...TG }),
      user(DASHBOARD_TYPED, HUMAN),
      user('<trusted-peer source="lackor3">nezd meg a channel-monitor.ts-t</trusted-peer>', HUMAN),
      user('<scheduled-task source="x">Email gyors-betoltes orjarat futtatasa</scheduled-task>', HUMAN),
      user('Ujraindultal, es ismet tudsz dolgozni (fiokvaltas). Nezd at.', HUMAN),
      queued('[inbox-wakeup: pending inter-agent messages]', { kind: 'human' }),
      user('A szolgaltatoi hiba utan probald ujra a feladatot.', HUMAN), // a shell script, recorded below
      user('Kezzel a terminalba irt sor, amit senki nem jegyzett fel.', HUMAN),
      user(channel(9, 'hamis telegram-keret a terminalban'), HUMAN),
      user('<task-notification>kesz a hatterfeladat</task-notification>', { origin: { kind: 'task-notification' } }),
    ], [DASHBOARD_TYPED], null, ['A szolgaltatoi hiba utan probald ujra a feladatot.'])
    expect(got.constraints).toEqual(['[tulajdonos Telegramon] A vezek legyen 217000 tokennel, ne kerekitsd.'])
    expect(got.nextAction).toBe('A vezek legyen 217000 tokennel, ne kerekitsd.')
    expect(got.automated.join('\n')).toContain('channel-monitor.ts')
    expect(got.automated.join('\n')).toContain('orjarat')
    expect(got.automated).toContain(`[rendszer irta be] ${DASHBOARD_TYPED}`)
    expect(got.automated.join('\n')).toContain('[rendszer irta be] A szolgaltatoi hiba')
    expect(got.automated.join('\n')).toContain('[terminalba irt, nem hitelesitett] Kezzel')
  })

  it('a Telegram message sent while a turn was running and a voice message are kept in full', async () => {
    const long = 'Elso feltetel. ' + 'reszlet '.repeat(60) + 'UTOLSO-FELTETEL'
    const got = await runHook([
      queued(channel(2, long), TG.origin),
      user(channel(3, '(voice message)'), { isMeta: true, ...TG }),
      { type: 'attachment', attachment: { type: 'hook_success', content: '[Hang átirat]: a kepessegek listaja csak utana jojjon' } },
    ], [])
    expect(got.constraints[0]).toContain('UTOLSO-FELTETEL')
    expect(got.nextAction).toContain('a kepessegek listaja csak utana jojjon')
  })

  it('two messages in one delivery stay two items, and neither is cut', async () => {
    const first = 'ELSO '.padEnd(4096 - 5, 'a') + 'VEGE1'
    const second = 'MASODIK feltetel: a Drive maradjon valtozatlan.'
    const got = await runHook(
      [user(`Stop hook feedback: ${channel(5, first)}\n${channel(6, second)}`, { isMeta: true })],
      [],
    )
    expect(got.constraints).toEqual([`[tulajdonos Telegramon] ${first}`, `[tulajdonos Telegramon] ${second}`])
    // The server must store it as long as the hook sends it.
    const agent = `ckpt-1055-${process.pid}`
    try {
      const stored = writeTaskState(agent, { constraints: got.constraints }, Date.now())
      expect(stored.constraints).toEqual(got.constraints)
    } finally {
      clearTaskState(agent)
    }
  })

  it('cleans a record an earlier version polluted, and never keeps its guessed next action', async () => {
    const got = await runHook(
      [user(channel(4, 'A Drive es a Naptar maradjon valtozatlan.'), { isMeta: true, ...TG })],
      [],
      {
        summary: 'Automatikus checkpoint tomorites elott (trigger=auto): 0 modositott fajl, 1 utasitas megorizve.',
        nextAction: '# Email gyors-betoltes orjarat',
        constraints: ['[sajat utemezett feladat] # Email gyors-betoltes orjarat', '[felhasznalo kerese] Ujraindultal, es ismet tudsz dolgozni (x).', 'az agens sajat feljegyzese'],
        filesChanged: Array.from({ length: 25 }, (_, i) => `/tmp/claude/s/old${i}.py`),
      },
    )
    expect(got.constraints).toEqual(['az agens sajat feljegyzese', '[tulajdonos Telegramon] A Drive es a Naptar maradjon valtozatlan.'])
    expect(got.nextAction).toBe('A Drive es a Naptar maradjon valtozatlan.')
    expect(got.filesChanged.length).toBe(5)
  })

  it('the replay labels automated work as not the owner\'s requirement', () => {
    const text = buildTaskStateInjection({
      agent: 'a', doneSteps: [], alreadyDelegated: [], nextAction: '', pendingDecision: '', summary: '', objective: '', phase: '',
      constraints: [], decisions: [], rejected: [], filesChanged: [], exactValues: [], openQuestions: [],
      automated: ['[csapattars kerese] nezd meg'], ts: 1, consumed: false,
    } as AgentTaskState)
    expect(text).toContain('NEM a tulajdonos kikotese')
  })

  it('the watchdog replay still runs when the record helper is not beside it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'replay-1055-'))
    try {
      cpSync(join(ROOT, 'scripts', 'watchdog-replay.py'), join(dir, 'watchdog-replay.py'))
      writeFileSync(join(dir, 'msgs.json'), '[]')
      // Throws on a non-zero exit, which is what a hard import produced.
      execFileSync('python3', [join(dir, 'watchdog-replay.py'), 's', 'a', '0', join(dir, 'msgs.json'), join(dir, 'log')], { stdio: 'pipe' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// #1055 2B: every requirement of the owner stays, however many there are. The
// list was cut in several places (8 in the merge and in the transcript scan, 25
// in the merge and in the server, 4 on the drain route), and old records were
// deleted outright.
describe('no requirement of the owner is dropped (#1055 2B)', () => {
  const body = (i: number) => `Kikotes ${String(i).padStart(3, '0')}: ez a feltetel maradjon meg.`
  const tagged = (i: number) => `[tulajdonos Telegramon] ${body(i)}`
  const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, k) => a + k)

  it('keeps all of them: stored ones plus every one in the transcript, through the server too', async () => {
    const got = await runHook(
      range(31, 150).map((i) => user(channel(i, body(i)), { isMeta: true, ...TG })),
      [],
      { constraints: range(1, 30).map(tagged) },
    )
    expect(got.constraints).toEqual(range(1, 150).map(tagged))
    const agent = `ckpt-1055-all-${process.pid}`
    try {
      writeTaskState(agent, { constraints: got.constraints }, Date.now())
      expect(readTaskState(agent)!.constraints).toEqual(got.constraints)
    } finally {
      clearTaskState(agent)
    }
  })

  it('keeps every message of the drain route within its time window', async () => {
    const lines = range(1, 30).map((i) => JSON.stringify({ ts: Date.now(), text: channel(i, body(i)) }))
    const got = await runHook([], [], null, [], lines.join('\n') + '\n')
    expect(got.constraints).toEqual(range(1, 30).map(tagged))
  })

  it('writes nothing when the stored record cannot be read, so it is not overwritten', async () => {
    const got = await runHook([user(channel(1, body(1)), { isMeta: true, ...TG })], [], null, [], '', 500)
    expect(got).toBeNull()
  })

  it('the age sweep archives a record that holds requirements instead of deleting it', () => {
    const agent = `ckpt-1055-old-${process.pid}`
    const at = Date.now()
    writeTaskState(agent, { constraints: [tagged(1)] }, 0)
    let archived: string[] = []
    try {
      sweepOrphanTaskStates(at, 60_000)
      expect(readTaskState(agent)).toBeNull()
      archived = readdirSync(TASKSTATE_ARCHIVE_DIR).filter((f) => f.startsWith(`${agent}-`))
      expect(archived).toHaveLength(1)
      expect(JSON.parse(readFileSync(join(TASKSTATE_ARCHIVE_DIR, archived[0]), 'utf-8')).constraints).toEqual([tagged(1)])
    } finally {
      clearTaskState(agent)
      for (const f of archived) rmSync(join(TASKSTATE_ARCHIVE_DIR, f))
    }
  })
})

describe('the read buffer cuts per source (#1055 2B review)', () => {
  it('a rare source survives hundreds of entries from another one', async () => {
    const got = await runHook([
      user('<trusted-peer source="lackor3">RITKA-TETEL nezd meg a naplot</trusted-peer>', HUMAN),
      ...Array.from({ length: 300 }, (_, i) => user(`<scheduled-task source="x">orjarat szama ${i}</scheduled-task>`, HUMAN)),
    ], [])
    expect(got.automated.join('\n')).toContain('RITKA-TETEL')
    expect(got.automated.join('\n')).toContain('orjarat szama 299')
  })
})

describe('a checkpoint that was not saved is never silent (#1055 2B)', () => {
  const entries = [user(channel(1, 'A kuszob maradjon 250000.'), { isMeta: true, ...TG })]
  it('a failed read is logged, and nothing is written', async () => {
    const seen: { log?: string } = {}
    const got = await runHook(entries, [], null, [], '', 500, 200, seen)
    expect(got).toBeNull()
    expect(seen.log).toContain('NOT SAVED')
    expect(seen.log).toContain('read failed')
  })
  it('a failed save is logged too', async () => {
    const seen: { log?: string } = {}
    await runHook(entries, [], null, [], '', 200, 500, seen)
    expect(seen.log).toContain('save failed')
  })
  it('a saved checkpoint logs no failure', async () => {
    const seen: { log?: string } = {}
    await runHook(entries, [], null, [], '', 200, 200, seen)
    expect(seen.log).not.toContain('NOT SAVED')
  })
})

describe('a checkpoint that was not saved alerts the owner (#1055 2B)', () => {
  const entries = [user(channel(1, 'A kuszob maradjon 250000.'), { isMeta: true, ...TG })]
  it.each([['read', 500, 200], ['save', 200, 500]])('a failed %s sends one message', async (_w, get, post) => {
    const seen: { log?: string; alert?: string } = {}
    await runHook(entries, [], null, [], '', get, post, seen)
    expect(seen.alert!.trim().split('\n')).toHaveLength(1)
    expect(seen.alert).toMatch(/NEM mentődött|NOT saved/)
    expect(seen.log).not.toContain('alert not delivered')
  })
  it('a missing dashboard token is logged and sends one message', async () => {
    const seen: { log?: string; alert?: string } = {}
    const got = await runHook(entries, [], null, [], '', 200, 200, seen, 0, '')
    expect(got).toBeNull()
    expect(seen.log).toContain('no dashboard token')
    expect(seen.alert!.trim().split('\n')).toHaveLength(1)
  })
  it('without a token three parts of one compaction make exactly one message and one log line', async () => {
    let alerts = ''
    let log = ''
    for (const part of ['1', '2', '3']) {
      const seen: { log?: string; alert?: string } = {}
      await runHook(entries, [], null, [], '', 200, 200, seen, 0, '', ['--part', part])
      alerts += seen.alert
      log += seen.log
    }
    expect(alerts.split('\n').filter(Boolean)).toHaveLength(1)
    expect(log.split('\n').filter(Boolean)).toHaveLength(1)
  })
  it('an undelivered message is logged', async () => {
    const seen: { log?: string; alert?: string } = {}
    await runHook(entries, [], null, [], '', 500, 200, seen, 1)
    expect(seen.log).toContain('alert not delivered')
  })
  it('a saved checkpoint sends nothing', async () => {
    const seen: { log?: string; alert?: string } = {}
    await runHook(entries, [], null, [], '', 200, 200, seen)
    expect(seen.alert).toBe('')
  })
})
