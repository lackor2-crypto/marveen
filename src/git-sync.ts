/**
 * GIT-SZINKRON: a fában lévő ÖSSZES repó magától friss marad.
 *
 * Boss, 2026-08-21: "es tegyel erre egy olyat hogy automatikausan
 * szinkronizalja magat mindig." + "meg az osszes git ahol van a
 * mapparendszerben. mind szinkronizaljon automatan"
 *
 * A VEZERELV: a szinkron SOHA nem semmisit meg helyi munkat.
 *
 * Ezert nem `git pull`-t futtatunk vakon, hanem harom lepesben dolgozunk:
 *   1. `fetch` -- ez mindig biztonsagos, csak letolt, semmit nem ir at,
 *   2. megnezzuk, tiszta-e a munkapeldany es van-e fel nem toltott commit,
 *   3. es CSAK akkor lepunk elore, ha a lepes `--ff-only`, vagyis a helyi
 *      allapot a tavoli ELOZMENYE. Ha nem az, kihagyjuk, es megmondjuk, miert.
 *
 * Egy piszkos vagy elorefutott repot inkabb hagyunk elavultan, mint hogy
 * barmit is elveszitsunk belole. A `fetch` viszont olyankor is lefut, tehat a
 * `repo-status` mondata ("N commit nincs feltolva") IGAZAT mond -- nem regi
 * adatbol beszel.
 */

import { execFile } from 'node:child_process'
import type { Dirent } from 'node:fs'
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { promises as fsp } from 'node:fs'
import { join, sep } from 'node:path'
import { STORE_DIR } from './config.js'
import { explorerRoot, toLifeRel } from './life-explorer.js'
import { DEPOT_PROJECTS } from './depot.js'
import { trashRelPath } from './life-tree.js'
import { gitEnvFor } from './git-accounts.js'
import { SCHEDULED_TASKS_DIR } from './web/scheduled-tasks-io.js'
import { logger } from './logger.js'
import { onWake } from './wake-detect.js'
import { gatedInterval } from './background-gate.js'

/** Ide irjuk, mikor futott utoljara -- ezt mutatja a felulet. */
const STATE_FILE = join(STORE_DIR, 'git-sync.json')

/** Ezekbe sose nezunk bele: nincs bennuk repo, viszont tizezer fajl van. */
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.cache', '$RECYCLE.BIN', 'System Volume Information'])

/** Meddig keresunk lefele. A repok a fa aljan vannak, de nem a foldalatt. */
const MAX_DEPTH = 8

/**
 * Halozati eredetu-e a git hibauzenete?
 *
 * SZANDEKOSAN ugyanazok a mintak, mint a `system-health.ts` `hibaOka()`
 * fuggvenyeben. Ha a ketto szetcsuszik, a szinkron ``halozat``-nak konyvel valamit,
 * amit az onellenorzes ``ismeretlen ok``-kent ir ki -- ket igazsag ugyanarrol,
 * ami pont a talalgatas, amit a szabaly tilt.
 *
 * Amit NEM tekintunk halozatnak: a hitelesitesi hiba. Egy lejart kulcs nem
 * javul meg attol, hogy varunk -- azt hangosan kell mondani.
 */
export function halozatiHiba(uzenet: string): boolean {
  const sz = String(uzenet || '').toLowerCase()
  const kulcs = /authentication failed|could not read username|could not read password|permission denied|terminal prompts disabled|invalid username or (token|password)|http 40[13]/.test(sz)
  if (kulcs) return false
  return /could not resolve host|connection timed out|connection refused|network is unreachable|operation timed out|temporary failure in name resolution|failed to connect|ssl connect error/.test(sz)
}

