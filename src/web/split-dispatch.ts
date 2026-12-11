// POST /api/context-broker/split-dispatch -- the parallel hand-out (#1057 / #1070, plan v15: H1-H5).
//
// The issuing agent sends the parts it split a job into. The SYSTEM reads the live availability, keeps the first part
// for the dispatcher, hands every further part to the next available agent, and writes the split on the card.
//
// What is different from the first version (each point is a plan item, see the plan v15):
//   H1  the caller is the agent named by its OWN key (auth { kind: 'agent' }); a name in the body grants nothing.
//   H4  only the effective broker (resolveEffectiveBroker) may hand out.
//   H3  a durable request row (split_dispatches): replaying the same requestId never sends twice. Order: authenticate,
//       read and validate the body (no DB write), ONE synchronous BEGIN IMMEDIATE transaction that claims the request,
//       THEN the availability await, THEN one transaction per sent part. A failure before the first send aborts the row.
//   H5  every part has its own claim row (kind 'split' / 'split-part'); claimCardWork is never used, so a renewal can
//       never swallow a part. A lost race on the recipient's claim keeps the part with the dispatcher (recipient_busy).
//   H2  one constant response shape.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { getDb, createAgentMessage, notifyAgentMessageCreated, addKanbanComment } from '../db.js'
import { ownerLang, uiString } from '../owner-lang.js'
import { abandonExpiredDispatch, ensureSplitSchema } from '../split-schema.js'
import { cardComment, partMessage, planSplit, type PartAssignment, type SplitPlan, type WorkPart } from '../work-split.js'
import { currentAvailability } from './agent-availability-watch.js'
import type { BrokerRoles } from '../context-broker.js'
import { CARD_CLAIM_TTL_MS, LIVE_SQL, checkCardWork, releaseClaimById, resolveCardRefs, type CardRef } from './card-work-guard.js'
import { readBrokerConfig, resolveEffectiveBroker } from './context-broker-store.js'

/** A request that has not renewed its lease for this long is considered abandoned (its process died). */
export const SPLIT_LEASE_MS = 30_000
/** The availability read may not hold a request longer than this. */
export const AVAILABILITY_CAP_MS = 20_000
/** A cardless part stays "live" (blocks an identical re-issue) this long, like a card claim. */
export const CARDLESS_PART_TTL_MS = CARD_CLAIM_TTL_MS

const BOOT_ID = randomBytes(6).toString('hex')
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/

/** Human sentences, Hungarian fallbacks. The same keys exist in web/lang/hu.js and web/lang/en.js. */
export const SPLIT_MESSAGES: Record<string, string> = {
  'split.err.not_dispatcher': 'Ezt csak a kiadó ügynök kérheti a saját kulcsával – végezd el egyedül.',
  'split.err.dispatcher_mismatch': 'A kérésben megadott kiadó nem egyezik a kulcsod gazdájával – végezd el egyedül.',
  'split.err.not_broker': 'Most nem te vagy a munkát kiadó ügynök, ezért nem osztasz ki munkát – végezd el egyedül.',
  'split.err.bad_json': 'A kérést nem lehetett beolvasni (hibás JSON).',
  'split.err.bad_request': 'A kérés hibás: adj meg legalább egy részt, és mindegyiknek legyen címe (title) és leírása (brief).',
  'split.err.bad_request_id': 'A requestId csak betű, szám, kötőjel és alsó vonal lehet, 1–64 karakter.',
  'split.err.request_taken': 'Ez a requestId már más kiosztáshoz tartozik – használj újat.',
  'split.err.request_conflict': 'Ezzel a requestId-val már más tartalmú kiosztás indult – használj új requestId-t.',
  'split.err.request_running': 'Ez a kiosztás még fut. Várd meg a végét; ne küldd el újra.',
  'split.err.request_abandoned': 'Ez a kiosztás félbeszakadt. Ami elment, az a válaszban van; a folytatáshoz küldj ÚJ requestId-t és add meg a continues mezőt.',
  'split.err.continues_invalid': 'A folytatandó kiosztás nem található, nem a tiéd, vagy nem szakadt félbe.',
  'split.err.duplicate_part': 'Ez a rész már elment az előző kiosztásban – ne küldd el újra, csak a hiányzó részeket.',
  'split.err.card_busy': 'Erre a kártyára már fut egy kiosztás, vagy valaki dolgozik rajta – végezd el egyedül, vagy kérd a tulajdonost a feloldásra.',
  'split.err.card_check_failed': 'A kártya foglaltságát most nem sikerült megmérni – végezd el egyedül.',
  'split.err.unavailable': 'A munkakiosztás nem sikerült, semmi nem ment el – végezd el egyedül.',
  'split.err.failed': 'A munkakiosztás nem sikerült, végezd el egyedül.',
  'split.err.card_busy_claim': 'Erre a kártyára {holder} foglalása él ({kind}, {ref}, #{id}), ezért most nem osztható ki – végezd el egyedül, vagy a tulajdonos a kártyán a feloldó gombbal oldhatja fel.',
  'split.err.timeout': 'Az elérhetőség lekérdezése {sec} másodpercen belül nem válaszolt, semmi nem ment el – végezd el egyedül.',
  'split.err.lease_expired': 'A kiosztás túl sokáig tartott ({sec} másodpercnél tovább), semmi nem ment el – végezd el egyedül.',
  'split.reissued.released': 'Korábban már kiadva ({prev} kapta); a foglalását {time}-kor feloldották. Az előző munka állapota ismeretlen.',
  'split.reissued.expired': 'Korábban már kiadva ({prev} kapta); a foglalása {time}-kor lejárt. Az előző munka állapota ismeretlen.',
  'split.comment.reissued': '{n}. rész (előző kiosztás: {request}): {text}',
}

