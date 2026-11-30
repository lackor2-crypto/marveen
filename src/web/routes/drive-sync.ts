// Drive-fajlok a SAJAT gepen + szinkronizalas.
//
// Boss, 2026-08-15: "csinald meg. legyen a file a sajat szamitogepemen. es
// csinalj egy szinkronizalasi lehetoseget."
//
// Eddig a Drive-fajlok csak ATFOLYTAK a Marveenen: a Google-tol egyenesen a
// bongeszobe mentek, a gepre semmi nem kerult. Ez itt az uj kepesseg: kijelolsz
// egy Drive-mappat, es a Marveen letolti a depoba, majd idorol idore
// ellenorzi, valtozott-e valami.
//
// MIT TUD ES MIT NEM. A kapcsolat KETIRANYU, de a torles SZANDEKOSAN nem az --
// Boss, 2026-08-15:
//   "en szeretnem ha amit a gepemen szerkesztek az felmenne a drive ra! vagy ha
//    a gepemen uj filet csinalok az is felmenne! ha a gepemen torlok valamit az
//    fent is torlodne. es ami a driv on fent torlodik az nalam megmarad. az
//    helyes. mert ha valaki feltori a drivomat akkor a gepemrol ne tudjon
//    torolni."
//
//   - Drive -> gep:  uj/modosult fajl LEJON.
//   - gep -> Drive:  uj/modosult fajl FELMEGY.
//     A Google-natív fajlok (Doc/Sheet/Slide) is: azok exportkent (.docx/.xlsx/
//     .pptx) jonnek le, es UGYANARRA a fajlazonositora mennek vissza, az export
//     content-type-javal -- a Drive visszakonvertalja, tehat Doc marad Doc.
//     Kivetel a Rajz es az Apps Script: azokat a Drive nem veszi vissza (merve:
//     400), ott a helyi modositas nem tud felmenni, es ezt ki is irjuk.
//   - gepen torolsz: fent is torlodik -- de a KUKABA, nem veglegesen.
//   - Drive-on torlodik: nalad MEGMARAD. Ez az aszimmetria a lenyeg: egy
//     feltort Drive nem tudja letorolni a gepedet.
//
// A TORLES-ATVITEL VESZELYES, ezert harom fek all elotte (lasd `deletionsUp`):
//   1. Ha a helyi mappa nem erheto el (lecsatolt lemez), fel sem megyunk.
//   2. Ha a bejaras csonkolt, a felmeno ag KIMARAD -- csonka kepbol nem szabad
//      "ez mar nincs meg" kovetkeztetest levonni.
//   3. Ha a torlendok aranya atlepi a vészfék-küszöböt, EGY sem megy fel.
// Fék nélkül a kerest funkcio a sajat mentesedet torolne le az elso hibanal.
import { excludeRules, isExcludedDir, isExcludedFile, normalizeExcludes, type ExcludeRules } from '../../backup-exclude.js'
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { execFile } from 'node:child_process'
import { PROJECT_ROOT, APP_LANG } from '../../config.js'
import { defaultCloudFolder, readConfig as readBackupConfig } from '../../backup/destinations.js'
import { FOLDERS_SUB_NAMES, foldersSubName, systemSubName } from '../../backup/cloud-layout.js'
import { trashRelPath } from '../../life-tree.js'
import { dropMigrated, isMigratedPath, loadMigrated } from '../../drive-migrated.js'
import { readBody, json, reqLang, L } from '../http-helpers.js'
import { logger } from '../../logger.js'
import { depotAccountDir, depotHealth, depotRoot, DEPOT_DRIVE, DEPOT_SYSTEM_ROOT } from '../../depot.js'
import { driveDownloadPlan, driveUploadMime, isSafeFolderId } from './drive-browser.js'
import {
  recordSyncFailure, loadSyncFailures, primeSyncFailures, clearSyncFailures, failuresAsText, syncFailureRuns,
  type SyncFailurePhase,
} from '../../drive-sync-failures.js'
import {
  noteExternalScan, recordExternalChange, externalGuardEnabled, loadExternalChanges,
  clearExternalChanges, setExternalGuardEnabled, externalSummaryText,
} from '../../external-delete-guard.js'
import type { RouteContext } from './types.js'
import { getQueueItem, loadDeleteQueue, removePairFromQueue, removeQueueItem, syncQueueForPair } from '../../drive-delete-queue.js'
import { brakeAlertText, planRemoteDeletions } from '../../drive-remote-delete.js'
import { isTakenMarker, type KnownFolderId } from '../../drive-restore-marker.js'
import { listLifeFolderIds } from '../../life-folder-ids.js'
import { pullCloudChanges, conflictCopies, type CloudEntry, type PullNotice } from '../../drive-backup-pull.js'
import { getApproval, getDb } from '../../db.js'
import { sendMarveenAlert } from '../telegram.js'
import { notifyLang } from '../code-bridge-notify.js'
import { resolveLifePath, toLifeRel, trashLife } from '../../life-explorer.js'
import { isVersionsLifePath } from '../../workbench-assets.js'
import { matchCloudFiles, type CloudMatch } from '../../life-dup-index.js'
import { driveErrorKind, driveHibaUzenet, driveVeglegesenElutasitva } from '../../drive-error-kind.js'
import { DRIVE_QUOTA_PATH, loadDriveQuotas, parseStorageQuota, recordDriveQuota } from '../../drive-quota.js'
import {
  clearDriveSkiplist, DRIVE_SKIPLIST_PATH, driveSkiplistItems, isDriveSkipped,
  loadDriveSkiplist, recordDriveSkip, removeDriveSkip,
} from '../../drive-skiplist.js'
import { MAX_FOLDERS, MAX_FILES } from '../../drive-sync-limits.js'
import {
  cleanNames, markMovedRows, runPhoneBackup,
  type PhoneBackupConfig, type PhoneResult, type PhoneSlot,
} from '../../drive-phone-backup.js'

const DRIVE_FILES_URL = 'https://www.googleapis.com/drive/v3/files'
const DRIVE_UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files'
const DRIVE_ABOUT_URL = 'https://www.googleapis.com/drive/v3/about'
const CONFIG_PATH = join(PROJECT_ROOT, 'store', 'drive-sync.json')
// A ket bejarasi felso hatar a `drive-sync-limits.ts`-bol jon: az
// onellenorzes UGYANEZEKET a szamokat irja ki a kepernyore, es ket
// helyen karbantartva szetcsusztak (kanban 284044a2).
/**
 * Egy futasban legfeljebb ennyi fajlt kuldunk FEL.
 *
 * KOLTSEGVETES, NEM KORLAT. 2026-08-28-ig ez a szam KETTOT jelentett egyszerre:
 * ennyi fajlt kuldtunk fel, ES a helyi bejaras is ennel allt meg (ez volt a
 * `walkLocalFiles` alapertelmezese). A bejaras csonkolasa viszont az EGESZ
 * felmeno agat kiloki ("tul sok helyi fajl -- a feltoltes es a torles
 * kimaradt"), vagyis 2000 fajl folott a mentes CSENDBEN abbahagyta a
 * feltoltest. A mentendo raktar-ag MERVE 9356 fajl: ott ez el sem indult volna.
 *
 * Mostantol a ketto KULON all: a bejaras a `MAX_LOCAL_FILES`-ig megy (a helyi
 * kep TELJES marad, ezert a torles-dontesek is biztonsagosak maradnak), ebbol
 * pedig futasonkent ennyi fajl megy fel, a tobbi a kovetkezo futasra. A
 * `drive-mentes` kartya ejjel 3-kor magatol indit, tehat ez tenyleg folytatodik
 * -- es a "meg N var" szam ki is irodik. A csend a hiba, nem a lassusag.
 */
export const MAX_UPLOADS = 2_000
/**
 * Egy futasban legfeljebb ennyi HELYI fajlt JARUNK BE.
 *
 * Nem feltoltesi korlat, hanem a "latom-e az egeszet" hatara. A torles-atvitel
 * CSAK teljes helyi kepbol dolgozhat: egy csonka listaban minden hianyzo fajl
 * ugy nezne ki, mintha toroltek volna -- es a "hu" szinkron letorolne oket a
 * Drive-on is, vagyis pont a mentest. MERVE 2026-08-28: a mentendo ag 9356
 * fajl, a teljes raktar a Rendszer nelkul ~9,4 ezer; a hatar husszoros
 * tartalekkal all, de nem vegtelen.
 */
export const MAX_LOCAL_FILES = 200_000
/**
 * Ennel nagyobb fajlt nem kuldunk fel egy darabban.
 *
 * A feltoltes EGY keresben megy, folytatas nelkul: ha a kapcsolat megszakad,
 * a fajl elolrol kezdodik. Ez nem adatvesztes -- a kovetkezo futas ujraprobalja
 * --, de elpazarolt ido, ezert van felso hatar. A darabolt (resumable)
 * feltoltes kulon munka lenne. Amig nincs meg, inkabb KIMONDJUK, hogy egy fajl
 * kimaradt, mint hogy csendben elhasaljon.
 *
 * 2026-08-29: 100 -> 600 MB (a tulajdonos kerte). MERVE ekkor: a Rendszer
 * mappan kivul PONTOSAN 3 fajl esett a ket hatar koze -- egy 540 MB-os MT4
 * naplo, egy 149 MB-os teszt-zip es a 133 MB-os GOLD1.hst --, vagyis 822 MB,
 * ami eddig minden mentesbol kimaradt. A 600 MB folotti fajlok mind a
 * `Rendszer/Tarolok` alatt vannak, azt pedig a teljes-raktar mentes amugy is
 * kihagyja. A legnagyobb beengedett fajl a mert ~14 MB/perc mellett ~40 perc
 * egy keresben; idokorlat nem vagja el, a keresekre nem allitunk timeoutot.
 */
const MAX_UPLOAD_BYTES = 600 * 1024 * 1024
/**
 * Vészfék. Ha egy futas a nyilvantartott fajlok ennel nagyobb hanyadat torolne
 * a Drive-on, EGYET SEM torlunk, es szolunk.
 *
 * Ez a legveszelyesebb pont az egesz funkcioban: egy lecsatolt lemez, egy
 * elgepelt depo-utvonal vagy egy hiba ebben a fajlban ugy nezne ki, mintha a
 * felhasznalo mindent kitorolt volna -- es a "hu" szinkron letorolne a Drive-ot,
 * vagyis pont a mentest. A kuszob ala eso, valodi torlesek atmennek.
 */
const DELETE_BRAKE_PCT = 10
/** Ennyi torles alatt a szazalekos fek nem szol bele (par fajl torlese normalis). */
const DELETE_BRAKE_MIN = 3

export interface SyncPair {
  /** Sajat azonosito, hogy torolni lehessen. */
  id: string
  account: string
  folderId: string
  /** A Drive-mappa neve -- ez lesz a helyi mappa neve is. */
  name: string
  /**
   * MENTES-PAROS: a helyi oldal a raktar egy aga, a Drive oldal a MENTES.
   *
   * Boss (#47 kartya): "ez az egesz mappastruktura folyamatosan sync-elve /
   * feltoltve a Google Drive-ra biztonsagi mentesnek ... azok NEM mennek a git
   * repoba". MERVE 2026-08-28: a raktarban 9356 fajl / 11 GB all ugy, hogy
   * SEHOL nincs masodpeldanya -- a git-tarolok a Rendszer alatt vannak, a
   * szemelyes ag pedig nem git-elheto.
   *
   * A ket paros-fajta IRANYA ellentetes, es ez nem izles kerdese:
   *   * Drive-masolat: a Drive a forras, a gep a masolat -- letoltunk.
   *   * MENTES: a GEP a forras, a Drive a masolat -- ide SOSE toltunk le.
   *     Egy feltort Drive igy nem tud fajlt BEIRNI a munkamappaidba, ahogy
   *     torolni sem tud belole (ez utobbi a 2026-08-15-i eredeti kikotes).
   */
  backup?: true
  /**
   * #957 COLLECT PAIR: one cloud account's Drive is pulled DOWN into its own storage folder
   * (`Rendszer/Tárolók/Drive/<account>`). Download only: it never uploads, never deletes on
   * either side, never overwrites, and skips what the Life tree already holds (md5).
   */
  collect?: true
  /** #1019, collect pairs only: keep the last two versions of a phone backup in one Life-tree folder. */
  phone?: PhoneBackupConfig & { enabled: boolean }
  /**
   * A mentendo ag a raktar gyokerehez kepest (pl. `Korpás László/Projektek`).
   *
   * URES SZOVEG = a TELJES raktar. Ezert nem eleg a mezo letezeset nezni:
   * hogy mentes-parosrol van-e szo, azt a `backup` mondja meg.
   */
  localPath?: string
  /**
   * MENTES-PAROS: amit a mentes KIHAGY (#350). Almappa a mentett aghoz kepest
   * (`Projektek/Axxa`) vagy fajltipus (`*.fxt`). Lasd `src/backup-exclude.ts`.
   * A kihagyott fajl NEM LATOTT, nem torolt: a torles-atvitel sem hoz rola
   * donteset.
   */
  exclude?: string[]
  addedAt: string
  lastRunAt?: string
  lastResult?: string
  /**
   * Hany fajl varakozott meg feltoltesre a legutobbi futas vegen.
   *
   * Nem szepsegtapasz: enelkul egy FELIG felment mentes ugyanolyan zold
   * "rendben"-t mutatna az Attekintesen, mint egy kesz. A szamot az
   * onellenorzes olvassa (`drive_sync_incomplete`) -- ezert kulon mezo, es nem
   * egy kepernyore szant mondatbol visszafejtett szam.
   */
  lastPending?: number
}

export interface SyncFileState {
  path: string
  modifiedTime: string
  size: number
  /**
   * A HELYI fajl modositasi ideje akkor, amikor utoljara egyeztettuk.
   *
   * Enelkul nem lehet megkulonboztetni a "te szerkesztetted" esetet a
   * "valtozatlanul ott fekszik" esettol -- a felmeno ag pontosan ezen all.
   *
   * Hianyozhat: a 2026-08-15 elotti bejegyzeseknel meg nem letezett. Ilyenkor
   * NEM tekintjuk helyi modositasnak (kulonben az elso futas az egesz depot
   * felkuldene), csak csendben feljegyezzuk a mostani erteket.
   */
  localMtimeMs?: number
  /**
   * MENTES-PAROS: fent toroltek, a gepen megvan. Amig ez all, a felmeno ag NEM
   * tolti vissza -- a tulajdonos donti el a megerosito sorban (torold itt is /
   * toltsd vissza / maradjon csak itt). Lasd `drive-remote-delete.ts`.
   */
  remoteDeleted?: boolean
  /** #1024: changed on both sides; `copy` holds the cloud version until the owner has dealt with it. */
  conflict?: { copy: string; modifiedTime: string }
  /**
   * Google sajat formatuma (Docs/Sheets/Slides), amit exportalva hoztunk le.
   *
   * Az ilyen fajl a gepen `.docx`, a Drive-on viszont Google Doc: a bajtjai
   * SOSEM egyeznek egymassal. Ezert a meret-osszehasonlitas ertelmetlen rajuk
   * (`needsDownload`), a visszakuldes pedig kulon content-type-ot kivan.
   */
  exported?: boolean
  /** #1019: the storage copy was moved into the phone-backup folder; `movedTo` is the file there holding it ('' = superseded). */
  moved?: boolean
  movedTo?: string
  /**
   * Ha az exportalt fajl VISSZA is mehet, ezzel a content-type-pal kell felkuldeni.
   *
   * Ez a "nem lehet egy az egyben felmasolni" problema megoldasa: a Doc nem
   * bajtok halmaza, hanem a Drive-on tarolt szerkezet, ezert nincs bajtazonos
   * masolat. De ha a lehozott .docx-et EZZEL a tipussal toltjuk vissza ugyanarra
   * a fajlazonositora, a Google visszakonvertalja -- a fajl Doc marad, a
   * tartalma a tied lesz. Rajz/Script eseten hianyzik: azokat a Drive nem veszi
   * vissza (mert 400-zal valaszol, lasd `driveUploadMime`).
   */
  uploadMime?: string
}

interface SyncConfig {
  pairs: SyncPair[]
  /** Parosonkent: Drive-fajlazonosito -> amit mar lehoztunk rola. */
  state: Record<string, Record<string, SyncFileState>>
  /** Felmegy-e a helyi valtozas a Drive-ra. Alapbol IGEN. */
  upload?: boolean
  /** Felmegy-e a helyi TORLES (a Drive Kukajaba). Alapbol IGEN. */
  deleteUp?: boolean
  /**
   * Csak EBBEN a futasban ervenyes jelzes: a beallitas-fajl olvashatatlan volt.
   *
   * Nem kerul lemezre (lasd `saveSyncConfig`). Kulon mezo, mert a felmeno agat
   * ki KELL kapcsolni ilyenkor, de a felhasznalo kapcsolojat elallitani nem
   * szabad -- kulonben egy egyszeri serules VEGLEG lekapcsolna a funkciot.
   */
  corrupt?: boolean
}

export function loadSyncConfig(): SyncConfig {
  try {
    if (!existsSync(CONFIG_PATH)) return { pairs: [], state: {}, upload: true, deleteUp: true }
    const raw = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'))
    return {
      pairs: Array.isArray(raw.pairs) ? raw.pairs : [],
      state: raw.state && typeof raw.state === 'object' ? raw.state : {},
      // Hianyzo kapcsolo = BE. A Boss ezt kerte alapertelmezesnek; a regi,
      // egyiranyu beallitas-fajlokban viszont nincs benne egyik mezo sem.
      upload: raw.upload !== false,
      deleteUp: raw.deleteUp !== false,
    }
  } catch {
    // Serult beallitas nem torolheti el a mar lehozott fajlokat: ures
    // listaval indulunk, a lemezen minden a helyen marad.
    //
    // A felmeno ag ilyenkor KIMARAD (`corrupt`). Ures allapotbol MINDEN helyi
    // fajl "ujnak" latszana -- egy serult beallitas igy az egesz depot
    // felkuldene a Drive-ra. A felhasznalo kapcsolojahoz viszont nem nyulunk:
    // a `corrupt` csak erre a futasra szol, es nem kerul lemezre.
    logger.warn('[drive-sync] serult drive-sync.json, ures listaval indulok (a felmeno ag kihagyva)')
    return { pairs: [], state: {}, upload: true, deleteUp: true, corrupt: true }
  }
}

function saveSyncConfig(cfg: SyncConfig): void {
  mkdirSync(dirname(CONFIG_PATH), { recursive: true })
  // Serult fajl FOLE nem irunk: eloszor felretesszuk. Kulonben egyetlen
  // kattintas (kapcsolo, hozzaadas, levalasztas) veglegesitene a serulest -- a
  // parosok listaja NYOMTALANUL eltunne, es a felhasznalo csak annyit latna,
  // hogy a szinkronja "elfelejtett" mindent. Igy legalabb visszaallithato.
  if (cfg.corrupt && existsSync(CONFIG_PATH)) {
    const felre = `${CONFIG_PATH}.serult-${new Date().toISOString().replace(/[:.]/g, '-')}`
    try {
      renameSync(CONFIG_PATH, felre)
      logger.warn(`[drive-sync] a serult beallitast felretettem: ${felre}`)
    } catch (e) {
      logger.warn(`[drive-sync] a serult beallitast nem tudtam felretenni: ${String(e)}`)
    }
  }
  // A `corrupt` egy futas-jelzes, nem beallitas -- ha lemezre kerulne, orokre
  // ott ragadna, es a felmeno ag tobbe sose indulna el.
  const { corrupt, ...lemezre } = cfg
  void corrupt
  writeFileSync(CONFIG_PATH, JSON.stringify(lemezre, null, 2))
}

/**
 * Egy Drive-nev, ami mappanevnek/fajlnevnek is jo.
 *
 * A Drive-on barmi lehet egy fajl neve -- akar `../../.ssh/authorized_keys`.
 * Ez a nev NEM a mi adatunk, hanem tetszoleges szoveg, ezert a
 * konyvtar-valtoztato reszek nem kiszurve, hanem lecserelve tunnek el: ami
 * marad, az garantaltan EGY nevkomponens.
 */
