// #1041: one way to run a Windows installation from a dashboard button and to tell the truth about it. The script announces
// its outcome with MARVEEN: marker lines; everything else it prints is kept, so a failure is shown in the installer's own
// words instead of a guess. One job of a kind runs at a time.
import { spawn } from 'node:child_process'
import { logger } from './logger.js'
import { WINDOWS_POWERSHELL } from './windows-claude-updater.js'

export interface JobState {
  running: boolean
  /** null = no run finished since the dashboard started. */
  ok: boolean | null
  /** The script's own failure marker (lower case), or did_not_start / timeout / other. */
  failure: string | null
  detail: string | null
}

export interface JobProcess {
  onData(cb: (chunk: string) => void): void
  onEnd(cb: (exitCode: number, error?: string) => void): void
  kill(): void
}

export function spawnPowershell(script: string): JobProcess {
  // MARVEEN_INSTALL_POWERSHELL: a stand-in interpreter, so a test or a trial instance cannot change the real Windows.
  const exe = process.env['MARVEEN_INSTALL_POWERSHELL'] || (process.platform === 'win32' ? 'powershell.exe' : WINDOWS_POWERSHELL)
  // -EncodedCommand: the script arrives whole, no quoting layer between Linux and Windows can change it.
  const child = spawn(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  return {
    onData(cb) { for (const s of [child.stdout, child.stderr]) { s.setEncoding('utf8'); s.on('data', cb) } },
    onEnd(cb) { child.on('error', (e) => cb(-1, e.message)); child.on('close', (c) => cb(c ?? -1)) },
    kill() { child.kill() },
  }
}

export function readJobOutput(output: string, exitCode: number): Omit<JobState, 'running'> {
  if (exitCode === 0 && output.includes('MARVEEN:DONE')) return { ok: true, failure: null, detail: null }
  const marker = /MARVEEN:FAIL:([A-Z_]+)/.exec(output)?.[1]
  const detail = output.split(/\r?\n/).filter((l) => l.trim() && !l.startsWith('MARVEEN:')).slice(-8).join('\n')
  return { ok: false, failure: marker ? marker.toLowerCase() : 'other', detail: detail || null }
}

/** A run that is clearly hung is ended; the page says so. */
export const JOB_TIMEOUT_MS = 30 * 60 * 1000

export function createInstallJob(name: string) {
  const idle: JobState = { running: false, ok: null, failure: null, detail: null }
  let state: JobState = idle
  return {
    state: (): JobState => ({ ...state }),
    reset(): void { state = idle },
    /** false = it was already running. */
    start(script: string, spawnJob: (s: string) => JobProcess = spawnPowershell): boolean {
      if (state.running) return false
      state = { ...idle, running: true }
      let output = ''
      let finished = false
      const finish = (r: Omit<JobState, 'running'>) => {
        if (finished) return
        finished = true
        state = { running: false, ...r }
        if (r.ok) logger.info({ job: name }, 'windows install job finished')
        else logger.warn({ job: name, failure: r.failure, detail: r.detail }, 'windows install job failed')
      }
      try {
        const child = spawnJob(script)
        const timer = setTimeout(() => { child.kill(); finish({ ok: false, failure: 'timeout', detail: null }) }, JOB_TIMEOUT_MS)
        timer.unref?.()
        child.onData((chunk) => { output = (output + chunk).slice(-20_000) })
        child.onEnd((code, error) => {
          clearTimeout(timer)
          finish(error ? { ok: false, failure: 'did_not_start', detail: error } : readJobOutput(output, code))
        })
      } catch (e) {
        finish({ ok: false, failure: 'did_not_start', detail: e instanceof Error ? e.message : String(e) })
      }
      return true
    },
  }
}

/** A value inside a single-quoted PowerShell string. */
export const psQuote = (v: string): string => `'${v.replace(/'/g, "''")}'`
