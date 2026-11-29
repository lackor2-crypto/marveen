// #1024 (owner, 2026-11-29, answer "A"): a backup pair also brings DOWN what
// changed on the cloud side, into the same Life-tree folder, in the same run as
// the upload. The cloud can never destroy anything on the computer:
//   * new cloud file          -> downloaded (only where no local file stands);
//   * changed only in cloud   -> the old local file goes to the Trash first;
//   * changed on both sides   -> nothing is overwritten on either side: the
//                                cloud version lands beside it, and the upload
//                                of that file waits until that copy is gone;
//   * renamed / moved in cloud -> nothing moves here, it is only reported;
//   * deleted in cloud        -> not handled here (the local file stays, #301);
//   * Google Docs / Sheets    -> not pulled (a separate decision).
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, extname, join, resolve, sep } from 'node:path'

export interface CloudEntry {
  id: string
  /** Path inside the pair, built from the cloud names as they are. */
  rel: string
  md5?: string
  size?: number
  modifiedTime?: string
  mimeType?: string
}

export interface PullState {
  path: string
  modifiedTime: string
  size: number
  localMtimeMs?: number
  remoteDeleted?: boolean
  /** Both sides changed: where the cloud version was put, and which one it was. */
  conflict?: { copy: string; modifiedTime: string }
}

export interface PullNotice {
  kind: 'conflict' | 'renamed' | 'bad_name' | 'failed'
  rel: string
  driveId: string
  detail?: string
}

export interface PullDeps {
  /** Writes the cloud file to `dest` (a path that does not exist yet). */
  download: (entry: CloudEntry, dest: string) => Promise<void>
  /** Moves a local file to the Trash; false = it stayed where it was. */
  trash: (abs: string) => boolean
  /** True for a local path (relative to the pair) the pair leaves out. */
  excluded: (rel: string) => boolean
  /** The word in the name of a cloud copy, in the install's language. */
  copyLabel?: string
}

export interface PullResult {
  downloaded: number
  bytes: number
  conflicts: number
  notices: PullNotice[]
}

