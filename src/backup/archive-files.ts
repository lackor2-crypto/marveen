/**
 * #1026: the backup archives lying in the depot backup folder, as the cloud
 * should mirror them. One walk shared by the backfill (what to upload) and the
 * explorer's inventory (what is already there), so the two cannot disagree.
 *
 * `sub` is the folder below the backup folder ('' = the folder itself). A file
 * is `rotated` when it is one of Marveen's own backups in the folder itself:
 * those follow the retention rules. Everything else (older archives the owner
 * keeps in a sub-folder, legacy .tar.gz) is mirrored and never pruned.
 * All reads are asynchronous (slow disks).
 */
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { BACKUP_NAME_RE } from './create.js'
import type { CloudApi, Destination, RemoteFile } from './destinations.js'

export const ARCHIVE_NAME_RE = /\.(mbk|tar\.gz)$/i

export interface ArchiveFile { sub: string; name: string; size: number; path: string; rotated: boolean }

export async function walkArchives(dir: string, sub = '', out: ArchiveFile[] = []): Promise<ArchiveFile[]> {
  const entries = await readdir(sub ? join(dir, sub) : dir, { withFileTypes: true })
  for (const e of entries) {
    const rel = sub ? `${sub}/${e.name}` : e.name
    if (e.isDirectory()) await walkArchives(dir, rel, out)
    else if (e.isFile() && ARCHIVE_NAME_RE.test(e.name)) {
      const path = join(dir, rel)
      out.push({ sub, name: e.name, size: (await stat(path)).size, path, rotated: !sub && BACKUP_NAME_RE.test(e.name) })
    }
  }
  return out
}

/**
 * The cloud side of the same walk: the main folder and every sub-folder in `subs`,
 * with ALL their files (the retention listing shows Marveen's own backups only).
 * Throws when the cloud cannot be asked.
 */
export async function cloudListings(api: CloudApi, cloud: Destination, subs: Iterable<string>): Promise<Map<string, RemoteFile[]>> {
  const out = new Map<string, RemoteFile[]>()
  for (const sub of new Set(['', ...subs])) out.set(sub, await api.list(cloud.account!, cloud.folderName!, sub || undefined))
  return out
}

/** On the cloud = same name AND size. A backup moved into a sub-folder may still lie in the main cloud folder. */
export function cloudHolds(f: Pick<ArchiveFile, 'name' | 'size' | 'sub'>, listings: Map<string, RemoteFile[]>): boolean {
  const same = (x: RemoteFile) => x.name === f.name && x.size === f.size
  return (listings.get(f.sub) ?? []).some(same) || (listings.get('') ?? []).some(same)
}
