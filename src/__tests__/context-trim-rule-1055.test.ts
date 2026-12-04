// #1055: the mandatory rule text went up in full with every message (about
// 2300 characters each). Now: in full after a start or compaction, then short.
import { afterAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { classifyStoreEntry } from '../backup/inventory.js'

const ROOT = join(__dirname, '..', '..')
const box = mkdtempSync(join(tmpdir(), 'trim-1055-'))
mkdirSync(join(box, 'scripts', 'hooks'), { recursive: true })
mkdirSync(join(box, 'store'), { recursive: true })
mkdirSync(join(box, 'tmp'), { recursive: true })
const hook = join(box, 'scripts', 'hooks', 'fresh-install-rule.py')
copyFileSync(join(ROOT, 'scripts', 'hooks', 'fresh-install-rule.py'), hook)
afterAll(() => rmSync(box, { recursive: true, force: true }))

let n = 0
const run = (event: Record<string, unknown>) =>
  execFileSync('python3', [hook], { input: JSON.stringify(event), encoding: 'utf-8', env: { ...process.env, TMPDIR: join(box, 'tmp') } })
const prompt = (sid: string) => run({ hook_event_name: 'UserPromptSubmit', session_id: sid, prompt: `p${n++}` })
const start = (sid: string, source = 'startup') => run({ hook_event_name: 'SessionStart', session_id: sid, source })
const full = (out: string) => out.includes('A NULLA KET DOLGOT JELENTHET')

describe('#1055 rule text', () => {
  it('full once, then a short reminder, full again after a compaction', () => {
    expect(start('a')).toBe('')
    expect(full(prompt('a'))).toBe(true)
    const second = prompt('a')
    expect(full(second)).toBe(false)
    expect(second).toContain('KOTELEZO SZABALY, roviden')
    expect(second.length).toBeLessThan(400)
    start('a', 'compact')
    expect(full(prompt('a'))).toBe(true)
  })

  it('stays full where SessionStart is not wired', () => {
    expect(full(prompt('b'))).toBe(true)
    expect(full(prompt('b'))).toBe(true)
  })

  it('stays full when switched off', () => {
    writeFileSync(join(box, 'store', 'context-trim.json'), '{"ruleReminder": false}')
    start('c')
    expect(full(prompt('c'))).toBe(true)
    expect(full(prompt('c'))).toBe(true)
    rmSync(join(box, 'store', 'context-trim.json'))
  })

  it('SessionStart is wired for every agent and for the project itself', () => {
    for (const file of ['templates/settings.json.template', '.claude/settings.json']) {
      const hooks = JSON.parse(readFileSync(join(ROOT, file), 'utf-8').replace(/\{\{[A-Z_]+\}\}/g, '/x')).hooks
      expect(JSON.stringify(hooks.SessionStart), file).toContain('fresh-install-rule.py')
    }
  })

  it('the switch is carried by the backup', () => {
    expect(classifyStoreEntry('context-trim.json')).toBe('include')
  })
})
