// #1043 (Boss TG 11320-11342): every VS Code programmer has its OWN executor program. Marveen installs it itself, and a
// programmer is moved onto it only once it has really checked in -- until then the one that served it keeps serving,
// so no message waits on an install that may fail.
import { logger } from '../logger.js'
import { canInstallHere, probeThisMachine } from '../vscode-setup.js'
import { executorInstallScript, executorJobFor, executorPlan } from '../windows-programs-install.js'
import { getCodeSession, listCodeSessions } from './code-bridge-store.js'
import { getCodeProjectSettings, saveCodeProjectSettings } from './code-bridge-project-settings.js'

export type OwnExecutorStart = 'started' | 'already_running' | 'not_supported'

/** Start the install of one programmer's executor ('' = the one without a project). Throws if it cannot be prepared. */
export async function startExecutorInstall(project: string): Promise<OwnExecutorStart> {
  const host = (await probeThisMachine()).host
  if ((host !== 'wsl' && host !== 'windows') || !canInstallHere(host)) return 'not_supported'
  const script = executorInstallScript({ ...(await executorPlan(host)), project })
  return executorJobFor(project).start(script) ? 'started' : 'already_running'
}

/** A project executor has checked in: from now on its programmer is served by it. Does nothing for an unknown name
 *  (the create form installs the executor before the programmer exists) or when already switched. */
export function adoptOwnExecutor(project: string): boolean {
  if (!project || !getCodeSession(project) || getCodeProjectSettings(project).ownWorker) return false
  const out = saveCodeProjectSettings(project, { ownWorker: true })
  if ('error' in out) return false
  logger.info({ project }, 'code-bridge: the programmer now runs on its own executor')
  return true
}

export const PROVISION_POLL_MS = 2000

/** The programmers still served by someone else's executor get their own installed, one after another (they share the
 *  worker files). Nothing is removed or switched here: adoptOwnExecutor switches each one when its own checks in.
 *  Safe to repeat: the script keeps what is already there and only starts the task. */
export async function provisionOwnExecutors(
  start: (project: string) => Promise<OwnExecutorStart> = startExecutorInstall,
  pollMs = PROVISION_POLL_MS,
): Promise<string[]> {
  const started: string[] = []
  for (const { project } of listCodeSessions()) {
    if (getCodeProjectSettings(project).ownWorker) continue
    try {
      const out = await start(project)
      if (out === 'not_supported') return started
      started.push(project)
      while (executorJobFor(project).state().running) await new Promise((ok) => setTimeout(ok, pollMs))
    } catch (err) {
      logger.warn({ err, project }, 'code-bridge: could not install the own executor of this programmer')
    }
  }
  return started
}
