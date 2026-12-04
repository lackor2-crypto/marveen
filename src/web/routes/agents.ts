import { existsSync, readFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync, copyFileSync, renameSync } from 'node:fs'
import { isSingleLineEnvValue } from '../../env.js'
import { join, extname, dirname } from 'node:path'
import { homedir, platform, tmpdir } from 'node:os'
import { exec } from 'node:child_process'
import { promisify } from 'node:util'

const execAsync = promisify(exec)
import { logger } from '../../logger.js'
import { isModelProfileId, MODEL_PROFILE_IDS } from '../../model-profiles.js'
import { isValidModelId, InvalidModelIdError } from '../../model-id.js'
import { MAIN_AGENT_ID, currentBotName, PROJECT_ROOT, APP_LANG, STORE_DIR } from '../../config.js'
import { codeBridgeEnabled } from '../code-bridge-switch.js'
import { createAgentMessage, listPendingChannelRequests, updateChannelRequestStatus, getDb, claimPendingForAgent, markMessageFailed, getRecentVerificationsForAgent, logConfigChange } from '../../db.js'
import { computeReliabilityScore, type ReliabilityScore } from '../../agent-reliability.js'
import { isFreeOpenRouterModel } from '../../openrouter-dispatch-throttle.js'
import { classifyAgentMessage, wrapAgentMessageForDelivery } from '../agent-message-wrap.js'
import { ensureFederationClaudeMdSection } from '../federation/onboarding.js'
import { atomicWriteFileSync } from '../atomic-write.js'
import { snapshotPersonaFile, writePersonaFileIfUnchanged } from '../persona-write-guard.js'
import { CHANNEL_PLUGIN_IDS } from '../plugin-ids.js'
import { getSecret, setSecret, deleteSecret, listSecrets } from '../vault.js'
import { loadOpenRouterCatalog, fetchAllOpenRouterModels, openRouterModelsWithin, loadCuratedManual, addCuratedManual, removeCuratedManual } from '../openrouter-models.js'
import { GLM_MODELS, GLM_VAULT_KEY } from '../glm-models.js'
import {
  agentDir,
  agentConfigRoot,
  DEFAULT_MODEL,
  readFileOr,
  extractDescriptionFromClaudeMd,
  findAvatarForAgent,
  resolveModelId,
  readAgentModel,
  resolveAgentModelDetailed,
  readModelProfileMap,
  writeAgentModelProfile,
  writeAgentModel,
  readAgentDisplayName,
  writeAgentDisplayName,
  readAgentSecurityProfile,
  writeAgentSecurityProfile,
  listAgentNames,
  isKnownAgent,
  readAgentChannelProvider,
  writeAgentChannelProvider,
  readAgentAuthMode,
  writeAgentAuthMode,
  readAgentClaudePlan,
  writeAgentClaudePlan,
  readAgentMemoryIsolation,
  writeAgentMemoryIsolation,
  readAgentClaudeConfigDir,
  readAgentRemoteConfig,
  readAgentRemoteHost,
  writeAgentRemoteConfig,
  readAgentVoiceConfig,
  writeAgentVoiceConfig,
  KNOWN_VOICE_MODELS,
  type AuthMode,
} from '../agent-config.js'
import { readClaudePlans, resolveAgentConfigDir, resolveAgentConfigDirForRead } from '../claude-plans.js'
import { claudeLoginForAgent } from '../default-login-dependents.js'
import {
  readAgentTeam,
  writeAgentTeam,
  sanitizeTeamConfig,
  cleanupTeamReferences,
  reportsToCreatesCycle,
  type TeamConfig,
} from '../agent-team.js'
import {
  readAgentTelegramConfig,
  readAgentDiscordConfig,
  readAgentGooglechatConfig,
  readAgentTeamsConfig,
  readMarveenTelegramConfig,
  sendAvatarChangeMessage,
  sendWelcomeMessage,
  validateTelegramToken,
  parseTelegramToken,
} from '../telegram.js'
import {
  createInvite,
  listInvites,
  revokeInvite,
  agentChannelDir,
} from '../channel-invites.js'
import { hardRestartMarveenChannels, sendAlert } from '../channel-monitor.js'
import { isMainChannelsAgent, MAIN_CHANNELS_SESSION, withoutMainAgent } from '../main-agent.js'
import {
  getProvider,
  channelStateDir,
  readChannelToken,
  generateSlackAppManifest,
  getSlackAppSetupInstructions,
  type ChannelProviderType,
} from '../../channel-provider.js'
import {
  writeAgentSettingsFromProfile,
  scaffoldAgentDir,
  generateClaudeMd,
  generateSoulMd,
} from '../agent-scaffold.js'
import {
  isAgentRunning,
  agentRunState,
  startAgentProcess,
  stopAgentProcess,
  restartAgentProcess,
  getAgentRunningSince,
  localSessionStartTimes,
  getAgentProcessInfo,
  agentSessionName,
  sendPromptToSession,
  capturePaneAsync, answerLoginMethodMenu, paneShowsLoginMethodMenu,
  capturePaneStrippedAsync,
} from '../agent-process.js'
import { addDesiredAgent, getDesiredAgents, removeDesiredAgent } from '../agent-desired-state.js'
import { RemoteStatusCache, BackgroundCache } from '../remote-status-cache.js'
import type { AgentRunState } from '../ssh-tmux.js'
import { readActiveModelFromProjectDir, readContextReadingAsync, readContextReadingFromProjectDir, readContextTokensFromProjectDir } from '../active-model.js'
import { mainAgentModelNow } from '../main-agent-model.js'
import { isCompactionInFlight, markCompactionStarted, settleCompaction } from '../compaction-inflight.js'
import { followUpManualCompaction } from '../manual-compact-followup.js'
import { queueCompactionRetry, cancelCompactionRetry, retryAlertText } from '../compaction-retry.js'
import { COMPACT_COMMAND } from '../../context-compaction-instructions.js'
import { countPendingInbox } from '../context-clear.js'
import { readGateConfig, readGateRunState, writeGateRunState } from '../context-restart-gate-store.js'
import { COMPACT_RETRY_WINDOW_MS, type ContextReadingState } from '../../context-restart-gate.js'
import { detectPermissionMode, detectsLoginInProgress } from '../../pane-state.js'
import { computeAgentActivityLabel } from '../../agent-activity-label.js'
import { snapshotShowsQuotaExhausted } from '../../rate-limit-status.js'
import { readRateLimitSnapshot } from '../rate-limit-status-io.js'
import { checkAgentPutFields, AGENT_PUT_WRITABLE_FIELDS } from '../agent-put-fields.js'
import { detectReauthNeeded, type ReauthState } from '../reauth-detect.js'
import { extractAuthUrl, type ExtractedAuthUrl } from '../auth-url-extract.js'
import { readCredentialFreshness, type CredentialFreshness } from '../credential-freshness.js'
import { readAutoRestartConfig, writeAutoRestartConfig } from '../auto-restart-store.js'
import { readContextGuardConfig, writeContextGuardConfig } from '../context-guard-store.js'
import { getContextGuardStatus } from '../context-guard-runner.js'
import type { AutoRestartConfig } from '../../auto-restart.js'
import { setStoreWriteActor } from '../../store-watcher.js'
import { attemptChannelMcpReconnect } from '../channel-mcp-reconnect.js'
import { getChannelHealth } from '../channel-health-monitor.js'
import {
  loadProfileTemplate,
  resolveProfilePlaceholders,
} from '../profiles.js'
import { sanitizeAgentName, safeJoin } from '../sanitize.js'

// What an agent directory name can be (letters, digits, '-', '_'; no dot, no slash): anything else is not an agent, and
// agentDir()'s safeJoin would throw on a traversal name (a 500 plus an error log line on a public route).
const AGENT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/
import { parseMultipart } from '../multipart.js'
import { readBody, json, jsonMaybeGzip, serveFile } from '../http-helpers.js'
import { getPendingWork } from '../pending-work.js'
import { currentAvailability } from '../agent-availability-watch.js'
import { buildAbandonedWorktreeContext, getAbandonedWorktrees, liveAbandonedDeps, withScanBudget } from '../abandoned-worktrees.js'
import { getWakeGreetingDecision } from '../wake-greeting-signal.js'
import { buildWakeGreetingContext, composeSessionStartContext } from '../../wake-greeting.js'
import {
  exportAgentBundle,
  importAgentBundle,
  exportAllAgentsBundle,
  importAllAgentsBundle,
  peekBundleKind,
  bundleFilename,
  fleetBundleFilename,
} from '../agent-bundle.js'
import type { RouteContext } from './types.js'
import { suggestForAgent, knownModelCostPerM, type AgentSignals } from '../model-suggest.js'

// Real $/1M-input-token price for a paid agent's cost badge. Claude tiers are
// a fast, static lookup (knownModelCostPerM); anything else that looks like
// an OpenRouter id (has a '/') and isn't a ":free" model goes through the
// SAME cached (6h TTL) OpenRouter catalog fetch the model-browser popup
// already uses -- real, live pricing, not a guess, and only one actual
// network call per cache window no matter how many agents ask.
// Boss 2026-08-08: caught that Gypsy (a genuinely paid ~openai/gpt-latest
// agent) showed no badge at all -- it just wasn't a Claude id, so
// knownModelCostPerM correctly returned null, but nothing tried the
// OpenRouter catalog as a second source.
async function resolveCostPerMInput(model: string): Promise<number | null> {
  const known = knownModelCostPerM(model)
  if (known !== null) return known
  if (!model.includes('/') || model.toLowerCase().endsWith(':free')) return null
  try {
    // #390: a lista nem var az internetre (lasd openRouterModelsWithin).
    const models = await openRouterModelsWithin(Date.now(), 200)
    return models?.find(m => m.id === model)?.promptPrice ?? null
  } catch {
    return null
  }
}
import { getTokenSummary } from '../token-usage.js'
import { listScheduledTasks } from '../scheduled-tasks-io.js'
import { listCodeSessions, codeSessionRunning, codeBridgeHealth, codeProjectWorkerOnline, codeBridgeActivity, codeBridgeDisplayState, codeBridgeProjectDisplayStates, CODE_BRIDGE_ACTIVITY_ID } from '../code-bridge-store.js'
import { resolveCodeBotIdentity } from '../code-bridge-telegram.js'
import { claudeModelOptions } from '../../claude-models.js'
import { scanInstalledClaude } from '../../claude-model-discovery.js'
import { refreshClaudeModels, loadUpdateState } from '../../claude-cli-updater.js'
import { registerDiscoveredClaudeModels } from '../../config-registry.js'

// AZ ELAVULT KEPERNYOSZOVEG NE JELENTSEN KIESEST.
//
// Boss, 2026-08-29: "a szakerto nel ott van hogy bejelentkezes pirossal, de a
// ket kis jelzo azt mondja hogy fut es hogy online???" Az ujrameres a FORRAST
// kerdezte meg: a Szakerto `.credentials.json`-ja ervenyes volt, es a heti
// kerete kozben 6%-rol 8%-ra nott -- tehat DOLGOZOTT. A panel allapotsora
// egyszeruen elavult szoveg volt.
//
// A felulirast KET forras egyetertesehez kotjuk, mert egyikuk sem eleg:
//   * a lemezen ERVENYES hitelesites van (nem lejart, nem hianyzik), ES
//   * a detektor csak az ALLAPOTSORBOL jelzett -- vagyis nincs egyetlen
//     TENYLEGESEN VISSZAUTASITOTT keres sem a naplobán.
// Egy visszavont token a lemezen meg ervenyesnek latszhat; olyankor viszont a
// hivasok 401-et kapnak, a detektor `source === 'transcript'`-et ad, es a sav
// MARAD. Az elso inditasi keperno (`first-run-gate`) sem irhato felul: az a
// TUI-t blokkolja, barmilyen ervenyes is a hitelesites.
//
// Es nem NEMA: a badge helyett a `reauthNote` mondja meg, mit talaltunk, hogy
// a tulajdonos ne egy eltuno piros savot lasson magyarazat nelkul.
// A MASIK IRANY: a KIJELENTKEZES NEM LATSZIK A PANELEN.
//
// Boss, 2026-08-29: "a szakertot meg kijelentkeztettem es nem jelenik meg a
// piros csik.. hogy bejelentkezes." Az ujrameres a forrast kerdezte meg: a
// `/logout` TORLI a `.credentials.json`-t (merve: 22:27-re mindket fiok
// konyvtarabol eltunt), a mar kirajzolt allapotsor viszont valtozatlan marad,
// amig a kovetkezo keres el nem hasal. A detektor csak a kepernyot nezte,
// tehat a kartya azt allitotta, minden rendben.
//
// A KEPERNYO HALLGATASA NEM BIZONYITEK. Ugyanaz a szabaly, mint a nullanal:
// "nincs jel" es "nem latok oda" ket kulon dolog, es egyik sem "rendben van".
//
// Amikor NEM allitunk semmit:
//   * authMode === 'api'  -- sajat API-kulccsal dolgozik, nincs is ilyen fajlja
//   * verdict 'unknown'   -- nincs sajat config-konyvtara (megosztott host-
//                            bejelentkezes), vagy a fajl olvashatatlan
function reauthFromDisk(name: string, state: ReauthState, authMode: string | null): ReauthState {
  if (authMode === 'api') return state
  const fresh = readCredentialFreshness(resolveAgentConfigDir(name).configDir || null)
  if (fresh.verdict === 'missing') {
    return {
      needsReauth: true,
      source: 'credentials',
      reasonKey: 'agents.reauth.disk_missing',
      reason: 'Ez a fiok ki van jelentkezve: nincs hitelesito fajl a sajat config-konyvtaraban.',
    }
  }
  if (fresh.verdict === 'expired') {
    return {
      needsReauth: true,
      source: 'credentials',
      reasonKey: 'agents.reauth.disk_expired',
      reason: 'A fiok hitelesitese lejart a lemezen.',
    }
  }
  return state
}

export function reconcileReauthWithDisk(name: string, state: ReauthState, authMode: string | null): ReauthState {
  if (!state.needsReauth) return reauthFromDisk(name, state, authMode)
  if (state.source !== 'status-line') return state
  // A config-konyvtar a TERVBOL jon, nem az agens sajat mezojebol.
  //
  // 2026-08-29, merve: a `readAgentClaudeConfigDir` MINDKET agensre `null`-t
  // adott (`claudeConfigDir: None` az agent-config.json-ban), mert a valodi
  // konyvtart a `claudePlan` jeloli ki (usalackor -> store/accounts/usalackor).
  // Igy ez a halo NEMAN TEHETETLEN volt: mindig 'unknown'-t kapott, tehat soha
  // nem irt volna felul semmit. Ugyanazt a feloldot hasznaljuk, mint az
  // INDITO (`resolveAgentConfigDir`) -- kulonben mas konyvtarat neznenk, mint
  // amibol az agens tenylegesen hitelesit.
  //
  // Ha nincs sajat konyvtar (az agens a megosztott host-bejelentkezest
  // hasznalja), `null` megy tovabb -> 'unknown' -> NEM irunk felul. A
  // bizonytalansag sosem ok a figyelmeztetes eltuntetesere.
  const fresh = readCredentialFreshness(resolveAgentConfigDir(name).configDir || null)
  // 'expired' / 'missing' -> a sav jogos. 'unknown' -> NEM LATOK ODA, tehat
  // nem irom felul: a bizonytalansag sosem lehet ok a figyelmeztetes
  // eltuntetesere.
  if (fresh.verdict !== 'valid') return state
  return {
    needsReauth: false,
    source: state.source,
    reason: `A panel allapotsora meg "${state.reason}"-t mutat, de a lemezen ervenyes hitelesites van`
      + (fresh.expiresAt ? ` (${new Date(fresh.expiresAt).toISOString()}-ig)` : '')
      + ' es egyetlen keres sem lett visszautasitva. A kirajzolt sor elavult.',
  }
}

const VALID_PROVIDERS = new Set<ChannelProviderType>(['telegram', 'slack', 'discord', 'googlechat', 'teams'])

// Dropped into the agent dir when personality generation failed and the agent was
// kept on a template instead of being deleted. Its presence means "this agent
// works, but its CLAUDE.md/SOUL.md are placeholders".
//
// It does NOT mean the agent is waiting for anything. NOTHING reads this file:
// there is no regeneration job, no queue, no retry. It is a marker for an
// operator (and for whoever builds regeneration later), and the way out today is
// editing, via PUT /api/agents/:name. Do not reword this into a promise -- three
// separate copies of "awaiting regeneration" had to be removed once already.
export const PERSONALITY_PENDING_SENTINEL = '.personality-pending'

// Minimal placeholders used when generateClaudeMd/generateSoulMd fail. Hungarian
// with accents, because that is what they stand in for: the generators produce
// Hungarian agent personalities (see agent-scaffold.ts, whose SOUL prompt states
// "Write ALL Hungarian text with proper accents"). Deliberately NOT an imitation
// of a generated personality -- the first line says it is a template, so a
// stand-in never silently becomes the agent's identity.
//
// Two things this text must keep. It says "ugynok", not "agens": this lands in
// the wizard's editor directly under the notice banner and under a modal titled
// "Uj ugynok letrehozasa", and two words for one thing on one screen reads as
// carelessness. And it does NOT promise regeneration -- an earlier wording said
// "Ujrageneralasig ez marad ervenyben", but nothing reads
// PERSONALITY_PENDING_SENTINEL, so there is no regeneration to wait for. It
// points at editing, which is what actually exists.
function fallbackClaudeMd(name: string, description: string, model: string): string {
  return `# ${name}

> **FIGYELEM: ez egy SABLON.** Az ügynök személyiségének generálása nem sikerült a
> létrehozáskor, ezért ez a fájl helyőrző. Az ügynök használható, de a saját
> CLAUDE.md-je még nem készült el. Írd át itt, vagy az ügynök beállításainál.

## Szerepkör

${description}

## Alapelvek

- Végrehajtás. Ne magyarázd el, mit fogsz csinálni, csak csináld.
- Tömör válaszok, lényegre törően.
- Ha nem tudsz valamit, mondd meg egyszerűen.
- Kód, kommentek, technikai dokumentáció angolul; a felhasználóval magyarul.

## Modell

${model}
`
}

function fallbackSoulMd(name: string, description: string): string {
  return `# ${name} - SOUL

> **FIGYELEM: ez egy SABLON.** A generálás nem sikerült, ez helyőrző szöveg.

${description}

Alapértelmezett hangnem: tömör, pontos, túlzás nélkül. A részletes személyiséget
itt írhatod meg.
`
}

// Short-TTL caches so the synchronous, frequently-polled status endpoints
// (`/api/agents` on load, `/api/agents/activity` every 3s) don't issue a fresh
// blocking ssh call per remote agent per request. Only remote agents are cached;
// local agents fetch fresh (sub-ms tmux). See remote-status-cache.ts.
const remoteRunStateCache = new RemoteStatusCache<AgentRunState>(5000)
const remotePaneCache = new BackgroundCache<string | null>(3000)

// Local panes are cheap per call but not free, and /api/agents/activity captures
// one per RUNNING agent every 3 seconds. Measured on this install with a single
// agent up: 131 ms median per poll, all of it synchronous, all of it time the
// server answers no one. Refreshing in the background keeps the same data with
// the forks off the request path -- the numbers the owner sees are at most one
// poll old, which is what they already were.
const localPaneCache = new BackgroundCache<string | null>(2500)

function summaryPane(name: string, host: string | null): Promise<string | null> {
  // A remote agent never makes the request wait for ssh: nothing on the first read, the screen on the next poll.
  if (host) return Promise.resolve(remotePaneCache.get(name, Date.now(), () => capturePaneStrippedAsync(agentSessionName(name), host), () => null))
  // Stale-while-revalidate, and no synchronous fork at all (#991): the first read of every agent after a restart used
  // to fork one capture per agent inside a single request. Asked for in the same turn, they now share ONE tmux process.
  return localPaneCache.getAsync(name, Date.now(), () => capturePaneAsync(agentSessionName(name)))
}