export function safeSegment(name: string): string {
  const cleaned = String(name || '')
    .replace(/[\\/]/g, '_')          // utvonal-elvalaszto: sose legyen belole alkonyvtar
    .replace(/[\u0000-\u001f\u007f]/g, '')  // vezerlokarakterek
    .replace(/[:*?"<>|]/g, '_')     // Windowson tiltott -- a depo Windows-mappa
    .replace(/^\.+$/, '_')          // "." es ".."
    .replace(/[. ]+$/, '')          // Windowson ponttal/szokozzel nem vegzodhet
    .trim()
  return cleaned.slice(0, 120) || 'nevtelen'
}

/** The OLD collecting folder in the Drive root (before #1029): never created any more, still read. */
export const MENTES_MAPPA = 'Marveen mentés'

/** #1029: where the backed-up Life-tree folders go: [the one common backup folder, its folders sub-folder]. */
export function backupDriveRootPath(configured: string | null, lang: 'hu' | 'en'): [string, string] {
  return [configured || defaultCloudFolder(lang), foldersSubName(lang)]
}

/** The names the common backup folder can have here (the configured one and the defaults). */
function backupRootNames(): string[] {
  const configured = readBackupConfig(join(PROJECT_ROOT, 'store')).cloud.folderName
  return [...new Set([configured, defaultCloudFolder('hu'), defaultCloudFolder('en')].filter((x): x is string => !!x))]
}

/**
 * A Drive folder that is Marvin's own backup of this machine: pulling it down would copy the Life tree onto itself.
 * The common folder ITSELF is not one: other apps (SMS Backup & Restore) keep their files there too.
 */
export function isOwnBackupFolder(rel: string, name: string, appProperties: Record<string, string> | null | undefined, roots: string[]): boolean {
  if (appProperties && appProperties[BACKUP_PATH_PROP] !== undefined) return true
  const parts = rel.split(/[\\/]/).filter(Boolean)
  if (parts.length === 1) return name === MENTES_MAPPA
  const ours = [...FOLDERS_SUB_NAMES, systemSubName('hu'), systemSubName('en')]
  return parts.length === 2 && roots.includes(parts[0]!) && ours.includes(name)
}

/** Every folder on the Drive that holds Life-tree backups: <common folder>/Mappák and the old collecting folder. */
async function backupRootFolders(token: TokenForras): Promise<{ id: string; label: string }[]> {
  const isFolder = (f: any): boolean => f.mimeType === 'application/vnd.google-apps.folder'
  const top = (await listFolder('root', token)).filter(isFolder)
  const names = backupRootNames()
  const out: { id: string; label: string }[] = []
  for (const f of top) {
    if (f.name === MENTES_MAPPA) out.push({ id: String(f.id), label: MENTES_MAPPA })
    if (!names.includes(f.name)) continue
    for (const c of await listFolder(String(f.id), token)) {
      if (isFolder(c) && FOLDERS_SUB_NAMES.includes(c.name)) out.push({ id: String(c.id), label: `${f.name}/${c.name}` })
    }
  }
  return out
}

/**
 * A paros HELYI oldala: melyik mappat egyezteti a gepen.
 *
 * KET FAJTA PAROS van, es ez a fuggveny valasztja szet oket -- MINDENHOL ez az
 * egy, hogy a kepernyo ne mondhasson mast, mint amit a futas csinal:
 *
 *   * Drive-masolat (`backup` nincs): a fiok sajat mappaja a cel
 *     (`Rendszer/Tárolók/Drive/<fiok>`), es a paros neve alatta meg egy szint.
 *     Ures nev = a teljes Drive, ilyenkor nincs extra szint.
 *   * MENTES-PAROS (`backup: true`): a helyi oldal a raktar egy aga. Itt NINCS
 *     kulon gyoker-szint: a paros gyokere MAGA az ag. A `resolveLifePath`
 *     kezeli a bekoteseket is, es o a kilepes-ellenorzes egyetlen hatara.
 *
 * `null`, ha a helyi oldal nem allapithato meg (nincs raktar, vagy az ag
 * kivezet a fabol). Hivo helyen ez NEM "ures mappa", hanem elakadas.
 */
export function pairLocalDir(pair: SyncPair): { base: string; gyoker: string } | null {
  if (pair.backup) {
    const abs = resolveLifePath(pair.localPath || '')
    return abs ? { base: abs, gyoker: '' } : null
  }
  const base = depotAccountDir(pair.account, DEPOT_DRIVE)
  return base ? { base, gyoker: pair.name ? safeSegment(pair.name) : '' } : null
}

/**
 * Amit egy mentes-parosbol KIHAGYUNK.
 *
 * A teljes raktar mentesebol a `Rendszer` ag marad ki, mert ott all maga a
 * Drive-masolat (`Rendszer/Tárolók/Drive`) es a fenykeptar. Feltolteni annyi
 * lenne, mint a mentest menteni: ugyanazok a bajtok mennenek fel masodszor,
 * korbe. (MERVE 2026-08-28: a Rendszer 13778 fajl / 32 GB.)
 *
 * Egy KIVALASZTOTT ag mentesenel nincs kihagyas: oda a Rendszer nem is eshet
 * bele, mert `mentesAgHiba` mar a bekotesnel visszautasitja.
 */
export function mentesKihagy(pair: SyncPair): Set<string> {
  if (!pair.backup) return new Set()
  return mentesKihagyUt(pair.localPath || '')
}

/**
 * Ugyanaz, csak az UTBOL. Az elonezet meg nem paros, de pontosan azt kell
 * mutatnia, amit a futas majd csinal -- kulonben a szam, amit a Boss lat, nem
 * arrol szol, ami fel fog menni.
 */
export function mentesKihagyUt(localPath: string): Set<string> {
  // A Kuka (#395 ota a gyokerben) sem megy fel: kidobott holmit menteni a
  // Drive-ra annyi, mint a torlest visszacsinalni -- es fizetett helyet foglal.
  return mentesUtNorm(localPath) ? new Set<string>() : new Set([DEPOT_SYSTEM_ROOT, trashRelPath(APP_LANG)])
}

/** Raktar-beli ut egysegesitese: `\` -> `/`, se eleje, se vege perjel. */
export function mentesUtNorm(x: string): string {
  return String(x || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
}

/**
 * Menthető-e ez az ág a Drive-ra? A visszateres a HIBA szovege, vagy `null`.
 *
 * Csak a KOROKET utasitja vissza -- azt, amitol a mentes onmagat mentene.
 */
export function mentesAgHiba(localPath: string): string | null {
  const elso = mentesUtNorm(localPath).split('/')[0]
  if (elso === DEPOT_SYSTEM_ROOT) {
    return `A(z) „${DEPOT_SYSTEM_ROOT}” ág nem menthető a Drive-ra: ebben az ágban áll maga a Drive-másolatod és a fényképtárad.`
      + ' Feltölteni annyi lenne, mint a mentést menteni – ugyanazok a fájlok mennének fel másodszor is.'
      + ' A teljes raktár mentése ezt az egy ágat magától kihagyja.'
  }
  if (elso === trashRelPath(APP_LANG)) {
    return APP_LANG === 'en'
      ? 'The Trash is not backed up to the Drive: it only holds things you threw away. A full depot backup skips it by itself.'
      : 'A Kuka nem menthető a Drive-ra: csak a kidobott holmid van benne. A teljes raktár mentése magától kihagyja.'
  }
  return null
}

/**
 * Fedi-e mar egy meglevo mentes ezt az agat? Mindket IRANYBAN nezi.
 *
 * Ket mentes, ami egymasba er, nem "kicsit felesleges": a kozos fajlok KETSZER
 * mennenek fel, ket kulon Drive-mappaba, es minden ejjel ujra.
 */
export function mentesUtkozes(
  pairs: SyncPair[],
  localPath: string,
): { pair: SyncPair; fajta: 'ugyanaz' | 'fölötte' | 'alatta' } | null {
  const uj = mentesUtNorm(localPath)
  for (const p of pairs) {
    if (!p.backup) continue
    const van = mentesUtNorm(p.localPath || '')
    if (van === uj) return { pair: p, fajta: 'ugyanaz' }
    if (van === '' || uj.startsWith(van + '/')) return { pair: p, fajta: 'fölötte' }
    if (uj === '' || van.startsWith(uj + '/')) return { pair: p, fajta: 'alatta' }
  }
  return null
}

/**
 * A mentes Drive-mappajanak neve.
 *
 * Az ag TELJES utjabol keszul (`Korpás László - Projektek`), nem csak az utolso
 * szintbol: ket kulonbozo agban lehet ugyanolyan nevu mappa (`Munka`), es a
 * Drive-on ket azonos nevu mentes-mappa kozott a Boss nem tudna valasztani.
 */
export function mentesMappaNev(localPath: string): string {
  const tiszta = mentesUtNorm(localPath)
  return safeSegment(tiszta ? tiszta.split('/').join(' - ') : 'A teljes raktár')
}

/**
 * ELO access token: a futas KOZBEN is frissul.
 *
 * A Google access token ~1 orat el, a teljes raktar mentese ennel sokkal
 * tovabb tart. Korabban a paros futasanak ELEJEN kertuk el egyszer, es azt az
 * egy sztringet hasznaltuk vegig -- a lejarat pillanataban onnantol MINDEN
 * keres elbukott. MERVE 2026-08-29: 252 sikeres feltoltes (72 MB) utan 4608 db
 *   Drive 401: "Request had invalid authentication credentials."
 * A mentes igy SOHA nem tudott vegigmenni: nem a halozat es nem a jogosultsag
 * volt a baj, hanem az, hogy egy oranal hosszabb munkat egy oras tokennel
 * probaltunk elvegezni.
 *
 * Ezert a halozati fuggvenyek mostantol `TokenForras`-t kapnak: lehet sima
 * sztring (a rovid, egy-keres API-vegpontoknak valtozatlanul jo), vagy egy
 * szolgaltato, amit minden keres elott megkerdezunk. 401-nel EGYSZER
 * eroltetett frissitessel ujraprobalunk -- ha a friss tokennel is 401 jon,
 * akkor tenyleg a hozzaferes a baj, es azt mar nem szabad elnyelni.
 */
export type TokenForras = string | ((eroltetett?: boolean) => Promise<string>)

/** A tokent ennyi ido utan mar nem hisszuk el (a Google ~1 orat ad). */
const TOKEN_ELETTARTAM_MS = 45 * 60 * 1000

async function tokenErteke(t: TokenForras, eroltetett = false): Promise<string> {
  return typeof t === 'string' ? t : await t(eroltetett)
}

/**
 * Egy fiokhoz kotott, magat frissito token-szolgaltato.
 *
 * Sajat gyorsitotarat visz, ezert nem globalis: ket paros ket kulonbozo fiokja
 * nem tudja egymas tokenjet felulirni.
 */
export function tokenSzolgaltato(account?: string): (eroltetett?: boolean) => Promise<string> {
  let ertek = ''
  let ido = 0
  return async (eroltetett = false) => {
    if (!eroltetett && ertek && Date.now() - ido < TOKEN_ELETTARTAM_MS) return ertek
    ertek = await getAccessToken(account)
    ido = Date.now()
    return ertek
  }
}

function getAccessToken(account?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = [join(PROJECT_ROOT, 'scripts', 'google-auth.py'), 'token']
    if (account) args.push(account)
    execFile('python3', args, { timeout: 15_000 }, (err, stdout, stderr) => {
      if (err || !stdout.trim()) {
        reject(new Error((stderr || err?.message || 'nincs access_token').trim().slice(0, 200)))
        return
      }
      resolve(stdout.trim())
    })
  })
}

async function driveJson(url: string, token: TokenForras, init: RequestInit = {}): Promise<any> {
  for (let probal = 0; ; probal++) {
    const t = await tokenErteke(token, probal > 0)
    const res = await fetch(url, { ...init, headers: { Authorization: `Bearer ${t}`, ...(init.headers || {}) } })
    if (res.ok) return res.json()
    const szoveg = (await res.text()).slice(0, 200)
    if (res.status === 401 && probal === 0 && typeof token !== 'string') continue
    throw new Error(`Drive ${res.status}: ${szoveg}`)
  }
}

/** Uj mappa a Drive-on. Visszaadja az azonositojat. */
async function createDriveFolder(name: string, parentId: string, token: TokenForras): Promise<string> {
  const created = await driveJson(`${DRIVE_FILES_URL}?fields=id`, token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, parents: [parentId], mimeType: 'application/vnd.google-apps.folder' }),
  })
  return String(created.id)
}

/**
 * A fajl bajtjai felfele.
 *
 * Streamelve megy, nem egyben a memoriaban -- ugyanaz az elv, mint a letoltesnel.
 * A `duplex: 'half'` Node-ban kotelezo, ha a keres torzse folyam.
 *
 * A `contentType` nem szepitseg: EZ mondja meg a Drive-nak, hogy egy Google
 * Doc-ba erkezo .docx-et konvertalja vissza. Alapertelmezesben szandekosan
 * `application/octet-stream` -- "csak bajtok", vagyis a Drive nem ertelmezi.
 */
/**
 * Nev szerinti almappa a Drive-on -- ha nincs, letrehozzuk.
 *
 * Eloszor MEGNEZI, hogy van-e mar ilyen nevu mappa: enelkul minden bekotes uj
 * "Marveen mentés" mappat gyartana, es harom bekotes utan a Boss harom
 * egyforma mappa kozul valogathatna a Drive-jan.
 */
async function ensureDriveFolderByName(name: string, parentId: string, token: TokenForras): Promise<string> {
  const gyerekek = await listFolder(parentId, token)
  const meg = gyerekek.find((f: any) => f.mimeType === 'application/vnd.google-apps.folder' && f.name === name)
  if (meg) return String(meg.id)
  return await createDriveFolder(name, parentId, token)
}

async function putBytes(uploadUrl: string, method: 'POST' | 'PATCH', localPath: string, token: TokenForras, contentType = 'application/octet-stream'): Promise<any> {
  const size = statSync(localPath).size
  // Az olvaso-folyam MINDEN probalkozasnal ujra keszul: egy elhasznalt folyamot
  // nem lehet megegyszer feltolteni, es a csendben ures torzs rosszabb, mint a
  // hibauzenet.
  for (let probal = 0; ; probal++) {
    const t = await tokenErteke(token, probal > 0)
    const res = await fetch(uploadUrl, {
      method,
      headers: {
        Authorization: `Bearer ${t}`,
        'Content-Type': contentType,
        'Content-Length': String(size),
      },
      body: Readable.toWeb(createReadStream(localPath)) as any,
      duplex: 'half',
    } as any)
    if (res.ok) return res.json()
    const szoveg = (await res.text()).slice(0, 200)
    if (res.status === 401 && probal === 0 && typeof token !== 'string') continue
    throw new Error(`Drive ${res.status}: ${szoveg}`)
  }
}

/**
 * Uj fajl a Drive-on: eloszor a nev/hely (metaadat), utana a tartalom.
 *
 * Ket keres egy tobbreszes (multipart) helyett: az osszefuzott torzs hataraval
 * konnyu csendben elrontani valamit, es egy elrontott hatar rossz bajtokat tolt
 * fel. Igy mindket lepes kulon elszal, ha baj van.
 */
async function uploadNewFile(name: string, parentId: string, localPath: string, token: TokenForras): Promise<{ id: string; modifiedTime: string }> {
  const created = await driveJson(`${DRIVE_FILES_URL}?fields=id`, token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, parents: [parentId] }),
  })
  const id = String(created.id)
  const done = await putBytes(`${DRIVE_UPLOAD_URL}/${encodeURIComponent(id)}?uploadType=media&fields=id,modifiedTime`, 'PATCH', localPath, token)
  return { id, modifiedTime: String(done.modifiedTime || '') }
}

/**
 * Meglevo Drive-fajl tartalmanak felulirasa.
 *
 * `contentType`-pal hivva ez a Google-natív fajlok visszautja is: a fajl-
 * azonosito ugyanaz marad, tehat a Doc megorzi a megosztasait, a linkjet es a
 * verzio-tortenetet -- nem uj fajl keletkezik a regi helyere.
 */
async function updateDriveFile(fileId: string, localPath: string, token: TokenForras, contentType?: string): Promise<string> {
  const done = await putBytes(`${DRIVE_UPLOAD_URL}/${encodeURIComponent(fileId)}?uploadType=media&fields=modifiedTime`, 'PATCH', localPath, token, contentType)
  return String(done.modifiedTime || '')
}

/**
 * Torles a Drive-on -- a KUKABA, nem veglegesen.
 *
 * Boss kerese ("ha a gepemen torlok valamit az fent is torlodne") teljesul, de
 * marad 30 nap visszavonasi ido. Feltores ellen a Kuka ugyanugy ved (a tamado
 * a gepedrol semmit nem tud torolni); egy sajat baleset ellen viszont menedek.
 * `files.delete` helyett ezert `trashed: true`.
 */
async function trashDriveFile(fileId: string, token: TokenForras): Promise<void> {
  await driveJson(`${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}?fields=id`, token, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ trashed: true }),
  })
}

/** Egy Drive-mappa tartalma, lapozassal egyutt. */
async function listFolder(folderId: string, token: TokenForras): Promise<any[]> {
  const out: any[] = []
  let pageToken = ''
  do {
    const q = encodeURIComponent(`'${folderId}' in parents and trashed = false`)
    const fields = encodeURIComponent('nextPageToken,files(id,name,mimeType,size,modifiedTime,md5Checksum,appProperties)')
    const page = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''
    const data = await driveJson(`${DRIVE_FILES_URL}?q=${q}&fields=${fields}&pageSize=200${page}`, token)
    for (const f of data.files || []) out.push(f)
    pageToken = data.nextPageToken || ''
  } while (pageToken)
  return out
}


/**
 * #957: a Drive file whose content (md5) is already somewhere in the Life tree
 * outside this mirror's own folder is NOT downloaded again -- the owner already
 * has it. Returns the Life-tree place that holds it, or '' when it must come down.
 * Only a PROVEN match counts (`present`: same size + same md5); a probable or
 * unknown one never skips a download.
 */
export function lifeCopyOutside(match: CloudMatch | undefined, ownRel: string): string {
  if (!match || match.state !== 'present') return ''
  const own = ownRel.replace(/\/+$/, '')
  const hit = match.where.find((w) => !own || !(w === own || w.startsWith(own + '/')))
  return hit || ''
}

/**
 * Valtozott-e a fajl azota, hogy lehoztuk?
 *
 * A Drive `modifiedTime`-ja + a meret. Nem md5: a Google-fajlok (Docs, Sheets)
 * exportalva jonnek le, es az exportalt bajtok lenyomata SOSEM egyezne a
 * Drive-en tarolt fajleval -- minden futasban ujra lehoznank mindent.
 */
export function needsDownload(remote: { modifiedTime?: string; size?: string | number }, known: SyncFileState | undefined, localPath: string): boolean {
  if (!known) return true
  if (!existsSync(localPath)) return true      // kezzel torolte: hozzuk vissza
  if ((remote.modifiedTime || '') !== known.modifiedTime) return true
  // A Google-natív fajloknal a ket meret KET KULONBOZO dolog: a Drive a sajat
  // belso meretet adja (merve: 1024 bajt egy ures Docra), a `known.size` viszont
  // az EXPORTALT .docx merete (merve: 6780 bajt). Ha ezeket osszevetnenk, minden
  // Doc "valtozottnak" latszana MINDEN futasban -- ezert nezzuk itt csak a datumot.
  if (known.exported) return false
  const size = remote.size ? Number(remote.size) : 0
  if (size > 0 && size !== known.size) return true
  return false
}

/**
 * Megvaltozott-e a fajl a GEPEN azota, hogy utoljara egyeztettuk?
 *
 * Datum VAGY meret: a meret azert kell, mert egy szerkeszto vissza tudja allitani
 * a modositasi idot (es a masolo programok is sokszor megorzik).
 *
 * Ha a bejegyzesben meg nincs `localMtimeMs` (2026-08-15 elotti allapot), akkor
 * NEM mondjuk valtozottnak. Kulonben az atallas utani elso futas az egesz depot
 * felkuldene a Drive-ra -- tomeges, felesleges es ijeszto.
 */
export function localChanged(known: SyncFileState | undefined, stat: { mtimeMs: number; size: number } | null): boolean {
  if (!known || !stat) return false
  // Google-natív fajl csak akkor mehet fel, ha a Drive VISSZA is veszi
  // (Doc/Sheet/Slide igen, Rajz/Script nem). Amit nem vesz vissza, azt meg sem
  // probaljuk: minden futasban egy 400-as hibat irna a naplodobozba.
  if (known.exported && !known.uploadMime) return false
  if (known.localMtimeMs === undefined) return false
  if (Math.round(stat.mtimeMs) !== Math.round(known.localMtimeMs)) return true
  return stat.size !== known.size
}

/**
 * Megallitja-e a vészfék a torleseket?
 *
 * Kulon, tiszta fuggveny, hogy VALODI szamokkal lehessen tesztelni. Ez a fek all
 * a legveszelyesebb muvelet elott, es egy csak-szovegre illesztett teszt nem
 * mutatna meg, ha a hataron elcsuszik.
 */
export function shouldBrakeDeletions(wouldDelete: number, tracked: number): boolean {
  if (wouldDelete <= DELETE_BRAKE_MIN) return false   // par fajl torlese hetkoznapi
  if (tracked <= 0) return false
  return (wouldDelete / tracked) * 100 > DELETE_BRAKE_PCT
}

/** A helyi fa: minden fajl relativ uttal. A felbeszakadt letoltesek kimaradnak. */
/**
 * Az elonezet merese -- ugy, hogy kozben a dashboard EL.
 *
 * Miert nem a `walkLocalFiles`? Mert az szinkron, es a Node egy szalon fut: a
 * teljes raktar bejarasa MERVE 52 masodperc (9358 fajl a 9p csatoloson), ezalatt
 * pedig egyetlen masik keres sem kapna valaszt. Egy gombnyomasra egy percre
 * befagyna az egesz felulet, hibauzenet nelkul.
 *
 * Ezert adagonkent (`ADAG`) visszaadjuk a vezerlest az esemenyhuroknak. Cserebe
 * a meres kicsit lassabb, de kozben minden mas mukodik.
 *
 * A meretet MENET KOZBEN merjuk: kulon `statSync`-kor meg egyszer vegig kellene
 * menni ugyanazon a 9358 fajlon, megegyszer 50 masodpercert.
 */
export async function merjMentendot(
  base: string,
  max = MAX_LOCAL_FILES,
  kihagy: Set<string> = new Set(),
  /** A mentes sajat kihagyasi listaja (#350). */
  rules: ExcludeRules = excludeRules([]),
): Promise<{ files: number; bytes: number; tooBig: number; unreadable: number; csonkolt: boolean }> {
  // IDO-alapu, nem darabszam-alapu. A darabszam nem mond semmit arrol, mennyi
  // ideig tart: SSD-n 500 fajl 2 ms, halozati vagy 9p mappan 3 masodperc
  // (MERVE 2026-08-29). Az orat nezzuk, igy lassu lemezen surubben lelegzunk.
  const SZELET_MS = 15
  let files = 0
  let bytes = 0
  let tooBig = 0
  let unreadable = 0
  let csonkolt = false
  let utolso = Date.now()
  const queue: string[] = ['']
  const lelegzet = async () => {
    if (Date.now() - utolso < SZELET_MS) return
    await new Promise((r) => setImmediate(r))
    utolso = Date.now()
  }
  while (queue.length) {
    const rel = queue.shift()!
    let entries: { name: string; dir: boolean }[]
    try {
      entries = readdirSync(join(base, rel), { withFileTypes: true }).map((d) => ({ name: d.name, dir: d.isDirectory() }))
    } catch {
      continue      // idokozben eltunt vagy nem olvashato -- nem allitjuk meg a merest
    }
    for (const e of entries) {
      await lelegzet()
      const child = rel ? join(rel, e.name) : e.name
      if (e.dir) {
        if (kihagy.has(child) || isExcludedDir(rules, child)) continue
        queue.push(child)
        continue
      }
      if (e.name.endsWith('.part')) continue
      if (isExcludedFile(rules, child)) continue
      if (files >= max) { csonkolt = true; return { files, bytes, tooBig, unreadable, csonkolt } }
      files++
      try {
        const st = statSync(join(base, child))
        bytes += st.size
        if (st.size > MAX_UPLOAD_BYTES) tooBig++
      } catch {
        // Kozben eltunt vagy nem olvashato. NEM nulla merettel szamoljuk: az
        // hazudna a vegosszegben. Kulon szamoljuk, es ki is irjuk.
        unreadable++
      }
    }
  }
  return { files, bytes, tooBig, unreadable, csonkolt }
}

