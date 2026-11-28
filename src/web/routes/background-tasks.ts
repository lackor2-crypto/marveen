import { randomBytes } from 'node:crypto'
import { isAgentUnableToWork } from '../agent-able-to-work.js'
import { pickLiveStandIn } from '../agent-live-gate-runner.js'
import { ol } from '../../owner-lang.js'
import { execSync, execFileSync, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  createBackgroundTaskAtomic, finishBackgroundTask, getBackgroundTasks,
  getBackgroundTask, getRunningBackgroundTasks, markOrphanedTasksFailed,
  type BackgroundTask,
} from '../../db.js'
import { makeLazyBinResolver } from '../../platform.js'
import { APP_TZ } from '../../config.js'
import { logger } from '../../logger.js'
import { readBody, json } from '../http-helpers.js'
import type { RouteContext } from './types.js'
import { exactTmuxTarget } from '../tmux-target.js'
import { agentSpawnConfigDir, FLEET_OAUTH_TOKEN_PATH } from '../agent-process.js'
import { yearKeyShellExport } from '../claude-year-key.js'
import { channelProbeStateEnv } from '../mcp-probe-env.js'

const TMUX = makeLazyBinResolver('tmux')
const CLAUDE = makeLazyBinResolver('claude')
const MAX_CONCURRENT = 3
const TIMEOUT_MS = 30 * 60 * 1000

const execFileAsync = promisify(execFile)
const TZ = APP_TZ  // install zone (config.APP_TZ); was hardcoded Europe/Budapest

function bgSessionName(id: string): string {
  return `bg-${id}`
}

async function isBgSessionAlive(session: string): Promise<boolean> {
  try {
    const out = (await execFileAsync(TMUX(), ['list-sessions', '-F', '#{session_name}'], { timeout: 3000, encoding: 'utf-8' })).stdout
    return out.split('\n').some(l => l.trim() === session)
  } catch {
    return false
  }
}

async function captureSession(session: string): Promise<string | null> {
  try {
    return (await execFileAsync(TMUX(), ['capture-pane', '-t', exactTmuxTarget(session), '-p', '-S', '-500'], { timeout: 5000, encoding: 'utf-8' })).stdout
  } catch {
    return null
  }
}

async function killSession(session: string): Promise<void> {
  try {
    await execFileAsync(TMUX(), ['kill-session', '-t', exactTmuxTarget(session)], { timeout: 3000 })
  } catch { /* already dead */ }
}

/**
 * Everything about HOW a background task is launched, as one pure value.
 *
 * Extracted so the launch decision is testable by calling it, rather than by a
 * regex over this file: a source scan cannot tell which of several occurrences
 * of a variable actually reached the child (that mistake is written up in
 * mcp-probe-channel-isolation.test.ts).
 */
