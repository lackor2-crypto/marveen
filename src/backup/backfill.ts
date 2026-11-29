/**
 * #1026 (owner TG 8458/8467): an upload that failed once (or a backup made
 * before the cloud was set up) was never sent again. Every backup run now
 * uploads what the cloud is missing:
 *   - Marveen's own backups (local + depot) that the cloud retention would
 *     keep -- uploading one that the next prune removes would loop for ever;
 *   - the other archives under the depot backup folder (sub-folders, legacy
 *     .tar.gz), into the same sub-folder on the cloud, where nothing prunes.
 *
 * Nothing is overwritten and nothing is removed: a cloud file with the same name
 * but a different size is reported as a conflict. An empty cloud file is not a
 * copy (the remnant of a broken upload), so the file is sent again.
 */
import type { ArchiveFile } from './archive-files.js'
import { cloudHolds, cloudListings, walkArchives } from './archive-files.js'
import {
  cloudReason, listDestination, resolveDestinations, type BackupConfig, type DestinationDeps, type RemoteFile,
} from './destinations.js'
import { BACKUP_NAME_RE } from './create.js'
import { planPrune, POLICIES, timeFromName, type BackupEntry } from './retention.js'
import type { KnownBackup } from './state.js'

export interface BackfillResult {
  /** Paths below the cloud folder ("name" or "sub/name"). */
  uploaded: string[]
  conflicts: string[]
  failed: string[]
  /** Why the cloud could not be asked or an upload failed (cloud_auth, ...). */
  reason?: string
  detail?: string
}

const label = (f: { sub: string; name: string }) => (f.sub ? `${f.sub}/${f.name}` : f.name)

export async function backfillCloud(
  cfg: BackupConfig, deps: DestinationDeps, known: Record<string, KnownBackup>,
): Promise<BackfillResult | null> {
  const destinations = resolveDestinations(cfg, deps)
  const cloud = destinations.find((d) => d.id === 'cloud')
  if (!cloud?.enabled) return null
  const api = cloud.kind === 'mega' ? deps.mega : deps.gdrive
  if (!api) return null
  const out: BackfillResult = { uploaded: [], conflicts: [], failed: [] }
  // The depot folder, when it is set up and can be read; the machine's own
  // folder completes it (a copy to the depot can have failed too).
  const files: ArchiveFile[] = []
  const depot = destinations.find((d) => d.id === 'depot')
  if (depot?.enabled && (await listDestination(depot, deps)).ok) {
    try { files.push(...await walkArchives(depot.where!)) } catch (e: any) {
      if (e?.code !== 'ENOENT') { out.reason = 'local_unreadable'; out.detail = String(e?.message || e).slice(0, 300) }
    }
  }
  const local = await listDestination(destinations[0], deps)
  if (local.ok) {
    for (const f of local.files) {
      if (!files.some((x) => x.rotated && x.name === f.name)) files.push({ sub: '', name: f.name, size: f.size, path: f.ref, rotated: true })
    }
  }

  let listings: Map<string, RemoteFile[]>
  try { listings = await cloudListings(api, cloud, files.map((f) => f.sub)) } catch (err) {
    const c = cloudReason(err)
    return { ...out, reason: c.reason, detail: c.detail }
  }
  const mainBackups = listings.get('')!.filter((f) => BACKUP_NAME_RE.test(f.name))

  // A pre-restore copy is the state being replaced: it stays on this machine.
  const own = files.filter((f) => f.rotated && known[f.name]?.kind !== 'pre-restore')
  const entry = (name: string): BackupEntry => ({
    name, time: timeFromName(name), kind: known[name]?.kind, verified: known[name]?.verified === true,
  })
  const names = new Set([...mainBackups.map((f) => f.name), ...own.map((f) => f.name)])
  const kept = new Set(planPrune([...names].map(entry), POLICIES.cloud).keep.map((e) => e.name))
  const wanted = [...own.filter((f) => kept.has(f.name)), ...files.filter((f) => !f.rotated)]
    .sort((a, b) => label(a).localeCompare(label(b)))

  for (const f of wanted) {
    if (!f.size || cloudHolds(f, listings)) continue
    if ((listings.get(f.sub) ?? []).some((x) => x.name === f.name && x.size > 0)) { out.conflicts.push(label(f)); continue }
    try {
      await api.upload(cloud.account!, cloud.folderName!, f.name, f.path, f.sub || undefined)
      out.uploaded.push(label(f))
    } catch (err) {
      const c = cloudReason(err)
      out.failed.push(label(f))
      out.reason = c.reason
      out.detail = c.detail
      // Signed out or offline: the others would fail the same way.
      if (!c.reachable) break
    }
  }
  return out
}
