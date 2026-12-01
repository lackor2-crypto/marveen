// #1041 (Boss TG 11245): what a new install could not do from the dashboard -- install the Windows executor and
// PersistentWindows, set the WhatsApp fallback address, and see or change the limit on running agents.
import { describe, it, expect, afterEach } from 'vitest'
import { readFileSync, mkdtempSync, rmSync, writeFileSync, mkdirSync, copyFileSync, cpSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { createInstallJob, readJobOutput, psQuote, type JobProcess } from '../windows-install-job.js'
import { executorInstallScript, PERSISTENT_WINDOWS_SCRIPT, EXECUTOR_FILES } from '../windows-programs-install.js'
import { getSettingDefinition, validateSettingValue } from '../config-registry.js'

const root = join(__dirname, '..', '..')
const read = (p: string) => readFileSync(join(root, p), 'utf8')

describe('an install job tells the truth', () => {
  function fake() {
    let data: (c: string) => void = () => {}
    let end: (c: number, e?: string) => void = () => {}
    const proc: JobProcess = { onData: (cb) => { data = cb }, onEnd: (cb) => { end = cb }, kill: () => {} }
    return { spawn: () => proc, data: (c: string) => data(c), end: (c: number, e?: string) => end(c, e) }
  }
  it('one run at a time; success only with the done marker', () => {
    const job = createInstallJob('t'); const f = fake()
    expect(job.start('x', f.spawn)).toBe(true)
    expect(job.start('x', f.spawn)).toBe(false)
    f.data('MARVEEN:DONE\n'); f.end(0)
    expect(job.state()).toEqual({ running: false, ok: true, failure: null, detail: null })
    expect(readJobOutput('all fine', 0).ok).toBe(false)
  })
  it('keeps the installer\'s own words and its failure name', () => {
    expect(readJobOutput('BaseUrl: http://x\nMARVEEN:FAIL:OTHER_BRIDGE\n', 3)).toEqual({ ok: false, failure: 'other_bridge', detail: 'BaseUrl: http://x' })
    const job = createInstallJob('t'); const f = fake(); job.start('x', f.spawn); f.end(-1, 'spawn ENOENT')
    expect(job.state()).toMatchObject({ ok: false, failure: 'did_not_start', detail: 'spawn ENOENT' })
  })
})

describe('the executor install overwrites nothing', () => {
  const s = executorInstallScript({ sourceDir: "C:\\O'Neil\\w", baseUrl: 'http://127.0.0.1:3420', tokenPath: 'C:\\t\\.dashboard-token' })
  it('copies only missing files, keeps an existing task, stops at another Marveen', () => {
    expect(s).toContain('if (-not (Test-Path -LiteralPath $to)) { Copy-Item')
    expect(s).toContain('if (-not (Get-ScheduledTask -TaskName $task')
    expect(s).not.toMatch(/-Force \| Out-Null\n.*Register|Register-ScheduledTask[^\n]*-Force|Copy-Item[^\n]*-Force/)
    expect(s).toContain('MARVEEN:FAIL:OTHER_BRIDGE')
    for (const f of EXECUTOR_FILES) expect(s).toContain(`'${f}'`)
  })
  it('quotes paths and never carries the token itself', () => {
    expect(psQuote("O'Neil")).toBe("'O''Neil'")
    expect(s).toContain("$src = 'C:\\O''Neil\\w'")
    expect(s).not.toContain('-Token ')
  })
  it('PersistentWindows comes from the official package', () => {
    expect(PERSISTENT_WINDOWS_SCRIPT).toContain('winget install --id kangyu-california.PersistentWindows --exact --source winget')
  })
})

describe('the two settings are on the Settings page', () => {
  it('both are registered with words in both languages, live', () => {
    for (const key of ['WHATSAPP_FALLBACK_EMAIL', 'MARVEEN_AGENT_CAP']) {
      expect(getSettingDefinition(key), key).toMatchObject({ requiresRestart: false })
      for (const lang of ['web/lang/hu.js', 'web/lang/en.js']) expect(read(lang)).toContain(`'settings.desc.${key}':`)
    }
    expect(getSettingDefinition('MARVEEN_AGENT_CAP')).toMatchObject({ default: 12 })
    expect(validateSettingValue(getSettingDefinition('MARVEEN_AGENT_CAP')!, 0).ok).toBe(true)
  })
})

describe('the memory gate obeys the Settings page', () => {
  let dir = ''
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }) })
  function cap(saved: unknown, dotenv = '', env: Record<string, string> = {}): string {
    dir = mkdtempSync(join(tmpdir(), 'gate-'))
    mkdirSync(join(dir, 'scripts')); mkdirSync(join(dir, 'store'))
    cpSync(join(root, 'scripts'), join(dir, 'scripts'), { recursive: true })
    writeFileSync(join(dir, '.env'), 'MAIN_AGENT_ID=main\n' + dotenv)
    if (saved !== undefined) writeFileSync(join(dir, 'store', 'config-overrides.json'), JSON.stringify({ MARVEEN_AGENT_CAP: saved }))
    const clean: Record<string, string> = { PATH: process.env['PATH'] ?? '', HOME: dir, MARVEEN_STORE: join(dir, 'store'), ...env }
    const r = spawnSync('bash', [join(dir, 'scripts', 'fleet-memory-gate.sh'), 'status'], { env: clean, encoding: 'utf8', timeout: 20_000 })
    return /cap=(\d+)/.exec(r.stdout)?.[1] ?? `no status: ${r.stdout} ${r.stderr}`
  }
  it('saved value, then .env, then 12; 0 stays 0', () => {
    expect(cap(30, 'MARVEEN_AGENT_CAP=5\n')).toBe('30')
    expect(cap(0)).toBe('0')
    expect(cap(undefined, 'MARVEEN_AGENT_CAP=5\n')).toBe('5')
    expect(cap(undefined)).toBe('12')
    expect(cap(30, '', { MARVEEN_AGENT_CAP: '7' })).toBe('7')
  })
  it('a limit of 0 blocks nobody by number', () => {
    const sh = read('scripts/fleet-memory-gate.sh')
    expect(sh).toContain('cap_reached() { (( AGENT_CAP > 0 && running >= AGENT_CAP )); }')
    expect(sh.match(/\(\( running >= AGENT_CAP \)\)/g)).toBeNull()
  })
})

