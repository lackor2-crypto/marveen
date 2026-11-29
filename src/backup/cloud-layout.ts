/**
 * ONE Marveen folder on the cloud (#1029, owner 2026-11-29): the Drive used to show two almost equally named folders,
 * "Marveen mentések" (full system backups) and "Marveen mentés" (the backed-up folders of the Life tree).  Now there is
 * one: <backup folder>/Rendszer for the system backups and <backup folder>/Mappák for the Life-tree folders.
 *
 * What already lies in the old places is still found: nothing is moved or deleted by the program.
 */
import type { CloudApi, RemoteFile } from './destinations.js'

type Lang = 'hu' | 'en'

const SYSTEM_SUB: Record<Lang, string> = { hu: 'Rendszer', en: 'System' }
const FOLDERS_SUB: Record<Lang, string> = { hu: 'Mappák', en: 'Folders' }

export const systemSubName = (lang: Lang = 'hu'): string => SYSTEM_SUB[lang]
export const foldersSubName = (lang: Lang = 'hu'): string => FOLDERS_SUB[lang]
/** Every name the sub-folder of the Life-tree backups can have: the interface language may have changed since. */
export const FOLDERS_SUB_NAMES: readonly string[] = Object.values(FOLDERS_SUB)

const join = (...parts: (string | undefined)[]): string => parts.filter(Boolean).join('/')

/**
 * The system backups' view of a cloud: writes go below the system sub-folder; a listing also holds what lies in the old
 * place (directly in the backup folder).  `ref` stays whatever the adapter answers, relative to the backup folder.
 */
export function systemLayout(api: CloudApi, lang: Lang = 'hu'): CloudApi {
  const own = systemSubName(lang)
  const places = (sub?: string): string[] => [join(own, sub), ...Object.values(SYSTEM_SUB).filter((n) => n !== own).map((n) => join(n, sub)), sub ?? '']
  return {
    async list(account, folder, sub) {
      const out: RemoteFile[] = []
      // One after the other: the first call may create the backup folder, and two at once would create it twice.
      for (const place of places(sub)) out.push(...await api.list(account, folder, place || undefined))
      return out
    },
    upload: (account, folder, name, file, sub) => api.upload(account, folder, name, file, join(own, sub)),
    remove: (account, folder, ref) => api.remove(account, folder, ref),
    ...(api.download ? { download: (account: string, folder: string, ref: string, dest: string) => api.download!(account, folder, ref, dest) } : {}),
  }
}
