/**
 * #1031 (owner, 2026-11-30: "write a watch so we can see WHY it stalled"): after a long stall, look at what the
 * machine itself recorded about that window -- the Linux kernel log, the Windows System log (under WSL), how much
 * was written to the disks, and what the stuck program was waiting for. Runs AFTER the stall, only async calls with
 * a time-out, one collection at a time. Every source answers one of three things: what it found, "nothing", or
 * "could not be read" -- the last two are never the same.
 */
import { execFile } from 'node:child_process'
import { access, readFile } from 'node:fs/promises'
import type { Stall, StallSample } from './event-loop-watch.js'
import { WINDOWS_POWERSHELL } from '../windows-claude-updater.js'

/** `null` = the source could not be read; `'n/a'` = this machine has no such source. */
export type LogAnswer = string[] | null | 'n/a'

export type DiskUse = { writtenMb: number; readMb: number }

export type StallCause = {
  kernel: LogAnswer
  windows: LogAnswer
  /** Written/read on the whole disks since the last reading taken before the stall; null = not measured. */
  disk: DiskUse | null
  /** What the operating system showed while the program stood still (null = no such reading for this stall). */
  waiting: { state: string; wchan: string; others: string[] } | null
}

const EXEC_TIMEOUT_MS = 15_000
const KEEP_LINES = 8
/** How far around the stall the logs are read: the cause is often written a few seconds before or after. */
export const WINDOW_MARGIN_MS = 20_000

export const KERNEL_SIGNS = /soft lockup|hard LOCKUP|blocked for more than|hung_task|I\/O error|EXT4-fs (error|warning)|Buffer I\/O|Out of memory|oom-kill|hv_storvsc|storvsc|rcu.*stall|PM: suspend/i

function run(cmd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: EXEC_TIMEOUT_MS, maxBuffer: 4_000_000 }, (err, stdout) => resolve(err ? null : String(stdout)))
  })
}

export async function readKernelLog(fromMs: number, toMs: number, exec = run): Promise<LogAnswer> {
  if (process.platform !== 'linux') return 'n/a'
  const range = [`--since=@${Math.floor(fromMs / 1000)}`, `--until=@${Math.ceil(toMs / 1000)}`]
  const out = await exec('journalctl', ['-k', ...range, '-o', 'cat', '--no-pager'])
  if (out === null) return null
  // An account without the right to see the kernel's lines gets an EMPTY answer, not an error: ask whether any
  // kernel line at all is visible before "nothing found" is believed.
  if (!out.trim() || out.trim() === '-- No entries --') {
    const any = await exec('journalctl', ['-k', '-n', '1', '-o', 'cat', '--no-pager'])
    return any && any.trim() && any.trim() !== '-- No entries --' ? [] : null
  }
  return out.split('\n').filter((l) => KERNEL_SIGNS.test(l)).slice(0, KEEP_LINES).map((l) => l.slice(0, 200))
}

export function windowsLogScript(fromMs: number, toMs: number): string {
  // Warnings and errors, plus the machine's own power events (sleep/resume) at any level. Provider and event id only:
  // the message texts can carry personal data, and the id is what names the event.
  return [
    `$f=[DateTimeOffset]::FromUnixTimeMilliseconds(${Math.floor(fromMs)}).LocalDateTime`,
    `$t=[DateTimeOffset]::FromUnixTimeMilliseconds(${Math.ceil(toMs)}).LocalDateTime`,
    'try { $e=Get-WinEvent -FilterHashtable @{LogName=\'System\'; StartTime=$f; EndTime=$t} -ErrorAction Stop }',
    'catch { if ($_.FullyQualifiedErrorId -like \'NoMatchingEventsFound*\') { $e=@() } else { exit 1 } }',
    '$e | Where-Object { ($_.Level -ge 1 -and $_.Level -le 3) -or $_.ProviderName -like \'*Kernel-Power*\' -or $_.ProviderName -like \'*Power-Troubleshooter*\' } |',
    `Select-Object -First ${KEEP_LINES} | ForEach-Object { '{0:HH:mm:ss} {1} id={2}' -f $_.TimeCreated,$_.ProviderName,$_.Id }`,
  ].join('\n').replace('}\ncatch', '} catch')
}

export async function readWindowsLog(fromMs: number, toMs: number, exec = run, shell = WINDOWS_POWERSHELL): Promise<LogAnswer> {
  try { await access(shell) } catch { return 'n/a' }
  const out = await exec(shell, ['-NoProfile', '-NonInteractive', '-Command', windowsLogScript(fromMs, toMs)])
  return out === null ? null : out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
}