function say(key: string, params?: Record<string, string | number>): string {
  const fallback = (SPLIT_MESSAGES[key] ?? key).replace(/\{(\w+)\}/g, (m, name: string) => (params && name in params ? String(params[name]) : m))
  return uiString(key, params, fallback, ownerLang())
}

export interface SplitHttpResult {
  status: number
  body: Record<string, unknown>
}

function fail(status: number, error: string, key: string, extra: Record<string, unknown> = {}): SplitHttpResult {
  return { status, body: { ok: false, error, message: say(key), ...extra } }
}

function normalize(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase()
}

/** The identity of a part: same title and brief (whitespace and case ignored) = same part. */
export function partKey(part: WorkPart): string {
  return createHash('sha256').update(`${normalize(part.title)}\n${normalize(part.brief)}`).digest('hex')
}

function textField(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * The live hand-out of one part, in its own scope (plan v15 H5, T3.34, T3.49). A card part lives exactly as long as
 * its claim row does, within its card; a cardless part has its own expiry, per dispatcher. The two never block each other.
 */
function liveHandOut(caller: string, card: CardRef | null, key: string, now: number): { request_id: string; idx: number; to_agent: string } | undefined {
  const db = getDb()
  const row = card
    ? db.prepare(`SELECT p.request_id, p.idx, p.to_agent FROM split_parts p WHERE p.card_id = ? AND p.part_key = ?
        AND EXISTS (SELECT 1 FROM card_work_claims WHERE card_work_claims.id = p.claim_id AND ${LIVE_SQL})`).get(card.cardId, key, now)
    : db.prepare(`SELECT request_id, idx, to_agent FROM split_parts WHERE card_id IS NULL AND dispatcher = ? AND part_key = ? AND ${LIVE_SQL}`).get(caller, key, now)
  return row as { request_id: string; idx: number; to_agent: string } | undefined
}

interface DispatchRow {
  request_id: string
  dispatcher: string
  card_id: string | null
  status: 'running' | 'done' | 'abandoned' | 'aborted'
  owner_token: string
  lease_until: number
  parts_json: string
  response_json: string | null
  continues: string | null
}

interface SentPartRow {
  idx: number
  to_agent: string
  message_id: number
}

function sentList(requestId: string): { index: number; to: string; messageId: number }[] {
  const rows = getDb().prepare('SELECT idx, to_agent, message_id FROM split_parts WHERE request_id = ? ORDER BY idx').all(requestId) as SentPartRow[]
  return rows.map((r) => ({ index: r.idx, to: r.to_agent, messageId: r.message_id }))
}

/** The parts of a request that have no part row yet (the dispatcher's own first part is never "remaining"). */
function remainingList(requestId: string, partsJson: string): { index: number; title: string }[] {
  let parts: WorkPart[] = []
  try { parts = JSON.parse(partsJson) as WorkPart[] } catch { return [] }
  const sent = new Set(sentList(requestId).map((x) => x.index))
  return parts.map((part, index) => ({ index, title: part.title })).filter((x) => x.index >= 1 && !sent.has(x.index))
}

class FenceLost extends Error {}
class PartKept extends Error {
  constructor(public reason: 'recipient_busy' | 'duplicate_part', message: string) { super(message) }
}

export interface Reissued { requestId: string; to: string; messageId: number; reason: 'released' | 'expired'; at: number; message: string }

/** Test seams: a child process (kill / freeze tests) cannot mock modules, so it passes these in. */
export interface SplitDeps {
  availability?: () => Promise<Awaited<ReturnType<typeof currentAvailability>>>
  broker?: string
  roles?: BrokerRoles
  /** Runs inside a part's transaction, after its rows are written (a throw rolls the part back). */
  insidePart?: (index: number) => void
  /** Runs after a part's transaction committed, before its notification. */
  afterPart?: (index: number) => void
}

export type PartReason = 'recipient_busy' | 'duplicate_part' | 'delivery_failed'

export interface AssignmentOut {
  index: number
  title: string
  intendedTo: string
  to: string
  kind: 'self' | 'handed' | 'kept'
  messageId: number | null
  error: string | null
  reason: PartReason | null
  reissued: Reissued | null
}

interface Parsed {
  requestId: string
  continues: string | null
  parts: WorkPart[]
  cardToken: string
}

function parseBody(raw: unknown, caller: string): { ok: true; value: Parsed } | { ok: false; result: SplitHttpResult } {
  const body = (raw && typeof raw === 'object' ? raw : {}) as { dispatcher?: unknown; card?: unknown; parts?: unknown; requestId?: unknown; continues?: unknown }
  if (typeof body.dispatcher === 'string' && body.dispatcher.trim() && body.dispatcher.trim() !== caller) {
    return { ok: false, result: fail(403, 'dispatcher_mismatch', 'split.err.dispatcher_mismatch') }
  }
  let requestId: string
  if (body.requestId === undefined || body.requestId === null || body.requestId === '') requestId = randomUUID()
  else if (typeof body.requestId === 'string' && ID_RE.test(body.requestId)) requestId = body.requestId
  else return { ok: false, result: fail(400, 'bad_request_id', 'split.err.bad_request_id') }
  let continues: string | null = null
  if (body.continues !== undefined && body.continues !== null && body.continues !== '') {
    if (typeof body.continues !== 'string' || !ID_RE.test(body.continues) || body.continues === requestId) {
      return { ok: false, result: fail(400, 'bad_request_id', 'split.err.bad_request_id') }
    }
    continues = body.continues
  }
  const rawParts = Array.isArray(body.parts) ? body.parts : []
  const parts: WorkPart[] = rawParts
    .map((p) => ({ title: textField((p as WorkPart)?.title), brief: textField((p as WorkPart)?.brief) }))
    .filter((p) => p.title && p.brief)
  if (parts.length === 0 || parts.length !== rawParts.length) return { ok: false, result: fail(400, 'bad_request', 'split.err.bad_request') }
  const cardToken = typeof body.card === 'string' || typeof body.card === 'number' ? String(body.card).trim() : ''
  return { ok: true, value: { requestId, continues, parts, cardToken } }
}

type Gate =
  | { go: false; result: SplitHttpResult }
  | { go: true; ownerToken: string; card: CardRef | null; ignoreClaimIds: number[] }

/** Step 2: ONE synchronous BEGIN IMMEDIATE transaction. No await may happen inside. */
function claimRequest(caller: string, p: Parsed): Gate {
  const db = getDb()
  const run = db.transaction((): Gate => {
    const now = Date.now()
    const existing = db.prepare('SELECT * FROM split_dispatches WHERE request_id = ?').get(p.requestId) as DispatchRow | undefined
    const partsJson = JSON.stringify(p.parts)
    if (existing) {
      if (existing.dispatcher !== caller) return { go: false, result: fail(409, 'request_taken', 'split.err.request_taken') }
      if (existing.parts_json !== partsJson && existing.status !== 'aborted') return { go: false, result: fail(409, 'request_conflict', 'split.err.request_conflict') }
      if (existing.status === 'running' && abandonExpiredDispatch(db, p.requestId, now)) existing.status = 'abandoned'
      if (existing.status === 'done' && existing.response_json) {
        return { go: false, result: { status: 200, body: { ...(JSON.parse(existing.response_json) as Record<string, unknown>), replayed: true } } }
      }
      if (existing.status === 'running') return { go: false, result: fail(409, 'request_running', 'split.err.request_running', { requestId: p.requestId, sent: sentList(p.requestId), remainingParts: remainingList(p.requestId, existing.parts_json) }) }
      if (existing.status === 'abandoned') return { go: false, result: fail(409, 'request_abandoned', 'split.err.request_abandoned', { requestId: p.requestId, sent: sentList(p.requestId), remainingParts: remainingList(p.requestId, existing.parts_json) }) }
      // 'aborted': nothing was sent, the same requestId may start again below.
    }

    // A running request whose lease ran out holds no card any more.
    const cardRef = p.cardToken ? resolveCardRefs(/^\d+$/.test(p.cardToken) ? `#${p.cardToken}` : p.cardToken)[0] ?? null : null
    if (cardRef) {
      const dead = db.prepare("SELECT request_id FROM split_dispatches WHERE card_id = ? AND status = 'running' AND lease_until < ?").all(cardRef.cardId, now) as { request_id: string }[]
      for (const d of dead) abandonExpiredDispatch(db, d.request_id, now)
    }

    // Continuing an abandoned request (plan v7): the whole continues-chain counts as own history. Its sent parts are
    // not sent again and its claims are not a clash. Every link must be abandoned, ours and about the same card.
    const ignoreClaimIds: number[] = []
    if (p.continues) {
      const invalid = (): Gate => ({ go: false, result: fail(409, 'continues_invalid', 'split.err.continues_invalid') })
      const sentKeys = new Set<string>()
      const seen = new Set<string>([p.requestId])
      let link: string | null = p.continues
      while (link) {
        if (seen.has(link)) return invalid()
        seen.add(link)
        abandonExpiredDispatch(db, link, now)
        const prev = db.prepare('SELECT * FROM split_dispatches WHERE request_id = ?').get(link) as DispatchRow | undefined
        if (!prev || prev.dispatcher !== caller || prev.status !== 'abandoned' || prev.card_id !== (cardRef?.cardId ?? null)) return invalid()
        const prevParts = db.prepare('SELECT part_key, claim_id FROM split_parts WHERE request_id = ?').all(link) as { part_key: string; claim_id: number | null }[]
        for (const r of prevParts) {
          sentKeys.add(r.part_key)
          if (r.claim_id !== null) ignoreClaimIds.push(r.claim_id)
        }
        const prevClaim = db.prepare("SELECT id FROM card_work_claims WHERE holder = ? AND kind = 'split' AND ref = ?").all(caller, link) as { id: number }[]
        ignoreClaimIds.push(...prevClaim.map((r) => r.id))
        link = prev.continues
      }
      if (p.parts.some((part) => sentKeys.has(partKey(part)))) {
        const prev = db.prepare('SELECT parts_json FROM split_dispatches WHERE request_id = ?').get(p.continues) as { parts_json: string }
        return { go: false, result: fail(409, 'duplicate_part', 'split.err.duplicate_part', { sent: sentList(p.continues), remainingParts: remainingList(p.continues, prev.parts_json) }) }
      }
    }

    if (cardRef) {
      const verdict = checkCardWork(cardRef.token, { skipLanded: true, ignoreHolder: caller, ignoreClaimIds })
      if (verdict.kind === 'active') {
        const blockers = verdict.claims.map((c) => ({ id: c.id, holder: c.holder, kind: c.kind, ref: c.ref }))
        const first = blockers[0]
        const result = fail(409, 'card_busy', 'split.err.card_busy', { blockers })
        if (first) result.body.message = say('split.err.card_busy_claim', { holder: first.holder, kind: first.kind, ref: first.ref ?? '-', id: first.id })
        return { go: false, result }
      }
      if (verdict.kind === 'unknown') return { go: false, result: fail(503, 'card_check_failed', 'split.err.card_check_failed') }
    }

    const duplicates = p.parts
      .map((part, index) => ({ index, title: part.title, live: liveHandOut(caller, cardRef, partKey(part), now) }))
      .filter((x) => x.live !== undefined)
      .map((x) => ({ index: x.index, title: x.title, requestId: x.live!.request_id, to: x.live!.to_agent }))
    if (duplicates.length > 0) return { go: false, result: fail(409, 'duplicate_part', 'split.err.duplicate_part', { duplicates, scope: cardRef ? 'card' : 'dispatcher' }) }

    const ownerToken = randomBytes(12).toString('hex')
    try {
      if (existing) {
        db.prepare("UPDATE split_dispatches SET status = 'running', owner_token = ?, lease_until = ?, parts_json = ?, card_id = ?, boot_id = ?, updated_at = ?, continues = ? WHERE request_id = ?")
          .run(ownerToken, now + SPLIT_LEASE_MS, partsJson, cardRef?.cardId ?? null, BOOT_ID, now, p.continues, p.requestId)
      } else {
        db.prepare("INSERT INTO split_dispatches (request_id, dispatcher, card_id, status, owner_token, lease_until, parts_json, boot_id, created_at, updated_at, continues) VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?)")
          .run(p.requestId, caller, cardRef?.cardId ?? null, ownerToken, now + SPLIT_LEASE_MS, partsJson, BOOT_ID, now, now, p.continues)
      }
    } catch (err) {
      // The partial UNIQUE index: another request is running on this card.
      if (err instanceof Error && /UNIQUE/i.test(err.message)) return { go: false, result: fail(409, 'card_busy', 'split.err.card_busy') }
      throw err
    }
    if (cardRef) {
      db.prepare("INSERT INTO card_work_claims (card_id, holder, kind, ref, created_at, expires_at) VALUES (?, ?, 'split', ?, ?, ?)")
        .run(cardRef.cardId, caller, p.requestId, now, now + CARD_CLAIM_TTL_MS)
    }
    return { go: true, ownerToken, card: cardRef, ignoreClaimIds }
  })
  return run.immediate()
}

/** A failure before the first send: the request becomes 'aborted' and the dispatcher's own claim is released. */
function abortRequest(requestId: string, ownerToken: string, caller: string): void {
  const db = getDb()
  db.transaction(() => {
    const now = Date.now()
    const changed = db.prepare("UPDATE split_dispatches SET status = 'aborted', updated_at = ? WHERE request_id = ? AND owner_token = ? AND status = 'running'").run(now, requestId, ownerToken).changes
    if (changed === 0) return
    const claims = db.prepare("SELECT id FROM card_work_claims WHERE holder = ? AND kind = 'split' AND ref = ? AND released_at IS NULL").all(caller, requestId) as { id: number }[]
    for (const c of claims) releaseClaimById(c.id)
  }).immediate()
}

class AvailabilityTimeout extends Error {}

async function availabilityWithCap(read: () => Promise<Awaited<ReturnType<typeof currentAvailability>>>): Promise<Awaited<ReturnType<typeof currentAvailability>>> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      read(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new AvailabilityTimeout('availability timeout')), AVAILABILITY_CAP_MS) }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** Step 3, one part: fence, duplicate check, claim, message, part row, lease renewal -- all or nothing. */
function reissueInfo(caller: string, card: CardRef | null, key: string): Reissued | null {
  const db = getDb()
  // Same scope as liveHandOut: per card for a card part, per dispatcher for a cardless one.
  const before = (card
    ? db.prepare(`SELECT p.request_id, p.to_agent, p.message_id, c.released_at, c.expires_at FROM split_parts p JOIN card_work_claims c ON c.id = p.claim_id
        WHERE p.card_id = ? AND p.part_key = ? ORDER BY p.id DESC LIMIT 1`).get(card.cardId, key)
    : db.prepare('SELECT request_id, to_agent, message_id, released_at, expires_at FROM split_parts WHERE card_id IS NULL AND dispatcher = ? AND part_key = ? ORDER BY id DESC LIMIT 1').get(caller, key)
  ) as { request_id: string; to_agent: string; message_id: number; released_at: number | null; expires_at: number } | undefined
  if (!before) return null
  const reason = before.released_at !== null ? 'released' : 'expired'
  const at = before.released_at ?? before.expires_at
  const time = new Date(at).toLocaleString(ownerLang() === 'en' ? 'en-GB' : 'hu-HU')
  return { requestId: before.request_id, to: before.to_agent, messageId: before.message_id, reason, at, message: say(`split.reissued.${reason}`, { prev: before.to_agent, time }) }
}

