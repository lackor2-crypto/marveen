/**
 * ANTHROPIC PROVIDER (kanban #336, 2. fazis, spec 7 + 0.2 + 20).
 *
 * EGY UT: A TULAJDONOS SAJAT ELOFIZETESE (`claude -p`, a fiok OAuth-loginjaval).
 * Ez az, ami a spec 0.2-t egyaltalan ertelmesse teszi: a kozos 5 oras keretet
 * CSAK az elofizetes-alapu hivas fogyasztja, tehat csak ezt van ertelme egy
 * kozos UsageManagerrel kapuzni. A telepites kimondott szabalya is ez
 * (`life-inbox-ai.ts`: "Never a paid API").
 *
 * A korabbi masodik ut (sajat Anthropic API-kulcs, `WORKBENCH_ANTHROPIC_API_KEY`)
 * a tulajdonos dontesere (#404, TG 6527 "1A") TELJESEN kikerult: nincs
 * beallitas, nincs mezo, nincs fizetos hivas. Egy korabban eltarolt kulcsot a
 * beallitas-tar ismeretlen kulcskent figyelmen kivul hagy. A `via: api_key`
 * tipus (provider.ts) es a megjelenitese MARAD: a regi beszelgetes-sorok igy
 * olvashatok maradnak, uj ilyen sor nem keletkezik.
 *
 * MODELL: configbol (`WORKBENCH_MODEL`, alapbol a telepites sajat
 * alapertelmezett modellje). Semmi beegetett modell-id.
 *
 * A gyerekfolyamat kornyezetebol ugyanazokat a valtozokat vesszuk ki, mint a
 * `life-inbox-ai.ts`: egy CLI-hivas nem csuszhat at egy fizetos vegpontra
 * csak azert, mert a kornyezetben ott felejtettek egy kulcsot.
 */
import { agentLoginMissing } from '../web/agent-login-missing.js'
import { activeYearKeyFile, yearKeyProcessEnv } from '../web/claude-year-key.js'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAIN_AGENT_ID, DEFAULT_AGENT_MODEL, OLLAMA_URL } from '../config.js'
import { getEffectiveSettingValue } from '../settings-store.js'
import { tryResolveFromPath } from '../platform.js'
import { resolveAgentConfigDir } from '../web/claude-plans.js'
import { detectsUsageLimit } from '../model-fallback.js'
import { workbenchAccounts, workbenchAccountStatuses } from './accounts.js'
import { getSecret } from '../web/vault.js'
import { GLM_BASE_URL, GLM_FAST_MODEL, GLM_TIMEOUT_MS, GLM_VAULT_KEY, isGlmModel } from '../web/glm-models.js'
import { resolveOpenRouterModel } from '../web/openrouter-models.js'
import { isValidModelId } from '../model-id.js'
import { msg } from './messages.js'
import type { AIAvailability, AICallRequest, AIChunk, AIProvider, AIVia } from './provider.js'

/** Egy valasz felso hatara. Egy interaktiv beszelgetes-fordulo, nem konyv. */
const CALL_TIMEOUT_MS = 180_000

/** Amit egy CLI-hivas kornyezetebol kiveszunk (fizetos/idegen vegpont ellen). */
export const STRIPPED_ENV = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'OPENROUTER_API_KEY',
]

/** A configbol jovo modell. Ures beallitas = a telepites alapertelmezettje. */
export function workbenchModel(): string {
  const v = String(getEffectiveSettingValue('WORKBENCH_MODEL') ?? '').trim()
  return v || DEFAULT_AGENT_MODEL
}

/** A fo agens Claude-configkonyvtara, ha van bejelentkezes. `null`, ha nincs. */
export function loggedInConfigDir(agent = MAIN_AGENT_ID): string | null {
  try {
    // #1008: a credentials file left behind by a sign-out is not a login.
    if (agentLoginMissing(agent)) return null
    const dir = resolveAgentConfigDir(agent).configDir || join(homedir(), '.claude')
    return existsSync(join(dir, '.credentials.json')) || activeYearKeyFile(dir) ? dir : null
  } catch {
    return null
  }
}

