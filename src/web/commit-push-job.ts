/**
 * "Commit es Push Most" -- a Szinkron gomb testvere.
 *
 * Boss, 2026-09-18: a Szinkron most 10 taroloból csak 2-t frissit, mert a
 * tobbinel commit+push hianyzik (a szinkron SOHA nem ir felul mentetlen
 * munkat). Kell egy gomb, ami a legokosabb ELO, token-nel biro agensre bizza,
 * hogy minden elmaradt tarolot atvizsgaljon, commitoljon es pusholjon (barki
 * hagyta ott) -- utana a Szinkron csont nelkul megy.
 *
 * Ez a modul a DISZPECSER: felmeri az elmaradt tarolokat, kivalasztja a
 * legokosabb elerheto agenst, es kiad neki egy ONMAGABAN teljes munkacsomagot
 * (pontos utak, parancsok, kikotesek). A tenyleges git-munkat az agens vegzi
 * el a sajat munkamenetében -- itt csak a felmeres, a valasztas es a kiadas
 * tortenik. A "kesz" allapotot NEM egy jelentes-fajlbol olvassuk vissza (az
 * nema kudarcra hajlamos), hanem MINDIG friss felmeresbol: a foldi igazsag
 * maguk a tarolok.
 */

import { join } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { MAIN_AGENT_ID, STORE_DIR, APP_LANG, currentOwnerName } from '../config.js'
import { createAgentMessage } from '../db.js'
import { logger } from '../logger.js'
import { scanReposNeedingCommitPush, type CommitPushRepo, type CommitPushScan } from '../git-sync.js'
import { atomicWriteFileSync } from './atomic-write.js'
import { fleetAgentNames, liveWorkerCandidate } from './agent-live-gate-runner.js'
import { pickSmartestWorker, type WorkerCandidate, type WorkerPick } from './smartest-worker.js'

/** Ide jegyezzuk fel az utolso kiadast -- ezt mutatja a gomb alatti sor. */
const DISPATCH_FILE = join(STORE_DIR, 'commit-push-dispatch.json')

/** Egy korabbi kiadas nyoma. A friss allapot mindig a felmeresbol jon. */
export interface CommitPushDispatch {
  /** Mikor adtuk ki (ISO). */
  at: string
  /** Melyik agensnek. */
  agent: string
  /** Milyen modellen fut az agens (a valasztas indoklasahoz). */
  model: string
  /** Hany tarolot kapott. */
  repoCount: number
  /** Az inter-agent uzenet azonositoja (visszakovethetoseghez). */
  messageId: number
}

/** Minden szoba johato agens elo allapota: a fo-agens es a flotta. */
export function listWorkerCandidates(): WorkerCandidate[] {
  // #1008: "elo" = be van jelentkezve, fut es van kerete -- a futo, de
  // kijelentkezett munkamenet nem jelolt (TG 8112).
  return fleetAgentNames().map(liveWorkerCandidate)
}

export function readLastDispatch(): CommitPushDispatch | null {
  if (!existsSync(DISPATCH_FILE)) return null
  try { return JSON.parse(readFileSync(DISPATCH_FILE, 'utf8')) as CommitPushDispatch } catch { return null }
}

function writeLastDispatch(d: CommitPushDispatch): void {
  try { atomicWriteFileSync(DISPATCH_FILE, JSON.stringify(d, null, 2)) } catch { /* a kiadas ettol meg ervenyes */ }
}

/**
 * A munkacsomag szovege -- ONMAGABAN teljes, hogy egy friss telepitesen is
 * ertheto legyen, skill nelkul is. Pontos utak, parancsok es kikotesek.
 * Tiszta fuggveny (nincs I/O), hogy egysegteszt lefedhesse.
 */