export interface SyncResult {
  rel: string
  /** 'frissitve' | 'naprakesz' | 'kihagyva' | 'halozat nelkul' | 'hiba'
   *
   *  Az 'offline' KULON ag, nem az 'error' egyik fajtaja. Boss, 2026-08-26:
   *  ``minden rendben van de o szol hogy nincs.`` Merve ugyanaznap: a reggeli
   *  het hiba mind ez volt -- `Could not resolve host: github.com` --, mert a
   *  lehuzas ebredes utan azonnal futott, mielott a WSL-ben feljott volna a
   *  nevfeloldas. Egy oraval kesobb minden mukodott. Az ``elertem a tarolot es
   *  romlott`` es a ``most nem lattam oda`` ket kulonbozo allitas; ha egy
   *  mezobe kerulnek, a masodik minden reggel riaszt. */
  state: 'updated' | 'current' | 'skipped' | 'offline' | 'error'
  /** Emberi mondat arrol, mi tortent -- ezt olvassa a felhasznalo. */
  message: string
  /** The same sentence in English (#1017). Absent in runs stored before it. */
  messageEn?: string
  /**
   * Melyik fiok ala tartozik a repo, vagy `''` ha nem allapithato meg.
   *
   * A `rel` a BEKOTOTT utat adja (azt latja a felhasznalo a fajlfaban), es
   * abban a fiok neve nem szerepel -- lasd `accountFromRepoPath()`. A felulet
   * viszont fiokonkent csoportosit, es a fiokot nem talalgathatja ki egy
   * utvonalbol. Ezert a szinkron ADJA MEG, ahol amugy is tudja: a
   * `syncRepo()` mar kiszamolja a git-hivasokhoz.
   *
   * Az ures string itt "nem tudom", nem "nincs fiokja": a felulet ezeket
   * kulon csoportba teszi, es nem allitja rola, hogy barmelyik fiokhoz
   * tartozna.
   */
  account: string
}

export interface SyncRun {
  startedAt: string
  finishedAt: string
  /** Masodpercben, hogy a felulet ne szamoljon. */
  durationSec: number
  results: SyncResult[]
  updated: number
  skipped: number
  /** Hany tarolot nem lehetett elerni HALOZAT hianyaban. Ez nem hiba. */
  offline: number
  /**
   * Mikor kezdodott a jelenlegi halozat-hianyos idoszak (ISO), vagy null,
   * ha az utolso menetben minden elerheto volt.
   *
   * Ez a mezo dont arrol, mikor valik a csendbol hangos szo. Egy reggeli ket
   * perc nem er egy riasztast; hat ora folyamatos halozat-hiany viszont mar
   * azt jelenti, hogy a tarolok tenylegesen elavulnak -- es akkor szolni
   * KELL. A belyeg athuzodik a futasok kozott, kulonben minden ujraprobalas
   * nullarol inditana az orat, es soha nem erne el a hat orat.
   */
  offlineSince: string | null
  errors: number
  /**
   * A depo GYOKERE nem volt bejarhato -- ilyenkor a `results` ures, de ez NEM
   * azt jelenti, hogy nincs repo. Boss, 2026-08-23: "remelem akik ujonnan
   * telepitik a marveent azoknak ez nem fog elojonni. azoknak sem."
   *
   * Pontosan ez a nemasagi csapda: ha a depo egy Windows-meghajton ul es a
   * csatolas elall (`Input/output error`), a bejaras nulla repot talal, az
   * onellenorzes pedig "nincs bekotve git"-nek latja -- es HALLGAT. Minden
   * repo elavul, es semmi nem szol. Ezert a gyoker hibajat KULON jelezzuk.
   */
  rootError?: string
}

/**
 * Melyik fiok kulcsaval dolgozunk ennel a repnal.
 *
 * A repok FIZIKAILAG a `Rendszer/Tárolók/Git/<fiok>/<repo>` alatt allnak: a
 * fiok neve maga a mappa. A FAN viszont mashol is latszanak -- egy ceg
 * `Fejlesztés/GIT_REPOS` aga ala BE VANNAK KOTVE --, es a `toLifeRel()`
 * szandekosan ezt a bekotott utat adja vissza (azt latja a felhasznalo).
 *
 * 2026-08-22: pontosan ezen bukott el a szinkron. A fiokot a bekotott utbol
 * probaltuk kiolvasni, amiben a fiok neve NEM szerepel, tehat kulcs nelkul
 * probalkozott -- a hat ceges repobol ot elhasalt azzal, hogy „could not read
 * Password". Ezert a FIZIKAI utat nezzuk, nem a bekotottet.
 */
export function accountFromRepoPath(root: string, abs: string): string {
  if (!root || !abs) return ''
  if (!abs.startsWith(root + sep)) return ''
  const rel = abs.slice(root.length + 1).split(sep).join('/')
  if (!rel.startsWith(DEPOT_PROJECTS + '/')) return ''
  return rel.slice(DEPOT_PROJECTS.length + 1).split('/')[0] || ''
}

/** Ugyanez a mostani fahoz. Kulon, hogy a fenti tisztan tesztelheto maradjon. */
function accountOfPath(abs: string): string {
  let root = explorerRoot()
  if (!root) return ''
  try { root = realpathSync(root) } catch { /* marad a beallitott */ }
  return accountFromRepoPath(root, abs)
}

