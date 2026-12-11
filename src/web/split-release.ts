// Owner-only release endpoints of the parallel hand-out (#1057 / #1070, plan v15).
//
//   POST /api/kanban/<card>/release-claims                        force-release the live claims on one card
//   POST /api/context-broker/split-dispatch/<requestId>/release-parts   release the cardless parts of one hand-out
//
// Both use the ONE shared requireOwner() below, and both call it FIRST: before the body is read, before the card or
// the request is resolved, before any database read of claims and before any write or log entry. A 403 therefore
// changes nothing and does not reveal whether the card or request exists.
//
// Owner = the existing system_owner model (src/owner-model.ts, canApproveSpecs): a logged-in dashboard SESSION whose
// user is the designated owner and is not disabled. A name in the request body grants nothing. With no owner
// designated yet, canApproveSpecs is false for everyone, so both endpoints answer 403 until the owner exists.
//
// The log records ONLY an actual state change: the call that really releases >= 1 row writes exactly one log row, in
// the same BEGIN IMMEDIATE transaction as the release (a rollback loses both). A repeat call that releases nothing
// answers 200 with zero changed rows and writes no log row. 403/404/409 log nothing.
import { getDb } from '../db.js'
import { canApproveSpecs, getSystemOwner } from '../owner-model.js'
import { ownerLang, uiString } from '../owner-lang.js'
import { abandonExpiredDispatch, ensureSplitSchema } from '../split-schema.js'
import { LIVE_SQL, resolveCardRefs } from './card-work-guard.js'
import { reqLang } from './http-helpers.js'
import type { RouteContext } from './routes/types.js'

export type OwnerCheck = { ok: true; username: string } | { ok: false; status: 403; error: string; message: string }

type Lang = ReturnType<typeof ownerLang>

function say(key: string, fallbackHu: string, lang: Lang = ownerLang()): string {
  return uiString(key, undefined, fallbackHu, lang)
}

/** The single owner check both release endpoints use. Looks only at the authenticated session, re-reads the DB each call. */
export function requireOwner(ctx: Pick<RouteContext, 'auth'> & Partial<Pick<RouteContext, 'req' | 'url'>>): OwnerCheck {
  if (canApproveSpecs(ctx.auth)) return { ok: true, username: String(ctx.auth!.user) }
  // These sentences reach the screen, so they follow the language of the UI that asked.
  const lang: Lang = ctx.req ? reqLang(ctx.req, ctx.url) : ownerLang()
  if (getSystemOwner() === null) {
    return { ok: false, status: 403, error: 'no_owner', message: say('split.owner.none', 'Még nincs kijelölt tulajdonos.', lang) }
  }
  return { ok: false, status: 403, error: 'owner_only', message: say('split.owner.not_owner', 'Ezt csak a rendszer tulajdonosa teheti meg.', lang) }
}

export interface ReleaseResult {
  status: 200 | 404 | 409
  body: Record<string, unknown>
}

export interface ReleaseHooks {
  /** Test seam: runs inside the transaction after the release and before the log row (a throw must roll both back). */
  afterRelease?: () => void
  /** Test seam: runs inside the transaction after the log row. */
  afterLog?: () => void
  /** Language of the UI that asked; the install language when absent. */
  lang?: Lang
}

function logRow(username: string, endpoint: string, target: string, changed: number, now: number): void {
  getDb().prepare('INSERT INTO split_release_log (at, username, endpoint, target, rows_changed) VALUES (?, ?, ?, ?, ?)').run(Math.floor(now / 1000), username, endpoint, target, changed)
}

/** Releases every live claim on one card (the owner's "force"). The rows stay; only released_at is set. */
export function releaseCardClaims(cardRefText: string, username: string, hooks: ReleaseHooks = {}): ReleaseResult {
  const db = getDb()
  ensureSplitSchema(db)
  const card = resolveCardRefs(/^\d+$/.test(cardRefText) ? `#${cardRefText}` : cardRefText)[0]
  if (!card) return { status: 404, body: { ok: false, error: 'card_not_found', message: say('split.release.card_not_found', 'Ez a kártya nem található.', hooks.lang) } }
  const run = db.transaction(() => {
    const now = Date.now()
    const live = db.prepare(`SELECT id FROM card_work_claims WHERE card_id = ? AND ${LIVE_SQL}`).all(card.cardId, now) as { id: number }[]
    // Only the claim rows change: a card part has no release of its own (plan v8).
    const released: number[] = []
    for (const c of live) {
      if (db.prepare('UPDATE card_work_claims SET released_at = ? WHERE id = ? AND released_at IS NULL').run(now, c.id).changes > 0) released.push(c.id)
    }
    const changed = released.length
    hooks.afterRelease?.()
    if (changed > 0) logRow(username, 'release-claims', card.cardId, changed, now)
    hooks.afterLog?.()
    return released
  })
  const released = run.immediate()
  return { status: 200, body: { ok: true, card: { seq: card.seq, id: card.cardId }, changed: released.length, released } }
}

/** Releases the not-yet-released CARDLESS parts of one hand-out. Messages and part rows stay. */
export function releaseSplitParts(requestId: string, username: string, hooks: ReleaseHooks = {}): ReleaseResult {
  const db = getDb()
  ensureSplitSchema(db)
  const run = db.transaction((): ReleaseResult => {
    // A dead request (lease ran out) is not "still running": without this its cardless parts could never be released.
    abandonExpiredDispatch(db, requestId, Date.now())
    const row = db.prepare('SELECT status FROM split_dispatches WHERE request_id = ?').get(requestId) as { status: string } | undefined
    if (!row) return { status: 404, body: { ok: false, error: 'request_not_found', message: say('split.release.request_not_found', 'Ilyen azonosítójú munkakiosztás nem található.', hooks.lang) } }
    if (row.status === 'running') return { status: 409, body: { ok: false, error: 'request_running', message: say('split.release.running', 'Ez a munkakiosztás még fut, a részei nem oldhatók fel.', hooks.lang) } }
    const now = Date.now()
    const changed = db.prepare(`UPDATE split_parts SET released_at = ? WHERE request_id = ? AND card_id IS NULL AND ${LIVE_SQL}`).run(now, requestId, now).changes
    hooks.afterRelease?.()
    if (changed > 0) logRow(username, 'release-parts', requestId, changed, now)
    hooks.afterLog?.()
    return { status: 200, body: { ok: true, requestId, changed } }
  })
  return run.immediate()
}