/** Egy kimenet-sor a CLI stream-json modjabol -> szovegdarab, ha van benne. */
export function textFromStreamLine(line: string): { text?: string; whole?: boolean; done?: boolean; limit?: boolean; error?: string } | null {
  const s = line.trim()
  if (!s) return null
  let j: any
  try { j = JSON.parse(s) } catch { return null }
  if (!j || typeof j !== 'object') return null
  // Reszleges darab (--include-partial-messages).
  if (j.type === 'stream_event' && j.event?.type === 'content_block_delta' && typeof j.event.delta?.text === 'string') {
    return { text: j.event.delta.text }
  }
  if (j.type === 'content_block_delta' && typeof j.delta?.text === 'string') return { text: j.delta.text }
  // Egesz asszisztens-uzenet. `whole`: a --include-partial-messages mellett
  // ugyanez a szoveg MAR megjott darabokban -- a hivo dont (#401).
  if (j.type === 'assistant' && Array.isArray(j.message?.content)) {
    const text = j.message.content.filter((b: any) => b?.type === 'text' && typeof b.text === 'string').map((b: any) => b.text).join('')
    return text ? { text, whole: true } : null
  }
  // Zaro sor.
  if (j.type === 'result') {
    if (j.is_error && typeof j.result === 'string' && /\blimit\b/i.test(j.result)) return { limit: true }
    if (j.is_error) return { error: typeof j.result === 'string' ? j.result : 'unknown error' }
    return { done: true }
  }
  return null
}

/**
 * A CLI a --include-partial-messages mellett MINDKETTOT kuldi: a darabokat
 * (content_block_delta) ES a zaro egesz uzenetet ({type:'assistant'}). Ha
 * mindkettot tovabbadjuk, a valasz duplan jon, es a tool-hivas JSON-ja
 * ertelmezhetetlen lesz (#401). Az egesz uzenet csak akkor megy tovabb, ha
 * elotte egyetlen darab sem jott hozza (delta nelkuli futas = tartalek).
 */
export function makeCliTextFilter(): (ev: { text?: string; whole?: boolean }) => string | null {
  let deltaSinceWhole = false
  return (ev) => {
    if (!ev.text) return null
    if (!ev.whole) { deltaSinceWhole = true; return ev.text }
    const dup = deltaSinceWhole
    deltaSinceWhole = false
    return dup ? null : ev.text
  }
}

/**
 * A HETI/5-ORAS LIMIT-BANNER NEM VALASZ (kanban #426).
 *
 * A mert eset (2026-09-27, Boss + kepernyokep): egy fiok, aminek a HETI kerete
 * elfogyott, a `claude -p` stream-jeben nem `is_error result`-kent, hanem
 * ASSZISZTENS SZOVEGKENT kuldi vissza a bannert ("You've hit your weekly limit
 * - resets Sep 28, 9pm"). A Munkapad ezt VALASZKENT jelenitette meg (az "Agens"
 * buborekban, felolvaso gombbal), es mivel emitted>0 lett, az orchestrator
 * fiokvalto fallbackja (`outcome==limit && emitted==0`) sosem tuzelt -- a
 * lackor3 heti limitjenel megallt, ahelyett hogy a lackor2-vel folytatta volna.
 *
 * Ez a kapu a KEZDO szoveget visszatartja addig, amig el nem donti, hogy az a
 * limit-banner-e (`detectsUsageLimit`, ugyanaz a NARROW minta, amit a flotta
 * pane-figyeloje hasznal) vagy valodi valasz. Ha banner: `limit`-et jelez (a
 * szoveget NEM engedi ki) -> az orchestrator masik ELO fiokra valt. Ha valodi
 * valasz: `holdMax` karakter utan (vagy a folyam vegen) kiengedi, es onnantol
 * darabonkent tovabbfolyik. A visszatartas EGYSZERI, csak a valasz elejere hat.
 *
 * `holdMax` bosegesen a leghosszabb ismert banner folott van, de eleg kicsi
 * ahhoz, hogy egy valodi valasz elso megjeleneset ne kesleltesse erezhetoen.
 */
