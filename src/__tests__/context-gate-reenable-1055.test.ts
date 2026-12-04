// #1055: switching the compaction gate on raised false alarms at once -- a blocking streak left from before it was
// switched off ("blocked for 140619 minutes"), and agents that were not even running "reaching the threshold".
import { describe, it, expect, vi } from 'vitest'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { readContextReadingAsync } from '../web/active-model.js'
import { join } from 'node:path'
import { liveWorkChildren, parseProcessTable } from '../web/context-restart-gate-runner.js'

const root = vi.hoisted(() => require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'gate1055-')) as string)
vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), PROJECT_ROOT: root }))

import { decideGate, gateAlertText, normalizeGateConfig, type GateInputs } from '../context-restart-gate.js'
import { forgetBlockStreak, readGateRunState, writeGateRunState } from '../web/context-restart-gate-store.js'

const cfg = normalizeGateConfig({ enabled: true, thresholdTokens: 146_000 })
const inputs: GateInputs = {
  nowMs: 10 * 3600_000, contextTokens: null, contextState: 'no-usage', paneState: null, paneUsageLimited: false,
  hardGuardPhase: 'idle', pendingOutboundCount: 0, hasStaleOutbound: false, hasChildProcesses: null,
  hasOpenQuestion: false, hasLiveTaskState: false, hasPendingInbox: false,
}

describe('an agent that is not running', () => {
  it('never alerts, however old the streak is', () => {
    expect(decideGate(inputs, cfg, 1)).toMatchObject({ action: 'block', reason: expect.stringContaining('agent-not-running') })
  })
  it('a running agent whose size cannot be read still alerts', () => {
    expect(decideGate({ ...inputs, paneState: 'idle' }, cfg, 1).action).toBe('block-alert')
  })
})

describe('the alert text', () => {
  it('does not claim the threshold was reached without a measurement', () => {
    expect(gateAlertText('a', 5, 'r', null, 146_000)).toContain('nem tudta megmerni')
    expect(gateAlertText('a', 5, 'r', null, 146_000)).not.toContain('fole ert')
    expect(gateAlertText('a', 5, 'r', 150_000, 146_000)).toContain('fole ert (150k)')
  })
})

describe('forgetBlockStreak', () => {
  it('clears the streak and keeps the compaction evidence', () => {
    mkdirSync(root + '/store', { recursive: true })
    writeGateRunState('a', { firstBlockedAt: 5, lastAlertAt: 6, lastClearAt: null, lastCompactAt: 7, lastCompactTokens: 8, lastCompactMinSeen: 9 })
    forgetBlockStreak('a')
    expect(readGateRunState('a')).toMatchObject({ firstBlockedAt: null, lastAlertAt: null, lastCompactAt: 7, lastCompactTokens: 8 })
  })
})

// The sweep runs on the dashboard's main thread: no synchronous child process there.
describe('child-process check without blocking the server', () => {
  const table = parseProcessTable([
    '  10     1  5000 claude          claude --x',
    '  11    10  4999 node            node /x/plugins/cache/telegram',
    '  12    10    30 bash            /bin/bash -c sleep 600',
    '  20     1  5000 bash            bash wrapper',
    '  21    20  5000 claude          claude',
  ].join('\n'))
  it('finds real work under claude, directly or under a wrapper shell', () => {
    expect(liveWorkChildren(table, 10, [])?.map((c) => c.pid)).toEqual([12])
    expect(liveWorkChildren(table, 20, [])).toEqual([])
    expect(liveWorkChildren(table, 99, [])).toBeNull()
  })
  it('the runner has no synchronous child process call left', () => {
    expect(readFileSync(join(process.cwd(), 'src/web/context-restart-gate-runner.ts'), 'utf8')).not.toMatch(/execFileSync|execSync|spawnSync/)
  })
})

// The sweep runs on the dashboard's main thread: no synchronous child process there.
describe('child-process check without blocking the server', () => {
  const table = parseProcessTable([
    '  10     1  5000 claude          claude --x',
    '  11    10  4999 node            node /x/plugins/cache/telegram',
    '  12    10    30 bash            /bin/bash -c sleep 600',
    '  20     1  5000 bash            bash wrapper',
    '  21    20  5000 claude          claude',
  ].join('\n'))
  it('finds real work under claude, directly or under a wrapper shell', () => {
    expect(liveWorkChildren(table, 10, [])?.map((c) => c.pid)).toEqual([12])
    expect(liveWorkChildren(table, 20, [])).toEqual([])
    expect(liveWorkChildren(table, 99, [])).toBeNull()
  })
  it('the runner has no synchronous child process call left', () => {
    expect(readFileSync(join(process.cwd(), 'src/web/context-restart-gate-runner.ts'), 'utf8')).not.toMatch(/execFileSync|execSync|spawnSync/)
  })
})

// A folder with months of transcripts: the timer lists it off the main thread, and the reader then uses that list.
describe('transcript ranking for the timer', () => {
  it('reads the primed list without listing the folder again', async () => {
    const cfgDir = join(root, 'cfg')
    const work = '/w/x'
    const proj = join(cfgDir, 'projects', '-w-x')
    mkdirSync(proj, { recursive: true })
    const turn = (n: number) => JSON.stringify({ type: 'assistant', timestamp: '2026-12-04T10:00:00Z', message: { usage: { input_tokens: n } } }) + '\n'
    writeFileSync(join(proj, 'a.jsonl'), turn(11))
    expect((await readContextReadingAsync(work, cfgDir)).tokens).toBe(11)
    expect(readFileSync(join(process.cwd(), 'src/web/context-restart-gate-runner.ts'), 'utf8')).not.toContain('readContextReadingFromProjectDir')
  })
})
