import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, basename } from 'node:path'
import { serveFile, MIME, acceptsGzip, gzipFileCached, etagMatches } from '../http-helpers.js'
import { PROJECT_ROOT, BRAND_NAME } from '../../config.js'
import type { RouteContext } from './types.js'

// Substitute the configured brand into the PWA manifest's user-visible fields
// (name/short_name) so an install that sets BRAND_NAME shows its own name on
// the installed home-screen icon. Replaces only those two quoted string values
// in place, preserving the file's exact formatting (whitespace + trailing
// newline), so a stock install (brandName == the shipped default) serves the
// file BYTE-FOR-BYTE unchanged. Keyed on the exact `"name"` / `"short_name"`
// keys (the `"name"` rule cannot match `"short_name"`). Pure + side-effect-free
// so it is provable independent of the request pipeline; a manifest missing the
// keys is returned untouched rather than throwing.
export function buildManifest(raw: string, brandName: string): string {
  return raw
    .replace(/^(\s*"name"\s*:\s*)"[^"]*"/m, (_m, p: string) => `${p}${JSON.stringify(`${brandName} Dashboard`)}`)
    .replace(/^(\s*"short_name"\s*:\s*)"[^"]*"/m, (_m, p: string) => `${p}${JSON.stringify(brandName)}`)
}

// Returns a short version token derived from a web asset's mtime+size so the
// asset URL changes whenever the file changes, busting browser cache.
function assetVersion(webDir: string, fileName: string): string {
  try {
    const s = statSync(join(webDir, fileName))
    return `${s.mtimeMs.toString(36)}-${s.size.toString(36)}`
  } catch {
    return '0'
  }
}

/** A teljes felület egyetlen verzió-bélyege, a négy kiszolgált eszközből.
 *
 *  Boss, 2026-08-20: "A mi valtozott tetel lista gomb nem mukodik." A
 *  kiszolgáló oldalon minden rendben volt (valódi böngészőben lemérve: a
 *  lista megnyílt, 112 tétellel) -- a nyitva hagyott lapja futtatta a tegnapi
 *  app.js-t. A friss index.html-ből megkapta az ÚJ gombot, de a hozzá tartozó
 *  kód nem volt benne, így a kattintásra nem történt semmi, és ezt kívülről
 *  semmi nem árulta el.
 *
 *  Ebből a bélyegből tudja a betöltött lap megállapítani, hogy közben új
 *  változat került ki, és szólni tud. Szándékosan ugyanaz a négy eszköz, ami
 *  az index.html ETag-jében is szerepel: egy forrásból, hogy a kettő ne
 *  csúszhasson szét. */
export function appShellVersion(webDir: string): string {
  return [
    assetVersion(webDir, 'app.js'),
    assetVersion(webDir, 'style.css'),
    assetVersion(webDir, 'lang/hu.js'),
    assetVersion(webDir, 'lang/en.js'),
    assetVersion(webDir, 'workbench.js'),
    assetVersion(webDir, 'workbench.css'),
    assetVersion(webDir, 'backup.js'),
    assetVersion(webDir, 'vscode-setup.js'),
  ].join('-')
}

// WordPress child-theme-szerű felülíró réteg (kártya #67, dec7b061): egy fork
// SOSE módosítsa a tracked web/app.js és web/style.css fájlokat, hogy upstream
// pull-nál nulla legyen az ütközés. Aki mégis saját CSS/JS-t akar, azt a
// (gitignore-olt, tehát sosem commitolt) web/custom.css és web/custom.js
// fájlba teszi -- ha egyik sincs jelen, a kimenő HTML BYTE-FOR-BYTE ugyanaz,
// mint felülíró réteg nélkül (fresh install: a fájlok nem léteznek, tehát ez a
// függvény nem-op). A custom.js az app.js UTÁN fut (monkey-patch minta: a
// core előbb definiálja a window.* globálékat, a custom felülírhatja őket).
export function injectCustomOverrides(html: string, webDir: string): string {
  let out = html
  if (existsSync(join(webDir, 'custom.css'))) {
    out = out.replace(
      /<\/head>/,
      `  <link rel="stylesheet" href="/custom.css?v=${assetVersion(webDir, 'custom.css')}">\n</head>`,
    )
  }
  if (existsSync(join(webDir, 'custom.js'))) {
    out = out.replace(
      /<\/body>/,
      `  <script src="/custom.js?v=${assetVersion(webDir, 'custom.js')}"></script>\n</body>`,
    )
  }
  return out
}

