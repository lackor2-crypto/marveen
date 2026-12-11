// #1057 / #1070, plan v15: killed, frozen and competing PROCESSES on one database file, and the real message router
// delivering what they left behind. Lease expiry is simulated by writing lease_until into the past (the same effect
// as 30 s of wall clock for every reader of the row); the processes, the signals and the file are real.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ChildJob } from './fixtures/split-child.js'

const delivered = vi.hoisted(() => [] as string[])

vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }))
vi.mock('../web/voice-directive.js', () => ({ resolveAgentChannelStateDir: () => '/tmp/none' }))
vi.mock('../web/agent-config.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-config.js')>()),
  readAgentRemoteHost: () => null,
  readAgentVoiceConfig: () => ({ responseMode: 'text' }),
  readAgentModel: () => 'claude-sonnet-5',
}))
vi.mock('../web/agent-process.js', () => ({
  agentSessionName: (name: string) => `agent-${name}`,
  isSessionReadyForPrompt: vi.fn(async () => true),
  clearStaleParkedInput: vi.fn(async () => false),
  sendPromptToSession: vi.fn(async (...args: unknown[]) => { delivered.push(String(args[0])); return 'sent' }),
  sessionExistsOnHost: () => true,
  sessionExistsOnHostAsync: async () => true,
  capturePane: () => '',
  capturePaneStrippedAsync: async () => '',
}))
vi.mock('../web/voice-modality.js', () => ({ setLastInboundModality: vi.fn() }))

import { createKanbanCard, getDb, initDatabase } from '../db.js'
import { ensureSplitSchema } from '../split-schema.js'
import { ensureClaimTable } from '../web/card-work-guard.js'
import { runSplitDispatch } from '../web/split-dispatch.js'
import { runMessageRouterTick } from '../web/message-router.js'
import { emptyRoles } from '../context-broker.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const CHILD = join(ROOT, 'src/__tests__/fixtures/split-child.ts')
const CARD = 'ab9d1f19-0000-4000-8000-000000001057'
const parts = (n: number, prefix = 'resz') => Array.from({ length: n }, (_, i) => ({ title: `${prefix} ${i + 1}`, brief: `leiras ${i + 1}` }))
const all = (sql: string, ...args: unknown[]) => getDb().prepare(sql).all(...args) as Record<string, unknown>[]
const count = (sql: string, ...args: unknown[]) => (getDb().prepare(sql).get(...args) as { n: number }).n
const expireLeases = () => getDb().prepare("UPDATE split_dispatches SET lease_until = 0 WHERE status = 'running'").run()
const partsMatchMessages = () => {
  const p = all("SELECT message_id, request_id || ':' || idx AS ref FROM split_parts ORDER BY message_id")
  const m = all('SELECT id AS message_id, split_ref AS ref FROM agent_messages WHERE split_ref IS NOT NULL ORDER BY id')
  expect(p).toEqual(m)
  return p.length
}
const inline = (body: Record<string, unknown>) => runSplitDispatch('issuer', body, {
  broker: 'issuer',
  roles: { ...emptyRoles(), implementer: ['coder'] },
  availability: async () => ['issuer', 'coder', 'rev', 'rev2'].map((agent) => ({ agent, available: true })) as never,
})

let dir = ''
let file = ''
const children: ChildProcess[] = []

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'split-proc-'))
  file = join(dir, 'test.db')
  delivered.length = 0
  initDatabase(file)
  ensureClaimTable()
  ensureSplitSchema(getDb())
  createKanbanCard({ id: CARD, title: 'Parhuzamos kiosztas', status: 'in_progress' })
})
afterEach(() => {
  for (const c of children.splice(0)) if (c.exitCode === null) c.kill('SIGKILL')
  try { getDb().close() } catch { /* closed */ }
  rmSync(dir, { recursive: true, force: true })
})