/**
 * Egy git remote-URL-bol kiolvassa a fiokot. Ketfele helyen lehet:
 *
 *  1. userinfo:  `https://<fiok>@github.com/...`  -- az AUTH-fiok, amivel
 *     lehuztuk (elsodleges; ez NEM titok, a kulcs sosem kerul a config-ba).
 *  2. az UT elso szegmense:  `https://github.com/<fiok>/<repo>`  vagy a
 *     scp-alaku `git@github.com:<fiok>/<repo>`  -- a repo TULAJDONOSA.
 *
 * A userinfo az elsodleges; ha az nincs, az ut-tulajdonos akkor is megmondja,
 * melyik fiokhoz tartozik a repo. Egy kezzel, HELYBEN klonozott repo (pl. az
 * MT4-mappaban ulo MQL4) barhol allhat a faban, es a fizikai utban nincs benne
 * a fiok -- ilyenkor EZ menti meg az "ismeretlen fiok"-tol. Ures string csak
 * akkor, ha egyik alakbol sem olvashato ki (pl. nincs remote).
 *
 * Tiszta fuggveny (nincs I/O), hogy egysegteszt lefedhesse. Boss, 2026-09-11:
 * "ilyen nincs hogy nem lehet tudni hogy melyik git fiokbol jott le az a repo".
 */
export function accountFromRemoteUrl(url: string): string {
  const u = (url || '').trim()
  if (!u) return ''
  // 1) userinfo: scheme://<fiok>@host/...
  const userinfo = u.match(/^https?:\/\/([A-Za-z0-9._-]+)@/)
  if (userinfo) return userinfo[1]
  // 2a) http(s)/ssh URL ut-tulajdonosa: scheme://[user@]host/<owner>/<repo>
  const urlPath = u.match(/^(?:https?|ssh):\/\/(?:[A-Za-z0-9._-]+@)?[^/]+\/([A-Za-z0-9._-]+)\//)
  if (urlPath) return urlPath[1]
  // 2b) scp-alaku ssh: user@host:<owner>/<repo>
  const scp = u.match(/^[A-Za-z0-9._-]+@[^:/]+:([A-Za-z0-9._-]+)\//)
  if (scp) return scp[1]
  return ''
}

async function accountFromRemote(abs: string): Promise<string> {
  const r = await git(abs, ['remote', 'get-url', 'origin'], 15000)
  return accountFromRemoteUrl(r.out)
}

function git(cwd: string, args: string[], timeout = 120000, account = ''): Promise<{ ok: boolean; out: string; err: string }> {
  const env = gitEnvFor(account)
  return new Promise((resolve) => {
    execFile('git', args, { cwd, env, timeout, maxBuffer: 8 * 1024 * 1024 }, (e, stdout, stderr) => {
      resolve({ ok: !e, out: String(stdout || '').trim(), err: String(stderr || '').trim() })
    })
  })
}

/**
 * A helyben modositott fajlok kettevalasztva: valodi munka, es "csak sorveg".
 *
 * Boss, 2026-09-18 (kartya 83865ddf): "nincs alatt a munka, megis ott maradt
 * ez a szar". Merve: egy Raktar-taroloban 715 fajl allt modositottkent, es
 * MIND a 715 csak LF -> CRLF volt (egy Windows-os eszkoz irta at oket) --
 * `git diff --ignore-cr-at-eol` teljesen ures. A szinkron ezt mentetlen
 * munkanak latta, kihagyta a tarolot, a "Commit es Push Most" pedig vak
 * commitot rendelt volna ra: az egesz repo CRLF-re valt volna a GitHubon, es
 * a Linuxon futo .sh fajlok eltortek volna.
 *
 * Csak a TISZTAN munkafas (nem stage-elt) modositas lehet "csak sorveg": ami
 * stage-elve van, azt valaki szandekosan tette oda, azt nem mi itelunk meg.
 * A `--name-only` NEM veszi figyelembe az `--ignore-cr-at-eol`-t (merve), a
 * `--numstat` igen -- ezert a valodi valtozast abbol olvassuk.
 *
 * `eolOnly` ures, ha a merest nem sikerult elvegezni: ilyenkor minden
 * modositas valodi munkanak szamit -- a "nem lattam oda" soha nem lehet
 * "nincs benne munka".
 */
export interface DirtySplit {
  /** Hany fajlban van VALODI (nem csak sorveg) valtozas, stage-elt vagy untracked is. */
  real: number
  /** A csak sorvegben eltero, nem stage-elt fajlok (repo-relativ utak). */
  eolOnly: string[]
}

/** A megadott fajlok visszaallitasa a commitolt allapotra, szeletenkent (hosszu parancssor ellen). */
async function restoreFiles(abs: string, paths: string[], account = ''): Promise<boolean> {
  for (let i = 0; i < paths.length; i += 200) {
    const r = await git(abs, ['--literal-pathspecs', 'restore', '--worktree', '--', ...paths.slice(i, i + 200)], 120000, account)
    if (!r.ok) {
      logger.warn({ abs, err: r.err }, 'git-sync: csak-sorveg visszaallitas nem sikerult')
      return false
    }
  }
  return true
}

export async function splitDirty(abs: string, dirty: number, account = ''): Promise<DirtySplit> {
  const nul = (s: string) => s.split('\0').filter(Boolean)
  const modified = await git(abs, ['diff', '--name-only', '-z', '--no-renames', '--diff-filter=M'], 120000, account)
  const staged = await git(abs, ['diff', '--cached', '--name-only', '-z', '--no-renames'], 120000, account)
  const realNum = await git(abs, ['diff', '--ignore-cr-at-eol', '--numstat', '-z', '--no-renames', '--diff-filter=M'], 120000, account)
  if (!modified.ok || !staged.ok || !realNum.ok) return { real: dirty, eolOnly: [] }
  const stagedSet = new Set(nul(staged.out))
  // numstat -z: "<add>\t<del>\t<path>\0"
  const realSet = new Set(nul(realNum.out).map((e) => e.split('\t').slice(2).join('\t')))
  const eolOnly = nul(modified.out).filter((p) => !realSet.has(p) && !stagedSet.has(p))
  return { real: Math.max(0, dirty - eolOnly.length), eolOnly }
}

/**
 * Minden repo a fában.
 *
 * Egy repon BELUL nem keresunk tovabb: a `.git` megtalalasa lezarja az agat.
 * Egy 800 MB-os repo belsejeben tovabb bogaraszni ertelmetlen (a submodule-t
 * ugyis a sajat repoja kezeli), es percekig tartana.
 */
export async function findRepos(): Promise<string[]> {
  const root = explorerRoot()
  if (!root) return []
  const found: string[] = []
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH || found.length > 200) return
    try { await fsp.access(join(dir, '.git')); found.push(dir); return } catch { /* nem repo */ }
    let names: Dirent[]
    try { names = await fsp.readdir(dir, { withFileTypes: true }) } catch { return }
    for (const d of names) {
      if (d.name.startsWith('.') || SKIP_DIRS.has(d.name)) continue
      // A Kukaba dobott repot nem huzzuk le (#395).
      if (depth === 0 && d.name === trashRelPath()) continue
      const full = join(dir, d.name)
      let konyvtar = d.isDirectory()
      // A bekotott mappak lehetnek jelzofajlok is -- azokon AT kell latni,
      // kulonben a fan lathato repok fele kimaradna a lehuzasbol.
      if (!konyvtar && d.isSymbolicLink()) {
        try { konyvtar = (await fsp.stat(full)).isDirectory() } catch { continue }
      }
      if (!konyvtar) continue
      await walk(full, depth + 1)
    }
  }
  await walk(root, 0)
  return found
}

