// #1043 (Boss TG 11342): every programmer gets its OWN executor. Its install must not touch another programmer's.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { executorInstallScript, executorTaskName, executorProjectKey } from '../windows-programs-install.js'

const plan = { sourceDir: 'C:\\w', baseUrl: 'http://127.0.0.1:3420', tokenPath: 'C:\\t\\.dashboard-token' }

describe('one programmer, one executor', () => {
  it('has its own task, settings folder and -Project argument', () => {
    const s = executorInstallScript({ ...plan, project: 'tozsde' })
    expect(s).toContain("$task = 'MarvinCodeWorker-tozsde'")
    expect(s).toContain("$state = Join-Path $state 'p-tozsde'")
    expect(s).toContain("-Argument '-Project tozsde'")
    expect(s).toContain('if (-not (Get-ScheduledTask -TaskName $task')
  })
  it('without a name stays as before', () => {
    const s = executorInstallScript(plan)
    expect(s).toContain("$task = 'MarvinCodeWorker'")
    expect(s).not.toContain('-Project')
    expect(s).not.toContain("'p-")
  })
  it('refuses a name that could reach a command line', () => {
    for (const project of ["a'; Remove-Item x; '", 'a b', 'A', '..\\x']) expect(() => executorInstallScript({ ...plan, project }), project).toThrow()
  })
  it('names things the way the worker itself does', () => {
    const ps1 = readFileSync(join(__dirname, '..', '..', 'scripts', 'windows', 'marvin-code-worker.ps1'), 'utf8')
    expect(ps1).toContain("$script:ProjectKey = $script:Project -replace '[^A-Za-z0-9._-]', '_'")
    expect(ps1).toContain("Join-Path $script:StateDir ('p-' + $script:ProjectKey)")
    expect(executorProjectKey('a_b-1')).toBe('a_b-1')
    expect(executorTaskName('f')).toBe('MarvinCodeWorker-f')
    expect(readFileSync(join(__dirname, '..', '..', 'scripts', 'windows', 'marvin-code-worker.cmd'), 'utf8')).toContain('"%WORKER%" %*')
  })
})
