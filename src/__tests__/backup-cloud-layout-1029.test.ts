/**
 * #1029 -- one Marveen folder on the cloud: system backups go to <folder>/Rendszer, the Life-tree backups to
 * <folder>/Mappák, and what lies in the old places is still found.
 */
import { describe, it, expect } from 'vitest'
import { systemLayout, foldersSubName } from '../backup/cloud-layout.js'
import type { CloudApi, RemoteFile } from '../backup/destinations.js'
import { backupDriveRootPath, isOwnBackupFolder } from '../web/routes/drive-sync.js'

function treeCloud(): CloudApi & { files: Map<string, string[]> } {
  const files = new Map<string, string[]>()
  const entry = (sub: string, name: string): RemoteFile => ({ name, size: 1, ref: sub ? `${sub}/${name}` : name })
  return {
    files,
    async list(_a, _f, sub) { return (files.get(sub ?? '') ?? []).map((n) => entry(sub ?? '', n)) },
    async upload(_a, _f, name, _file, sub) { files.set(sub ?? '', [...(files.get(sub ?? '') ?? []), name]) },
    async remove() {},
  }
}

describe('system backups in the common cloud folder (#1029)', () => {
  it('uploads below the system sub-folder, archive sub-folders included', async () => {
    const cloud = treeCloud()
    const api = systemLayout(cloud, 'hu')
    await api.upload('a', 'Marveen mentések', 'x.mbk', '/tmp/x')
    await api.upload('a', 'Marveen mentések', 'y.mbk', '/tmp/y', 'Régi/2026')
    expect([...cloud.files.keys()]).toEqual(['Rendszer', 'Rendszer/Régi/2026'])
  })

  it('a listing also finds what still lies in the old place', async () => {
    const cloud = treeCloud()
    cloud.files.set('', ['old.mbk'])
    cloud.files.set('Rendszer', ['new.mbk'])
    cloud.files.set('System', ['english.mbk'])
    const names = (await systemLayout(cloud, 'hu').list('a', 'f')).map((f) => f.name)
    expect(names.sort()).toEqual(['english.mbk', 'new.mbk', 'old.mbk'])
  })
})

describe('Life-tree backups in the common cloud folder (#1029)', () => {
  it('are created in <backup folder>/Mappák', () => {
    expect(backupDriveRootPath(null, 'hu')).toEqual(['Marveen mentések', foldersSubName('hu')])
    expect(backupDriveRootPath('Sajat nev', 'hu')).toEqual(['Sajat nev', 'Mappák'])
    expect(backupDriveRootPath(null, 'en')).toEqual(['Marveen backups', 'Folders'])
  })

  it('are never pulled down again, in the new and in the old place; other files of the folder are', () => {
    const roots = ['Marveen mentések']
    expect(isOwnBackupFolder('Marveen mentések/Mappák', 'Mappák', null, roots)).toBe(true)
    expect(isOwnBackupFolder('Marveen mentések/Rendszer', 'Rendszer', null, roots)).toBe(true)
    expect(isOwnBackupFolder('Marveen mentés', 'Marveen mentés', null, roots)).toBe(true)
    expect(isOwnBackupFolder('valami/Projekt', 'Projekt', { marveenPath: 'Projekt' }, roots)).toBe(true)
    // other apps (SMS Backup & Restore) keep their files in the same folder
    expect(isOwnBackupFolder('Marveen mentések', 'Marveen mentések', null, roots)).toBe(false)
    expect(isOwnBackupFolder('Marveen mentések/SMS', 'SMS', null, roots)).toBe(false)
    expect(isOwnBackupFolder('Fotók/Mappák', 'Mappák', null, roots)).toBe(false)
  })
})
