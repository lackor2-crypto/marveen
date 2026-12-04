// #1058: a stopped sub-agent whose own login directory holds no login file was
// still handed approval verifications ("dispatched"), then waited forever.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const state = vi.hoisted(() => ({
  configDir: null as string | null,
  useFleetToken: false,
  authMode: 'shared',
  remote: null as string | null,
  yearKey: null as string | null,
  mainDir: '',
}))

vi.mock('../web/agent-config.js', () => ({
  mainAgentEffectiveConfigDir: () => state.mainDir,
  resolveMainAgentConfigDir: () => state.mainDir,
  readAgentModel: () => 'claude-sonnet-5-5',
  readAgentAuthMode: () => state.authMode,
  readAgentRemoteHost: () => state.remote,
}))
vi.mock('../web/agent-process.js', () => ({
  agentSpawnConfigDir: () => ({ configDir: state.configDir, useFleetToken: state.useFleetToken }),
}))
vi.mock('../web/claude-year-key.js', () => ({ activeYearKeyFile: () => state.yearKey }))

const { MAIN_AGENT_ID } = await import('../config.js')
const { agentLoginMissing } = await import('../web/agent-login-missing.js')

const root = mkdtempSync(join(tmpdir(), 'login-1058-'))
const ownDir = join(root, 'own')
const realPlatform = process.platform
const setPlatform = (p: string) => Object.defineProperty(process, 'platform', { value: p })

beforeEach(() => {
  rmSync(ownDir, { recursive: true, force: true })
  mkdirSync(ownDir, { recursive: true })
  Object.assign(state, {
    configDir: ownDir, useFleetToken: false, authMode: 'shared', remote: null, yearKey: null, mainDir: ownDir,
  })
  setPlatform('linux')
})
afterEach(() => setPlatform(realPlatform))
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe('#1058 sub-agent with its own login directory and no login file', () => {
  it('counts as signed out', () => {
    expect(agentLoginMissing('worker')).toBe(true)
  })

  it('a login file with a usable token is not signed out', () => {
    writeFileSync(join(ownDir, '.credentials.json'), JSON.stringify({
      claudeAiOauth: { accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() + 3_600_000 },
    }))
    expect(agentLoginMissing('worker')).toBe(false)
  })

  it('a directory that cannot be seen is not a sign-out', () => {
    state.configDir = join(root, 'not-mounted')
    expect(agentLoginMissing('worker')).toBe(false)
  })

  it('a login file that exists but cannot be read is not a sign-out', () => {
    mkdirSync(join(ownDir, '.credentials.json'))
    expect(agentLoginMissing('worker')).toBe(false)
  })

  it.each([
    ['the shared login', () => { state.configDir = null }],
    ['the fleet token', () => { state.useFleetToken = true }],
    ['a one-year key', () => { state.yearKey = '/k' }],
    ['an API key', () => { state.authMode = 'api' }],
    ['a remote machine', () => { state.remote = 'host' }],
    ['the macOS Keychain', () => { setPlatform('darwin') }],
  ])('an agent that signs in through %s needs no file here', (_label, arrange) => {
    state.mainDir = ownDir
    arrange()
    expect(agentLoginMissing('worker')).toBe(false)
  })

  it('the main agent keeps the earlier rule', () => {
    expect(agentLoginMissing(MAIN_AGENT_ID)).toBe(false)
  })
})
