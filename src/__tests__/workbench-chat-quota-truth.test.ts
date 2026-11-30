// #1033, owner 2026-11-30 10:20: the project chat said no account could answer. Measured: both quotas really were
// closed, but on the way the chat claimed "its quota is fine" about an account whose weekly quota was used up, could
// forget that refusal on a 99% reading, told the owner to send the message again while also saying they need not,
// and never said when each account comes back.
import { describe, it, expect, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  workbenchAccounts, workbenchAccountStatuses, setWorkbenchAccountListerForTest, noteLimitAnswer,
  resetObservedLimitsForTest, resetLiveOverlayForTest, parseLimitReset, limitedAccountsText,
} from '../workbench-agent/accounts.js'
import { msg } from '../workbench-agent/messages.js'
import { detectsUsageLimit } from '../model-fallback.js'

const at = Date.parse('2026-11-30T09:17:40Z') // 10:17:40 Budapest
const weekReset = Date.parse('2026-12-03T18:00:00Z') // Dec 3, 7pm Budapest
const sentence = "You've hit your weekly limit · resets Dec 3, 7pm (Europe/Budapest) · out of usage credits"
const usa = {
  agent: 'second', configDir: '/cfg/second', model: 'claude-sonnet-5-5', fiveHourPct: 51, sevenDayPct: 99,
  usageAt: at - 60_000, fiveHourResetsAt: at + 3_600_000, sevenDayResetsAt: null as number | null,
}

afterEach(() => { setWorkbenchAccountListerForTest(null); resetObservedLimitsForTest(); resetLiveOverlayForTest() })

describe('a refusal by the provider is not forgotten', () => {
  it('reads the reset moment out of the sentence', () => {
    expect(parseLimitReset(sentence, at)).toBe(weekReset)
    expect(parseLimitReset("You've hit your 5-hour limit · resets 1:50pm (Europe/Budapest)", at)).toBe(Date.parse('2026-11-30T12:50:00Z'))
    expect(parseLimitReset('resets 3:10am (Europe/Budapest)', at)).toBe(Date.parse('2026-12-01T02:10:00Z'))
    expect(parseLimitReset('no time here', at)).toBeNull()
  })

  it('stays red until the named reset, also when a later reading says 99%', () => {
    setWorkbenchAccountListerForTest(() => [usa])
    noteLimitAnswer(sentence, { configDir: usa.configDir, now: at })
    setWorkbenchAccountListerForTest(() => [{ ...usa, usageAt: at + 30_000 }])
    expect(workbenchAccountStatuses(at + 60_000)[0]).toMatchObject({ status: 'limited', resetsAt: weekReset })
    setWorkbenchAccountListerForTest(() => [{ ...usa, usageAt: at + 70 * 60_000 }])
    expect(workbenchAccountStatuses(at + 71 * 60_000)[0].status).toBe('limited')
    expect(workbenchAccountStatuses(weekReset + 1)[0].status).not.toBe('limited')
  })

  it('and it is not tried before an account that works', () => {
    const ok = { ...usa, agent: 'first', configDir: '/cfg/first', fiveHourPct: 80, sevenDayPct: 40 }
    setWorkbenchAccountListerForTest(() => [usa, ok])
    noteLimitAnswer(sentence, { configDir: usa.configDir, now: at })
    expect(workbenchAccounts(at + 1000)).toEqual(['first', 'second'])
  })

  it('says for every closed account when it comes back', () => {
    setWorkbenchAccountListerForTest(() => [usa])
    noteLimitAnswer(sentence, { configDir: usa.configDir, now: at })
    const text = limitedAccountsText('hu', at + 1000)
    expect(text).toContain('second')
    expect(text).toMatch(/dec\. 3\..*\d\d:00/)
  })
})

describe('the chat does not claim what it did not measure', () => {
  const switches = [
    'code_bridge_limit_fallback', 'live_account_switched',
  ] as const
  it('no "its quota is fine" when it only starts to try an account', () => {
    for (const key of switches) {
      expect(msg(key, 'hu', { from: 'a', to: 'b' })).not.toMatch(/rendben van|folytatom/)
      expect(msg(key, 'en', { from: 'a', to: 'b' })).not.toMatch(/is fine|I continue/)
    }
  })

  it('the stop line of a used-up quota does not ask to send the message again', () => {
    for (const lang of ['hu', 'en'] as const) {
      const text = msg('live_limit_stopped', lang, { detail: sentence, accounts: 'second: x' })
      expect(text).not.toMatch(/Írd újra|Send your message again/)
      expect(text).toContain('second: x')
      expect(detectsUsageLimit(text)).toBe(true)
    }
  })
})

describe('the account list shows the return time in the language of the interface', () => {
  it('takes the locale from window._lang, like the other dates of the page', () => {
    // Measured in a browser: <html lang> stays "hu" in the English interface, so the date came out Hungarian.
    const src = readFileSync(join(__dirname, '..', '..', 'web', 'workbench.js'), 'utf8')
    const line = src.split('\n').find((l) => l.includes("t('workbench.chat.account_back_at'")) ?? ''
    expect(line).toContain("window._lang === 'en' ? 'en-GB' : 'hu-HU'")
    expect(line).not.toContain('documentElement')
  })
})

describe('the header does not name a "freest" account when none is free', () => {
  const header = (accounts: Array<{ agent: string; status: string }>, lang: string): string => {
    const src = readFileSync(join(__dirname, '..', '..', 'web', 'workbench.js'), 'utf8')
    const from = src.indexOf('      // #1033: "the account with the most quota left"')
    const to = src.indexOf('    } else {', from)
    expect(from).toBeGreaterThan(0)
    const run = new Function('s', 't', 'esc', 'bits', src.slice(from, to))
    const bits: string[] = []
    run({ provider: { model: 'm', account: 'b' }, accounts }, (k: string) => k + ':' + lang, (x: string) => x, bits)
    return bits[0] ?? ''
  }
  it('all closed, only the named one closed, and the normal case', () => {
    expect(header([{ agent: 'a', status: 'limited' }, { agent: 'b', status: 'limited' }], 'hu')).toBe('workbench.chat.provider_all_closed:hu')
    expect(header([{ agent: 'a', status: 'online' }, { agent: 'b', status: 'limited' }], 'hu')).toBe('workbench.chat.provider_on:hu')
    expect(header([{ agent: 'a', status: 'limited' }, { agent: 'b', status: 'online' }], 'hu')).toBe('workbench.chat.provider_on_account:hu')
    expect(header([], 'hu')).toBe('workbench.chat.provider_on_account:hu')
  })
})
