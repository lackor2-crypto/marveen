// #1055: a summary that fails the check earns exactly one automatic
// re-compaction, never a cycle; a failed retry is reported and the next
// compaction event starts clean (owner's decision).
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { queueCompactionRetry, cancelCompactionRetry, retryAlertText } from '../web/compaction-retry.js'

const HOOKS = path.resolve(__dirname, '../../scripts/hooks')

type Step = [failed: boolean, trigger: 'auto' | 'manual']
function actions(steps: Step[], before?: string): string[] {
  const dir = mkdtempSync(path.join(tmpdir(), 'retry-'))
  try {
    if (before !== undefined) writeFileSync(path.join(dir, 'compaction-retry-a.json'), before)
    const r = spawnSync('python3', ['-c',
      `import sys, json\nsys.path.insert(0, ${JSON.stringify(HOOKS)})\nimport compaction_retry as c\n`
      + 'print(json.dumps([c.advance(sys.argv[1], "a", f, t) for f, t in json.load(sys.stdin)]))', dir],
    { input: JSON.stringify(steps), encoding: 'utf-8' })
    if (r.status !== 0) throw new Error(r.stderr)
    return JSON.parse(r.stdout) as string[]
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

describe('one automatic re-compaction per event (#1055)', () => {
  it('a passing check asks for nothing', () => {
    expect(actions([[false, 'auto'], [false, 'manual']])).toEqual(['none', 'none'])
  })
  it('a failure asks once, a good retry closes the event', () => {
    expect(actions([[true, 'auto'], [false, 'manual']])).toEqual(['retry', 'cleared'])
  })
  it('a failed retry gives up and asks for nothing more', () => {
    expect(actions([[true, 'auto'], [true, 'manual']])).toEqual(['retry', 'give-up'])
  })
  it('the next compaction event gets its own single retry', () => {
    expect(actions([[true, 'auto'], [true, 'manual'], [true, 'auto'], [true, 'manual']]))
      .toEqual(['retry', 'give-up', 'retry', 'give-up'])
  })
  it('an auto compaction arriving before the retry was sent is a new event', () => {
    expect(actions([[true, 'auto'], [true, 'auto'], [true, 'manual']])).toEqual(['retry', 'retry', 'give-up'])
  })
  it('a failed manual compaction can ask once too', () => {
    expect(actions([[true, 'manual'], [true, 'manual']])).toEqual(['retry', 'give-up'])
  })
  it('a retry result never leads to a further request, however long the run', () => {
    const out = actions(Array.from({ length: 6 }, (_, i): Step => [true, i % 2 ? 'manual' : 'auto']))
    out.forEach((a, i) => expect(a).toBe(i % 2 ? 'give-up' : 'retry'))
  })
  it('a request that was never run expires: no false "the retry failed" later', () => {
    const stale = JSON.stringify({ status: 'pending', ts: Math.floor(Date.now() / 1000) - 41 * 60 })
    expect(actions([[true, 'manual']], stale)).toEqual(['retry'])
    const fresh = JSON.stringify({ status: 'pending', ts: Math.floor(Date.now() / 1000) - 60 })
    expect(actions([[true, 'manual']], fresh)).toEqual(['give-up'])
  })
  it('an unreadable state file cannot start a cycle', () => {
    expect(actions([[true, 'manual']], '{broken')).toEqual(['give-up'])
  })
})

describe('the dashboard half (#1055)', () => {
  const base = () => {
    const log = { sends: 0, alerts: [] as string[] }
    let t = 0
    return { log, sleep: async () => { t += 15_000 }, now: () => t, alert: (m: string) => { log.alerts.push(m) } }
  }
  it('waits while the agent is busy, then sends exactly once', async () => {
    const d = base()
    await queueCompactionRetry('a', ['x'], { ...d, send: async () => ++d.log.sends === 3 })
    expect(d.log.sends).toBe(3)
    expect(d.log.alerts).toEqual([])
  })
  it('a cancelled request sends nothing', async () => {
    const d = base()
    const p = queueCompactionRetry('b', [], { ...d, send: async () => { d.log.sends++; return true } })
    cancelCompactionRetry('b')
    await p
    expect(d.log.sends).toBe(0)
  })
  it('stops at the deadline and says so', async () => {
    const d = base()
    await queueCompactionRetry('c', ['1a2b'], { ...d, send: async () => false })
    expect(d.log.alerts).toHaveLength(1)
    expect(d.log.alerts[0]).toContain('1a2b')
  })
  it('the alert exists in both languages', () => {
    for (const problem of ['gave-up', 'not-sent', 'failed-before-send'] as const) {
      expect(retryAlertText('m', problem, [], 'hu')).toContain('szó szerinti')
      expect(retryAlertText('m', problem, [], 'en')).toContain('verbatim')
    }
  })
})

describe('the validator reports the outcome to the dashboard (#1055)', () => {
  it('a request that did not reach the dashboard leaves nothing open', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'retry-lost-'))
    try {
      const r = spawnSync('python3', ['-c',
        `import sys, json\nsys.path.insert(0, ${JSON.stringify(HOOKS)})\nimport compaction_retry as c\n`
        + 'd = sys.argv[1]\nc.advance(d, "a", True, "auto")\nc.forget(d, "a")\nprint(c.advance(d, "a", True, "manual"))', dir],
      { encoding: 'utf-8' })
      expect(r.stdout.trim()).toBe('retry')
      expect(readFileSync(path.join(HOOKS, 'compaction-validator.py'), 'utf-8')).toContain('compaction_retry.forget(')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('posts retry, then give-up, with the failed requirement', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'retry-hook-'))
    try {
      const script = [
        'import io, json, os, sys, importlib.util',
        `sys.path.insert(0, ${JSON.stringify(HOOKS)})`,
        `spec = importlib.util.spec_from_file_location("v", ${JSON.stringify(path.join(HOOKS, 'compaction-validator.py'))})`,
        'v = importlib.util.module_from_spec(spec); spec.loader.exec_module(v)',
        'sent = []',
        'v._token = lambda: "t"',
        'v._read_record = lambda a, t: {"constraints": ["[tulajdonos Telegramon] a 2.0.8 maradjon"]}',
        'v._report_retry = lambda a, t, outcome, ids: sent.append([outcome, len(ids)]) or True',
        'v._agent_id_from_cwd = lambda c: "probe"',
        'v.checkpoint_parts.session_agent = lambda *a: "probe"',
        'out = sys.stdout',
        'for trigger in ("auto", "manual"):',
        '    sys.stdin = io.StringIO(json.dumps({"compact_summary": "semmi", "trigger": trigger}))',
        '    sys.stdout = io.StringIO()',
        '    try: v.main()',
        '    except SystemExit: pass',
        'sys.stdout = out',
        'print(json.dumps(sent))',
      ].join('\n')
      const r = spawnSync('python3', ['-c', script], {
        encoding: 'utf-8', env: { ...process.env, MARVEEN_COMPACTION_LOG: path.join(dir, 'q.jsonl') },
      })
      if (r.status !== 0) throw new Error(r.stderr)
      expect(JSON.parse(r.stdout)).toEqual([['retry', 1], ['give-up', 1]])
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})
