// The one source of the --autocompact launch flag for every dashboard launch
// path (sub-agents, main-session respawn, background worker), #1063.
import { execFile, execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { AUTOCOMPACT_TOKENS, STORE_DIR } from '../config.js'
import { logger } from '../logger.js'
import { makeLazyBinResolver } from '../platform.js'
import { createAutocompactProbe, binIdentityOf, type HelpRun } from './autocompact-probe.js'

const claudeLaunchPath = makeLazyBinResolver('claude')

// --autocompact is Claude Code's own mid-turn compaction window, and it is the
// only ceiling that works while an agent is busy. Probe the installed CLI once
// before using it: an unknown flag would make every agent fail to start, and a
// context-size convenience must never be able to take the fleet down. Cached
// for the process lifetime -- the binary does not change under us.
// `claude --help` can take many seconds on a loaded machine; see autocompact-probe.ts (#885) for how the
// answer is remembered on disk and warmed in the background so a restart does not freeze the dashboard.
const isTimeout = (e: unknown) => {
  const x = e as { killed?: boolean; signal?: string; code?: string } | null
  return !!x && (x.killed === true || x.signal === 'SIGTERM' || x.code === 'ETIMEDOUT')
}
const autocompactProbe = createAutocompactProbe({
  binIdentity: () => { try { return binIdentityOf(claudeLaunchPath()) } catch { return null } },
  cacheFile: join(STORE_DIR, '.autocompact-probe.json'),
  runHelpAsync: () => new Promise<HelpRun>((resolve) => {
    try {
      execFile(claudeLaunchPath(), ['--help'], { encoding: 'utf-8', timeout: 20_000 }, (err, stdout) =>
        resolve({ ok: !err, timedOut: !!err && isTimeout(err), stdout: String(stdout ?? '') }))
    } catch { resolve({ ok: false, timedOut: true, stdout: '' }) }
  }),
  runHelpSync: () => {
    try {
      return { ok: true, timedOut: false, stdout: execFileSync(claudeLaunchPath(), ['--help'], { encoding: 'utf-8', timeout: 20_000 }) }
    } catch (e) { return { ok: false, timedOut: isTimeout(e), stdout: '' } }
  },
})
if (AUTOCOMPACT_TOKENS > 0) void autocompactProbe.warm()

let _autocompactLogged = false
export function autocompactFlag(): string {
  if (AUTOCOMPACT_TOKENS <= 0) return ''
  const supported = autocompactProbe.get()
  if (!supported && !_autocompactLogged) {
    _autocompactLogged = true
    logger.info('claude CLI has no --autocompact flag; relying on the gate and the end-of-turn hook alone')
  }
  return supported ? `--autocompact ${AUTOCOMPACT_TOKENS} ` : ''
}