/**
 * Egy repo biztonsagos frissitese.
 *
 * Ami itt SOHA nem tortenik: `reset`, `checkout --force`, `pull --rebase`,
 * `stash`. Mind a negy el tudna tuntetni olyan munkat, amirol a felhasznalo
 * azt hiszi, megvan.
 *
 * Egyetlen `restore` van: a CSAK sorvegben eltero, nem stage-elt fajlokra
 * (`splitDirty()`). Azokban nincs munka -- a tartalmuk soronkent azonos a
 * commitolttal --, es ha maradnanak, a repo sose frissulne (kartya 83865ddf).
 */
export async function syncRepo(abs: string): Promise<SyncResult> {
  const rel = toLifeRel(abs)
  const account = accountOfPath(abs) || await accountFromRemote(abs)

  // 1. FETCH -- mindig biztonsagos: csak letolt.
  const fetched = await git(abs, ['fetch', '--all', '--prune', '--quiet'], 300000, account)
  if (!fetched.ok) {
    const elsoSor = (fetched.err.split('\n')[0] || '').slice(0, 160)
    // A halozat hianya nem a tarolo baja: ugyanez a tarolo tiz perc mulva
    // hibatlanul lejon. Ezert nem 'error', hanem 'offline' -- es a hivo fel
    // ilyenkor UJRAPROBALJA, nem pedig riaszt.
    if (halozatiHiba(fetched.err)) {
      return { rel, account, state: 'offline', message: 'Most nincs hálózat a távoli tárolóhoz — újrapróbálom, amint van. ' + elsoSor, messageEn: 'No network to the remote repository right now; I will retry once there is. ' + elsoSor }
    }
    return {
      rel, account, state: 'error',
      message: 'Nem sikerült elérni a távoli tárolót. ' + elsoSor,
      messageEn: 'Could not reach the remote repository. ' + elsoSor,
    }
  }

  const up = await git(abs, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])
  if (!up.ok || !up.out) {
    return { rel, account, state: 'skipped', message: 'Nincs távoli ága, amihez igazodhatna — csak helyben létezik.', messageEn: 'It has no remote branch to follow; it exists only locally.' }
  }

  // 2. Van-e barmi, amit elveszithetnenk?
  const st = await git(abs, ['status', '--porcelain'])
  let dirty = st.out ? st.out.split('\n').filter((l) => l.trim()).length : 0
  let eolRestored = 0
  // A csak-sorveg fajl nem munka: visszaallitjuk (Boss, 2026-09-18, "legyen az
  // A", kartya 83865ddf). Tartalom nem veszhet el: a `restore` elott ugyanazzal
  // a merovel UJRA megnezzuk, es csak azt allitjuk vissza, ami most is csak
  // sorvegben ter el -- ha kozben valaki belejavitott, az mar valodi munka.
  if (dirty) {
    const split = await splitDirty(abs, dirty, account)
    if (split.eolOnly.length) {
      const again = await splitDirty(abs, dirty, account)
      const still = new Set(again.eolOnly)
      const safe = split.eolOnly.filter((p) => still.has(p))
      if (safe.length && await restoreFiles(abs, safe, account)) {
        const st2 = await git(abs, ['status', '--porcelain'])
        dirty = st2.out ? st2.out.split('\n').filter((l) => l.trim()).length : 0
        eolRestored = safe.length
        logger.info({ rel, restored: safe.length }, 'git-sync: csak-sorveg fajlok visszaallitva')
      }
    }
  }
  // A visszaallitast KIMONDJUK: a felhasznalo lassa, hogy a szinkron hozzanyult.
  const eolNote = eolRestored ? ` (${eolRestored} fájl csak sorvégben tért el, és tartalomvesztés nélkül visszaállítottam.)` : ''
  const eolNoteEn = eolRestored ? ` (${eolRestored} file(s) differed only in line endings and I restored them without losing content.)` : ''
  if (dirty) {
    return { rel, account, state: 'skipped', message: `Commit és push hiánya miatt kimaradt (${dirty} helyben módosított fájl van itt — amíg nincs mentve, nem írom felül).` + eolNote, messageEn: `Skipped, commit and push missing (${dirty} locally changed file(s) here; I do not overwrite them until they are saved).` + eolNoteEn }
  }
  const ahead = await git(abs, ['rev-list', '--count', '@{upstream}..HEAD'])
  const aheadN = Number(ahead.out) || 0
  if (aheadN) {
    // Egyseges "Commit es push hianya miatt kimaradt" mondat, mint a dirty
    // esetnel (#260, Boss): a felso osszefoglalo sor is ezt az okot mutatja.
    return { rel, account, state: 'skipped', message: `Commit és push hiánya miatt kimaradt (${aheadN} még fel nem töltött commit van itt — előbb küldd fel (push), utána frissítek).` + eolNote, messageEn: `Skipped, commit and push missing (${aheadN} commit(s) not uploaded yet; push them first, then I update).` + eolNoteEn }
  }
  const behind = await git(abs, ['rev-list', '--count', 'HEAD..@{upstream}'])
  const behindN = Number(behind.out) || 0
  if (!behindN) return { rel, account, state: 'current', message: 'Naprakész.' + eolNote, messageEn: 'Up to date.' + eolNoteEn }

  // 3. Csak ELORELEPES. Ha nem az, a `--ff-only` maga tagadja meg.
  const pulled = await git(abs, ['merge', '--ff-only', '@{upstream}'])
  if (!pulled.ok) {
    return { rel, account, state: 'skipped', message: 'A helyi és a távoli ág szétvált — ezt kézzel kell rendezni, magamtól nem írom felül.', messageEn: 'The local and remote branches have diverged; this has to be sorted out by hand, I do not overwrite it on my own.' }
  }
  return { rel, account, state: 'updated', message: `Frissítve: ${behindN} új commit jött le.` + eolNote, messageEn: `Updated: ${behindN} new commit(s) came down.` + eolNoteEn }
}