export function walkLocalFiles(
  base: string,
  max = MAX_LOCAL_FILES,
  /** Ezeket az AL-MAPPAKAT (a `base`-hez kepesti uttal) at sem lepjuk. */
  kihagy: Set<string> = new Set(),
  /** A mentes sajat kihagyasi listaja (#350): almappak es fajltipusok. */
  rules: ExcludeRules = excludeRules([]),
): { files: string[]; dirs: string[]; csonkolt: boolean } {
  const files: string[] = []
  const dirs: string[] = []
  const queue: string[] = ['']
  let csonkolt = false
  while (queue.length) {
    const rel = queue.shift()!
    let entries: { name: string; dir: boolean }[]
    try {
      entries = readdirSync(join(base, rel), { withFileTypes: true }).map((d) => ({ name: d.name, dir: d.isDirectory() }))
    } catch {
      continue      // idokozben eltunt vagy nem olvashato -- nem allitjuk meg a futast
    }
    for (const e of entries) {
      const child = rel ? join(rel, e.name) : e.name
      if (e.dir) {
        // Kihagyott ag: se a listaba, se a sorba. Nem "ures mappa" lesz belole,
        // hanem NEM LATOTT -- ezert a torles-atvitel sem hozhat rola dontest.
        if (kihagy.has(child) || isExcludedDir(rules, child)) continue
        dirs.push(child); queue.push(child); continue
      }
      // A `.part` egy eppen zajlo letoltes fele fajlja -- sose kuldjuk fel.
      if (e.name.endsWith('.part')) continue
      if (isExcludedFile(rules, child)) continue
      if (files.length >= max) { csonkolt = true; return { files, dirs, csonkolt } }
      files.push(child)
    }
  }
  return { files, dirs, csonkolt }
}

async function downloadTo(url: string, token: TokenForras, dest: string): Promise<number> {
  let res = await fetch(url, { headers: { Authorization: `Bearer ${await tokenErteke(token)}` } })
  if (res.status === 401 && typeof token !== 'string') {
    res = await fetch(url, { headers: { Authorization: `Bearer ${await tokenErteke(token, true)}` } })
  }
  // A GOOGLE SAJAT MONDATA KELL, nem a puszta szamkod. A csupasz "Drive 403"
  // harom, gyokeresen kulonbozo dolgot takarhat (lejart hozzaferes, megtelt
  // tarhely, kartekonynak jelolt fajl), es a teendo mindharomnal mas -- a
  // valaszbol kiolvasva viszont egyertelmu. Valos kar (Boss, 2026-09-22): hat
  // .exe/.rar fajl `cannotDownloadAbusiveFile` hibaja "a Google-fiok nem tud
  // belepni" sorkent jelent meg a felulten, holott a fiok belep, es az
  // ujralogin semmit nem old meg. A feltoltes (`putBytes`) mar igy naplozott;
  // csak a letoltes dobta el az indoklast.
  if (!res.ok || !res.body) {
    let szoveg = ''
    try { szoveg = (await res.text()).slice(0, 200) } catch { /* torzs nelkul is van szamkod */ }
    throw new Error(szoveg ? `Drive ${res.status}: ${szoveg}` : `Drive ${res.status}`)
  }
  mkdirSync(dirname(dest), { recursive: true })
  const tmp = `${dest}.part`
  try {
    // Darabonkent a lemezre: egy nagy fajl sem kerul egyben a memoriaba, es a
    // dashboard tobbi resze kozben is valaszol.
    await pipeline(Readable.fromWeb(res.body as any), createWriteStream(tmp))
    renameSync(tmp, dest)     // a vegleges nev csak a KESZ fajlnak jar
    return statSync(dest).size
  } catch (err) {
    try { rmSync(tmp, { force: true }) } catch { /* nem is keszult el */ }
    throw err
  }
}

export interface SyncJob {
  running: boolean
  /**
   * Ennek a futasnak az azonositoja.
   *
   * Ez koti ossze a kepernyon latott "N nem sikerult" szamot a lemezen allo
   * NEVEKKEL: a hibalista sorai ezt hordozzak, igy a felhasznalo pontosan a
   * LEGUTOBBI futas kimaradt fajljait tudja elokerni -- nem az osszes valahai
   * hibat egy kupacban.
   */
  runId: string
  startedAt: string
  finishedAt: string | null
  pair: string
  /** Hany fajlt hoztunk le ebben a futasban. */
  downloaded: number
  /** Hany fajlt kuldtunk FEL a Drive-ra (uj + modositott). */
  uploaded: number
  /** Hany fajlt tettunk a Drive Kukajaba, mert a gepen mar nincs meg. */
  trashed: number
  /** Hany volt mar naprakesz. */
  upToDate: number
  skipped: number
  failed: number
  bytes: number
  errors: string[]
  current: string
  /**
   * Ha a vészfék megallitotta a torleseket, itt all, hany fajlrol volt szo.
   * A kepernyon ez kulon, feltuno uzenetet kap -- nem szabad elsikkadnia.
   */
  deleteBrake?: { wouldDelete: number; tracked: number }
  /** Hany tetel var a torles-megerosito sorban a futas vegen (#301). */
  pendingDeletes?: number
  /**
   * The whole run stopped (not one file): the reason. Without it a stopped run
   * shows `failed: 0` and the Drive page toast would read as a clean "Done" (#462).
   */
  fatal?: string
  /**
   * How many folders' Drive walk stopped early (a limit, or a folder that could
   * not be read): not everything came down, and that folder sent nothing up.
   * The pair's own line says "részleges"; the run has to say it too, or the
   * Drive page toast reads as a clean "Done" (#462).
   */
  partial?: number
  /** Files left for the next run by the per-run upload budget (`MAX_UPLOADS`). */
  remaining?: number
  /**
   * RESTORE FROM THE CLOUD (#513): this job brings a backup folder back down
   * instead of syncing. Same `job` slot on purpose: a restore and a backup run
   * must never touch one pair's state at the same time.
   */
  kind?: 'restore' | 'collect'
  /** Restore preview: `downloaded` counts what WOULD come down, nothing is written. */
  dryRun?: boolean
}

let job: SyncJob | null = null

/** Csak a teszteknek. */
export function resetSyncJob(): void { job = null }

/**
 * Miert maradt csonka a bejaras. NEM `boolean`: a felhasznalonak ez donti el,
 * mit tegyen -- egy elert korlatnal varni/emelni kell, egy olvasasi hibanal
 * viszont a Drive-on vagy a jogosultsagnal van a baj.
 *
 * Pont ez volt a 2026-08-16-i felrevezetes: a lackor2-n "elertuk a felso
 * hatart" allt, kozben a Drive-jan 73 mappa es 3179 fajl van (merve), vagyis a
 * korlat kozelebe sem ert -- egy ki nem olvashato mappa volt a valodi ok.
 */
export type CsonkaOk = 'mappa-korlát' | 'fájl-korlát' | 'olvasási hiba'

export function csonkoltSzoveg(okok: CsonkaOk[], maxFolders: number, maxFiles: number): string {
  const reszek = okok.map((ok) => {
    if (ok === 'mappa-korlát') return `elértük a(z) ${maxFolders} mappás felső határt`
    if (ok === 'fájl-korlát') return `elértük a(z) ${maxFiles} fájlos felső határt`
    return 'egy vagy több mappát nem tudtam kiolvasni a Drive-ról'
  })
  return reszek.join('; ')
}

/**
 * Egy elakadas feljegyzese -- a KEPERNYORE es a LEMEZRE is.
 *
 * A lemezre iras AZONNAL megtortenik (#64): a `job` egyetlen memoriabeli
 * valtozo, amit a kovetkezo futas felulir, es egy ujraindulas nyomtalanul
 * elviszi. A Boss viszont pont ezekbol a nevekbol akarja kezzel lementeni, ami
 * nem jott le -- ez tehat nem naplo, hanem ADAT.
 *
 * A kepernyon levo lista tovabbra is rovid (20 sor), de mar nem az EGYETLEN
 * peldany: alatta a "Mi maradt ki?" lista a teljes fajlbol dolgozik.
 */
function gond(a: {
  pair: SyncPair
  phase: SyncFailurePhase
  localPath?: string
  driveName?: string
  driveId?: string
  reason: string
  /** Igaz, ha ez "nem sikerult"-nek szamit. A szandekos kihagyas nem az. */
  failed?: boolean
}): void {
  recordSyncFailure({
    runId: job?.runId || 'futás-azonosító-nélkül',
    at: new Date().toISOString(),
    account: a.pair.account,
    pair: pairLabel(a.pair),
    pairId: a.pair.id,
    phase: a.phase,
    localPath: a.localPath || '',
    driveName: a.driveName || '',
    driveId: a.driveId || '',
    reason: a.reason,
  })
  if (!job) return
  if (a.failed) job.failed++
  if (job.errors.length < 20) job.errors.push(`${a.localPath || a.driveName || pairLabel(a.pair)}: ${a.reason}`)
}

/**
 * Mennyi hely van a fiokon? A Google sajat valasza, lemezre teve.
 *
 * Futasonkent es fiokonkent EGYSZER kerdezunk: egy megtelt Drive-nal szazaval
 * erkezik ugyanaz a hiba, es ertelmetlen lenne mindegyiknel ujra merni. A
 * meres SOSE dobhat: a mentesnek attol meg mennie kell tovabb, hogy a
 * tarhely-lekerdezes nem sikerult -- ilyenkor egyszeruen nincs szamunk, es a
 * kepernyo szam nelkul, de oszinten beszel.
 */
const kvotaMerve = new Set<string>()
// MELYIK futashoz tartozik a fenti halmaz. Amig a kulcs maga hordozta a
// futas-azonositot, a halmaz SOHA nem urult: minden futas hozzatett egy
// bejegyzest fiokonkent, es a folyamat elettartama alatt csak nott. Igy egy
// mezot tartunk, es futas-valtaskor eldobjuk a regit -- ugyanaz a viselkedes,
// hatarolt memoriaval.
let kvotaMerveFutas = ''

async function merdAKvotat(account: string, token: TokenForras): Promise<void> {
  const futas = job?.runId || 'futás-azonosító-nélkül'
  if (futas !== kvotaMerveFutas) {
    kvotaMerve.clear()
    kvotaMerveFutas = futas
  }
  if (kvotaMerve.has(account)) return
  kvotaMerve.add(account)
  // A MERES FRISSESSEGE MAGA IS ADAT. Amig ez csak a kvota-hiba pillanataban
  // futott, egy felszabaditas utan SEMMI nem mert ujra: hiba nelkul nincs
  // meres, a regi hiba viszont a naplo­ban marad, tehat a kepernyo a
  // vegtelensegig ugyanazt a szamot ismetelte. Merve 2026-09-23 13:28-kor: a
  // tarolt meres 03:30-as volt (14,65 GB foglalt), mikozben a Google sajat
  // felulete mar 13,1 GB-ot mutatott -- Boss kepernyofotoja bizonyitotta.
  // Ezert a futas ELEJEN is merunk, fiokonkent egyszer.
  try {
    const body = await driveJson(`${DRIVE_ABOUT_URL}?fields=storageQuota`, token)
    const meres = parseStorageQuota(account, body)
    if (meres) recordDriveQuota(meres)
  } catch (err: any) {
    logger.warn({ err: err?.message, account }, '[drive-sync] a tárhely-mérés nem sikerült')
  }
}

/**
 * Egy paros lehozasa. A visszateres azt mondja meg, hogy TELJES-e a masolat.
 *
 * Ez nem szormenyeszes: a Boss ezt biztonsagi mentesnek szanja ("a drive a
 * neten egy biztonsagi mentes. mint a github"). Egy csonka mentes, amire a
 * lista azt irja, hogy "rendben", pontosan akkor derulne ki, amikor mar baj van.
 */