function child(job: Omit<ChildJob, 'db'>) {
  const proc = spawn(process.execPath, ['--import', 'tsx', CHILD, JSON.stringify({ ...job, db: file })], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
  children.push(proc)
  let out = ''
  let err = ''
  let onReady = () => {}
  const ready = new Promise<void>((r) => { onReady = r })
  proc.stdout!.on('data', (d) => { out += d; if (out.includes('ready\n')) onReady() })
  proc.stderr!.on('data', (d) => { err += d })
  const done = new Promise<{ signal: NodeJS.Signals | null; result: { status: number; body: Record<string, unknown> } | null; err: string }>((r) => {
    proc.on('close', (_code, signal) => {
      const line = out.split('\n').find((l) => l.startsWith('result '))
      r({ signal, result: line ? JSON.parse(line.slice(7)) : null, err })
    })
  })
  return { proc, ready, done }
}

describe('T3.5 / T3.22 a process killed with SIGKILL', { timeout: 60_000 }, () => {
  it('T3.5 killed right after the request row committed: nothing went out, the same id never sends on its own', async () => {
    const gone = await child({ body: { requestId: 'k1', card: CARD, parts: parts(3) }, at: 'availability', action: 'kill' }).done
    expect(gone.signal, gone.err).toBe('SIGKILL')
    expect(partsMatchMessages()).toBe(0)
    const early = await inline({ requestId: 'k1', card: CARD, parts: parts(3) })
    expect([early.status, early.body.error]).toEqual([409, 'request_running'])
    expireLeases()
    const late = await inline({ requestId: 'k1', card: CARD, parts: parts(3) })
    expect([late.status, late.body.error]).toEqual([409, 'request_abandoned'])
    expect(partsMatchMessages()).toBe(0)
  })
  it('T3.22 killed after two parts went out: part rows and messages agree, and the same id resends none', async () => {
    const gone = await child({ body: { requestId: 'k2', card: CARD, parts: parts(4) }, at: 2, action: 'kill' }).done
    expect(gone.signal, gone.err).toBe('SIGKILL')
    expect(partsMatchMessages()).toBe(2)
    expireLeases()
    const out = await inline({ requestId: 'k2', card: CARD, parts: parts(4) })
    expect(out.body.error).toBe('request_abandoned')
    expect((out.body.sent as unknown[]).length).toBe(2)
    expect(partsMatchMessages()).toBe(2)
  })
})

describe('T3.25 / T3.26 delivery by the real router', { timeout: 60_000 }, () => {
  it('T3.25 killed between commit and notification: the next router tick delivers it once', async () => {
    const gone = await child({ body: { requestId: 'k3', parts: parts(2) }, at: 1, action: 'kill' }).done
    expect(gone.signal, gone.err).toBe('SIGKILL')
    expect(partsMatchMessages()).toBe(1)
    await runMessageRouterTick()
    await runMessageRouterTick()
    expect(delivered.length).toBe(1)
    expect(count("SELECT count(*) AS n FROM agent_messages WHERE status = 'delivered'")).toBe(1)
  })
  it('T3.26 a notified part is delivered once as well', async () => {
    await inline({ requestId: 'k4', parts: parts(2) })
    await runMessageRouterTick()
    await runMessageRouterTick()
    expect(delivered.length).toBe(1)
  })
  it('T3.13 a rolled-back part leaves the router nothing', async () => {
    getDb().exec("CREATE TRIGGER test_fail BEFORE INSERT ON split_parts BEGIN SELECT RAISE(ABORT, 'x'); END")
    await inline({ requestId: 'k5', parts: parts(2) })
    await runMessageRouterTick()
    expect(delivered.length).toBe(0)
    expect(count('SELECT count(*) AS n FROM agent_messages')).toBe(0)
  })
})

describe('T3.9 / T3.10 / T3.29 two processes', { timeout: 60_000 }, () => {
  it('T3.9 the second process gets 409 while the first holds the card', async () => {
    const go = join(dir, 'go')
    const first = child({ body: { requestId: 'p1', card: CARD, parts: parts(3) }, at: 'availability', action: 'wait', go })
    await first.ready
    const second = await child({ body: { requestId: 'p2', card: CARD, parts: parts(3, 'mas') } }).done
    expect(second.result?.status, second.err).toBe(409)
    writeFileSync(go, '')
    const one = await first.done
    expect(one.result?.status, one.err).toBe(200)
    expect(partsMatchMessages()).toBe(2)
  })
  it('T3.10 frozen with SIGSTOP past its lease: the other takes the card, the thawed one sends nothing', async () => {
    const go = join(dir, 'go')
    const first = child({ body: { requestId: 'z1', card: CARD, parts: parts(3) }, at: 'availability', action: 'wait', go })
    await first.ready
    first.proc.kill('SIGSTOP')
    expireLeases()
    const second = await child({ body: { requestId: 'z2', card: CARD, parts: parts(3, 'mas') } }).done
    expect(second.result?.status, second.err).toBe(200)
    writeFileSync(go, '')
    first.proc.kill('SIGCONT')
    const one = await first.done
    expect(one.result?.status, one.err).toBe(409)
    expect(one.result?.body.error).toBe('request_abandoned')
    expect(count("SELECT count(*) AS n FROM agent_messages WHERE split_ref LIKE 'z1:%'")).toBe(0)
    expect(partsMatchMessages()).toBe(2)
  })
  it('T3.10b / T3.30 frozen between two parts: after the takeover no further part goes out', async () => {
    const go = join(dir, 'go')
    const first = child({ body: { requestId: 'z3', card: CARD, parts: parts(4) }, at: 1, action: 'wait', go })
    await first.ready
    first.proc.kill('SIGSTOP')
    expireLeases()
    // Reading the abandoned request is what takes it over.
    const seen = await inline({ requestId: 'z3', card: CARD, parts: parts(4) })
    expect(seen.body.error).toBe('request_abandoned')
    writeFileSync(go, '')
    first.proc.kill('SIGCONT')
    const one = await first.done
    expect(one.result?.status, one.err).toBe(409)
    expect(partsMatchMessages()).toBe(1)
  })
  it('T3.29 two processes take over one dead request: one wins, the old claim is released once', async () => {
    await child({ body: { requestId: 'dead', card: CARD, parts: parts(3) }, at: 'availability', action: 'kill' }).done
    expireLeases()
    const a = child({ body: { requestId: 'w1', card: CARD, parts: parts(3, 'egy') } })
    const b = child({ body: { requestId: 'w2', card: CARD, parts: parts(3, 'ketto') } })
    const [x, y] = await Promise.all([a.done, b.done])
    expect([x.result?.status, y.result?.status].sort(), x.err + y.err).toEqual([200, 409])
    expect(all("SELECT released_at IS NOT NULL AS r FROM card_work_claims WHERE ref = 'dead'")).toEqual([{ r: 1 }])
    expect(count("SELECT count(*) AS n FROM split_dispatches WHERE request_id = 'dead' AND status = 'abandoned'")).toBe(1)
    expect(partsMatchMessages()).toBe(2)
  })
})
