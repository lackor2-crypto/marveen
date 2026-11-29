/**
 * #1019: a pair saving its own progress must not put back older records of ANOTHER pair. A run reads the settings
 * once; the collect pair writes its records meanwhile, and the next pair's save used to restore the stale copy.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'pair-state-1019-'))
vi.mock('../config.js', async (orig) => ({ ...(await orig() as object), PROJECT_ROOT: dir, STORE_DIR: join(dir, 'store') }))

const { loadSyncConfig, mentsdAParost } = await import('../web/routes/drive-sync.js')
const { writeFileSync, mkdirSync } = await import('node:fs')

describe('saving one pair', () => {
  beforeEach(() => { mkdirSync(join(dir, 'store'), { recursive: true }) })
  afterEach(() => { rmSync(join(dir, 'store'), { recursive: true, force: true }) })

  it('leaves the other pair\'s newer records alone', () => {
    const pair = (id: string) => ({ id, account: 'a', folderId: 'f', name: '', addedAt: 'x' })
    const rec = (path: string) => ({ f1: { path, size: 1, modifiedTime: '' } })
    const write = (state: unknown) => writeFileSync(join(dir, 'store', 'drive-sync.json'), JSON.stringify({ pairs: [pair('one'), pair('two')], state }))
    write({ one: rec('old-one'), two: rec('old-two') })
    const readAtStart = loadSyncConfig()
    write({ one: rec('NEW-one'), two: rec('old-two') })
    readAtStart.state.two = rec('NEW-two')
    mentsdAParost(readAtStart.pairs[1]!, readAtStart)
    const after = loadSyncConfig().state
    expect(after.one!.f1!.path).toBe('NEW-one')
    expect(after.two!.f1!.path).toBe('NEW-two')
  })
})