async function syncPair(pair: SyncPair, cfg: SyncConfig): Promise<{
  csonkolt: CsonkaOk[]
  brake: { wouldDelete: number; tracked: number } | null
  maradt: number
}> {
  const hely = pairLocalDir(pair)
  // KET KULON OK, ket kulon teendo -- ezert nem egy mondat mind a kettore.
  if (!hely) {
    throw new Error(pair.backup
      ? `a mentendő ág nincs meg a raktárban: ${pair.localPath || 'a raktár gyökere'}`
      : 'nincs raktár beállítva')
  }
  const base = hely.base
  // Szolgaltato, nem sztring: a mentes tobb oraig is tarthat, a token egy oraig el.
  const token = tokenSzolgaltato(pair.account)
  // Fail-fast: ha a hozzaferes MOST sincs meg, ne a 3000. fajlnal deruljon ki.
  await token()
  // A TARHELY MERESE A FUTAS ELEJEN. Nem csak hibanal (lasd `merdAKvotat`):
  // egy felszabaditas utan epp az a helyzet, hogy NINCS hiba -- es addig a
  // kepernyo a regi szamot ismetelte. Egy `about?fields=storageQuota` hivas
  // fiokonkent, a bejaras elott.
  await merdAKvotat(pair.account, token)
  // The restore reads the target from the folder's own mark. A rename in the
  // Life tree moves `pair.localPath` (`moveSyncPairsPrefix`), so the mark is
  // refreshed every run -- one cheap PATCH, best effort.
  if (pair.backup) await markBackupFolder(pair.folderId, pair.localPath || '', token)
  // A KIHAGYANDO-LISTA egyszer, a bejaras elott. Fajlonkent olvasni a lemezt
  // ezer fajlnal ezer olvasas lenne; a lista egy futas alatt nem valtozik.
  const kihagyando = loadDriveSkiplist()
  const state = cfg.state[pair.id] || {}
  cfg.state[pair.id] = state
  // Szelessegi bejaras: mappa + a hozza tartozo HELYI utvonal.
  //
  // Ures nev = TELJES Drive. Ilyenkor NEM teszunk fole meg egy szintet: a
  // tartalom egyenesen a fiok sajat mappajaba kerul (`<depo>/drive/lackor2`),
  // igy a fa pontosan ugyanaz, mint a neten. A `safeSegment('')` `nevtelen`-t
  // adna vissza, ezert itt NEM hivhatjuk meg ures nevre.
  // MENTES-PAROSNAL a gyoker mindig ures: ott a paros gyokere MAGA az ag.
  const gyoker = hely.gyoker
  const gyokerAbs = join(base, gyoker)
  // Helyi mappa-ut -> Drive-mappaazonosito. A lefele menet epiti fel, a felmeno
  // ag ebbol tudja, HOVA kerulhet egy uj fajl.
  const folderIds = new Map<string, string>([[gyoker, pair.folderId]])
  // `nyers`: a Drive-beli NEVEKBOL epult ut, `safeSegment` nelkul. Csak a
  // mentes-parosnal szamit, de ott fontos: a helyi fajlneveket mi kuldtuk fel
  // valtozatlanul, a `safeSegment` viszont 120 karakternel VAG. Ha csak a
  // vagott utat ismernenk, egy hosszu nevu fajl minden futasban "ujnak"
  // latszana -- vagyis minden ejjel egy ujabb masodpeldanyt kapna a Drive-on.
  const queue: Array<{ id: string; rel: string; nyers: string }> = [{ id: pair.folderId, rel: gyoker, nyers: '' }]
  // Mentes-parosnal: Drive-beli ut -> fajlazonosito. Ebbol tudja a felmeno ag,
  // hogy egy helyi fajlnak MAR van fent peldanya -- meg akkor is, ha a
  // nyilvantartas elveszett (megszakadt futas, ujra bekotott paros).
  const driveUtak = new Map<string, string>()
  // #1024: the backed-up files as the cloud has them now; what changed there comes down after the walk.
  const felhoben: CloudEntry[] = []
  let folders = 0
  let files = 0
  // Halmaz, nem `boolean`: ha tobb okbol is csonka lett, MIND ki kell derulnie.
  // Egy elert korlat mas teendo, mint egy ki nem olvashato mappa.
  const csonkaOkok = new Set<CsonkaOk>()
  // NEVUTKOZES. Egy Doc neve "Jelentes", a helyi masolate "Jelentes.docx" -- de
  // ugyanabban a mappaban lehet egy VALODI "Jelentes.docx" fajl is (a Drive
  // "Google Doc-ka alakitas" pont ilyen part hagy maga utan). Ket kulon
  // Drive-fajl esne EGY helyi utra: felvaltva irnak egymasra, a felmeno ag pedig
  // az egyik tartalmat kuldene a MASIK dokumentumba. Ezert az elso viszi a
  // nevet, a masodikat kihagyjuk es NEVEN NEVEZZUK.
  const hasznaltUtak = new Set<string>()
  const utkozoIdk = new Set<string>()
  // KULSO TORLES ELLENI VEDELEM (6. pont): amit MOST lattunk a Drive-on. Amire
  // a nyilvantartasban van sor, de ebben a halmazban nincs, azt fent toroltek.
  // A kovetkeztetes CSAK teljes bejarasnal all meg -- lasd `noteExternalScan`.
  const latottIdk = new Set<string>()
  const migrated = loadMigrated()
  while (queue.length) {
    const cur = queue.shift()!
    if (++folders > MAX_FOLDERS) {
      gond({
        pair, phase: 'mappa',
        localPath: join(base, cur.rel), driveName: cur.rel || 'a Drive gyökere', driveId: cur.id,
        reason: `a(z) ${MAX_FOLDERS} mappás felső határ elérve – ez a mappa és ami utána jött, kimaradt`,
      })
      csonkaOkok.add('mappa-korlát')
      break
    }
    let entries: any[]
    try {
      entries = await listFolder(cur.id, token)
    } catch (err: any) {
      // A TELJES Drive gyokerenel a `rel` ures -- ott a hibauzenet ": Drive 403"
      // lenne, ami elott nincs semmi. Ilyenkor kimondjuk, melyik szintrol van szo.
      //
      // EZ A LEGSULYOSABB EGY SOR a listaban: nem egy fajl maradt ki, hanem egy
      // EGESZ MAPPA tartalma -- akar tobb szaz fajl, nevrol sem tudjuk oket.
      gond({
        pair, phase: 'mappa', failed: true,
        localPath: join(base, cur.rel), driveName: cur.rel || 'a Drive gyökere', driveId: cur.id,
        reason: `a mappát nem tudtam kiolvasni, EGÉSZ TARTALMA kimaradt – ${String(err?.message || err).slice(0, 120)}`,
      })
      // Egy be nem jart mappa = hianyos kep. A felmeno ag ezutan mar nem
      // dontheti el megbizhatoan, mi "hianyzik" -- ezert csonkoltnak vesszuk.
      csonkaOkok.add('olvasási hiba')
      continue
    }
    for (const f of entries) {
      const seg = safeSegment(f.name)
      if (f.mimeType === 'application/vnd.google-apps.folder') {
        // ONE COPY (#513): the backup folder holds what the Life tree already
        // has. Mirroring it down would store every document a second time.
        // The depth below the Drive root: the mirror's own root folder (`gyoker`) is the Drive root itself.
        if (!pair.backup) {
          const fromTop = join(cur.rel.slice(gyoker.length), f.name).replace(/^[\\/]+/, '')
          if (isOwnBackupFolder(fromTop, f.name, null, backupRootNames())) continue
        }
        const rel = join(cur.rel, seg)
        folderIds.set(rel, f.id)
        const nyers = cur.nyers ? join(cur.nyers, f.name) : f.name
        // A nyers nevvel is felvesszuk: enelkul egy 120 karakternel hosszabb
        // nevu mappa alatt a felmeno ag minden futasban UJ mappat gyartana.
        if (pair.backup) folderIds.set(nyers, f.id)
        queue.push({ id: f.id, rel, nyers })
        continue
      }
      // Csonka bejarasbol nem szabad felmenni, ezert itt AZONNAL visszaterunk:
      // a felmeno ag (`uploadPhase`) el sem indul.
      if (++files > MAX_FILES) {
        gond({
          pair, phase: 'mappa',
          localPath: join(base, cur.rel), driveName: seg, driveId: f.id,
          reason: `a(z) ${MAX_FILES} fájlos felső határ elérve – ez a fájl és minden utána következő kimaradt`,
        })
        csonkaOkok.add('fájl-korlát')
        return { csonkolt: [...csonkaOkok], brake: null, maradt: 0 }
      }
      // A fajl LETEZIK a Drive-on. Ez fuggetlen attol, le tudjuk-e tolteni (egy
      // Urlapot nem tudunk, de attol meg nem toroltek le) -- ezert all a
      // kihagyo agak ELOTT.
      latottIdk.add(f.id)
      // ONE COPY (#513): moved out of the mirror into the Life tree. That is now
      // the real copy: no re-download, no "delete in the cloud too?" question.
      const mireKnown = state[f.id]
      if (!pair.backup && mireKnown && isMigratedPath(toLifeRel(join(base, mireKnown.path)), migrated)) {
        if (job) job.upToDate++
        continue
      }
      const plan = driveDownloadPlan(f.id, f.mimeType, seg)
      if (plan.unsupported) {
        // Urlap, Site, terkep: ezeknek nincs letoltheto alakjuk. Nem hiba,
        // csak nincs mit lehozni -- ezert kulon szamoljuk.
        if (job) job.skipped++
        continue
      }
      // Google sajat formatuma (Doc/Sheet/Slide): exportalva jon le, a helyi
      // bajtok SOSEM egyeznek a Drive-en tarolttal. `uploadMime` mondja meg,
      // hogy a Drive VISSZA is veszi-e -- ha igen, a felmeno ag ezzel kuldi fel.
      const exported = String(f.mimeType || '').startsWith('application/vnd.google-apps.')
      const uploadMime = driveUploadMime(f.mimeType) || undefined
      const rel = join(cur.rel, safeSegment(plan.filename))
      const dest = join(base, rel)
      if (hasznaltUtak.has(rel)) {
        utkozoIdk.add(f.id)
        if (job) job.skipped++
        gond({
          pair, phase: 'kihagyva',
          localPath: dest, driveName: f.name || seg, driveId: f.id,
          reason: 'két Drive-fájl esne ugyanarra a névre – a másodikat kihagytam (nevezd át az egyiket a Drive-on)',
        })
        continue
      }
      hasznaltUtak.add(rel)
      // MENTES-PAROS: a bejaras itt csak feljegyez: mi van mar fent
      // (`driveUtak`), hova kerulhet egy uj fajl (`folderIds`), es mi a Drive
      // mostani kepe (`felhoben`). A felhobeli valtozas a bejaras UTAN jon le,
      // a `drive-backup-pull.ts` szabalyaival (#1024, a tulajdonos dontese): a
      // gepen semmit nem irhat felul ugy, hogy a regi valtozat elvesszen.
      if (pair.backup) {
        const nyersUt = cur.nyers ? join(cur.nyers, f.name) : f.name
        driveUtak.set(nyersUt, f.id)
        felhoben.push({ id: f.id, rel: nyersUt, md5: f.md5Checksum, size: Number(f.size || 0), modifiedTime: f.modifiedTime || '', mimeType: f.mimeType })
        continue
      }
      if (job) job.current = rel
      // `let`: az atnevezes-ag alabb frissiti, kulonben a lenti agak a REGI
      // utat irnak vissza az allapotba.
      let known = state[f.id]
      // ATNEVEZTEK A DRIVE-ON. Merve (2026-08-15): az atnevezes felviszi a
      // `modifiedTime`-ot, tehat a fajl "valtozottnak" latszik, es az UJ neven
      // jon le -- a regi nevu peldany viszont ott maradna a gepen. Az mar nem
      // szerepelne a nyilvantartasban, vagyis a felmeno ag UJ FAJLKENT kuldene
      // vissza a Drive-ra: az atnevezes utan ujra megjelenne a regi nev is.
      // (Google Doc eseten ez ravadaszul egy idegen Word-fajl lenne a Doc
      // mellett.) Ezert nem hagyjuk ott: ATNEVEZZUK a helyi peldanyt is.
      // Torlesnek ez NEM szamit -- egy bajt sem vesz el, csak koveti a nevet.
      const regiAbs = known && known.path !== rel ? join(base, known.path) : ''
      if (regiAbs && existsSync(regiAbs) && !existsSync(dest)) {
        const regiStat = statSync(regiAbs)
        if (localChanged(known, regiStat)) {
          // Fent atneveztek, itt kozben szerkesztetted. A GEP nyer: hozzanyulni
          // sem szabad, a felmeno ag majd felkuldi a tartalmat a mar atnevezett
          // fajlba (ugyanaz a fajlazonosito).
          if (job && job.errors.length < 20) {
            job.errors.push(`${known.path}: a Drive-on átnevezték, a gépeden módosult – a tiéd marad, az megy fel`)
          }
          continue
        }
        try {
          mkdirSync(dirname(dest), { recursive: true })
          renameSync(regiAbs, dest)
          // TAVOLROL VEZERELT HELYI VALTOZAS. Egy bajt sem vesz el, de a
          // gepeden levo fajl neve egy Drive-beli lepes miatt valtozott meg --
          // ha valaki a Drive-odat turja fel, ennek latszodnia kell.
          if (externalGuardEnabled()) {
            recordExternalChange({
              runId: job?.runId || 'futás-azonosító-nélkül',
              at: new Date().toISOString(),
              account: pair.account, pair: pairLabel(pair), pairId: pair.id,
              kind: 'átnevezés', driveId: f.id, localPath: dest, relPath: rel,
              driveName: f.name || seg,
              note: `A Drive-on átnevezték, ezért a gépeden is átneveztem: ${known.path} → ${rel}. A tartalomhoz nem nyúltam.`,
            })
          }
          known = { ...known, path: rel }
          state[f.id] = known
        } catch (err: any) {
          gond({
            pair, phase: 'kihagyva',
            localPath: join(base, known.path), driveName: f.name || seg, driveId: f.id,
            reason: `a Drive-on átnevezték, de a gépeden nem tudtam átnevezni (${String(err?.message || err).slice(0, 80)}) – a régi néven maradt`,
          })
        }
      }
      const helyiStat = existsSync(dest) ? statSync(dest) : null
      if (!needsDownload(f, known, dest)) {
        if (job) job.upToDate++
        // Regi bejegyzesek potlasa. Ketto is hianyozhat beloluk: a helyi
        // idobelyeg (2026-08-15 elottrol), es a visszaut content-type-ja (a
        // Google-natív fajlok korabban egyaltalan nem mehettek fel). Amig ezek
        // nincsenek meg, a fajl helyi szerkeszteset nem vennenk eszre.
        const hianyzikIdo = known && known.localMtimeMs === undefined && helyiStat
        const hianyzikMime = known && known.uploadMime !== uploadMime
        if (known && (hianyzikIdo || hianyzikMime)) {
          state[f.id] = {
            ...known,
            localMtimeMs: known.localMtimeMs ?? helyiStat?.mtimeMs,
            exported,
            // Szandekosan felulir (nem `...`-szal beolvaszt): ha a fajl tipusa
            // valtozott es MAR NEM mehet vissza, a regi ertek nem maradhat ott.
            uploadMime,
          }
        }
        continue
      }
      // UTKOZES: a Drive-on IS, a gepen IS valtozott. A gep nyer -- a Boss
      // szamara a gep az igazsag, a Drive a mentes. A Drive-beli valtozat nem
      // vesz el: a feltoltes utan a Google verzio-tortenetebol elohozhato.
      if (localChanged(known, helyiStat)) {
        if (job && job.errors.length < 20) {
          job.errors.push(`${rel}: mindkét helyen módosult – a gépeden lévő marad, az kerül fel`)
        }
        continue
      }
      // AMIT A GOOGLE SZABALYBOL NEM AD KI, AZT NEM PROBALJUK UJRA.
      // Boss, 2026-09-23: "innentol kezdve azt nem is probalja meg
      // leszinkronizalni." A tetel NEM tunik el: `kihagyva` fazissal a "Mi
      // maradt ki?" listaba kerul, es a Raktar oldalon kulon dobozban all,
      // ahonnan egy gombbal ujra megprobalhato. A `kihagyva` szandekosan NEM
      // szamit hibanak (`failed` nincs beallitva), ezert az onellenorzes sem
      // csinal belole sarga sort.
      if (isDriveSkipped(pair.account, f.id, kihagyando)) {
        const tetel = kihagyando[`${pair.account}|${f.id}`]
        gond({
          pair, phase: 'kihagyva',
          localPath: dest, driveName: f.name || seg, driveId: f.id,
          reason: `a Google nem adja ki (korábban ezt válaszolta: ${tetel?.reason || 'ismeretlen ok'}) – a kihagyandó-listán van, ezért meg sem próbáltam`,
        })
        if (job) job.skipped++
        continue
      }
      // #957: already in the Life tree (same md5) -> do not pull it down again.
      if (!known && !exported && f.md5Checksum && f.size) {
        const m = matchCloudFiles([{ name: f.name || seg, size: Number(f.size), md5: f.md5Checksum }])[0]
        if (lifeCopyOutside(m, toLifeRel(base))) {
          if (job) job.upToDate++
          continue
        }
      }
      try {
        const size = await downloadTo(plan.url, token, dest)
        state[f.id] = {
          path: rel,
          modifiedTime: f.modifiedTime || '',
          size,
          localMtimeMs: existsSync(dest) ? statSync(dest).mtimeMs : undefined,
          exported,
          uploadMime,
        }
        if (job) { job.downloaded++; job.bytes += size }
      } catch (err: any) {
        // EZ a "N nem sikerult" szam forrasa. A nev es a teljes helyi ut most
        // mar lemezre is kerul -- ebbol tudja a Boss, mit kell kezzel lementenie.
        const indok = String(err?.message || err).slice(0, 200)
        gond({
          pair, phase: 'letöltés', failed: true,
          localPath: dest, driveName: f.name || seg, driveId: f.id,
          reason: indok,
        })
        // AMIT A GOOGLE VEGLEGESEN NEM AD KI: ez nem atmeneti hiba. Akar
        // kartekonynak jelolt fajl ("This file has been identified as malware
        // or spam and cannot be downloaded"), akar egy masik 4xx elutasitas --
        // a holnapi futas pontosan ide erne. Feljegyezzuk, es tobbet nem
        // probaljuk. Az 5xx (a Google sajat uzemzavara) SZANDEKOSAN nem kerul
        // ide: az magatol elmulik, es a kovetkezo futas ujra megprobalja.
        if (driveVeglegesenElutasitva(indok)) {
          recordDriveSkip({
            account: pair.account, driveId: f.id, driveName: f.name || seg,
            localPath: dest, pair: pairLabel(pair),
            reason: driveHibaUzenet(indok) || indok,
            at: new Date().toISOString(),
          })
          kihagyando[`${pair.account}|${f.id}`] = {
            account: pair.account, driveId: f.id, driveName: f.name || seg,
            localPath: dest, pair: pairLabel(pair),
            reason: driveHibaUzenet(indok) || indok,
            at: new Date().toISOString(),
          }
        }
        // A KVOTA-HIBA A LEFELE AGON IS ELOFORDUL (exportalt Google-fajlnal a
        // masolat helyet foglal). Ugyanaz a meres jar neki, mint a felmenonel.
        if (driveErrorKind(indok) === 'quota') await merdAKvotat(pair.account, token)
      }
    }
  }

  const csonkolt = [...csonkaOkok]
  // KULSO TORLES ELLENI VEDELEM (6. pont). Mentes-parosnal nincs ertelme: ott a
  // Drive a CEL, nem forras -- a bejaras el sem jut a fajlok allapotaig, es egy
  // ottani torles nem "kulso torles", hanem a mentes hianya (azt a felmeno ag
  // potolja). Nem-mentes parosnal viszont a nyilvantartas es a most latott
  // halmaz kulonbsege pontosan a fentrol torolt fajlokat adja -- de csak akkor,
  // ha a bejaras TELJES volt.
  if (!pair.backup) {
    const tracked = new Map<string, string>()
    for (const [id, st] of Object.entries(state)) {
      if (st && typeof st.path === 'string' && st.path) tracked.set(id, st.path)
    }
    noteExternalScan({
      runId: job?.runId || 'futás-azonosító-nélkül',
      account: pair.account, pair: pairLabel(pair), pairId: pair.id,
      base,
      tracked,
      seen: latottIdk,
      complete: csonkolt.length === 0,
      incompleteReason: csonkolt.length ? csonkoltSzoveg(csonkolt, MAX_FOLDERS, MAX_FILES) : '',
    })
    // A LEFELE TORLES MEGEROSITO SORA (#301). A Drive-rol eltunt, de a gepeden
    // meg meglevo fajlok NEM torlodnek magatol: a sorba kerulnek, es a
    // felhasznalo tetelenkent donti el, mennek-e a helyi Kukaba. Csak TELJES
    // bejarasbol: csonka kepben a "nem lattam" nem azt jelenti, hogy "eltunt".
    if (csonkolt.length === 0) {
      const lefele: Parameters<typeof syncQueueForPair>[2] = []
      for (const [id, rel] of tracked) {
        if (latottIdk.has(id)) continue
        const abs = join(base, rel)
        if (!existsSync(abs)) continue
        if (isMigratedPath(toLifeRel(abs), migrated)) continue
        lefele.push({ pairLabel: pairLabel(pair), account: pair.account, driveId: id, relPath: rel, localPath: abs, size: state[id]?.size })
      }
      const sor = syncQueueForPair(pair.id, 'down', lefele)
      if (job) job.pendingDeletes = (job.pendingDeletes || 0) + sor.total
      // The cloud copy of a moved-out file is gone (the owner emptied the
      // Drive): the mark and the state row have done their job.
      const baseRel = toLifeRel(base)
      for (const [id, rel] of tracked) {
        if (latottIdk.has(id)) continue
        if (isMigratedPath(toLifeRel(join(base, rel)), migrated)) delete state[id]
      }
      const maradtSorok = new Set(Object.values(state).map((st) => toLifeRel(join(base, st.path))))
      dropMigrated((e) => e.from.startsWith(baseRel + '/') && ![...maradtSorok].some((p) => p === e.from || p.startsWith(e.from + '/')))
    }
  } else {
    // MENTES-PAROS: fent torolt, lent meglevo fajl (a tulajdonos "A" dontese,
    // 2026-09-23). Se itt nem toroljuk, se vissza nem toltjuk: a sorba kerul.
    const terv = planRemoteDeletions(state, latottIdk, csonkolt.length === 0, (rel) => existsSync(join(base, rel)))
    for (const id of terv.cleared) delete state[id].remoteDeleted
    for (const id of terv.dropped) delete state[id]
    for (const id of terv.newlyMarked) state[id].remoteDeleted = true
    if (csonkolt.length === 0) {
      const sor = syncQueueForPair(pair.id, 'down', terv.queue.map((q) => ({
        pairLabel: pairLabel(pair), account: pair.account, driveId: q.driveId,
        relPath: q.relPath, localPath: join(base, q.relPath), size: q.size, backup: true as const,
      })))
      if (job) job.pendingDeletes = (job.pendingDeletes || 0) + sor.total
    }
    if (terv.brake) {
      // Tomeges eltunes: lehet feltores. A gepen semmi nem valtozott -- ezt
      // es a visszatoltes lehetoseget mondjuk meg, a csatornan, nem csak logban.
      job?.errors.push(`VÉSZFÉK: ${terv.newlyMarked.length} fájl tűnt el egyszerre fent (${pairLabel(pair)}) – semmit nem töröltem, semmit nem töltöttem vissza`)
      void sendMarveenAlert(brakeAlertText(notifyLang(), terv.newlyMarked.length, pairLabel(pair)))
    }
  }
  // #1024: only from a complete walk, and only while the two directions are on.
  if (pair.backup && !csonkolt.length && !cfg.corrupt && cfg.upload !== false && existsSync(gyokerAbs)) {
    await lehozasPhase(pair, state, token, gyokerAbs, felhoben)
  }
  const felmeno = await uploadPhase({ pair, cfg, state, token, base, gyoker, gyokerAbs, folderIds, csonkolt, utkozoIdk, driveUtak })
  return { csonkolt, brake: felmeno.brake, maradt: felmeno.maradt }
}

/** #1024: brings the cloud-side changes of a backed-up folder down (rules: drive-backup-pull.ts). */
async function lehozasPhase(pair: SyncPair, state: Record<string, SyncFileState>, token: TokenForras, gyokerAbs: string, felhoben: CloudEntry[]): Promise<void> {
  const rules = excludeRules(pair.exclude)
  const skipDirs = mentesKihagy(pair)
  const r = await pullCloudChanges(gyokerAbs, felhoben, state, {
    copyLabel: APP_LANG === 'en' ? 'from cloud' : 'felhőből',
    download: async (entry, dest) => {
      if (job) job.current = entry.rel
      const plan = driveDownloadPlan(entry.id, entry.mimeType || '', basename(entry.rel))
      await downloadTo(plan.url, token, dest)
    },
    trash: (abs) => {
      const rel = toLifeRel(abs)
      return !!rel && trashLife(rel).ok
    },
    // What the upload leaves out never comes down either; the saved versions of a work item are system-managed.
    excluded: (rel) => {
      const segs = rel.split('/')
      const dirs = segs.slice(0, -1).map((_, i) => segs.slice(0, i + 1).join('/'))
      return dirs.some((d) => skipDirs.has(d) || isExcludedDir(rules, d)) || isExcludedFile(rules, rel)
        || isVersionsLifePath(toLifeRel(join(gyokerAbs, rel)))
    },
  })
  if (job) { job.downloaded += r.downloaded; job.bytes += r.bytes }
  for (const n of r.notices) {
    gond({
      pair, phase: n.kind === 'failed' ? 'letöltés' : 'kihagyva', failed: n.kind === 'failed',
      localPath: join(gyokerAbs, n.rel), driveName: n.rel, driveId: n.driveId, reason: pullReason(n),
    })
  }
}

function pullReason(n: PullNotice): string {
  if (n.kind === 'conflict') return `mindkét helyen módosult – semmit nem írtam felül. A felhőbeli változat mellé került: „${n.detail}”. Ha eldöntötted, melyik kell, a felhőből lehozott példányt töröld vagy nevezd át, addig ezt a fájlt nem töltöm fel.`
  if (n.kind === 'renamed') return `a Drive-on átnevezték vagy áthelyezték (új helye ott: ${n.detail}) – a gépeden semmit nem mozgattam`
  if (n.kind === 'bad_name') return 'a Drive-beli név a gépen nem használható, ezért nem hoztam le'
  return `a felhőbeli változást nem tudtam lehozni: ${String(n.detail || '').slice(0, 160)}`
}

/** Amit a felmeno ag jelent vissza. */
interface FelmenoEredmeny {
  /** Nem `null`, ha a vészfék megallitotta a torleseket. */
  brake: { wouldDelete: number; tracked: number } | null
  /** Hany fajl var meg feltoltesre a futasonkenti koltsegveten TUL. */
  maradt: number
}

/**
 * Milyen surun irjuk ki a paros allapotat MENET KOZBEN.
 *
 * A beallitas-fajl nehany MB, percenkent egyszer kiirni elhanyagolhato -- egy
 * orakig futo mentesnel viszont ez a kulonbseg a "latom, hol tart" es a
 * "orakkal ezelotti szamot mutat" kozott.
 */
const KOZBEN_MENTES_MS = 60 * 1000

/**
 * A paros allapotanak kiirasa lemezre.
 *
 * KULON FUGGVENY, mert MENET KOZBEN is hivjuk, nem csak a paros vegen.
 *
 * MIERT. 2026-08-29-en a mentes-paros futasa tobb oras volt, es kozben egy
 * masik folyamat ujrainditotta a szolgaltatast. A feltoltott 1704 fajl fent
 * volt a Drive-on, de a NYILVANTARTASBA nem kerult be -- azt csak a paros
 * vegen irtuk volna ki, az a pillanat pedig soha nem jott el. Igy a kovetkezo
 * futas ugyanazt a 1704 fajlt kezdte elolrol, a felulet pedig egy orakkal
 * korabbi szamot mutatott ("meg 2922 fajl var"), mintha semmi nem tortent
 * volna. Ket kar egy okbol: elvegzett munka dobtuk el, es hamis szamot
 * mutattunk.
 *
 * Ugyanaz a szabaly, mint mindenhol: amit MAR tudunk, azt azonnal irjuk ki --
 * a leallitas ne vigyen el adatot.
 */
export function mentsdAParost(pair: SyncPair, cfg: SyncConfig): void {
  const live = loadSyncConfig()
  // Only this pair's records: `cfg` may have been read before another pair (or the phone-backup step, #1019) wrote
  // its own, and a merge of the whole map would put the older records back.
  if (cfg.state[pair.id]) live.state[pair.id] = cfg.state[pair.id]!
  live.pairs = live.pairs.map((p) => (p.id === pair.id
    ? { ...p, lastRunAt: pair.lastRunAt, lastResult: pair.lastResult, lastPending: pair.lastPending }
    : p))
  saveSyncConfig(live)
}

/**
 * A FELMENO ag: helyi uj/modositott fajl a Drive-ra, helyi torles a Kukaba.
 *
 * Kulon fuggveny, mert kulon a felelossege: a lefele menet legrosszabb esetben
 * felesleges letoltes, ez viszont IR a Drive-ra. Ami itt elromlik, az a
 * felhasznalo mentesen romlik el.
 */
