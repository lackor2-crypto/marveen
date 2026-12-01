// #1049: a Telegram bot belongs to ONE programmer. Saving the same bot on a second one must be refused with a
// human sentence (both languages), and must not touch the first programmer's bot.
import { describe, it, expect, beforeEach } from 'vitest'
import { initDatabase } from '../db.js'
import { saveCodeProjectSettings, getCodeProjectSettings } from '../web/code-bridge-project-settings.js'
import { resetCodeBridgeTablesForTests } from '../web/code-bridge-store.js'
import { readFileSync } from 'node:fs'

const BOT = `123456789:${'A'.repeat(35)}`
const OTHER = `987654321:${'B'.repeat(35)}`

describe('one bot, one programmer', () => {
  beforeEach(() => { initDatabase(':memory:'); resetCodeBridgeTablesForTests() })

  it('refuses a bot another programmer already has, and names that programmer', () => {
    expect('error' in saveCodeProjectSettings('marveen', { botToken: BOT })).toBe(false)
    const out = saveCodeProjectSettings('proba', { botToken: BOT })
    expect(out).toMatchObject({ errorKey: 'cb.err.bot_token_in_use', errorParams: { project: 'marveen' } })
    expect(getCodeProjectSettings('proba').botToken).toBe('')
    expect(getCodeProjectSettings('marveen').botToken).toBe(BOT)
  })

  it('still lets a programmer save its own bot again, and a different bot elsewhere', () => {
    saveCodeProjectSettings('marveen', { botToken: BOT })
    expect('error' in saveCodeProjectSettings('marveen', { botToken: BOT })).toBe(false)
    expect('error' in saveCodeProjectSettings('proba', { botToken: OTHER })).toBe(false)
  })

  it('a cleared bot can be given to another programmer', () => {
    saveCodeProjectSettings('marveen', { botToken: BOT })
    saveCodeProjectSettings('marveen', { botToken: '' })
    expect('error' in saveCodeProjectSettings('proba', { botToken: BOT })).toBe(false)
  })

  it('the refusal has a sentence in Hungarian and English', () => {
    for (const f of ['hu', 'en']) {
      const text = readFileSync(new URL(`../../web/lang/${f}.js`, import.meta.url), 'utf8')
      expect(text).toMatch(/'cb\.err\.bot_token_in_use': '[^']*\{project\}/)
    }
  })
})