export function buildBackgroundTaskSpawn(
  agentId: string,
  session: string,
  claudeBin: string,
): { tmuxArgs: string[]; configDir: string | null } {
  // The agent's OWN Claude login. Without this every background task ran on the
  // install default no matter which agent the UI attributed it to -- it took an
  // agentId and then ignored it for authentication (Boss, 2026-09-02).
  const spawn = agentSpawnConfigDir(agentId)
  // $(cat) at run time, exactly like the interactive launcher: the secret never
  // lands in the command string, so it cannot show up in `ps` or in a log.
  // #1004: a fleet-isolated dir is not an account of its own, hence the null.
  const configEnv = (spawn.configDir
    ? `export CLAUDE_CONFIG_DIR="${spawn.configDir}" && ` +
      (spawn.useFleetToken ? `export CLAUDE_CODE_OAUTH_TOKEN="$(cat '${FLEET_OAUTH_TOKEN_PATH}')" && ` : '')
    : '') + yearKeyShellExport(spawn.useFleetToken ? null : spawn.configDir)
  const shellCmd = [
    `export PATH="/opt/homebrew/bin:$HOME/.bun/bin:/usr/local/bin:/usr/bin:/bin:$PATH"`,
    `${configEnv}${claudeBin} -p "$BG_PROMPT" --output-format text 2>&1`,
  ].join(' && ')

  // Channel isolation, precautionary. MEASURED 2026-09-02: `claude -p` does not
  // load the channel plugin (probe run, rc=0, no state dir created, live bot.pid
  // untouched) even though the shared root has telegram enabled -- so this
  // changes nothing today. It is here because the line above just gave this
  // spawn a CLAUDE_CONFIG_DIR, and CLAUDE_CONFIG_DIR is half of how the plugin
  // picks its state dir: the day headless mode does load plugins, an
  // uninsulated background task would SIGTERM the agent's own poller.
  const envArgs: string[] = []
  for (const [key, value] of Object.entries(channelProbeStateEnv())) {
    envArgs.push('-e', `${key}=${value}`)
  }

  return {
    configDir: spawn.configDir,
    tmuxArgs: [
      'new-session', '-d', '-s', session, '-x', '200', '-y', '50',
      ...envArgs,
      `${shellCmd}; echo '___BG_DONE___'; sleep 5`,
    ],
  }
}

export function spawnBackgroundTask(agentId: string, prompt: string): BackgroundTask | { error: string } {
  // #1008: a signed-out or out-of-quota account runs nothing; a live one does it now.
  let runAs = agentId
  if (isAgentUnableToWork(agentId)) {
    const standIn = pickLiveStandIn([agentId])
    if (!standIn) {
      return { error: ol(
        `Nem indítottam el: ${agentId} fiókja most nem tud dolgozni (nincs bejelentkezve vagy elfogyott a kerete), és nincs másik élő fiók. Jelentkeztess be egy fiókot a Fiókok oldalon.`,
        `Not started: the account of ${agentId} cannot work right now (signed out or out of quota) and no other account is live. Sign an account in on the Accounts page.`,
      ) }
    }
    runAs = standIn
    logger.warn({ agentId, runAs }, 'Background task runs on a live account instead')
  }

  const id = randomBytes(4).toString('hex').toUpperCase()
  const session = bgSessionName(id)

  const task = createBackgroundTaskAtomic(id, agentId, prompt, session, MAX_CONCURRENT)
  if (!task) {
    return { error: `Maximum ${MAX_CONCURRENT} egyidejű háttérfeladat ágensenként.` }
  }

  const { tmuxArgs } = buildBackgroundTaskSpawn(runAs, session, CLAUDE())

  try {
    execFileSync(TMUX(), tmuxArgs, {
      timeout: 5000,
      env: { ...process.env, BG_PROMPT: prompt },
    })
  } catch (err) {
    logger.error({ err, id, session }, 'Failed to spawn background task tmux session')
    finishBackgroundTask(id, 'failed', '(spawn failed)')
    return { error: 'Nem sikerült elindítani a háttérfeladatot' }
  }

  logger.info({ id, agentId, session, prompt: prompt.slice(0, 100) }, 'Background task started')

  setTimeout(() => checkAndFinalize(id), TIMEOUT_MS)
  pollUntilDone(id)

  return task
}

function pollUntilDone(id: string): void {
  const interval = setInterval(async () => {
    const task = getBackgroundTask(id)
    if (!task || task.status !== 'running') {
      clearInterval(interval)
      return
    }

    const session = task.tmux_session
    if (!session) { clearInterval(interval); return }

    if (!(await isBgSessionAlive(session))) {
      const output = '(session ended)'
      finishBackgroundTask(id, 'done', output)
      logger.info({ id }, 'Background task session ended')
      clearInterval(interval)
      return
    }

    const pane = await captureSession(session)
    if (pane && pane.includes('___BG_DONE___')) {
      const output = pane.replace(/___BG_DONE___[\s\S]*$/, '').trim()
      finishBackgroundTask(id, 'done', output)
      await killSession(session)
      logger.info({ id }, 'Background task completed')
      clearInterval(interval)
    }
  }, 10_000)
}

