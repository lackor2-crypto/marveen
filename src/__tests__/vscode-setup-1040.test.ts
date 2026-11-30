// #1040 (Boss TG 11209): a new user could not find the VS Code external programmer. These pin what makes it findable and
// honest: the check says "unknown" (never "no") when it cannot look, the install result comes from the installer's own
// words, and the offer is reachable from the plus button, the setup wizard and the first run.
import { describe, it, expect, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import {
  probeVsCode, readInstallOutput, startVsCodeInstall, installState, canInstallHere, detectVsCodeHost, INSTALL_SCRIPT, _resetVsCodeInstall,
  type ProbeDeps, type InstallProcess,
} from '../vscode-setup.js'
import { SETUP_ITEMS } from '../web/setup-wizard-registry.js'

const err = (code: string) => Object.assign(new Error(code), { code })
/** A fake disk: `files` exist, `dirs` list, everything else is ENOENT (or `fail`). */
function disk(host: ProbeDeps['host'], files: string[], dirs: Record<string, string[]>, fail = 'ENOENT'): ProbeDeps {
  return {
    host, env: {}, home: '/home/u',
    access: async (p) => { if (!files.includes(p)) throw err(fail) },
    readdir: async (p) => { const d = dirs[p]; if (!d) throw err(fail); return d },
  }
}
const EXE = '/mnt/c/Users/Ann/AppData/Local/Programs/Microsoft VS Code/Code.exe'

describe('is VS Code on this machine', () => {
  it('finds a per-user install and the Claude Code extension on the Windows side of WSL', async () => {
    const r = await probeVsCode(disk('wsl', [EXE], { '/mnt/c/Users': ['Public', 'Ann'], '/mnt/c/Users/Ann/.vscode/extensions': ['anthropic.claude-code-2.1.0-win32-x64'] }))
    expect(r).toEqual({ host: 'wsl', vscode: 'yes', extension: 'yes' })
  })
  it('a clean Windows says no', async () => {
    expect(await probeVsCode(disk('wsl', [], { '/mnt/c/Users': ['Ann'] }))).toMatchObject({ vscode: 'no', extension: 'no' })
  })
  it('an unreadable Windows drive says unknown, never no', async () => {
    expect(await probeVsCode(disk('wsl', [], {}, 'EACCES'))).toMatchObject({ vscode: 'unknown', extension: 'unknown' })
    expect(await probeVsCode(disk('wsl', [], {}, 'ENOENT'))).toMatchObject({ vscode: 'unknown' }) // /mnt/c not mounted
  })
  it('looks in the right place on a Mac and tells WSL from Linux', async () => {
    expect(await probeVsCode(disk('mac', ['/Applications/Visual Studio Code.app'], {}))).toMatchObject({ vscode: 'yes', extension: 'no' })
    expect(detectVsCodeHost('linux', {}, 'Linux version 6 microsoft-standard-WSL2')).toBe('wsl')
    expect(detectVsCodeHost('linux', {}, 'Linux version 6 generic')).toBe('linux')
  })
  it('installs by itself only where Windows PowerShell is reachable', () => {
    expect(canInstallHere('wsl', () => true)).toBe(true)
    expect(canInstallHere('wsl', () => false)).toBe(false)
    expect(canInstallHere('mac', () => true)).toBe(false)
  })
})

describe('the install from the page', () => {
  let dir = ''
  afterEach(() => { _resetVsCodeInstall(); if (dir) rmSync(dir, { recursive: true, force: true }) })
  function fake() {
    let data: (c: string) => void = () => {}
    let end: (c: number, e?: string) => void = () => {}
    let started = 0
    const proc: InstallProcess = { onData: (cb) => { data = cb }, onEnd: (cb) => { end = cb }, kill: () => {} }
    dir = mkdtempSync(join(tmpdir(), 'vsc-'))
    return { opts: { supported: true, logPath: join(dir, 'log'), spawn: () => { started++; return proc } }, data: (c: string) => data(c), end: (c: number, e?: string) => end(c, e), started: () => started }
  }
  it('shows the step it is on, starts once, and reports success from the installer', () => {
    const f = fake()
    expect(startVsCodeInstall('wsl', f.opts)).toEqual({ ok: true })
    expect(startVsCodeInstall('wsl', f.opts)).toEqual({ ok: true, alreadyRunning: true })
    expect(f.started()).toBe(1)
    f.data('MARVEEN:INSTALLING_VSCODE\n'); expect(installState().step).toBe('vscode')
    f.data('MARVEEN:INSTALLING_EXTENSION\n'); expect(installState().step).toBe('extension')
    f.data('MARVEEN:DONE\n'); f.end(0)
    expect(installState()).toMatchObject({ running: false, ok: true, failure: null })
  })
  it('names the failure and keeps the installer\'s own words', () => {
    expect(readInstallOutput('MARVEEN:NO_WINGET\n', 3)).toMatchObject({ ok: false, failure: 'no_winget' })
    expect(readInstallOutput('MARVEEN:INSTALLING_VSCODE\nNo package found\nMARVEEN:VSCODE_FAILED\n', 4)).toEqual({ ok: false, failure: 'vscode_failed', detail: 'No package found' })
    expect(readInstallOutput('MARVEEN:DONE', 1).ok).toBe(false)
    const f = fake(); startVsCodeInstall('wsl', f.opts); f.end(-1, 'spawn ENOENT')
    expect(installState()).toMatchObject({ ok: false, failure: 'did_not_start', detail: 'spawn ENOENT' })
  })
  it('refuses where it cannot install', () => {
    expect(startVsCodeInstall('linux', { supported: false })).toEqual({ ok: false, code: 'not_supported' })
  })
  it('installs the official package and extension', () => {
    expect(INSTALL_SCRIPT).toContain('winget install --id Microsoft.VisualStudioCode --exact --source winget')
    expect(INSTALL_SCRIPT).toContain('--install-extension anthropic.claude-code')
  })
})

describe('a new user can find it', () => {
  const web = join(__dirname, '..', '..', 'web')
  const read = (f: string) => readFileSync(join(web, f), 'utf8')
  const script = read('vscode-setup.js')
  it('the plus button window offers it, highlighted, above the internal agent form', () => {
    const html = read('index.html')
    expect(html.indexOf('id="wizardVsCodeBtn"')).toBeGreaterThan(html.indexOf('id="wizardStep1"'))
    expect(html.indexOf('id="wizardVsCodeBtn"')).toBeLessThan(html.indexOf('id="agentName"'))
    expect(html).toContain('<script src="/vscode-setup.js"></script>')
  })
  it('the setup wizard has a recommended step and the first run asks once', () => {
    expect(SETUP_ITEMS.find((i) => i.id === 'vscode-programmer')).toMatchObject({ flowId: 'vscode-setup', tier: 'recommended', required: false })
    expect(read('app.js')).toContain('window.MarvinVsCode.offer()')
  })
  it('every text it shows exists in both languages', () => {
    const keys = new Set([...script.matchAll(/'(vsc\.[a-z_.]+[a-z_])'/g)].map((m) => m[1]!))
    for (const id of ['vscode', 'extension', 'bridge', 'worker', 'project']) keys.add(`vsc.${id}.title`)
    for (const f of ['no_winget', 'vscode_failed', 'extension_failed', 'did_not_start', 'timeout', 'other']) keys.add(`vsc.fail.${f}`)
    expect(keys.size).toBeGreaterThan(40)
    for (const lang of ['lang/hu.js', 'lang/en.js']) {
      const text = read(lang)
      expect([...keys].filter((k) => !text.includes(`'${k}':`)), lang).toEqual([])
    }
  })
  it('every refusal the setup route can send has its sentence in both languages', () => {
    const route = readFileSync(join(__dirname, '..', 'web', 'routes', 'code.ts'), 'utf8')
    const keys = [...route.matchAll(/errorKey: '(vsc\.[a-z_.]+)'/g)].map((m) => m[1]!)
    expect(keys).toContain('vsc.err.not_supported')
    for (const lang of ['lang/hu.js', 'lang/en.js']) expect(keys.filter((k) => !read(lang).includes(`'${k}':`)), lang).toEqual([])
  })
  it('the five steps follow what is measured', () => {
    const win: { MarvinVsCode?: { _steps(v: unknown, h: unknown): { id: string; done: boolean }[] } } = {}
    new Function('window', 'document', script)(win, { getElementById: () => null })
    const done = (v: object, h: object) => win.MarvinVsCode!._steps(v, h).filter((s) => s.done).map((s) => s.id)
    expect(done({ host: 'wsl', vscode: 'no', extension: 'no' }, { enabled: false })).toEqual([])
    expect(done({ host: 'wsl', vscode: 'unknown', extension: 'unknown' }, {})).toEqual([])
    expect(done({ host: 'wsl', vscode: 'yes', extension: 'yes' }, { enabled: true, workerOnline: true, sessions: 2 })).toEqual(['vscode', 'extension', 'bridge', 'worker', 'project'])
    // the executor of another machine: nothing is missing on this Linux box
    expect(done({ host: 'linux', vscode: 'no', extension: 'no' }, { enabled: true, workerOnline: true })).toEqual(['vscode', 'extension', 'bridge', 'worker'])
  })
})