/**
 * Egy tarolo, amelynel a szinkron azert allt le, mert MENTETLEN munka van
 * benne: helyben modositott fajl (`dirty`) vagy fel nem toltott commit
 * (`ahead`). Ezeket viszi keszre a "Commit es Push Most" gomb -- lasd
 * `scanReposNeedingCommitPush()`.
 */
export interface CommitPushRepo {
  /** A bekotott (a fan lathato) ut -- ezt olvassa a felhasznalo. */
  rel: string
  /** A tenyleges fajlrendszer-ut -- ebbe kell belepni a git-parancsokhoz. */
  abs: string
  /** Melyik git-fiokhoz tartozik, vagy `''` ha nem allapithato meg. */
  account: string
  /** Hany helyben modositott (meg nem commitolt) fajl van -- a csak-sorveg fajlok NELKUL. */
  dirty: number
  /** Hany meg fel nem toltott commit van a helyi agban. */
  ahead: number
  /** A helyi es a tavoli ag szetvalt (mindketto elorement) -- ovatosan! */
  diverged: boolean
  /** Van-e egyaltalan tavoli aga (upstream), amihez igazodhatna/pusholhatna. */
  hasUpstream: boolean
}

export interface CommitPushScan {
  /** CSAK azok a tarolok, amelyekben van mentetlen munka (dirty vagy ahead). */
  repos: CommitPushRepo[]
  /**
   * A depo GYOKERE nem volt bejarhato. Ilyenkor a `repos` ures, de ez NEM azt
   * jelenti, hogy nincs elmaradt tarolo -- csak azt, hogy nem lattunk oda.
   * Ugyanaz a nemasagi csapda, mint a `SyncRun.rootError`-nal.
   */
  rootError: string
}

