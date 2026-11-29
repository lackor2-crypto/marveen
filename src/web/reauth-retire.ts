// #1023: a sign-in done from the dashboard runs in its own tmux window, so no
// success line ever reaches the agent's pane and the old failure line kept the
// red bar up until it scrolled away. When a sign-in finishes, the failure lines
// visible at that moment in the panes of THAT account are retired.
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { MAIN_AGENT_ID, STORE_DIR } from '../config.js'
import { logger } from '../logger.js'
import { makeLazyBinResolver } from '../platform.js'
import { atomicWriteFileSync } from './atomic-write.js'
import { listAgentNames } from './agent-config.js'
import { agentSessionName } from './agent-process.js'
import { resolveAgentConfigDir } from './claude-plans.js'
import { MAIN_CHANNELS_SESSION } from './main-agent.js'
import { exactTmuxTarget } from './tmux-target.js'
import { retireTranscriptFailure, retiredTranscriptFailures, restoreRetiredFailures } from './reauth-detect.js'

const RETIRED_PATH = join(STORE_DIR, 'reauth-retired.json')
const TMUX = makeLazyBinResolver('tmux')

export interface RetireDeps {
  sessions: () => { session: string; configDir: string | null }[]
  capture: (session: string) => Promise<string | null>
  save: (retired: string[][]) => void
}

// A restart (every deploy is one) must not bring a retired line back. A missing
// file is the normal state of a fresh install.
try {
  restoreRetiredFailures(JSON.parse(readFileSync(RETIRED_PATH, 'utf-8')))
} catch (err) {
  if ((err as NodeJS.ErrnoException).code !== 'ENOENT') logger.warn({ err }, 'reauth-retire: the saved list is unreadable')
}

const liveDeps: RetireDeps = {
  sessions: () => [
    { session: MAIN_CHANNELS_SESSION, configDir: resolveAgentConfigDir(MAIN_AGENT_ID).configDir },
    ...listAgentNames()
      .filter((name) => name !== MAIN_AGENT_ID)
      .map((name) => ({ session: agentSessionName(name), configDir: resolveAgentConfigDir(name).configDir })),
  ],
  capture: (session) => new Promise((done) => {
    execFile(TMUX(), ['capture-pane', '-t', exactTmuxTarget(session), '-p'], { timeout: 3000 },
      (err, stdout) => done(err ? null : String(stdout)))
  }),
  save: (retired) => atomicWriteFileSync(RETIRED_PATH, JSON.stringify(retired)),
}

const accountKey = (configDir: string | null) => resolve(configDir || join(homedir(), '.claude'))

/** Returns how many panes had a failure line retired. Never fails the sign-in. */
export async function retireReauthFailuresAfterLogin(configDir: string | null, deps: RetireDeps = liveDeps): Promise<number> {
  let retired = 0
  try {
    for (const s of deps.sessions()) {
      if (accountKey(s.configDir) !== accountKey(configDir)) continue
      const pane = await deps.capture(s.session)
      if (pane && retireTranscriptFailure(pane)) retired++
    }
    if (retired) deps.save(retiredTranscriptFailures())
  } catch (err) {
    logger.warn({ err }, 'reauth-retire: could not retire the old failure lines')
  }
  return retired
}
