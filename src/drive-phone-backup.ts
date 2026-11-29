/**
 * #1019 PHONE BACKUP: keep the last TWO versions of a file a phone keeps writing to the Drive.
 *
 * A phone backup app (SMS Backup & Restore and alike) overwrites the same file on the Drive; the collect pair
 * brings every new state down into the storage folder. This moves each new version into ONE place in the Life tree
 * as `<name>` (newest) and `<name> old` (the one before):
 *   the previous "old" is deleted -> "newest" becomes "old" -> the new file is moved in as "newest"
 *   (across disks: copied, verified by content, then the storage copy is deleted).
 * Owner decision (2026-11-29): rotate on every new downloaded version; files of the same minute are one backup
 * under two names, only one of them is kept.
 *
 * Nothing is deleted before its replacement is on disk. A file in the target folder that this feature
 * did not write itself is never touched: the group stops and says so. All disk work is asynchronous (#950).
 */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, lstat, mkdir, readdir, rename, stat, unlink, utimes } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'

/** `md5` is '' until something has to be compared with it (reading 700 MB for nothing helps nobody). */
export interface PhoneSlot { size: number; mtimeMs: number; md5: string }

export interface PhoneBackupConfig {
  /** Life-tree folder the two versions live in. */
  folder: string
  /** The names the backup is kept under, e.g. ["sms.xml", "calls.xml"]. */
  names: string[]
  /** Word put before the extension of the previous version ("régi" / "old"). */
  oldWord: string
  /** What this feature itself wrote into the folder, by file name: only these may be renamed or deleted. */
  written: Record<string, PhoneSlot>
}

export type PhoneProblemCode = 'foreign' | 'two_folders' | 'older' | 'io'

export interface PhoneResult {
  /** New versions that went (or, in a preview, would go) into the folder. */
  stored: Array<{ name: string; from: string }>
  /** Previous versions deleted from the folder because a newer pair replaced them. */
  dropped: string[]
  /** Storage copies deleted; `into` is the folder file that holds the same backup ('' = a same-minute twin). */
  removed: Array<{ rel: string; into: string }>
  /** Files renamed to the "old" name. */
  rotated: Array<{ from: string; to: string; fresh: boolean }>
  problems: Array<{ code: PhoneProblemCode; name: string; detail: string }>
}

export const emptyPhoneResult = (): PhoneResult => ({ stored: [], dropped: [], removed: [], rotated: [], problems: [] })

export function oldName(name: string, word: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? `${name.slice(0, dot)} ${word}${name.slice(dot)}` : `${name} ${word}`
}

/** "sms.xml" owns "sms.xml", "sms (2026-11-25).xml" and "sms-20261117110110.xml", not "smsfoo.xml". */
export function belongsTo(file: string, name: string): boolean {
  const dot = name.lastIndexOf('.')
  const stem = (dot > 0 ? name.slice(0, dot) : name).toLowerCase()
  const ext = (dot > 0 ? name.slice(dot) : '').toLowerCase()
  const f = file.toLowerCase()
  if (!f.startsWith(stem) || !f.endsWith(ext) || f.length < stem.length + ext.length) return false
  const mid = f.slice(stem.length, f.length - ext.length)
  return mid === '' || /^[ ._(-]/.test(mid)
}

/** A usable list of names, or null: plain file names with an extension, no path, no duplicates. */
export function cleanNames(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null
  const out: string[] = []
  for (const r of raw) {
    const n = String(r ?? '').trim()
    if (!n) continue
    // eslint-disable-next-line no-control-regex
    if (/[\\/\u0000-\u001f]/.test(n) || !/^[^.].*\.[A-Za-z0-9]+$/.test(n)) return null
    if (!out.some((o) => o.toLowerCase() === n.toLowerCase())) out.push(n)
  }
  // Two names claiming the same files ("sms.xml" and "sms-old.xml") would fight over them.
  if (out.some((a) => out.some((b) => a !== b && belongsTo(a, b)))) return null
  return out.length ? out : null
}

const minute = (ms: number): number => Math.floor(ms / 60_000)

async function md5Of(abs: string): Promise<string> {
  const h = createHash('md5')
  for await (const chunk of createReadStream(abs)) h.update(chunk as Buffer)
  return h.digest('hex')
}

async function exists(abs: string): Promise<boolean> {
  try { await stat(abs); return true } catch (err: any) {
    if (err?.code === 'ENOENT') return false
    throw err
  }
}

async function sizeAndTime(abs: string): Promise<{ size: number; mtimeMs: number } | null> {
  try {
    const st = await stat(abs)
    return st.isFile() ? { size: st.size, mtimeMs: st.mtimeMs } : null
  } catch (err: any) {
    if (err?.code === 'ENOENT') return null
    throw err
  }
}

interface Candidate { abs: string; rel: string; file: string; size: number; mtimeMs: number }

async function walk(base: string, dir: string, out: Candidate[], names: string[]): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true })
  for (const e of entries) {
    const abs = join(dir, e.name)
    if (e.isDirectory()) { await walk(base, abs, out, names); continue }
    if (!e.isFile() || !names.some((n) => belongsTo(e.name, n))) continue
    const st = await lstat(abs)
    out.push({ abs, rel: relative(base, abs).split(sep).join('/'), file: e.name, size: st.size, mtimeMs: st.mtimeMs })
  }
}