/**
 * Vegigmegy minden taroloval, es visszaadja azokat, amelyekben MENTETLEN
 * munka van -- pontosan az a halmaz, amit a szinkron "Commit es push hianya
 * miatt kimaradt" uzenettel atugrik. Nem ir semmit, csak felmer: a tenyleges
 * commit+push-t egy AI-agens vegzi el, ennek a listanak az alapjan.
 *
 * A NULLA ket dolgot jelenthet: "minden commitolva es feltoltve" (helyes, ha
 * `rootError` ures) vagy "nem lattam oda" (`rootError` ki van toltve). A
 * kettot a hivo KULON kezeli, nem a `repos.length`-bol kovetkeztet.
 */
export async function scanReposNeedingCommitPush(): Promise<CommitPushScan> {
  let rootError = ''
  const gyoker = explorerRoot()
  if (gyoker) {
    try { await fsp.readdir(gyoker) } catch (err: any) {
      rootError = String(err?.message || err).slice(0, 160)
    }
  }
  const repos: CommitPushRepo[] = []
  if (!rootError) {
    for (const abs of await findRepos()) {
      try {
        const account = accountOfPath(abs) || await accountFromRemote(abs)
        const st = await git(abs, ['status', '--porcelain'])
        const all = st.out ? st.out.split('\n').filter((l) => l.trim()).length : 0
        // A csak-sorveg fajl nem munka: arra nem rendelunk commitot (kartya 83865ddf).
        const split = all ? await splitDirty(abs, all, account) : { real: 0, eolOnly: [] }
        const dirty = split.real
        const up = await git(abs, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])
        const hasUpstream = up.ok && !!up.out
        let ahead = 0
        let diverged = false
        if (hasUpstream) {
          const a = await git(abs, ['rev-list', '--count', '@{upstream}..HEAD'])
          ahead = Number(a.out) || 0
          const b = await git(abs, ['rev-list', '--count', 'HEAD..@{upstream}'])
          const behind = Number(b.out) || 0
          diverged = ahead > 0 && behind > 0
        }
        // Egy repo dirty lehet upstream NELKUL is (helyben klonozott, vagy meg
        // sose pusholt) -- azt is fel kell venni, mert commit (es elso push)
        // kell hozza.
        if (dirty > 0 || ahead > 0) {
          repos.push({ rel: toLifeRel(abs), abs, account, dirty, ahead, diverged, hasUpstream })
        }
      } catch { /* egy repo hibaja ne allitsa meg a tobbi felmereset */ }
    }
  }
  return { repos, rootError }
}

/** Az utolso futas allapota, vagy `null`, ha meg sose futott. */
export function lastSyncRun(): SyncRun | null {
  try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')) as SyncRun } catch { return null }
}