/** Sectors read and written on the WHOLE disks (partitions would count the same bytes twice). Exported for the test. */
export function parseDiskstats(text: string): { read: number; written: number } | null {
  let read = 0, written = 0, seen = 0
  for (const line of text.split('\n')) {
    const f = line.trim().split(/\s+/)
    if (!/^(sd[a-z]+|vd[a-z]+|xvd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/.test(f[2] ?? '')) continue
    read += Number(f[5]); written += Number(f[9]); seen++
  }
  return seen ? { read, written } : null
}

type DiskReading = { at: number; read: number; written: number }
const readings: DiskReading[] = []
const DISK_EVERY_MS = 5_000
const DISK_KEEP = 60
let diskTimer: NodeJS.Timeout | null = null

async function readDisk(): Promise<{ read: number; written: number } | null> {
  try { return parseDiskstats(await readFile('/proc/diskstats', 'utf8')) } catch { return null }
}

/** A small reading every few seconds, so that after a stall there is one from before it. */
export function startDiskReadings(): void {
  if (diskTimer || process.platform !== 'linux') return
  diskTimer = setInterval(() => {
    void readDisk().then((d) => {
      if (!d) return
      readings.push({ at: Date.now(), ...d })
      if (readings.length > DISK_KEEP) readings.shift()
    })
  }, DISK_EVERY_MS)
  diskTimer.unref()
}

export function diskUseSince(stallStart: number, now: { read: number; written: number } | null, history: DiskReading[] = readings): DiskUse | null {
  const base = [...history].reverse().find((r) => r.at <= stallStart)
  if (!base || !now) return null
  const mb = (sectors: number): number => Math.round((sectors * 512) / 1_000_000)
  return { writtenMb: mb(now.written - base.written), readMb: mb(now.read - base.read) }
}

/** Program names only: a command line can carry a token or a private path. */
const programName = (cmd: string): string => (cmd.split(' ')[0] ?? '').split(/[\\/]/).pop() ?? ''

export function waitingDuring(stall: Stall, samples: StallSample[]): StallCause['waiting'] {
  const from = stall.at - stall.lagMs - 2000
  const os = samples.find((s) => s.kind === 'os' && s.at >= from && s.at <= stall.at + 2000)
  if (!os) return null
  const others = ((os.hot ?? []) as Array<{ cmd?: string }>).map((h) => programName(h.cmd ?? '')).filter(Boolean)
  return { state: os.state ?? '', wchan: os.wchan ?? '', others: [...new Set(others)].slice(0, 5) }
}

let running: Promise<unknown> = Promise.resolve()

export function collectStallCause(stall: Stall, samples: StallSample[]): Promise<StallCause> {
  const next = running.then(async (): Promise<StallCause> => {
    const start = stall.at - stall.lagMs
    const disk = diskUseSince(start, await readDisk())
    const [kernel, windows] = await Promise.all([
      readKernelLog(start - WINDOW_MARGIN_MS, stall.at + WINDOW_MARGIN_MS),
      readWindowsLog(start - WINDOW_MARGIN_MS, stall.at + WINDOW_MARGIN_MS),
    ])
    return { kernel, windows, disk, waiting: waitingDuring(stall, samples) }
  })
  running = next.catch(() => {})
  return next
}

/** Under this much written during a stall, heavy writing on this machine cannot be what held the disk. */
const MUCH_WRITTEN_MB = 200

/** The sentences of the warning: only what was read, and what could NOT be read is said too. */
export function describeCause(c: StallCause, lang: 'hu' | 'en'): string {
  const hu = lang === 'hu'
  const out: string[] = []
  const kernel = Array.isArray(c.kernel) ? c.kernel : []
  const has = (re: RegExp): boolean => kernel.some((l) => re.test(l))
  if (has(/lockup|rcu.*stall/i)) out.push(hu ? 'A rendszernapló szerint egy processzormag megállt: a gép nem futtatta rendesen a Marveent tartalmazó rendszert.' : 'The system log says a processor core stood still: the machine was not running the system Marveen lives in.')
  if (has(/I\/O error|EXT4-fs error|storvsc/i)) out.push(hu ? 'A rendszernapló lemezhibát jelez.' : 'The system log reports a disk error.')
  if (has(/blocked for more than|hung_task/i)) out.push(hu ? 'A rendszernapló szerint programok akadtak el hosszan, várakozás közben.' : 'The system log says programs hung for a long time while waiting.')
  if (has(/Out of memory|oom-kill/i)) out.push(hu ? 'A rendszernapló szerint elfogyott a memória.' : 'The system log says the memory ran out.')
  if (c.waiting?.state === 'D') {
    out.push(hu ? 'A Marveen a lemezre várt.' : 'Marveen was waiting for the disk.')
    if (c.disk) {
      out.push(c.disk.writtenMb >= MUCH_WRITTEN_MB
        ? (hu ? `Közben ezen a rendszeren sokat írtak a lemezre (${c.disk.writtenMb} MB).` : `A lot was written to the disk on this system meanwhile (${c.disk.writtenMb} MB).`)
        : (hu ? `Közben ezen a rendszeren keveset írtak a lemezre (${c.disk.writtenMb} MB), tehát nem a nagy írási forgalom tartotta fel.` : `Little was written to the disk on this system meanwhile (${c.disk.writtenMb} MB), so heavy writing was not what held it.`))
    }
    if (c.waiting.others.length) out.push((hu ? 'Ekkor ezek a programok is dolgoztak vagy vártak: ' : 'These programs were working or waiting too: ') + c.waiting.others.join(', ') + '.')
  }
  if (Array.isArray(c.windows) && c.windows.length) out.push((hu ? 'A Windows rendszernaplója ekkor ezt jegyezte fel: ' : 'The Windows system log noted at that time: ') + c.windows.slice(0, 3).join('; ') + '.')
  if (Array.isArray(c.windows) && !c.windows.length) out.push(hu ? 'A Windows rendszernaplójában ekkorra nincs figyelmeztetés.' : 'The Windows system log holds no warning for that time.')
  const unread = [c.kernel === null ? (hu ? 'a Linux rendszernaplója' : 'the Linux system log') : '', c.windows === null ? (hu ? 'a Windows rendszernaplója' : 'the Windows system log') : ''].filter(Boolean)
  if (unread.length) out.push((hu ? 'Nem tudtam elolvasni: ' : 'Could not be read: ') + unread.join(hu ? ' és ' : ' and ') + '.')
  const named = kernel.length > 0 || c.waiting?.state === 'D' || (Array.isArray(c.windows) && c.windows.length > 0)
  if (!named) out.push(hu ? 'Az okot a megnézett forrásokból nem lehet megállapítani.' : 'The cause cannot be told from the sources that were looked at.')
  return out.join(' ')
}
