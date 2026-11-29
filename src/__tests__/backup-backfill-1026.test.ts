// #1026 (owner TG 8458/8467): a backup whose upload failed once, or that was made
// before the cloud was set up, stayed on this machine for ever -- the explorer
// kept listing the backup folder under "not uploaded".
import { afterAll, describe, expect, it } from 'vitest'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { defaultConfig, writeConfig, type CloudApi, type DestinationDeps, type RemoteFile } from '../backup/destinations.js'
import { cloudInventory } from '../backup/cloud-inventory.js'
import { runFullBackup } from '../backup/pipeline.js'
import { backupFileName } from '../backup/create.js'
import { generateRecoveryKey } from '../backup/crypto.js'
import { readState, updateState } from '../backup/state.js'
import { populatedInstall } from './backup-fixture.js'

const roots: string[] = []
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }) })

function fakeCloud() {
  const files = new Map<string, RemoteFile>()
  const sent: string[] = []
  const state = { fail: null as Error | null }
  const api: CloudApi = {
    async list(_a, _f, sub) {
      return [...files].filter(([k]) => k.slice(0, Math.max(0, k.lastIndexOf('/'))) === (sub ?? '')).map(([, v]) => v)
    },
    async upload(_a, _f, name, file, sub) {
      const k = sub ? `${sub}/${name}` : name
      sent.push(k)
      if (state.fail) throw state.fail
      files.set(k, { name, size: readFileSync(file).length, ref: k })
    },
    async remove(_a, _f, ref) { files.delete(ref) },
  }
  return { api, files, sent, state }
}

const daysAgo = (days: number, hour: number) => {
  const d = new Date()
  d.setDate(d.getDate() - days)
  d.setHours(hour, 0, 0, 0)
  return backupFileName(d, 'host')
}

function setup(label: string) {
  const f = populatedInstall(label)
  roots.push(f.root)
  const depotRoot = join(f.root, 'depot')
  const dir = join(depotRoot, 'Mentesek')
  mkdirSync(join(dir, 'Regi'), { recursive: true })
  const cloud = fakeCloud()
  const deps: DestinationDeps = { storeDir: f.storeDir, depotRoot: () => depotRoot, depotBackupDir: () => dir, gdrive: cloud.api, lang: 'hu' }
  const cfg = { ...defaultConfig(), cloud: { kind: 'gdrive' as const, account: 'acc', folderName: 'F' } }
  writeConfig(f.storeDir, cfg)
  const key = generateRecoveryKey()
  const run = () => runFullBackup({ kind: 'manual', ctx: f.ctx, recoveryKey: key, deps, encrypt: { kdfN: 1024 }, appCommit: 't' })
  const put = (rel: string, text = 'abcd') => writeFileSync(join(dir, rel), text)
  return { f, deps, cfg, cloud, run, put }
}

describe('missed cloud uploads are caught up (#1026)', () => {
  it('the next run sends what is missing, sub-folders included, and the explorer sees it all as uploaded', async () => {
    const s = setup('fill')
    const older = daysAgo(20, 9), sameDayEarlier = daysAgo(20, 3), inSub = daysAgo(60, 3)
    s.put(older); s.put(sameDayEarlier); s.put(`Regi/${inSub}`); s.put('Regi/old-20260921.tar.gz'); s.put('legacy.tar.gz'); s.put('Regi/note.txt')
    const r = await s.run()
    expect(r.ok, JSON.stringify(r)).toBe(true)
    expect([...s.cloud.files.keys()].sort()).toEqual([`Regi/${inSub}`, 'Regi/old-20260921.tar.gz', 'legacy.tar.gz', older, r.name!].sort())
    // What the retention drops at once is never sent: no upload-then-remove loop.
    expect(s.cloud.sent).not.toContain(sameDayEarlier)
    expect(readState(s.f.storeDir).backfill?.uploaded).toHaveLength(4)
    const inv = await cloudInventory(s.cfg, s.deps, 'Mentesek')
    expect(inv.notOnCloud).toEqual([])
    expect(inv.onCloud).toHaveLength(5)
    s.cloud.sent.length = 0
    const again = await s.run()
    expect(s.cloud.sent).toEqual([again.name])
    expect(s.cloud.files.has('Regi/old-20260921.tar.gz')).toBe(true)
  })

  it('a failed upload is retried by the following run', async () => {
    const s = setup('retry')
    s.cloud.state.fail = new Error('python3: cannot open file')
    s.put('Regi/old.tar.gz')
    const first = await s.run()
    expect(first.backfill).toMatchObject({ uploaded: [], reason: 'cloud_failed' })
    expect(first.backfill!.failed.length).toBeGreaterThan(0)
    s.cloud.state.fail = null
    await new Promise((r) => setTimeout(r, 1100))
    await s.run()
    expect(s.cloud.files.has('Regi/old.tar.gz')).toBe(true)
  })

  it('signed out: nothing more is tried after the refused new file', async () => {
    const s = setup('auth')
    s.cloud.state.fail = new Error('invalid_grant')
    s.put('Regi/old.tar.gz')
    const r = await s.run()
    expect(s.cloud.sent).toEqual([r.name])
    expect(r.ok).toBe(true)
  })

  it('never overwrites: another size is a conflict, an empty remnant is not a copy; pre-restore stays home', async () => {
    const s = setup('conflict')
    const other = daysAgo(10, 3), empty = daysAgo(12, 3), pre = daysAgo(2, 3)
    s.put(other); s.put(empty); s.put(pre)
    updateState(s.f.storeDir, (st) => { st.backups = { [pre]: { kind: 'pre-restore', keyId: null, createdAt: 0 } } })
    s.cloud.files.set(other, { name: other, size: 99, ref: other })
    s.cloud.files.set(empty, { name: empty, size: 0, ref: empty })
    const r = await s.run()
    expect(r.backfill).toMatchObject({ conflicts: [other], uploaded: [empty], failed: [] })
    expect(s.cloud.files.get(other)?.size).toBe(99)
    expect(s.cloud.sent).not.toContain(pre)
  })
})