/**
 * Ugyanaz, de megmondja azt is, MIERT nincs futas.
 *
 * A `lastSyncRun()` egyetlen `null`-ba olvaszt ket ellentetes allitast: "meg
 * sose futott" (friss telepites -- helyes a csend) es "ott a fajl, de nem
 * tudtam elolvasni" (elromlott valami -- szolni kell). A felulet nem tud
 * kulonbseget tenni koztuk, ha csak a `null`-t latja, es a rossz mondat
 * megnyugtat egy olyan allapotban, ami epp riasztast erdemelne.
 */
export interface SyncState {
  run: SyncRun | null
  /** A naplo-fajl nincs a lemezen: a szinkron meg sose futott ezen a gepen. */
  neverRan: boolean
  /** A fajl ott van, de nem olvashato/ertelmezheto. Ures string, ha nincs ilyen baj. */
  readError: string
}

export function lastSyncState(): SyncState {
  if (!existsSync(STATE_FILE)) return { run: null, neverRan: true, readError: '' }
  try {
    return { run: JSON.parse(readFileSync(STATE_FILE, 'utf8')) as SyncRun, neverRan: false, readError: '' }
  } catch (err: any) {
    return { run: null, neverRan: false, readError: String(err?.message || err).slice(0, 200) }
  }
}

let running = false

/**
 * Minden repo egy menetben.
 *
 * Egyszerre csak egy futas lehet: ket parhuzamos `git merge` ugyanabban a
 * repoban egymas labara lepne (`index.lock`), es a masodik hibara futna --
 * amit a felhasznalo valodi bajnak latna.
 */
export async function syncAllRepos(): Promise<SyncRun> {
  const prev = lastSyncRun()
  if (running && prev) return prev
  running = true
  const started = Date.now()
  const results: SyncResult[] = []
  // A gyokeret KULON kerdezzuk meg, mielott bejarnank. A `findRepos()` egy
  // olvashatatlan konyvtarra ures listaval ter vissza -- ami pontosan ugy
  // nez ki, mint egy friss telepites, ahol meg nincs egyetlen repo sem.
  // A ketto kozott csak itt lehet kulonbseget tenni.
  let rootError = ''
  const gyoker = explorerRoot()
  if (gyoker) {
    try { await fsp.readdir(gyoker) } catch (err: any) {
      rootError = String(err?.message || err).slice(0, 160)
    }
  }
  try {
    // Bejarhatatlan gyokernel nincs mit bejarni -- es a `results` uressege
    // ilyenkor NEM azt jelenti, hogy nincs repo. Azt a `rootError` mondja meg.
    if (!rootError) for (const abs of await findRepos()) {
      try {
        results.push(await syncRepo(abs))
      } catch (err: any) {
        // A fiokot itt MI szamoljuk ki: a `syncRepo()` elszallt, mielott
        // visszaadta volna. Ha az utvonalbol sem derul ki, ures marad -- ami
        // "nem tudom", es a felulet igy is mutatja.
        results.push({ rel: toLifeRel(abs), account: accountOfPath(abs), state: 'error', message: String(err?.message || err).slice(0, 160) })
      }
    }
  } finally {
    running = false
  }
  // HALOZAT-HIANY: nem hiba, de nem is felejtheto el.
  //
  // Az idoszak kezdetet az ELOZO futasbol vesszuk at. Enelkul minden
  // ujraprobalas nullarol inditana az orat, es a hat oras hangos hatart
  // soha nem ernenk el -- vagyis egy tenylegesen elszakadt halozat orokre
  // csendben maradna. Pontosan az a nemasagi csapda, amit el akarunk kerulni.
  const offlineDb = results.filter((r) => r.state === 'offline').length
  const elozo = lastSyncRun()
  const offlineSince = offlineDb > 0
    ? (elozo && elozo.offlineSince ? elozo.offlineSince : new Date(started).toISOString())
    : null

  const run: SyncRun = {
    startedAt: new Date(started).toISOString(),
    finishedAt: new Date().toISOString(),
    durationSec: Math.round((Date.now() - started) / 1000),
    results,
    updated: results.filter((r) => r.state === 'updated').length,
    skipped: results.filter((r) => r.state === 'skipped').length,
    offline: offlineDb,
    offlineSince,
    errors: results.filter((r) => r.state === 'error').length,
    ...(rootError ? { rootError } : {}),
  }
  try { writeFileSync(STATE_FILE, JSON.stringify(run, null, 2), 'utf8') } catch { /* a futas ettol meg ervenyes */ }
  logger.info({ repos: results.length, updated: run.updated, skipped: run.skipped, offline: run.offline, errors: run.errors }, '[git-sync] kesz')
  utemezzUjraprobat(run)
  return run
}

