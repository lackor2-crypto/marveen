// Owner's law (2026-12-06, TG 13768/13775): the agent that issues the command decides who gets which work; the owner
// is never asked. The rule reaches every agent (own CLAUDE.md block, machine-wide block, per-message hook, template,
// learned rule R45) and the code sessions (task preamble, verification prompt, code-bridge prompt).
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MAIN_AGENT_ID, PROJECT_ROOT } from '../config.js'
import { agentDir } from '../web/agent-config.js'
import { buildDispatcherDecidesBody, ensureDispatcherDecidesSection } from '../web/agent-scaffold.js'
import { DISPATCHER_DECIDES_DISPATCH_EN, DISPATCHER_DECIDES_DISPATCH_HU } from '../dispatcher-decides-rule.js'

const THROWAWAY = 'zz-dispatcher-decides-probe'
const read = (rel: string): string => readFileSync(join(PROJECT_ROOT, rel), 'utf-8')
afterEach(() => { rmSync(agentDir(THROWAWAY), { recursive: true, force: true }) })

describe('dispatcher-decides rule', () => {
  it('says the issuing agent decides, never asks the owner, checks live availability and splits when it can; no owner name or path', () => {
    const b = buildDispatcherDecidesBody()
    expect(b).toContain('MUNKAKIOSZTAST A PARANCSOT KIADO AGENS DONTI EL')
    expect(b).toContain('A tulajdonost SOHA nem kerdezi')
    expect(b).toContain('legkozelebbi munkanal')
    expect(b).toContain('/api/agents/availability')
    expect(b).toContain('kette bontod')
    expect(b).not.toContain('Boss')
    expect(b).not.toContain('/home/')
  })
  it('is appended once, idempotently; skips the main agent and agents without CLAUDE.md', () => {
    const dir = agentDir(THROWAWAY)
    mkdirSync(dir, { recursive: true })
    const path = join(dir, 'CLAUDE.md')
    expect(ensureDispatcherDecidesSection(THROWAWAY)).toBe('no-file')
    writeFileSync(path, '# probe\n\nSajat.\n')
    expect(ensureDispatcherDecidesSection(THROWAWAY)).toBe('written')
    const once = readFileSync(path, 'utf-8')
    expect(once).toContain('Sajat.')
    expect(once).toContain('BEGIN GENERATED: dispatcher-decides-rule')
    expect(ensureDispatcherDecidesSection(THROWAWAY)).toBe('current')
    expect(readFileSync(path, 'utf-8')).toBe(once)
    expect(ensureDispatcherDecidesSection(MAIN_AGENT_ID)).toBe('skipped-main')
  })
  it('reaches the code sessions in both languages', () => {
    expect(DISPATCHER_DECIDES_DISPATCH_HU).toContain('A tulajdonost SOHA nem kerdezed')
    expect(DISPATCHER_DECIDES_DISPATCH_EN).toContain('NEVER ask the owner which work the other agent gets')
    expect(read('src/web/code-task-preamble.ts')).toContain('DISPATCHER_DECIDES_DISPATCH_HU')
    expect(read('src/web/code-task-preamble.ts')).toContain('DISPATCHER_DECIDES_DISPATCH_EN')
    expect(read('src/approval-verification-dispatch.ts')).toContain('DISPATCHER_DECIDES_DISPATCH_HU')
    expect(read('src/workbench-agent/code-bridge-turn.ts')).toContain('DISPATCHER_DECIDES_DISPATCH_EN')
  })
  it('is in the startup hooks, the digest table, the template, the learned rules and the boot wiring of every agent', () => {
    expect(read('scripts/hooks/fresh-install-rule.py')).toContain('MUNKAKIOSZTAS: a parancsot kiado agens')
    expect(read('src/web/rule-digests.ts')).toContain("'dispatcher-decides'")
    const web = read('src/web.ts')
    expect(web).toContain('ensureDispatcherDecidesSection(agentName)')
    expect(web).toContain('ensureGlobalDispatcherDecidesRule()')
    expect(read('src/web/agent-process.ts')).toContain('ensureDispatcherDecidesSection(name)')
    expect(read('templates/CLAUDE.md.template')).toContain('ensureDispatcherDecidesSection')
    expect(read('seed-skills/marveen-learned-rules/SKILL.md')).toContain('### R45')
  })
})
