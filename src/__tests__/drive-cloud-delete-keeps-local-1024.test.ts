// #1024 (owner, 2026-11-29): deleting on the computer may be carried to the
// Drive (asked per file); a deletion on the Drive must never remove the local
// copy, not even with a "yes".
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setDeleteQueueStoreDir, syncQueueForPair, loadDeleteQueue, itemId } from '../drive-delete-queue.js'
import { decideDeletion } from '../web/routes/drive-sync.js'

let dir = ''
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'keep-')); setDeleteQueueStoreDir(dir) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

const item = { pairLabel: 'p', account: 'a', driveId: 'x', relPath: 'f.txt', localPath: '/nowhere/f.txt', size: 1 }

describe('#1024 -- a Drive-side deletion cannot delete the local copy', () => {
  for (const backup of [true, undefined]) {
    it(`"yes" on a cloud-side item is refused (backup=${backup === true})`, async () => {
      syncQueueForPair('p1', 'down', [{ ...item, ...(backup ? { backup } : {}) }])
      const r = await decideDeletion(itemId('down', 'p1', 'x'), true)
      expect(r.status).toBe(400)
      expect(r.body.code).toBe('local_delete_removed')
      expect(loadDeleteQueue().items).toHaveLength(1)
    })
  }

  it('"keep it" still clears the item', async () => {
    syncQueueForPair('p1', 'down', [item])
    expect((await decideDeletion(itemId('down', 'p1', 'x'), false)).body.done).toBe('kept')
  })

  it('neither the server nor the page offers a local delete', () => {
    const root = join(__dirname, '../..')
    const route = readFileSync(join(root, 'src/web/routes/drive-sync.ts'), 'utf8')
    const decide = route.slice(route.indexOf('export async function decideDeletion'), route.indexOf('function reuploadItems'))
    expect(decide).not.toContain('trashLife')
    const app = readFileSync(join(root, 'web/app.js'), 'utf8')
    for (const key of ['ddel.delete_here', 'ddel.confirm_down', 'ddel.done_down']) expect(app).not.toContain(key)
  })
})

describe('#1024 -- a pull notice is written once', () => {
  // gond() already puts the line into the run's error list; seen live as a doubled "renamed in the cloud" line.
  it('the pull phase reports through gond() only', () => {
    const route = readFileSync(join(__dirname, '../web/routes/drive-sync.ts'), 'utf8')
    const phase = route.slice(route.indexOf('async function lehozasPhase'), route.indexOf('function pullReason'))
    expect(phase).toContain('gond({')
    expect(phase).not.toContain('errors.push')
  })
})
