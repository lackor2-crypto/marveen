// #1044: the rule that is printed on every message must reach the model ONCE per message, even though it is
// registered in more than one settings file (each registration runs the script on the same message).
import { describe, it, expect, beforeEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const script = join(__dirname, '..', '..', 'scripts', 'hooks', 'fresh-install-rule.py')
let tmp = ''
const run = (stdin: string) => spawnSync('python3', [script], { input: stdin, env: { ...process.env, TMPDIR: tmp }, encoding: 'utf8' })
const msg = (sid: string, prompt: string) => JSON.stringify({ session_id: sid, prompt })

describe('fresh-install rule is said once per message', () => {
  beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'hook-once-')) })

  it('a second registration on the same message prints nothing', () => {
    const first = run(msg('s1', 'hello'))
    const second = run(msg('s1', 'hello'))
    expect(first.stdout).toContain('KOTELEZO SZABALY')
    expect(second.stdout).toBe('')
    expect(second.status).toBe(0)
  })

  it('the next message, and another session, get the rule again', () => {
    run(msg('s1', 'hello'))
    expect(run(msg('s1', 'next')).stdout).toContain('KOTELEZO SZABALY')
    expect(run(msg('s2', 'hello')).stdout).toContain('KOTELEZO SZABALY')
  })

  it('a message that cannot be read is never skipped', () => {
    expect(run('').stdout).toContain('KOTELEZO SZABALY')
    expect(run('').stdout).toContain('KOTELEZO SZABALY')
    expect(run('not json').stdout).toContain('KOTELEZO SZABALY')
  })
})