async function uploadPhase(a: {
  pair: SyncPair
  cfg: SyncConfig
  state: Record<string, SyncFileState>
  token: TokenForras
  base: string
  gyoker: string
  gyokerAbs: string
  folderIds: Map<string, string>
  csonkolt: CsonkaOk[]
  /** Nevutkozes miatt kihagyott Drive-fajlok: ezekhez EGYALTALAN nem nyulunk. */
  utkozoIdk: Set<string>
  /** Mentes-parosnal: mi van MAR fent (Drive-beli ut -> fajlazonosito). */
  driveUtak: Map<string, string>
}): Promise<FelmenoEredmeny> {
  const { pair, cfg, state, token, base: baseDir, gyoker, gyokerAbs, folderIds, utkozoIdk } = a
  const semmi: FelmenoEredmeny = { brake: null, maradt: 0 }
  if (cfg.upload === false) return semmi
  // 0. FEK: olvashatatlan beallitas. Ilyenkor ures az allapot, vagyis MINDEN
  // helyi fajl "ujnak" latszik -- a felmeno ag az egesz depot felkuldene.
  if (cfg.corrupt) {
    job?.errors.push('a szinkron beállítás-fájlja sérült – a feltöltés és a törlés kimaradt')
    return semmi
  }

  // 1. FEK: csonka kepbol nem szabad felmenni. Ha a bejaras beleutkozott a
  // korlatba vagy egy mappat nem tudtunk kiolvasni, akkor nem ismerjuk a Drive
  // valodi tartalmat -- egy "ez fent nincs meg, kuldjuk fel" vagy "ez itt nincs
  // meg, toroljuk fent" dontes ilyenkor vaktaban szuletne.
  if (a.csonkolt.length) {
    gond({
      pair, phase: 'kihagyva', driveName: pairLabel(pair),
      reason: `a Drive bejárása hiányos maradt (${csonkoltSzoveg(a.csonkolt, MAX_FOLDERS, MAX_FILES)})`
        + ' – a feltöltés és a törlés ezúttal kimaradt',
    })
    return semmi
  }
  // 2. FEK: ha a helyi mappa nincs a helyen (lecsatolt lemez, atnevezett depo),
  // az NEM azt jelenti, hogy mindent toroltel.
  if (!existsSync(gyokerAbs)) {
    job?.errors.push(`${pairLabel(pair)}: a helyi mappa nem található – a feltöltés kimaradt`)
    return semmi
  }

  const { files: helyiek, csonkolt: helyiCsonkolt } = walkLocalFiles(gyokerAbs, MAX_LOCAL_FILES, mentesKihagy(pair), excludeRules(pair.backup ? pair.exclude : []))
  if (helyiCsonkolt) {
    gond({
      pair, phase: 'kihagyva', localPath: gyokerAbs, driveName: pairLabel(pair),
      reason: `túl sok helyi fájl (${MAX_LOCAL_FILES} fölött), a feltöltés és a törlés kimaradt`,
    })
    return semmi
  }
  // A helyi utak a paros gyokerehez kepest jonnek; az allapot a depo fiok-
  // mappajahoz kepest tarol. Egy nyelvre hozzuk oket.
  const teljesRel = (rel: string) => (gyoker ? join(gyoker, rel) : rel)
  const helyiSet = new Set(helyiek.map(teljesRel))
  // Ut -> Drive-azonosito, hogy egy helyi fajlrol eldonthessuk, ismerjuk-e.
  const utrolId = new Map<string, string>()
  // MENTES-PAROS: eloszor az, amit a Drive-on MOST lattunk. Ha a nyilvantartas
  // elveszett (megszakadt futas, ujra bekotott paros), enelkul minden fajl
  // "ujnak" latszana, es a mentes MASODPELDANYT gyartana az egeszbol.
  for (const [ut, id] of a.driveUtak) { if (!utkozoIdk.has(id)) utrolId.set(ut, id) }
  // A nyilvantartas pontosabb forras (o tudja a helyi idobelyeget is), ezert
  // felulirja a bejarasbol jott parositast.
  for (const [id, s] of Object.entries(state)) {
    // A nevutkozes egyik feleben sem lehetunk biztosak: melyik dokumentumhoz
    // tartozik a lemezen fekvo fajl? Amig a Boss at nem nevezi az egyiket,
    // egyikbe sem irunk -- egy rossz tipp IDEGEN dokumentumot irna felul.
    if (utkozoIdk.has(id)) continue
    utrolId.set(s.path, id)
  }

  /** A Drive-mappa, ahova egy helyi konyvtar tartalma valo. Ha nincs, letrehozzuk. */
  const ensureFolder = async (relDir: string): Promise<string> => {
    if (!relDir || relDir === '.' || relDir === gyoker) return pair.folderId
    const van = folderIds.get(relDir)
    if (van) return van
    const szuloId = await ensureFolder(dirname(relDir))
    const id = await createDriveFolder(basename(relDir), szuloId, token)
    folderIds.set(relDir, id)
    return id
  }

  // --- feltoltes: uj es modositott fajlok ---
  //
  // KOLTSEGVETES, NEM KORLAT: futasonkent `MAX_UPLOADS` fajl megy fel, a tobbi
  // a kovetkezo futasra marad (a `drive-mentes` kartya ejjel 3-kor magatol
  // indit). A `maradt` szamot a lista ES az Attekintes is kiirja: egy felig
  // felment mentes nem mutathat zold "rendben"-t.
  let feltoltve = 0
  let maradt = 0
  // KOZBENSO MENTES. `0`, hogy az ELSO feltoltes azonnal kiirja: onnantol a
  // felulet "eppen fut" allapotot mutat, nem egy korabbi futas szamait.
  let utoljaraMentve = 0
  const kozbenMentes = (): void => {
    if (Date.now() - utoljaraMentve < KOZBEN_MENTES_MS) return
    utoljaraMentve = Date.now()
    pair.lastRunAt = new Date().toISOString()
    // A mondat MEGMONDJA, hogy futas kozben keszult. Ha a futas felbeszakad,
    // ez a sor marad ott -- es akkor sem hazudik, hanem eppen azt mondja meg,
    // hogy megszakadt. A `lastPending`-hez NEM nyulunk: futas kozben nem
    // tudjuk, mennyi van hatra, es egy talalgatott szam rosszabb a reginel.
    pair.lastResult = `folyamatban: eddig ${feltoltve} fájl ment fel – ha ez a sor megmarad, a futás félbeszakadt`
    try {
      mentsdAParost(pair, cfg)
    } catch (e) {
      // A mentes IRASA nem allithatja meg magat a mentest.
      logger.warn(`[drive-sync] a kozbenso allapot kiirasa nem sikerult: ${String(e)}`)
    }
  }
  // #1024: a cloud copy waiting for the owner's decision never goes up, nor does the file it belongs to.
  const varakozoMasolatok = conflictCopies(state)
  for (const rel of helyiek) {
    const teljes = teljesRel(rel)
    if (pair.backup && varakozoMasolatok.has(teljes)) continue
    const abs = join(gyokerAbs, rel)
    let st: { mtimeMs: number; size: number }
    try { st = statSync(abs) } catch { continue }   // kozben eltunt
    const meglevoId = utrolId.get(teljes)
    const known = meglevoId ? state[meglevoId] : undefined
    // Fent toroltek, a tulajdonos meg nem kerte vissza: NEM toltjuk fel ujra.
    // (Enelkul minden futas visszatoltotte, amit fent kitorolt -- vegtelen kor.)
    if (known?.remoteDeleted) continue
    if (known?.conflict) continue
    // Google-natív fajl, amit a Drive NEM vesz vissza (Rajz, Apps Script):
    // ezeknel a helyi szerkesztes nem tud felmenni. Merve, nem feltetelezve:
    // egy PNG visszairasa a rajzra 400-zal all meg.
    if (known?.exported && !known.uploadMime) {
      if (localChanged({ ...known, exported: false }, st)) {
        if (job) job.skipped++
        gond({
          pair, phase: 'kihagyva',
          localPath: abs, driveName: basename(teljes), driveId: meglevoId || '',
          reason: 'ezt a Google nem veszi vissza (rajz/script), a helyi módosítás nem ment fel',
        })
      }
      continue
    }
    // MENTES-PAROS + fent levo, de NEM NYILVANTARTOTT peldany: rairunk. A gep
    // az igazsag, a Drive a masolat -- ha nem tudjuk, egyezik-e, akkor nem
    // egyezik. (Egy Drive-masolat parosnal ez forditva veszelyes lenne, ezert
    // all rajta a `pair.backup` feltetel.)
    const ismeretlenMasolat = pair.backup === true && !!meglevoId && !known
    if (meglevoId && !ismeretlenMasolat && !localChanged(known, st)) continue
    if (st.size > MAX_UPLOAD_BYTES) {
      if (job) job.skipped++
      gond({
        pair, phase: 'kihagyva',
        localPath: abs, driveName: basename(teljes), driveId: meglevoId || '',
        reason: `túl nagy a feltöltéshez (${Math.round(st.size / 1024 / 1024)} MB), kimaradt`,
      })
      continue
    }
    // A koltsegvetes CSAK a valodi feltolteseket szamolja: a valtozatlan
    // fajlok mar felette kiestek. Igy a kovetkezo futas ott folytatja, ahol ez
    // abbahagyta -- nem az elejerol probalkozik ujra.
    if (feltoltve >= MAX_UPLOADS) { maradt++; continue }
    if (job) job.current = teljes
    try {
      if (meglevoId) {
        // `...known`: az `exported`/`uploadMime` jelzest MEG KELL TARTANI. Ha
        // elveszne, a kovetkezo futas ugy nezne a Doc-ra, mint egy kozonseges
        // fajlra -- a meret-osszehasonlitas miatt minden alkalommal ujra
        // lehozna, es octet-streamkent kuldene vissza (vagyis Word-fajlt
        // csinalna a Doc-bol).
        const modifiedTime = await updateDriveFile(meglevoId, abs, token, known?.uploadMime)
        state[meglevoId] = { ...known, path: teljes, modifiedTime, size: st.size, localMtimeMs: st.mtimeMs }
      } else {
        const parentId = await ensureFolder(dirname(teljes))
        const { id, modifiedTime } = await uploadNewFile(basename(teljes), parentId, abs, token)
        state[id] = { path: teljes, modifiedTime, size: st.size, localMtimeMs: st.mtimeMs }
        utrolId.set(teljes, id)
      }
      feltoltve++
      if (job) { job.uploaded++; job.bytes += st.size }
      // A frissen felkerult fajl MAR benne van a `state`-ben: innentol egy
      // megszakadt futas sem kuldi fel megegyszer.
      kozbenMentes()
    } catch (err: any) {
      const indok = String(err?.message || err).slice(0, 200)
      gond({
        pair, phase: 'feltöltés', failed: true,
        localPath: abs, driveName: basename(teljes), driveId: meglevoId || '',
        reason: indok,
      })
      // "Megtelt a Drive" -- de MENNYIRE? A szam nelkuli allitast joggal nem
      // hiszi el senki (Boss, 2026-09-22: "mellesleg van hely rajtuk. mi az
      // hogy nincs hely?"). A Google EBBEN a pillanatban meg tudja mondani,
      // ezert itt kerdezzuk meg -- futasonkent es fiokonkent egyszer --, es a
      // kepernyo mar egy mert szambol beszel, nem sejtesbol.
      if (driveErrorKind(indok) === 'quota') await merdAKvotat(pair.account, token)
    }
  }

  // --- torles: ami a gepen mar nincs meg, az fent a Kukaba ---
  //
  // A `maradt` NEM akadaly itt: a helyi kep TELJES (a bejaras nem csonkolt),
  // csak a feltoltes fert bele a koltsegvetesbe. Amirol tudjuk, hogy a gepen
  // mar nincs meg, arrol ettol meg tudjuk.
  if (cfg.deleteUp === false) {
    // Kikapcsolt torles-atvitel: a sorbol is kikerulnek a felmeno tetelek --
    // egy kikapcsolt funkciohoz ne lehessen igent mondani.
    syncQueueForPair(pair.id, 'up', [])
    return { brake: null, maradt }
  }
  // A torles a Google-natív fajlokra IS vonatkozik -- ott nincs "bajtok
  // egyezese" kerdes, csak annyi: a gepen mar nincs meg. A Rajz/Script is
  // ideszamit, noha a TARTALMUK nem tud felmenni: a torles nem konvertalas.
  // A kihagyott (#350) fajl NEM LATOTT, nem torolt: ha egy kesobb felvett
  // kihagyas mar felment fajlt fed, az fent marad, es nem kerul a torlendok koze.
  const kihagyas = excludeRules(pair.backup ? pair.exclude : [])
  const parosRel = (p: string) => (gyoker && p.startsWith(gyoker + '/') ? p.slice(gyoker.length + 1) : p)
  const atkoltozott = loadMigrated()
  const torlendok = Object.entries(state).filter(([id, s]) => !utkozoIdk.has(id) && !helyiSet.has(s.path))
    .filter(([, s]) => !isMigratedPath(toLifeRel(join(baseDir, s.path)), atkoltozott))
    .filter(([, s]) => !isExcludedFile(kihagyas, parosRel(s.path)))
  const tracked = Object.keys(state).length
  // 3. FEK: tomeges torles megallitasa. Par fajl torlese hetkoznapi, a
  // nyilvantartas nagy hanyada viszont majdnem biztosan hiba (rossz mappa,
  // felcsatolasi baj, hiba ebben a kodban) -- olyankor a megerosito sorba sem
  // kerul semmi: egy lecsatolt lemez ne arasszon el ezer kerdessel.
  if (shouldBrakeDeletions(torlendok.length, tracked)) {
    if (job) job.deleteBrake = { wouldDelete: torlendok.length, tracked }
    job?.errors.push(
      `VÉSZFÉK: ${torlendok.length} fájl tűnt el a gépedről (a ${tracked}-ból) – ` +
      'ennyit nem törlök a Drive-on magamtól. Nézd meg, hogy a raktár a helyén van-e.',
    )
    return { brake: { wouldDelete: torlendok.length, tracked }, maradt }
  }
  // TETELENKENTI MEGEROSITES (#301): innen SEMMI nem torlodik magatol. A
  // torlendo fajlok a megerosito sorba kerulnek, es a felhasznalo tetelenkent
  // mond ra igent (-> Drive-Kuka) vagy nemet (-> marad).
  const sor = syncQueueForPair(pair.id, 'up', torlendok.map(([id, s]) => ({
    pairLabel: pairLabel(pair), account: pair.account, driveId: id,
    relPath: s.path, localPath: join(a.base, s.path), size: s.size,
  })))
  if (job) job.pendingDeletes = (job.pendingDeletes || 0) + sor.total
  return { brake: null, maradt }
}

/**
 * Ahogy a paros a kepernyon megjelenik.
 *
 * Ures nev = a TELJES Drive; ilyenkor nincs mappanev, amit kiirhatnank, es egy
 * ures allapotsor ("epp ezen dolgozom: ") ijeszto. Ezert van sajat szovege.
 */
export function pairLabel(pair: { name?: string; backup?: true; collect?: true; account?: string; localPath?: string }): string {
  // MENTES-PAROSNAL a HELYI ag a beszedes fel. A Drive-oldal neve ("Korpás
  // László - Projektek") a mi sajat gyartmanyunk: a Boss nem azt keresi.
  if (pair.collect) return `Drive · ${pair.account} → Tárolók (gyűjtés)`
  if (pair.backup) return `${pair.localPath || 'a teljes raktár'} → mentés a Drive-ra`
  return pair.name || 'a teljes Drive'
}

/**
 * Egy elhasalt mentés-páros hibáját KÉT részre bontja.
 *
 * A nyers hiba gyakran egy Python Traceback a `google-auth.py` stderr-jéből
 * (2026-09-17, valós eset: a canadalackor páros `lastResult`-jában egy
 * "Traceback (most recent call last): ... urllib/request.py ..." állt, magyar
 * mondat helyett). A `lastResult` az, amit a felhasználó a felületen ELŐL lát,
 * ezért oda EMBERI mondat kell (fresh-install-usable / user-is-not-a-programmer
 * szabály); a nyers részlet a Hibák dobozba megy, ahol a technikai leírásnak
 * helye van.
 *
 * `uzenet`: mindig ugyanaz a rövid magyar mondat, gépi szöveg nélkül.
 * `reszlet`: a nyers hibaszöveg (Error.message vagy maga az érték), a Hibák
 *   doboznak megőrizve, 300 karakterre vágva.
 */
export function sanitizeParosHiba(err: unknown): { uzenet: string; reszlet: string } {
  const reszlet = String((err as { message?: unknown } | null)?.message ?? err ?? '')
    .trim()
    .slice(0, 300)
  return {
    uzenet: 'a mentés elakadt egy hibán – a részletet a Hibák dobozban látod',
    reszlet,
  }
}

async function runSync(pairs: SyncPair[]): Promise<void> {
  const cfg = loadSyncConfig()
  for (const pair of pairs) {
    if (job) job.pair = pairLabel(pair)
    // A futas hiba-szamlaloja KOZOS a parosok kozott, ezert a paros sajat
    // hibait a kulonbsegbol olvassuk ki -- kulonben az elso paros hibai
    // ravetulnenek a tobbire.
    const hibaElotte = job?.failed || 0
    if (pair.collect) {
      try { await runCollect(pair, false) } catch (err: any) {
        const { uzenet, reszlet } = sanitizeParosHiba(err)
        pair.lastResult = uzenet
        gond({ pair, phase: 'mappa', failed: true, driveName: pairLabel(pair), reason: `a gyűjtés elhasalt: ${reszlet}` })
      }
      continue
    }
    try {
      const { csonkolt, brake, maradt } = await syncPair(pair, cfg)
      const hibas = (job?.failed || 0) - hibaElotte
      if (job && csonkolt.length) job.partial = (job.partial || 0) + 1
      if (job && maradt) job.remaining = (job.remaining || 0) + maradt
      // Csonka mentesre NEM irhatunk "rendben"-t: a listaban ez az egy szo
      // mondja meg, megbizhat-e benne. A hatarok a naplo-dobozban is ott
      // vannak, de oda csak az nez, aki eppen figyeli a futast.
      //
      // A vészfék ugyanigy: ha megallitotta a torleseket, akkor a Drive ES a
      // gep NEM egyezik. Ezt kimondani fontosabb, mint a szep zold "rendben".
      // A fek EZ a paros feke (a `syncPair` adja vissza), nem a futase: kulonben
      // az elso paros vészféke ravetulne a tobbire is, ami hazugsag lenne.
      //
      // A "reszleges" MOST MAR MEGMONDJA, MIERT. A regi valtozat mindig a felso
      // hatarra fogta -- a lackor2-nel ez merhetoen HAMIS volt (73 mappa / 3179
      // fajl all a Drive-jan, az akkori korlat 500 / 5000 volt), a valodi ok egy
      // ki nem olvashato mappa. A rossz ok rossz teendot sugall: a Boss a hatart
      // emelte volna, kozben egy jogosultsagi/halozati baj allt mogotte.
      //
      // A "folyamatban" NEM hiba, es szandekosan NEM a `részleges` szoval
      // kezdodik: abbol az onellenorzes PIROS sort csinal (csonka masolat), ez
      // viszont egy rendben zajlo, tobb ejszakas elso feltoltes. Sajat, sarga
      // sora van (`drive_sync_incomplete`). Zold "rendben" viszont nem lehet:
      // amig var fajl, a mentes NINCS kesz.
      //
      // AZ ELBUKOTT FAJLOK IS "NEM RENDBEN". 2026-08-29-en a mentes 252 fajlt
      // toltott fel es 8926-ot elrontott (lejart token), a paros mégis
      // "rendben"-t irt ki, mert a lanc csak a VARAKOZO fajlokat nezte -- azok
      // pedig elfogytak: minden fajlra sor kerult, csak epp elbukott. Egy zold
      // "rendben" egy ures mentes folott a legrosszabb fajta csend.
      // A hibak HANGOSABBAK a "folyamatban"-nal: az utobbi rendben zajlo elso
      // feltoltes, ez viszont teendo.
      pair.lastResult = brake
        ? `vészfék: ${brake.wouldDelete} fájl hiányzik a gépedről, ezért fent semmit nem töröltem`
        : csonkolt.length
          ? `részleges: ${csonkoltSzoveg(csonkolt, MAX_FOLDERS, MAX_FILES)} – a többi kimaradt`
          : hibas
            ? `${hibas} fájl nem ment fel – a Hibák dobozban látod, melyik miért`
            : maradt
              ? `folyamatban: még ${maradt} fájl vár feltöltésre – a következő futás onnan folytatja`
              : 'rendben'
      pair.lastPending = maradt
    } catch (err: any) {
      const { uzenet, reszlet } = sanitizeParosHiba(err)
      pair.lastResult = uzenet
      gond({
        pair, phase: 'mappa', failed: true,
        driveName: pairLabel(pair),
        reason: `az egész páros elhasalt: ${reszlet}`,
      })
    }
    pair.lastRunAt = new Date().toISOString()
    // Parosonkent mentunk, nem a vegen -- es a feltoltes kozben is (lasd
    // `kozbenMentes`): egy megszakadt futas utan sem kezdjuk elolrol azt, ami
    // mar lement vagy felment.
    mentsdAParost(pair, cfg)
  }
  if (job) {
    job.running = false
    job.current = ''
    job.finishedAt = new Date().toISOString()
  }
  logger.info({ downloaded: job?.downloaded, failed: job?.failed }, '[drive-sync] futas kesz')
}

/* ============ RESTORE FROM THE CLOUD (#513) ===============================
 *
 * The owner, 2026-10-08: "ha a marveent ujratelepitem valahol, akkor a felhobol
 * le tudjon hozni mindent. helyreallitani az eletfat. legalabbis azt ami le volt
 * szinkronizalva."
 *
 * The Life tree is the one copy; the Drive holds its BACKUP ("Marveen mentés/
 * <branch>"). A restore walks one backup folder and brings down what is MISSING
 * on this machine, to the same place it went up from. Rules:
 *   * never overwrite: a file already on disk stays as it is (the machine wins,
 *     same as in the backup run);
 *   * names come down raw (the backup sent them up raw). A name that cannot be
 *     a single path component here is skipped and named, never renamed: a
 *     renamed copy would go back up as a second file on the next backup run;
 *   * Google-native files (Docs/Sheets) are skipped: the backup never uploads
 *     them, so they are not part of the Life tree;
 *   * every restored file is written into the pair's state with its Drive id,
 *     so the next backup run sees it as "already up there, unchanged".
 */

/** One Drive entry as the restore walk needs it. */
export interface RestoreEntry { id: string; name: string; mimeType?: string; size?: string | number; modifiedTime?: string; md5Checksum?: string; appProperties?: Record<string, string> | null }

export interface RestoreResult {
  /** Files missing here that came down (or, in a preview, would come down). */
  downloaded: number
  /** Files already on disk: left alone. */
  present: number
  bytes: number
  skipped: Array<{ path: string; reason: string }>
  failed: Array<{ path: string; reason: string }>
  /** The walk stopped early (a limit or an unreadable folder): not all came down. */
  partial: string[]
  /** Drive id -> state row for every file this restore wrote. */
  state: Record<string, SyncFileState>
  /** #971: files whose Drive copy changed after the first download; each came down as a NEW file with the date in its name. */
  versions: number
}

/**
 * #971: the name a changed Drive file gets when it comes down again: the date of its Drive change in the name, the
 * original never touched ("sms.xml" -> "sms (2026-11-20).xml"; a second change the same day adds the time).
 * `exists` says which names are taken; null = both candidate names are taken (that version is already here).
 */
export function datedVersionName(name: string, modifiedTime: string | undefined, exists: (n: string) => boolean): string | null {
  const iso = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})/.exec(String(modifiedTime || ''))
  const day = iso ? iso[1] : new Date().toISOString().slice(0, 10)
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  const a = `${stem} (${day})${ext}`
  if (!exists(a)) return a
  const b = iso ? `${stem} (${day} ${iso[2]}-${iso[3]})${ext}` : null
  return b && !exists(b) ? b : null
}

/** Can this Drive name be ONE path component on this machine, unchanged? */
export function restoreNameOk(name: string): boolean {
  const n = String(name || '')
  if (!n || n === '.' || n === '..') return false
  if (/[\\/\u0000-\u001f\u007f]/.test(n)) return false
  return true
}

/**
 * The walk itself, without the network: `list` and `download` are passed in,
 * so it is tested with a fake Drive and a temp folder.
 */
