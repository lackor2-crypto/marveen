// #1027: a restore must not copy the identity of a folder that still exists.
import { readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { LIFE_FOLDER_MARKER } from './life-folder-ids.js'

export interface KnownFolderId {
  id: string
  /** Absolute path of the folder the registry has this id on. */
  dir: string
}

function readId(file: string): string {
  try { return readFileSync(file, 'utf-8').trim() } catch { return '' }
}

/** Is `file` a just-written folder marker whose id another folder on disk carries right now? */
export function isTakenMarker(file: string, known: KnownFolderId[]): boolean {
  if (basename(file) !== LIFE_FOLDER_MARKER) return false
  const id = readId(file)
  if (!id) return false
  const here = resolve(dirname(file))
  return known.some((k) => k.id === id && resolve(k.dir) !== here && readId(join(k.dir, LIFE_FOLDER_MARKER)) === id)
}