export interface UsageLimitTextGate {
  /** Egy (mar dedupolt) szovegdarab. `emit` = ez most kimehet; `limit` = a
   *  darab a limit-bannerbe tartozik, ne menjen ki, a hivo valtson fiokot. */
  feed(text: string): { emit?: string; limit?: boolean }
  /** A folyam vege: a meg vissza nem engedett (nem-banner) szoveg, vagy null. */
  flush(): string | null
  /** Kiderult-e, hogy a valasz limit-banner. */
  readonly limited: boolean
}

export function makeUsageLimitTextGate(holdMax = 200): UsageLimitTextGate {
  let held = ''
  let decided: null | 'text' | 'limit' = null
  return {
    feed(text: string) {
      if (decided === 'limit') return {}
      if (decided === 'text') return { emit: text }
      held += text
      if (detectsUsageLimit(held)) { decided = 'limit'; held = ''; return { limit: true } }
      if (held.length >= holdMax) { decided = 'text'; const out = held; held = ''; return { emit: out } }
      return {}
    },
    flush() {
      if (decided !== null) return null
      const out = held
      held = ''
      decided = 'text'
      return out || null
    },
    get limited() { return decided === 'limit' },
  }
}

/** A promptba fuzott beszelgetes: a CLI egy bemenetet kap. */
export function renderConversation(req: AICallRequest): string {
  const lines: string[] = []
  for (const m of req.messages) {
    lines.push(m.role === 'user' ? `USER:\n${m.content}` : `ASSISTANT:\n${m.content}`)
  }
  lines.push('ASSISTANT:')
  return lines.join('\n\n')
}

type Spawner = typeof spawn

let spawner: Spawner = spawn
/** Csak teszthez: a gyerekfolyamat-inditas cserelese. `null` visszaallitja. */
export function setSpawnerForTest(s: Spawner | null): void { spawner = s || spawn }