function serveIndexHtml(ctx: RouteContext, webDir: string): void {
  const { req, res } = ctx
  try {
    const filePath = join(webDir, 'index.html')
    const s = statSync(filePath)
    // Every versioned asset token is part of the index ETag: a cached
    // index.html must be invalidated whenever any rewritten ?v= URL changes.
    // A custom.css/custom.js verziója is bekerül, hogy egy felülíró réteg
    // szerkesztése is érvénytelenítse a gyorsítótárazott index.html-t --
    // hiányukban assetVersion konstans '0'-t ad, tehát fresh installon ez a
    // két tag nem változtatja meg a viselkedést, csak egy fix "-0-0" toldalékot ad.
    // index.html is ~380KB of markup and was sent uncompressed on every full
    // load (#377); gzip shrinks it ~8x. The gzip variant gets its own "-gz"
    // ETag (same scheme as serveFile) so a cache never hands a gzipped body to
    // a client that did not ask for one.
    const wantGzip = acceptsGzip(req)
    const baseTag = `${s.mtimeMs}-${s.size}-${assetVersion(webDir, 'app.js')}-${assetVersion(webDir, 'style.css')}-${assetVersion(webDir, 'lang/hu.js')}-${assetVersion(webDir, 'lang/en.js')}-${assetVersion(webDir, 'custom.css')}-${assetVersion(webDir, 'custom.js')}-${assetVersion(webDir, 'workbench.js')}-${assetVersion(webDir, 'workbench.css')}-${assetVersion(webDir, 'backup.js')}-${assetVersion(webDir, 'vscode-setup.js')}`
    const etag = wantGzip ? `"${baseTag}-gz"` : `"${baseTag}"`
    if (etagMatches(req.headers['if-none-match'], etag)) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache', Vary: 'Accept-Encoding' })
      res.end()
      return
    }
    const html = readFileSync(filePath, 'utf-8')
      .replace(
        /(<script\s+src=")\/app\.js(")/,
        `$1/app.js?v=${assetVersion(webDir, 'app.js')}$2`,
      )
      // style.css gets the same ?v= cache-busting as app.js so both can be
      // served with a long max-age (see tryHandleStatic below).
      .replace(
        /(<link\s+rel="stylesheet"\s+href=")\/style\.css(")/,
        `$1/style.css?v=${assetVersion(webDir, 'style.css')}$2`,
      )
      // lang/*.js get the same ?v= cache-busting so they too can be served with
      // a long max-age (see tryHandleStatic below) instead of revalidating on
      // every load.
      .replace(
        /(<script\s+src=")\/lang\/hu\.js(")/,
        `$1/lang/hu.js?v=${assetVersion(webDir, 'lang/hu.js')}$2`,
      )
      .replace(
        /(<script\s+src=")\/lang\/en\.js(")/,
        `$1/lang/en.js?v=${assetVersion(webDir, 'lang/en.js')}$2`,
      )
      // AI Munkapad (#336): ugyanaz a ?v= cache-bustolas, mint az app.js-nel --
      // enelkul egy nyitva hagyott lap a regi Munkapad-kodot futtatna.
      .replace(
        /(<script\s+src=")\/workbench\.js(")/,
        `$1/workbench.js?v=${assetVersion(webDir, 'workbench.js')}$2`,
      )
      // #396: a Mentes lap sajat szkriptje -- ugyanaz a ?v= cache-bustolas.
      .replace(
        /(<script\s+src=")\/backup\.js(")/,
        `$1/backup.js?v=${assetVersion(webDir, 'backup.js')}$2`,
      )
      .replace(
        /(<script\s+src=")\/vscode-setup\.js(")/,
        `$1/vscode-setup.js?v=${assetVersion(webDir, 'vscode-setup.js')}$2`,
      )
      .replace(
        /(<link\s+rel="stylesheet"\s+href=")\/workbench\.css(")/,
        `$1/workbench.css?v=${assetVersion(webDir, 'workbench.css')}$2`,
      )
      // Bake the iOS home-screen label into apple-mobile-web-app-title so an
      // installed PWA shows the configured main-agent name (BRAND_NAME), not the
      // bundled "Marveen" default. Done server-side (not JS) so it is reliable
      // at "Add to Home Screen" time regardless of script timing.
      .replace(
        /(<meta name="apple-mobile-web-app-title" content=")[^"]*(">)/,
        `$1${escapeAttr(BRAND_NAME)}$2`,
      )
    const html2 = injectCustomOverrides(html, webDir)
    const body = wantGzip ? gzipFileCached(filePath, etag, Buffer.from(html2, 'utf-8')) : html2
    res.writeHead(200, {
      'Content-Type': MIME['.html'],
      ETag: etag,
      'Cache-Control': 'no-cache',
      Vary: 'Accept-Encoding',
      ...(wantGzip ? { 'Content-Encoding': 'gzip' } : {}),
    })
    res.end(body)
  } catch {
    res.writeHead(404); res.end('Not found')
  }
}

