/**
 * #1022 (owner TG 8405/8443): which of the backup files lying in the Life tree
 * are really in the cloud. The explorer used to answer from the backup RULES
 * only, so Marveen's own backups showed as "not uploaded" although the daily run
 * copies them to the cloud folder. The answer here is per file: same name and
 * same size on the cloud.
 *
 * "Could not ask" is not "nothing is there": ok=false carries the reason and no
 * file is judged either way. Local reads are asynchronous (slow disks).
 */
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { BACKUP_NAME_RE } from './create.js'
import { listDestination, resolveDestinations, type BackupConfig, type DestinationDeps } from './destinations.js'

export interface CloudInventory {
  /** false: no cloud copy is set up, or there is no backup file in the Life tree to judge. */
  configured: boolean
  ok: boolean
  reason?: string
  kind?: 'drive' | 'mega'
  account?: string
  folderName?: string
  /** The backup folder relative to the Life tree root. */
  dirRel: string
  onCloud: string[]
  notOnCloud: string[]
  checkedAt: number
}

async function localBackups(dir: string, rel: string, out: { rel: string; name: string; size: number }[]): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true })
  for (const e of entries) {
    if (e.isDirectory()) await localBackups(join(dir, e.name), `${rel}/${e.name}`, out)
    else if (e.isFile() && BACKUP_NAME_RE.test(e.name)) out.push({ rel: `${rel}/${e.name}`, name: e.name, size: (await stat(join(dir, e.name))).size })
  }
}

export async function cloudInventory(cfg: BackupConfig, deps: DestinationDeps, dirRel: string): Promise<CloudInventory> {
  const none: CloudInventory = { configured: false, ok: true, dirRel: '', onCloud: [], notOnCloud: [], checkedAt: Date.now() }
  const cloud = resolveDestinations(cfg, deps).find((d) => d.id === 'cloud')
  const dir = deps.depotBackupDir()
  if (!cloud?.enabled || !dir) return none
  const head = {
    configured: true, kind: cloud.kind === 'mega' ? 'mega' as const : 'drive' as const,
    account: cloud.account!, folderName: cloud.folderName!, dirRel,
  }
  const local: { rel: string; name: string; size: number }[] = []
  try { await localBackups(dir, dirRel, local) } catch (e: any) {
    if (e?.code === 'ENOENT') return none
    return { ...none, ...head, ok: false, reason: 'local_unreadable' }
  }
  // Nothing to judge: the cloud is not asked (asking creates the Drive folder).
  if (!local.length) return none
  const l = await listDestination(cloud, deps)
  if (!l.ok) return { ...none, ...head, ok: false, reason: l.reason }
  const there = new Set(l.files.map((f) => `${f.name}\n${f.size}`))
  const has = (f: { name: string; size: number }) => there.has(`${f.name}\n${f.size}`)
  return { ...none, ...head, onCloud: local.filter(has).map((f) => f.rel), notOnCloud: local.filter((f) => !has(f)).map((f) => f.rel) }
}

/** One question at a time, remembered for a while: the explorer asks on every opening. */
export function cachedInventory(ask: () => Promise<CloudInventory>, okMs = 5 * 60_000, failedMs = 60_000) {
  let last: CloudInventory | null = null
  let pending: Promise<CloudInventory> | null = null
  let generation = 0
  return {
    get(): Promise<CloudInventory> {
      if (last && Date.now() - last.checkedAt < (last.ok ? okMs : failedMs)) return Promise.resolve(last)
      if (!pending) {
        const mine = generation
        const p: Promise<CloudInventory> = ask()
          .then((r) => { if (mine === generation) last = r; return r })
          .finally(() => { if (pending === p) pending = null })
        pending = p
      }
      return pending
    },
    /** A backup ran or the settings changed: the next question goes to the cloud again. */
    forget(): void { generation++; last = null; pending = null },
  }
}
