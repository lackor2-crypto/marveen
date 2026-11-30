// #1042: a new work folder for a new VS Code programmer, picked in the dashboard's folder chooser. The chooser shows the
// executor machine's folders, so the path is a Windows one; the server makes it only where it reaches that very disk.
import { mkdir, stat } from 'node:fs/promises'
import { toLocalWorkspacePath } from './code-bridge-workspace.js'

export type NewFolderResult =
  | { ok: true; path: string }
  | { ok: false; status: number; errorKey: string; errorParams?: Record<string, string> }

/** Characters and names Windows does not allow in a folder name. */
export function badFolderName(name: string): boolean {
  return !name || name === '.' || name === '..' || /[<>:"/\\|?*\u0000-\u001f]/.test(name) || /[. ]$/.test(name)
    || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(name)
}

export async function makeWorkFolder(parent: string, rawName: string, toLocal: (p: string) => string | null = toLocalWorkspacePath): Promise<NewFolderResult> {
  const name = rawName.trim()
  if (badFolderName(name)) return { ok: false, status: 400, errorKey: 'cb.err.folder_bad_name' }
  const sep = parent.includes('\\') ? '\\' : '/'
  const path = parent.replace(/[\\/]+$/, '') + sep + name
  const localParent = parent ? toLocal(parent.endsWith(':') ? parent + '\\' : parent) : null
  const local = localParent ? localParent.replace(/\/+$/, '') + '/' + name : null
  // A parent this server cannot see may be on another machine: then it is not guessed, the owner makes it there.
  if (!local || !(await stat(localParent!).then((s) => s.isDirectory(), () => false))) return { ok: false, status: 409, errorKey: 'cb.err.folder_unreachable' }
  try {
    await mkdir(local)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'EEXIST') return { ok: false, status: 409, errorKey: 'cb.err.folder_exists', errorParams: { name } }
    return { ok: false, status: 500, errorKey: 'cb.err.folder_failed', errorParams: { detail: (e as Error).message } }
  }
  return { ok: true, path }
}