async function* streamViaCli(req: AICallRequest, configDir: string, model: string, via: AIVia, extraEnv?: NodeJS.ProcessEnv): AsyncIterable<AIChunk> {
  const bin = tryResolveFromPath('claude')
  if (!bin) {
    yield { kind: 'error', code: 'not_configured', detail: 'claude CLI not found on PATH' }
    return
  }
  const cwd = mkdtempSync(join(tmpdir(), 'marveen-workbench-'))
  const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CONFIG_DIR: configDir }
  for (const k of STRIPPED_ENV) delete env[k]
  Object.assign(env, yearKeyProcessEnv(configDir))
  if (extraEnv) Object.assign(env, extraEnv)
  const args = [
    '-p', '--model', model,
    '--tools', '', '--setting-sources', 'project', '--no-session-persistence',
    '--output-format', 'stream-json', '--include-partial-messages', '--verbose',
    '--system-prompt', req.system,
  ]

  const child = spawner(bin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
  const queue: AIChunk[] = []
  let resolveWait: (() => void) | null = null
  let finished = false
  let sawText = false
  let stderr = ''
  // #426: az elso szoveget a limit-banner-kapun engedjuk at. Ha banner, a
  // `limit` mar kiment es a kesobbi zaro sor nem irhat felul egy masik okot.
  let pushedTerminal = false
  const limitGate = makeUsageLimitTextGate()

  const push = (c: AIChunk): void => { queue.push(c); resolveWait?.(); resolveWait = null }
  const finish = (): void => { finished = true; resolveWait?.(); resolveWait = null }

  const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* mar halott */ } }, CALL_TIMEOUT_MS)
  const onAbort = (): void => { try { child.kill('SIGKILL') } catch { /* mar halott */ } }
  req.signal?.addEventListener('abort', onAbort, { once: true })

  let buf = ''
  const pickText = makeCliTextFilter()
  child.stdout?.on('data', (d: Buffer) => {
    buf += d.toString('utf-8')
    let nl: number
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl)
      buf = buf.slice(nl + 1)
      const ev = textFromStreamLine(line)
      if (!ev) continue
      if (ev.text) {
        const text = pickText(ev)
        if (!text) continue
        const g = limitGate.feed(text)
        if (g.limit) {
          // A banner NEM megy ki valaszkent: limitet jelzunk, hogy az
          // orchestrator masik ELO fiokra valtson (#426).
          pushedTerminal = true
          push({ kind: 'error', code: 'limit', detail: 'the account reported its usage limit' })
        } else if (g.emit) { sawText = true; push({ kind: 'text', text: g.emit }) }
      } else if (ev.limit) {
        if (!limitGate.limited) { pushedTerminal = true; push({ kind: 'error', code: 'limit', detail: 'the provider reported its usage limit' }) }
      } else if (ev.error) {
        // Egy addig visszatartott (nem-banner) reszlet ne vesszen el.
        const tail = limitGate.flush()
        if (tail) { sawText = true; push({ kind: 'text', text: tail }) }
        pushedTerminal = true
        push({ kind: 'error', code: 'failed', detail: ev.error })
      }
    }
  })
  child.stderr?.on('data', (d: Buffer) => { if (stderr.length < 2000) stderr += d.toString('utf-8') })
  child.on('error', (e: Error) => { push({ kind: 'error', code: 'failed', detail: e.message }); finish() })
  child.on('close', () => {
    clearTimeout(timer)
    req.signal?.removeEventListener('abort', onAbort)
    try { rmSync(cwd, { recursive: true, force: true }) } catch { /* mar nincs */ }
    // A meg vissza nem engedett (nem-banner) valasz a folyam vegen kimegy.
    const tail = limitGate.flush()
    if (tail) { sawText = true; push({ kind: 'text', text: tail }) }
    if (sawText) push({ kind: 'done', model, via })
    // SOSE talalgatjuk az okot: ami a stderr-ben all, azt adjuk tovabb. Ha mar
    // kuldtunk zaro chunkot (limit/hiba), nem irunk fol egy masodikat -- egy
    // trailing 'no_answer' felulirna a limitet, es elmaradna a fiokvaltas.
    else if (!pushedTerminal) push({ kind: 'error', code: 'no_answer', detail: stderr.trim().slice(0, 500) || 'the provider produced no output' })
    finish()
  })
  child.stdin?.end(renderConversation(req))

  while (true) {
    while (queue.length) {
      const c = queue.shift() as AIChunk
      yield c
      if (c.kind === 'done' || c.kind === 'error') { if (finished && !queue.length) return }
    }
    if (finished) return
    await new Promise<void>((r) => { resolveWait = r })
  }
}

/**
 * Third-party routes (#455): the same `claude -p` runner pointed at an
 * Anthropic-compatible endpoint -- exactly how the fleet launches GLM /
 * DeepSeek / OpenRouter / Ollama agents (web/agent-process.ts), so the
 * Workbench offers every model the fleet can run. A vault key never leaves the
 * server: it goes into the child's environment only. A separate config dir
 * keeps the owner's Claude OAuth login out of the call.
 *
 * Ollama (a local tag such as `qwen3.6:27b`) needs no key; its address is the
 * install's OLLAMA_URL. Whether it answers is checked BEFORE the call: the CLI
 * would otherwise retry a dead address for minutes and then say nothing useful.
 */
export type WorkbenchRoute = 'claude' | 'glm' | 'deepseek' | 'openrouter' | 'ollama' | 'unsupported'
export type ThirdPartyRoute = 'glm' | 'deepseek' | 'openrouter' | 'ollama'

interface RouteSpec {
  /** null = no key (local Ollama). */
  vaultKey: string | null
  baseUrl: string
  account: string
  detail: string
  fastModel?: string
  timeoutMs?: string
}

const DEEPSEEK_VAULT_KEY = 'DEEPSEEK_API_KEY'
const OPENROUTER_VAULT_KEY = 'openrouter-fleet-key'

