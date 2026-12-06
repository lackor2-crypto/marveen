// Owner's law (2026-11-29, TG 8333): documents are not attached to channel messages; they stay in the Life tree.
// The rule reaches every agent (own CLAUDE.md block, machine-wide block, per-message hook, template, learned rule R44)
// and the code sessions (task preamble, verification prompt, code-bridge prompt).
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MAIN_AGENT_ID, PROJECT_ROOT } from '../config.js'
import { agentDir } from '../web/agent-config.js'
import { buildNoFileSendBody, ensureNoFileSendSection } from '../web/agent-scaffold.js'
import { NO_FILE_SEND_DISPATCH_EN, NO_FILE_SEND_DISPATCH_HU } from '../no-file-send-rule.js'

const THROWAWAY = 'zz-no-file-send-probe'
const read = (rel: string): string => readFileSync(join(PROJECT_ROOT, rel), 'utf-8')
afterEach(() => { rmSync(agentDir(THROWAWAY), { recursive: true, force: true }) })

describe('no-file-send rule', () => {
  it('forbids attaching documents unasked and says where they stay; no owner name or path', () => {
    const b = buildNoFileSendBody()
    expect(b).toContain('IRATOT NEM KULDUNK A CSATORNAN')
    expect(b).toContain('nem csatolsz')
    expect(b).toContain('kifejezetten a csatornan keri')
    expect(b).not.toContain('Boss')
    expect(b).not.toContain('/home/')
  })
  it('says the original stays where it was even when sending is asked for, in every copy of the rule', () => {
    expect(buildNoFileSendBody()).toContain('az eredeti ott marad, ahol volt')
    expect(NO_FILE_SEND_DISPATCH_HU).toContain('akkor is ott marad, ahol volt')
    expect(NO_FILE_SEND_DISPATCH_EN).toContain('the original stays where it was')
    expect(read('src/web/rule-digests.ts')).toContain('az eredeti ott marad, ahol volt')
    expect(read('scripts/hooks/fresh-install-rule.py')).toContain('az eredeti akkor is a helyen marad')
    expect(read('templates/CLAUDE.md.template')).toContain('az eredeti akkor is ott marad, ahol volt')
    expect(read('seed-skills/marveen-learned-rules/SKILL.md')).toContain('az eredeti akkor is ott marad, ahol volt')
  })
  it('keeps the channel download folder for what the owner must copy only, in every copy of the rule (owner TG 13731/13736)', () => {
    expect(buildNoFileSendBody()).toContain('CSAK az a')
    expect(buildNoFileSendBody()).toContain('TE masolatodat azonnal eltavolitod')
    expect(buildNoFileSendBody()).not.toContain('/mnt/')
    expect(NO_FILE_SEND_DISPATCH_HU).toContain('CSAK az kerul, amit a tulajdonosnak tenylegesen fel kell masolnia')
    expect(NO_FILE_SEND_DISPATCH_EN).toContain('ONLY what the owner actually has to copy')
    expect(read('src/web/rule-digests.ts')).toContain('csak az kerul, amit fel kell masolnia')
    expect(read('scripts/hooks/fresh-install-rule.py')).toContain('csak az kerul, amit fel kell masolnia')
    expect(read('templates/CLAUDE.md.template')).toContain('CSAK az kerül, amit a tulajdonosnak ténylegesen fel kell másolnia')
    expect(read('seed-skills/marveen-learned-rules/SKILL.md')).toContain('CSAK az kerül, amit a tulajdonosnak ténylegesen fel kell másolnia')
  })
  it('is appended once, idempotently; skips the main agent and agents without CLAUDE.md', () => {
    const dir = agentDir(THROWAWAY)
    mkdirSync(dir, { recursive: true })
    const path = join(dir, 'CLAUDE.md')
    expect(ensureNoFileSendSection(THROWAWAY)).toBe('no-file')
    writeFileSync(path, '# probe\n\nSajat.\n')
    expect(ensureNoFileSendSection(THROWAWAY)).toBe('written')
    const once = readFileSync(path, 'utf-8')
    expect(once).toContain('Sajat.')
    expect(once).toContain('no-file-send-rule')
    expect(ensureNoFileSendSection(THROWAWAY)).toBe('current')
    expect(readFileSync(path, 'utf-8')).toBe(once)
    expect(ensureNoFileSendSection(MAIN_AGENT_ID)).toBe('skipped-main')
  })
  it('reaches the code sessions in both languages', () => {
    expect(NO_FILE_SEND_DISPATCH_HU).toContain('IRATOT NEM KULDUNK')
    expect(NO_FILE_SEND_DISPATCH_EN).toContain('NEVER ATTACH DOCUMENTS TO A CHANNEL MESSAGE')
    expect(read('src/web/code-task-preamble.ts')).toContain('NO_FILE_SEND_DISPATCH_HU')
    expect(read('src/web/code-task-preamble.ts')).toContain('NO_FILE_SEND_DISPATCH_EN')
    expect(read('src/approval-verification-dispatch.ts')).toContain('NO_FILE_SEND_DISPATCH_HU')
    expect(read('src/workbench-agent/code-bridge-turn.ts')).toContain('NO_FILE_SEND_DISPATCH_EN')
  })
  it('is in the startup hooks, the digest table, the template and the learned rules', () => {
    expect(read('scripts/hooks/fresh-install-rule.py')).toContain('IRATOT NEM KULDUNK A CSATORNAN')
    expect(read('src/web/rule-digests.ts')).toContain("'no-file-send'")
    const web = read('src/web.ts')
    expect(web).toContain('ensureNoFileSendSection(agentName)')
    expect(web).toContain('ensureGlobalNoFileSendRule()')
    expect(read('src/web/agent-process.ts')).toContain('ensureNoFileSendSection(name)')
    expect(read('templates/CLAUDE.md.template')).toContain('ensureNoFileSendSection')
    expect(read('seed-skills/marveen-learned-rules/SKILL.md')).toContain('### R44')
  })
  it('no seeded skill tells an agent to send a file to the owner over the channel', () => {
    expect(read('seed-skills/ai-fleet-project-execution/SKILL.md')).not.toContain('küldd el Telegramon attachment-tel')
  })
})