export async function restoreWalk(a: {
  rootId: string
  base: string
  list: (folderId: string) => Promise<RestoreEntry[]>
  download: (f: RestoreEntry, dest: string) => Promise<number>
  /** #957: a reason string skips this entry and names why; '' = do not skip. */
  skip?: (f: RestoreEntry, rel: string, isFolder: boolean) => string
  /** #971: true = this file is already here, but its Drive copy changed since (the phone overwrote it): bring the new one down as a dated copy. */
  changed?: (f: RestoreEntry, rel: string) => boolean
  /** #1027: judged on the written file; a reason string removes it again (our own fresh copy) and names why. */
  dropAfterDownload?: (f: RestoreEntry, dest: string) => string
  dryRun: boolean
  maxFolders?: number
  maxFiles?: number
  onProgress?: (r: RestoreResult, current: string) => void
}): Promise<RestoreResult> {
  const r: RestoreResult = { downloaded: 0, present: 0, bytes: 0, skipped: [], failed: [], partial: [], state: {}, versions: 0 }
  const maxFolders = a.maxFolders ?? MAX_FOLDERS
  const maxFiles = a.maxFiles ?? MAX_FILES
  const baseAbs = resolve(a.base)
  const queue: Array<{ id: string; rel: string }> = [{ id: a.rootId, rel: '' }]
  let folders = 0
  let files = 0
  while (queue.length) {
    const cur = queue.shift()!
    if (++folders > maxFolders) { r.partial.push(`mappa-korlát (${maxFolders})`); break }
    let entries: RestoreEntry[]
    try {
      entries = await a.list(cur.id)
    } catch (err: any) {
      r.partial.push(`${cur.rel || '/'}: ${String(err?.message || err).slice(0, 160)}`)
      continue
    }
    for (const f of entries) {
      const rel = cur.rel ? `${cur.rel}/${f.name}` : String(f.name || '')
      if (!restoreNameOk(f.name)) {
        r.skipped.push({ path: rel, reason: 'a név itt nem lehet fájlnév (perjel vagy vezérlőkarakter) – kézzel töltsd le' })
        continue
      }
      const isFolder = f.mimeType === 'application/vnd.google-apps.folder'
      const why = a.skip ? a.skip(f, rel, isFolder) : ''
      if (why) {
        // Already in the Life tree is "present", not a problem; anything else is named.
        if (why === 'in-life') r.present++
        else r.skipped.push({ path: rel, reason: why })
        continue
      }
      if (isFolder) {
        queue.push({ id: f.id, rel })
        continue
      }
      if (++files > maxFiles) { r.partial.push(`fájl-korlát (${maxFiles})`); return r }
      if (String(f.mimeType || '').startsWith('application/vnd.google-apps.')) {
        r.skipped.push({ path: rel, reason: 'Google-dokumentum, nem a mentés része – a Drive-on nyisd meg' })
        continue
      }
      let dest = resolve(baseAbs, rel)
      let outRel = rel
      // Belt and braces: the name check already rules out `..`, this rules
      // out anything else that would land outside the branch.
      if (dest !== baseAbs && !dest.startsWith(baseAbs + sep)) {
        r.skipped.push({ path: rel, reason: 'kivezetne a mappából' })
        continue
      }
      let isVersion = false
      if (existsSync(dest)) {
        if (!(a.changed && a.changed(f, rel))) { r.present++; continue }
        // #971: the phone overwrote its backup on the Drive: keep the old file, bring the new state down under a dated name.
        const dir = dirname(dest)
        const dated = datedVersionName(f.name, f.modifiedTime, (n) => existsSync(join(dir, n)))
        if (!dated) { r.present++; continue }
        dest = join(dir, dated)
        outRel = dirname(rel) === '.' ? dated : `${dirname(rel)}/${dated}`
        isVersion = true
      }
      const size = Number(f.size || 0)
      if (a.dryRun) {
        r.downloaded++
        if (isVersion) r.versions++
        r.bytes += size
        a.onProgress?.(r, rel)
        continue
      }
      try {
        mkdirSync(dirname(dest), { recursive: true })
        // A symlinked folder inside the branch must not carry the file out.
        const realDir = realpathSync(dirname(dest))
        const realBase = realpathSync(baseAbs)
        if (realDir !== realBase && !realDir.startsWith(realBase + sep)) {
          r.skipped.push({ path: rel, reason: 'a mappa egy hivatkozáson át kivezet – kimaradt' })
          continue
        }
        a.onProgress?.(r, rel)
        const got = await a.download(f, dest)
        // The Drive date comes back as the file date: the restored tree looks
        // like the one that went up, not like "everything changed today".
        const mt = f.modifiedTime ? new Date(f.modifiedTime) : null
        if (mt && !Number.isNaN(mt.getTime())) { try { utimesSync(dest, mt, mt) } catch { /* the date is a nicety */ } }
        const st = statSync(dest)
        // #971: a copy whose size differs from the Drive's is not a copy: it is removed again and reported, never kept as "verified".
        if (f.size !== undefined && f.size !== '' && Number(f.size) !== st.size) {
          try { unlinkSync(dest) } catch { /* nothing more to do */ }
          r.failed.push({ path: rel, reason: `a letöltött méret (${st.size}) nem egyezik a Drive-on lévővel (${Number(f.size)}), a másolat törölve` })
          continue
        }
        const drop = a.dropAfterDownload ? a.dropAfterDownload(f, dest) : ''
        if (drop) {
          unlinkSync(dest)
          r.skipped.push({ path: rel, reason: drop })
          continue
        }
        r.state[f.id] = { path: outRel, modifiedTime: f.modifiedTime || '', size: st.size, localMtimeMs: st.mtimeMs }
        r.downloaded++
        if (isVersion) r.versions++
        r.bytes += got
      } catch (err: any) {
        r.failed.push({ path: rel, reason: String(err?.message || err).slice(0, 200) })
      }
    }
  }
  return r
}

/** One sentence for the pair line after a restore. */
export function restoreSummary(r: RestoreResult, dryRun: boolean): string {
  const parts = [dryRun
    ? `helyreállítás előnézete: ${r.downloaded} fájl jönne le, ${r.present} már megvan`
    : `helyreállítva: ${r.downloaded} fájl lejött, ${r.present} már megvolt`]
  if (r.versions) parts.push(`${r.versions} megváltozott fájl új, dátumozott változatként`)
  if (r.skipped.length) parts.push(`${r.skipped.length} kimaradt`)
  if (r.failed.length) parts.push(`${r.failed.length} nem sikerült`)
  if (r.partial.length) parts.push(`részleges: ${r.partial.join('; ')}`)
  return parts.join(', ')
}

/** #1027: every folder identity the registries know, with the folder it is on. */
function knownFolderIds(): KnownFolderId[] {
  const out: KnownFolderId[] = []
  for (const r of listLifeFolderIds()) {
    const dir = resolveLifePath(r.rel)
    if (dir) out.push({ id: r.id, dir })
  }
  try {
    const rows = getDb().prepare('SELECT w.id AS id, w.path AS path, p.folder_path AS folder FROM work_folder_ids w JOIN projects p ON p.id = w.project_id').all() as { id: string; path: string; folder: string | null }[]
    for (const r of rows) {
      const dir = r.folder ? resolveLifePath(`${r.folder}/${r.path}`) : null
      if (dir) out.push({ id: r.id, dir })
    }
  } catch { /* no work folder table yet: nothing registered there */ }
  return out
}

async function runRestore(pair: SyncPair, dryRun: boolean): Promise<void> {
  const hely = pairLocalDir(pair)
  if (!hely) throw new Error(`a cél nincs meg a raktárban: ${pair.localPath || 'a raktár gyökere'}`)
  const token = tokenSzolgaltato(pair.account)
  await token()
  if (!dryRun) mkdirSync(hely.base, { recursive: true })
  const ismert = dryRun ? [] : knownFolderIds()
  const r = await restoreWalk({
    rootId: pair.folderId,
    base: hely.base,
    dryRun,
    list: (id) => listFolder(id, token),
    download: (f, dest) => downloadTo(`${DRIVE_FILES_URL}/${encodeURIComponent(f.id)}?alt=media`, token, dest),
    dropAfterDownload: (_f, dest) => (isTakenMarker(dest, ismert)
      ? 'ez a mappaazonosító már egy másik, meglévő mappán él, ezért a másolat nem kapja meg' : ''),
    onProgress: (x, current) => {
      if (!job) return
      job.downloaded = x.downloaded
      job.bytes = x.bytes
      job.upToDate = x.present
      job.current = current
    },
  })
  for (const s of r.skipped) {
    gond({ pair, phase: 'kihagyva', localPath: join(hely.base, s.path), driveName: s.path, reason: `helyreállítás: ${s.reason}` })
  }
  for (const f of r.failed) {
    gond({ pair, phase: 'letöltés', failed: true, localPath: join(hely.base, f.path), driveName: f.path, reason: `helyreállítás: ${f.reason}` })
  }
  if (job) {
    job.downloaded = r.downloaded
    job.bytes = r.bytes
    job.upToDate = r.present
    job.skipped = r.skipped.length
    if (r.partial.length) job.partial = 1
  }
  pair.lastRunAt = new Date().toISOString()
  pair.lastResult = restoreSummary(r, dryRun)
  // A preview writes nothing: not the files, not the state, not the pair line.
  if (dryRun) return
  const cfg = loadSyncConfig()
  cfg.state[pair.id] = { ...(cfg.state[pair.id] || {}), ...r.state }
  mentsdAParost(pair, cfg)
}

/**
 * #957: what a collect pair leaves alone. Our own backup folder on the Drive (the cloud copy of
 * the Life tree -- pulling it down would copy the Life tree onto itself) and any file whose
 * content is already in the Life tree outside this storage folder.
 */
export function collectSkip(
  ownRel: string,
  matchOf: (f: RestoreEntry) => CloudMatch | undefined,
  state: Record<string, SyncFileState> = {},
) {
  const changed = collectChanged(state)
  return (f: RestoreEntry, rel: string, isFolder: boolean): string => {
    // #1019: moved into the phone-backup folder and unchanged on the Drive since: it is in the Life tree.
    if (!isFolder && state[f.id]?.moved && !changed(f)) return 'in-life'
    if (isFolder) {
      // Only the folders Marvin itself made for the Life-tree backup (marked, or the fixed name).
      // The plural "Marveen mentések" is NOT skipped as a folder: other apps (SMS Backup & Restore)
      // keep their files there too -- only Marvin's own .mbk files inside it are left alone.
      if (isOwnBackupFolder(rel, f.name, f.appProperties, backupRootNames())) {
        return 'Marvin saját mentése a Drive-on, ezt nem hozzuk le (a gépen megvan az eredeti)'
      }
      return ''
    }
    if (/^marveen-backup-.*\.mbk$/i.test(f.name)) return 'Marvin saját biztonsági mentése, ezt nem hozzuk le (a gépen megvan)'
    if (String(f.mimeType || '').startsWith('application/vnd.google-apps.')) return ''
    if (!f.md5Checksum || !f.size) return ''
    return lifeCopyOutside(matchOf(f), ownRel) ? 'in-life' : ''
  }
}

/**
 * #971 (Boss TG 7392/7401, answer B): the phone stays in overwrite mode, so a changed backup keeps its Drive name. The
 * change is seen from the Drive's own modified time and size against what this pair recorded when it last brought that
 * file down. A file the pair never recorded (it was already on disk before this) counts as unchanged: nothing is guessed.
 */
export function collectChanged(state: Record<string, SyncFileState>): (f: RestoreEntry) => boolean {
  return (f) => {
    const seen = state[f.id]
    if (!seen) return false
    if (f.size !== undefined && f.size !== '' && Number(f.size) !== Number(seen.size)) return true
    return !!f.modifiedTime && !!seen.modifiedTime && f.modifiedTime !== seen.modifiedTime
  }
}

/**
 * #971: which collected Drive files may leave the Drive. ONLY a file whose Life-tree copy is on disk with exactly the
 * size the Drive reported (the state row) counts; a missing or differently sized copy stays up and is named.
 */
export function planVerifiedTrash(
  state: Record<string, SyncFileState>,
  localSize: (rel: string) => number | null,
  movedSize: (name: string) => number | null = () => null,
): { ok: Array<{ driveId: string; path: string }>; kept: Array<{ path: string; reason: string }> } {
  const ok: Array<{ driveId: string; path: string }> = []
  const kept: Array<{ path: string; reason: string }> = []
  for (const [driveId, row] of Object.entries(state)) {
    if (!row || typeof row.path !== 'string' || !row.path) continue
    if (row.moved && !row.movedTo) {
      kept.push({ path: row.path, reason: 'újabb telefonos mentés váltotta le, a gépen ez a változat már nincs meg' })
      continue
    }
    // #1019: a moved copy is verified where it is now.
    const got = row.moved ? movedSize(row.movedTo!) : localSize(row.path)
    if (got === null) kept.push({ path: row.path, reason: 'nincs meg a gépen' })
    else if (got !== Number(row.size)) kept.push({ path: row.path, reason: `a gépen lévő méret (${got}) nem egyezik (${Number(row.size)})` })
    else ok.push({ driveId, path: row.path })
  }
  return { ok, kept }
}

/**
 * #971 fix: a Drive file may go to the Trash only while the Drive STILL holds exactly the state this pair brought down.
 * If the phone overwrote it after the last collect, the newer version has no Life-tree copy yet. `live` is the Drive's
 * own answer (size, modifiedTime, trashed); missing data = not verified = false (nothing guessed).
 */
export function driveStillMatchesState(
  row: SyncFileState,
  live: { size?: string | number; modifiedTime?: string; trashed?: boolean } | null,
): boolean {
  if (!live || live.trashed) return false
  if (live.size === undefined || live.size === '' || !live.modifiedTime) return false
  return Number(live.size) === Number(row.size) && (!row.modifiedTime || live.modifiedTime === row.modifiedTime)
}

async function runCollect(pair: SyncPair, dryRun: boolean): Promise<void> {
  const hely = pairLocalDir(pair)
  if (!hely) throw new Error('nincs raktár beállítva')
  const token = tokenSzolgaltato(pair.account)
  await token()
  if (!dryRun) mkdirSync(hely.base, { recursive: true })
  const ownRel = toLifeRel(hely.base)
  const before = loadSyncConfig().state[pair.id] || {}
  const r = await restoreWalk({
    rootId: pair.folderId,
    base: hely.base,
    dryRun,
    // Never a hidden limit: the walk stops only at the module's own folder/file caps and says so.
    list: (id) => listFolder(id, token),
    download: (f, dest) => downloadTo(`${DRIVE_FILES_URL}/${encodeURIComponent(f.id)}?alt=media`, token, dest),
    skip: collectSkip(ownRel, (f) => matchCloudFiles([{ name: f.name, size: Number(f.size), md5: f.md5Checksum }])[0], before),
    changed: collectChanged(before),
    onProgress: (x, current) => {
      if (!job) return
      job.downloaded = x.downloaded
      job.bytes = x.bytes
      job.upToDate = x.present
      job.current = current
    },
  })
  for (const s of r.skipped) {
    gond({ pair, phase: 'kihagyva', localPath: join(hely.base, s.path), driveName: s.path, reason: `gyűjtés: ${s.reason}` })
  }
  for (const f of r.failed) {
    gond({ pair, phase: 'letöltés', failed: true, localPath: join(hely.base, f.path), driveName: f.path, reason: `gyűjtés: ${f.reason}` })
  }
  if (job) {
    job.downloaded = r.downloaded
    job.bytes = r.bytes
    job.upToDate = r.present
    job.skipped = r.skipped.length
    job.failed = r.failed.length
    if (r.partial.length) job.partial = 1
  }
  if (dryRun) return
  pair.lastRunAt = new Date().toISOString()
  pair.lastResult = restoreSummary(r, false).replace('helyreállítva', 'összegyűjtve')
  const cfg = loadSyncConfig()
  cfg.state[pair.id] = { ...(cfg.state[pair.id] || {}), ...r.state }
  mentsdAParost(pair, cfg)
  const phone = loadSyncConfig().pairs.find((p) => p.id === pair.id)?.phone
  // A failed download may be the newer half of a backup: rotating now could pair the wrong files, the next run does it.
  if (!phone?.enabled || r.failed.length) return
  const done = await applyPhoneBackup(pair.id, hely.base, phone, false)
  for (const p of done.problems) {
    gond({ pair, phase: 'mappa', failed: true, driveName: p.name, reason: phoneProblemText('hu', p) })
  }
  if (job && done.problems.length) job.failed += done.problems.length
  pair.lastResult = `${pair.lastResult}, ${phoneSummary(done)}`
  mentsdAParost(pair, loadSyncConfig())
}

let phoneBusy = false

/** One rotation of a collect pair's phone backup; the pair's settings and download records follow every change. */
async function applyPhoneBackup(pairId: string, storageAbs: string, phone: PhoneBackupConfig, dryRun: boolean): Promise<PhoneResult> {
  const targetAbs = resolveLifePath(phone.folder)
  if (!targetAbs) throw new Error('a telefonos mentés mappája nem érhető el az Életfában')
  const save = (written: Record<string, PhoneSlot>): void => {
    const cfg = loadSyncConfig()
    const p = cfg.pairs.find((x) => x.id === pairId)
    if (!p?.phone || cfg.corrupt) return
    p.phone.written = written
    saveSyncConfig(cfg)
  }
  const { result, written } = await runPhoneBackup({ storageAbs, targetAbs, cfg: phone, dryRun, save })
  if (!dryRun) {
    save(written)
    const cfg = loadSyncConfig()
    if (!cfg.corrupt) {
      markMovedRows(cfg.state[pairId] || {}, result)
      saveSyncConfig(cfg)
    }
  }
  return result
}

export function phoneProblemText(lang: 'hu' | 'en', p: { code: string; name: string; detail: string }): string {
  if (p.code === 'foreign') return L(lang as any,
    `${p.name}: a célmappában már van „${p.detail}”, amit nem ez a funkció tett oda (vagy kézzel módosult). Nem nyúltam semmihez: nevezd át vagy helyezd el máshová, aztán indítsd újra.`,
    `${p.name}: the target folder already holds "${p.detail}", which this feature did not put there (or it was changed by hand). Nothing was touched: rename or move it, then run again.`)
  if (p.code === 'two_folders') return L(lang as any,
    `${p.name}: a tárolóban több mappában is van ilyen fájl (${p.detail}), nem tudom, melyik a telefon mentése. Nem nyúltam semmihez.`,
    `${p.name}: such files sit in more than one storage folder (${p.detail}), so it is unclear which is the phone backup. Nothing was touched.`)
  if (p.code === 'older') return L(lang as any,
    `${p.name}: ${p.detail} régebbi a megtartott két változatnál, ezért a tárolóban hagytam.`,
    `${p.name}: ${p.detail} is older than both kept versions, so it stays in the storage folder.`)
  return L(lang as any, `${p.name}: nem sikerült (${p.detail}).`, `${p.name}: failed (${p.detail}).`)
}

export function phoneSummary(r: PhoneResult): string {
  return `telefonos mentés: ${r.stored.length} új változat a mappába, ${r.removed.length} tároló-példány elrendezve, ${r.dropped.length} legrégebbi törölve`
}

/**
 * Egy torles-megerosito tetel eldontese (#301).
 *
 * `approve: false` (NEM): semmihez nem nyulunk, a tetel kikerul, es a
 * kovetkezo futas sem kerdezi ujra, amig a helyzet fennall.
 *
 * `approve: true` (IGEN) csak `up` tetelre ervenyes, es ez sem vegleges
 * torles: a Drive-peldany a Drive KUKAJABA megy. `down` tetelre elutasitas
 * (#1024): a Drive-on torolt fajl helyi peldanya mindig megmarad.
 *
 * Minden igen elott UJRA megnezzuk, hogy a helyzet fennall-e: ha a fajl kozben
 * visszakerult a gepre, nem torlunk semmit.
 * Futo szinkron kozben nem dontunk -- a futas a sajat nyilvantartasat irja,
 * es a ketto felulirna egymast.
 */
export async function decideDeletion(id: string, approve: boolean, reupload = false): Promise<{ status: number; body: any }> {
  const item = getQueueItem(id)
  if (!item) return { status: 404, body: { error: 'not_found', code: 'not_found' } }
  if (job?.running) return { status: 409, body: { error: 'running', code: 'running' } }
  if (reupload) return reuploadItems([item])
  if (!approve) {
    removeQueueItem(id, true)
    return { status: 200, body: { ok: true, done: 'kept' } }
  }
  // #1024 (owner, 2026-11-29): a deletion on the Drive never removes the local
  // copy. Such an item can only be kept (or, from a backup, uploaded again).
  if (item.direction === 'down') {
    return { status: 400, body: { error: 'local_delete_removed', code: 'local_delete_removed' } }
  }
  const cfg = loadSyncConfig()
  if (cfg.corrupt) return { status: 409, body: { error: 'config_broken', code: 'config_broken' } }
  const pair = cfg.pairs.find((p) => p.id === item.pairId)
  const hely = pair ? pairLocalDir(pair) : null
  if (!pair || !hely) {
    removeQueueItem(id)
    return { status: 409, body: { error: 'pair_gone', code: 'pair_gone' } }
  }
  // A helyi utat NEM a sorbol vesszuk: azt a paros sajat helyebol szamoljuk
  // ujra, igy egy kezzel atirt sor-fajl sem tud a raktaron kivulre mutatni.
  const abs = join(hely.base, item.relPath)
  const state = cfg.state[pair.id] || {}
  if (existsSync(abs)) {
    removeQueueItem(id)
    return { status: 409, body: { error: 'came_back', code: 'came_back' } }
  }
  try {
    await trashDriveFile(item.driveId, tokenSzolgaltato(item.account))
  } catch (err: any) {
    return { status: 502, body: { error: String(err?.message || err).slice(0, 200), code: 'drive_failed' } }
  }
  delete state[item.driveId]
  cfg.state[pair.id] = state
  saveSyncConfig(cfg)
  removeQueueItem(id)
  return { status: 200, body: { ok: true, done: 'drive_trash' } }
}