const ROUTE_SPECS: Record<ThirdPartyRoute, RouteSpec> = {
  glm: { vaultKey: GLM_VAULT_KEY, baseUrl: GLM_BASE_URL, account: 'zai-glm', detail: 'Z.ai GLM Coding Plan', fastModel: GLM_FAST_MODEL, timeoutMs: GLM_TIMEOUT_MS },
  deepseek: { vaultKey: DEEPSEEK_VAULT_KEY, baseUrl: 'https://api.deepseek.com/anthropic', account: 'deepseek', detail: 'DeepSeek' },
  openrouter: { vaultKey: OPENROUTER_VAULT_KEY, baseUrl: 'https://openrouter.ai/api', account: 'openrouter', detail: 'OpenRouter' },
  ollama: { vaultKey: null, baseUrl: OLLAMA_URL, account: 'ollama', detail: 'Ollama' },
}

/** Same classification order as the fleet launcher (agent-process.ts). `model` is already resolved. */
export function workbenchRoute(model: string): WorkbenchRoute {
  if (model.startsWith('claude-')) return 'claude'
  if (model.startsWith('deepseek-')) return 'deepseek'
  if (isGlmModel(model)) return 'glm'
  if (model.includes('/')) return 'openrouter'
  // What is left is a local Ollama tag, as in the fleet. A malformed id routes nowhere.
  return isValidModelId(model) ? 'ollama' : 'unsupported'
}

/** The stored value -> the concrete id the runner uses (`openrouter-auto:<tier>` is resolved). */
export function effectiveWorkbenchModel(): string { return resolveOpenRouterModel(workbenchModel()) }

export type RouteLaunch =
  | { ok: true; account: string; detail: string; env: Record<string, string> }
  | { ok: false; keyFor: string; detail: string }

/** The child environment of a third-party route -- ONE place for the per-turn
 *  assistant call and the live full-agent session. */
export function thirdPartyLaunch(route: ThirdPartyRoute, model: string): RouteLaunch {
  const spec = ROUTE_SPECS[route]
  // Ollama accepts any token; the fleet sends the same placeholder.
  const key = spec.vaultKey === null ? 'ollama' : getSecret(spec.vaultKey)
  if (key === null) return { ok: false, keyFor: spec.detail, detail: `no ${spec.detail} key in the vault (${spec.vaultKey})` }
  const env: Record<string, string> = {
    ANTHROPIC_AUTH_TOKEN: key,
    ANTHROPIC_BASE_URL: spec.baseUrl,
    ANTHROPIC_MODEL: model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: model,
    // Background (haiku-class) calls would otherwise ask the endpoint for a Claude model it does not have.
    ANTHROPIC_DEFAULT_HAIKU_MODEL: spec.fastModel ?? model,
  }
  if (spec.timeoutMs) env.API_TIMEOUT_MS = spec.timeoutMs
  return { ok: true, account: spec.account, detail: spec.detail, env }
}

/** Does the local Ollama answer? `null` = yes; otherwise the ACTUAL error, never a guessed one. */
type OllamaProbe = (url: string) => Promise<string | null>
const realOllamaProbe: OllamaProbe = async (url) => {
  try {
    const r = await fetch(`${url}/api/tags`, { signal: AbortSignal.timeout(3000) })
    return r.ok ? null : `HTTP ${r.status} ${r.statusText}`.trim()
  } catch (e) {
    const err = e as Error & { cause?: { code?: string } }
    return err.cause?.code ? `${err.message} (${err.cause.code})` : (err.message || String(e))
  }
}
let ollamaProbe: OllamaProbe = realOllamaProbe
/** Csak teszthez: az Ollama-elerhetoseg mereset cserelese. `null` visszaallitja. */
export function setOllamaProbeForTest(p: OllamaProbe | null): void { ollamaProbe = p || realOllamaProbe }

/** The install's Ollama address and whether it answers now (`null` = it does). */
export async function ollamaUnreachable(): Promise<{ url: string; error: string } | null> {
  const error = await ollamaProbe(OLLAMA_URL)
  return error === null ? null : { url: OLLAMA_URL, error }
}

/**
 * How the live full-agent session (#434) runs the CHOSEN model. Claude: the
 * login picks the account; `--model` only when the owner chose one (empty =
 * the account's own default, as before). Other routes: the same environment
 * as the per-turn call, no Claude login at all.
 */