async function checkAndFinalize(id: string): Promise<void> {
  const task = getBackgroundTask(id)
  if (!task || task.status !== 'running') return

  const session = task.tmux_session
  const output = session ? await captureSession(session) : null
  finishBackgroundTask(id, 'timeout', output?.trim() || '(timeout)')
  if (session) await killSession(session)
  logger.warn({ id }, 'Background task timed out after 30 minutes')
}

export async function sweepOrphanedBackgroundTasks(): Promise<void> {
  const running = getRunningBackgroundTasks()
  let orphaned = 0
  for (const task of running) {
    if (!task.tmux_session || !(await isBgSessionAlive(task.tmux_session))) {
      const output = task.tmux_session ? await captureSession(task.tmux_session) : null
      finishBackgroundTask(task.id, 'failed', output?.trim() || '(orphaned on restart)')
      orphaned++
    } else {
      setTimeout(() => checkAndFinalize(task.id), TIMEOUT_MS)
      pollUntilDone(task.id)
    }
  }
  if (orphaned) logger.info({ orphaned }, 'Swept orphaned background tasks on startup')
}

const TASK_ID_RE = /^\/api\/background-tasks\/([A-F0-9]{8})$/

export async function tryHandleBackgroundTasks(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method, url } = ctx

  if (path === '/api/background-tasks' && method === 'POST') {
    const body = await readBody(req)
    const data = JSON.parse(body.toString()) as { agent_id: string; prompt: string }
    if (!data.prompt?.trim()) {
      json(res, { error: 'Prompt megadása kötelező' }, 400)
      return true
    }
    if (!data.agent_id?.trim()) {
      json(res, { error: 'Agent ID megadása kötelező' }, 400)
      return true
    }

    const result = spawnBackgroundTask(data.agent_id.trim(), data.prompt.trim())
    if ('error' in result) {
      json(res, { error: result.error }, 429)
      return true
    }
    json(res, result, 201)
    return true
  }

  if (path === '/api/background-tasks' && method === 'GET') {
    const agentId = url.searchParams.get('agent') || undefined
    const all = url.searchParams.get('all') === 'true'
    const tasks = getBackgroundTasks(agentId, all)
    const formatted = tasks.map(t => ({
      ...t,
      started_label: new Date(t.started_at * 1000).toLocaleString('hu-HU', { timeZone: TZ }),
      finished_label: t.finished_at ? new Date(t.finished_at * 1000).toLocaleString('hu-HU', { timeZone: TZ }) : null,
    }))
    json(res, formatted)
    return true
  }

  const taskMatch = path.match(TASK_ID_RE)
  if (taskMatch && method === 'GET') {
    const task = getBackgroundTask(taskMatch[1])
    if (!task) { json(res, { error: 'Háttérfeladat nem található' }, 404); return true }

    let liveOutput: string | null = null
    if (task.status === 'running' && task.tmux_session) {
      liveOutput = await captureSession(task.tmux_session)
    }

    json(res, {
      ...task,
      liveOutput,
      started_label: new Date(task.started_at * 1000).toLocaleString('hu-HU', { timeZone: TZ }),
      finished_label: task.finished_at ? new Date(task.finished_at * 1000).toLocaleString('hu-HU', { timeZone: TZ }) : null,
    })
    return true
  }

  if (taskMatch && method === 'DELETE') {
    const task = getBackgroundTask(taskMatch[1])
    if (!task) { json(res, { error: 'Háttérfeladat nem található' }, 404); return true }
    const output = task.tmux_session ? await captureSession(task.tmux_session) : null
    if (task.status === 'running' && task.tmux_session) {
      await killSession(task.tmux_session)
    }
    finishBackgroundTask(task.id, 'failed', output?.trim() || '(cancelled)')
    json(res, { ok: true })
    return true
  }

  return false
}
