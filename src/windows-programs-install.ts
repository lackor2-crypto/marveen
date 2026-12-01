// #1041 (Boss TG 11245): the two Windows pieces a new install could only get by hand -- the code bridge's executor (two
// downloads and a pasted command) and PersistentWindows (the panel only said it was missing).
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { PROJECT_ROOT, STORE_DIR, WEB_PORT } from './config.js'
import { createInstallJob, psQuote } from './windows-install-job.js'

/** #1043: one install job per programmer ('' = the executor without a project), so one programmer's install neither
 *  blocks another's nor shows up as its result. */
const executorJobs = new Map<string, ReturnType<typeof createInstallJob>>()
export function executorJobFor(project = ''): ReturnType<typeof createInstallJob> {
  let job = executorJobs.get(project)
  if (!job) { job = createInstallJob(project ? `code-worker-${project}` : 'code-worker'); executorJobs.set(project, job) }
  return job
}
export const persistentWindowsJob = createInstallJob('persistent-windows')

export const EXECUTOR_TASK_NAME = 'MarvinCodeWorker'
export const EXECUTOR_FILES = ['marvin-code-worker.ps1', 'marvin-code-worker.cmd']

export interface ExecutorPlan {
  /** Folder of the two worker files, as Windows sees it. */
  sourceDir: string
  baseUrl: string
  /** The dashboard token file, as Windows sees it. The token itself is never put into the script. */
  tokenPath: string
  /** #1043: one programmer's own executor (the worker's -Project mode): its own task, settings folder and log.
   *  Empty / absent = the executor without a project. */
  project?: string
}

/** The same folder-safe form the worker makes of a project name (marvin-code-worker.ps1, ProjectKey). */
export const executorProjectKey = (project: string): string => project.replace(/[^A-Za-z0-9._-]/g, '_')

export const executorTaskName = (project = ''): string => (project ? `${EXECUTOR_TASK_NAME}-${project}` : EXECUTOR_TASK_NAME)

/**
 * Nothing of the owner's is overwritten: worker files that are already there stay (the worker updates itself), an existing
 * scheduled task stays, and a worker that is set up for ANOTHER Marveen stops the install instead of being re-pointed.
 */
export function executorInstallScript(plan: ExecutorPlan): string {
  const project = (plan.project ?? '').trim()
  // A name goes onto a command line and into a path: only the shape a programmer's name can have.
  if (project && !/^[a-z0-9_-]+$/.test(project)) throw new Error(`not a programmer name: ${project}`)
  return [
    "$ErrorActionPreference = 'Stop'",
    `$src = ${psQuote(plan.sourceDir)}`,
    `$base = ${psQuote(plan.baseUrl)}`,
    `$tokenPath = ${psQuote(plan.tokenPath)}`,
    "$dir = Join-Path $env:USERPROFILE 'marvin-code-worker'",
    "$state = Join-Path $env:LOCALAPPDATA 'marvin-code-worker'",
    ...(project ? [`$state = Join-Path $state ${psQuote('p-' + executorProjectKey(project))}`] : []),
    "$bridge = Join-Path $state 'bridge.json'",
    'if (Test-Path -LiteralPath $bridge) {',
    '  $saved = Get-Content -Raw -Encoding UTF8 -LiteralPath $bridge | ConvertFrom-Json',
    '  if (($saved.BaseUrl -and $saved.BaseUrl -ne $base) -or ($saved.TokenPath -and $saved.TokenPath -ne $tokenPath)) {',
    "    Write-Output ('BaseUrl: ' + $saved.BaseUrl); Write-Output ('TokenPath: ' + $saved.TokenPath); Write-Output 'MARVEEN:FAIL:OTHER_BRIDGE'; exit 3",
    '  }',
    '}',
    'New-Item -ItemType Directory -Force -Path $dir, $state | Out-Null',
    `foreach ($f in ${EXECUTOR_FILES.map(psQuote).join(', ')}) {`,
    '  $to = Join-Path $dir $f',
    '  if (-not (Test-Path -LiteralPath $to)) { Copy-Item -LiteralPath (Join-Path $src $f) -Destination $to }',
    '}',
    'if (-not (Test-Path -LiteralPath $bridge)) {',
    '  [System.IO.File]::WriteAllText($bridge, (@{ BaseUrl = $base; TokenPath = $tokenPath } | ConvertTo-Json -Compress), (New-Object System.Text.UTF8Encoding($false)))',
    '}',
    `$task = ${psQuote(executorTaskName(project))}`,
    'if (-not (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue)) {',
    "  $action = New-ScheduledTaskAction -Execute ('\"' + (Join-Path $dir 'marvin-code-worker.cmd') + '\"')" + (project ? ` -Argument ${psQuote('-Project ' + project)}` : ''),
    '  $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5)',
    '  $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name',
    '  $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive',
    '  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries',
    '  Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -Principal $principal -Settings $settings | Out-Null',
    '}',
    'Start-ScheduledTask -TaskName $task',
    "Write-Output 'MARVEEN:DONE'",
  ].join('\n')
}

export const PERSISTENT_WINDOWS_ID = 'kangyu-california.PersistentWindows'
export const PERSISTENT_WINDOWS_URL = 'https://github.com/kangyu-california/PersistentWindows/releases/latest'

export const PERSISTENT_WINDOWS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "if (-not (Get-Command winget -ErrorAction SilentlyContinue)) { Write-Output 'MARVEEN:FAIL:NO_WINGET'; exit 3 }",
  `winget install --id ${PERSISTENT_WINDOWS_ID} --exact --source winget --silent --accept-package-agreements --accept-source-agreements`,
  "if ($LASTEXITCODE -ne 0) { Write-Output 'MARVEEN:FAIL:WINGET'; exit 4 }",
  "Write-Output 'MARVEEN:DONE'",
].join('\n')

const run = promisify(execFile)

/** The paths and address the Windows side needs, for THIS install. */
export async function executorPlan(host: 'wsl' | 'windows'): Promise<ExecutorPlan> {
  const toWindows = async (p: string): Promise<string> =>
    host === 'windows' ? p : (await run('wslpath', ['-w', p], { timeout: 10_000 })).stdout.trim()
  return {
    sourceDir: await toWindows(join(PROJECT_ROOT, 'scripts', 'windows')),
    // The executor runs on this computer, so the loopback address -- not the address the page happens to be opened on.
    baseUrl: `http://127.0.0.1:${WEB_PORT}`,
    tokenPath: await toWindows(join(STORE_DIR, '.dashboard-token')),
  }
}