// Resolve an agent's run state, cached for remote agents to avoid blocking on
// ssh. `isRemote` is passed by the caller (it already read the remote config).
function agentRunStateCached(name: string, isRemote: boolean): AgentRunState {
  if (!isRemote) return agentRunState(name)
  return remoteRunStateCache.getOrRefresh(name, Date.now(), () => agentRunState(name), 'unreachable')
}

// Discord channel ids are snowflakes — base-10 numeric ids, 17 to 20 digits
// long in practice (current Discord scheme is 64-bit, with the leading bit
// always 0). Rejects empty, whitespace-only, non-numeric, or wrong-length
// values before any state write so a typo in the dashboard cannot bounce the
// live Marveen session through hardRestartMarveenChannels().
export function validateDiscordChannelId(cid: string | undefined): { ok: boolean; error?: string } {
  const trimmed = cid?.trim()
  if (!trimmed || !/^[0-9]{17,20}$/.test(trimmed)) {
    return { ok: false, error: 'Discord channelId is required and must be a numeric snowflake (17-20 digits).' }
  }
  return { ok: true }
}

function parseChannelProvider(raw: string): ChannelProviderType | null {
  if (VALID_PROVIDERS.has(raw as ChannelProviderType)) return raw as ChannelProviderType
  return null
}

// Match both new /channels/:provider/ and legacy /telegram/ URL patterns.
// Returns [agentName, provider] or null. Legacy routes always resolve to 'telegram'.
function matchChannelRoute(path: string, suffix: string): [string, ChannelProviderType] | null {
  const newPattern = new RegExp(`^/api/agents/([^/]+)/channels/(telegram|slack|discord|googlechat|teams)${suffix}$`)
  const newMatch = path.match(newPattern)
  if (newMatch) {
    const provider = parseChannelProvider(newMatch[2])
    if (provider) return [decodeURIComponent(newMatch[1]), provider]
  }
  const legacyPattern = new RegExp(`^/api/agents/([^/]+)/telegram${suffix}$`)
  const legacyMatch = path.match(legacyPattern)
  if (legacyMatch) return [decodeURIComponent(legacyMatch[1]), 'telegram']
  return null
}

function managedSettingsPath(): string {
  switch (platform()) {
    case 'darwin':
      return '/Library/Application Support/ClaudeCode/managed-settings.json'
    case 'win32':
      return join(process.env.ProgramData || 'C:\\ProgramData', 'ClaudeCode', 'managed-settings.json')
    default:
      return '/etc/claude-code/managed-settings.json'
  }
}
const MANAGED_SETTINGS_PATH = managedSettingsPath()
const SLACK_ALLOWLIST_ENTRY = { plugin: 'slack-channel', marketplace: 'marveen-marketplace' }

export function isManagedSettingsReady(): boolean {
  if (!existsSync(MANAGED_SETTINGS_PATH)) return false
  try {
    const data = JSON.parse(readFileSync(MANAGED_SETTINGS_PATH, 'utf-8')) as {
      channelsEnabled?: boolean
      allowedChannelPlugins?: Array<{ plugin: string; marketplace: string }>
    }
    if (!data.channelsEnabled) return false
    const plugins = data.allowedChannelPlugins ?? []
    return plugins.some(
      p => p.plugin === SLACK_ALLOWLIST_ENTRY.plugin && p.marketplace === SLACK_ALLOWLIST_ENTRY.marketplace
    )
  } catch {
    return false
  }
}

