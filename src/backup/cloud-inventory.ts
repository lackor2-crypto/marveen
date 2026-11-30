/**
 * #1022 (owner TG 8405/8443): which of the backup archives lying in the Life tree
 * are really in the cloud. The explorer used to answer from the backup RULES
 * only, so Marveen's own backups showed as "not uploaded" although the daily run
 * copies them to the cloud folder. The answer here is per file: same name and
 * same size on the cloud, in the main folder or the matching sub-folder (#1026).
 *
 * "Could not ask" is not "nothing is there": ok=false carries the reason and no
 * file is judged either way. Local reads are asynchronous (slow disks).
 */
import { systemSubName } from './cloud-layout.js'
import { cloudHolds, cloudListings, walkArchives, type ArchiveFile } from './archive-files.js'
import {
  cloudReason, resolveDestinations, type BackupConfig, type DestinationDeps, type RemoteFile,
} from './destinations.js'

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

export async function cloudInventory(cfg: BackupConfig, deps: DestinationDeps, dirRel: string): Promise<CloudInventory> {
  const none: CloudInventory = { configured: false, ok: true, dirRel: '', onCloud: [], notOnCloud: [], checkedAt: Date.now() }
  const cloud = resolveDestinations(cfg, deps).find((d) => d.id === 'cloud')
  const dir = deps.depotBackupDir()
  if (!cloud?.enabled || !dir) return none
  const head = {
    configured: true, kind: cloud.kind === 'mega' ? 'mega' as const : 'drive' as const,
    account: cloud.account!, folderName: `${cloud.folderName!}/${systemSubName(deps.lang)}`, dirRel,
  }
  let local: ArchiveFile[]
  try { local = await walkArchives(dir) } catch (e: any) {
    if (e?.code === 'ENOENT') return none
    return { ...none, ...head, ok: false, reason: 'local_unreadable' }
  }
  // Nothing to judge: the cloud is not asked (asking creates the Drive folder).
  if (!local.length) return none
  const api = cloud.kind === 'mega' ? deps.mega : deps.gdrive
  if (!api) return { ...none, ...head, ok: false, reason: 'cloud_unavailable' }
  let listings: Map<string, RemoteFile[]>
  try { listings = await cloudListings(api, cloud, local.map((f) => f.sub)) } catch (err) {
    return { ...none, ...head, ok: false, reason: cloudReason(err).reason }
  }
  const rel = (f: ArchiveFile) => `${dirRel}/${f.sub ? `${f.sub}/` : ''}${f.name}`
  const onCloud = local.filter((f) => cloudHolds(f, listings))
  return { ...none, ...head, onCloud: onCloud.map(rel), notOnCloud: local.filter((f) => !onCloud.includes(f)).map(rel) }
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