export type LiveModelLaunch =
  | { kind: 'claude'; model: string | null }
  | { kind: 'route'; route: ThirdPartyRoute; model: string; account: string; env: Record<string, string> }
  | { kind: 'unavailable'; route: WorkbenchRoute; model: string; detail: string }

export function liveModelLaunch(): LiveModelLaunch {
  const chosen = String(getEffectiveSettingValue('WORKBENCH_MODEL') ?? '').trim()
  const model = effectiveWorkbenchModel()
  const route = workbenchRoute(model)
  if (route === 'claude') return { kind: 'claude', model: chosen ? model : null }
  if (route === 'unsupported') return { kind: 'unavailable', route, model, detail: `model ${model} is not a valid model id` }
  const l = thirdPartyLaunch(route, model)
  return l.ok
    ? { kind: 'route', route, model, account: l.account, env: l.env }
    : { kind: 'unavailable', route, model, detail: l.detail }
}

function streamViaRoute(req: AICallRequest, model: string, route: ThirdPartyRoute): AsyncIterable<AIChunk> {
  const launch = thirdPartyLaunch(route, model)
  return (async function* () {
    if (!launch.ok) {
      yield { kind: 'error', code: 'not_configured', detail: launch.detail } as AIChunk
      return
    }
    if (route === 'ollama') {
      const down = await ollamaUnreachable()
      if (down) {
        yield { kind: 'error', code: 'failed', detail: msg('ollama_unreachable', req.lang, down) } as AIChunk
        return
      }
    }
    const dir = mkdtempSync(join(tmpdir(), `marveen-workbench-${route}-`))
    try {
      yield* streamViaCli(req, dir, model, { kind: 'account', account: launch.account }, launch.env)
    } finally {
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
    }
  })()
}

export const anthropicProvider: AIProvider = {
  id: 'anthropic',

  model(): string { return effectiveWorkbenchModel() },

  availability(): AIAvailability {
    const model = effectiveWorkbenchModel()
    const route = workbenchRoute(model)
    if (route === 'unsupported') {
      return { available: false, reason: 'not_configured', detail: `model ${model} is not a valid model id` }
    }
    if (route !== 'claude') {
      // Ollama has no key: whether it runs is measured at call time (a sync check cannot ask it).
      const l = thirdPartyLaunch(route, model)
      return l.ok
        ? { available: true, detail: l.detail }
        : { available: false, reason: 'not_configured', detail: `no ${ROUTE_SPECS[route].detail} key in the vault`, keyFor: l.keyFor }
    }
    const dir = loggedInConfigDir()
    // #878: a signed-in account at its limit is still a signed-in account (the limit sentence says so); only NO login is "no account".
    if (dir || workbenchAccounts().length || workbenchAccountStatuses().length) return { available: true, detail: 'signed-in Claude account' }
    return { available: false, reason: 'not_configured', detail: 'no signed-in Claude account' }
  },

  stream(req: AICallRequest): AsyncIterable<AIChunk> {
    const model = effectiveWorkbenchModel()
    const route = workbenchRoute(model)
    if (route === 'unsupported') {
      return (async function* () {
        yield { kind: 'error', code: 'not_configured', detail: `model ${model} is not a valid model id` } as AIChunk
      })()
    }
    if (route !== 'claude') return streamViaRoute(req, model, route)
    const account = String(req.account || '').trim() || MAIN_AGENT_ID
    const dir = loggedInConfigDir(account)
    if (!dir) {
      return (async function* () {
        yield { kind: 'error', code: 'not_configured', detail: 'no signed-in Claude account' } as AIChunk
      })()
    }
    return streamViaCli(req, dir, model, { kind: 'account', account })
  },

  // #455: only a Claude model runs on the signed-in accounts. For any other
  // model the account list is empty: no account to pick, none to switch to.
  accounts(): string[] {
    return workbenchRoute(effectiveWorkbenchModel()) === 'claude' ? workbenchAccounts() : []
  },

  onClaudeBudget(): boolean {
    return workbenchRoute(effectiveWorkbenchModel()) === 'claude'
  },
}