/**
 * VISSZATOLTES (mentes-paros, fent torolt fajl). A nyilvantartasbol kivesszuk a
 * fent mar nem letezo bejegyzest, igy a kovetkezo futas ujkent tolti fel. A
 * fajlhoz itt nem nyulunk; a feltoltest a szokasos futas vegzi.
 */
function reuploadItems(items: Array<{ id: string; pairId: string; driveId: string; backup?: true; direction: string }>): { status: number; body: any } {
  if (job?.running) return { status: 409, body: { error: 'running', code: 'running' } }
  const cfg = loadSyncConfig()
  if (cfg.corrupt) return { status: 409, body: { error: 'config_broken', code: 'config_broken' } }
  let n = 0
  for (const item of items) {
    // Csak mentes-paros lefele tetele toltheto vissza: egy Drive-masolat
    // parosnal a Drive az igazsag, ott a visszatoltes idegen tartalmat irna fel.
    if (!item.backup || item.direction !== 'down') continue
    const state = cfg.state[item.pairId]
    if (state) delete state[item.driveId]
    removeQueueItem(item.id)
    n++
  }
  if (!n) return { status: 400, body: { error: 'not_backup', code: 'not_backup' } }
  saveSyncConfig(cfg)
  return { status: 200, body: { ok: true, done: 'reupload', count: n } }
}

/** The key under which a backup folder remembers its branch (#513). */
export const BACKUP_PATH_PROP = 'marveenPath'

/**
 * Where a backup folder restores to. Read from the folder's own `marveenPath`
 * when it has one (set at link time since #513); otherwise rebuilt from the
 * name `mentesMappaNev` made, and flagged, because " - " may also have been
 * part of a real folder name -- the page lets the owner correct it.
 */
export function backupFolderLocalPath(name: string, appProperties?: Record<string, string> | null): { localPath: string; fromName: boolean } {
  const tarolt = appProperties && typeof appProperties[BACKUP_PATH_PROP] === 'string' ? appProperties[BACKUP_PATH_PROP] : null
  if (tarolt !== null) return { localPath: mentesUtNorm(tarolt), fromName: false }
  if (name === mentesMappaNev('')) return { localPath: '', fromName: false }
  return { localPath: String(name || '').split(' - ').map((x) => x.trim()).filter(Boolean).join('/'), fromName: true }
}

/**
 * A folder in the Life tree was renamed or moved: the backup pairs on it (or
 * under it) follow, by prefix. Exact match and `from + '/'` only -- `Fotók`
 * must not drag `Fotók 2` along. Returns how many pairs moved.
 */
export function rewriteSyncPairsPrefix(pairs: SyncPair[], fromRel: string, toRel: string): number {
  const from = mentesUtNorm(fromRel)
  const to = mentesUtNorm(toRel)
  // Moving the root (or onto itself) is not a rename.
  if (!from || from === to) return 0
  let n = 0
  for (const p of pairs) {
    if (!p.backup) continue
    const cur = mentesUtNorm(p.localPath || '')
    if (cur === from) p.localPath = to
    else if (cur.startsWith(from + '/')) p.localPath = (to ? to + '/' : '') + cur.slice(from.length + 1)
    else continue
    n++
  }
  return n
}

/** `rewriteSyncPairsPrefix` on the stored config; a damaged config is left alone (0). */
export function moveSyncPairsPrefix(fromRel: string, toRel: string): number {
  const cfg = loadSyncConfig()
  if (cfg.corrupt) return 0
  const n = rewriteSyncPairsPrefix(cfg.pairs, fromRel, toRel)
  if (n) saveSyncConfig(cfg)
  return n
}

/** Best effort: a backup made without the mark still restores, by its name. */
async function markBackupFolder(folderId: string, rel: string, token: TokenForras): Promise<void> {
  try {
    await driveJson(`${DRIVE_FILES_URL}/${encodeURIComponent(folderId)}?fields=id`, token, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appProperties: { [BACKUP_PATH_PROP]: mentesUtNorm(rel) } }),
    })
  } catch (err: any) {
    logger.warn(`[drive-sync] a mentes-mappara nem tudtam felirni az utat: ${String(err?.message || err)}`)
  }
}

