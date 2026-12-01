/**
 * AZ AGENS KARTYAJA: A JELOLES MERES, NEM BEALLITAS -- ES A MUNKAMAPPA TALLOZHATO.
 *
 * Boss, 2026-09-12, ket kulon kerese ugyanarrol a kartyarol:
 *
 *  1. "be lehetett jelolni az aktualis chatet. a agent kartyajan a chat melett
 *     balrol volt egy jelolo gomb (...) de ezt mar meg kell szuntetni. ehejett
 *     inkabb ne kelljen jelolgetni semmit, hanem automatikusan az legyen jelolve
 *     amit a agent hasznal. (...) user ne tudjon kattintgatni jelolni."
 *
 *  2. "de valami kezzel kell beirni verzio van. az nem jo. tehat a gyokermappat
 *     kivalasztani kitallozva lehessen."
 *
 * MIERT FORRAS-OR AZ ELSO RESZ. A radiogomb visszacsempeszese nem okoz hibat:
 * a lap tovabbra is betoltodne, a gomb mukodne, es senki nem venne eszre, hogy
 * a tulaj sajat beszelgetesebe lehet megint iranyitani a munkat. Egy viselkedesi
 * teszt ezt nem fogna meg, mert a hiba EPP az, hogy egy muvelet LETEZIK. Ezert
 * a forrasban allitjuk meg.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  browseStatus, windowsParent, displayName, BROWSE_TTL_MS,
} from '../web/code-folder-browse.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const APP_JS = readFileSync(join(ROOT, 'web', 'app.js'), 'utf8')
const INDEX_HTML = readFileSync(join(ROOT, 'web', 'index.html'), 'utf8')
const HU = readFileSync(join(ROOT, 'web', 'lang', 'hu.js'), 'utf8')
const EN = readFileSync(join(ROOT, 'web', 'lang', 'en.js'), 'utf8')

describe('agens-kartya: a felhasznalo nem allithatja at, melyik a beszelgetes', () => {
  it('nincs tobbe radiogomb a ful-sorokban', () => {
    // Nem csak az osztalynevet nezzuk: barmilyen radio-input ugyanezt a
    // kattintgathato valasztast hozna vissza mas nevvel.
    expect(
      /<input type="radio" class="cb-tab-radio"/.test(APP_JS),
      'a `cb-tab-radio` visszakerult a kartyara',
    ).toBe(false)
    expect(
      /name="cbtab-/.test(APP_JS),
      'a `cbtab-<projekt>` radio-csoport visszakerult -- ez megint kezi valasztast jelentene',
    ).toBe(false)
  })

  it('nincs tobbe kezi session-valasztas (`cbPickSession`)', () => {
    expect(APP_JS.includes('cbPickSession(')).toBe(false)
  })

  it('a jelzot rajzolo fuggveny nem ir sehova -- csak megmutat', () => {
    // A `pinned` MAGA nem tilos (a felvetel hasznalja), de a ful-sor melletti
    // jeloles nem rogzithet semmit.
    const from = APP_JS.indexOf('function cbTabMark(')
    expect(from, 'nincs meg a cbTabMark').toBeGreaterThan(0)
    const body = APP_JS.slice(from, APP_JS.indexOf('\n}\n', from))
    expect(body.includes('fetch(')).toBe(false)
    expect(body.includes('pinned')).toBe(false)
  })

  it('a jelzo HAROM allapotot mond kulon, es egyiket sem keveri', () => {
    for (const key of ['tab_mark_running', 'tab_mark_last', 'tab_mark_bound']) {
      expect(APP_JS.includes(key), `hianyzik a ${key} ag`).toBe(true)
      expect(HU.includes(`'cb.card.${key}'`), `hianyzik a magyar ${key}`).toBe(true)
      expect(EN.includes(`'cb.card.${key}'`), `hianyzik az angol ${key}`).toBe(true)
    }
  })

  it('a "meg nem futott" allapot NEM allitja, hogy az agens ott dolgozott', () => {
    // A NULLA KET DOLGOT JELENTHET: bekotes != futas. A szovegnek ezt ki kell
    // mondania, kulonben a felhasznalo azt hiszi, mar futott valami.
    const hu = /'cb\.card\.tab_mark_bound_help': '([^']*)'/.exec(HU)
    expect(hu, 'nincs magyar magyarazat a bekotott allapothoz').not.toBeNull()
    expect(hu![1]).toMatch(/EGYSZER SEM/)
  })

  it('a Kituz/Elenged gomb is eltunt a beallitasokbol', () => {
    expect(APP_JS.includes('cb-pin')).toBe(false)
  })
})

describe('tallozas: a "nem latok oda" sosem latszik "ures"-nek', () => {
  const base = { answeredAt: null, status: 'pending' as const, createdAt: 1000 }
  const STALE = 60_000

  it('ha a vegrehajto MEG SOSEM jelentkezett, az allapot no_worker -- nem pending', () => {
    expect(browseStatus(base, null, 2000, STALE)).toBe('no_worker')
  })

  it('ha a vegrehajto elavult, az allapot no_worker', () => {
    expect(browseStatus(base, 1000, 1000 + STALE + 1, STALE)).toBe('no_worker')
  })

  it('elo vegrehajtonal varakozunk', () => {
    expect(browseStatus(base, 1500, 2000, STALE)).toBe('pending')
  })

  it('valasz nelkul, de tul regen: expired -- nem pending vegtelenul', () => {
    expect(browseStatus(base, 1000 + BROWSE_TTL_MS, 1000 + BROWSE_TTL_MS + 1, STALE)).toBe('expired')
  })

  it('a MEGERKEZETT valaszt a vegrehajto kesobbi leallasa nem irja felul', () => {
    const answered = { answeredAt: 1200, status: 'ok' as const, createdAt: 1000 }
    expect(browseStatus(answered, null, 999_999, STALE)).toBe('ok')
  })
})

describe('tallozas: a valasz a GYORS csatornan is utazik', () => {
  // Boss, 2026-09-12, ELES MERES (nem tipp): a `worker.log` szerint a
  // "sessions reported" sorok PERCENKENT kovetkeznek, a fo ciklus viszont
  // 3 masodpercenkent ker munkat. Amig a tallozas-keres csak a jelentes
  // valaszan fert fel, egy mappara kattintas utan a felulet 60 masodpercig
  // pergett. Egy tallozo, ami egy percig gondolkodik, hasznalhatatlan.
  const CODE_TS = readFileSync(join(ROOT, 'src', 'web', 'routes', 'code.ts'), 'utf8')
  const PS1 = readFileSync(join(ROOT, 'scripts', 'windows', 'marvin-code-worker.ps1'), 'utf8')

  it('a claim valasza is viszi a kereseket', () => {
    const from = CODE_TS.indexOf("path === '/api/code/tasks/claim'")
    expect(from, 'nincs meg a claim vegpont').toBeGreaterThan(0)
    const body = CODE_TS.slice(from, CODE_TS.indexOf('const taskMatch', from))
    expect(body.includes('takeFolderBrowseRequests()'), 'a claim nem adja ki a kereseket').toBe(true)
    expect(body.includes('browseRequests'), 'a claim valaszaban nincs browseRequests mezo').toBe(true)
  })

  it('a keres akkor is kimegy, ha EPPEN NINCS munka', () => {
    // A tallozas fuggetlen a feladatoktol: egy uresjaratban levo gepen is
    // valaszolnia kell. Ezert a mezot a `task: null` agBAN is ki kell adni --
    // az `extra` a kettos ag KOZOS resze, tehat a kiadas a szetagazas ELOTT all.
    const from = CODE_TS.indexOf("path === '/api/code/tasks/claim'")
    const body = CODE_TS.slice(from, CODE_TS.indexOf('const taskMatch', from))
    const take = body.indexOf('takeFolderBrowseRequests()')
    const branch = body.indexOf('if (!task) {')
    expect(take, 'nincs kiadas a claim-ben').toBeGreaterThan(0)
    expect(take, 'a kiadas a "nincs munka" ag UTAN all -- uresjaratban nem menne ki').toBeLessThan(branch)
  })

  it('a vegrehajto a gyors ciklusban is kiszolgalja', () => {
    expect(PS1.includes('$claim.browseRequests'), 'a fo ciklus nem nezi a claim kereseit').toBe(true)
    // A LASSU ag SZANDEKOSAN megmarad: ha a claim-hivas elakad, a tallozas
    // nem hal meg, csak lassabb lesz. Ket csatorna egy funkcióra -- ez itt
    // nem duplikatum, hanem tartalek.
    expect(PS1.includes('$resp.browseRequests'), 'a jelentes agan eltunt a tartalek').toBe(true)
  })
})

describe('Windows-utak: a szerver Linuxon fut, de Windows-utakat szamol', () => {
  it('a meghajto gyokerebol nincs feljebb', () => {
    expect(windowsParent('C:\\')).toBeNull()
    expect(windowsParent('C:')).toBeNull()
  })

  it('egy szinttel feljebb', () => {
    expect(windowsParent('C:\\Projects\\TradingBot')).toBe('C:\\Projects')
    expect(windowsParent('C:\\Projects')).toBe('C:\\')
  })

  it('a zaro jel nem szamit', () => {
    expect(windowsParent('C:\\Projects\\TradingBot\\')).toBe('C:\\Projects')
  })

  it('UNC-megoszto gyokerebol sincs feljebb', () => {
    expect(windowsParent('\\\\gep\\megoszto')).toBeNull()
    expect(windowsParent('\\\\gep\\megoszto\\proj')).toBe('\\\\gep\\megoszto')
  })

  it('ures utra null, nem osszeomlas', () => {
    expect(windowsParent('')).toBeNull()
    expect(windowsParent('   ')).toBeNull()
  })

  it('a megjeleno nev az utolso szegmens, meghajtonal maga a gyoker', () => {
    expect(displayName('C:\\Projects\\TradingBot')).toBe('TradingBot')
    expect(displayName('C:\\')).toBe('C:\\')
    expect(displayName('C:')).toBe('C:\\')
  })
})