export function getManagedSettingsSudoCommand(): string {
  const mergeScript = [
    'import json, sys',
    'new_data = json.loads(sys.stdin.read())',
    'try:\n  with open(' + JSON.stringify(MANAGED_SETTINGS_PATH) + ') as f: data = json.load(f)',
    'except:\n  data = {}',
    'data["channelsEnabled"] = True',
    'existing = data.get("allowedChannelPlugins", [])',
    'for e in new_data["allowedChannelPlugins"]:\n  if not any(p.get("plugin")==e["plugin"] and p.get("marketplace")==e["marketplace"] for p in existing):\n    existing.append(e)',
    'data["allowedChannelPlugins"] = existing',
    'print(json.dumps(data, indent=2))',
  ].join('\n')
  const payload = JSON.stringify({
    allowedChannelPlugins: [
      SLACK_ALLOWLIST_ENTRY,
      { plugin: 'telegram', marketplace: 'claude-plugins-official' },
    ],
  })
  if (platform() === 'win32') {
    const dir = dirname(MANAGED_SETTINGS_PATH)
    return `New-Item -ItemType Directory -Force -Path '${dir}' | Out-Null; '${payload}' | python -c '${mergeScript}' | Set-Content -LiteralPath '${MANAGED_SETTINGS_PATH}' -Encoding utf8`
  }
  const escapedScript = mergeScript.replace(/'/g, "'\\''")
  return `echo '${payload}' | sudo python3 -c '${escapedScript}' | sudo tee "${MANAGED_SETTINGS_PATH}" > /dev/null`
}

export function setAgentEnabledPlugins(name: string, provider: ChannelProviderType): void {
  const settingsDir = join(agentDir(name), '.claude')
  const settingsPath = join(settingsDir, 'settings.json')
  mkdirSync(settingsDir, { recursive: true })
  let existing: Record<string, unknown> = {}
  if (existsSync(settingsPath)) {
    try { existing = JSON.parse(readFileSync(settingsPath, 'utf-8')) } catch { /* overwrite */ }
  }
  const plugins = (existing.enabledPlugins ?? {}) as Record<string, boolean>
  for (const [p, pluginKey] of Object.entries(CHANNEL_PLUGIN_IDS)) {
    plugins[pluginKey] = p === provider
  }
  existing.enabledPlugins = plugins
  atomicWriteFileSync(settingsPath, JSON.stringify(existing, null, 2))
}

export function resetAgentEnabledPlugins(name: string): void {
  const settingsPath = join(agentDir(name), '.claude', 'settings.json')
  if (!existsSync(settingsPath)) return
  try {
    const existing = JSON.parse(readFileSync(settingsPath, 'utf-8')) as Record<string, unknown>
    delete existing.enabledPlugins
    atomicWriteFileSync(settingsPath, JSON.stringify(existing, null, 2))
  } catch { /* settings corrupt, nothing to reset */ }
}

function resolveAccessPath(name: string, provider: ChannelProviderType): string {
  const dir = name === MAIN_AGENT_ID
    ? channelStateDir(provider)
    : channelStateDir(provider, agentDir(name))
  return join(dir, 'access.json')
}

function extractBotId(token: string): string | null {
  const colon = token.indexOf(':')
  if (colon < 1) return null
  const id = token.slice(0, colon)
  return /^\d+$/.test(id) ? id : null
}

function findBotTokenDuplicate(
  provider: ChannelProviderType,
  token: string,
  excludeAgent: string,
): string | null {
  const botId = extractBotId(token)
  if (!botId) return null

  const candidates: Array<{ name: string; envPath: string }> = []

  // Main agent's channel .env
  if (excludeAgent !== MAIN_AGENT_ID) {
    const mainEnv = join(channelStateDir(provider), '.env')
    candidates.push({ name: MAIN_AGENT_ID, envPath: mainEnv })
  }

  // All sub-agents
  for (const agentName of listAgentNames()) {
    if (agentName === excludeAgent) continue
    const envPath = join(channelStateDir(provider, agentDir(agentName)), '.env')
    candidates.push({ name: agentName, envPath })
  }

  for (const { name, envPath } of candidates) {
    const existing = readChannelToken(provider, envPath)
    if (!existing) continue
    const existingBotId = extractBotId(existing)
    if (existingBotId === botId) return name
  }

  return null
}

interface AgentSummary {
  name: string
  displayName: string
  description: string
  /** The concrete model id this agent resolves to. Unchanged meaning: for a
   *  config that names a `model`, this is exactly what it always was. */
  model: string
  /** $/1M input tokens for `model`, only when it's a known Claude tier --
   *  null (never guessed) for OpenRouter/unknown models. Drives the paid-
   *  agent cost badge on the Agents grid. */
  costPerMInput: number | null
  /** Card c755f4b2 Block B: how `model` was arrived at. Metadata only -- it
   *  reports the existing resolution, it does not change it. */
  modelProfile: string | null
  modelSource: 'explicit_model' | 'model_profile' | 'default'
  modelProfileError: string | null
  activeModel: string | null
  runningSince: number | null
  authMode: AuthMode
  securityProfile: string
  /** Named Claude subscription plan id (see claude-plans.ts), or null when the
   *  agent uses the raw claudeConfigDir / default resolution. */
  claudePlan: string | null
  /** WHICH Claude login this agent actually runs under, or null when it uses
   *  none (other provider / own API key). The card joins this to the accounts
   *  list BY configDir to show the sign-out button; the rule that decides
   *  "uses a Claude login at all" stays here so the page cannot re-derive it
   *  differently (Boss, 2026-08-29: the button goes on the agent card too). */
  claudeAccount: { configDir: string | null } | null
  team: TeamConfig
  hasTelegram: boolean
  telegramBotUsername?: string
  hasDiscord: boolean
  hasGooglechat: boolean
  hasTeams: boolean
  status: 'configured' | 'draft'
  running: boolean
  /** Tri-state: 'running' | 'stopped' | 'unreachable' (remote ssh failure). */
  runState: AgentRunState
  /** Remote ssh destination + workdir, or null for a local agent. */
  remoteHost: string | null
  remoteWorkdir: string | null
  session?: string
  hasAvatar: boolean
  autoRestart: AutoRestartConfig
  /** Live context size in tokens (input+cache_read+cache_creation of the last
   *  turn), or null when not running / no transcript yet. */
  contextTokens: number | null
  /** Why contextTokens is null: 'fresh' (session has not run a turn yet),
   *  'no-usage' (turns exist but carry no token counts, i.e. quota-limited),
   *  'unknown' (transcript unreadable, or the agent is not running). */
  contextState: ContextReadingState
  /** Set when the agent's newest turns were rejected on a usage limit. The card
   *  needs this to say "cannot work until X" instead of "size unknown" -- a
   *  running-but-walled agent is otherwise indistinguishable from a quiet one
   *  (Boss, 2026-08-24: the Segedmunkas looked green for five hours). */
  contextQuota: { resetsAt: number | null; rateLimitType: string | null; message: string; rejectedTurns: number } | null
  /** True when the agent cannot authenticate. KET forrasbol jon, es a
   *  kulonbseg szamit: a futo session panelje (kirajzolt, elavulhato szoveg),
   *  ES maga a hitelesito fajl a config-konyvtarban (a forras, ami allo
   *  agensnel is mukodik es a kijelentkezest is eszreveszi). */
  needsReauth: boolean
  reauthReason?: string
  /** Forditasi kulcs a sav szovegehez, ha a jelzes a lemezrol jott -- igy a
   *  kepernyore kerulo mondat ketnyelvu. `null`, ha csak a regi, szerver-
   *  oldali magyar `reauthReason` all rendelkezesre. */
  reauthReasonKey?: string | null
  /** Dispatch-success badge for free-tier agents (kanban 502005f0) -- null
   *  for paid agents, where this signal doesn't apply the same way. */
  reliability: ReliabilityScore | null
}

interface AgentDetail extends AgentSummary {
  memoryIsolation: boolean
  claudeMd: string
  soulMd: string
  mcpJson: string
  skills: { name: string; hasSkillMd: boolean }[]
  hasAvatar: boolean
  hasApiKey: boolean
}

// `sessionStarts` is the whole fleet's tmux start times from ONE list-sessions
// call (#377): the list endpoint used to fork a `display-message` per agent.
async function getAgentSummary(name: string, sessionStarts?: Map<string, number>): Promise<AgentSummary> {
  const dir = agentDir(name)
  const configRoot = agentConfigRoot(name)
  const claudeMd = readFileOr(join(configRoot, 'CLAUDE.md'), '')
  const soulMd = readFileOr(join(dir, 'SOUL.md'), '')
  const tg = readAgentTelegramConfig(name)
  const dc = readAgentDiscordConfig(name)
  const gc = readAgentGooglechatConfig(name)
  const tc = readAgentTeamsConfig(name)
  const hasClaudeMd = claudeMd.trim().length > 0
  const hasSoulMd = soulMd.trim().length > 0
  // Card c755f4b2 Block B: resolve once and report both the answer and how it
  // was reached, so "configured" and "resolved" are never conflated in the API.
  let agentModelConfig: { model?: unknown; modelProfile?: unknown } = {}
  try { agentModelConfig = JSON.parse(readFileOr(join(dir, 'agent-config.json'), '{}')) } catch { /* defaults */ }
  const modelResolution = resolveAgentModelDetailed(name)

  // Resolve run state through the cache (remote agents) so listing the fleet
  // never blocks on a sleeping laptop's ssh timeout. `running` is derived from
  // it; `unreachable` reads as not-running but is surfaced distinctly so the UI
  // does not show a still-alive remote agent as "stopped".
  const remote = readAgentRemoteConfig(name)
  const runState = agentRunStateCached(name, remote.host != null)
  const running = runState === 'running'
  const session = running ? agentSessionName(name) : undefined
  const startedMs = !remote.host ? sessionStarts?.get(agentSessionName(name)) : undefined
  const runningSince = running
    ? (startedMs !== undefined ? Math.floor(startedMs / 1000) : getAgentRunningSince(name))
    : null

  // Reauth badge: only meaningful for a running session (a stopped agent has
  // no pane to inspect). One capture-pane per running agent on the list poll.
  // A panel csak futo session-nel letezik; a LEMEZ viszont allo agensnel is
  // megmondja, hogy ki van-e jelentkezve -- ezert megy at mindketto ugyanazon
  // a haloon.
  const authMode = readAgentAuthMode(name)
  const reauth = reconcileReauthWithDisk(
    name,
    // Through the same pane caches as /api/agents/activity (#377): while that
    // poll runs (every 3 s) the list reuses its capture instead of forking one
    // per agent; an entry older than 5 s is re-captured, so a badge never
    // rests on an old screen. Remote panes no longer wait on ssh here.
    running ? detectReauthNeeded(await summaryPane(name, remote.host)) : { needsReauth: false },
    authMode,
  )

  // Kanban 502005f0: only free-tier OpenRouter agents get the badge -- a
  // paid Claude account failing to dispatch is an incident worth its own
  // alert, not a "how usable is this one generally" gauge like the free pool.
  const reliability = isFreeOpenRouterModel(modelResolution.model)
    ? computeReliabilityScore(getRecentVerificationsForAgent(name, Math.floor(Date.now() / 1000) - 7 * 24 * 60 * 60), Date.now())
    : null

  const contextReading = running
    ? readContextReadingFromProjectDir(dir, resolveAgentConfigDirForRead(name) ?? undefined)
    : { tokens: null, state: 'unknown' as const }

  return {
    name,
    displayName: readAgentDisplayName(name),
    description: extractDescriptionFromClaudeMd(claudeMd),
    model: modelResolution.model,
    costPerMInput: await resolveCostPerMInput(modelResolution.model),
    modelProfile: typeof agentModelConfig.modelProfile === 'string' ? agentModelConfig.modelProfile : null,
    modelSource: modelResolution.source,
    modelProfileError: modelResolution.error ?? null,
    activeModel: running ? readActiveModelFromProjectDir(dir, runningSince ?? undefined, resolveAgentConfigDirForRead(name) ?? undefined) : null,
    runningSince,
    authMode,
    securityProfile: readAgentSecurityProfile(name),
    claudePlan: readAgentClaudePlan(name),
    claudeAccount: claudeLoginForAgent(name),
    team: readAgentTeam(name),
    hasTelegram: tg.hasTelegram,
    telegramBotUsername: tg.botUsername,
    hasDiscord: dc.hasDiscord,
    hasGooglechat: gc.hasGooglechat,
    hasTeams: tc.hasTeams,
    status: hasClaudeMd && hasSoulMd ? 'configured' : 'draft',
    running,
    runState,
    remoteHost: remote.host,
    remoteWorkdir: remote.workdir,
    session,
    hasAvatar: findAvatarForAgent(name) !== null,
    autoRestart: readAutoRestartConfig(name),
    contextTokens: contextReading.tokens,
    // Why there is no number, when there is none. Without this the card printed
    // "fresh session, 0 tokens" for an agent whose every turn had died on a
    // usage limit -- a 113 KB session shown as empty (Boss, 2026-08-12).
    contextState: contextReading.state,
    contextQuota: contextReading.quota ?? null,
    needsReauth: reauth.needsReauth,
    reauthReason: reauth.reason,
    // A kepernyore kerulo szoveg KETNYELVU: ha van kulcs, a felulet azt
    // forditja; a `reauthReason` marad tartaleknak (regi, magyar mondatok).
    reauthReasonKey: reauth.reasonKey ?? null,
    reliability,
  }
}

async function getAgentDetail(name: string): Promise<AgentDetail> {
  const dir = agentDir(name)
  const configRoot = agentConfigRoot(name)
  const summary = await getAgentSummary(name)
  const claudeMd = readFileOr(join(configRoot, 'CLAUDE.md'), '')
  const soulMd = readFileOr(join(dir, 'SOUL.md'), '')
  const mcpJson = readFileOr(join(dir, '.mcp.json'), '{}')

  const skillsDir = join(dir, '.claude', 'skills')
  let skills: { name: string; hasSkillMd: boolean }[] = []
  if (existsSync(skillsDir)) {
    skills = readdirSync(skillsDir)
      .filter((f) => {
        try { return statSync(join(skillsDir, f)).isDirectory() } catch { return false }
      })
      .map((f) => ({
        name: f,
        hasSkillMd: existsSync(join(skillsDir, f, 'SKILL.md')),
      }))
  }

  return {
    ...summary,
    memoryIsolation: readAgentMemoryIsolation(name),
    claudeMd,
    soulMd,
    mcpJson,
    skills,
    hasAvatar: findAvatarForAgent(name) !== null,
    hasApiKey: getSecret(`agent-${name}-api-key`) !== null,
  }
}

function listAgentSummaries(): Promise<AgentSummary[]> {
  const starts = localSessionStartTimes()
  return Promise.all(listAgentNames().map((n) => getAgentSummary(n, starts)))
}

// Max inter-agent messages a single main-agent inbox drain returns. The rest
// stay pending (FIFO) for the next turn's drain -- bounds the context a single
// turn absorbs, mirroring the router's MAX_MESSAGES_PER_TICK.
const INBOX_DRAIN_CAP = 10

export async function tryHandleAgents(ctx: RouteContext, webDir: string): Promise<boolean> {
  const { req, res, path, method } = ctx

  // Lists every model the dashboard is willing to serve up to an agent.
  //
  // A Claude-lista MAR NEM itt all kezzel beirva: az egyetlen forras a
  // `src/claude-models.ts`. Ez a bekezdes korabban azt kerte, hogy "keep it in
  // sync" a HTML-ben allo statikus <option>-okkel -- a kezi szinkron pontosan
  // ugy bukott meg, ahogy varhato volt (Boss, 2026-09-23: "ez egy bug, nem
  // frissiti a listat"). Most a HTML-ben nincs statikus Claude-option: a
  // `loadAvailableModels()` innen tolti fel oket, tehat a ket hely nem tud
  // szetcsuszni.
  //
  // A `claudeUj` a telepitett Claude programbol MERT, nalunk meg nem szereplo
  // ujabb modell. A `claudeCliSeen` kulon mezo, mert a NULLA ket dolgot
  // jelenthet: "nincs ujabb modell" vagy "nem lattunk oda a programhoz". A
  // felulet ezt a mezot olvassa, nem a lista hosszabol kovetkeztet.
  //
  // DeepSeek is gated behind a vault secret because the agent-process launcher
  // reads the key from there at start time -- surfacing the option in the UI
  // without the key would let the operator pick a model that 401s on first
  // prompt.
  // "Modellek frissitese" button: update the installed Claude program now and
  // re-measure its model list (the same run the daily schedule does).
  if (path === '/api/models/refresh' && method === 'POST') {
    const r = await refreshClaudeModels()
    json(res, {
      ok: r.ok, kind: r.kind, before: r.before, after: r.after, updated: r.updated,
      message: r.message, messageEn: r.messageEn, checkedAt: r.checkedAt,
      newModels: (r.scan?.models || []).map((m) => ({ id: m.id, label: m.name })),
    })
    return true
  }

  if (path === '/api/models/refresh' && method === 'GET') {
    json(res, { state: loadUpdateState() })
    return true
  }

  if (path === '/api/models/available' && method === 'GET') {
    const nyelv = new URL(req.url || '/', 'http://x').searchParams.get('lang') === 'en' ? 'en' : 'hu'
    // A meres gyorsitotarazott (a CLI verziojahoz kotve), tehat ez nem indit
    // ujra-olvasast minden legordulo-nyitasnal.
    const mertClaude = await scanInstalledClaude()
    // A later re-measure (after a program update) must make the new ids
    // savable too, not only visible -- previously only startup registered them.
    registerDiscoveredClaudeModels(mertClaude.models.map((m) => m.id))
    const hasDeepseek = getSecret('DEEPSEEK_API_KEY') !== null
    // OpenRouter is gated behind the vault key, same as DeepSeek: surfacing the
    // options without the key would let the operator pick a model that 401s.
    const hasOpenRouter = getSecret('openrouter-fleet-key') !== null
    // GLM (Z.ai Coding Plan), gated the same way. The distinction that matters
    // here: an empty `glm` array means "no key yet", NOT "no such models" -- so
    // `glmConfigured` travels with it and the UI says which of the two it is
    // instead of silently showing an empty group.
    const hasGlm = getSecret(GLM_VAULT_KEY) !== null
    const orCatalog = loadOpenRouterCatalog()
    json(res, {
      claude: claudeModelOptions(nyelv),
      // A meres eredmenye. Ures lista + cliSeen:false = "nem lattam oda".
      claudeUj: mertClaude.models.map((m) => ({ id: m.id, label: m.name })),
      claudeCliSeen: mertClaude.cliSeen,
      claudeCliReason: mertClaude.reason,
      claudeCliReasonKey: mertClaude.reasonKey ?? '',
      claudeCliPath: mertClaude.cliPath,
      claudeCliVersion: mertClaude.cliVersion,
      deepseek: hasDeepseek
        ? [
            { id: 'deepseek-v4-pro', label: 'DeepSeek-V4-Pro (1M kontextus, erősebb)' },
            { id: 'deepseek-v4-flash', label: 'DeepSeek-V4-Flash (1M kontextus, gyorsabb/olcsóbb)' },
          ]
        : [],
      deepseekConfigured: hasDeepseek,
      // GLM Coding Plan models. Subscription-billed at Z.ai, so unlike the
      // OpenRouter route to the same family these do not cost per token.
      glm: hasGlm ? GLM_MODELS : [],
      glmConfigured: hasGlm,
      // OpenRouter tiers for the model picker. `auto` per tier feeds the "Auto"
      // mode (stored as `openrouter-auto:<tierKey>`, resolved weekly-fresh at
      // launch); `manual` (2 ids) feeds the "Manual" mode.
      openrouter: hasOpenRouter
        ? {
            updated: orCatalog.updated,
            tiers: orCatalog.tiers.map(t => ({
              key: t.key,
              label: t.label,
              autoId: `openrouter-auto:${t.key}`,
              auto: t.auto,
              manual: t.manual,
            })),
          }
        : null,
      // User-curated manual models (ticked in the main agent's browse popup).
      // Feeds the "OpenRouter - kézi" optgroup in every agent's model dropdown.
      openrouterManual: hasOpenRouter ? loadCuratedManual() : [],
      openrouterConfigured: hasOpenRouter,
    })
    return true
  }

  // Curated manual-model list read/toggle. Curation is main-agent-only in the UI
  // (the browse popup is hidden for sub-agents), but the API just gates on the
  // vault key; the ticked set is shared across all agents' dropdowns.
  if (path === '/api/openrouter/manual' && method === 'GET') {
    if (getSecret('openrouter-fleet-key') === null) {
      json(res, { error: 'OpenRouter not configured' }, 403)
      return true
    }
    json(res, { models: loadCuratedManual() })
    return true
  }
  if (path === '/api/openrouter/manual' && method === 'POST') {
    if (getSecret('openrouter-fleet-key') === null) {
      json(res, { error: 'OpenRouter not configured' }, 403)
      return true
    }
    const body = await readBody(req)
    const { id, name, checked, free } = JSON.parse(body.toString()) as { id?: string; name?: string; checked?: boolean; free?: boolean }
    if (!id || typeof id !== 'string') { json(res, { error: 'id is required' }, 400); return true }
    const models = checked ? addCuratedManual(id, name || id, free) : removeCuratedManual(id)
    json(res, { ok: true, models })
    return true
  }

  // Full OpenRouter model list for the manual "browse all" picker popup.
  // Gated behind the vault key like the tier group. The upstream /models list
  // is public; the module caches it for 6h.
  if (path === '/api/openrouter/models' && method === 'GET') {
    if (getSecret('openrouter-fleet-key') === null) {
      json(res, { error: 'OpenRouter not configured' }, 403)
      return true
    }
    try {
      const models = await fetchAllOpenRouterModels(Date.now())
      json(res, { models })
    } catch (err) {
      logger.warn({ err }, 'openrouter models list fetch failed')
      json(res, { error: 'Could not fetch OpenRouter models' }, 502)
    }
    return true
  }

  if (path === '/api/agents' && method === 'GET') {
    jsonMaybeGzip(req, res, await listAgentSummaries())
    return true
  }

  // Named Claude subscription registry (store/claude-plans.json), resolved +
  // validated. Feeds the per-agent plan dropdown; empty array when no registry
  // file exists (opt-in feature). Read-only in PR1 -- editing the registry is a
  // separate surface.
  if (path === '/api/claude-plans' && method === 'GET') {
    json(res, readClaudePlans())
    return true
  }

  // GET /api/agents/availability -- #463: who can work RIGHT NOW (session alive,
  // quota window not exhausted), when that state began and when a blocking
  // window rolls over. The watcher keeps it fresh every minute; a stale or
  // missing state is measured live, so a fresh install answers at once too.
  if (path === '/api/agents/availability' && method === 'GET') {
    json(res, { agents: await currentAvailability() })
    return true
  }

  // Live activity panel: per-agent "what is it doing right now". Read-only,
  // polled by the dashboard every 3s; uses the same pane-state detector as the
  // scheduler (detectPaneState) and returns the last few output lines as a tail.
  // Includes the main agent's channels session so the operator sees the whole
  // fleet, not just sub-agents. Restored after #226 dropped this route while the
  // frontend kept calling /api/agents/activity (which then 404'd the panel).
  if (path === '/api/agents/activity' && method === 'GET') {
    const label = computeAgentActivityLabel
    const tailOf = (pane: string | null): string[] =>
      pane === null
        ? []
        : pane
            .split('\n')
            .map(l => l.replace(/\s+$/, ''))
            .filter(l => l.trim().length > 0)
            .slice(-8)

    // The permission mode the agent is sitting in. Every mode counts as idle
    // for delivery, so `state` alone cannot distinguish "working normally" from
    // "will stop at its first tool call waiting for an approval nobody is
    // watching for" -- an agent spent hours in the second case on 2026-07-27
    // while the dashboard showed it as perfectly idle.
    const modeOf = (running: boolean, pane: string | null): string | null =>
      running && pane !== null ? detectPermissionMode(pane) : null

    const entries: Array<{ name: string; displayName: string; isMain: boolean; running: boolean; state: string; mode: string | null; tail: string[]; model?: string; compacting?: boolean; contextTokens?: number | null; kind?: string; codeSessionId?: string | null; codeLabel?: string | null; queued?: number; queuedOnly?: boolean; projects?: Record<string, { state: string; queuedOnly: boolean; codeSessionId: string | null; waitReason: unknown }> }> = []

    // A compaction the dashboard itself started (gate or card button). The pane
    // shows none of the usual busy signals while it runs, so without this the
    // agent reads idle for the whole minute (Boss, 2026-08-12). Measuring the
    // context is only worth it for an agent that HAS a mark, so the read stays
    // off the path for everyone else -- and that same read is what clears the
    // mark the instant the smaller number lands, which is the signal the cards
    // use to refresh themselves without waiting for the next minute.
    const compactionOf = (name: string, isMain: boolean): { compacting: boolean; contextTokens: number | null } => {
      if (!isCompactionInFlight(name)) return { compacting: false, contextTokens: null }
      const dir = isMain ? PROJECT_ROOT : agentDir(name)
      const cfgDir = resolveAgentConfigDirForRead(name) ?? undefined
      const tokens = readContextReadingFromProjectDir(dir, cfgDir).tokens
      return { compacting: settleCompaction(name, tokens), contextTokens: tokens }
    }

    // Durable "out of quota" verdict from the agent's own rate-limit snapshot,
    // so the label reads "keret elfogyott" even after a restart wiped the live
    // pane banner (Boss, 2026-08-27). Only read for a running agent; a
    // fresh-install agent with no snapshot yields null -> false (not limited).
    // The snapshot key is the agent id: MAIN_AGENT_ID for the main agent.
    const quotaExhaustedOf = (running: boolean, key: string): boolean =>
      running && snapshotShowsQuotaExhausted(readRateLimitSnapshot(key), Date.now())

    // Every pane is asked for BEFORE the first one is awaited, so that all the reads of this poll share one tmux
    // process -- and none of them, not even the first after a restart, runs on the event loop (#991).
    const mainPaneRead = localPaneCache.getAsync(MAIN_CHANNELS_SESSION, Date.now(), () => capturePaneAsync(MAIN_CHANNELS_SESSION))
    // The main agent is listed separately; an agents/<main-id> dir (it exists on some installs) must not add it
    // again as an isMain:false worker.
    const workers = withoutMainAgent(listAgentNames()).map((name) => {
      // Remote agents: resolve run state + pane through the short-TTL caches so
      // this 3s-polled endpoint never blocks the event loop on an ssh timeout.
      const host = readAgentRemoteHost(name)
      const runState = agentRunStateCached(name, host != null)
      const running = runState === 'running'
      return { name, runState, running, paneRead: running ? summaryPane(name, host) : Promise.resolve(null) }
    })

    // Main agent runs in the --channels session, not agent-<name>.
    {
      const mainPane = await mainPaneRead
      const running = mainPane !== null
      const mainCompaction = compactionOf(MAIN_AGENT_ID, true)
      entries.push({
        name: MAIN_AGENT_ID,
        displayName: currentBotName(),
        isMain: true,
        running,
        state: running && mainCompaction.compacting ? 'working' : label(running, mainPane, MAIN_AGENT_ID, quotaExhaustedOf(running, MAIN_AGENT_ID)),
        mode: modeOf(running, mainPane),
        tail: tailOf(mainPane),
        compacting: mainCompaction.compacting,
      })
    }

    for (const { name, runState, running, paneRead } of workers) {
      const pane = await paneRead
      const compaction = compactionOf(name, false)
      const state = runState === 'unreachable'
        ? 'unreachable'
        : (running && compaction.compacting ? 'working' : label(running, pane, name, quotaExhaustedOf(running, name)))
      entries.push({ name, displayName: readAgentDisplayName(name) || name, isMain: false, running, state, mode: modeOf(running, pane), tail: tailOf(pane), model: readAgentModel(name), compacting: compaction.compacting })
    }

    // A KOD-HID (VS Code) IS FLOTTA-TAG (kanban #213). Nincs tmux-panelje es
    // nincs sajat processze ezen a gepen, ezert a fenti ket forras egyike sem
    // latja -- a bal menu "dolgozik" szamlaloja ettol 1-et mutatott, mikozben
    // Marvin ES a kulso programozo is dolgozott. A meres EGY helyen bovul,
    // igy MINDEN fogyaszto (Tevekenyseg lap, szamlalo, "mindent ujraindit"
    // megerosites) ugyanazt a flottat latja -- ez az agens-paritas szabalya.
    //
    // Nem talalunk ki csapattagot: `present` csak akkor igaz, ha volt mar
    // bejelentkezett worker vagy regisztralt beszelgetes. Friss telepitesen
    // tehat NEM jelenik meg egy nem letezo tag (a nulla itt "nincs is hid",
    // nem "epp nem dolgozik").
    {
      const act = codeBridgeActivity()
      // Nevutkozes: ha valaki tenylegesen `code-bridge` neven vett fel egy
      // ugynokot, az ove az elsobbseg -- ket azonos kulcs a felulet Map-jeben
      // nemaan elnyelne az egyiket.
      const taken = entries.some((e) => e.name === CODE_BRIDGE_ACTIVITY_ID)
      if (act.present && !taken) {
        const first = act.running[0] ?? null
        // A KIOSZTOTT FELADAT ES A SAJAT MUNKA UGYANANNYIRA MUNKA (kanban #235).
        //
        // Boss, 2026-09-07: "csak eppen a vscode nal az elo nezet nem zold.
        // tehat az meg nem mukodik." Mert allapot ugyanekkor: HAROM eloben futo
        // beszelgetes (`live: true`) es NULLA kiosztott feladat -- a kartya
        // megis idle-t mutatott, mert a "dolgozik" csak a `code_tasks` sorokat
        // nezte. A hid attol meg dolgozik, hogy nem a Marveen adta neki a
        // munkat: pont ez a kulonbseg latszott hibanak.
        //
        // Az "elo" definicioja ugyanaz, mint a kod-hid kartyajan
        // (`live === true`), hogy ne legyen ket kulonbozo "dolgozik" fogalom.
        const liveFirst = act.liveSessions.find((s) => s.current) ?? act.liveSessions[0] ?? null
        // A KVOTA-BLOKK ELOSZOR (ugyanaz az elv, mint `computeAgentActivityLabel`
        // 57. sora a tmux-agenseknel): egy keret-kimerult fiok NEM dolgozik,
        // barmennyire is "el" egy ful. A `live === true` csak azt jelenti, hogy
        // a folyamat cimezheto -- egy heti-limitbe futott session folyamata is
        // ott ul a banneren, ezert mutatott a hid orokke zold "dolgozik"-ot
        // (Boss, 2026-09-08). Reszletek: `CodeBridgeActivity.quotaBlocked`.
        //
        // A FRISSESEG UTANA: egy `live === true` beszelgetes onmagaban meg
        // nem "dolgozik", ha MERT aktivitasa regi -- a folyamat cimezheto
        // marad akkor is, ha a beszelgetes mar befejezodott es Boss csak
        // nyitva hagyta a VS Code-ot (Boss, 2026-09-10: "meg mindig latom,
        // hogy dolgozik zold... kb 10 perce mar megallt"). A ténylegesen
        // KIOSZTOTT feladat (`running`) ettol fuggetlenul mindig szamit.
        // Reszletek: `CodeBridgeActivity.liveRecentlyActive`.
        //
        // MARVIN-SAJAT (marvinOwned) SZUKITES (kartya f0745809, Boss
        // hanguzenet 2026-09-10): a fenti frisseseg onmagaban tulzottan tag
        // volt -- BARMELY elo, friss fulet "dolgozik"-nak mutatta, akkor is,
        // ha Boss a SAJAT kezevel dolgozott egy MASIK, nem Marvin-nyitotta
        // fulon (pl. MetaTrader-elemzes). A kartya 032aa826 ota a Marvin
        // dispatch MINDIG friss, sajat beszelgetest nyit (`marvinOwned`),
        // ezert a "dolgozik" jelzes is erre szukul: csak a marvinOwned
        // reszhalmaz friss aktivitasa szamit, a `liveSessions` altalanos
        // listaja (a farok-szoveghez / "Elo nezet" linkhez) valtozatlan
        // marad. Reszletek: `CodeBridgeActivity.liveMarvinOwnedActive`.
        //
        // A KIADOTT MUNKA IS MUNKA, MAR A SORBAN ALLAS ALATT (kartya 5603b3d4,
        // Boss 2026-09-20). A dontes egy kulon, tisztan tesztelheto fuggvenyben
        // all (`codeBridgeDisplayState`), mert a szoveg-egyeztetes egy
        // route-fajlon nem latja, mi tortenik FUTASKOR.
        const bridgeOn = codeBridgeEnabled()
        const { state, queuedOnly } = codeBridgeDisplayState(act, bridgeOn)
        entries.push({
          name: CODE_BRIDGE_ACTIVITY_ID,
          // Termeknev, mindket nyelven ugyanaz -- nem forditando szoveg.
          displayName: 'VS Code',
          isMain: false,
          // "El-e a vegrehajto": ezt olvassa a felulet ures farok-szovege.
          // A kattinthatosagot NEM ez donti el (nincs mit tmux-ban megnyitni),
          // hanem a `codeSessionId`.
          running: act.workerOnline,
          state,
          mode: null,
          // MIT csinal epp: projekt + a feladat elso sora. Nem forditunk rajta,
          // mert ez a beadott feladat sajat szovege.
          tail: [
            ...act.running.map((r) => {
              const line = (r.prompt.split('\n').find((l) => l.trim().length > 0) ?? '').trim()
              const short = line.length > 160 ? line.slice(0, 157) + '...' : line
              return short ? `${r.project} · ${short}` : r.project
            }),
            // A SORBAN ALLO feladat is megjelenik, ugyanabban az alakban: enelkul
            // a zold jelzes melle semmi nem magyarazta, MI az a munka, ami ki van
            // adva. A `queued` szo nem kerul bele: a sor a feladat SAJAT szovege
            // (nem forditunk rajta), a "kiadva, indulasra var" allapotot a
            // jelzo cimkeje mondja ki, a felulet nyelven.
            ...act.queuedTasks.map((r) => {
              const line = (r.prompt.split('\n').find((l) => l.trim().length > 0) ?? '').trim()
              const short = line.length > 160 ? line.slice(0, 157) + '...' : line
              return short ? `${r.project} · ${short}` : r.project
            }),
            // A beszelgetes SAJAT cime, forditas nelkul -- ugyanaz a szoveg,
            // amit a tulajdonos a VS Code-ban lat a fulon.
            ...act.liveSessions.map((s) => (s.title ? `${s.project} · ${s.title}` : s.project)),
          ].slice(0, 8),
          kind: 'code-bridge',
          // Innen nyilik a BESZELGETES (chat ful), nem egy terminal. A kiosztott
          // feladate az elsobbseg (arra kattintva azt latja, amit epp keresne),
          // de ha az nem hordoz session-azonositot -- gyakori, mert a feladat a
          // projektre is cimezheto --, akkor az ELO beszelgetes all a helyen.
          // E nelkul a kartyan nem jelent meg az "Elo nezet", meg akkor sem,
          // amikor a hid tenylegesen dolgozott: `canOpen = !!codeSessionId`.
          //
          // Kartya 15e9476a (#276): ha VAN futo feladat, a jelzo annak a
          // tenyleges fulet nyitja (`effectiveRunSessionId`), es NEM esik
          // vissza egy masik elo fulre -- az egy idegen beszelgetest mutatna
          // zolden. `null` = nem latjuk a fulet: a jelzo latszik, de nem nyit.
          codeSessionId: first ? first.sessionId : (liveFirst?.sessionId ?? null),
          codeLabel: first?.project ?? liveFirst?.project ?? null,
          queued: act.queued,
          queuedOnly,
          // #397: one VS Code card per project -- each card reads its OWN row
          // here. A project that is missing is idle; a response without this
          // field (old server) makes the card show nothing, not a guess.
          projects: codeBridgeProjectDisplayStates(act, bridgeOn),
        })
      }
    }

    jsonMaybeGzip(req, res, entries)
    return true
  }

  if (path === '/api/agents/model-suggest' && method === 'POST') {
    // Collect runtime signals once, then classify per agent.
    // I/O is centralised here; the classifier (model-suggest.ts) stays pure.

    // Token usage: per-agent average input tokens/call over the last 30 days
    const thirtyDaysAgo = Math.floor(Date.now() / 1000) - 30 * 24 * 3600
    const tokenSummaries = getTokenSummary(thirtyDaysAgo)
    const tokenMap = new Map(
      tokenSummaries.map(s => [s.agent, s.totalCalls > 0 ? s.totalInput / s.totalCalls : 0])
    )

    // Kanban: open and urgent/high card counts per assignee
    const db = getDb()
    type KanbanRow = { assignee: string | null; priority: string; cnt: number }
    const kanbanRows = db.prepare(
      `SELECT assignee, priority, COUNT(*) as cnt
       FROM kanban_cards
       WHERE archived_at IS NULL AND assignee IS NOT NULL
       GROUP BY assignee, priority`
    ).all() as KanbanRow[]
    const kanbanMap = new Map<string, { open: number; urgent: number }>()
    for (const row of kanbanRows) {
      if (!row.assignee) continue
      const cur = kanbanMap.get(row.assignee) ?? { open: 0, urgent: 0 }
      cur.open += row.cnt
      if (row.priority === 'urgent' || row.priority === 'high') cur.urgent += row.cnt
      kanbanMap.set(row.assignee, cur)
    }

    // Scheduled-task frequency: total estimated runs/day per agent (cron-derived)
    function cronFreqPerDay(cron: string): number {
      const parts = cron.trim().split(/\s+/)
      if (parts.length < 5) return 1
      const [min, hour] = parts
      if (min.startsWith('*/')) {
        const n = parseInt(min.slice(2), 10)
        if (!isNaN(n) && n > 0) return Math.round((60 / n) * 24)
      }
      if (hour === '*') return 24
      if (hour.startsWith('*/')) {
        const n = parseInt(hour.slice(2), 10)
        if (!isNaN(n) && n > 0) return Math.round(24 / n)
      }
      return 1
    }
    const schedFreqMap = new Map<string, number>()
    try {
      for (const task of listScheduledTasks()) {
        if (!task.enabled) continue
        const freq = cronFreqPerDay(task.schedule)
        schedFreqMap.set(task.agent, (schedFreqMap.get(task.agent) ?? 0) + freq)
      }
    } catch { /* scheduled-tasks dir may not exist yet */ }

    // MCP server count: read agents/<name>/.mcp.json
    function mcpServerCount(agentName: string): number {
      const mcpPath = join(agentDir(agentName), '.mcp.json')
      if (!existsSync(mcpPath)) return 0
      try {
        const cfg = JSON.parse(readFileSync(mcpPath, 'utf-8')) as { mcpServers?: Record<string, unknown> }
        return Object.keys(cfg.mcpServers ?? {}).length
      } catch { return 0 }
    }

    const names = withoutMainAgent(listAgentNames())
    const results = [MAIN_AGENT_ID, ...names].map(name => {
      const dir = agentDir(name)
      const claudeMd = readFileOr(join(dir, 'CLAUDE.md'), '')
      const personaPath = join(PROJECT_ROOT, 'personas', `${name}.md`)
      const personaMd = existsSync(personaPath) ? readFileSync(personaPath, 'utf-8') : ''
      const personaText = [claudeMd, personaMd].filter(Boolean).join('\n')
      const currentModel = readAgentModel(name)
      const contextTokens = readContextTokensFromProjectDir(dir, resolveAgentConfigDirForRead(name) ?? undefined) ?? 0

      const kanban = kanbanMap.get(name)
      const signals: AgentSignals = {
        tokenAvgInputPerCall: tokenMap.has(name) ? tokenMap.get(name) : undefined,
        kanbanOpenCount: kanban?.open,
        kanbanUrgentCount: kanban?.urgent,
        scheduledFreqPerDay: schedFreqMap.has(name) ? schedFreqMap.get(name) : undefined,
        mcpServerCount: mcpServerCount(name),
      }

      return suggestForAgent(name, currentModel, personaText, contextTokens, signals)
    })
    json(res, { results })
    return true
  }

  if (path === '/api/agents' && method === 'POST') {
    const body = await readBody(req)
    const data = JSON.parse(body.toString())
    const { description, model: rawModel, profile: rawProfile } = data as { name: string; description: string; model?: string; profile?: string }
    const rawName = typeof data.name === 'string' ? data.name.trim() : ''
    const name = sanitizeAgentName(rawName)
    const model = resolveModelId(rawModel || DEFAULT_MODEL)
    const profileId = (rawProfile || 'default').trim() || 'default'

    if (!name) { json(res, { error: 'Name is required' }, 400); return true }
    if (!description) { json(res, { error: 'Description is required' }, 400); return true }
    if (!isValidModelId(model)) { json(res, { error: new InvalidModelIdError(model).message }, 400); return true }
    if (existsSync(agentDir(name))) { json(res, { error: 'Agent already exists' }, 409); return true }

    scaffoldAgentDir(name)
    writeAgentModel(name, model)
    writeAgentSecurityProfile(name, profileId)
    writeAgentSettingsFromProfile(name, loadProfileTemplate(profileId))
    if (rawName && rawName !== name) writeAgentDisplayName(name, rawName)

    logger.info({ name, description }, 'Generating agent CLAUDE.md and SOUL.md...')
    // Set when the personality fell back to a template. The response is deferred
    // to after the notification block so that BOTH outcomes announce the agent:
    // a template-personality agent exists and is usable, so the fleet has to hear
    // about it for the same reason a fully generated one does.
    let personalityPendingDetail: string | null = null
    // #456 (rebuilt from upstream 9ce20239): the agent dir is visible from
    // scaffoldAgentDir() on and generation can run for minutes. Snapshot both
    // files NOW and write only while each is still byte-identical: an operator
    // who hand-wrote them in the meantime wins (a failed generation used to put
    // the template over their file).
    const claudeMdPath = join(agentDir(name), 'CLAUDE.md')
    const soulMdPath = join(agentDir(name), 'SOUL.md')
    const baseline = { claude: snapshotPersonaFile(claudeMdPath), soul: snapshotPersonaFile(soulMdPath) }
    const personalitySkipped: string[] = []
    try {
      const [claudeMd, soulMd] = await Promise.all([
        generateClaudeMd(name, description, model),
        generateSoulMd(name, description),
      ])
      if (!writePersonaFileIfUnchanged(claudeMdPath, baseline.claude, claudeMd, { saveSidecarOnSkip: true }).written) personalitySkipped.push('CLAUDE.md')
      if (!writePersonaFileIfUnchanged(soulMdPath, baseline.soul, soulMd, { saveSidecarOnSkip: true }).written) personalitySkipped.push('SOUL.md')
      logger.info({ name }, 'Agent created successfully')
    } catch (err) {
      // NO DESTRUCTIVE ROLLBACK. This used to be
      //   rmSync(agentDir(name), { recursive: true, force: true })
      // which deleted the WHOLE agent directory when personality generation
      // failed. Reported by a user whose agent card showed on the dashboard
      // while the terminal answered "Agent not found" and restarting could not
      // help, because there was nothing left to start.
      //
      // Deleting was disproportionate. By this point scaffoldAgentDir() has
      // already produced a COMPLETE, valid agent -- .claude/{skills,hooks,
      // agents}, the channel state dir, memory/MEMORY.md, .mcp.json, the
      // quarantine-reader sub-agent -- and the model, security profile,
      // settings and display name are all written. The only thing missing is
      // the two PERSONALITY files, produced by the single most failure-prone
      // step: an LLM call that can time out, hit missing auth, a CLI error or a
      // network fault. Throwing away everything that succeeded because the
      // least essential part failed turns a slow generation into silent data
      // loss.
      //
      // So fall back to a minimal template and keep the agent usable. The
      // sentinel marks that the personality is a placeholder, and the response
      // says so and points at editing -- not at a regeneration that does not
      // exist.
      const detail = err instanceof Error ? err.message : 'Unknown error'
      logger.error({ err, name }, 'Agent personality generation failed -- falling back to template, agent kept')
      try {
        const wroteClaude = writePersonaFileIfUnchanged(claudeMdPath, baseline.claude, fallbackClaudeMd(name, description, model), { saveSidecarOnSkip: false }).written
        const wroteSoul = writePersonaFileIfUnchanged(soulMdPath, baseline.soul, fallbackSoulMd(name, description), { saveSidecarOnSkip: false }).written
        if (!wroteClaude) personalitySkipped.push('CLAUDE.md')
        if (!wroteSoul) personalitySkipped.push('SOUL.md')
        // The sentinel says "a placeholder is on disk": only when a template landed.
        if (wroteClaude || wroteSoul) atomicWriteFileSync(join(agentDir(name), PERSONALITY_PENDING_SENTINEL), `${new Date().toISOString()}\n${detail}\n`)
      } catch (fallbackErr) {
        // Even the template write failed (disk full, permissions). Still do NOT
        // delete: a half-built agent an operator can inspect beats a vanished
        // one they cannot.
        logger.error({ err: fallbackErr, name }, 'Fallback template write failed; agent left in place for inspection')
      }
      personalityPendingDetail = detail
    }

    if (personalitySkipped.length > 0) {
      logger.warn({ name, files: personalitySkipped }, 'Personality generation did not overwrite files changed while it ran')
      try {
        createAgentMessage('system', MAIN_AGENT_ID, `${name}: a ${personalitySkipped.join(' + ')} közben megváltozott, ezért a generálás nem írta felül (a generált szöveg *.generated.md-ben van, ha sikerült). / ${personalitySkipped.join(' + ')} changed while the personality was generated, so it was not overwritten.`)
      } catch (err) {
        logger.warn({ err, name }, 'Could not notify the main agent about the skipped personality write')
      }
    }

    // Notifications are deliberately OUTSIDE the try above. They used to sit
    // inside it, after the "Agent created successfully" log, so a failure here
    // (DB busy, a dead target session) ran the catch and deleted a fully
    // created agent. A greeting that does not go out must never cost the agent.
    //
    // This also runs on the template-fallback path, deliberately, and with the
    // SAME text. The agent exists and works either way, so a silent creation
    // would be a second silent outcome in the same handler. That the personality
    // is a placeholder is the response's job to say, not the greeting's: the
    // other agents are being told who joined, not how well it went.
    try {
      const runningAgents = withoutMainAgent(listAgentNames()).filter(a => a !== name && isAgentRunning(a))
      for (const target of [MAIN_AGENT_ID, ...runningAgents]) {
        // #1008: a greeting goes to those who can read it now; one that cannot is skipped.
        try { createAgentMessage('system', target, `Uj csapattag erkezett: ${name}. Leirasa: ${description}. Udv neki ha legkozelebb beszeltek!`, null, null, false, { redirect: false }) }
        catch (err) { logger.warn({ err, name, target }, 'New-member greeting not queued') }
      }
    } catch (err) {
      logger.warn({ err, name }, 'Agent created, but the team notification failed')
    }

    if (personalityPendingDetail !== null) {
      // The warning says what actually happens next. An earlier wording promised
      // "It is queued for regeneration", and there is no queue: the sentinel is
      // written by this handler and read by nothing (grep PERSONALITY_PENDING_SENTINEL).
      // What DOES exist is PUT /api/agents/:name with claudeMd/soulMd, so that is
      // what the message points at. The sentinel stays as a marker for whenever a
      // regeneration path gets built; it just must not be described as one today.
      json(res, { ok: true, name, personalityPending: true, personalitySkipped, warning: 'Agent created with a template personality because generation failed. Edit CLAUDE.md and SOUL.md to replace it.', detail: personalityPendingDetail }, 200)
      return true
    }

    if (personalitySkipped.length > 0) {
      json(res, { ok: true, name, personalitySkipped })
      return true
    }
    json(res, { ok: true, name })
    return true
  }

  const avatarUploadMatch = path.match(/^\/api\/agents\/([^/]+)\/avatar$/)
  if (avatarUploadMatch && method === 'POST') {
    const name = decodeURIComponent(avatarUploadMatch[1])
    // A name agentDir()'s safeJoin would throw on (traversal) is a plain 404, not a 500 + error log.
    if (!AGENT_NAME_RE.test(name) || !existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }

    const body = await readBody(req)
    const contentType = req.headers['content-type'] || ''

    for (const ext of ['.png', '.jpg', '.jpeg', '.webp']) {
      const p = join(agentDir(name), `avatar${ext}`)
      if (existsSync(p)) unlinkSync(p)
    }

    if (contentType.includes('application/json')) {
      const { galleryAvatar } = JSON.parse(body.toString()) as { galleryAvatar: string }
      if (!galleryAvatar) { json(res, { error: 'No avatar specified' }, 400); return true }
      if (galleryAvatar.includes('..') || galleryAvatar.includes('/') || galleryAvatar.includes('\\')) {
        json(res, { error: 'Invalid avatar name' }, 400); return true
      }
      const srcPath = join(webDir, 'avatars', galleryAvatar)
      if (!existsSync(srcPath)) { json(res, { error: 'Avatar not found' }, 404); return true }
      const ext = extname(galleryAvatar) || '.png'
      const destPath = join(agentDir(name), `avatar${ext}`)
      copyFileSync(srcPath, destPath)
      sendAvatarChangeMessage(name, destPath).catch(() => {})
      json(res, { ok: true })
      return true
    } else {
      const { file } = parseMultipart(body, contentType)
      if (!file) { json(res, { error: 'No file uploaded' }, 400); return true }
      const ext = extname(file.name) || '.png'
      const destPath = join(agentDir(name), `avatar${ext}`)
      writeFileSync(destPath, file.data)
      sendAvatarChangeMessage(name, destPath).catch(() => {})
      json(res, { ok: true })
      return true
    }
  }

  if (avatarUploadMatch && method === 'GET') {
    const name = decodeURIComponent(avatarUploadMatch[1])
    // Public route: a traversal name gets the plain 404 below, not a thrown 500 from agentDir().
    const avatarPath = AGENT_NAME_RE.test(name) ? findAvatarForAgent(name) : null
    // 1h client cache: see /api/marveen/avatar for the staleness trade-off.
    if (avatarPath) { serveFile(req, res, avatarPath, { cacheSeconds: 3600 }); return true }
    res.writeHead(404); res.end()
    return true
  }

  // GET /api/agents/:name/channels/slack/manifest
  const manifestMatch = path.match(/^\/api\/agents\/([^/]+)\/channels\/slack\/manifest$/)
  if (manifestMatch && method === 'GET') {
    const name = decodeURIComponent(manifestMatch[1])
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    const displayName = readAgentDisplayName(name) || name
    json(res, {
      manifest: generateSlackAppManifest(displayName),
      instructions: getSlackAppSetupInstructions(),
    })
    return true
  }

  // POST /api/agents/:name/channels/slack/smoke-test
  const smokeTestMatch = path.match(/^\/api\/agents\/([^/]+)\/channels\/slack\/smoke-test$/)
  if (smokeTestMatch && method === 'POST') {
    const name = decodeURIComponent(smokeTestMatch[1])
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    const provider = readAgentChannelProvider(name) as ChannelProviderType
    if (provider !== 'slack') { json(res, { error: 'Nem Slack provider' }, 400); return true }
    const scriptPath = join(agentDir(name), '..', '..', 'scripts', 'smoke-test-slack-channel.sh')
    if (!existsSync(scriptPath)) { json(res, { error: 'Smoke-test script nem található' }, 404); return true }
    const agentEnvPath = join(channelStateDir('slack', agentDir(name)), '.env')
    let envContent = ''
    try { envContent = readFileSync(agentEnvPath, 'utf-8') } catch { /* no .env */ }
    if (!/SLACK_SMOKE_TEST_ALLOWED=true/.test(envContent)) {
      json(res, { error: 'SLACK_SMOKE_TEST_ALLOWED=true nincs beállítva az agent .env-jében' }, 403)
      return true
    }
    try {
      const { stdout: output } = await execAsync(`bash "${scriptPath}" "${name}"`, {
        timeout: 60000,
        encoding: 'utf-8',
        env: { ...process.env, SLACK_SMOKE_TEST_ALLOWED: 'true' },
      })
      json(res, { ok: true, output })
    } catch (err: unknown) {
      const execErr = err as { stdout?: string; stderr?: string }
      json(res, { ok: false, output: (execErr.stdout || '') + (execErr.stderr || '') }, 200)
    }
    return true
  }

  // POST /api/agents/:name/channel/reconnect
  const reconnectMatch = path.match(/^\/api\/agents\/([^/]+)\/channel\/reconnect$/)
  if (reconnectMatch && method === 'POST') {
    const name = decodeURIComponent(reconnectMatch[1])
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) {
      json(res, { error: 'Agent not found' }, 404); return true
    }
    if (name !== MAIN_AGENT_ID && !isAgentRunning(name)) {
      json(res, { error: 'Agent is not running' }, 400); return true
    }
    const result = await attemptChannelMcpReconnect(name)
    json(res, result)
    return true
  }

  // POST /api/agents/:name/context-action -- manual /clear or /compact from the
  // agent's dashboard card. /clear wipes the conversation, so it is guarded: a
  // sub-agent whose local drain queue (inbox-pending / inbox-draining) still
  // holds unprocessed inbound messages would lose them to the cleared context --
  // the same failure the automatic gate's de5c046f safeguard prevents. We refuse
  // unless force:true and report the pending count so the card can confirm.
  // /compact summarizes rather than deletes, so it needs no such guard. Both go
  // through sendPromptToSession with waitForIdle, so a busy agent is never
  // interrupted mid-work.
  const contextActionMatch = path.match(/^\/api\/agents\/([^/]+)\/context-action$/)
  if (contextActionMatch && method === 'POST') {
    const name = decodeURIComponent(contextActionMatch[1])
    const isMain = isMainChannelsAgent(name)
    if (!isMain && !existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    if (!isMain && !isAgentRunning(name)) { json(res, { error: 'Agent is not running' }, 400); return true }
    const body = JSON.parse((await readBody(req)).toString())
    const action = body?.action
    if (action !== 'clear' && action !== 'compact') {
      json(res, { error: 'action must be "clear" or "compact"' }, 400); return true
    }
    const session = isMain ? MAIN_CHANNELS_SESSION : agentSessionName(name)
    const host = isMain ? null : readAgentRemoteHost(name)

    // Unprocessed inbound sitting in the sub-agent's local drain queue would be
    // lost to a /clear. The count lives in context-clear.ts so this button and
    // the role-based sweep (kartya #275) share ONE definition of what "safe to
    // clear" means and cannot drift apart.
    if (action === 'clear' && !isMain && body?.force !== true) {
      const pending = countPendingInbox(name)
      if (pending > 0) { json(res, { ok: false, needsConfirm: true, pending }); return true }
    }

    const cmd = action === 'clear' ? '/clear' : COMPACT_COMMAND
    try {
      const result = await sendPromptToSession(session, cmd, host, {
        waitForIdle: true, onBusyTimeout: 'abort', idleTimeoutMs: 4000,
      })
      if (result === 'aborted-busy') { json(res, { ok: false, busy: true }); return true }
      // Same reason as the gate's send: the compaction runs for about a minute
      // with a pane that shows none of the usual busy signals, so record it or
      // the card reads idle for the whole of it (Boss, 2026-08-12).
      if (action === 'compact') {
        const dir = isMain ? PROJECT_ROOT : agentDir(name)
        const cfgDir = resolveAgentConfigDirForRead(name) ?? undefined
        const readTokens = () => readContextReadingFromProjectDir(dir, cfgDir).tokens
        markCompactionStarted(name, readTokens())
        // One /compact is not a promise about the result. Boss asked for the
        // button to honour the number beside it: if the context is still over
        // the agent's threshold once this round lands, compact again (bounded,
        // and never against a context that refuses to shrink).
        void followUpManualCompaction(name, {
          readTokens,
          thresholdTokens: () => readGateConfig(name).thresholdTokens,
          sendCompact: async () => {
            const r = await sendPromptToSession(session, COMPACT_COMMAND, host, {
              waitForIdle: true, onBusyTimeout: 'abort', idleTimeoutMs: 4000,
            })
            return r !== 'aborted-busy'
          },
        })
      }
      logger.info({ name, action }, 'Manual context-action sent to agent session')
      json(res, { ok: true, action })
    } catch (err) {
      logger.error({ err, name, action }, 'Manual context-action failed')
      json(res, { error: 'Failed to send command' }, 500)
    }
    return true
  }

  // POST /api/agents/:name/context-ceiling -- "the threshold must be a ceiling".
  //
  // Boss, 2026-08-12, at 328k against an 80k setting: "csinald mar meg
  // normalisan hogy ne legyen tobb a kontextus mint 80. igy elfogyok nagyon
  // hamar!!!!!!" He is right, and explaining the mechanism is not an answer.
  //
  // The gate can only act on an idle agent, and it samples on a timer. An agent
  // that works in bursts is idle precisely BETWEEN turns -- the moments the
  // timer keeps missing. So the agent's own Stop hook calls this the instant a
  // turn ends: at that point it is idle by definition, no sampling involved.
  //
  // All policy stays here, where it is tested; the hook is a doorbell. /compact
  // (never /clear) is what this sends: it summarizes rather than discards, so
  // firing it on a pending inbox cannot lose messages the way a wipe would.
  const ceilingMatch = path.match(/^\/api\/agents\/([^/]+)\/context-ceiling$/)
  if (ceilingMatch && method === 'POST') {
    const name = decodeURIComponent(ceilingMatch[1])
    const isMain = isMainChannelsAgent(name)
    if (!isMain && !existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    const cfg = readGateConfig(name)
    if (!cfg.enabled) { json(res, { ok: true, action: 'none', reason: 'gate-disabled' }); return true }
    if (isCompactionInFlight(name)) { json(res, { ok: true, action: 'none', reason: 'compaction-already-running' }); return true }
    const dir = isMain ? PROJECT_ROOT : agentDir(name)
    const cfgDir = resolveAgentConfigDirForRead(name) ?? undefined
    const readTokens = () => readContextReadingFromProjectDir(dir, cfgDir).tokens
    // This runs at the end of every turn: list the transcript folder off the main thread (#1055).
    const tokens = (await readContextReadingAsync(dir, cfgDir)).tokens
    if (tokens === null) { json(res, { ok: true, action: 'none', reason: 'context-unmeasurable' }); return true }
    if (tokens < cfg.thresholdTokens) {
      json(res, { ok: true, action: 'none', reason: `under-threshold (${tokens} < ${cfg.thresholdTokens})`, contextTokens: tokens })
      return true
    }
    // Do not re-compact a context that just proved it will not shrink: the same
    // evidence rule the gate uses, so an agent whose size is one huge turn does
    // not get a compaction at the end of every single turn forever.
    //
    // The evidence is the LOWEST size seen since that compaction, not the size
    // right now. Comparing against "now" made this test fire on ordinary
    // regrowth: 120k -> 9k, then back to 119k inside the hour, read as
    // "compaction-stalled (120000 -> 119000)" -- so the ceiling shut itself off
    // for an hour immediately after working perfectly. On this install a busy
    // agent regrows that far in minutes, which meant the end-of-turn ceiling,
    // the only mechanism that catches a bursty agent, was almost always dead.
    const runState = readGateRunState(name)
    const minSeen = Math.min(runState.lastCompactMinSeen ?? tokens, tokens)
    const stalled = runState.lastCompactTokens != null && runState.lastCompactAt != null
      && (Date.now() - runState.lastCompactAt) < COMPACT_RETRY_WINDOW_MS
      && (runState.lastCompactTokens - minSeen) / runState.lastCompactTokens < 0.1
    if (stalled) {
      json(res, { ok: true, action: 'none', reason: `compaction-stalled (${runState.lastCompactTokens} -> ${tokens})`, contextTokens: tokens })
      return true
    }
    const session = isMain ? MAIN_CHANNELS_SESSION : agentSessionName(name)
    const host = isMain ? null : readAgentRemoteHost(name)
    try {
      const result = await sendPromptToSession(session, COMPACT_COMMAND, host, {
        waitForIdle: true, onBusyTimeout: 'abort', idleTimeoutMs: 4000,
      })
      if (result === 'aborted-busy') { json(res, { ok: true, action: 'none', reason: 'busy' }); return true }
      markCompactionStarted(name, tokens)
      writeGateRunState(name, {
        ...runState, lastCompactAt: Date.now(), lastCompactTokens: tokens,
        // Reset the low-water mark: from here on the sweeps are measuring THIS
        // compaction, not the previous one.
        lastCompactMinSeen: null,
      })
      void followUpManualCompaction(name, {
        readTokens,
        thresholdTokens: () => readGateConfig(name).thresholdTokens,
        sendCompact: async () => {
          const r = await sendPromptToSession(session, COMPACT_COMMAND, host, {
            waitForIdle: true, onBusyTimeout: 'abort', idleTimeoutMs: 4000,
          })
          return r !== 'aborted-busy'
        },
      })
      logger.info({ agent: name, contextTokens: tokens, threshold: cfg.thresholdTokens },
        'context-ceiling: /compact sent at end of turn')
      json(res, { ok: true, action: 'compact', contextTokens: tokens })
    } catch (err) {
      logger.warn({ err, agent: name }, 'context-ceiling: send failed')
      json(res, { ok: false, error: 'send failed' }, 500)
    }
    return true
  }

  // POST /api/agents/:name/compaction-retry -- result of the post-compaction
  // check (#1055): "retry" queues the one /compact, "give-up" tells the owner,
  // "cleared" drops whatever was still queued.
  const retryMatch = path.match(/^\/api\/agents\/([^/]+)\/compaction-retry$/)
  if (retryMatch && method === 'POST') {
    const name = decodeURIComponent(retryMatch[1])
    const isMain = isMainChannelsAgent(name)
    if (!isMain && !existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    let body: { outcome?: unknown; failed?: unknown }
    try { body = JSON.parse((await readBody(req)).toString() || '{}') } catch { json(res, { error: 'invalid JSON' }, 400); return true }
    const failed = Array.isArray(body.failed) ? body.failed.map(String).slice(0, 20) : []
    if (body.outcome === 'retry') {
      const session = isMain ? MAIN_CHANNELS_SESSION : agentSessionName(name)
      const host = isMain ? null : readAgentRemoteHost(name)
      const dir = isMain ? PROJECT_ROOT : agentDir(name)
      const cfgDir = resolveAgentConfigDirForRead(name) ?? undefined
      void queueCompactionRetry(name, failed, {
        // Same in-flight mark as every other /compact, so the gate cannot send a second one on top.
        send: async () => {
          if (isCompactionInFlight(name)) return false
          const tokens = (await readContextReadingAsync(dir, cfgDir)).tokens
          const r = await sendPromptToSession(session, COMPACT_COMMAND, host, {
            waitForIdle: true, onBusyTimeout: 'abort', idleTimeoutMs: 4000,
          })
          if (r === 'aborted-busy') return false
          markCompactionStarted(name, tokens)
          return true
        },
        alert: sendAlert,
      })
    } else if (body.outcome === 'give-up') {
      const unsent = cancelCompactionRetry(name)
      logger.warn({ agent: name, failed, unsent }, 'compaction-retry: a second compaction failed too, stopping')
      sendAlert(retryAlertText(name, unsent ? 'failed-before-send' : 'gave-up', failed))
    } else if (body.outcome === 'cleared') {
      cancelCompactionRetry(name)
    } else { json(res, { error: 'unknown outcome' }, 400); return true }
    json(res, { ok: true })
    return true
  }

  // GET /api/agents/:name/channel/health
  const healthMatch = path.match(/^\/api\/agents\/([^/]+)\/channel\/health$/)
  if (healthMatch && method === 'GET') {
    const name = decodeURIComponent(healthMatch[1])
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) {
      json(res, { error: 'Agent not found' }, 404); return true
    }
    json(res, getChannelHealth(name))
    return true
  }

  // GET /api/agents/:name/pending-work -- Kanban #207 (d345eb2c): a friss/ujrainditott
  // session fuggo munkaja az ELO adatbol (in_progress kanban + hot emlek), amit a
  // pending-work-replay.py hook injektal SessionStart-kor. A getPendingWork sose dob:
  // DB-hiba -> olvashatatlan:true (KULON a "nincs fuggo munka"-tol). Lasd src/web/pending-work.ts.
  const pendingWorkMatch = path.match(/^\/api\/agents\/([^/]+)\/pending-work$/)
  if (pendingWorkMatch && method === 'GET') {
    const name = decodeURIComponent(pendingWorkMatch[1])
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) {
      json(res, { error: 'Agent not found' }, 404); return true
    }
    // #202 (231cb999): ugyanez a valasz hordozza a koszones-dontest is. A hook
    // szandekosan buta marad (csak `additionalContext`-et injektal), igy a
    // valtozas NEM igenyel uj hookot es semmit nem kell szetterjeszteni a
    // flottara -- a dontes itt, egy tesztelheto tiszta fuggvenyben szuletik.
    // A koszones a fuggo munka ELE kerul: az elso mondatrol szol, a fuggo munka
    // a masodikrol; es akkor is kimegy, ha nincs fuggo munka.
    const pending = getPendingWork(name)
    const wakeGreeting = getWakeGreetingDecision(name)
    const greetingContext = buildWakeGreetingContext(wakeGreeting)
    // #366 (722896e9): the agent's own half-finished worktrees come right after
    // the greeting, and ALSO when a taskstate replay already covered the rest
    // (alreadyReplayed): a replay restores the conversation, not the edits
    // sitting uncommitted in a worktree.
    const abandoned = await withScanBudget(getAbandonedWorktrees(
      name, MAIN_AGENT_ID,
      liveAbandonedDeps(PROJECT_ROOT, STORE_DIR, () => [MAIN_AGENT_ID, ...listAgentNames()]),
    ))
    const abandonedContext = buildAbandonedWorktreeContext(abandoned)
    json(res, {
      ...pending,
      additionalContext: composeSessionStartContext(
        composeSessionStartContext(greetingContext, abandonedContext),
        pending.additionalContext,
      ),
      wakeGreeting,
      abandonedWorktrees: {
        items: abandoned.items.length,
        unowned: abandoned.unowned.length,
        olvashatatlan: abandoned.olvashatatlan,
      },
    })
    return true
  }

  // POST /api/agents/:name/channels/:provider/test (legacy: /telegram/test)
  const testMatch = matchChannelRoute(path, '/test')
  if (testMatch && method === 'POST') {
    const [name, provider] = testMatch
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    const stateDir = channelStateDir(provider, agentDir(name))
    const envPath = join(stateDir, '.env')
    const token = readChannelToken(provider, envPath) || (provider === 'telegram' ? parseTelegramToken(name) : null)
    if (!token) { json(res, { error: `${provider} not configured for this agent` }, 404); return true }
    const channelProvider = getProvider(provider)
    const result = await channelProvider.validateToken(token)
    if (result.ok) { json(res, { ok: true, botName: result.botName }); return true }
    json(res, { error: result.error }, 400)
    return true
  }

  // POST /api/agents/:name/channels/:provider (legacy: /telegram) -- setup
  const setupMatch = matchChannelRoute(path, '')
  if (setupMatch && method === 'POST') {
    const [name, provider] = setupMatch
    const isMain = name === MAIN_AGENT_ID
    // Marveen lives at PROJECT_ROOT, not under agents/marveen/ -- skip the
    // dir check for the main agent and route writes to ~/.claude/channels/.
    if (!isMain && !existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }

    const body = await readBody(req)

    // Google Chat is creds-based (service-account key + Pub/Sub), not a bot
    // token. Handle it on its own path: write the channel .env + identity
    // access.json, enable the plugin, and restart.
    if (provider === 'googlechat') {
      const { saKeyPath, projectId, subscription, owner, allowDomain } =
        JSON.parse(body.toString()) as { saKeyPath?: string; projectId?: string; subscription?: string; owner?: string; allowDomain?: string }
      if (!saKeyPath?.trim() || !projectId?.trim() || !subscription?.trim() || !owner?.trim()) {
        json(res, { error: 'Google Chat: saKeyPath, projectId, subscription és owner kötelező' }, 400); return true
      }
      if (![saKeyPath, projectId, subscription].every((v) => isSingleLineEnvValue(v))) {
        json(res, { error: 'Google Chat: az ertekek nem lehetnek tobb sorosak' }, 400); return true
      }
      const gcDir = isMain ? channelStateDir(provider) : channelStateDir(provider, agentDir(name))
      mkdirSync(gcDir, { recursive: true })
      const gcEnv =
        `GOOGLE_APPLICATION_CREDENTIALS=${saKeyPath.trim()}\n` +
        `GOOGLECHAT_PROJECT_ID=${projectId.trim()}\n` +
        `GOOGLECHAT_SUBSCRIPTION=${subscription.trim()}\n`
      atomicWriteFileSync(join(gcDir, '.env'), gcEnv, { mode: 0o600 })
      atomicWriteFileSync(join(gcDir, 'access.json'), JSON.stringify({
        policy: allowDomain?.trim() ? 'domain' : 'allowlist',
        owner: owner.trim(),
        allowFrom: [],
        allowDomains: allowDomain?.trim() ? [allowDomain.trim()] : [],
        roles: {},
        spaces: {},
        flatReplies: true,
      }, null, 2))
      let gcRestarted = false
      let gcWasRunning = false
      if (isMain) {
        const r = hardRestartMarveenChannels()
        gcRestarted = r.ok
        gcWasRunning = true
      } else {
        writeAgentChannelProvider(name, provider)
        setAgentEnabledPlugins(name, provider)
        gcWasRunning = isAgentRunning(name)
        if (gcWasRunning) {
          const stopRes = stopAgentProcess(name)
          if (stopRes.ok) {
            try { await new Promise<void>(r => setTimeout(r, 2000)) } catch {}
            gcRestarted = startAgentProcess(name).ok
          }
        }
      }
      json(res, { ok: true, botName: 'Google Chat', restarted: gcRestarted, wasRunning: gcWasRunning })
      return true
    }

    const { botToken, appToken, channelId } = JSON.parse(body.toString()) as { botToken: string; appToken?: string; channelId?: string }
    if (!botToken?.trim()) { json(res, { error: 'botToken is required' }, 400); return true }
    // .env is line-based: a line break in a value would add a line of the caller's choosing. Refuse before any network call or write.
    if (![botToken, appToken ?? '', channelId ?? ''].every((v) => isSingleLineEnvValue(String(v)))) { json(res, { error: 'A token es az azonositok nem lehetnek tobb sorosak.' }, 400); return true }

    // Discord-specific channelId guard: the dashboard ships the channel where
    // the bot will post by default; without it the plugin spins up but cannot
    // resolve a default channel, and on the main Marveen agent the missing
    // value would still trigger hardRestartMarveenChannels and bounce the
    // live session for no useful reason. Reject before any state write.
    if (provider === 'discord') {
      const cidCheck = validateDiscordChannelId(channelId)
      if (!cidCheck.ok) { json(res, { error: cidCheck.error }, 400); return true }
    }

    const channelProvider = getProvider(provider)
    const validation = await channelProvider.validateToken(botToken.trim())
    if (!validation.ok) { json(res, { error: validation.error || 'Invalid token' }, 400); return true }

    const dupeOwner = findBotTokenDuplicate(provider, botToken.trim(), name)
    if (dupeOwner) {
      json(res, { error: `This bot token is already used by agent "${dupeOwner}". Each agent needs its own bot token to avoid getUpdates conflicts.` }, 409)
      return true
    }

    if (provider === 'slack' && !isManagedSettingsReady()) {
      const displayName = readAgentDisplayName(name) || name
      json(res, {
        error: 'managed-settings-missing',
        sudoCommand: getManagedSettingsSudoCommand(),
        slackAppManifest: generateSlackAppManifest(displayName),
        slackAppInstructions: getSlackAppSetupInstructions(),
      }, 409)
      return true
    }

    // Main agent's channel state lives under ~/.claude/channels/<provider>,
    // sub-agents under agents/<name>/.claude/channels/<provider>.
    const stateDir = isMain ? channelStateDir(provider) : channelStateDir(provider, agentDir(name))
    mkdirSync(stateDir, { recursive: true })
    const tokenKey = provider === 'slack' ? 'SLACK_BOT_TOKEN'
      : provider === 'discord' ? 'DISCORD_BOT_TOKEN'
      : 'TELEGRAM_BOT_TOKEN'
    let envContent = `${tokenKey}=${botToken.trim()}\n`
    if (provider === 'slack' && appToken?.trim()) {
      envContent += `SLACK_APP_TOKEN=${appToken.trim()}\n`
    }
    if (provider === 'discord' && channelId?.trim()) {
      envContent += `DISCORD_CHANNEL_ID=${channelId.trim()}\n`
    }
    atomicWriteFileSync(join(stateDir, '.env'), envContent, { mode: 0o600 })
    atomicWriteFileSync(join(stateDir, 'access.json'), JSON.stringify({
      dmPolicy: 'pairing',
      allowFrom: [],
      groups: {},
      pending: {},
    }, null, 2))

    // Main agent doesn't have an agent-config.json or enabled-plugins entry
    // (the channels session reuses the system claude install), so skip the
    // sub-agent-specific bookkeeping. Restart goes through the dedicated
    // marveen-channels helper instead of the agent process lifecycle.
    let restarted = false
    let wasRunning = false
    if (isMain) {
      const r = hardRestartMarveenChannels()
      restarted = r.ok
      wasRunning = true
    } else {
      writeAgentChannelProvider(name, provider)
      setAgentEnabledPlugins(name, provider)
      if (provider === 'telegram') sendWelcomeMessage(name, botToken.trim()).catch(() => {})
      wasRunning = isAgentRunning(name)
      if (wasRunning) {
        const stopRes = stopAgentProcess(name)
        if (stopRes.ok) {
          try { await new Promise<void>(r => setTimeout(r, 2000)) } catch {}
          const startRes = startAgentProcess(name)
          restarted = startRes.ok
        }
      }
    }

    json(res, { ok: true, botName: validation.botName, restarted, wasRunning })
    return true
  }

  // DELETE /api/agents/:name/channels/:provider (legacy: /telegram) -- remove
  if (setupMatch && method === 'DELETE') {
    const [name, provider] = setupMatch
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    const stateDir = channelStateDir(provider, agentDir(name))
    const envFile = join(stateDir, '.env')
    const accessFile = join(stateDir, 'access.json')
    if (existsSync(envFile)) unlinkSync(envFile)
    if (existsSync(accessFile)) unlinkSync(accessFile)
    writeAgentChannelProvider(name, '')
    resetAgentEnabledPlugins(name)
    json(res, { ok: true })
    return true
  }

  const secGetMatch = path.match(/^\/api\/agents\/([^/]+)\/security$/)
  if (secGetMatch && method === 'GET') {
    const name = decodeURIComponent(secGetMatch[1])
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    const profileId = readAgentSecurityProfile(name)
    const profile = loadProfileTemplate(profileId)
    const placeholders = { HOME: homedir(), AGENT_DIR: agentDir(name) }
    json(res, {
      profile: profileId,
      label: profile.label,
      description: profile.description,
      permissionMode: profile.permissionMode,
      allow: profile.filesystem.allow.map(p => resolveProfilePlaceholders(p, placeholders)),
      deny: profile.filesystem.deny.map(p => resolveProfilePlaceholders(p, placeholders)),
    })
    return true
  }

  if (secGetMatch && method === 'PUT') {
    const name = decodeURIComponent(secGetMatch[1])
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    const body = await readBody(req)
    const data = JSON.parse(body.toString()) as { profile?: string }
    const requested = (data.profile || '').trim()
    if (!requested) { json(res, { error: 'profile is required' }, 400); return true }
    const profile = loadProfileTemplate(requested)
    if (profile.id !== requested) { json(res, { error: `Unknown profile: ${requested}` }, 400); return true }
    writeAgentSecurityProfile(name, requested)
    writeAgentSettingsFromProfile(name, profile)
    json(res, { ok: true, requiresRestart: isAgentRunning(name) })
    return true
  }

  // PUT /api/agents/:name/auto-restart -- set the per-agent auto-restart config.
  // Accepts the main orchestrator id too (auto-restart applies to it as well).
  // The body is MERGED over the stored config -- an omitted key keeps its
  // value, and a valid dailyTime or intervalHours sent alone clears the other
  // half of the schedule (see writeAutoRestartConfig) -- and the result is
  // normalized server-side, so a partial/garbled payload is coerced to a safe
  // config rather than rejected.
  const autoRestartMatch = path.match(/^\/api\/agents\/([^/]+)\/auto-restart$/)
  if (autoRestartMatch && method === 'PUT') {
    const name = decodeURIComponent(autoRestartMatch[1])
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    const body = await readBody(req)
    let data: unknown
    try { data = JSON.parse(body.toString()) } catch { json(res, { error: 'invalid JSON' }, 400); return true }
    setStoreWriteActor('dashboard')
    const saved = writeAutoRestartConfig(name, data)
    json(res, { ok: true, autoRestart: saved })
    return true
  }

  // GET/PUT /api/agents/:name/context-guard -- per-agent context-guard config
  // (kanban #81). Default-off (opt-in): a GET for an agent with no store entry
  // returns the disabled defaults. PUT merges the body over the stored config
  // (partial update) and normalizes server-side like auto-restart.
  const contextGuardMatch = path.match(/^\/api\/agents\/([^/]+)\/context-guard$/)
  if (contextGuardMatch && (method === 'GET' || method === 'PUT')) {
    const name = decodeURIComponent(contextGuardMatch[1])
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    if (method === 'GET') {
      json(res, { ok: true, contextGuard: readContextGuardConfig(name) })
      return true
    }
    const body = await readBody(req)
    let data: unknown
    try { data = JSON.parse(body.toString()) } catch { json(res, { error: 'invalid JSON' }, 400); return true }
    setStoreWriteActor('dashboard')
    // Partial update (#417): the agent page saves only the daily-handoff
    // fields, and a whole-object replace would silently reset every other
    // guard setting (thresholds, saturation net) to its default.
    const merged = (data && typeof data === 'object' && !Array.isArray(data))
      ? { ...readContextGuardConfig(name), ...(data as Record<string, unknown>) }
      : data
    const saved = writeContextGuardConfig(name, merged)
    json(res, { ok: true, contextGuard: saved })
    return true
  }

  // GET /api/context-guard -- live guard status (phase + measured context pct)
  // for every agent, main included.
  if (path === '/api/context-guard' && method === 'GET') {
    json(res, { ok: true, agents: getContextGuardStatus() })
    return true
  }

  // PUT /api/agents/:name/remote -- set or clear the remote host + workdir that
  // makes this agent's tmux session run on another machine over ssh. Empty
  // strings clear the fields (revert to local). The main agent is always local.
  const remoteCfgMatch = path.match(/^\/api\/agents\/([^/]+)\/remote$/)
  if (remoteCfgMatch && method === 'PUT') {
    const name = decodeURIComponent(remoteCfgMatch[1])
    if (name === MAIN_AGENT_ID) { json(res, { error: 'Main agent is always local' }, 400); return true }
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    const body = await readBody(req)
    let data: { host?: string; workdir?: string }
    try { data = JSON.parse(body.toString() || '{}') } catch { json(res, { error: 'invalid JSON' }, 400); return true }
    const result = writeAgentRemoteConfig(name, data.host ?? '', data.workdir ?? '')
    if (!result.ok) { json(res, { error: result.error }, 400); return true }
    // Config changed -> drop any cached status so the next poll reflects it.
    remoteRunStateCache.invalidate(name)
    remotePaneCache.invalidate(name)
    json(res, { ok: true, remoteHost: result.remote.host, remoteWorkdir: result.remote.workdir })
    return true
  }

  if (path === '/api/team/graph' && method === 'GET') {
    const nodes: Array<{
      id: string
      label: string
      role: 'main' | 'leader' | 'member'
      reportsTo: string | null
      delegatesTo: string[]
      running?: boolean
      securityProfile?: string
      model?: string
      costPerMInput?: number | null
      hasAvatar: boolean
      /** A VS Code hid vegrehajtoi. Ugyanugy csomopont, mint barmelyik ugynok
       *  (Boss, 2026-08-23: "kezeld ugy mint egy ujjonnnan felvitt ugynokot"),
       *  de nincs `agents/<id>` mappaja: atszervezni, leallitani, avatart adni
       *  neki nem lehet. A jelolo azert kell, hogy a felulet ne kinaljon olyan
       *  gombot, ami 404-gyel vegzodne. */
      external?: boolean
    }> = []
    // Sub-agents 404 when they have no avatar file, which is why the flag has to
    // travel with the node: the team view draws a monogram instead of firing a
    // request that cannot succeed. The main agent is always true -- its own
    // endpoint falls back to a bundled robot image, so it never 404s.
    nodes.push({
      id: MAIN_AGENT_ID,
      label: currentBotName(),
      role: 'main',
      reportsTo: null,
      delegatesTo: [],
      running: true,
      hasAvatar: true,
      // Same resolver as /api/marveen (transcript, then a fresh statusline, then
      // the configured value). Reading the transcript directly here printed the
      // word "unknown" on the graph while the card next to it showed the model
      // (kartya d80c50f6).
      model: mainAgentModelNow().model,
      costPerMInput: knownModelCostPerM(mainAgentModelNow().model),
    })
    for (const agentName of listAgentNames()) {
      const team = readAgentTeam(agentName)
      const nodeModel = readAgentModel(agentName)
      nodes.push({
        id: agentName,
        label: readAgentDisplayName(agentName),
        role: team.role,
        reportsTo: team.reportsTo,
        delegatesTo: team.delegatesTo,
        running: isAgentRunning(agentName),
        securityProfile: readAgentSecurityProfile(agentName),
        model: nodeModel,
        costPerMInput: await resolveCostPerMInput(nodeModel),
        hasAvatar: findAvatarForAgent(agentName) !== null,
      })
    }
    // A VS Code hid vegrehajtoi. Boss, 2026-08-23: "az uj vscod ugynokot nem
    // latom az org charton sem... mindenhol ahol egy uj felvitt ugynok
    // megjelenik ez is jelenjen meg". Az azonositoja ugyanaz a `vscode:<projekt>`,
    // amit a szerep-kioszto (tervezo/megvalosito/ellenorzo) is hasznal, tehat a
    // ket felulet ugyanarrol a csomopontrol beszel.
    const codeBot = await resolveCodeBotIdentity()
    for (const s of listCodeSessions()) {
      nodes.push({
        id: `vscode:${s.project}`,
        // A MAPPA NEVE NEM PROJEKTNEV. Boss, 2026-08-26: "ez nem is projekt
        // nev! fejlesztes. okes es melyik projektet fejlesztese? [...] ez csak
        // egy mappa nev ami az osszes projektnal ugyanaz". A bekotott ut
        // `Projektek/<valami>/Fejlesztes` alaku, tehat az utolso szegmens
        // minden projektnel UGYANAZ -- egy cimke, ami semmit nem kulonboztet
        // meg, csak helyet foglal a kartyan.
        //
        // Amig nincs jobb nevunk, inkabb NINCS: a csomopontok azonositoja
        // tovabbra is `vscode:<projekt>`, tehat a graf es a szerep-kioszto
        // valtozatlanul elkuloniti oket, csak a felhasznalo nem lat egy
        // ertelmetlen szot. (Ha ket bekotott mappa mellett hianyozni fog a
        // megkulonboztetes, az a KOVETKEZO kerdes -- a mappanev akkor sem lesz
        // ra jo valasz.)
        label: codeBot.reason === 'ok' && codeBot.name
          ? codeBot.name
          : (APP_LANG === 'hu' ? 'Kód-híd' : 'Code bridge'),
        role: 'member',
        reportsTo: MAIN_AGENT_ID,
        delegatesTo: [],
        // A hid akkor "fut", ha a vegrehajto valaszol -- ugyanaz a mero, mint a
        // kartyan. Nem talalgatunk: ha a worker nem jelentkezik, ez allo.
        // #987: a paused project is greyed out here too, like its card.
        running: codeSessionRunning(s, codeProjectWorkerOnline(s.project)),
        model: 'claude code',
        costPerMInput: null,
        hasAvatar: false,
        external: true,
      })
    }
    // ★ Friss telepitesen meg egyetlen mappa sincs bekotve -- de a kod-hid
    //   UGYANUGY letezo ugynok, es a rendszerben a ket allapot ("meg nincs
    //   mappa" vs "nem is letezik ilyen ugynok") NEM ugyanaz. Ha a nulla mappa
    //   miatt egyszeruen kihagynank, az org chart azt allitana, hogy nincs
    //   VS Code-ugynok -- pont azt, ami miatt a Boss haromszor kereste. Ezert
    //   egy gyujto-csomopont mindig kint van; ra kattintva ott a kod-hid
    //   ablaka, ahol a mappat be lehet kotni.
    if (!nodes.some(n => n.external)) {
      nodes.push({
        id: 'vscode:',
        // A tartalek-cimke is KEPERNYORE kerul, tehat ketnyelvu: a telepites
        // nyelvet hasznaljuk, ugyanugy mint a life-tree mappanev-tablaja.
        label: codeBot.reason === 'ok' && codeBot.name
          ? codeBot.name
          : (APP_LANG === 'hu' ? 'Kód-híd' : 'Code bridge'),
        role: 'member',
        reportsTo: MAIN_AGENT_ID,
        delegatesTo: [],
        running: codeBridgeHealth().workerOnline,
        model: 'claude code',
        costPerMInput: null,
        hasAvatar: false, // az org chart /api/agents/<id>/avatar-t kerne, ami ehhez nincs -> monogram
        external: true,
      })
    }

    const knownIds = new Set(nodes.map(n => n.id))
    const edges: Array<{ from: string; to: string }> = []
    for (const n of nodes) {
      const reports = n.reportsTo && knownIds.has(n.reportsTo)
        ? n.reportsTo
        : (n.id === MAIN_AGENT_ID ? null : MAIN_AGENT_ID)
      if (reports) edges.push({ from: reports, to: n.id })
    }
    jsonMaybeGzip(req, res, { nodes, edges, mainAgentId: MAIN_AGENT_ID })
    return true
  }

  const teamMatch = path.match(/^\/api\/agents\/([^/]+)\/team$/)
  if (teamMatch && method === 'GET') {
    const name = decodeURIComponent(teamMatch[1])
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    json(res, readAgentTeam(name))
    return true
  }

  if (teamMatch && method === 'PUT') {
    const name = decodeURIComponent(teamMatch[1])
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    const body = await readBody(req)
    const data = JSON.parse(body.toString())
    const current = readAgentTeam(name)
    const proposed: TeamConfig = {
      role: data.role === 'leader' ? 'leader' : (data.role === 'member' ? 'member' : current.role),
      reportsTo: typeof data.reportsTo === 'string'
        ? (data.reportsTo.trim() || null)
        : (data.reportsTo === null ? null : current.reportsTo),
      delegatesTo: Array.isArray(data.delegatesTo)
        ? data.delegatesTo.filter((x: unknown) => typeof x === 'string')
        : current.delegatesTo,
      autoDelegation: typeof data.autoDelegation === 'boolean' ? data.autoDelegation : current.autoDelegation,
      trustFrom: Array.isArray(data.trustFrom)
        ? data.trustFrom.filter((x: unknown) => typeof x === 'string')
        : (current.trustFrom ?? []),
    }
    // Reject a reportsTo that would create a reporting cycle (e.g. dragging a
    // manager under its own report in the Team graph). Keep the current parent
    // and flag it so the UI can explain why the drop was ignored.
    let cycleRejected = false
    if (
      proposed.reportsTo &&
      proposed.reportsTo !== current.reportsTo &&
      reportsToCreatesCycle(name, proposed.reportsTo, readAgentTeam, MAIN_AGENT_ID)
    ) {
      proposed.reportsTo = current.reportsTo
      cycleRejected = true
    }
    const { team: next, warnings } = sanitizeTeamConfig(name, proposed)
    writeAgentTeam(name, next)
    json(res, { ok: true, team: next, warnings, cycleRejected })
    return true
  }

  // GET /api/agents/:name/channels/:provider/pending (legacy: /telegram/pending)
  const pendingMatch = matchChannelRoute(path, '/pending')
  if (pendingMatch && method === 'GET') {
    const [name, provider] = pendingMatch
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) {
      json(res, { error: 'Agent not found' }, 404)
      return true
    }
    const accessPath = resolveAccessPath(name, provider)
    const accessContent = readFileOr(accessPath, '{}')
    try {
      const access = JSON.parse(accessContent)
      const pending = access.pending || {}
      const entries = Object.entries(pending).map(([code, entry]: [string, any]) => ({
        code,
        senderId: entry.senderId,
        chatId: entry.chatId,
        createdAt: entry.createdAt,
        expiresAt: entry.expiresAt,
      }))
      json(res, entries)
    } catch {
      json(res, [])
    }
    return true
  }

  // POST /api/agents/:name/channels/:provider/approve (legacy: /telegram/approve)
  const approveMatch = matchChannelRoute(path, '/approve')
  if (approveMatch && method === 'POST') {
    const [name, provider] = approveMatch
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) {
      json(res, { error: 'Agent not found' }, 404)
      return true
    }

    const body = await readBody(req)
    const { code } = JSON.parse(body.toString()) as { code: string }
    if (!code?.trim()) { json(res, { error: 'Code is required' }, 400); return true }

    const chDir = name === MAIN_AGENT_ID
      ? channelStateDir(provider)
      : channelStateDir(provider, agentDir(name))
    const accessPath = join(chDir, 'access.json')
    const accessContent = readFileOr(accessPath, '{}')

    try {
      const access = JSON.parse(accessContent)
      const pending = access.pending || {}
      const entry = pending[code.trim()]

      if (!entry) { json(res, { error: 'Invalid or expired code' }, 404); return true }

      if (!access.allowFrom) access.allowFrom = []
      if (!access.allowFrom.includes(entry.senderId)) {
        access.allowFrom.push(entry.senderId)
      }

      delete access.pending[code.trim()]

      access.dmPolicy = 'allowlist'

      atomicWriteFileSync(accessPath, JSON.stringify(access, null, 2))

      const approvedDir = join(chDir, 'approved')
      mkdirSync(approvedDir, { recursive: true })
      // Marker contents = chatId, per the plugin's /telegram:access pair
      // contract (the channel server polls approved/ to send the "Paired!"
      // confirmation; current server keys off the filename, the chatId
      // contents keep us aligned with the documented format).
      writeFileSync(join(approvedDir, entry.senderId), String(entry.chatId ?? ''))

      logger.info({ name, provider, senderId: entry.senderId, code }, 'Channel pairing approved')
      json(res, { ok: true, senderId: entry.senderId })
    } catch (err) {
      logger.error({ err }, 'Failed to approve pairing')
      json(res, { error: 'Failed to approve pairing' }, 500)
    }
    return true
  }

  // GET /api/agents/:name/channels/:provider/allowed (legacy: /telegram/allowed)
  const allowedListMatch = matchChannelRoute(path, '/allowed')
  if (allowedListMatch && method === 'GET') {
    const [name, provider] = allowedListMatch
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) {
      json(res, { error: 'Agent not found' }, 404)
      return true
    }
    const accessPath = resolveAccessPath(name, provider)
    const accessContent = readFileOr(accessPath, '{}')
    try {
      const access = JSON.parse(accessContent)
      const users: string[] = Array.isArray(access.allowFrom) ? access.allowFrom : []
      const groups = Object.entries(access.groups || {}).map(([id, policy]) => ({ id, policy }))
      json(res, { users, groups })
    } catch {
      json(res, { users: [], groups: [] })
    }
    return true
  }

  // POST /api/agents/:name/channels/:provider/invites (legacy: /telegram/invites)
  const inviteCreateMatch = matchChannelRoute(path, '/invites')
  if (inviteCreateMatch && method === 'POST') {
    const [name, provider] = inviteCreateMatch
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) {
      json(res, { error: 'Agent not found' }, 404)
      return true
    }
    let botName: string | undefined
    if (provider === 'telegram') {
      botName = name === MAIN_AGENT_ID
        ? readMarveenTelegramConfig().botUsername
        : readAgentTelegramConfig(name).botUsername
      if (!botName) {
        const stateDir = name === MAIN_AGENT_ID ? channelStateDir(provider) : channelStateDir(provider, agentDir(name))
        const token = readChannelToken(provider, join(stateDir, '.env'))
        if (token) {
          const r = await getProvider(provider).validateToken(token)
          if (r.ok) botName = r.botName
        }
      }
    }
    const accessPath = resolveAccessPath(name, provider)
    try {
      const result = createInvite(accessPath, botName, provider)
      json(res, result)
    } catch (err) {
      logger.error({ err }, 'Failed to create invite')
      json(res, { error: 'Failed to create invite' }, 500)
    }
    return true
  }

  // GET /api/agents/:name/channels/:provider/invites (legacy: /telegram/invites)
  if (inviteCreateMatch && method === 'GET') {
    const [name, provider] = inviteCreateMatch
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) {
      json(res, { error: 'Agent not found' }, 404)
      return true
    }
    const accessPath = resolveAccessPath(name, provider)
    let botName: string | undefined
    if (provider === 'telegram') {
      botName = name === MAIN_AGENT_ID
        ? readMarveenTelegramConfig().botUsername
        : readAgentTelegramConfig(name).botUsername
    }
    const cleanBotName = botName?.replace(/^@/, '')
    const items = listInvites(accessPath).map((inv) => ({
      ...inv,
      deepLink: provider === 'telegram' && cleanBotName
        ? `https://t.me/${cleanBotName}?start=invite-${inv.token}`
        : undefined,
    }))
    json(res, items)
    return true
  }

  // DELETE /api/agents/:name/channels/:provider/invites/:token (legacy: /telegram/invites/:token)
  const inviteRevokeNewMatch = path.match(/^\/api\/agents\/([^/]+)\/channels\/(telegram|slack|discord)\/invites\/(.+)$/)
  const inviteRevokeLegacyMatch = path.match(/^\/api\/agents\/([^/]+)\/telegram\/invites\/(.+)$/)
  const inviteRevokeMatch = inviteRevokeNewMatch
    ? { name: decodeURIComponent(inviteRevokeNewMatch[1]), provider: inviteRevokeNewMatch[2] as ChannelProviderType, token: decodeURIComponent(inviteRevokeNewMatch[3]) }
    : inviteRevokeLegacyMatch
      ? { name: decodeURIComponent(inviteRevokeLegacyMatch[1]), provider: 'telegram' as ChannelProviderType, token: decodeURIComponent(inviteRevokeLegacyMatch[2]) }
      : null
  if (inviteRevokeMatch && method === 'DELETE') {
    const { name, provider, token } = inviteRevokeMatch
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) {
      json(res, { error: 'Agent not found' }, 404)
      return true
    }
    const accessPath = resolveAccessPath(name, provider)
    const ok = revokeInvite(accessPath, token)
    if (!ok) { json(res, { error: 'Invite not found' }, 404); return true }
    json(res, { ok: true })
    return true
  }

  // DELETE /api/agents/:name/channels/:provider/allowed/:type/:id (legacy: /telegram/allowed/:type/:id)
  const allowedRemoveNewMatch = path.match(/^\/api\/agents\/([^/]+)\/channels\/(telegram|slack|discord)\/allowed\/(user|group)\/(.+)$/)
  const allowedRemoveLegacyMatch = path.match(/^\/api\/agents\/([^/]+)\/telegram\/allowed\/(user|group)\/(.+)$/)
  const allowedRemoveMatch = allowedRemoveNewMatch
    ? { name: decodeURIComponent(allowedRemoveNewMatch[1]), provider: allowedRemoveNewMatch[2] as ChannelProviderType, kind: allowedRemoveNewMatch[3], id: decodeURIComponent(allowedRemoveNewMatch[4]) }
    : allowedRemoveLegacyMatch
      ? { name: decodeURIComponent(allowedRemoveLegacyMatch[1]), provider: 'telegram' as ChannelProviderType, kind: allowedRemoveLegacyMatch[2], id: decodeURIComponent(allowedRemoveLegacyMatch[3]) }
      : null
  if (allowedRemoveMatch && method === 'DELETE') {
    const { name, provider, kind, id } = allowedRemoveMatch
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) {
      json(res, { error: 'Agent not found' }, 404)
      return true
    }
    const chDir = name === MAIN_AGENT_ID
      ? channelStateDir(provider)
      : channelStateDir(provider, agentDir(name))
    const accessPath = join(chDir, 'access.json')
    try {
      const access = JSON.parse(readFileOr(accessPath, '{}'))
      if (kind === 'user') {
        access.allowFrom = (access.allowFrom || []).filter((s: string) => s !== id)
        // safeJoin blocks a traversal id (e.g. "..%2F..%2Ftmp%2Fvictim") from
        // escaping the approved/ dir into an arbitrary unlinkSync target.
        try {
          const approvedFile = safeJoin(join(chDir, 'approved'), id)
          if (existsSync(approvedFile)) unlinkSync(approvedFile)
        } catch { /* ignore missing file or rejected traversal */ }
      } else {
        if (access.groups) delete access.groups[id]
      }
      atomicWriteFileSync(accessPath, JSON.stringify(access, null, 2))
      logger.info({ name, provider, kind, id }, 'Channel allowlist entry removed')
      json(res, { ok: true })
    } catch (err) {
      logger.error({ err }, 'Failed to remove allowlist entry')
      json(res, { error: 'Failed to remove allowlist entry' }, 500)
    }
    return true
  }

  // --- Channel Requests (Slack channel opt-in workflow) ---

  const chReqListMatch = path.match(/^\/api\/agents\/([^/]+)\/channel-requests$/)
  if (chReqListMatch && method === 'GET') {
    const name = decodeURIComponent(chReqListMatch[1])
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    json(res, listPendingChannelRequests(name))
    return true
  }

  const chReqApproveMatch = path.match(/^\/api\/agents\/([^/]+)\/channel-requests\/(\d+)\/approve$/)
  if (chReqApproveMatch && method === 'POST') {
    const name = decodeURIComponent(chReqApproveMatch[1])
    const reqId = Number(chReqApproveMatch[2])
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }

    const body = await readBody(req)
    let opts: { requireMention?: boolean; allowFromAll?: boolean } = {}
    try { opts = JSON.parse(body.toString() || '{}') } catch { json(res, { error: 'Invalid JSON body' }, 400); return true }

    const pending = listPendingChannelRequests(name)
    const request = pending.find(r => r.id === reqId)
    if (!request) { json(res, { error: 'Request not found' }, 404); return true }

    const provider = readAgentChannelProvider(name) as ChannelProviderType
    if (provider !== 'slack') { json(res, { error: 'Only Slack agents support channel requests' }, 400); return true }

    const accessPath = resolveAccessPath(name, provider)
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let access: any = { dmPolicy: 'allowlist', allowFrom: [], groups: {} }
      if (existsSync(accessPath)) {
        try {
          access = JSON.parse(readFileSync(accessPath, 'utf-8'))
        } catch (parseErr) {
          const backupPath = `${accessPath}.corrupt-${Math.floor(Date.now() / 1000)}`
          try { renameSync(accessPath, backupPath) } catch { /* best effort */ }
          logger.warn({ parseErr, accessPath, backupPath }, 'Corrupt access.json backed up, starting fresh')
        }
      }
      if (!access.channels) access.channels = {}

      const channelConfig: Record<string, unknown> = { requireMention: opts.requireMention !== false }
      if (!opts.allowFromAll && request.user_id) {
        channelConfig.allowFrom = [request.user_id]
      }
      access.channels[request.channel_id] = channelConfig

      atomicWriteFileSync(accessPath, JSON.stringify(access, null, 2))
      updateChannelRequestStatus(reqId, 'approved')
      logger.info({ name, channelId: request.channel_id, channelName: request.channel_name }, 'Channel request approved')
      json(res, { ok: true })
    } catch (err) {
      logger.error({ err }, 'Failed to approve channel request')
      json(res, { error: 'Failed to approve request' }, 500)
    }
    return true
  }

  const chReqDenyMatch = path.match(/^\/api\/agents\/([^/]+)\/channel-requests\/(\d+)\/deny$/)
  if (chReqDenyMatch && method === 'POST') {
    const name = decodeURIComponent(chReqDenyMatch[1])
    const reqId = Number(chReqDenyMatch[2])
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    if (updateChannelRequestStatus(reqId, 'denied')) {
      json(res, { ok: true })
    } else {
      json(res, { error: 'Request not found or already resolved' }, 404)
    }
    return true
  }

  // POST /api/agents/:name/auth/init -- trigger /login in the agent's tmux,
  // wait a few seconds for the auth URL to appear, then scrape it back.
  const authInitMatch = path.match(/^\/api\/agents\/([^/]+)\/auth\/init$/)
  if (authInitMatch && method === 'POST') {
    const name = decodeURIComponent(authInitMatch[1])
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    if (!isAgentRunning(name)) { json(res, { error: 'Agent is not running' }, 400); return true }
    const session = agentSessionName(name)
    const host = readAgentRemoteHost(name)
    try {
      // Ha az elozo kattintasbol a menu mar NYITVA all, TILOS ujra `/login`-t
      // gepelni: a karakterek a MENUBE mennenek, es egy valasztas-menuben a
      // leutesek jelolest valtanak. (A Boss 2026-08-29-en pontosan ketszer
      // kattintott, mert lassunak tunt.) Ilyenkor a menut valaszoljuk meg, es
      // nem kuldunk uj parancsot.
      let answeredMenu = false
      const prePane = await capturePaneStrippedAsync(session, host)
      if (prePane && paneShowsLoginMethodMenu(prePane)) {
        answeredMenu = await answerLoginMethodMenu(session, host)
      } else {
        await sendPromptToSession(session, '/login', host)
      }
      // Wait for Claude Code to render the auth URL (typically 3-6s).
      // A bejelentkezes fej nelkuli tmux session-ben fut: BONGESZO SOSEM FOG
      // MEGNYILNI, a CLI ezert kiirja az URL-t. Ha nem adjuk vissza, a
      // felhasznalo szamara a gomb NEM CSINAL SEMMIT -- pontosan ezt merte a
      // Boss 2026-08-29-en. A kiolvasas (domain-fuggetlen minta + a panel
      // tordelesenek osszefuzese) a `extractAuthUrl`-ben van, sajat teszttel.
      let extracted: ExtractedAuthUrl | null = null
      let sawPane = false
      for (let i = 0; i < 12; i++) {
        await new Promise<void>(r => setTimeout(r, 1000))
        const pane = await capturePaneStrippedAsync(session, host)
        if (!pane) continue
        sawPane = true
        // A `/login` eloszor a bejelentkezesi mod menujet nyitja; az URL a
        // valasztas UTAN jelenik meg. Amig ez a lepes hianyzott, a vegpont
        // egy sosem erkezo URL-re jart le -- a felhasznalonak ugy latszott,
        // hogy a gomb nem csinal semmit.
        if (paneShowsLoginMethodMenu(pane)) {
          answeredMenu = (await answerLoginMethodMenu(session, host)) || answeredMenu
          continue
        }
        extracted = extractAuthUrl(pane)
        if (extracted) break
      }
      if (extracted) {
        json(res, { ok: true, authUrl: extracted.url, urlLineCount: extracted.lineCount })
      } else if (!sawPane) {
        // A NULLA KET DOLGOT JELENTHET: itt nem az a helyzet, hogy nincs URL,
        // hanem hogy a panelbe NEM LATTUNK BELE. Ezt kulon kell mondani.
        json(res, {
          ok: false,
          errorKey: 'agents.auth_pane_unreadable',
          error: 'Nem tudtam beleolvasni az ugynok paneljebe (tmux capture ures). Az ugynok fut? Inditsd ujra, majd probald ismet.',
        })
      } else {
        json(res, {
          ok: false,
          errorKey: answeredMenu ? 'agents.auth_url_timeout_after_menu' : 'agents.auth_url_timeout',
          error: 'Az ugynok panelje 12 masodpercen belul nem irt ki bejelentkezesi URL-t. Lehet, hogy mar be van jelentkezve -- frissitsd az oldalt; ha a piros sav megmarad, probald ujra.',
        })
      }
    } catch (err) {
      logger.error({ err, name }, 'Auth init failed')
      json(res, { error: 'Auth flow indítása sikertelen' }, 500)
    }
    return true
  }

  // POST /api/agents/:name/auth/code -- a bongeszobol kapott kod beillesztese.
  //
  // 2026-08-29, merve: az `auth/init` addig vitte a folyamatot, hogy kiirta az
  // URL-t, de a MASODIK felet nem lehetett befejezni a feluletrol: a panel a
  // "Paste code here" sornal allt, es a kodot csak `tmux attach`-csal lehetett
  // bejuttatni. Friss telepitesen ez jarhatatlan -- a bejelentkezesnek vegig
  // kell mennie a feluletrol, terminal nelkul.
  //
  // A SIKER NEM AZ, HOGY A KERES HIBA NELKUL LEFUTOTT. A beillesztes utan
  // ujrameressel bizonyitjuk: a `.credentials.json`-nak a BEKULDES UTAN kell
  // irodnia. Egy mar meglevo, ervenyes fajl semmit nem bizonyit a mostani
  // kodrol -- ezert kell az mtime-osszehasonlitas, nem eleg a 'valid'.
  const authCodeMatch = path.match(/^\/api\/agents\/([^/]+)\/auth\/code$/)
  if (authCodeMatch && method === 'POST') {
    const name = decodeURIComponent(authCodeMatch[1])
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    if (!isAgentRunning(name)) { json(res, { error: 'Agent is not running' }, 400); return true }
    let code = ''
    try {
      const parsed = JSON.parse((await readBody(req)).toString()) as { code?: string }
      code = typeof parsed.code === 'string' ? parsed.code.trim() : ''
    } catch {
      json(res, { ok: false, errorKey: 'agents.auth_code_empty', error: 'Ertelmezhetetlen keres.' }, 400)
      return true
    }
    if (!code) {
      json(res, { ok: false, errorKey: 'agents.auth_code_empty', error: 'Ures kodot nem kuldok el.' }, 400)
      return true
    }
    const session = agentSessionName(name)
    const host = readAgentRemoteHost(name)
    try {
      // A config-konyvtar a TERVBOL jon -- ugyanaz a feloldo, mint az INDITOE.
      const configDir = resolveAgentConfigDir(name).configDir || null
      const before = readCredentialFreshness(configDir, Date.now(), { loginFileOnly: true })
      const startedAt = Date.now()

      // A kod TITOK: sem a naplo, sem a valasz nem tartalmazhatja. Csak azt
      // rogzitjuk, hogy tortent beillesztes, es milyen hosszuval.
      logger.info({ name, session, codeLength: code.length }, 'Submitting login code to agent pane (the code itself is never logged)')
      await sendPromptToSession(session, code, host)

      const written = (f: CredentialFreshness): boolean =>
        f.verdict === 'valid' && (f.mtimeMs ?? 0) >= startedAt

      let after = before
      for (let i = 0; i < 20; i++) {
        await new Promise<void>(r => setTimeout(r, 1000))
        after = readCredentialFreshness(configDir, Date.now(), { loginFileOnly: true })
        if (written(after)) break
      }

      if (written(after)) {
        json(res, { ok: true, proof: 'credentials-written', expiresAt: after.expiresAt ?? null })
        return true
      }

      // A NULLA KET DOLGOT JELENTHET. Ha nincs sajat config-konyvtar, vagy a
      // fajl olvashatatlan, akkor NEM azt mertuk, hogy a bejelentkezes elbukott,
      // hanem hogy NEM LATUNK ODA. Ilyenkor tilos sikert allitani -- de kudarcot
      // is. A kulonbseget a panel donti el: ha meg mindig a kodra var, a kod
      // tenyleg nem ment at.
      const pane = await capturePaneStrippedAsync(session, host)
      const stillWaiting = pane != null && detectsLoginInProgress(pane)
      if (stillWaiting) {
        json(res, {
          ok: false,
          errorKey: 'agents.auth_code_rejected',
          error: 'A panel tovabbra is a kodra var -- a CLI nem fogadta el a kodot. Kerj uj URL-t a Bejelentkezes gombbal, es probald ujra.',
        })
        return true
      }
      if (configDir === null || after.verdict === 'unknown') {
        json(res, {
          ok: false,
          errorKey: 'agents.auth_code_unverifiable',
          error: 'Elkuldtem a kodot, es a panel mar nem a kodra var -- de a sikeret nem tudom BIZONYITANI, mert nem latok bele a hitelesites-konyvtarba. Frissitsd az oldalt, es nezd meg, eltunt-e a piros sav.',
        })
        return true
      }
      json(res, {
        ok: false,
        errorKey: 'agents.auth_code_rejected',
        error: 'A kod beillesztese utan sem irodott friss hitelesites a lemezre. Kerj uj URL-t a Bejelentkezes gombbal, es probald ujra.',
      })
    } catch (err) {
      logger.error({ err, name }, 'Auth code submit failed')
      json(res, { error: 'A kod beillesztese sikertelen' }, 500)
    }
    return true
  }

  const startMatch = path.match(/^\/api\/agents\/([^/]+)\/start$/)
  if (startMatch && method === 'POST') {
    const name = decodeURIComponent(startMatch[1])
    if (isMainChannelsAgent(name)) {
      json(res, { error: 'Main agent lifecycle is service-managed; use /api/marveen/restart for recovery' }, 400)
      return true
    }
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    // Optional { "fresh": true } body -> no `--continue`. Required for channel
    // agents on Claude Code 2.1.193, where a `--continue` resume does not load
    // the --channels plugin MCP server (agent comes up deaf).
    let startFresh = false
    try { startFresh = JSON.parse((await readBody(req)).toString() || '{}').fresh === true } catch {}
    const result = startAgentProcess(name, { fresh: startFresh })
    // Record operator intent so the monitor keeps this agent up across shared
    // tmux-server restarts / reboots (see agent-desired-state.ts).
    if (result.ok || result.error === 'Agent is already running') addDesiredAgent(name)
    if (result.ok) { json(res, { ok: true }); return true }
    json(res, { error: result.error }, 400)
    return true
  }

  const stopMatch = path.match(/^\/api\/agents\/([^/]+)\/stop$/)
  if (stopMatch && method === 'POST') {
    const name = decodeURIComponent(stopMatch[1])
    if (isMainChannelsAgent(name)) {
      json(res, { error: 'Main agent lifecycle is service-managed; use /api/marveen/restart for recovery' }, 400)
      return true
    }
    const result = stopAgentProcess(name)
    // Explicit stop clears intent so the monitor will not resurrect it.
    removeDesiredAgent(name)
    if (result.ok) { json(res, { ok: true }); return true }
    json(res, { error: result.error }, 400)
    return true
  }

  // Main-agent inbox PULL (drain-inbox): atomically CLAIM the main agent's
  // pending inter-agent messages and return them already WRAPPED (single-source
  // security framing via agent-message-wrap), for the UserPromptSubmit hook to
  // print into the agent's context. The router skips main-agent tmux delivery,
  // so this is the SOLE delivery path for the main agent -- which is why it is
  // restricted to the main agent (serving a sub-agent here would double-deliver
  // alongside the router's still-active tmux push). Auth is the global /api
  // bearer gate. One quick claim+wrap per turn (NOT a hot loop -> not the #498
  // self-HTTP event-loop hazard).
  const drainMatch = path.match(/^\/api\/agents\/([^/]+)\/drain-inbox$/)
  if (drainMatch && method === 'POST') {
    const name = decodeURIComponent(drainMatch[1])
    if (name !== MAIN_AGENT_ID) {
      json(res, { error: 'drain-inbox is main-agent only (sub-agents use the router push path)' }, 400)
      return true
    }
    const claimed = claimPendingForAgent(name, INBOX_DRAIN_CAP)
    const blocks: string[] = []
    for (const msg of claimed) {
      const cls = classifyAgentMessage(msg.from_agent, msg.to_agent, msg.owner_verified)
      if (!cls) {
        // The claim already flipped the row to 'delivered'; a silent skip
        // here is invisible message loss (delivered in the DB, never shown
        // to the agent, no log, no retry). Surface it like the router does.
        logger.warn({ id: msg.id, rawFrom: msg.from_agent }, 'drain-inbox: message rejected, from_agent cannot be framed safely')
        if (!markMessageFailed(msg.id, 'Invalid or empty from_agent')) {
          logger.warn({ id: msg.id }, 'markMessageFailed affected 0 rows (deleted concurrently?)')
        }
        continue
      }
      const { prefix, wrapped } = wrapAgentMessageForDelivery(cls.category, cls.safeFrom, msg.from_agent, msg.content, msg.id, msg.origin_note)
      blocks.push(prefix + wrapped)
    }
    json(res, { count: blocks.length, text: blocks.join('\n\n') })
    return true
  }

  const restartMatch = path.match(/^\/api\/agents\/([^/]+)\/restart$/)
  if (restartMatch && method === 'POST') {
    const name = decodeURIComponent(restartMatch[1])
    // The main agent runs in the systemd/launchd-managed `<id>-channels` session,
    // not the `agent-<name>` template. Restart it through the channels helper --
    // the agent-process path would spawn a rogue duplicate session and fire
    // `/remote-control` (needs a full-scope login token the agent lacks). Mirror
    // the precedent in the channels-config handler above. Sub-agents unchanged.
    if (isMainChannelsAgent(name)) {
      const r = hardRestartMarveenChannels()
      if (r.ok) { json(res, { ok: true }); return true }
      json(res, { error: r.error || 'Restart failed' }, 500)
      return true
    }
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    // #932 (upstream e9db88432, RESTARTSTOPPED1005): a restart must not resurrect
    // an agent that was stopped on purpose. restartAgentProcess() starts a
    // non-running agent outright, so a caller that walks the whole agent list (a
    // token-swap or maintenance script) brought back every agent an operator had
    // stopped. A running agent restarts as before; a stopped one that is still
    // desired is started, as the reconciler would; a stopped one that is NOT
    // desired is refused (409), /start is the one door that runs it. A remote
    // agent whose host does not answer gets its own answer (503): nobody knows
    // whether it runs, and a restart over a dead ssh link cannot succeed.
    const runStateNow = agentRunState(name)
    if (runStateNow === 'unreachable') {
      json(res, { error: 'Agent runs on a remote host that is not reachable right now, so its run state is unknown; nothing was restarted', code: 'host-unreachable' }, 503)
      return true
    }
    if (runStateNow !== 'running' && !getDesiredAgents().has(name)) {
      json(res, { error: 'Agent is not running and was stopped on purpose (not in the desired run-state); use /start to run it', code: 'stopped-not-desired' }, 409)
      return true
    }
    // Optional { "fresh": true } body -> no `--continue` (see /start note).
    let restartFresh = false
    try { restartFresh = JSON.parse((await readBody(req)).toString() || '{}').fresh === true } catch {}
    const result = restartAgentProcess(name, { fresh: restartFresh })
    if (result.ok) { json(res, { ok: true }); return true }
    json(res, { error: result.error }, 400)
    return true
  }

  const statusMatch = path.match(/^\/api\/agents\/([^/]+)\/status$/)
  if (statusMatch && method === 'GET') {
    const name = decodeURIComponent(statusMatch[1])
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    json(res, getAgentProcessInfo(name))
    return true
  }

  // --- Per-agent export/import bundle (move an agent to another machine) ---
  //
  // GET  /api/agents/:name/export?secrets=1   -> downloads a .tar.gz bundle
  // POST /api/agents/import                   -> uploads a bundle (multipart)
  //
  // The bundle is the portable subset of agents/<name>/ (identity + behaviour),
  // with channel tokens included only when ?secrets=1 is set explicitly. See
  // src/web/agent-bundle.ts. The main agent lives at PROJECT_ROOT (not under
  // agents/) so it is not exportable this way -- use scripts/backup.sh for a
  // whole-host move.
  // GET /api/agents/export-all?secrets=1 -> a single .tar.gz of EVERY sub-agent
  // (the main agent lives at PROJECT_ROOT and is excluded). Must be matched
  // before the generic /api/agents/:name GET further down, or "export-all"
  // would be read as an agent name.
  if (path === '/api/agents/export-all' && method === 'GET') {
    const names = listAgentNames().filter((n) => n !== MAIN_AGENT_ID)
    if (names.length === 0) { json(res, { error: 'No agents to export' }, 404); return true }
    const includeSecrets = /[?&]secrets=(1|true)\b/.test(req.url || '')
    const work = mkdtempSync(join(tmpdir(), 'marveen-fleet-dl-'))
    const outPath = join(work, fleetBundleFilename())
    try {
      exportAllAgentsBundle(outPath, names, {
        includeSecrets,
        exportedBy: MAIN_AGENT_ID,
        exportedAt: new Date().toISOString(),
      })
      const data = readFileSync(outPath)
      res.writeHead(200, {
        'Content-Type': 'application/gzip',
        'Content-Disposition': `attachment; filename="${fleetBundleFilename()}"`,
        'Content-Length': String(data.length),
        'Cache-Control': 'private, no-store',
      })
      res.end(data)
    } catch (err) {
      logger.error({ err }, 'Fleet export failed')
      json(res, { error: 'Export failed', detail: err instanceof Error ? err.message : String(err) }, 500)
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
    return true
  }

  const exportMatch = path.match(/^\/api\/agents\/([^/]+)\/export$/)
  if (exportMatch && method === 'GET') {
    const name = decodeURIComponent(exportMatch[1])
    if (name === MAIN_AGENT_ID) {
      json(res, { error: 'The main agent cannot be exported as a bundle; use scripts/backup.sh for a whole-host move.' }, 400)
      return true
    }
    if (!existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    const includeSecrets = /[?&]secrets=(1|true)\b/.test(req.url || '')
    const work = mkdtempSync(join(tmpdir(), 'marveen-agent-dl-'))
    const outPath = join(work, bundleFilename(name))
    try {
      exportAgentBundle(name, outPath, {
        includeSecrets,
        exportedBy: MAIN_AGENT_ID,
        exportedAt: new Date().toISOString(),
      })
      const data = readFileSync(outPath)
      res.writeHead(200, {
        'Content-Type': 'application/gzip',
        'Content-Disposition': `attachment; filename="${bundleFilename(name)}"`,
        'Content-Length': String(data.length),
        'Cache-Control': 'private, no-store',
      })
      res.end(data)
    } catch (err) {
      logger.error({ err, name }, 'Agent export failed')
      json(res, { error: 'Export failed', detail: err instanceof Error ? err.message : String(err) }, 500)
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
    return true
  }

  if (path === '/api/agents/import' && method === 'POST') {
    const body = await readBody(req)
    const contentType = req.headers['content-type'] || ''
    let bundle: Buffer | undefined
    let overrideName = ''
    let overwrite = false
    if (contentType.includes('multipart/form-data')) {
      const { file, fields } = parseMultipart(body, contentType)
      if (file) bundle = file.data
      overrideName = (fields.name || '').trim()
      overwrite = fields.overwrite === '1' || fields.overwrite === 'true'
    } else {
      // Raw .tar.gz body; name/overwrite from query string.
      bundle = body
      const url = req.url || ''
      const nameMatch = url.match(/[?&]name=([^&]+)/)
      if (nameMatch) overrideName = decodeURIComponent(nameMatch[1]).trim()
      overwrite = /[?&]overwrite=(1|true)\b/.test(url)
    }
    if (!bundle || bundle.length === 0) { json(res, { error: 'No bundle uploaded' }, 400); return true }
    try {
      // One endpoint accepts either format: peek the manifest, then dispatch to
      // the single-agent or whole-fleet importer.
      if (peekBundleKind(bundle) === 'fleet') {
        const result = importAllAgentsBundle(bundle, { overwrite })
        logger.info(
          { imported: result.imported.map((a) => a.name), skipped: result.skipped, secrets: result.includesSecrets },
          'Fleet imported from bundle',
        )
        // Any collision (even with some fresh agents already imported) returns
        // 409 so the UI can offer to overwrite the rest; re-POSTing with
        // overwrite=1 is idempotent for the already-imported ones.
        const hasCollision = result.skipped.some((s) => s.reason === 'already exists')
        json(res, {
          ok: true,
          kind: 'fleet',
          imported: result.imported,
          skipped: result.skipped,
          includedSecrets: result.includesSecrets,
        }, hasCollision ? 409 : 200)
        return true
      }

      const result = importAgentBundle(bundle, { overrideName: overrideName || undefined, overwrite })
      logger.info({ name: result.name, overwritten: result.overwritten, secrets: result.manifest.includesSecrets }, 'Agent imported from bundle')
      json(res, {
        ok: true,
        kind: 'agent',
        name: result.name,
        overwritten: result.overwritten,
        includedSecrets: result.manifest.includesSecrets,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      // A name collision without overwrite is a 409 the UI can offer to resolve;
      // everything else (malformed bundle, bad name) is a 400.
      const status = /already exists/.test(msg) ? 409 : 400
      json(res, { error: msg }, status)
    }
    return true
  }

  // GET /api/agents/deleted -- what is recoverable, and since when.
  //
  // A trash nobody can open from the dashboard is not a safety net: the whole
  // point of moving a deleted agent aside instead of destroying it is that the
  // owner can put it back WITHOUT a terminal. On a fresh install the directory
  // does not exist yet, and that is the honest empty case -- distinguished
  // below from "the directory is there but unreadable", which is a fault.
  if (path === '/api/agents/deleted' && method === 'GET') {
    const trashRoot = join(STORE_DIR, 'deleted-agents')
    if (!existsSync(trashRoot)) { json(res, { entries: [], readable: true }); return true }
    let names: string[]
    try {
      names = readdirSync(trashRoot)
    } catch (e) {
      json(res, { entries: [], readable: false, error: (e as Error).message })
      return true
    }
    const entries = names
      .filter(entry => { try { return statSync(join(trashRoot, entry)).isDirectory() } catch { return false } })
      .map(entry => {
        // "<name>-<ISO timestamp with : and . replaced by ->": the timestamp
        // is a fixed shape, so the name is everything before it. Splitting on
        // the first '-' would truncate every agent whose name contains one.
        const m = entry.match(/^(.*)-(\d{4}-\d{2}-\d{2}T[\d-]+Z)$/)
        const agentName = m ? m[1]! : entry
        const deletedAt = m ? m[2]! : null
        let model: string | null = null
        let profile: string | null = null
        try {
          const cfgRaw = readFileSync(join(trashRoot, entry, 'agent-config.json'), 'utf-8')
          const cfg = JSON.parse(cfgRaw) as { model?: string; securityProfile?: string }
          model = cfg.model ?? null
          profile = cfg.securityProfile ?? null
        } catch { /* no config, or unreadable: shown as unknown, never invented */ }
        let deletedAtMs: number | null = null
        try { deletedAtMs = statSync(join(trashRoot, entry)).mtimeMs } catch { /* keep null */ }
        return { entry, name: agentName, deletedAt, deletedAtMs, model, profile, exists: existsSync(agentDir(agentName)) }
      })
      .sort((a, b) => (b.deletedAtMs ?? 0) - (a.deletedAtMs ?? 0))
    json(res, { entries, readable: true })
    return true
  }

  // POST /api/agents/deleted/:entry/restore -- put it back under its own name.
  const restoreMatch = path.match(/^\/api\/agents\/deleted\/([^/]+)\/restore$/)
  if (restoreMatch && method === 'POST') {
    const entry = decodeURIComponent(restoreMatch[1]!)
    // The entry name comes from the URL, so it must not be able to walk out of
    // the trash directory: reject anything with a separator or a dot-segment.
    if (!entry || entry.includes('/') || entry.includes('\\') || entry.includes('..')) {
      json(res, { error: 'Ervenytelen bejegyzes' }, 400); return true
    }
    const trashRoot = join(STORE_DIR, 'deleted-agents')
    const src = join(trashRoot, entry)
    if (!existsSync(src)) { json(res, { error: 'Nincs ilyen torolt ugynok' }, 404); return true }
    const m = entry.match(/^(.*)-(\d{4}-\d{2}-\d{2}T[\d-]+Z)$/)
    const agentName = m ? m[1]! : entry
    const dest = agentDir(agentName)
    // Never overwrite a live agent that has since taken the name back: that
    // would be a second silent deletion, of exactly the kind this change exists
    // to prevent.
    if (existsSync(dest)) {
      json(res, { error: `Mar letezik ilyen nevu ugynok: ${agentName}. Nevezd at vagy torold eloszor.` }, 409)
      return true
    }
    try {
      renameSync(src, dest)
    } catch (e) {
      json(res, { error: `A visszaallitas nem sikerult: ${(e as Error).message}` }, 500)
      return true
    }
    const actor = ctx.auth ? (ctx.auth.user ?? ctx.auth.device ?? ctx.auth.peer ?? ctx.auth.kind) : 'ismeretlen'
    try {
      logConfigChange('agents.restored', null, `${agentName} (${entry})`, actor)
    } catch (e) {
      logger.error({ agent: agentName, actor, err: (e as Error).message }, 'Agent restored but the audit row could NOT be written')
    }
    logger.warn({ agent: agentName, actor, entry }, 'Agent restored from store/deleted-agents')
    // Deliberately NOT re-added to the desired run-state: coming back must not
    // start it. The owner decides when it runs again.
    json(res, { ok: true, name: agentName })
    return true
  }

  const agentMatch = path.match(/^\/api\/agents\/([^/]+)$/)
  if (agentMatch && method === 'GET') {
    const name = decodeURIComponent(agentMatch[1])
    if (!isKnownAgent(name)) { json(res, { error: 'Agent not found' }, 404); return true }
    json(res, await getAgentDetail(name))
    return true
  }

  if (agentMatch && method === 'PUT') {
    const name = decodeURIComponent(agentMatch[1])
    if (!isKnownAgent(name)) { json(res, { error: 'Agent not found' }, 404); return true }
    if (isMainChannelsAgent(name)) {
      json(res, { error: 'Main agent configuration is read-only through the dashboard API' }, 400)
      return true
    }
    const body = await readBody(req)
    const configRoot = agentConfigRoot(name)
    const data = JSON.parse(body.toString()) as {
      claudeMd?: string; soulMd?: string; mcpJson?: string; model?: string
      authMode?: AuthMode; apiKey?: string; claudePlan?: string; memoryIsolation?: boolean
      modelProfile?: string | null; displayName?: string
    }

    // Unknown fields are rejected rather than silently dropped -- see
    // agent-put-fields.ts for why, and for the securityProfile redirect.
    const fieldCheck = checkAgentPutFields(name, data)
    if (!fieldCheck.ok) {
      json(res, { error: fieldCheck.message, rejected: fieldCheck.rejected, writable: AGENT_PUT_WRITABLE_FIELDS }, 400)
      return true
    }

    // The model id ends up in the agent's launch command line (upstream #866):
    // refuse a malformed one BEFORE any of the other fields is written, so a
    // 400 leaves the agent untouched.
    if (data.model !== undefined && !isValidModelId(data.model)) {
      json(res, { error: new InvalidModelIdError(data.model).message }, 400)
      return true
    }

    if (data.memoryIsolation !== undefined) {
      // The main agent's cwd IS the install repo root, which is already a git
      // root: a memory boundary there is meaningless, and exposing the knob
      // for it would invite the classic main-agent footgun. Sub-agents only.
      if (isMainChannelsAgent(name)) {
        json(res, { error: 'memoryIsolation is not applicable to the main agent' }, 400)
        return true
      }
      writeAgentMemoryIsolation(name, data.memoryIsolation === true)
    }
    if (data.displayName !== undefined) {
      const dn = data.displayName.trim()
      if (!dn) { json(res, { error: 'displayName cannot be empty' }, 400); return true }
      writeAgentDisplayName(name, dn)
    }
    if (data.claudeMd !== undefined) {
      atomicWriteFileSync(join(configRoot, 'CLAUDE.md'), data.claudeMd)
      // A stale dashboard-editor buffer can carry a pre-federation snapshot
      // (or a block from a since-disabled state): reconcile the managed
      // federation section right after the write, not just at boot -- the
      // service runs for weeks between restarts. No-op for sub-agents.
      if (name === MAIN_AGENT_ID) ensureFederationClaudeMdSection()
    }
    if (data.soulMd !== undefined) atomicWriteFileSync(join(agentDir(name), 'SOUL.md'), data.soulMd)
    if (data.mcpJson !== undefined) atomicWriteFileSync(join(agentDir(name), '.mcp.json'), data.mcpJson)
    if (data.model !== undefined) writeAgentModel(name, data.model)
    // Card c755f4b2 Block B: optional generic capability tier. An unknown id
    // is a 400, never a persisted value -- storing one would leave the UI
    // showing a profile while resolution silently fell back to the install
    // default, i.e. a model change nobody asked for. Empty string clears it.
    if (data.modelProfile !== undefined) {
      if (data.modelProfile === '' || data.modelProfile === null) {
        writeAgentModelProfile(name, null)
      } else if (isModelProfileId(data.modelProfile)) {
        const mapState = readModelProfileMap()
        if (!mapState) {
          json(res, { error: 'No model-profile map is provisioned on this deployment; a modelProfile cannot be honoured yet.' }, 400)
          return true
        }
        if (!mapState.ok) {
          json(res, { error: `Model-profile map is unusable: ${mapState.error}` }, 400)
          return true
        }
        writeAgentModelProfile(name, data.modelProfile)
      } else {
        json(res, { error: `modelProfile must be one of ${MODEL_PROFILE_IDS.join('|')}` }, 400)
        return true
      }
    }
    if (data.authMode !== undefined) {
      writeAgentAuthMode(name, data.authMode)
      if (data.authMode === 'api' && typeof data.apiKey === 'string' && data.apiKey.trim()) {
        setSecret(`agent-${name}-api-key`, `API key for agent ${name}`, data.apiKey.trim())
      }
      if (data.authMode !== 'api') {
        deleteSecret(`agent-${name}-api-key`)
      }
    }
    // Named Claude plan id. Empty string clears it (-> raw claudeConfigDir /
    // default). A non-empty id MUST exist in the registry, otherwise the
    // dashboard would show the agent as plan-assigned while launch silently
    // falls back to a different login (state/launch drift). Reject unknown ids
    // rather than persist them.
    if (data.claudePlan !== undefined) {
      // The main agent's Claude login comes up via channels.sh (hardcoded
      // CLAUDE_CONFIG_DIR), not this per-agent path, so a plan set here would be
      // a silent no-op at launch. Reject loudly rather than mislead the UI.
      if (name === MAIN_AGENT_ID) {
        json(res, { error: 'main agent plan is managed via channels.sh, not settable here' }, 400)
        return true
      }
      const planId = data.claudePlan.trim()
      if (planId && !readClaudePlans().some(p => p.id === planId)) {
        json(res, { error: `Ismeretlen Claude plan id: ${planId}` }, 400)
        return true
      }
      writeAgentClaudePlan(name, planId)
    }
    json(res, { ok: true })
    return true
  }

  if (agentMatch && method === 'DELETE') {
    const name = decodeURIComponent(agentMatch[1])
    // The UI hides the delete button for the main agent (its own detail view
    // is a special-cased, read-only panel), but that's a frontend nicety, not
    // a guarantee -- this is the only thing standing between a stray request
    // and rmSync-ing the coordinator's own directory out from under itself.
    if (name === MAIN_AGENT_ID) { json(res, { error: 'A fő ágens nem törölhető' }, 400); return true }
    const dir = agentDir(name)
    if (!existsSync(dir)) { json(res, { error: 'Agent not found' }, 404); return true }

    // Deleting an agent used to be irreversible AND traceless: rmSync, no
    // record anywhere. On 2026-08-23 seven agents went in one batch and one of
    // them (Gypsy) was never named by the owner -- and afterwards NOTHING in
    // this system could say who did it or when, because config_change_log had
    // no row, store_file_audit does not watch agents/, and the directory was
    // simply gone. Both halves are fixed here.
    //
    // Half one: the directory is MOVED aside, not destroyed. A wrong delete
    // stays recoverable without reaching for a nightly backup (which, until
    // today, did not even carry agent-config.json).
    // A running agent's session must be stopped BEFORE its directory moves.
    // Left alive, the orphaned Claude Code session rewrites its own config dir,
    // recreating a partial agents/<name>/ that makes the name "known" again: an
    // empty draft showing running=true (upstream 2026-08-01 report). The stop
    // reads the agent's config (remote host, channel) from the dir, so the
    // order matters. A failed stop is logged, never allowed to block the delete.
    if (isAgentRunning(name)) {
      const stopRes = stopAgentProcess(name)
      if (!stopRes.ok) logger.warn({ agent: name, err: stopRes.error }, 'agent delete: could not stop the running session first')
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const trashRoot = join(STORE_DIR, 'deleted-agents')
    const trashDir = join(trashRoot, `${name}-${stamp}`)
    // Half two: the identity is snapshotted BEFORE the move, so the audit row
    // is readable on its own even if the trash is later cleaned out. An
    // unreadable config is recorded as exactly that -- never as "no config",
    // which would be the same silent zero that hid the original deletion.
    let snapshot = 'agent-config.json: hianyzik'
    const cfgPath = join(dir, 'agent-config.json')
    if (existsSync(cfgPath)) {
      try {
        snapshot = readFileSync(cfgPath, 'utf-8').replace(/\s+/g, ' ').slice(0, 2000)
      } catch (e) {
        snapshot = `agent-config.json: olvashatatlan (${(e as Error).message})`
      }
    }
    let trashed = ''
    try {
      mkdirSync(trashRoot, { recursive: true })
      renameSync(dir, trashDir)
      trashed = trashDir
    } catch (e) {
      // Cross-device or permission failure must not turn a delete into a
      // half-delete: fall back to the old behaviour, but say so in the audit
      // row rather than letting it look like a clean recoverable delete.
      logger.warn({ agent: name, err: (e as Error).message }, 'agent delete: could not move to store/deleted-agents, removing outright')
      rmSync(dir, { recursive: true, force: true })
      trashed = `NEM MENTHETO (${(e as Error).message}) -- veglegesen torolve`
    }
    const actor = ctx.auth ? (ctx.auth.user ?? ctx.auth.device ?? ctx.auth.peer ?? ctx.auth.kind) : 'ismeretlen'
    // The audit write must never be what turns a completed delete into a 500:
    // the directory has already moved by now, so throwing here would report
    // failure for something that happened. It must not fail SILENTLY either --
    // an audit trail nobody notices missing is the defect this whole change is
    // about -- so the fallback is a loud error line carrying the same facts.
    try {
      logConfigChange('agents.deleted', `${snapshot} | visszaallithato: ${trashed}`, null, actor)
    } catch (e) {
      logger.error(
        { agent: name, actor, trashed, snapshot, err: (e as Error).message },
        'Agent deleted but the audit row could NOT be written',
      )
    }
    logger.warn({ agent: name, actor, trashed }, 'Agent deleted')
    cleanupTeamReferences(name)
    // Deleting an agent is at least as strong a statement of intent as stopping
    // one, so it must clear the desired run-state the same way /stop does.
    // Without this the name outlives its directory in agents-desired.json, and
    // the reconciler keeps trying to start something that no longer exists --
    // a permanent error-level log line for a machine that is behaving
    // correctly. The sharper hazard is later: create an agent with the same
    // name again and the stale entry starts it immediately, unasked.
    removeDesiredAgent(name)
    json(res, { ok: true })
    return true
  }

  // GET /api/agents/:name/voice-config
  const voiceConfigMatch = path.match(/^\/api\/agents\/([^/]+)\/voice-config$/)
  if (voiceConfigMatch && method === 'GET') {
    const name = decodeURIComponent(voiceConfigMatch[1])
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    json(res, { ...readAgentVoiceConfig(name), availableVoices: Array.from(KNOWN_VOICE_MODELS) })
    return true
  }

  // PUT /api/agents/:name/voice-config
  // Body: { responseMode?: 'text'|'voice'|'auto', voiceModel?: string }
  if (voiceConfigMatch && method === 'PUT') {
    const name = decodeURIComponent(voiceConfigMatch[1])
    if (name !== MAIN_AGENT_ID && !existsSync(agentDir(name))) { json(res, { error: 'Agent not found' }, 404); return true }
    const body = await readBody(req)
    let data: { responseMode?: string; voiceModel?: string }
    try { data = JSON.parse(body.toString()) } catch { json(res, { error: 'invalid JSON' }, 400); return true }
    try {
      writeAgentVoiceConfig(name, {
        responseMode: data.responseMode as 'text' | 'voice' | 'auto' | undefined,
        voiceModel: data.voiceModel,
      })
    } catch (err: unknown) {
      json(res, { error: err instanceof Error ? err.message : 'invalid config' }, 400)
      return true
    }
    json(res, { ok: true, ...readAgentVoiceConfig(name) })
    return true
  }

  return false
}