function sendPart(caller: string, requestId: string, ownerToken: string, total: number, a: PartAssignment, card: CardRef | null, key: string, ignoreClaimIds: number[], insidePart?: (index: number) => void) {
  const db = getDb()
  let reissued: Reissued | null = null
  const run = db.transaction(() => {
    const now = Date.now()
    reissued = null
    const row = db.prepare('SELECT status, owner_token, lease_until FROM split_dispatches WHERE request_id = ?').get(requestId) as { status: string; owner_token: string; lease_until: number } | undefined
    // A lease that ran out is never revived, not even by its owner (plan v5).
    if (!row || row.status !== 'running' || row.owner_token !== ownerToken || row.lease_until < now) throw new FenceLost()
    // Checked again per part: two requests running side by side both pass the check made when they started.
    if (liveHandOut(caller, card, key, now)) throw new PartKept('duplicate_part', say('split.err.duplicate_part'))
    // The same part handed out before whose hold is over: this is a re-issue, and the answer says so.
    reissued = reissueInfo(caller, card, key)
    let claimId: number | null = null
    // A card part carries no expiry of its own: its claim does (plan v8).
    let expiresAt: number | null = now + CARDLESS_PART_TTL_MS
    if (card) {
      const busy = (db.prepare(`SELECT id FROM card_work_claims WHERE card_id = ? AND holder = ? AND ${LIVE_SQL}`).all(card.cardId, a.to, now) as { id: number }[])
        .some((c) => !ignoreClaimIds.includes(c.id))
      if (busy) throw new PartKept('recipient_busy', `${a.to} dolgozik már ezen a kártyán.`)
      expiresAt = null
      claimId = Number(db.prepare("INSERT INTO card_work_claims (card_id, holder, kind, ref, created_at, expires_at) VALUES (?, ?, 'split-part', ?, ?, ?)")
        .run(card.cardId, a.to, `${requestId}:${a.index}`, now, now + CARD_CLAIM_TTL_MS).lastInsertRowid)
    }
    const msg = createAgentMessage(caller, a.to, partMessage(caller, total, a, card ? `#${card.seq}` : null), null, null, false, { redirect: false, splitRef: `${requestId}:${a.index}` })
    db.prepare('INSERT INTO split_parts (dispatcher, card_id, part_key, request_id, idx, to_agent, message_id, created_at, claim_id, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(caller, card?.cardId ?? null, key, requestId, a.index, a.to, msg.id, now, claimId, expiresAt)
    insidePart?.(a.index)
    db.prepare('UPDATE split_dispatches SET lease_until = ?, updated_at = ? WHERE request_id = ?').run(now + SPLIT_LEASE_MS, now, requestId)
    return msg
  })
  const msg = run.immediate()
  return { msg, reissued: reissued as Reissued | null }
}

export async function runSplitDispatch(caller: string, rawBody: unknown, deps: SplitDeps = {}): Promise<SplitHttpResult> {
  const parsed = parseBody(rawBody, caller)
  if (!parsed.ok) return parsed.result
  const p = parsed.value

  // H4: only the effective broker hands out.
  if ((deps.broker ?? resolveEffectiveBroker().effective) !== caller) return fail(403, 'not_broker', 'split.err.not_broker')

  const db = getDb()
  ensureSplitSchema(db)
  let gate: Gate
  try {
    gate = claimRequest(caller, p)
  } catch (err) {
    return fail(500, 'failed', 'split.err.failed', { detail: err instanceof Error ? err.message : String(err) })
  }
  if (!gate.go) return gate.result
  const { ownerToken, card, ignoreClaimIds } = gate
  const abandoned = (): SplitHttpResult => {
    db.transaction(() => abandonExpiredDispatch(db, p.requestId, Date.now())).immediate()
    const own = db.prepare('SELECT parts_json FROM split_dispatches WHERE request_id = ?').get(p.requestId) as { parts_json: string } | undefined
    return fail(409, 'request_abandoned', 'split.err.request_abandoned', { requestId: p.requestId, sent: sentList(p.requestId), remainingParts: remainingList(p.requestId, own?.parts_json ?? '[]') })
  }

  let plan: SplitPlan
  try {
    const availability = await availabilityWithCap(deps.availability ?? currentAvailability)
    plan = planSplit(p.parts, caller, availability, deps.roles ?? readBrokerConfig().roles)
  } catch (err) {
    try { abortRequest(p.requestId, ownerToken, caller) } catch { /* the lease expiry still frees the card */ }
    const result = fail(503, 'unavailable', 'split.err.unavailable', { requestId: p.requestId, detail: err instanceof Error ? err.message : String(err) })
    if (err instanceof AvailabilityTimeout) result.body.message = say('split.err.timeout', { sec: AVAILABILITY_CAP_MS / 1000 })
    return result
  }

  // Plan v5: right after the await, renew the lease or stop. Nothing has been sent yet.
  const renewedAt = Date.now()
  let renewed: number
  try {
    renewed = db.prepare("UPDATE split_dispatches SET lease_until = ?, updated_at = ? WHERE request_id = ? AND owner_token = ? AND status = 'running' AND lease_until >= ?")
      .run(renewedAt + SPLIT_LEASE_MS, renewedAt, p.requestId, ownerToken, renewedAt).changes
  } catch (err) {
    // E.g. another connection holds the database. Nothing has been sent yet.
    try { abortRequest(p.requestId, ownerToken, caller) } catch { /* the lease expiry still frees the card */ }
    return fail(503, 'unavailable', 'split.err.unavailable', { requestId: p.requestId, detail: err instanceof Error ? err.message : String(err) })
  }
  if (renewed === 0) {
    const row = db.prepare('SELECT status, owner_token FROM split_dispatches WHERE request_id = ?').get(p.requestId) as { status: string; owner_token: string } | undefined
    if (row?.status !== 'running' || row.owner_token !== ownerToken) return abandoned()
    // Nobody took it over and nothing went out: abort, so the card is free again.
    abortRequest(p.requestId, ownerToken, caller)
    const result = fail(503, 'lease_expired', 'split.err.lease_expired', { requestId: p.requestId })
    result.body.message = say('split.err.lease_expired', { sec: SPLIT_LEASE_MS / 1000 })
    return result
  }

  const failed: Record<string, string> = {}
  const out: AssignmentOut[] = plan.assignments.map((a) => ({
    index: a.index, title: a.part.title, intendedTo: a.to, to: a.to, kind: a.kind, messageId: null, error: null, reason: null, reissued: null,
  }))
  const total = plan.assignments.length
  let sent = 0
  let fenceLost = false
  for (const a of plan.assignments) {
    if (a.kind !== 'handed') continue
    const slot = out[a.index]!
    try {
      const done = sendPart(caller, p.requestId, ownerToken, total, a, card, partKey(a.part), ignoreClaimIds, deps.insidePart)
      const msg = done.msg
      deps.afterPart?.(a.index)
      notifyAgentMessageCreated(msg)
      slot.messageId = msg.id
      slot.reissued = done.reissued
      sent++
    } catch (err) {
      if (err instanceof FenceLost) { fenceLost = true; break }
      const text = err instanceof Error ? err.message : String(err)
      slot.kind = 'kept'
      slot.to = caller
      slot.error = text
      slot.reason = err instanceof PartKept ? err.reason : 'delivery_failed'
      failed[String(a.index)] = text
    }
  }
  if (fenceLost) return abandoned()

  // Card comment: its failure never undoes the hand-out; the answer says whether it was written.
  let commentWritten = false
  let commentError: string | null = null
  if (card) {
    try {
      const notes = out.filter((o) => o.reissued && !o.error).map((o) => say('split.comment.reissued', { n: o.index + 1, request: o.reissued!.requestId, text: o.reissued!.message }))
      addKanbanComment(card.cardId, caller, cardComment(caller, plan, failed) + (notes.length ? `\n${notes.join('\n')}` : ''))
      commentWritten = true
    } catch (err) {
      commentError = err instanceof Error ? err.message : String(err)
    }
  }

  const body = {
    ok: true,
    requestId: p.requestId,
    assignments: out,
    sent,
    failed,
    reissued: out.filter((o) => o.reissued && !o.error).map((o) => ({ index: o.index, title: o.title, to: o.to, previous: o.reissued })),
    recipients: plan.recipients,
    card: card ? { seq: card.seq, id: card.cardId } : null,
    cardComment: { written: commentWritten, error: commentError },
  }
  try {
    db.prepare("UPDATE split_dispatches SET status = 'done', response_json = ?, sent_json = ?, updated_at = ? WHERE request_id = ? AND owner_token = ? AND status = 'running'")
      .run(JSON.stringify(body), JSON.stringify(sentList(p.requestId)), Date.now(), p.requestId, ownerToken)
  } catch { /* the answer is still correct; a replay then reports the row as running/abandoned */ }
  return { status: 200, body }
}
