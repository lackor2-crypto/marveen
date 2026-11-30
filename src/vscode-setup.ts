// #1040 (Boss TG 11209): the VS Code external programmer needs VS Code and its Claude Code extension on the machine, and a
// new user could not know that. This module answers "are they here?" and installs them from the dashboard on Windows.
//
// Three answers, never two: "no" means we looked where it would be and it is not there; "unknown" means we could not look
// (an unreadable Windows drive). All disk checks are async: /mnt/c is slow from WSL and must not stall the dashboard.
import { spawn } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, type WriteStream } from 'node:fs'
import { access, readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { STORE_DIR } from './config.js'
import { logger } from './logger.js'
import { WINDOWS_POWERSHELL } from './windows-claude-updater.js'

export type Presence = 'yes' | 'no' | 'unknown'
/** The operating system the user sits at. `wsl` = Marveen in WSL, VS Code on the Windows around it. */
export type VsCodeHost = 'wsl' | 'windows' | 'mac' | 'linux'

export const VSCODE_DOWNLOAD_URL = 'https://code.visualstudio.com/download'
export const CLAUDE_EXTENSION_ID = 'anthropic.claude-code'
export const CLAUDE_EXTENSION_URL = 'https://marketplace.visualstudio.com/items?itemName=anthropic.claude-code'
export const VSCODE_INSTALL_LOG = join(STORE_DIR, 'vscode-install.log')

export interface VsCodeProbe {
  host: VsCodeHost
  vscode: Presence
  extension: Presence
}

export interface ProbeDeps {
  host: VsCodeHost
  env: Record<string, string | undefined>
  home: string
  /** Rejects with a code: ENOENT = not there, anything else = could not look. */
  access(path: string): Promise<void>
  readdir(path: string): Promise<string[]>
}

export function detectVsCodeHost(platform: string = process.platform, env: Record<string, string | undefined> = process.env, procVersion?: string): VsCodeHost {
  if (platform === 'win32') return 'windows'
  if (platform === 'darwin') return 'mac'
  if (env['WSL_DISTRO_NAME'] || env['WSL_INTEROP']) return 'wsl'
  return /microsoft/i.test(procVersion ?? '') ? 'wsl' : 'linux'
}

const missing = (e: unknown): boolean => {
  const code = (e as NodeJS.ErrnoException)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

async function look(deps: ProbeDeps, paths: string[]): Promise<Presence> {
  let blind = false
  for (const p of paths) {
    try { await deps.access(p); return 'yes' } catch (e) { if (!missing(e)) blind = true }
  }
  return blind ? 'unknown' : 'no'
}

/** The places to look: program files and one `.vscode/extensions` per user who could be sitting at the machine. */
async function places(deps: ProbeDeps): Promise<{ programs: string[]; extensionDirs: string[]; blind: boolean }> {
  if (deps.host === 'mac') {
    return {
      programs: ['/Applications/Visual Studio Code.app', join(deps.home, 'Applications', 'Visual Studio Code.app')],
      extensionDirs: [join(deps.home, '.vscode', 'extensions')], blind: false,
    }
  }
  if (deps.host === 'linux') {
    return {
      programs: ['/usr/bin/code', '/usr/local/bin/code', '/usr/share/code/bin/code', '/snap/bin/code', '/var/lib/flatpak/exports/bin/com.visualstudio.code'],
      extensionDirs: [join(deps.home, '.vscode', 'extensions')], blind: false,
    }
  }
  if (deps.host === 'windows') {
    const local = deps.env['LOCALAPPDATA'] || join(deps.home, 'AppData', 'Local')
    const programs = [join(local, 'Programs', 'Microsoft VS Code', 'Code.exe')]
    for (const k of ['ProgramFiles', 'ProgramFiles(x86)']) if (deps.env[k]) programs.push(join(deps.env[k]!, 'Microsoft VS Code', 'Code.exe'))
    return { programs, extensionDirs: [join(deps.home, '.vscode', 'extensions')], blind: false }
  }
  const programs = ['/mnt/c/Program Files/Microsoft VS Code/Code.exe', '/mnt/c/Program Files (x86)/Microsoft VS Code/Code.exe']
  const extensionDirs: string[] = []
  let users: string[]
  try { users = await deps.readdir('/mnt/c/Users') } catch { return { programs, extensionDirs, blind: true } }
  for (const u of users) {
    if (/^(public|default|default user|all users|desktop\.ini)$/i.test(u)) continue
    programs.push(`/mnt/c/Users/${u}/AppData/Local/Programs/Microsoft VS Code/Code.exe`)
    extensionDirs.push(`/mnt/c/Users/${u}/.vscode/extensions`)
  }
  return { programs, extensionDirs, blind: false }
}

export async function probeVsCode(deps: ProbeDeps = realDeps()): Promise<VsCodeProbe> {
  const { programs, extensionDirs, blind } = await places(deps)
  let vscode = await look(deps, programs)
  if (blind && vscode === 'no') vscode = 'unknown'
  let extension: Presence = blind ? 'unknown' : 'no'
  for (const dir of extensionDirs) {
    try {
      if ((await deps.readdir(dir)).some((n) => n.toLowerCase().startsWith(CLAUDE_EXTENSION_ID + '-'))) { extension = 'yes'; break }
    } catch (e) { if (!missing(e)) extension = 'unknown' }
  }
  return { host: deps.host, vscode, extension }
}

let procVersionCache: string | null = null
async function procVersion(): Promise<string> {
  if (procVersionCache === null) procVersionCache = await readFile('/proc/version', 'utf8').catch(() => '')
  return procVersionCache
}

function realDeps(host: VsCodeHost = detectVsCodeHost()): ProbeDeps {
  return { host, env: process.env, home: homedir(), access: (p) => access(p), readdir: (p) => readdir(p) }
}

export async function probeThisMachine(): Promise<VsCodeProbe> {
  return probeVsCode(realDeps(detectVsCodeHost(process.platform, process.env, await procVersion())))
}

/** Can the dashboard run the installer itself? Only where Windows PowerShell is reachable; elsewhere the page gives the download link. */
export function canInstallHere(host: VsCodeHost, exists: (p: string) => boolean = existsSync): boolean {
  if (host === 'windows') return true
  return host === 'wsl' && exists(WINDOWS_POWERSHELL)
}

/**
 * The PowerShell the install runs: VS Code through winget (Windows' own package manager, per-user, no admin prompt needed
 * for the user installer), then the Claude Code extension through VS Code's own command. Each step is skipped when its
 * result is already there, and a failed step ends with a non-zero exit code and its own message in the log.
 */
export const INSTALL_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'function Find-Code { @("$env:LOCALAPPDATA\\Programs\\Microsoft VS Code\\bin\\code.cmd", "$env:ProgramFiles\\Microsoft VS Code\\bin\\code.cmd") | Where-Object { Test-Path $_ } | Select-Object -First 1 }',
  '$code = Find-Code',
  'if (-not $code) {',
  "  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) { Write-Output 'MARVEEN:NO_WINGET'; exit 3 }",
  "  Write-Output 'MARVEEN:INSTALLING_VSCODE'",
  '  winget install --id Microsoft.VisualStudioCode --exact --source winget --silent --accept-package-agreements --accept-source-agreements',
  '  $code = Find-Code',
  "  if (-not $code) { Write-Output 'MARVEEN:VSCODE_FAILED'; exit 4 }",
  '}',
  "Write-Output 'MARVEEN:INSTALLING_EXTENSION'",
  `& $code --install-extension ${CLAUDE_EXTENSION_ID}`,
  "if ($LASTEXITCODE -ne 0) { Write-Output 'MARVEEN:EXTENSION_FAILED'; exit 5 }",
  "Write-Output 'MARVEEN:DONE'",
].join('\n')

export type InstallFailure = 'no_winget' | 'vscode_failed' | 'extension_failed' | 'did_not_start' | 'timeout' | 'other'

export interface InstallState {
  running: boolean
  /** Which step the installer announced last. */
  step: 'vscode' | 'extension' | null
  /** null = no run finished since the dashboard started. */
  ok: boolean | null
  failure: InstallFailure | null
  /** The end of what the installer really printed, so a failure is shown, not guessed. */
  detail: string | null
}

let state: InstallState = { running: false, step: null, ok: null, failure: null, detail: null }
export const installState = (): InstallState => ({ ...state })

/** What the installer's output and exit code mean. */
export function readInstallOutput(output: string, exitCode: number): Pick<InstallState, 'ok' | 'failure' | 'detail'> {
  if (exitCode === 0 && output.includes('MARVEEN:DONE')) return { ok: true, failure: null, detail: null }
  const failure: InstallFailure = output.includes('MARVEEN:NO_WINGET') ? 'no_winget'
    : output.includes('MARVEEN:VSCODE_FAILED') ? 'vscode_failed'
    : output.includes('MARVEEN:EXTENSION_FAILED') ? 'extension_failed' : 'other'
  const detail = output.split(/\r?\n/).filter((l) => l.trim() && !l.startsWith('MARVEEN:')).slice(-8).join('\n')
  return { ok: false, failure, detail: detail || null }
}

export interface InstallProcess {
  onData(cb: (chunk: string) => void): void
  onEnd(cb: (exitCode: number, error?: string) => void): void
  kill(): void
}

function spawnInstaller(): InstallProcess {
  const exe = process.platform === 'win32' ? 'powershell.exe' : WINDOWS_POWERSHELL
  // -EncodedCommand: the script arrives whole, no quoting layer between Linux and Windows can change it.
  const child = spawn(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(INSTALL_SCRIPT, 'utf16le').toString('base64')], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  return {
    onData(cb) { for (const s of [child.stdout, child.stderr]) { s.setEncoding('utf8'); s.on('data', cb) } },
    onEnd(cb) { child.on('error', (e) => cb(-1, e.message)); child.on('close', (c) => cb(c ?? -1)) },
    kill() { child.kill() },
  }
}

/** The download of VS Code can take long on a slow line; only a run that is clearly hung is ended. */
const INSTALL_TIMEOUT_MS = 30 * 60 * 1000

export type StartInstallResult = { ok: true; alreadyRunning?: boolean } | { ok: false; code: 'not_supported' }

export function startVsCodeInstall(
  host: VsCodeHost,
  opts: { spawn?: () => InstallProcess; supported?: boolean; logPath?: string } = {},
): StartInstallResult {
  if (!(opts.supported ?? canInstallHere(host))) return { ok: false, code: 'not_supported' }
  if (state.running) return { ok: true, alreadyRunning: true }
  state = { running: true, step: null, ok: null, failure: null, detail: null }
  let output = ''
  let log: WriteStream | null = null
  try {
    const logPath = opts.logPath ?? VSCODE_INSTALL_LOG
    mkdirSync(dirname(logPath), { recursive: true })
    log = createWriteStream(logPath)
    log.on('error', () => { log = null })
  } catch { /* the page still gets the tail */ }
  let finished = false
  const finish = (r: Pick<InstallState, 'ok' | 'failure' | 'detail'>) => {
    if (finished) return
    finished = true
    state = { running: false, step: null, ...r }
    log?.end()
    if (r.ok) logger.info('vscode-setup: install finished')
    else logger.warn({ failure: r.failure }, 'vscode-setup: install failed')
  }
  try {
    const child = (opts.spawn ?? spawnInstaller)()
    const timer = setTimeout(() => { child.kill(); finish({ ok: false, failure: 'timeout', detail: null }) }, INSTALL_TIMEOUT_MS)
    timer.unref?.()
    child.onData((chunk) => {
      output = (output + chunk).slice(-20_000)
      log?.write(chunk)
      const ext = output.lastIndexOf('MARVEEN:INSTALLING_EXTENSION')
      const vs = output.lastIndexOf('MARVEEN:INSTALLING_VSCODE')
      if (ext >= 0 || vs >= 0) state.step = ext > vs ? 'extension' : 'vscode'
    })
    child.onEnd((code, error) => {
      clearTimeout(timer)
      finish(error ? { ok: false, failure: 'did_not_start', detail: error } : readInstallOutput(output, code))
    })
  } catch (e) {
    finish({ ok: false, failure: 'did_not_start', detail: e instanceof Error ? e.message : String(e) })
  }
  return { ok: true }
}

/** Only for tests. */
export function _resetVsCodeInstall(): void { state = { running: false, step: null, ok: null, failure: null, detail: null } }