export function buildWorkPackage(repos: CommitPushRepo[]): string {
  const lines: string[] = []
  lines.push('[COMMIT-PUSH-MUNKA] A Raktár git-tárolóiban mentetlen munka áll, ezért a Szinkron kihagyja őket.')
  lines.push('Feladat: vizsgáld át MINDEGYIKET, és vidd készre (commit + push) -- teljesen mindegy, ki hagyta ott.')
  lines.push('')
  lines.push(`Érintett tárolók (${repos.length}):`)
  for (const r of repos) {
    const bits: string[] = []
    if (r.dirty > 0) bits.push(`${r.dirty} helyben módosított fájl`)
    if (r.ahead > 0) bits.push(`${r.ahead} fel nem töltött commit`)
    if (r.diverged) bits.push('FIGYELEM: a helyi és a távoli ág szétvált')
    if (!r.hasUpstream) bits.push('nincs távoli ág (első push kell)')
    lines.push(`  - ${r.abs}  (${bits.join(', ') || 'mentetlen munka'})${r.account ? `  [fiók: ${r.account}]` : ''}`)
  }
  lines.push('')
  lines.push('Lépések tárolónként:')
  lines.push('  1. cd a tároló útjába, és nézd meg mi változott: `git status` + `git diff` (és `git diff --staged`).')
  lines.push('  2. Ellenőrizd, nincs-e a változás közt véletlenül titok/kulcs/nagy bináris. Ha gyanús, NE commitold vakon: hagyd ki azt a fájlt, és a végén jelezd a tulajdonosnak.')
  lines.push('     Csak sorvég-eltérés (LF/CRLF) NEM munka, SOHA ne commitold: `git diff --ignore-cr-at-eol --stat` mutatja a valódi változást. Ami abban nem szerepel, azt `git restore -- <fájl>` állítja vissza (tartalom nem vész el) -- a commitja az egész repót átírná, és eltörné a .sh fájlokat.')
  lines.push('  3. `git add -A`, majd ÉRTELMES commit-üzenettel: `git commit -m "..."` (írd le MIT tartalmaz a változás, ne "wip"/"update").')
  lines.push('  4. `git push`. Ha nincs upstream: `git push -u origin HEAD`.')
  lines.push('  5. Ha a helyi és a távoli ág SZÉTVÁLT (diverged): SOHA ne `push --force`. Húzd le fetch-csel, nézd meg, és ha nem egyértelmű a feloldás, hagyd ki és jelezd a tulajdonosnak -- inkább maradjon, mint hogy elvesszen valami.')
  lines.push('')
  lines.push('Amikor MIND kész: írj a tulajdonosnak a Telegram-csatornáján egy rövid sort (hány tároló, mi maradt ki és miért), és hogy most már a "Szinkron most" csont nélkül lefut.')
  lines.push('A tárolók a felhasználó saját git-repói (a Raktárban), NEM a marveen élő fája -- ott a commit+push pontosan a cél.')
  return lines.join('\n')
}

export type DispatchOutcome =
  | { ok: true; kind: 'dispatched'; agent: string; model: string; repoCount: number; messageId: number; message: string }
  | { ok: true; kind: 'nothing'; message: string }
  | { ok: false; kind: 'root_error' | 'no_agent'; message: string }

/**
 * A gomb szervoldali muvelete: felmer, valaszt, kiad.
 *
 * A candidate-listat parameterkent is at lehet adni (teszthez); alapbol az elo
 * flottabol epul.
 */
export async function dispatchCommitPush(
  opts: { scan?: CommitPushScan; candidates?: WorkerCandidate[]; now?: number; lang?: string } = {},
): Promise<DispatchOutcome> {
  const say = (hu: string, en: string): string => ((opts.lang ?? APP_LANG) === 'en' ? en : hu)
  const scan = opts.scan ?? await scanReposNeedingCommitPush()

  // A depo gyokere nem jarhato be -- a NULLA itt "nem lattam oda", nem
  // "minden rendben". Hangosan kell mondani.
  if (scan.rootError) {
    return {
      ok: false, kind: 'root_error',
      message: say(
        `Nem látok a tárolók mappájába (${scan.rootError}). Amíg ez nem áll helyre, nem tudom felmérni, mi maradt el.`,
        `I cannot see into the repositories folder (${scan.rootError}). Until that works again I cannot tell what is behind.`,
      ),
    }
  }

  if (scan.repos.length === 0) {
    return {
      ok: true, kind: 'nothing',
      message: say(
        'Nincs elmaradt tároló: mindegyik commitolva és feltöltve van. A Szinkron most csont nélkül lefut.',
        'No repository is behind: all are committed and pushed. Sync will now run cleanly.',
      ),
    }
  }

  const candidates = opts.candidates ?? listWorkerCandidates()
  const pick: WorkerPick | null = pickSmartestWorker(candidates, opts.now ?? Date.now())
  if (!pick) {
    return {
      ok: false, kind: 'no_agent',
      message: say(
        'Most egyetlen ágens sem tud dolgozni (be van jelentkezve, fut és van 5 órás kerete). Semmit nem adtam ki. Jelentkeztess be egy fiókot vagy indíts el egy ágenst, és próbáld újra.',
        'No agent can work right now (signed in, running and within its 5-hour limit). Nothing was handed out. Sign an account in or start an agent, then try again.',
      ),
    }
  }

  const content = buildWorkPackage(scan.repos)
  const msg = createAgentMessage(MAIN_AGENT_ID, pick.agent, content)
  const dispatch: CommitPushDispatch = {
    at: new Date().toISOString(),
    agent: pick.agent,
    model: pick.model,
    repoCount: scan.repos.length,
    messageId: msg.id,
  }
  writeLastDispatch(dispatch)
  logger.info({ agent: pick.agent, model: pick.model, repos: scan.repos.length, messageId: msg.id }, '[commit-push] kiadva a legokosabb elo agensnek')

  return {
    ok: true, kind: 'dispatched',
    agent: pick.agent, model: pick.model, repoCount: scan.repos.length, messageId: msg.id,
    message: say(
      `${scan.repos.length} tárolót kiadtam a(z) ${pick.agent} ágensnek (${pick.model}) commit+push-ra. Amint kész, szól neked (${currentOwnerName()}) a Telegramon, utána a Szinkron csont nélkül megy.`,
      `Handed ${scan.repos.length} repositories to ${pick.agent} (${pick.model}) to commit and push. It will tell you (${currentOwnerName()}) on Telegram when done; Sync then runs cleanly.`,
    ),
  }
}