// Resolve the stored main-agent avatar's MIME type (null if none stored, so we
// keep the static fallback icons). Mirrors the /api/marveen/avatar route's
// extension probe order.
function detectAvatarType(): string | null {
  for (const ext of ['.png', '.jpg', '.jpeg', '.webp']) {
    if (existsSync(join(PROJECT_ROOT, 'store', `marveen-avatar${ext}`))) return MIME[ext]
  }
  return null
}

function escapeAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

// Allowlist for the /avatars/ and /icons/ single-segment filename (the same NAME_RE + basename() guard as routes/docs.ts).
// Together with the basename() check it blocks path traversal (../, absolute paths, nested segments). Extensions
// cover every file shipped under web/avatars (png + gallery.html) and web/icons (png); defense-in-depth, the
// pathname is already WHATWG-normalized upstream. (Upstream #2741.)
const STATIC_NAME_RE = /^[A-Za-z0-9._-]+\.(png|jpg|jpeg|webp|svg|ico|html)$/

export async function tryHandleStatic(ctx: RouteContext, webDir: string): Promise<boolean> {
  const { req, res, path } = ctx

  // A betöltött lap ezt kérdezi meg időnként: "ugyanaz a felület megy még,
  // amivel elindultam?" Ha nem, kiír egy csíkot, hogy töltse újra -- különben
  // egy nyitva hagyott lapon a NEM MŰKÖDŐ régi kód fut, miközben a friss
  // index.html már az új gombokat mutatja. No-store: pont ezen a válaszon nem
  // szabad gyorsítótárnak lennie, mert akkor sosem venné észre a változást.
  if (path === '/api/app-version') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    // `app` külön is: a lap ezt tudja összevetni a SAJÁT script-tagjának ?v=
    // címkéjével, tehát a betöltés pillanatához méri magát. Enélkül csak az
    // első lekérdezéshez tudna viszonyítani, és egy két lekérdezés közé eső
    // telepítés észrevétlen maradna.
    res.end(JSON.stringify({ v: appShellVersion(webDir), app: assetVersion(webDir, 'app.js') }))
    return true
  }

  if (path === '/' || path === '/index.html') { serveIndexHtml(ctx, webDir); return true }
  // app.js/style.css URLs are versioned (?v=mtime-size, rewritten into
  // index.html above), so a long max-age is safe: any content change produces
  // a new URL. index.html itself stays no-cache.
  if (path === '/style.css') { serveFile(req, res, join(webDir, 'style.css'), { cacheSeconds: 86400 }); return true }
  if (path === '/app.js') { serveFile(req, res, join(webDir, 'app.js'), { cacheSeconds: 86400 }); return true }
  // AI Munkapad (#336): sajat, verziozott eszkozei -- ugyanaz a hosszu max-age.
  if (path === '/workbench.js') { serveFile(req, res, join(webDir, 'workbench.js'), { cacheSeconds: 86400 }); return true }
  if (path === '/workbench.css') { serveFile(req, res, join(webDir, 'workbench.css'), { cacheSeconds: 86400 }); return true }
  // #396: a Beallitasok -> Mentes lap kodja. Enelkul a fajl 404-et adott, a
  // window.renderBackupPanel sosem jott letre, es a Mentes lap URES maradt --
  // az onellenorzes "mentes kulcsa" sora is egy ures oldalra vitt (Boss, TG
  // 6550, 2026-09-26).
  if (path === '/backup.js') { serveFile(req, res, join(webDir, 'backup.js'), { cacheSeconds: 86400 }); return true }
  if (path === '/vscode-setup.js') { serveFile(req, res, join(webDir, 'vscode-setup.js'), { cacheSeconds: 86400 }); return true }
  // Felülíró réteg (kártya #67): gitignore-olt, opcionális fájlok. Csak akkor
  // kerülnek 200-at adva kiszolgálásra, ha ténylegesen léteznek -- fresh
  // installon (nincs custom.css/js) ez a két ág 404-et ad, de az index.html
  // sosem hivatkozik rájuk (injectCustomOverrides fent), tehát a böngésző meg
  // sem kéri őket.
  if (path === '/custom.css') {
    const p = join(webDir, 'custom.css')
    if (existsSync(p)) { serveFile(req, res, p, { cacheSeconds: 86400 }); return true }
    res.writeHead(404); res.end(); return true
  }
  if (path === '/custom.js') {
    const p = join(webDir, 'custom.js')
    if (existsSync(p)) { serveFile(req, res, p, { cacheSeconds: 86400 }); return true }
    res.writeHead(404); res.end(); return true
  }
  if (path === '/manifest.json') {
    // Brand the manifest (name/short_name -> BRAND_NAME, byte-preserving for the
    // shipped default via buildManifest) and, when a main-agent avatar is stored,
    // repoint the install icons at the live avatar so the home-screen / PWA icon
    // matches the browser favicon (<link rel="icon" href="/api/marveen/avatar">).
    // The declared icon MIME type is detected from the stored file -- Chrome drops
    // icons whose type lies. Falls back to the static manifest if anything fails.
    try {
      const branded = buildManifest(readFileSync(join(webDir, 'manifest.json'), 'utf-8'), BRAND_NAME)
      const avatarType = detectAvatarType()
      if (!avatarType) {
        res.writeHead(200, { 'Content-Type': 'application/manifest+json', 'Cache-Control': 'no-cache' })
        res.end(branded)
      } else {
        const manifest = JSON.parse(branded)
        manifest.icons = [
          { src: '/api/marveen/avatar', sizes: '192x192', type: avatarType, purpose: 'any' },
          { src: '/api/marveen/avatar', sizes: '512x512', type: avatarType, purpose: 'any' },
        ]
        res.writeHead(200, { 'Content-Type': 'application/manifest+json', 'Cache-Control': 'no-cache' })
        res.end(JSON.stringify(manifest))
      }
    } catch {
      serveFile(req, res, join(webDir, 'manifest.json'))
    }
    return true
  }
  if (path === '/sw.js') { serveFile(req, res, join(webDir, 'sw.js')); return true }
  // #504: the Univer spreadsheet grid (bundled by tools/univer-build, committed). Fixed
  // allowlist, loaded on demand when a table is opened. no-cache: ETag/304 revalidation.
  if (path === '/vendor/univer/univer.js' || path === '/vendor/univer/univer.css') {
    serveFile(req, res, join(webDir, 'vendor', 'univer', path.slice('/vendor/univer/'.length)))
    return true
  }
  // #409: the offline notice the service worker stores and shows when the phone
  // cannot reach this machine. Fetched with cache:'reload' at worker install.
  if (path === '/offline.html') { serveFile(req, res, join(webDir, 'offline.html')); return true }

  if (path.startsWith('/lang/')) {
    const langFile = path.replace('/lang/', '')
    // Allowlist: only the two known language files (no path traversal).
    if (langFile === 'hu.js' || langFile === 'en.js') {
      // Versioned ?v= URLs (rewritten into index.html), so a long max-age is
      // safe: any content change produces a new URL.
      serveFile(req, res, join(webDir, 'lang', langFile), { cacheSeconds: 86400 })
      return true
    }
    res.writeHead(404); res.end()
    return true
  }

  if (path.startsWith('/avatars/')) {
    const avatarFile = path.replace('/avatars/', '')
    if (!STATIC_NAME_RE.test(avatarFile) || basename(avatarFile) !== avatarFile) {
      res.writeHead(404); res.end()
      return true
    }
    const avatarPath = join(webDir, 'avatars', avatarFile)
    if (existsSync(avatarPath)) { serveFile(req, res, avatarPath, { cacheSeconds: 3600 }); return true }
    res.writeHead(404); res.end()
    return true
  }

  if (path.startsWith('/icons/')) {
    const iconFile = path.replace('/icons/', '')
    if (!STATIC_NAME_RE.test(iconFile) || basename(iconFile) !== iconFile) {
      res.writeHead(404); res.end()
      return true
    }
    const iconPath = join(webDir, 'icons', iconFile)
    if (existsSync(iconPath)) { serveFile(req, res, iconPath, { cacheSeconds: 3600 }); return true }
    res.writeHead(404); res.end()
    return true
  }

  return false
}