/** Of the files of one minute, the one that stands for the backup: the plain name, then our dated copy of it. */
function representative(group: Candidate[], name: string): Candidate {
  const stem = name.slice(0, name.lastIndexOf('.')).toLowerCase()
  const rank = (c: Candidate): number => (c.file.toLowerCase() === name.toLowerCase() ? 0 : c.file.toLowerCase().startsWith(`${stem} (`) ? 1 : 2)
  return [...group].sort((a, b) => rank(a) - rank(b) || b.mtimeMs - a.mtimeMs)[0]!
}

/**
 * Move what the storage folder holds into the target folder. `dryRun` writes nothing and compares by size and time
 * only; the real run compares contents. The returned `written` is what must be saved back into the settings; `save`
 * is called after every change in the folder, so that an interrupted run still knows which files are its own.
 */
export async function runPhoneBackup(a: {
  storageAbs: string
  targetAbs: string
  cfg: PhoneBackupConfig
  dryRun: boolean
  save?: (written: Record<string, PhoneSlot>) => void
  /** Tests only: how a file is moved (to exercise the other-disk path). */
  move?: (from: string, to: string) => Promise<void>
}): Promise<{ result: PhoneResult; written: Record<string, PhoneSlot> }> {
  const { storageAbs, targetAbs, cfg, dryRun } = a
  const result = emptyPhoneResult()
  const written: Record<string, PhoneSlot> = { ...cfg.written }
  const all: Candidate[] = []
  // The program takes empty storage folders away (#513): no folder simply means nothing new has arrived.
  if (await exists(storageAbs)) await walk(storageAbs, storageAbs, all, cfg.names)
  if (!dryRun && all.length) await mkdir(targetAbs, { recursive: true })

  for (const name of cfg.names) {
    const mine = all.filter((c) => belongsTo(c.file, name))
    if (!mine.length) continue
    const dirs = new Set(mine.map((c) => dirname(c.abs)))
    if (dirs.size > 1) {
      result.problems.push({ code: 'two_folders', name, detail: [...dirs].map((d) => relative(storageAbs, d) || '.').join(', ') })
      continue
    }
    const prev = oldName(name, cfg.oldWord)
    const abs = (n: string): string => join(targetAbs, n)
    try {
      // What is in the target folder now, and is it ours?
      const slots: Record<string, PhoneSlot | null> = {}
      let foreign = ''
      for (const n of [name, prev]) {
        const st = await sizeAndTime(abs(n))
        if (!st) { slots[n] = null; delete written[n]; continue }
        const w = written[n]
        // 2 s: some filesystems store file times coarser than they were set.
        if (!w || w.size !== st.size || Math.abs(w.mtimeMs - st.mtimeMs) > 2000) { foreign = n; break }
        slots[n] = { ...w }
      }
      if (foreign) { result.problems.push({ code: 'foreign', name, detail: foreign }); continue }

      const put = (n: string, s: PhoneSlot | null): void => {
        slots[n] = s
        if (s) written[n] = s
        else delete written[n]
        if (!dryRun) a.save?.({ ...written })
      }

      // Names filled during this run: renaming or replacing those is not news, the final place of each file is.
      const fresh = new Set<string>()
      const byMinute = new Map<number, Candidate[]>()
      for (const c of mine) byMinute.set(minute(c.mtimeMs), [...(byMinute.get(minute(c.mtimeMs)) || []), c])
      // Oldest first, so that two new versions in one run end up as "old" and "newest".
      for (const m of [...byMinute.keys()].sort((x, y) => x - y)) {
        const group = byMinute.get(m)!
        const rep = representative(group, name)
        const twins = group.filter((c) => c !== rep)
        let repMd5 = ''
        const same = async (n: string): Promise<boolean> => {
          const s = slots[n]
          if (!s || s.size !== rep.size) return false
          if (dryRun) return Math.abs(s.mtimeMs - rep.mtimeMs) <= 2000
          if (!s.md5) put(n, { ...s, md5: await md5Of(abs(n)) })
          repMd5 = repMd5 || await md5Of(rep.abs)
          return repMd5 === slots[n]!.md5
        }
        const sameMinute = (n: string): boolean => !!slots[n] && minute(slots[n]!.mtimeMs) === m
        let into = ''
        let moved = false
        if (await same(name)) into = name
        else if (await same(prev)) into = prev
        else if (!sameMinute(name) && !sameMinute(prev)) {
          const cur = slots[name]
          const old = slots[prev]
          const asOld = !!cur && rep.mtimeMs < cur.mtimeMs
          if (asOld && old && rep.mtimeMs < old.mtimeMs) {
            // Older than both stored versions and neither of them: left where it is, and said.
            result.problems.push({ code: 'older', name, detail: group.map((c) => c.rel).join(', ') })
            continue
          }
          const destName = asOld ? prev : name
          if (old && (asOld || cur)) {
            if (!dryRun) await unlink(abs(prev))
            if (!fresh.has(prev)) result.dropped.push(prev)
            fresh.delete(prev)
            for (const r of result.removed) if (r.into === prev) r.into = ''
            put(prev, null)
          }
          if (!asOld && cur) {
            if (!dryRun) await rename(abs(name), abs(prev))
            result.rotated.push({ from: name, to: prev, fresh: fresh.has(name) })
            if (fresh.delete(name)) fresh.add(prev)
            for (const r of result.removed) if (r.into === name) r.into = prev
            put(prev, cur)
            put(name, null)
          }
          if (!dryRun) await (a.move || moveFile)(rep.abs, abs(destName))
          moved = true
          put(destName, {
            size: rep.size,
            mtimeMs: dryRun ? rep.mtimeMs : (await stat(abs(destName))).mtimeMs,
            md5: repMd5,
          })
          result.stored.push({ name: destName, from: rep.rel })
          fresh.add(destName)
          into = destName
        }
        // The backup is in the folder: its storage copies go.
        for (const c of [rep, ...twins]) {
          if (!dryRun && !(c === rep && moved)) await unlink(c.abs)
          result.removed.push({ rel: c.rel, into: c === rep ? into : '' })
        }
      }
    } catch (err: any) {
      result.problems.push({ code: 'io', name, detail: String(err?.message || err).slice(0, 200) })
    }
  }
  return { result, written: dryRun ? cfg.written : written }
}

