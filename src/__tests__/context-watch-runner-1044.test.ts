// #1044: the background context watcher keeps the biggest spenders, writes the file in one move, and reads it back.
import { describe, it, expect, vi } from 'vitest'
import { readFileSync, existsSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = vi.hoisted(() => require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'ctxw-')) as string)
vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), STORE_DIR: dir }))

import { classifyStoreEntry } from '../backup/inventory.js'
import { summarize, runContextWatch, readContextWatch, agentProjectDirs, type WatchSession } from '../web/context-watch.js'

const row = (n: number, cc: number): WatchSession => ({
  project: 'p', session: 's' + n, requests: 10, maxContext: 1000 * n, lastContext: 1, cacheCreated: cc, cacheRead: 5,
  toolResultChars: 100, repeatedHookChars: 7, repeatedHooks: 1, bigToolResults: [1, 2, 3, 4, 5, 6, 7], hooks: {},
})

describe('summarize', () => {
  it('orders by new cache, keeps the limit, and totals everything', () => {
    const s = summarize([row(1, 10), row(2, 50), row(3, 30)], 5, 'x', 2)
    expect(s.sessions.map((r) => r.session)).toEqual(['s2', 's3'])
    expect(s.totals).toMatchObject({ sessions: 3, requests: 30, cacheCreated: 90, repeatedHookChars: 21, peakContext: 3000 })
    expect(s.sessions[0].bigToolResults.length).toBe(5)
  })
})

describe('runContextWatch', () => {
  it('writes the snapshot and reads it back; a broken script answer leaves the old file alone', async () => {
    expect(readContextWatch()).toBeNull()
    const run = vi.fn().mockResolvedValue(JSON.stringify([row(1, 10)]))
    const snap = await runContextWatch(run, 1_000_000, [])
    expect(run.mock.calls[0][0]).toEqual(['--json', '--since', new Date(1_000_000 - 48 * 3600_000).toISOString()])
    expect(readContextWatch()).toMatchObject({ at: 1_000_000, totals: { sessions: 1 } })
    expect(existsSync(join(dir, 'context-watch.json.tmp'))).toBe(false)
    await expect(runContextWatch(vi.fn().mockResolvedValue('not json'), 2, [])).rejects.toThrow()
    expect(JSON.parse(readFileSync(join(dir, 'context-watch.json'), 'utf8')).at).toBe(snap.at)
  })
})

// #1055: an agent with its own account keeps its transcripts outside the home folder; the watcher never saw it.
describe('agents on their own config folder', () => {
  it('every such folder is handed to the script, once', async () => {
    const dirs = agentProjectDirs(['main', 'own', 'shared', 'twin'], (n) => (n === 'shared' ? null : n === 'main' ? '/a' : '/b'))
    expect(dirs).toEqual(['/a/projects', '/b/projects'])
    const run = vi.fn().mockResolvedValue('[]')
    await runContextWatch(run, 5, dirs)
    expect(run.mock.calls[0][0].slice(3)).toEqual(['--also', '/a/projects', '--also', '/b/projects'])
  })

  it('the script reads an --also folder besides the home ones', () => {
    const home = mkdtempSync(join(tmpdir(), 'ctxw-home-'))
    const own = join(mkdtempSync(join(tmpdir(), 'ctxw-own-')), 'projects')
    mkdirSync(join(own, 'p'), { recursive: true })
    writeFileSync(join(own, 'p', 'abcdefgh-1.jsonl'), JSON.stringify({ type: 'assistant', timestamp: '2026-01-02T00:00:00Z', message: { usage: { input_tokens: 7 } } }) + '\n')
    const out = execFileSync(process.execPath, [join(process.cwd(), 'scripts', 'context-watch.mjs'), '--json', '--also', own], { env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: '' } })
    expect(JSON.parse(String(out))).toMatchObject([{ session: 'abcdefgh', maxContext: 7 }])
  })
})

describe('backup inventory', () => {
  it('knows the snapshot file and its temp twin: regenerable, left out of the backup', () => {
    expect(classifyStoreEntry('context-watch.json')).toBe('exclude')
    expect(classifyStoreEntry('context-watch.json.tmp')).toBe('exclude')
  })
})
