// #1031: two night freezes (2026-11-30). (1) The dashboard waited on the disk right after the idle worker's sign of
// life was written -- every 3 s, with nothing changed. (2) The whole virtual machine stood still, yet the warning
// spoke about what the dashboard was running.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import { initDatabase, getDb } from '../db.js'
import * as store from '../web/code-bridge-store.js'
import * as watch from '../web/event-loop-watch.js'
import {
  describeCause, diskUseSince, parseDiskstats, readKernelLog, readWindowsLog, waitingDuring, type StallCause,
} from '../web/stall-cause.js'

// No test run may ever send the owner a freeze warning.
vi.mock('../notify.js', () => ({ sendOwnerChannelChecked: vi.fn(async () => 'no_channel') }))

const changes = (): number => (getDb().prepare('SELECT total_changes() AS n').get() as { n: number }).n

describe('#1031 an unchanged sign of life is not written on every poll', () => {
  beforeAll(() => { initDatabase(':memory:') })
  beforeEach(() => store.resetCodeBridgeTablesForTests())

  it('ten minutes of 3 s idle claims write about once per 30 s, and the worker stays online', () => {
    const t0 = 1_000_000
    store.recordCodeWorkerSeen('PC', 'claim', undefined, t0, '7')
    const before = changes()
    for (let t = t0 + 3000; t <= t0 + 600_000; t += 3000) {
      store.recordCodeWorkerSeen('PC', 'claim', undefined, t, '7')
      expect(t - store.listCodeWorkers()[0]!.lastSeenAt).toBeLessThan(31_000)
    }
    expect(changes() - before).toBeLessThanOrEqual(20)
  })

  it('anything that changed is written at once: action, version, project', () => {
    store.recordCodeWorkerSeen('PC', 'claim', undefined, 1000, '7')
    store.recordCodeWorkerSeen('PC', 'claim', undefined, 2000, '8')
    expect(store.listCodeWorkers()[0]).toMatchObject({ version: '8', lastSeenAt: 2000 })
    store.recordCodeWorkerSeen('PC', 'claim', undefined, 3000, '8', 'marvin')
    expect(store.listCodeWorkers()[0]).toMatchObject({ project: 'marvin', lastSeenAt: 3000 })
    store.recordCodeWorkerSeen('PC', 'heartbeat', undefined, 4000)
    expect(store.listCodeWorkers()[0]).toMatchObject({ lastAction: 'heartbeat', lastSeenAt: 4000 })
  })
})

describe('#1031 a stop of the whole process is not reported as a dashboard step', () => {
  afterEach(() => watch._resetEventLoopWatch())
  const lag = 27_000
  const alive = Math.round(lag / watch.SAMPLER_POLL_MS)

  it('tells the two apart by the watcher thread', () => {
    expect(watch.wholeProcessStood(lag, 100, 101)).toBe(true)
    expect(watch.wholeProcessStood(lag, 100, 100 + alive)).toBe(false)
    // not measured is not "the machine stalled"
    expect(watch.wholeProcessStood(lag, null, null)).toBe(false)
    expect(watch.wholeProcessStood(lag, 0, 1)).toBe(false)
    expect(watch.wholeProcessStood(watch.SEVERE_STALL_MS - 1, 100, 100)).toBe(false)
  })

  it('the record and the warning say that the whole process stood still', async () => {
    const s = watch.noteLag(lag, 5_000_000, async () => ({ at: 5_000_000, cpu: 52, io: 2, memory: 0, load1: 0.4, cores: 8 }), true)!
    expect(s.wholeProcess).toBe(true)
    watch._resetEventLoopWatch()
    const sent: string[] = []
    await watch.alertSevereStall(s, async (t) => { sent.push(t) })
    expect(sent[0]).toMatch(/egész folyamat nem futott|whole process did not run/)
    expect(sent[0]).not.toMatch(/Ami futott|What was running/)
  })
})

describe('#1031 the warning says why, from what was read', () => {
  const none: StallCause = { kernel: [], windows: [], disk: null, waiting: null }

  it('"nothing in the log" and "the log could not be read" are different answers', async () => {
    if (process.platform !== 'linux') return
    expect(await readKernelLog(0, 1000, async (_c, a) => (a.includes('-n') ? 'some kernel line\n' : ''))).toEqual([])
    expect(await readKernelLog(0, 1000, async () => '')).toBeNull()
    expect(await readKernelLog(0, 1000, async () => null)).toBeNull()
    expect(await readKernelLog(0, 1000, async () => 'hello\nwatchdog: BUG: soft lockup - CPU#7 stuck for 24s!\n'))
      .toEqual(['watchdog: BUG: soft lockup - CPU#7 stuck for 24s!'])
    expect(await readWindowsLog(0, 1000, async () => '', '/no/such/powershell.exe')).toBe('n/a')
    expect(await readWindowsLog(0, 1000, async () => null, process.execPath)).toBeNull()
    expect(describeCause({ ...none, kernel: null, windows: 'n/a' }, 'hu')).toMatch(/Nem tudtam elolvasni: a Linux/)
  })

  it('a stopped processor core is named', () => {
    expect(describeCause({ ...none, kernel: ['watchdog: BUG: soft lockup - CPU#7 stuck for 24s!'] }, 'hu')).toMatch(/processzormag megállt/)
  })

  it('a disk wait says how much was written meanwhile, and names programs, never command lines', () => {
    const disks = '8 48 sdd 10 0 2000 1 5 0 400000 1 0 1 1\n 8 49 sdd1 10 0 2000 1 5 0 400000 1 0 1 1\n 7 0 loop0 1 0 9 0 0 0 0 0 0 0 0\n'
    expect(parseDiskstats(disks)).toEqual({ read: 2000, written: 400000 })
    const disk = diskUseSince(10_000, { read: 2000, written: 400000 }, [{ at: 9000, read: 0, written: 390000 }, { at: 11_000, read: 0, written: 0 }])
    expect(disk).toEqual({ writtenMb: 5, readMb: 1 })
    expect(diskUseSince(10_000, { read: 1, written: 1 }, [])).toBeNull()
    const waiting = waitingDuring({ at: 20_000, lagMs: 8000, inflight: [] }, [
      { kind: 'os', at: 14_000, stuckMs: 1500, pid: 1, stack: [], state: 'D', wchan: 'do_get_write_access', hot: [{ cmd: '/usr/bin/tar --token=abc' }] },
    ])
    expect(waiting).toEqual({ state: 'D', wchan: 'do_get_write_access', others: ['tar'] })
    const text = describeCause({ ...none, disk, waiting }, 'hu')
    expect(text).toMatch(/lemezre várt/)
    expect(text).toMatch(/keveset írtak a lemezre \(5 MB\)/)
    expect(text).not.toContain('abc')
  })

  it('says so when no source shows a cause, and the warning carries it without a developer address', async () => {
    expect(describeCause(none, 'hu')).toMatch(/nem lehet megállapítani/)
    watch._resetEventLoopWatch()
    const sent: string[] = []
    await watch.alertSevereStall({ at: 9_000_000, lagMs: 8000, inflight: [], cause: none }, async (t) => { sent.push(t) })
    expect(sent[0]).toMatch(/nem lehet megállapítani|cannot be told/)
    expect(sent[0]).not.toContain('/api/')
  })
})