/** Hat oranként. Elegge suru ahhoz, hogy friss legyen, es nem terheli a halot. */
export const GIT_SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000

/** A napi kartya neve az Utemezesek lapon. */
export const GIT_PULL_TASK = 'git-pull'

/**
 * Van-e mar kartyaja a lehuzasnak az Utemezesek alatt?
 *
 * Boss, 2026-08-22: „megjobb az utemezesek ala tenni egy kartyat." Ha ott van,
 * akkor AZ az utemezes -- a felhasznalo latja, atallithatja, kikapcsolhatja.
 * Egy emellett futo rejtett hat-oras idozito hazudna: a kartya „naponta
 * egyszer"-t mutatna, kozben napi negyszer futna, es a kikapcsolt kartya sem
 * allitana meg semmit.
 */
function vanNapiKartya(): boolean {
  return existsSync(join(SCHEDULED_TASKS_DIR, GIT_PULL_TASK, 'task-config.json'))
}

/**
 * Az idozites INDULASKOR nem azonnal fut: a start amugy is a legterheltebb
 * pillanat, es egy 800 MB-os repo `fetch`-e nem sietos. Ot perc mulva viszont
 * mar minden a helyen van.
 *
 * Ha van napi kartya, ez a fuggveny NEM idozit semmit -- csak megmondja a
 * naploban, ki a gazda. A regi hat-oras menet igy is megmarad azoknak a
 * telepiteseknek, amelyek a kartya elott keszultek es meg nem frissitettek.
 */
/**
 * Ujraprobalas halozat-hiany utan.
 *
 * Boss, 2026-08-26: ``ne csak most vedd le azonnal. hanem holnap reggel se
 * jojjon elo!`` Ez az a fuggveny, ami ezt megteszi: ha a menet vegen volt
 * olyan tarolo, amit HALOZAT hianyaban nem ertunk el, ot perc mulva magatol
 * ujraprobalja -- addig, amig sikerul. Reggel ez azt jelenti, hogy a DNS
 * feljovetele utani elso koron minden lejon, es a felulet magatol zoldul.
 *
 * Miert nem vegtelen ez a ciklus? Mert amint egy menet 0 offline-nal er
 * veget, nem idozit ujat. Es ha tartosan nincs halozat, a probalkozas
 * olcso (egy sikertelen DNS-feloldas), az onellenorzes pedig hat ora utan
 * ugyis hangosan szol.
 */
const OFFLINE_RETRY_MS = 5 * 60 * 1000
let offlineRetry: NodeJS.Timeout | null = null

function utemezzUjraprobat(run: SyncRun): void {
  if (offlineRetry) { clearTimeout(offlineRetry); offlineRetry = null }
  if (!run.offline) return
  offlineRetry = setTimeout(() => {
    offlineRetry = null
    syncAllRepos().catch((err) => logger.warn({ err }, '[git-sync] az ujraprobalas nem sikerult'))
  }, OFFLINE_RETRY_MS)
  if (typeof offlineRetry.unref === 'function') offlineRetry.unref()
  logger.info({ offline: run.offline, ujraPerc: OFFLINE_RETRY_MS / 60000 }, '[git-sync] halozat nelkul maradt tarolo -- ujraprobalas idozitve')
}

export function startGitSync(): NodeJS.Timeout | null {
  // EBREDES: alvas utan a halozat meg nem biztos, hogy fent van, ezert nem
  // azonnal inditunk. Egy perc boven eleg ahhoz, hogy a WSL nevfeloldasa
  // helyrealljon -- es ha megsem, az ujraproba-lanc ugyis viszi tovabb.
  onWake(() => {
    setTimeout(() => {
      syncAllRepos().catch((err) => logger.warn({ err }, '[git-sync] az ebredes utani kor nem sikerult'))
    }, 60 * 1000)
  })
  if (vanNapiKartya()) {
    logger.info({ task: GIT_PULL_TASK }, '[git-sync] az utemezett kartya viszi -- rejtett idozito nincs')
    return null
  }
  setTimeout(() => {
    syncAllRepos().catch((err) => logger.warn({ err }, '[git-sync] az elso futas nem sikerult'))
  }, 5 * 60 * 1000)
  const timer = gatedInterval('git-sync', () => {
    syncAllRepos().catch((err) => logger.warn({ err }, '[git-sync] futas nem sikerult'))
  }, GIT_SYNC_INTERVAL_MS)
  logger.info({ everyHours: GIT_SYNC_INTERVAL_MS / 3600000 }, '[git-sync] automatikus szinkron beallitva')
  return timer
}