/** Move without ever overwriting by accident; across disks: copy, verify the content, only then drop the source. */
export async function moveFile(from: string, to: string): Promise<void> {
  if (await sizeAndTime(to)) throw new Error(`there is already a file at ${to}`)
  try {
    await rename(from, to)
  } catch (err: any) {
    if (err?.code !== 'EXDEV') throw err
    await copyAcross(from, to)
  }
}

export async function copyAcross(from: string, to: string): Promise<void> {
  const tmp = `${to}.part`
  const st = await stat(from)
  await copyFile(from, tmp)
  if (await md5Of(tmp) !== await md5Of(from)) {
    await unlink(tmp)
    throw new Error(`the copy of ${from} differs from the original`)
  }
  await utimes(tmp, st.atime, st.mtime)
  await rename(tmp, to)
  await unlink(from)
}

/**
 * Carry the collect pair's download records along: a moved storage copy must not be downloaded again, and the
 * Drive-trash step must find its content in the folder. `rows` is changed in place.
 */
export function markMovedRows(
  rows: Record<string, { path: string; moved?: boolean; movedTo?: string }>,
  result: PhoneResult,
): void {
  // Files moved earlier follow the renames inside the folder.
  for (const shift of result.rotated) {
    for (const row of Object.values(rows)) {
      if (!row.moved) continue
      if (row.movedTo === shift.to) row.movedTo = ''
      else if (row.movedTo === shift.from) row.movedTo = shift.to
    }
  }
  for (const gone of result.removed) {
    for (const row of Object.values(rows)) {
      if (row.moved || row.path !== gone.rel) continue
      row.moved = true
      row.movedTo = gone.into
    }
  }
}
