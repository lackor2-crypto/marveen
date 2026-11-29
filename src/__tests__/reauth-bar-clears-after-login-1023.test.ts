/**
 * #1023 (Boss, 2026-11-29): the dashboard sign-in succeeded at 17:53:17, yet the
 * red "sign in" bar was still on the main agent's card at 17:56.
 *
 * Two causes. The server: an old failure line in the agent's transcript was only
 * retired by a success line in the SAME pane, and the dashboard sign-in runs in
 * its own tmux window. The page: after a finished sign-in it redrew the cards
 * from the old data instead of fetching them again.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { detectReauthNeeded, _resetRetiredFailuresForTest } from '../web/reauth-detect.js'
import { retireReauthFailuresAfterLogin, type RetireDeps } from '../web/reauth-retire.js'

const BORDER = '─'.repeat(60)
const pane = (...transcript: string[]) =>
  [...transcript, '', '', BORDER, '> ', BORDER, '  bypass permissions on'].join('\n')

const OLD = [
  '● Earlier answer about the calendar.',
  '> are you there?',
  '● Please run /login · API Error: 401 Invalid bearer token',
]

function deps(panes: Record<string, { configDir: string | null; text: string }>): RetireDeps {
  return {
    sessions: () => Object.entries(panes).map(([session, p]) => ({ session, configDir: p.configDir })),
    capture: async (session) => panes[session]?.text ?? null,
    save: () => {},
  }
}

describe('#1023 -- a finished sign-in retires the old failure line', () => {
  beforeEach(() => _resetRetiredFailuresForTest())

  it('the bar goes away right after the sign-in, without a success line in the pane', async () => {
    expect(detectReauthNeeded(pane(...OLD)).needsReauth).toBe(true)
    await retireReauthFailuresAfterLogin(null, deps({ main: { configDir: null, text: pane(...OLD) } }))
    expect(detectReauthNeeded(pane(...OLD)).needsReauth).toBe(false)
  })

  it('stays away while the old line scrolls to the top of the screen', async () => {
    await retireReauthFailuresAfterLogin(null, deps({ main: { configDir: null, text: pane(...OLD) } }))
    expect(detectReauthNeeded(pane(...OLD.slice(1), '● new output')).needsReauth).toBe(false)
    expect(detectReauthNeeded(pane(...OLD.slice(2), '● new output')).needsReauth).toBe(false)
  })

  it('a NEW rejection after the sign-in brings the bar back', async () => {
    await retireReauthFailuresAfterLogin(null, deps({ main: { configDir: null, text: pane(...OLD) } }))
    const again = pane(...OLD, '> and now?', '● Please run /login · API Error: 401 Invalid bearer token')
    expect(detectReauthNeeded(again).needsReauth).toBe(true)
  })

  it('another account keeps its own bar', async () => {
    const other = pane('> run the report', '● Please run /login · API Error: 401 Invalid bearer token')
    await retireReauthFailuresAfterLogin(null, deps({
      main: { configDir: null, text: pane(...OLD) },
      other: { configDir: '/accounts/other', text: other },
    }))
    expect(detectReauthNeeded(other).needsReauth).toBe(true)
  })

  it('an unset directory and the default ~/.claude are the same account', async () => {
    await retireReauthFailuresAfterLogin(join(homedir(), '.claude'), deps({ main: { configDir: null, text: pane(...OLD) } }))
    expect(detectReauthNeeded(pane(...OLD)).needsReauth).toBe(false)
  })

  it('a pane that cannot be read retires nothing', async () => {
    const d = deps({ main: { configDir: null, text: '' } })
    d.capture = async () => null
    expect(await retireReauthFailuresAfterLogin(null, d)).toBe(0)
    expect(detectReauthNeeded(pane(...OLD)).needsReauth).toBe(true)
  })

  it('the sign-in flow retires before it reports success', () => {
    const src = readFileSync(join(__dirname, '../web/claude-auth-runner.ts'), 'utf-8')
    expect(src).toMatch(/if \(rendben\) \{\s*await retireReauthFailuresAfterLogin\(configDir\)/)
  })
})

describe('#1023 -- the page fetches the cards again after an account change', () => {
  const app = readFileSync(join(__dirname, '../../web/app.js'), 'utf-8')
  const fn = app.match(/function reloadAccountsAndRedraw\(\) \{[\s\S]*?\n\}/)![0]

  const run = (hash: string) => {
    const calls: string[] = []
    new Function('location', 'primeClaudeAccounts', 'renderAgents', 'renderAgentLogoutSetting', 'currentAgent', 'loadAgents', 'loadOverview',
      `var _claudeAccountRows, _claudeAccountsPending;\n${fn}\nreloadAccountsAndRedraw()`)(
      { hash }, () => {}, () => {}, () => {}, null,
      () => calls.push('agents'), () => calls.push('overview'))
    return calls
  }

  it('on the Agents page', () => expect(run('#agents')).toEqual(['agents']))
  it('on the Overview, also with an empty hash', () => {
    expect(run('#overview')).toEqual(['overview'])
    expect(run('')).toEqual(['overview'])
  })
  it('elsewhere nothing extra is fetched', () => expect(run('#kanban')).toEqual([]))

  it('the "ended, but the account is signed in" branch redraws too', () => {
    expect(app).toMatch(/if \(target && target\.identity && target\.identity\.loggedIn\) \{\s*_claudeAuthSetState\('', null\)\s*reloadAccountsAndRedraw\(\)/)
  })
})