describe('the WhatsApp script reads the Settings page', () => {
  let dir = ''
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }) })
  it('saved address first, .env otherwise', () => {
    dir = mkdtempSync(join(tmpdir(), 'wa-'))
    mkdirSync(join(dir, 'scripts')); mkdirSync(join(dir, 'store'))
    copyFileSync(join(root, 'scripts', 'whatsapp-send.py'), join(dir, 'scripts', 'whatsapp-send.py'))
    writeFileSync(join(dir, '.env'), 'WHATSAPP_FALLBACK_EMAIL=env@example.com\n')
    const ask = () => execFileSync('python3', ['-c', "import importlib.util,sys\ns=importlib.util.spec_from_file_location('w',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m);print(m.fallback_email())", join(dir, 'scripts', 'whatsapp-send.py')], { env: { PATH: process.env['PATH'] ?? '' }, encoding: 'utf8' }).trim()
    expect(ask()).toBe('env@example.com')
    writeFileSync(join(dir, 'store', 'config-overrides.json'), JSON.stringify({ WHATSAPP_FALLBACK_EMAIL: 'saved@example.com' }))
    expect(ask()).toBe('saved@example.com')
  })
})

describe('the buttons are on the screen', () => {
  it('executor: the create window and the programmer card; PersistentWindows: its own panel', () => {
    expect(read('web/index.html')).toContain('id="cbOwnExecBox"')
    expect(read('web/vscode-setup.js')).toContain("post('/api/code/executor/install', { project: project })")
    expect(read('web/app.js')).toContain("fetch('/api/persistent-windows/install', { method: 'POST' })")
  })
})
