// #1044: the context watcher runs in the background and keeps its latest result in store/context-watch.json.
// The numbers come from scripts/context-watch.mjs (read-only over the Claude Code transcripts); this file only runs
// it away from the main thread, trims its answer, and hands it to the dashboard.
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { MAIN_AGENT_ID, PROJECT_ROOT, STORE_DIR } from '../config.js'
import { logger } from '../logger.js'
import { gatedInterval } from '../background-gate.js'
import { listAgentNames } from './agent-config.js'
import { resolveAgentConfigDirForRead } from './claude-plans.js'

export const CONTEXT_WATCH_INTERVAL_MS = 30 * 60_000
const WINDOW_MS = 48 * 3600_000

export interface WatchSession {
  project: string; session: string; requests: number; maxContext: number; lastContext: number
  cacheCreated: number; cacheRead: number; toolResultChars: number; repeatedHookChars: number; repeatedHooks: number
  bigToolResults: number[]
  hooks: Record<string, { runs: number; chars: number; distinct: number }>
}
export interface WatchSnapshot {
  at: number; sinceIso: string
  totals: { sessions: number; requests: number; cacheCreated: number; repeatedHookChars: number; toolResultChars: number; peakContext: number }
  sessions: WatchSession[]
}

/** The biggest spenders first (new cache = what the cloud had to take in again), at most `limit`. Pure. */
export function summarize(rows: WatchSession[], now: number, sinceIso: string, limit = 20): WatchSnapshot {
  const sorted = [...rows].sort((a, b) => b.cacheCreated - a.cacheCreated)
  const sum = (f: (r: WatchSession) => number) => rows.reduce((n, r) => n + f(r), 0)
  return {
    at: now, sinceIso,
    totals: {
      sessions: rows.length, requests: sum((r) => r.requests), cacheCreated: sum((r) => r.cacheCreated),
      repeatedHookChars: sum((r) => r.repeatedHookChars), toolResultChars: sum((r) => r.toolResultChars),
      peakContext: rows.reduce((m, r) => Math.max(m, r.maxContext), 0),
    },
    sessions: sorted.slice(0, limit).map((r) => ({ ...r, bigToolResults: r.bigToolResults.slice(0, 5) })),
  }
}

export type RunScript = (args: string[]) => Promise<string>

const realRun: RunScript = (args) => new Promise((resolve, reject) => {
  // nice: the reading of many large transcripts must never slow the dashboard or the agents down.
  execFile('nice', ['-n', '19', process.execPath, join(PROJECT_ROOT, 'scripts', 'context-watch.mjs'), ...args],
    { timeout: 5 * 60_000, maxBuffer: 256 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(stdout)))
})

const file = (): string => join(STORE_DIR, 'context-watch.json')

/** The transcript folder of every agent that runs on its own config folder. The script alone only sees the home folder. */
export function agentProjectDirs(
  names: string[] = [MAIN_AGENT_ID, ...listAgentNames()],
  resolve: (name: string) => string | null = resolveAgentConfigDirForRead,
): string[] {
  const dirs = names.map((n) => resolve(n)).filter((d): d is string => !!d)
  return [...new Set(dirs.map((d) => join(d, 'projects')))]
}

export async function runContextWatch(run: RunScript = realRun, now = Date.now(), dirs: string[] = agentProjectDirs()): Promise<WatchSnapshot> {
  const sinceIso = new Date(now - WINDOW_MS).toISOString()
  const out = await run(['--json', '--since', sinceIso, ...dirs.flatMap((d) => ['--also', d])])
  const snap = summarize(JSON.parse(out) as WatchSession[], now, sinceIso)
  const tmp = file() + '.tmp'
  writeFileSync(tmp, JSON.stringify(snap))
  renameSync(tmp, file())
  return snap
}

export function readContextWatch(): WatchSnapshot | null {
  try { return existsSync(file()) ? (JSON.parse(readFileSync(file(), 'utf8')) as WatchSnapshot) : null } catch { return null }
}

/** Start-up pass a few minutes after boot, then every half hour; both wait while the machine is busy. */
export function startContextWatch(): { stop: () => void } {
  const tick = (): void => {
    runContextWatch().catch((err) => logger.warn({ err: err instanceof Error ? err.message : String(err) }, '[context-watch] run failed'))
  }
  const first = setTimeout(tick, 6 * 60_000)
  const every = gatedInterval('context-watch', tick, CONTEXT_WATCH_INTERVAL_MS)
  first.unref(); every.unref()
  return { stop: () => { clearTimeout(first); clearInterval(every) } }
}