export async function tryHandleDriveSync(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method } = ctx
  const lang = reqLang(req, ctx.url)

  if (path === '/api/drive/sync' && method === 'GET') {
    const cfg = loadSyncConfig()
    json(res, {
      pairs: cfg.pairs.map((p) => {
        // Ures nev = teljes Drive: a fiok sajat mappaja MAGA a cel, nincs alatta
        // meg egy szint. (A `safeSegment('')` `nevtelen`-t adna -- itt hibas ut.)
        // MENTES-PAROSNAL a helyi oldal a raktar aga. UGYANAZ a fuggveny adja,
        // ami a futasnal is dont -- a kepernyo nem mondhat mast, mint a gep.
        const hely = pairLocalDir(p)
        return {
          ...p,
          localDir: hely ? join(hely.base, hely.gyoker) : null,
          label: pairLabel(p),
          files: Object.keys(cfg.state[p.id] || {}).length,
          // A downward Drive copy from before #513: it no longer runs, the
          // page offers only to unlink it.
          retired: !p.backup && !p.collect,
        }
      }),
      depot: depotHealth(),
      // A ket kapcsolo LATSZODJON: a felmeno ag ir a Drive-ra, a torles-atvitel
      // pedig torol. Amit nem lehet a kepernyon ellenorizni, arrol a felhasznalo
      // nem tudja eldonteni, be van-e kapcsolva.
      upload: cfg.upload !== false,
      deleteUp: cfg.deleteUp !== false,
      // Serult beallitas: ezt KI KELL mondani a kepernyon. A naploba irt
      // figyelmeztetest a felhasznalo sose latja, a parosok listaja viszont
      // uresen all -- magyarazat nelkul ez ugy nez ki, mintha o torolte volna.
      configBroken: cfg.corrupt === true,
      job,
    })
    return true
  }

  // A ket veszelyes kapcsolo atallitasa. Kulon vegpont, hogy a szinkron-futas
  // inditasa (`/run`) sose valtoztathasson rajtuk mellekhatáskent.
  if (path === '/api/drive/sync/settings' && method === 'POST') {
    const data = JSON.parse((await readBody(req)).toString('utf-8') || '{}')
    const cfg = loadSyncConfig()
    if (typeof data.upload === 'boolean') cfg.upload = data.upload
    if (typeof data.deleteUp === 'boolean') cfg.deleteUp = data.deleteUp
    saveSyncConfig(cfg)
    json(res, { ok: true, upload: cfg.upload !== false, deleteUp: cfg.deleteUp !== false })
    return true
  }

  // THE DOWNWARD MIRROR IS RETIRED (#513, the owner's "K3 A", 2026-10-08):
  // "Mert az eletfabol fogom inditani a szinkronizaciot, meg a feltoltest ...
  // ezt a rendszer mappa alatti helyet es az onnan valo szinkronizaciot el kell
  // felejteni." One copy lives in the Life tree; the cloud only holds its backup
  // (`/add-local`). A Drive copy under `Rendszer/Tárolók/Drive` would be a
  // second copy of everything, so new ones are refused with a sentence that
  // says where to go instead.
  if (path === '/api/drive/sync/add' && method === 'POST') {
    json(res, {
      error: L(lang,
        'A Drive lehozása a Rendszer mappába megszűnt: minden egy példányban az Életfában él. A Drive mostantól a mentés helye – a „A gépem mentése a Drive-ra” kártyán kötheted be, és ugyanott hozhatod vissza a felhőből.',
        'Copying a Drive down into the System folder has been retired: everything lives once, in the Life tree. The Drive is now where the backup goes – set it up on the "Back up my computer to Drive" card, and restore from the cloud on the same card.'),
      code: 'mirror_retired',
    }, 410)
    return true
  }

  // A RAKTAR AGAI -- ebbol valaszt a "Mentsd a Drive-ra" kartya.
  //
  // Sajat vegpont, nem az Intezo listaja: itt pontosan az kell latszodjon, amit
  // MENTENI lehet. A `Rendszer` ag is BENNE VAN a listaban, de megjelolve --
  // ha egyszeruen kihagynank, a Boss azt hinne, eltunt, es keresne.
  if (path === '/api/drive/sync/local-branches' && method === 'GET') {
    const gyoker = depotRoot()
    // HAROM eset, nem ketto: nincs beallitva / be van, de nem latunk oda / ok.
    // A ket elso KULON teendo, ezert nem egy uzenet.
    if (!gyoker) {
      json(res, { root: null, configured: false, reachable: false, branches: [] })
      return true
    }
    let latszik = false
    try { latszik = statSync(gyoker).isDirectory() } catch { latszik = false }
    if (!latszik) {
      json(res, { root: gyoker, configured: true, reachable: false, branches: [] })
      return true
    }
    const alszint = (abs: string, elotag: string): Array<{ path: string; name: string }> => {
      let be: Array<{ name: string; dir: boolean }>
      try {
        be = readdirSync(abs, { withFileTypes: true }).map((d) => ({ name: d.name, dir: d.isDirectory() }))
      } catch {
        return []
      }
      return be
        .filter((d) => d.dir && !d.name.startsWith('.'))
        .map((d) => ({ path: elotag ? `${elotag}/${d.name}` : d.name, name: d.name }))
        .sort((x, y) => x.name.localeCompare(y.name, 'hu'))
    }
    const branches = alszint(gyoker, '').map((b) => {
      const blocked = mentesAgHiba(b.path)
      return { ...b, blocked, children: blocked ? [] : alszint(join(gyoker, b.name), b.path) }
    })
    json(res, { root: gyoker, configured: true, reachable: true, branches, systemBranch: DEPOT_SYSTEM_ROOT })
    return true
  }

  // ELONEZET a bekotes ELOTT: hany fajl, mennyi bajt, mennyi fer fel.
  //
  // Ez a funkcio a Boss egesz munkajat feltolti egy kulso szolgaltatasba -- azt
  // NEM lehet ugy elinditani, hogy a merteket csak utana latja meg. A szamok
  // MERTEK, nem becsultek, es a Drive szabad helyet is magatol a Google-tol
  // kerdezzuk meg, nem tippeljuk.
  if (path === '/api/drive/sync/local-preview' && method === 'GET') {
    const rel = String(ctx.url.searchParams.get('path') || '')
    const account = String(ctx.url.searchParams.get('account') || '')
    if (!depotRoot()) {
      json(res, { error: L(lang, 'Nincs raktár beállítva – a Beállításokban add meg, hova kerüljenek a fájljaid.', 'No depot is set up. In Settings, choose where your files should go.'), code: 'no_depot' }, 409)
      return true
    }
    const abs = resolveLifePath(rel)
    let mappa = false
    try { mappa = !!abs && statSync(abs).isDirectory() } catch { mappa = false }
    if (!abs || !mappa) {
      json(res, { error: L(lang, `Ez a mappa nincs meg a raktárban: ${rel || 'a raktár gyökere'}`, `This folder is not in the depot: ${rel || 'the depot root'}`), code: 'no_dir' }, 404)
      return true
    }
    const kizart = mentesAgHiba(rel)
    if (kizart) { json(res, { error: kizart, code: 'kizart' }, 400); return true }

    const meres = await merjMentendot(abs, MAX_LOCAL_FILES, mentesKihagyUt(rel))
    const { bytes, csonkolt } = meres
    const tulNagy = meres.tooBig
    const nemLathato = meres.unreadable

    // A DRIVE SZABAD HELYE. Negy KULON eset -- a `null` itt is ketfelet
    // jelentene, ezert nem `null` jon vissza, hanem az, hogy MIERT nem tudjuk.
    let quota: any = { fajta: 'nincs_fiok' }
    if (account) {
      try {
        const token = await getAccessToken(account)
        const d = await driveJson('https://www.googleapis.com/drive/v3/about?fields=storageQuota', token)
        const limit = Number(d?.storageQuota?.limit || 0)
        const usage = Number(d?.storageQuota?.usage || 0)
        // `limit` nelkul a fiok korlatlan (Workspace) -- ez NEM ismeretlen.
        quota = limit > 0
          ? { fajta: 'ismert', limit, usage, free: Math.max(0, limit - usage) }
          : { fajta: 'korlatlan', usage }
      } catch (err: any) {
        quota = { fajta: 'nem_kerdezheto', error: String(err?.message || err).slice(0, 200) }
      }
    }

    json(res, {
      path: rel,
      absPath: abs,
      files: meres.files,
      bytes,
      tooBig: tulNagy,
      unreadable: nemLathato,
      truncated: csonkolt,
      excluded: mentesUtNorm(rel) ? null : `${DEPOT_SYSTEM_ROOT}, ${trashRelPath(APP_LANG)}`,
      driveFolder: `${backupDriveRootPath(readBackupConfig(join(PROJECT_ROOT, 'store')).cloud.folderName, lang === 'en' ? 'en' : 'hu').join('/')}/${mentesMappaNev(rel)}`,
      perRun: MAX_UPLOADS,
      runs: Math.max(1, Math.ceil(Math.max(0, meres.files - tulNagy) / MAX_UPLOADS)),
      maxFileMb: Math.round(MAX_UPLOAD_BYTES / 1024 / 1024),
      quota,
    })
    return true
  }

  // BEKOTES: a raktar egy aga -> mentes a Drive-ra.
  //
  // A Drive-oldalt MI hozzuk letre (`Marveen mentés/<ag>`), hogy ne kelljen
  // mappat keresgelni egy masik felulet-fan. Amit itt visszautasitunk, azt
  // NEM izlesbol tesszuk: mindegyik korbe vinne (a mentes mentese).
  if (path === '/api/drive/sync/add-local' && method === 'POST') {
    const data = JSON.parse((await readBody(req)).toString('utf-8') || '{}')
    const account = String(data.account || '')
    const rel = String(data.path || '')
    if (!account) { json(res, { error: L(lang, 'hiányzik a fiók', 'the account is missing') }, 400); return true }
    const health = depotHealth()
    if (!health.writable) { json(res, { error: health.message, code: 'depot_unreachable' }, 409); return true }
    const abs = resolveLifePath(rel)
    let mappa = false
    try { mappa = !!abs && statSync(abs).isDirectory() } catch { mappa = false }
    if (!abs || !mappa) {
      json(res, { error: L(lang, `Ez a mappa nincs meg a raktárban: ${rel || 'a raktár gyökere'}`, `This folder is not in the depot: ${rel || 'the depot root'}`), code: 'no_dir' }, 404)
      return true
    }
    const kizart = mentesAgHiba(rel)
    if (kizart) { json(res, { error: kizart, code: 'kizart' }, 400); return true }
    const cfg = loadSyncConfig()
    const utk = mentesUtkozes(cfg.pairs, rel)
    if (utk) {
      const mas = pairLabel(utk.pair)
      const uzenet = utk.fajta === 'ugyanaz'
        ? `Ez az ág már mentve van a Drive-ra (${mas}).`
        : utk.fajta === 'fölötte'
          ? `Ezt már menti egy nagyobb mentés (${mas}) – ami ebben az ágban van, magától felmegy.`
          : `Ezen belül már van egy külön mentés (${mas}). Előbb vedd ki azt, különben minden fájl kétszer menne fel.`
      json(res, { error: uzenet, code: 'exists' }, 409)
      return true
    }
    // Innentol HALOZAT: a hibat szo szerint adjuk vissza, nem talalgatjuk.
    let folderId: string
    try {
      const token = await getAccessToken(account)
      let mentesGyoker = 'root'
      for (const part of backupDriveRootPath(readBackupConfig(join(PROJECT_ROOT, 'store')).cloud.folderName, APP_LANG === 'en' ? 'en' : 'hu')) {
        mentesGyoker = await ensureDriveFolderByName(part, mentesGyoker, token)
      }
      folderId = await ensureDriveFolderByName(mentesMappaNev(rel), mentesGyoker, token)
      // Where this backup came from, ON the folder itself (#513): a fresh
      // install restores it to exactly this branch, without guessing it back
      // from the folder name (" - " is also a legal part of a folder name).
      await markBackupFolder(folderId, rel, token)
    } catch (err: any) {
      json(res, {
        error: L(lang, `A Drive-on nem tudtam létrehozni a mentés-mappát: ${String(err?.message || err).slice(0, 200)}`, `Could not create the backup folder on Drive: ${String(err?.message || err).slice(0, 200)}`),
        code: 'drive_error',
      }, 502)
      return true
    }
    const pair: SyncPair = {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      account,
      folderId,
      name: mentesMappaNev(rel),
      backup: true,
      localPath: mentesUtNorm(rel),
      addedAt: new Date().toISOString(),
    }
    cfg.pairs.push(pair)
    saveSyncConfig(cfg)
    json(res, { ok: true, pair })
    return true
  }

  // RESTORE FROM THE CLOUD (#513): which backups does this account hold?
  //
  // A fresh install has no pairs and no state: everything it knows comes from
  // the Drive. The `Marveen mentés` folder lists one subfolder per backed-up
  // branch; the branch path is read back from the folder (`marveenPath`), or,
  // for a backup made before that existed, from the folder name.
  if (path === '/api/drive/sync/restore-candidates' && method === 'GET') {
    const account = String(ctx.url.searchParams.get('account') || '')
    if (!account) { json(res, { error: L(lang, 'hiányzik a fiók', 'the account is missing') }, 400); return true }
    let folders: Array<{ id: string; name: string; localPath: string; fromName: boolean }>
    let backupRootFound = false
    try {
      const token = await getAccessToken(account)
      const mentesek = await backupRootFolders(token)
      backupRootFound = mentesek.length > 0
      folders = []
      for (const m of mentesek) {
        for (const f of await listFolder(m.id, token)) {
          if (f.mimeType !== 'application/vnd.google-apps.folder') continue
          const tipp = backupFolderLocalPath(f.name, f.appProperties)
          folders.push({ id: String(f.id), name: String(f.name), localPath: tipp.localPath, fromName: tipp.fromName })
        }
      }
    } catch (err: any) {
      json(res, {
        error: L(lang, `A Drive-ot nem tudtam megnézni: ${String(err?.message || err).slice(0, 200)}`, `Could not look at the Drive: ${String(err?.message || err).slice(0, 200)}`),
        code: 'drive_error',
      }, 502)
      return true
    }
    const cfg = loadSyncConfig()
    json(res, {
      account,
      // ZERO MEANS TWO THINGS: the folder is not there at all, or it is there
      // and empty. The page says which.
      backupRootFound,
      backupRoot: backupDriveRootPath(readBackupConfig(join(PROJECT_ROOT, 'store')).cloud.folderName, lang === 'en' ? 'en' : 'hu').join('/'),
      folders: folders.map((f) => {
        // A pair linked here knows the current place better than the mark
        // (a rename since the last run has not reached the Drive yet).
        const linked = cfg.pairs.find((p) => p.backup && p.account === account && p.folderId === f.id)
        return linked ? { ...f, localPath: mentesUtNorm(linked.localPath || ''), fromName: false, linked: true } : { ...f, linked: false }
      }),
      depot: depotHealth(),
    })
    return true
  }

  // RESTORE FROM THE CLOUD (#513): bring one backup folder back down.
  //
  // `dryRun: true` is the preview: it counts, writes nothing, links nothing.
  // The real run links the folder as a backup pair first (so the next backup
  // keeps it up to date), then downloads only what is missing here.
  if (path === '/api/drive/sync/restore' && method === 'POST') {
    const data = JSON.parse((await readBody(req)).toString('utf-8') || '{}')
    const account = String(data.account || '')
    const folderId = String(data.folderId || '')
    const rel = mentesUtNorm(String(data.localPath || ''))
    const dryRun = data.dryRun === true
    if (job?.running) { json(res, { error: L(lang, 'Már fut egy szinkron vagy helyreállítás – várd meg a végét.', 'A sync or restore is already running – wait for it to finish.'), code: 'already_running', job }, 409); return true }
    if (!account) { json(res, { error: L(lang, 'hiányzik a fiók', 'the account is missing') }, 400); return true }
    if (!folderId || folderId === 'root' || !isSafeFolderId(folderId)) { json(res, { error: L(lang, 'érvénytelen mappa-azonosító', 'invalid folder ID') }, 400); return true }
    const health = depotHealth()
    if (!health.writable) { json(res, { error: health.message, code: 'depot_unreachable' }, 409); return true }
    const kizart = mentesAgHiba(rel)
    if (kizart) { json(res, { error: kizart, code: 'kizart' }, 400); return true }
    if (!resolveLifePath(rel)) {
      json(res, { error: L(lang, `Ez az út kivezet a raktárból: ${rel}`, `This path leads out of the depot: ${rel}`), code: 'bad_path' }, 400)
      return true
    }
    const cfg = loadSyncConfig()
    let pair = cfg.pairs.find((p) => p.backup && p.account === account && p.folderId === folderId)
    if (pair && mentesUtNorm(pair.localPath || '') !== rel) {
      json(res, {
        error: L(lang,
          `Ez a mentés már be van kötve ide: ${pair.localPath || 'a raktár gyökere'}. Oda hozom vissza – vagy előbb vedd ki a kötést.`,
          `This backup is already linked to: ${pair.localPath || 'the depot root'}. It restores there – or unlink it first.`),
        code: 'linked_elsewhere',
      }, 409)
      return true
    }
    if (!pair) {
      const utk = mentesUtkozes(cfg.pairs, rel)
      if (utk) {
        json(res, {
          error: L(lang,
            `Erre az ágra már van egy másik mentés (${pairLabel(utk.pair)}). Két mentés egy ágon minden fájlt kétszer vinne fel – előbb vedd ki azt.`,
            `This branch already has another backup (${pairLabel(utk.pair)}). Two backups on one branch would upload every file twice – unlink that one first.`),
          code: 'exists',
        }, 409)
        return true
      }
      pair = {
        id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        account, folderId,
        name: String(data.name || mentesMappaNev(rel)),
        backup: true,
        localPath: rel,
        addedAt: new Date().toISOString(),
      }
      if (!dryRun) {
        cfg.pairs.push(pair)
        saveSyncConfig(cfg)
      }
    }
    job = {
      running: true,
      kind: 'restore',
      dryRun,
      runId: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      startedAt: new Date().toISOString(), finishedAt: null, pair: pairLabel(pair),
      downloaded: 0, uploaded: 0, trashed: 0, upToDate: 0, skipped: 0, failed: 0, bytes: 0, errors: [], current: '',
    }
    const p = pair
    void runRestore(p, dryRun)
      .catch((err) => {
        logger.error({ err: err?.message }, '[drive-sync] a helyreallitas megallt')
        if (job) { job.fatal = String(err?.message || err); job.errors.push(job.fatal) }
      })
      .finally(() => {
        if (job) { job.running = false; job.current = ''; job.finishedAt = new Date().toISOString() }
      })
    json(res, { ok: true, job, pair: p })
    return true
  }

  // #971: after a verified download, the Drive copies of an account's collected files go to the Drive's Trash.
  // Needs an APPROVED gdrive_modify approval (level 2); only size-verified Life-tree copies qualify.
  if (path === '/api/drive/sync/collect/trash' && method === 'POST') {
    const data = JSON.parse((await readBody(req)).toString('utf-8') || '{}')
    const account = String(data.account || '').trim()
    const dryRun = data.dryRun === true
    if (!account) { json(res, { error: L(lang, 'Válassz fiókot.', 'Pick an account.'), code: 'account_required' }, 400); return true }
    const cfg = loadSyncConfig()
    if (cfg.corrupt) { json(res, { error: L(lang, 'A szinkron-beállítás olvashatatlan.', 'The sync settings are unreadable.'), code: 'config_unreadable' }, 409); return true }
    const pair = cfg.pairs.find((p) => p.collect && p.account === account)
    const hely = pair ? pairLocalDir(pair) : null
    if (!pair || !hely) { json(res, { error: L(lang, 'Ehhez a fiókhoz még nincs gyűjtés.', 'This account has no collection yet.'), code: 'no_collect_pair' }, 404); return true }
    if (!dryRun) {
      const ap = getApproval(String(data.approval_id || ''))
      if (!ap || ap.status !== 'approved' || ap.category !== 'gdrive_modify') {
        json(res, { error: L(lang, 'A Drive-ról törléshez jóváhagyott „gdrive_modify” jóváhagyás kell.', 'Removing from the Drive needs an approved "gdrive_modify" approval.'), code: 'approval_required' }, 403)
        return true
      }
    }
    const state = cfg.state[pair.id] || {}
    const sizeAt = (abs: string): number | null => { try { const st = statSync(abs); return st.isFile() ? st.size : null } catch { return null } }
    const phoneDir = pair.phone ? resolveLifePath(pair.phone.folder) : null
    const plan = planVerifiedTrash(state,
      (rel) => sizeAt(resolve(hely.base, rel)),
      (name) => (phoneDir ? sizeAt(join(phoneDir, name)) : null))
    if (dryRun) { json(res, { ok: true, dryRun: true, wouldTrash: plan.ok.length, kept: plan.kept }); return true }
    const token = tokenSzolgaltato(account)
    let trashed = 0
    const failed: Array<{ path: string; reason: string }> = []
    for (const f of plan.ok) {
      try {
        // The Drive's live state must still be the collected one (the phone may have overwritten it since).
        const live = await driveJson(`${DRIVE_FILES_URL}/${encodeURIComponent(f.driveId)}?fields=id,size,modifiedTime,trashed`, token)
        if (!driveStillMatchesState(state[f.driveId]!, live)) {
          plan.kept.push({ path: f.path, reason: 'a Drive-on közben megváltozott vagy nem ellenőrizhető, előbb le kell húzni az újat' })
          continue
        }
        await trashDriveFile(f.driveId, token)
        delete state[f.driveId]
        trashed++
      } catch (err: any) {
        failed.push({ path: f.path, reason: String(err?.message || err).slice(0, 160) })
      }
    }
    cfg.state[pair.id] = state
    mentsdAParost(pair, cfg)
    json(res, { ok: true, trashed, kept: plan.kept, failed })
    return true
  }

  // #1019: where the last two versions of the phone backup go. `dryRun` shows what would happen and saves nothing.
  if (path === '/api/drive/sync/collect/phone' && method === 'POST') {
    if (job?.running || phoneBusy) { json(res, { error: L(lang, 'Egy szinkronizálás épp fut, várd meg a végét.', 'A sync is running, wait for it to finish.'), code: 'already_running' }, 409); return true }
    const data = JSON.parse((await readBody(req)).toString('utf-8') || '{}')
    const account = String(data.account || '').trim()
    const dryRun = data.dryRun === true
    const enabled = data.enabled === true
    if (!account) { json(res, { error: L(lang, 'Válassz fiókot.', 'Pick an account.'), code: 'account_required' }, 400); return true }
    const cfg = loadSyncConfig()
    if (cfg.corrupt) { json(res, { error: L(lang, 'A szinkron-beállítás olvashatatlan.', 'The sync settings are unreadable.'), code: 'config_unreadable' }, 409); return true }
    const pair = cfg.pairs.find((p) => p.collect && p.account === account)
    const hely = pair ? pairLocalDir(pair) : null
    if (!pair || !hely) { json(res, { error: L(lang, 'Ehhez a fiókhoz még nincs gyűjtés. Előbb nyomd meg a „Gyűjtés indítása” gombot.', 'This account has no collection yet. Press "Start collecting" first.'), code: 'no_collect_pair' }, 404); return true }
    // Switching it off keeps the settings and the record of its own files, and moves nothing.
    if (!enabled && !dryRun) {
      if (pair.phone) { pair.phone.enabled = false; saveSyncConfig(cfg) }
      json(res, { ok: true, enabled: false }); return true
    }
    const health = depotHealth()
    if (!health.writable) { json(res, { error: health.message, code: 'depot_unreachable' }, 409); return true }
    const folder = String(data.folder || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    const names = cleanNames(Array.isArray(data.names) ? data.names : String(data.names || '').split(','))
    if (!names) { json(res, { error: L(lang, 'Írd be a fájlneveket kiterjesztéssel, vesszővel elválasztva (pl. sms.xml, calls.xml). Egyik név se kezdődjön a másikkal.', 'Enter the file names with their extension, separated by commas (for example sms.xml, calls.xml). No name may start with another.'), code: 'bad_names' }, 400); return true }
    const targetAbs = folder ? resolveLifePath(folder) : null
    if (!targetAbs) { json(res, { error: L(lang, 'Add meg az Életfa egyik mappáját, ahová a két változat kerüljön.', 'Name a Life tree folder for the two versions.'), code: 'bad_folder' }, 400); return true }
    if (targetAbs === hely.base || targetAbs.startsWith(hely.base + sep) || hely.base.startsWith(targetAbs + sep)) {
      json(res, { error: L(lang, 'A célmappa nem lehet maga a gyűjtő mappa (se benne, se fölötte).', 'The target cannot be the storage folder itself (nor inside or above it).'), code: 'folder_is_storage' }, 400); return true
    }
    const sameFolder = pair.phone?.folder === folder
    const phone = {
      enabled: true, folder, names,
      oldWord: sameFolder && Object.keys(pair.phone!.written || {}).length ? pair.phone!.oldWord : L(lang, 'régi', 'old'),
      written: sameFolder ? pair.phone!.written || {} : {},
    }
    if (!dryRun) { pair.phone = phone; saveSyncConfig(cfg) }
    phoneBusy = true
    try {
      const result = await applyPhoneBackup(pair.id, hely.base, phone, dryRun)
      json(res, { ok: true, dryRun, enabled: true, folder, result, problems: result.problems.map((p) => phoneProblemText(lang as any, p)) })
    } catch (err: any) {
      logger.error({ err: err?.message }, '[drive-sync] phone backup rotation failed')
      json(res, { error: L(lang, `A telefonos mentés elrendezése nem sikerült: ${String(err?.message || err).slice(0, 200)}`, `Arranging the phone backup failed: ${String(err?.message || err).slice(0, 200)}`), code: 'phone_failed' }, 500)
    } finally {
      phoneBusy = false
    }
    return true
  }

  // #957: collect one account's Drive down into its storage folder (download only).
  if (path === '/api/drive/sync/collect' && method === 'POST') {
    if (job?.running || phoneBusy) { json(res, { error: L(lang, 'A szinkronizálás már fut.', 'The sync is already running.'), code: 'already_running', job }, 409); return true }
    const data = JSON.parse((await readBody(req)).toString('utf-8') || '{}')
    const account = String(data.account || '').trim()
    const dryRun = data.dryRun === true
    if (!account) { json(res, { error: L(lang, 'Válassz fiókot.', 'Pick an account.'), code: 'account_required' }, 400); return true }
    const health = depotHealth()
    if (!health.writable) { json(res, { error: health.message, code: 'depot_unreachable' }, 409); return true }
    const cfg = loadSyncConfig()
    if (cfg.corrupt) { json(res, { error: L(lang, 'A szinkron-beállítás olvashatatlan.', 'The sync settings are unreadable.'), code: 'config_unreadable' }, 409); return true }
    let pair = cfg.pairs.find((p) => p.collect && p.account === account)
    if (!pair) {
      pair = {
        id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        account, folderId: 'root', name: '', collect: true,
        addedAt: new Date().toISOString(),
      }
      if (!dryRun) { cfg.pairs.push(pair); saveSyncConfig(cfg) }
    }
    job = {
      running: true,
      kind: 'collect',
      dryRun,
      runId: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      startedAt: new Date().toISOString(), finishedAt: null, pair: pairLabel(pair),
      downloaded: 0, uploaded: 0, trashed: 0, upToDate: 0, skipped: 0, failed: 0, bytes: 0, errors: [], current: '',
    }
    const p = pair
    void runCollect(p, dryRun)
      .catch((err) => {
        logger.error({ err: err?.message }, '[drive-sync] a gyujtes megallt')
        if (job) { job.fatal = String(err?.message || err); job.errors.push(job.fatal) }
      })
      .finally(() => {
        if (job) { job.running = false; job.current = ''; job.finishedAt = new Date().toISOString() }
      })
    json(res, { ok: true, job, pair: p })
    return true
  }

  if (path === '/api/drive/sync/remove' && method === 'POST') {
    const data = JSON.parse((await readBody(req)).toString('utf-8') || '{}')
    const id = String(data.id || '')
    const cfg = loadSyncConfig()
    const before = cfg.pairs.length
    cfg.pairs = cfg.pairs.filter((p) => p.id !== id)
    delete cfg.state[id]
    saveSyncConfig(cfg)
    // A levalasztott paros torles-kerdesei okafogyottak: igen-t mondani rajuk
    // mar nem lehetne (nincs nyilvantartas, amibol dolgozni).
    removePairFromQueue(id)
    // A LEMEZRE nem nyulunk: a mar lehozott fajlok a tieid, egy kapcsolat
    // megszuntetese nem viheti el oket.
    json(res, { ok: true, removed: before - cfg.pairs.length })
    return true
  }

  if (path === '/api/drive/sync/run' && method === 'POST') {
    if (job?.running || phoneBusy) { json(res, { error: L(lang, 'A szinkronizálás már fut.', 'The sync is already running.'), code: 'already_running', job }, 409); return true }
    // "No folder to sync" is checked FIRST (#358, fresh install): the seeded
    // nightly drive-mentes task treats code=no_pairs as "nothing to do". If
    // the depot check came first, a fresh install with no Drive folders and
    // a not-yet-reachable depot got a red "not responding" alarm every night
    // for a backup it never asked for.
    const data = JSON.parse((await readBody(req)).toString('utf-8') || '{}')
    const only = String(data.id || '')
    const cfg = loadSyncConfig()
    // Only BACKUP pairs run (#513): a retired downward copy is listed so it can
    // be unlinked, but it never brings the Drive down again.
    const pairs = (only ? cfg.pairs.filter((p) => p.id === only) : cfg.pairs).filter((p) => p.backup || p.collect)
    if (!pairs.length) { json(res, { error: L(lang, 'nincs szinkronizálandó mappa', 'there is no folder to sync'), code: 'no_pairs' }, 400); return true }
    const health = depotHealth()
    if (!health.writable) { json(res, { error: health.message, code: 'depot_unreachable' }, 409); return true }
    job = {
      running: true,
      runId: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      startedAt: new Date().toISOString(), finishedAt: null, pair: '',
      downloaded: 0, uploaded: 0, trashed: 0, upToDate: 0, skipped: 0, failed: 0, bytes: 0, errors: [], current: '',
    }
    void runSync(pairs).catch((err) => {
      logger.error({ err: err?.message }, '[drive-sync] a futas megallt')
      if (job) { job.running = false; job.finishedAt = new Date().toISOString(); job.fatal = String(err?.message || err); job.errors.push(job.fatal) }
    })
    json(res, { ok: true, job })
    return true
  }

  // MI MARADT KI -- nevvel, teljes helyi utvonallal, Drive-linkkel.
  //
  // Boss, 2026-08-16: "kellene az eleresi utvonaluk mindegyiknek es a neve a
  // filenek. mert hogy ha automatan nem ment, akor majd kezzel megprobalom a
  // felhoben levo driv rol lementeni a szamitogepre." Ez a vegpont EZT adja.
  //
  // Alapbol a LEGUTOBBI futas hibai jonnek (`run=last`): a Boss a most latott
  // "19 nem sikerult" szamhoz keresi a neveket, nem az osszes valahai hibahoz.
  // `run=all` a teljes lista, `run=<runId>` egy korabbi futase.
  if (path === '/api/drive/sync/failures' && method === 'GET') {
    await primeSyncFailures()
    const runs = syncFailureRuns()
    const kert = ctx.url.searchParams.get('run') || 'last'
    const runId = kert === 'all' ? undefined : (kert === 'last' ? (job?.runId || runs[0]?.runId) : kert)
    // `run=last`, de meg egy futas sem hagyott hibat: ures lista, NEM az osszes.
    const failures = kert !== 'all' && !runId ? [] : loadSyncFailures({ runId, limit: 2_000 })
    json(res, {
      runId: runId || null,
      runs,
      failures,
      // Egy gombbal kimasolhato alak -- ezzel all neki a kezi lementesnek.
      text: failuresAsText(failures),
    })
    return true
  }

  if (path === '/api/drive/sync/failures/clear' && method === 'POST') {
    clearSyncFailures()
    json(res, { ok: true })
    return true
  }

  // AMIT A GOOGLE SZABALYBOL NEM AD KI -- a kihagyando-lista.
  //
  // Boss, 2026-09-23: "ne irja ki azt az onellenorzesnel, hogy ez egy problema.
  // Nincs itt semmi problema ... ott a drive-nal ... kell jelezni ... hogy a
  // szinkronizalas kesz, befejezodott, a Google ezt meg ezt meg ezt nem
  // engedte letolteni, kesz."
  //
  // A NULLA KET DOLGOT JELENTHET, ezert a valasz kulon kimondja, letezik-e mar
  // a fajl: ures lista + `fileExists:false` = meg egy szinkron sem futott
  // (friss telepites, helyes csend); ures lista + `fileExists:true` = futott,
  // es a Google mindent kiadott.
  if (path === '/api/drive/sync/skiplist' && method === 'GET') {
    const items = driveSkiplistItems()
    json(res, { items, count: items.length, fileExists: existsSync(DRIVE_SKIPLIST_PATH) })
    return true
  }

  // Ujra megprobaljuk: egy tetelt vagy az egeszet. A "nem probaljuk ujra" nem
  // jelentheti azt, hogy "elfelejtettuk" -- a felhasznalo barmikor visszavonhatja.
  if (path === '/api/drive/sync/skiplist/clear' && method === 'POST') {
    const data = JSON.parse((await readBody(req)).toString('utf-8') || '{}')
    const key = String(data.key || '')
    if (key) { json(res, { ok: removeDriveSkip(key), key }); return true }
    const volt = driveSkiplistItems().length
    clearDriveSkiplist()
    json(res, { ok: true, removed: volt })
    return true
  }

  // MERD MEG MOST a tarhelyet -- a felulet gombjara.
  //
  // Enelkul a szam csak akkor frissult, ha a szinkron belefutott a kvota-hibaba,
  // tehat egy felszabaditas utan sosem. Merve 2026-09-23 13:28-kor: a tarolt
  // meres 03:30-as volt (14,65 GB foglalt), a Google sajat felulete kozben mar
  // 13,1 GB-ot mutatott. Ez a gomb ket masodperc alatt eldonti a kerdest, es
  // nem kell a kovetkezo ejszakai futasra varni.
  if (path === '/api/drive/quota' && method === 'GET') {
    // Csak a MOST bekotott fiokok szamait adjuk: egy regi meres egy mar nem
    // bekotott fiokrol nullazva/elavultan latszana (Boss, #773). Ures lista =
    // nincs bekotott Drive-mappa, a felulet ekkor utmutatot ir.
    const bekotott = new Set(loadSyncConfig().pairs.map((p) => String(p.account || '')).filter(Boolean))
    const mind = loadDriveQuotas()
    const quotas: typeof mind = {}
    for (const [acct, q] of Object.entries(mind)) if (bekotott.has(acct)) quotas[acct] = q
    json(res, { quotas, connected: bekotott.size > 0, fileExists: existsSync(DRIVE_QUOTA_PATH) })
    return true
  }

  if (path === '/api/drive/quota/measure' && method === 'POST') {
    const data = JSON.parse((await readBody(req)).toString('utf-8') || '{}')
    const kert = String(data.account || '')
    // Fiok nelkul MINDEN bekotott fiokot megmerunk: a felulet gombja igy egy
    // kattintassal frissiti az egesz kepet.
    const fiokok = kert ? [kert] : [...new Set(loadSyncConfig().pairs.map((p) => String(p.account || '')).filter(Boolean))]
    if (!fiokok.length) {
      json(res, { error: L(lang, 'Nincs bekötött Drive-mappa, ezért nincs mit megmérni.', 'No Drive folder is connected, so there is nothing to measure.'), code: 'no_pairs' }, 400)
      return true
    }
    const merve: string[] = []
    const hibak: Array<{ account: string; message: string }> = []
    for (const account of fiokok) {
      try {
        const body = await driveJson(`${DRIVE_ABOUT_URL}?fields=storageQuota`, tokenSzolgaltato(account))
        const meres = parseStorageQuota(account, body)
        if (meres) { recordDriveQuota(meres); merve.push(account) }
        else hibak.push({ account, message: 'a Google nem küldött tárhely-adatot' })
      } catch (err: any) {
        // SOSE TALALGATJUK AZ OKOT: a Google sajat mondata megy ki.
        hibak.push({ account, message: String(err?.message || err).slice(0, 200) })
      }
    }
    json(res, { ok: merve.length > 0, measured: merve, errors: hibak, quotas: loadDriveQuotas() })
    return true
  }

  // TORLES-MEGEROSITO SOR (#301). Friss telepitesen ures lista -- es a
  // `fileExists` megmondja, hogy azert ures, mert meg nem futott szinkron.
  if (path === '/api/drive/sync/deletions' && method === 'GET') {
    const load = loadDeleteQueue()
    json(res, { items: load.items, readError: load.readError, running: !!job?.running })
    return true
  }

  if (path === '/api/drive/sync/deletions/decide' && method === 'POST') {
    const data = JSON.parse((await readBody(req)).toString('utf-8') || '{}')
    const r = await decideDeletion(String(data.id || ''), data.approve === true, data.action === 'reupload')
    json(res, r.body, r.status)
    return true
  }

  // Egy mentes-paros MINDEN fent torolt tetelenek visszatoltese egy lepesben
  // (a veszfek utani "toltsd vissza mindet"). A felulet megerosittet elotte.
  if (path === '/api/drive/sync/deletions/reupload-pair' && method === 'POST') {
    const data = JSON.parse((await readBody(req)).toString('utf-8') || '{}')
    const pairId = String(data.pairId || '')
    const items = loadDeleteQueue().items.filter((i) => i.pairId === pairId && i.backup && i.direction === 'down')
    if (!items.length) { json(res, { error: 'not_found', code: 'not_found' }, 404); return true }
    const r = reuploadItems(items)
    json(res, r.body, r.status)
    return true
  }

  // KULSO TORLES ELLENI VEDELEM (6. pont) -- allapot es naplo.
  //
  // Friss telepitesen ez a vegpont is valaszol: a vedelem BE, a lista ures, es
  // az `summary` megmondja, hogy azert ures, mert MEG NEM FUTOTT ilyen
  // szinkron -- nem azert, mert nem tortent semmi.
  if (path === '/api/drive/sync/external' && method === 'GET') {
    const lang = ctx.url.searchParams.get('lang') === 'en' ? 'en' : 'hu'
    const load = loadExternalChanges({ limit: 500 })
    json(res, {
      enabled: externalGuardEnabled(),
      changes: load.list,
      fileExists: load.fileExists,
      readError: load.readError,
      summary: externalSummaryText(load, lang),
    })
    return true
  }

  if (path === '/api/drive/sync/external' && method === 'POST') {
    const data = JSON.parse((await readBody(req)).toString('utf-8') || '{}')
    if (data.clear === true) {
      // Csak a NAPLOT uriti. Fajlt nem torol -- itt nincs mit elveszteni.
      clearExternalChanges()
      json(res, { ok: true, enabled: externalGuardEnabled(), cleared: true })
      return true
    }
    if (typeof data.enabled !== 'boolean') {
      json(res, { error: L(lang, 'Hiányzik, hogy be- vagy kikapcsoljam a védelmet.', 'It is missing whether to turn the protection on or off.'), code: 'bad_request' }, 400)
      return true
    }
    setExternalGuardEnabled(data.enabled)
    json(res, { ok: true, enabled: data.enabled })
    return true
  }

  return false
}

/**
 * The few Drive calls the full backup (#396, src/backup/destinations.ts) needs
 * to keep its off-site copy in one Drive folder. Re-exported as one object so
 * the backup reuses these uploaders instead of growing a second Drive client.
 */
export const backupDriveApi = {
  token: (account: string) => tokenSzolgaltato(account),
  ensureFolder: ensureDriveFolderByName,
  listFolder,
  uploadNewFile,
  trashFile: trashDriveFile,
  downloadFile: (id: string, dest: string, token: TokenForras) =>
    downloadTo(`${DRIVE_FILES_URL}/${encodeURIComponent(id)}?alt=media`, token, dest),
}
