// #1055: whose session a hook serves is fixed by the transcript, not by where the
// shell stands. From a worktree the main agent got no pending work and no role,
// and a sub-agent was taken for the main agent. The hooks run for real here,
// from a throwaway install, against a fake dashboard.
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'

const HOOKS = path.resolve(__dirname, '../../scripts/hooks')
const MAIN = 'mainbot'

let root = ''
let server: http.Server
let port = 0
let requests: string[] = []

const flat = (p: string) => p.replace(/[^A-Za-z0-9]/g, '-')
const transcript = (startDir: string) => path.join(root, 'cfg', 'projects', flat(startDir), 's.jsonl')
const worktree = () => path.join(root, '.worktrees', 'wt-1')
const mainDir = () => root
const workerDir = () => path.join(root, 'agents', 'worker')

function run(hook: string, payload: Record<string, unknown>): Promise<string> {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      WEB_PORT: String(port),
      MAIN_AGENT_ID: MAIN,
      MARVEEN_AGENT_ID: '',
      CLEARSTATE_DIR: path.join(root, 'store', 'clear'),
      LEDGER_DB_PATH: path.join(root, 'store', 'ledger.db'),
    }
    const child = execFile(
      'python3',
      [path.join(root, 'scripts', 'hooks', hook)],
      { env, timeout: 15000 },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    )
    child.stdin!.end(JSON.stringify(payload))
  })
}

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-ident-'))
  fs.cpSync(HOOKS, path.join(root, 'scripts', 'hooks'), { recursive: true })
  for (const d of [path.join(root, 'store'), workerDir(), worktree()]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(root, 'store', '.dashboard-token'), 'test-token')
  fs.writeFileSync(path.join(root, 'store', 'context-broker.json'), JSON.stringify({ roles: { checker: [MAIN] } }))
  server = http.createServer((req, res) => {
    requests.push(req.url ?? '')
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ additionalContext: 'PENDING ' + req.url }))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  port = (server.address() as { port: number }).port
})

beforeEach(() => { requests = [] })

afterAll(() => {
  server.close()
  fs.rmSync(root, { recursive: true, force: true })
})

const sessions: [string, () => string, string][] = [
  ['the main agent', mainDir, MAIN],
  ['a sub-agent', workerDir, 'worker'],
]

describe.each(sessions)('%s standing in a worktree (#1055)', (_label, startDir, agent) => {
  const payload = () => ({ cwd: worktree(), transcript_path: transcript(startDir()) })

  it('gets its own pending work back', async () => {
    const out = await run('pending-work-replay.py', payload())
    expect(requests).toEqual([`/api/agents/${agent}/pending-work`])
    expect(out).toContain(`PENDING /api/agents/${agent}/pending-work`)
  })

  it('has its own context ceiling checked', async () => {
    await run('context-ceiling.py', payload())
    expect(requests).toEqual([`/api/agents/${agent}/context-ceiling`])
  })
})

describe('role notice from a worktree (#1055)', () => {
  it('still reaches the main agent', async () => {
    const out = await run('broker-role.py', { cwd: worktree(), transcript_path: transcript(mainDir()) })
    expect(out).toContain('ez a szereped: ellenorzo')
  })

  it('does not hand a sub-agent the main agent\'s role', async () => {
    const out = await run('broker-role.py', { cwd: worktree(), transcript_path: transcript(workerDir()) })
    expect(out).not.toContain('ez a szereped')
  })
})

describe('clear and ledger replay from a worktree (#1055)', () => {
  it('files a sub-agent\'s /clear record under the sub-agent, and replays it to that agent', async () => {
    const t = transcript(workerDir())
    fs.mkdirSync(path.dirname(t), { recursive: true })
    fs.writeFileSync(t, JSON.stringify({ type: 'user', message: { role: 'user', content: 'keep this thread' } }) + '\n')
    await run('clear-capture.py', { reason: 'clear', cwd: worktree(), transcript_path: t })
    expect(fs.readdirSync(path.join(root, 'store', 'clear')).join()).toContain('worker')
    const out = await run('clear-replay.py', { source: 'clear', cwd: worktree(), transcript_path: t })
    expect(out).toContain('keep this thread')
  })

  it('replays a sub-agent its own conversation, not the main agent\'s', async () => {
    const seed = [
      'import sys', `sys.path.insert(0, ${JSON.stringify(path.join(root, 'scripts', 'hooks'))})`, 'import ledger_lib',
      `ledger_lib.log_inbound(${JSON.stringify(MAIN)}, "1", "1", "main only line", "2026-01-01T00:00:00Z")`,
      'ledger_lib.log_inbound("worker", "1", "2", "worker only line", "2026-01-01T00:00:00Z")',
    ].join('\n')
    await new Promise<void>((resolve, reject) => {
      execFile('python3', ['-c', seed], { env: { ...process.env, LEDGER_DB_PATH: path.join(root, 'store', 'ledger.db') } },
        (err) => (err ? reject(err) : resolve()))
    })
    const out = await run('ledger-replay.py', { cwd: worktree(), transcript_path: transcript(workerDir()) })
    expect(out).toContain('worker only line')
    expect(out).not.toContain('main only line')
  })
})

describe('behaviour without a telling transcript is unchanged (#1055)', () => {
  it('falls back to the cwd', async () => {
    await run('pending-work-replay.py', { cwd: workerDir() })
    await run('pending-work-replay.py', { cwd: mainDir() })
    expect(requests).toEqual(['/api/agents/worker/pending-work', `/api/agents/${MAIN}/pending-work`])
  })

  it('stays silent for a session of somewhere else', async () => {
    const elsewhere = { cwd: os.tmpdir(), transcript_path: transcript('/somewhere/else') }
    expect(await run('pending-work-replay.py', elsewhere)).toBe('')
    expect(await run('broker-role.py', elsewhere)).toBe('')
    expect(requests).toEqual([])
  })

  it('gives a session started inside a worktree no pending work, as before', async () => {
    expect(await run('pending-work-replay.py', { cwd: worktree(), transcript_path: transcript(worktree()) })).toBe('')
    expect(requests).toEqual([])
  })
})