// The program's own bookkeeping is rewritten locally all the time: the computer's copy is the only valid one.
const SYSTEM_NAME = /^(\..*|marveen-item\.json|desktop\.ini|thumbs\.db|~\$.*|.*\.part)$/i
// Characters the Windows drive under the Life tree cannot hold.
const BAD_CHARS = /[<>:"|?*\\\u0000-\u001f]/

export function safeRel(rel: string): boolean {
  const segs = rel.split('/')
  return segs.every((s) => s !== '' && s !== '.' && s !== '..' && !BAD_CHARS.test(s))
}

export function fileMd5(abs: string): Promise<string> {
  return new Promise((done, fail) => {
    const hash = createHash('md5')
    createReadStream(abs).on('error', fail).on('data', (d) => hash.update(d)).on('end', () => done(hash.digest('hex')))
  })
}

function statOrNull(abs: string): { mtimeMs: number; size: number; isFile: boolean } | null {
  try {
    const s = statSync(abs)
    return { mtimeMs: s.mtimeMs, size: s.size, isFile: s.isFile() }
  } catch { return null }
}

/** "dir/name.ext" -> "dir/name (<label>).ext", with a number when taken. */
export function conflictCopyRel(base: string, rel: string, label = 'felhőből'): string {
  const ext = extname(rel)
  const stem = rel.slice(0, rel.length - ext.length)
  let candidate = `${stem} (${label})${ext}`
  for (let n = 2; existsSync(join(base, candidate)); n++) candidate = `${stem} (${label} ${n})${ext}`
  return candidate
}

/** Local paths that are cloud copies waiting for the owner: the upload leaves them alone. */
export function conflictCopies(state: Record<string, PullState>): Set<string> {
  return new Set(Object.values(state).flatMap((s) => (s.conflict ? [s.conflict.copy] : [])))
}

export async function pullCloudChanges(
  base: string,
  entries: CloudEntry[],
  state: Record<string, PullState>,
  deps: PullDeps,
): Promise<PullResult> {
  const out: PullResult = { downloaded: 0, bytes: 0, conflicts: 0, notices: [] }
  const root = resolve(base)
  const inside = (rel: string) => resolve(root, rel).startsWith(root + sep)
  const trackedPaths = new Set(Object.values(state).map((s) => s.path))
  const copies = conflictCopies(state)

  // Download beside the target first, so a broken transfer changes nothing.
  const fetchTo = async (entry: CloudEntry, rel: string): Promise<string> => {
    const tmp = join(base, `${rel}.pull-${process.pid}.part`)
    mkdirSync(dirname(tmp), { recursive: true })
    try {
      await deps.download(entry, tmp)
      if (entry.md5 && (await fileMd5(tmp)) !== entry.md5) throw new Error('the downloaded content does not match the cloud file')
    } catch (err) {
      rmSync(tmp, { force: true })
      throw err
    }
    return tmp
  }

  const record = (entry: CloudEntry, rel: string): void => {
    const st = statSync(join(base, rel))
    state[entry.id] = { path: rel, modifiedTime: entry.modifiedTime || '', size: st.size, localMtimeMs: st.mtimeMs }
  }

  const keepBoth = async (entry: CloudEntry, rel: string, known: PullState | undefined): Promise<void> => {
    const copy = conflictCopyRel(base, rel, deps.copyLabel)
    const tmp = await fetchTo(entry, copy)
    renameSync(tmp, join(base, copy))
    const st = statSync(join(base, rel))
    state[entry.id] = {
      ...(known ?? { path: rel, modifiedTime: '', size: st.size, localMtimeMs: st.mtimeMs }),
      conflict: { copy, modifiedTime: entry.modifiedTime || '' },
    }
    out.conflicts++
    out.notices.push({ kind: 'conflict', rel, driveId: entry.id, detail: copy })
  }

  for (const entry of entries) {
    // No checksum = a Google-native document or a shortcut: not a plain file.
    if (!entry.md5 || String(entry.mimeType || '').startsWith('application/vnd.google-apps.')) continue
    const known = state[entry.id]
    const rel = known?.path ?? entry.rel
    if (SYSTEM_NAME.test(entry.rel.slice(entry.rel.lastIndexOf('/') + 1))) continue
    if (known?.remoteDeleted) continue
    if (!safeRel(entry.rel) || !inside(entry.rel) || !safeRel(rel) || !inside(rel)) {
      out.notices.push({ kind: 'bad_name', rel: entry.rel, driveId: entry.id })
      continue
    }
    if (deps.excluded(rel) || copies.has(rel)) continue
    if (known && known.path !== entry.rel) out.notices.push({ kind: 'renamed', rel: known.path, driveId: entry.id, detail: entry.rel })

    const abs = join(base, rel)
    const local = statOrNull(abs)
    try {
      if (known?.conflict) {
        const copyGone = !existsSync(join(base, known.conflict.copy))
        const adopted = !!local?.isFile && (await fileMd5(abs)) === entry.md5
        if (adopted) record(entry, rel)
        else if (copyGone && known.conflict.modifiedTime === (entry.modifiedTime || '')) {
          // The owner dealt with the copy: the computer's version may go up now.
          state[entry.id] = { ...known, conflict: undefined, modifiedTime: known.conflict.modifiedTime, localMtimeMs: -1 }
        } else if (local?.isFile && known.conflict.modifiedTime !== (entry.modifiedTime || '')) await keepBoth(entry, rel, known)
        continue
      }
      if (!local) {
        // A tracked file missing here was deleted or moved on the computer: never bring it back.
        if (known || trackedPaths.has(rel)) continue
        const tmp = await fetchTo(entry, rel)
        if (existsSync(abs)) { rmSync(tmp, { force: true }); continue }
        renameSync(tmp, abs)
        record(entry, rel)
        out.downloaded++
        out.bytes += statSync(abs).size
        continue
      }
      if (!local.isFile) continue
      if (known && known.modifiedTime === (entry.modifiedTime || '')) continue
      if ((await fileMd5(abs)) === entry.md5) { record(entry, rel); continue }
      const untouched = !!known && known.localMtimeMs !== undefined
        && Math.round(known.localMtimeMs) === Math.round(local.mtimeMs) && known.size === local.size
      if (!untouched) { await keepBoth(entry, rel, known); continue }
      const tmp = await fetchTo(entry, rel)
      // Saved on the computer while we were downloading: that is a conflict too.
      const now = statOrNull(abs)
      if (!now || now.mtimeMs !== local.mtimeMs || now.size !== local.size) {
        rmSync(tmp, { force: true })
        if (now) await keepBoth(entry, rel, known)
        continue
      }
      if (!deps.trash(abs)) {
        rmSync(tmp, { force: true })
        out.notices.push({ kind: 'failed', rel, driveId: entry.id, detail: 'the old version could not be moved to the Trash, so nothing was replaced' })
        continue
      }
      renameSync(tmp, abs)
      record(entry, rel)
      out.downloaded++
      out.bytes += statSync(abs).size
    } catch (err) {
      out.notices.push({ kind: 'failed', rel, driveId: entry.id, detail: err instanceof Error ? err.message : String(err) })
    }
  }
  return out
}
