// #991, second half: the FIRST read of every agent's screen still forked tmux synchronously -- in the live activity
// view, in the agent list and in the availability view. After every dashboard restart that was one blocking fork per
// running agent inside a single request: the same freeze the card is about.
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  syncCaptures: [] as string[][],
  asyncCaptures: [] as string[][],
  sessions: [] as string[],
  panes: {} as Record<string, string>,
}))

vi.mock('node:child_process', async (importActual) => {
  const actual = await importActual<typeof import('node:child_process')>()
  const isTmux = (args: unknown): args is string[] => Array.isArray(args) && (args.includes('capture-pane') || args.includes('list-sessions'))
  // Answers a single capture and a batched one (display-message mark ; capture-pane ; ...).
  const answer = (args: string[]): string => {
    if (args.includes('list-sessions')) return h.sessions.join('\n') + '\n'
    let out = ''
    for (let i = 0; i < args.length; i++) {
      if (args[i] === 'display-message') out += args[i + 2] + '\n'
      if (args[i] === 'capture-pane') out += (h.panes[args[args.indexOf('-t', i) + 1]!.replace(/^=|:$/g, '')] ?? '') + '\n'
    }
    return out
  }
  return {
    ...actual,
    execFileSync: (bin: string, args: string[], opts?: object) => {
      if (!isTmux(args)) return actual.execFileSync(bin, args, opts as never)
      if (args.includes('capture-pane')) {
        h.syncCaptures.push(args)
        throw new Error('synchronous fork on the main thread')
      }
      return answer(args)
    },
    execFile: (bin: string, args: string[], ...rest: unknown[]) => {
      if (!isTmux(args)) return (actual.execFile as (...a: unknown[]) => unknown)(bin, args, ...rest)
      if (args.includes('capture-pane')) h.asyncCaptures.push(args)
      const cb = rest[rest.length - 1] as (err: Error | null, stdout: string, stderr: string) => void
      setImmediate(() => cb(null, answer(args), ''))
      return { on: () => {}, stdin: null }
    },
  }
})
vi.mock('../config.js', async (orig) => {
  const { mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  return { ...(await orig<typeof import('../config.js')>()), STORE_DIR: mkdtempSync(`${tmpdir()}/marveen-cold-panes-`) }
})
vi.mock('../web/agent-config.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-config.js')>()),
  listAgentNames: () => ['cold-one', 'cold-two'],
}))

import { initDatabase } from '../db.js'
import { MAIN_AGENT_ID, PROJECT_ROOT } from '../config.js'
import { MAIN_CHANNELS_SESSION } from '../web/main-agent.js'
import { agentSessionName } from '../web/agent-process.js'
import { tryHandleAgents } from '../web/routes/agents.js'
import { currentAvailability } from '../web/agent-availability-watch.js'
import { BackgroundCache } from '../web/remote-status-cache.js'
import type { RouteContext } from '../web/routes/types.js'

const filler = Array.from({ length: 5 }, (_, i) => `line ${i}`).join('\n')
const LIMIT = "You've hit your session limit · resets 9pm"

beforeEach(() => {
  initDatabase(':memory:')
  h.syncCaptures.length = 0
  h.asyncCaptures.length = 0
  h.sessions = [MAIN_CHANNELS_SESSION, agentSessionName('cold-one'), agentSessionName('cold-two')]
  h.panes = Object.fromEntries(h.sessions.map((s) => [s, `${filler}\nscreen of ${s}`]))
})

async function get(path: string): Promise<any> {
  let body: any = null
  const res: any = { writeHead: () => res, setHeader: () => res, end: (c?: string) => { if (c) body = JSON.parse(String(c)) } }
  const url = new URL('http://localhost:3420' + path)
  const req: any = { headers: {}, on: () => req }
  await tryHandleAgents({ req, res, path: url.pathname, method: 'GET', url, auth: { kind: 'token' } } as unknown as RouteContext, join(PROJECT_ROOT, 'web'))
  return body
}

describe('#991: even the first pane read stays off the main thread', () => {
  it('the live activity view answers its very first poll with real screens, from ONE asynchronous tmux call', async () => {
    const body = await get('/api/agents/activity')
    expect(h.syncCaptures).toEqual([])
    expect(h.asyncCaptures).toHaveLength(1)
    for (const [agent, session] of [[MAIN_AGENT_ID, MAIN_CHANNELS_SESSION], ['cold-one', agentSessionName('cold-one')], ['cold-two', agentSessionName('cold-two')]]) {
      const row = body.find((e: any) => e.name === agent)
      expect(row, agent).toMatchObject({ running: true })
      expect(row.tail).toContain(`screen of ${session}`)
    }
  })

  it('the availability view judges the screen on its first, live measurement', async () => {
    h.panes[agentSessionName('cold-two')] = `${filler}\n${LIMIT}`
    const rows = await currentAvailability()
    expect(h.syncCaptures).toEqual([])
    expect(rows.find((r) => r.agent === 'cold-two')).toMatchObject({ available: false, reason: 'quota' })
  })
})

describe('BackgroundCache.getAsync', () => {
  const tick = () => new Promise((r) => setTimeout(r, 5))

  it('callers of an unread key wait for one shared read and all get its value', async () => {
    const cache = new BackgroundCache<string>(50)
    let reads = 0
    const read = async () => { reads++; await tick(); return 'first' }
    await expect(Promise.all([cache.getAsync('a', 0, read), cache.getAsync('a', 0, read)])).resolves.toEqual(['first', 'first'])
    expect(reads).toBe(1)
  })

  it('serves a stale value at once and replaces it off the request path', async () => {
    const cache = new BackgroundCache<string>(50)
    await cache.getAsync('a', 0, async () => 'old')
    await expect(cache.getAsync('a', Date.now() + 1000, async () => 'new')).resolves.toBe('old')
    await tick()
    await expect(cache.getAsync('a', 0, async () => 'unused')).resolves.toBe('new')
  })

  it('keeps the last value when a refresh fails, and a failed first read does not throw', async () => {
    const cache = new BackgroundCache<string>(50)
    const boom = async (): Promise<string> => { throw new Error('tmux gone') }
    await expect(cache.getAsync('b', 0, boom)).resolves.toBeUndefined()
    await cache.getAsync('a', 0, async () => 'old')
    await cache.getAsync('a', Date.now() + 1000, boom)
    await tick()
    await expect(cache.getAsync('a', 0, boom)).resolves.toBe('old')
  })

  it('a read still in flight when the key is invalidated is not stored', async () => {
    const cache = new BackgroundCache<string>(50)
    const before = cache.getAsync('a', 0, async () => { await tick(); return 'before' })
    cache.invalidate('a')
    await before
    await expect(cache.getAsync('a', 0, async () => 'after')).resolves.toBe('after')
  })
})
