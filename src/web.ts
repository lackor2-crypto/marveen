import { healProjectFoldersForPersonsGroup } from './project-folder-follow.js'
import { seedDefaultProjects } from './project-defaults.js'
import http from 'node:http'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { execSync, execFileSync } from 'node:child_process'
import { PROJECT_ROOT, WEB_HOST, DASHBOARD_PUBLIC_URL, DASHBOARD_ALLOWED_ORIGINS, MAIN_AGENT_ID, STORE_DIR, APP_LANG, currentBrandName, CODE_WORKTREE_ROOT } from './config.js'
import { loadOrCreateDashboardToken } from './web/dashboard-auth.js'
import { startDashboardTokenGuard, stopDashboardTokenGuard } from './web/dashboard-token-guard.js'
import { resolveAuth, requiresAuth, isFederationWireEndpoint, isAutofillWireEndpoint, type AuthResult } from './web/auth-gate.js'
import { sweepExpiredSessions } from './web/auth-sessions.js'
import { autoPurgeTrash, explorerRoot, migrateLegacyTrash } from './life-explorer.js'
import { prewarmOffThread } from './life-list-offthread.js'
import { refreshAccountsInBackground, machineIdentityAsync } from './web/claude-auth-runner.js'
import { getEffectiveSettingValue } from './settings-store.js'
import { sweepExpiredDeviceKeys } from './web/auth-device-keys.js'
import { isBlockedCrossOriginWrite, originMatchesServedHost } from './web/csrf-origin.js'
import { json, readBody } from './web/http-helpers.js'
import { detectLanIp, detectTailscaleServeUrl } from './web/network-info.js'
import { AGENTS_BASE_DIR, listAgentNames, CorruptConfigError } from './web/agent-config.js'
import { startDashboardBackup } from './backup/dashboard.js'
import { compactAgentClaudeMds, compactClaudeMdFile } from './web/claude-md-compact.js'
import { compactSkillsDir } from './web/skill-desc-digest.js'
import { ensureAgentHooks, ensureUserPermissionMode, ensureUserRuleReminderPair, ensureAgentStalenessHook, ensureEgressGate, ensureGovernanceGatesRemoved, ensureQuarantineReader, watchEgressAllowlistForReaderRender, ensureDefaultScheduledTasks, agentSettingsPath, ensureAutonomySection, ensureAgentSkills, ensureAskBackSection, ensureGlobalAskBackRule, ensureRecheckSection, ensureGlobalRecheckRule, ensureWakeGreetingSection, ensureGlobalWakeGreetingRule, ensureDelegateCheckSection, ensureGlobalDelegateCheckRule, ensureStrayFileGate, ensureNoStrayFilesSection, ensureGlobalNoStrayFilesRule, ensureLandingSection, ensureGlobalLandingRule, ensureOneCardOneFixSection, ensureGlobalOneCardOneFixRule, ensureAgentIdentitySection, ensureGlobalAgentIdentityRule, ensureNoLiveTreeSection, ensureGlobalNoLiveTreeRule, ensureCompletionReportSection, ensureGlobalCompletionReportRule, ensureKanbanWaitingMoveSection, ensureGlobalKanbanWaitingMoveRule, ensureCardReferenceSection, ensureGlobalCardReferenceRule, ensureOwnerLanguageSection, ensureGlobalOwnerLanguageRule, ensureAvailabilitySection, ensureGlobalAvailabilityRule, ensureShortReplySection, ensureGlobalShortReplyRule, ensureBrowserClickthroughSection, ensureGlobalBrowserClickthroughRule, ensureFollowReferenceSection, ensureGlobalFollowReferenceRule, ensureNoHiddenLimitsSection, ensureGlobalNoHiddenLimitsRule, ensureTestSandboxSection, ensureGlobalTestSandboxRule, ensureWebResearchSaveSection, ensureGlobalWebResearchSaveRule, ensureRootCauseFixSection, ensureRegressionTestSection, ensureNoFreezeSection, ensureNoDeleteOnMoveSection, ensureNoFileSendSection, ensureGlobalNoFileSendRule, ensureDispatcherDecidesSection, ensureGlobalDispatcherDecidesRule, ensureGlobalRegressionTestRule, ensureGlobalNoFreezeRule, ensureGlobalNoDeleteOnMoveRule, ensureGlobalRootCauseFixRule, ensureWorkItemFolderFilesSection, ensureLetterHeadSection, ensureGlobalLetterHeadRule, ensureGlobalWorkItemFolderFilesRule, ensureStatusLine } from './web/agent-scaffold.js'
import { shouldRegisterHooks, pruneStaleHooksFromSettingsFile } from './web/hook-registration-guard.js'
import { refreshMarveenBotUsername } from './web/telegram.js'
import { startMessageRouter } from './web/message-router.js'
import { registerAgentLiveGate } from './web/agent-live-gate-runner.js'
import { startTelegramInboxWakeWatcher } from './web/telegram-inbox-wake.js'
import { startDeadAgentReplyWatcher } from './web/dead-agent-reply.js'
import { startUpdateChecker } from './web/update-checker.js'
import { startScheduleRunner } from './web/schedule-runner.js'
import { startChannelPluginMonitor } from './web/channel-monitor.js'
import { startInboundProber } from './web/inbound-probe.js'
import { startChannelHealthMonitor } from './web/channel-health-monitor.js'
import { startStuckInputWatcher } from './web/stuck-input-watcher.js'
import { startInboxNudgeWatcher } from './web/inbox-nudge-watcher.js'
import { startLimitWakeRunner, LIMIT_WAKE_INTERVAL_MS, LIMIT_WAKE_INITIAL_DELAY_MS } from './web/limit-wake-runner.js'
import { checkAgentParity } from './web/agent-parity-check.js'
import { startStuckToolCallWatcher } from './web/stuck-tool-call-watcher.js'
import { startReauthHealer } from './web/reauth-healer.js'
import { startAutoRestartRunner } from './web/auto-restart-runner.js'
import { startModelFallbackRunner } from './web/model-fallback-runner.js'
import { startContextGuardRunner } from './web/context-guard-runner.js'
import { startContextRestartGateRunner } from './web/context-restart-gate-runner.js'
import { collectTokenUsage } from './web/token-usage.js'
import { ensureAutonomyCategories } from './autonomy.js'
import { logger } from './logger.js'
import { recentStalls, recentStallSamples, startEventLoopWatch, trackRequest } from './web/event-loop-watch.js'
import { slowFsReport, startSlowFsWatch } from './web/slow-fs-watch.js'
import { bumpDepotEpoch, listingCacheStats, requestMayChangeDepot, startDepotWriteEpoch } from './web/work-folders-cache.js'
import { startGlobalSkillSeeder } from './web/skill-scope.js'
import { migrateWordStores } from './workbench-worddoc.js'
import { startTelegramReplyMetaPatcher } from './telegram-reply-meta-patch.js'
import { startAvailabilityWatch } from './web/agent-availability-watch.js'
import { startLiveUsageSampler } from './web/live-usage-sampler.js'
import { startCardNudge } from './web/card-work-nudge-job.js'
import { listMounts } from './life-mounts.js'
import { reconcileMountLinks } from './life-mount-links.js'
import { liveSweepDeps, sweepWorktrees, SWEEP_INTERVAL_MS } from './web/worktree-sweeper.js'
import { startLinkedDocsGuard } from './linked-docs-guard.js'
import { listBusyCodeTaskWorkspaces } from './web/code-bridge-store.js'
import { worktreeNameFor } from './web/code-live-tree-worktree.js'
import { startWeeklySummarySweeper } from './workbench-weekly.js'
import { startTodoReminderSweeper } from './workbench-todo-reminder.js'
import { startSystemDepsMonitor } from './system-deps.js'
import { scanInstalledClaude } from './claude-model-discovery.js'
import { startClaudeCliUpdateScheduler } from './claude-cli-updater.js'
import { registerDiscoveredClaudeModels } from './config-registry.js'
import { initVisionAdapters } from './life-vision-adapter.js'
import { primeOcrLanguages } from './life-inbox-systools.js'
import { yieldToLoop } from './yield-loop.js'
import { autoInstallVision } from './vision-install.js'
import { tryHandleAuth } from './web/routes/auth.js'
import { tryHandleSecurity } from './web/routes/security.js'
import { tryHandleProfiles } from './web/routes/profiles.js'
import { tryHandleMessages } from './web/routes/messages.js'
import { tryHandleFederation } from './web/routes/federation.js'
import { startFederationPoller } from './web/federation/poller.js'
import { startCapabilitySummaryRunner } from './web/federation/capability-runner.js'
import { tryHandleCode } from './web/routes/code.js'
import { startCodeBridgeServices } from './web/code-bridge-services.js'
import { provisionOwnExecutors } from './web/code-own-executor.js'
import { giveEveryProgrammerOwnSettings } from './web/code-own-settings.js'
import { startProgressMirrorRunner, PROGRESS_MIRROR_INTERVAL_MS } from './web/progress-mirror-runner.js'
import { ensureFederationClaudeMdSection } from './web/federation/onboarding.js'
import { tryHandleAgentTerminal } from './web/routes/agent-terminal.js'
import { tryHandleAgentConversation } from './web/routes/agent-conversation.js'
import { tryHandleAgentTaskState } from './web/routes/agent-taskstate.js'
import { sweepOrphanTaskStates } from './web/agent-taskstate.js'
import { tryHandleDailyLog } from './web/routes/daily-log.js'
import { tryHandlePrLedger } from './web/routes/pr-ledger.js'
import { tryHandleHeartbeat } from './web/routes/heartbeat.js'
import { startPrLedgerRunner } from './web/pr-ledger-runner.js'
import { tryHandleMemories } from './web/routes/memories.js'
import { tryHandleReflect } from './web/routes/reflect.js'
import { tryHandleMigrate } from './web/routes/migrate.js'
import { tryHandleKanban } from './web/routes/kanban.js'
import { tryHandleSchedules } from './web/routes/schedules.js'
import { tryHandleConnectors } from './web/routes/connectors.js'
import { tryHandleDocs } from './web/routes/docs.js'
import { tryHandleResearch } from './web/routes/research.js'
import { tryHandleConnectorsHu } from './web/routes/connectors-hu.js'
import { tryHandleAgentsSkills } from './web/routes/agents-skills.js'
import { tryHandleSkills } from './web/routes/skills.js'
import { tryHandleAgents } from './web/routes/agents.js'
import { tryHandleMarveen } from './web/routes/marveen.js'
import { tryHandleRecall } from './web/routes/recall.js'
import { tryHandleBackgroundTasks, sweepOrphanedBackgroundTasks } from './web/routes/background-tasks.js'
import { tryHandleOverview, prewarmOverviewCounts } from './web/routes/overview.js'
import { prewarmLoginProbes } from './web/system-health.js'
import { tryHandleAccounts } from './web/routes/accounts.js'
import { tryHandleConnections } from './web/routes/connections.js'
import { tryHandleDriveBrowser } from './web/routes/drive-browser.js'
import { tryHandleGithubBrowser } from './web/routes/github-browser.js'
// Ez a negy modul 2026-08-16-an KIESETT a bekotesbol (a munkafa egy regebbi
// allapotra ugrott vissza, es a web.ts-t senki nem allitotta helyre). A
// route-fajlok vegig megvoltak es le is fordultak a dist-be -- csak SOHA nem
// futottak le, mert semmi nem hivta oket. Ettol lett nema halott a Fotok, a
// Depo, a Drive-szinkron es az Ujrainditas: a lap betoltodott, a keresek pedig
// 404-re futottak. Egy le nem forditott fajl kiabal; egy be nem kotott fajl
// csendben nem letezik -- ezert all ra kulon teszt (web-boot-order).
import { tryHandleDepot } from './web/routes/depot.js'
import { pruneEmptyStorageDirs, restoreBuriedSystemFolders } from './depot.js'
import { tryHandleLife } from './web/routes/life.js'
import { tryHandleStorages } from './web/routes/storages.js'
import { tryHandleAppWatch } from './web/routes/app-watch.js'
import { runWatch as runAppPageWatch } from './app-page-watch.js'
import { sendMarveenAlert as sendAppWatchAlert } from './web/telegram.js'
import { ownerLang as appWatchOwnerLang } from './owner-lang.js'
import { tryHandleMega } from './web/routes/mega.js'
import { tryHandleCloudUpload } from './web/routes/cloud-upload.js'
import { tryHandleBackupRules } from './web/routes/backup-rules.js'
import { tryHandleDriveSync } from './web/routes/drive-sync.js'
import { tryHandlePhotosPicker } from './web/routes/photos-picker.js'
import { tryHandleSystemRestart } from './web/routes/system-restart.js'
import { tryHandleUpdates } from './web/routes/updates.js'
import { tryHandleOnboarding } from './web/routes/onboarding.js'
import { tryHandleSetupWizard } from './web/routes/setup-wizard.js'
import { tryHandleStatus } from './web/routes/status.js'
import { tryHandleAutonomy } from './web/routes/autonomy.js'
import { tryHandleFileClaims } from './web/routes/file-claims.js'
import { sweepExpiredClaims } from './web/file-claims-store.js'
import { startUncommittedWorkWatcher } from './web/uncommitted-work-runner.js'
import { tryHandleApprovals, startApprovalTimeoutSweeper } from './web/routes/approvals.js'
import { sweepApprovalVerifications, VERIFICATION_SWEEP_INTERVAL_MS } from './web/verification-sweep-job.js'
import { tryHandleTokenUsage } from './web/routes/token-usage.js'
import { tryHandleCosts, startCostsSyncTask } from './web/routes/costs.js'
import { tryHandlePersistentWindows } from './web/routes/persistent-windows.js'
import { tryHandleWindowsSettings } from './web/routes/windows-settings.js'
import { startWindowLayoutSyncTask } from './persistent-windows-sync.js'
import { tryHandleDebate } from './web/routes/debate.js'
import { tryHandleDebateRun } from './web/routes/debate-run.js'
import { tryHandleDebateModes } from './web/routes/debate-modes.js'
import { tryHandleDebateTemplates } from './web/routes/debate-templates.js'
import { tryHandleDebateReports } from './web/routes/debate-reports.js'
import { tryHandleOpenRouterOverview } from './web/routes/openrouter-overview.js'
import { tryHandleIdeas } from './web/routes/ideas.js'
import { tryHandleProjects } from './web/routes/projects.js'
import { clearProjectPlacesCache } from './project-places-auto.js'
import { clearProjectItemFilesCache } from './project-item-files.js'
import { tryHandleWorkbench } from './web/routes/workbench.js'
import { tryHandleBackup } from './web/routes/backup.js'
import { tryHandleBackupRestore } from './web/routes/backup-restore.js'
import { tryHandleWorkbenchAgent, resumeInterruptedWorkbenchTurns, startWorkbenchLimitResume } from './web/routes/workbench-agent.js'
import { migrateAllWorkItemFoldersAsync, ensureAllAttachmentsFoldersAsync } from './workbench-assets.js'
import { tryHandleEmail, warmEmailCaches } from './web/routes/email.js'
import { tryHandleToolLog } from './web/routes/tool-log.js'
import { tryHandleSpans } from './web/routes/spans.js'
import { tryHandleSkillUsage } from './web/routes/skill-usage.js'
import { tryHandleSettings } from './web/routes/settings.js'
import { tryHandleAuditLog } from './web/routes/audit-log.js'
import { tryHandleFleetQ } from './web/routes/fleet-q.js'
import { tryHandleStatic } from './web/routes/static.js'
import { tryHandleWorkbenchShareView } from './web/routes/workbench-share-view.js'
import { tryHandleVendor } from './web/routes/vendor.js'
import { tryHandleVoice } from './web/routes/voice.js'
import { tryHandleAutofill, isExtensionOrigin } from './web/routes/autofill.js'
import { tryHandleVaultSsh } from './web/routes/vault-ssh.js'
import { tryHandleFleet } from './web/routes/fleet.js'
import { tryHandleVaultSshKeys } from './web/routes/vault-ssh-keys.js'
import { tryHandleBrowser } from './web/routes/browser.js'
import { resumeVideoGenerations } from './workbench-video-gen-jobs.js'
import type { RouteContext } from './web/routes/types.js'
import { isMalformedBodyError, isBodyShapeError } from './web/malformed-body.js'
import { gatedInterval, gateStats } from './background-gate.js'
import { readContextWatch, startContextWatch } from './web/context-watch.js'
import { readContextTrim, writeContextTrim } from './web/context-trim.js'
import { currentPressure, machineBusy, pressureLimits } from './machine-pressure.js'

const WEB_DIR = join(PROJECT_ROOT, 'web')

function ensureDirs() {
  mkdirSync(AGENTS_BASE_DIR, { recursive: true })
}

export function startWebServer(port = 3420): http.Server {
  // SECURITY: Server binds to 127.0.0.1 (see server.listen below). The allowed
  // browser origins mirror that -- anything else is rejected to prevent CSRF
  // from malicious websites the user may visit while the dashboard is running.
  ensureDirs()
  // #1008: from here on nothing is queued for an agent that cannot work.
  registerAgentLiveGate()

  startEventLoopWatch()
  // #929: which synchronous call on a Windows drive (/mnt/*, 9p) holds the main thread? Shown at GET /api/perf/slow-fs.
  startSlowFsWatch()
  // #929: the shared Workbench tree listing is forgotten when the program writes under the depot itself.
  startDepotWriteEpoch(explorerRoot)
  const DASHBOARD_TOKEN = loadOrCreateDashboardToken()
  // #415: while we run, the file must hold the token we enforce -- agents read it.
  startDashboardTokenGuard(DASHBOARD_TOKEN)
  const allowedOrigins = new Set([
    `http://localhost:${port}`,
    `http://127.0.0.1:${port}`,
    ...( WEB_HOST !== 'localhost' && WEB_HOST !== '127.0.0.1' ? [`http://${WEB_HOST}:${port}`] : []),
    ...(DASHBOARD_PUBLIC_URL ? [DASHBOARD_PUBLIC_URL.replace(/\/$/, '')] : []),
    ...DASHBOARD_ALLOWED_ORIGINS.split(',').map((o) => o.trim().replace(/\/$/, '')).filter(Boolean),
  ])

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://localhost:${port}`)
    const path = url.pathname
    const method = req.method || 'GET'
    trackRequest(req, res, path)
    // #929: a request that can change something makes every remembered tree listing old (when it starts and when it ends).
    if (requestMayChangeDepot(method, path)) { const cause = 'req ' + method + ' ' + path.replace(/\/[0-9a-f]{6,}.*$/i, '/:id').slice(0, 60); bumpDepotEpoch(cause); res.once('close', () => bumpDepotEpoch(cause)) }

    const origin = req.headers.origin
    // Emit CORS headers for allowlisted origins AND for genuinely same-origin
    // requests reached via a reverse proxy (e.g. Tailscale Serve's ts.net host,
    // where the Origin host matches Host / X-Forwarded-Host). Without this, an
    // iOS Safari preflight for an Authorization-bearing /api/ fetch over the
    // proxy gets a 204 with no Access-Control-* headers and the browser blocks
    // the request -- the page shell loads but no data does. Authorization must be
    // in Allow-Headers or the preflight rejects the Bearer header.
    if (origin && (allowedOrigins.has(origin) ||
        originMatchesServedHost(origin, req.headers.host, req.headers['x-forwarded-host'] as string | undefined))) {
      res.setHeader('Access-Control-Allow-Origin', origin)
      res.setHeader('Vary', 'Origin')
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS')
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
    } else if (isExtensionOrigin(origin) && isAutofillWireEndpoint(path, method)) {
      // The autofill extension (card 21311fdb) is a cross-origin client by
      // construction -- chrome-extension://<id> can never be on a host
      // allowlist. Its preflight is answered here, BEFORE the generic 204
      // below, because a 204 without Access-Control-* headers makes the
      // browser drop the real request and the feature look dead for no
      // visible reason. Narrow on both sides: extension origins only, and
      // only on the three autofill wire endpoints.
      res.setHeader('Access-Control-Allow-Origin', origin!)
      res.setHeader('Vary', 'Origin')
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
    }
    if (method === 'OPTIONS') { res.writeHead(204); res.end(); return }

    // Block state-changing requests from browsers running on foreign origins.
    // Same-origin fetches (Origin absent, allowlisted, or matching the host the
    // server was actually reached on -- e.g. a Tailscale Serve / reverse-proxy
    // hostname) are accepted; a foreign Origin is rejected (the CSRF defence).
    // The browser extension (card 21311fdb) is cross-origin by construction:
    // a Chrome service worker sends `Origin: chrome-extension://<id>`. Letting
    // it through is safe exactly where it is narrow -- only on the autofill
    // wire endpoints, and only for an extension origin, never a web page's.
    // Those endpoints carry a bearer token of their own, so the ambient-cookie
    // risk this gate exists for does not apply to them.
    const extensionWire = isAutofillWireEndpoint(path, method) && isExtensionOrigin(origin)
    if (!extensionWire && isBlockedCrossOriginWrite(method, origin, req.headers.host, req.headers['x-forwarded-host'] as string | undefined, allowedOrigins)) {
      logger.warn({ method, path, origin, host: req.headers.host, xForwardedHost: req.headers['x-forwarded-host'] }, 'CSRF: blocked write from foreign origin')
      res.writeHead(403, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Origin not allowed' }))
      return
    }

    // Auth gate: resolve the request's principal once via the extracted gate
    // (bearer -> SSE ?token= -> endpoint-scoped federation token -> mv_session
    // cookie). Bearer stays highest precedence and byte-identical, so every
    // fleet curl call keeps working with users present or absent. requiresAuth()
    // decides whether a missing principal is a 401 (gated /api/* + fleet
    // manifest) or a public probe (auth status/login, avatars).
    const auth: AuthResult = resolveAuth(req, url, path, method, DASHBOARD_TOKEN)
    if (requiresAuth(path, method) && auth.kind === 'none') {
      if (isFederationWireEndpoint(path, method)) {
        // 401s are otherwise silent; federation-endpoint auth failures are the
        // brute-force surface -- make them visible (round-2 scoped-token gate).
        logger.warn({ path, method }, 'federation: rejected wire-endpoint auth')
      }
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Unauthorized' }))
      return
    }
    const fedPeerForCtx: string | null = auth.kind === 'federation' ? auth.peer : null
    const ctxAuth =
      auth.kind === 'token' ? { kind: 'token' as const }
      : auth.kind === 'device' ? { kind: 'device' as const, device: auth.device }
      : auth.kind === 'session' ? { kind: 'session' as const, user: auth.user }
      : auth.kind === 'federation' ? { kind: 'federation' as const, peer: auth.peer }
      : auth.kind === 'autofill' ? { kind: 'autofill' as const, client: auth.client, clientId: auth.clientId }
      : auth.kind === 'agent' ? { kind: 'agent' as const, agent: auth.agent }
      : undefined

    // The mobile-login QR needs a URL the phone can actually reach. When the
    // desktop opens the dashboard on localhost, window.location.origin is
    // useless (the phone would hit its OWN localhost), so the client asks the
    // server for its LAN IP and builds the QR from that. Auth is already
    // enforced by the /api/* gate above.
    // #490: the requests that were running while the event loop stalled (worst first).
    // #554: and where the main thread was, for the stalls no request explains (newest first).
    if (path === '/api/perf/stalls' && method === 'GET') {
      return json(res, { stalls: recentStalls(), samples: recentStallSamples(), pressure: currentPressure(), busy: machineBusy(), limits: pressureLimits(), gate: gateStats() })
    }

    // #1044: what went up to the cloud, per session (the latest background run; null before the first one).
    if (path === '/api/context-watch' && method === 'GET') return json(res, { snapshot: readContextWatch() })
    if (path === '/api/context-trim' && method === 'GET') return json(res, readContextTrim())
    if (path === '/api/context-trim' && method === 'POST') {
      let body: { ruleReminder?: unknown }
      try { body = JSON.parse((await readBody(req)).toString() || '{}') } catch { return json(res, { error: 'invalid JSON' }, 400) }
      if (typeof body?.ruleReminder !== 'boolean') return json(res, { error: 'ruleReminder must be true or false' }, 400)
      return json(res, writeContextTrim({ ruleReminder: body.ruleReminder }))
    }

    if (path === '/api/perf/slow-fs' && method === 'GET') return json(res, { ...slowFsReport(), listing_cache: listingCacheStats() })

    if (path === '/api/network-info' && method === 'GET') {
      const tailscaleUrl = await detectTailscaleServeUrl(port)
      return json(res, { lan_ip: detectLanIp(), port, tailscale_url: tailscaleUrl })
    }

    try {
      // #949: any write may move a project's folders or documents: the remembered places view is dropped.
      if (method !== 'GET' && path.startsWith('/api/')) { clearProjectPlacesCache(); clearProjectItemFilesCache() }
      const routeCtx: RouteContext = { req, res, path, method, url, fedPeer: fedPeerForCtx, auth: ctxAuth }

      // A betekinto link nyilvanos lapja (#406, 18. pont): /view/<token>, nem
      // /api/ alatt, a token csak itt ervenyes.
      if (await tryHandleWorkbenchShareView(routeCtx)) return
      if (await tryHandleAuth(routeCtx)) return
      if (await tryHandleSecurity(routeCtx)) return
      if (await tryHandleProfiles(routeCtx)) return
      if (await tryHandleMessages(routeCtx)) return
      if (await tryHandleFederation(routeCtx)) return
      if (await tryHandleDailyLog(routeCtx)) return
      if (await tryHandlePrLedger(routeCtx)) return
      if (await tryHandleHeartbeat(routeCtx)) return
      if (await tryHandleMemories(routeCtx)) return
      if (await tryHandleReflect(routeCtx)) return
      if (await tryHandleMigrate(routeCtx)) return
      if (await tryHandleKanban(routeCtx)) return
      if (await tryHandleSchedules(routeCtx)) return
      if (await tryHandleConnectorsHu(routeCtx)) return
      if (await tryHandleConnectors(routeCtx)) return
      if (await tryHandleDocs(routeCtx)) return
      if (await tryHandleResearch(routeCtx)) return
      if (await tryHandleAgentsSkills(routeCtx)) return
      if (await tryHandleSkills(routeCtx)) return
      if (await tryHandleAgentTerminal(routeCtx)) return
      if (await tryHandleAgentConversation(routeCtx)) return
      if (await tryHandleAgentTaskState(routeCtx)) return
      if (await tryHandleAgents(routeCtx, WEB_DIR)) return
      if (await tryHandleMarveen(routeCtx, WEB_DIR)) return
      if (await tryHandleBackgroundTasks(routeCtx)) return
      if (await tryHandleRecall(routeCtx)) return
      if (await tryHandleOverview(routeCtx)) return
      if (await tryHandleAccounts(routeCtx)) return
      if (await tryHandleAutofill(routeCtx)) return
      if (await tryHandleConnections(routeCtx)) return
      if (await tryHandleDriveBrowser(routeCtx)) return
      if (await tryHandleGithubBrowser(routeCtx)) return
      if (await tryHandleDriveSync(routeCtx)) return
      if (await tryHandlePhotosPicker(routeCtx)) return
      if (await tryHandleDepot(routeCtx)) return
      if (await tryHandleLife(routeCtx)) return
      if (await tryHandleStorages(routeCtx)) return
      if (await tryHandleAppWatch(routeCtx)) return
      if (await tryHandleMega(routeCtx)) return
      if (await tryHandleCloudUpload(routeCtx)) return
      if (await tryHandleBackupRules(routeCtx)) return
      if (await tryHandleBackupRestore(routeCtx)) return
      if (await tryHandleBackup(routeCtx)) return
      if (await tryHandleSystemRestart(routeCtx)) return
      if (await tryHandleUpdates(routeCtx)) return
      if (await tryHandleOnboarding(routeCtx)) return
      if (await tryHandleSetupWizard(routeCtx)) return
      if (await tryHandleStatus(routeCtx)) return
      if (await tryHandleAutonomy(routeCtx)) return
      if (await tryHandleFileClaims(routeCtx)) return
      if (await tryHandleApprovals(routeCtx)) return
      if (await tryHandleTokenUsage(routeCtx)) return
      if (await tryHandleCosts(routeCtx)) return
      if (await tryHandlePersistentWindows(routeCtx)) return
      if (await tryHandleWindowsSettings(routeCtx)) return
      if (await tryHandleDebateModes(routeCtx)) return
      if (await tryHandleDebateTemplates(routeCtx)) return
      if (await tryHandleDebateReports(routeCtx)) return
      if (await tryHandleDebateRun(routeCtx)) return
      if (await tryHandleDebate(routeCtx)) return
      if (await tryHandleOpenRouterOverview(routeCtx)) return
      if (await tryHandleIdeas(routeCtx)) return
      if (await tryHandleProjects(routeCtx)) return
      if (await tryHandleWorkbenchAgent(routeCtx)) return
      if (await tryHandleWorkbench(routeCtx)) return
      if (await tryHandleEmail(routeCtx)) return
      if (await tryHandleSpans(routeCtx)) return
      if (await tryHandleToolLog(routeCtx)) return
      if (await tryHandleSkillUsage(routeCtx)) return
      if (await tryHandleSettings(routeCtx)) return
      if (await tryHandleVoice(routeCtx)) return
      if (await tryHandleVaultSshKeys(routeCtx)) return
      if (await tryHandleVaultSsh(routeCtx)) return
      if (await tryHandleAuditLog(routeCtx)) return
      if (await tryHandleFleetQ(routeCtx)) return
      if (await tryHandleCode(routeCtx)) return
      if (await tryHandleFleet(routeCtx)) return
      if (await tryHandleBrowser(routeCtx)) return
      // Harmadik feles bongeszo-eszkoz (pdf.js) a sajat kiszolgalonkrol --
      // nem CDN-rol, hogy halozat nelkuli friss telepitesen is mukodjon.
      if (tryHandleVendor(routeCtx)) return
      if (await tryHandleStatic(routeCtx, WEB_DIR)) return

      res.writeHead(404)
      res.end('Not found')
    } catch (err) {
      // Rebuilt from upstream 436f40fd (#413). src/web/malformed-body.ts was
      // already here, but nothing called it: a caller's broken JSON body (a raw
      // newline or unclosed quote in `content`) still answered 500 "Szerver
      // hiba" with no route in the log, and `curl -s` exits 0 on that. A
      // malformed body is a CLIENT error: 400, a sentence saying what to fix,
      // and a log line naming method, path and size.
      if (isMalformedBodyError(err)) {
        logger.warn(
          { method, path, bytes: req.headers['content-length'] ?? '?', reason: (err as Error).message },
          'Malformed JSON body -- the request was NOT executed',
        )
        json(res, {
          error: 'bad_json_body',
          message: 'Hibás JSON törzs, a kérés nem hajtódott végre: a szöveges mezőkben a sortörést és az idézőjelet escape-elni kell. / Malformed JSON body, the request was not executed: escape newlines and quotes inside text fields.',
        }, 400)
        return
      }
      // #961: valid JSON of the wrong shape (null, a number for text, an array for an object) is the caller's mistake too.
      if (isBodyShapeError(err, method, req.headers['content-length'] as string | undefined)) {
        logger.warn(
          { method, path, bytes: req.headers['content-length'] ?? '?', reason: (err as Error).message },
          'Request body has the wrong shape -- the request was refused with 400 (a handler assumed another field type)',
        )
        json(res, {
          error: 'bad_body_shape',
          message: 'A kérés törzse jó JSON, de a mezők típusa nem az, amit a művelet vár (pl. szám szöveg helyén), ezért nem hajtódott végre. / The request body is valid JSON, but a field has the wrong type for this action, so nothing was done.',
        }, 400)
        return
      }
      // #801: an agent's config file is unreadable; the update was refused and nothing overwritten -- say so, and where.
      if (err instanceof CorruptConfigError) {
        json(res, {
          error: 'config_unreadable',
          message: `Ez a beállítófájl sérült, ezért NEM írtam felül (semmi nem veszett el): ${err.path}${err.copy ? ` -- másolat: ${err.copy}` : ''}. Javítsd vagy töröld a fájlt, és próbáld újra. / This settings file is unreadable, so it was NOT overwritten (nothing was lost): ${err.path}${err.copy ? ` -- copy: ${err.copy}` : ''}. Fix or remove the file, then try again.`,
        }, 409)
        return
      }
      logger.error({ err, method, path }, 'Web szerver hiba')
      json(res, { error: 'Szerver hiba' }, 500)
    }
  })

  // A multi-GB upload takes longer than Node's default 5-minute whole-request timeout (#663); the body is
  // streamed to disk, so a slow transfer costs no memory. Headers must still arrive in time.
  server.requestTimeout = 0

  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      // Try to reclaim the port only if the listener is another node/dashboard
      // process owned by us. Blind `lsof -ti | xargs kill -9` would take down
      // whatever happens to be on the port (e.g. an unrelated dev server),
      // and under launchd it also race-kills the not-yet-dead predecessor.
      logger.warn({ port }, 'Web port foglalt, probalok felszabaditani...')
      try {
        const pidsRaw = execSync(`lsof -ti :${port} 2>/dev/null || true`, { timeout: 3000, encoding: 'utf-8' }).trim()
        const pids = pidsRaw.split('\n').map(s => s.trim()).filter(Boolean).map(Number).filter(n => Number.isFinite(n) && n > 0)
        const uid = typeof process.getuid === 'function' ? process.getuid() : null
        const victims: number[] = []
        for (const pid of pids) {
          if (pid === process.pid) continue
          let cmd = ''
          try {
            cmd = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'comm='], { timeout: 2000, encoding: 'utf-8' }).trim()
          } catch { continue }
          if (uid !== null) {
            try {
              const ownerUid = parseInt(execFileSync('/bin/ps', ['-p', String(pid), '-o', 'uid='], { timeout: 2000, encoding: 'utf-8' }).trim(), 10)
              if (Number.isFinite(ownerUid) && ownerUid !== uid) continue
            } catch { continue }
          }
          if (!/node|tsx/i.test(cmd)) {
            logger.warn({ port, pid, cmd }, 'Port held by non-node process -- refusing to kill')
            continue
          }
          victims.push(pid)
        }
        for (const pid of victims) {
          try { process.kill(pid, 'SIGTERM') } catch { /* already gone */ }
        }
        if (victims.length) {
          setTimeout(() => {
            for (const pid of victims) {
              try {
                process.kill(pid, 0)
                try { process.kill(pid, 'SIGKILL') } catch { /* gone */ }
              } catch { /* gone */ }
            }
            server.listen(port, WEB_HOST, () => {
              logger.info({ port }, `Web dashboard: re-listen bound after port reclaim`)
            })
          }, 1500)
        } else {
          logger.error({ port }, 'Port foglalt de nem talaltunk felszabadithato node processt -- kilepes')
          process.exit(1)
        }
      } catch (e) {
        logger.error({ err: e }, 'Port-reclaim failed')
      }
    } else {
      logger.error({ err }, 'Web szerver hiba')
    }
  })

  server.listen(port, WEB_HOST, () => {
    logger.info({ port }, `Web dashboard: http://localhost:${port}`)
    // #977: the vault's per-entry scrypt keys are derived on the thread pool right after start, so the first Accounts/Connectors visit never freezes the main thread.
    void import('./web/vault.js').then((v) => v.prewarmVaultKeys()).catch(() => {})
    // Az AI-videogeneralas felbehagyott feladatai: ami az OpenRouternel fut, tovabb figyeljuk (a Marvin ujrainditasa nem veszit el egy kifizetett klipet).
    try { const r = resumeVideoGenerations(); if (r.orphaned || r.resumed) logger.info(r, 'video generation resume') } catch (err) { logger.warn({ err }, 'video generation resume failed') }
    // Az email-oldal listai hideg indulasnal masodpercekig tartanak (ures
    // cache + hideg IMAP: merve 12,3 illetve 19,3 mp, melegen 0,85 mp). Ezt
    // ne az elso latogato fizesse ki: par masodperccel a bootolas utan, amikor
    // a tobbi indulo munka mar lefutott, csendben elomelegitjuk. unref(): egy
    // fuggo elomelegites sose tartsa eletben a folyamatot.
    //
    // A kesleltetes SZANDEKOSAN rovid: a hideg IMAP-lekeres maga ~3 mp, tehat
    // csak akkor spuroljuk meg a felhasznalonak, ha addigra vegez. 5 mp-rol
    // 1,5-re hozva a 6. masodpercben erkezo betoltes mar keszet talal. Az
    // elomelegites halozatra var, nem CPU-t esz -- nem lassitja a bootot.
    setTimeout(() => { void warmEmailCaches() }, 1500).unref()
    // Do NOT log the bearer token: launchd/journal/pipe captures of the
    // structured log would otherwise carry a root-equivalent credential.
    // Printing to stderr keeps it out of the pino stream -- but stderr is only
    // private when a HUMAN is on the other end of it. Measured 2026-08-19 on
    // the running system: systemd redirects this service's stderr into
    // store/dashboard.error.log, so the token sat in 365 log lines at mode
    // 0664, while .dashboard-token itself is correctly 0600. A secret printed
    // "to the terminal" is a secret written to a file whenever nothing is
    // attached to the terminal, so the TTY has to be checked, not assumed.
    if (process.stderr.isTTY) {
      const bootstrapUrl = `http://127.0.0.1:${port}/?token=${DASHBOARD_TOKEN}`
      process.stderr.write(
        `\nDashboard access URL (paste into browser, token is stored afterward):\n  ${bootstrapUrl}\n\n`
      )
    } else {
      // Same instruction, no credential: whoever needs the URL can read the
      // token from the 0600 file, which is exactly the permission boundary the
      // token is supposed to have.
      process.stderr.write(
        `\nDashboard: http://127.0.0.1:${port}/  ` +
        `(access token in store/.dashboard-token -- not printed to a log)\n\n`
      )
    }
  })

  // Self-heal a SILENT listener failure. Under launchd, a `kickstart -k` can
  // race the dying predecessor's lingering socket: the EADDRINUSE reclaim +
  // re-listen path can leave this process ALIVE but not actually listening, with
  // no error (observed 2026-06-27 -- the success log above fired yet nothing was
  // bound, and the background loops started below kept running, so the dashboard
  // was deaf until a manual restart, which bound cleanly). A clean restart binds
  // reliably, so if the listener is not up we exit(1) and let launchd restart us
  // fresh rather than linger un-servable. Runs regardless of WEB_ONLY -- it is
  // about the HTTP listener, not the background services.
  //
  // The grace must comfortably exceed a SLOW-but-valid bind: restarting OVER a
  // wedged predecessor, the EADDRINUSE reclaim retries every ~1500ms until the
  // old socket finally releases -- observed up to ~5 MINUTES (2026-06-27). An
  // 8s grace would exit MID-bind and loop, so wait STARTUP_GRACE first. After
  // that, poll periodically so a mid-life listener drop is caught too, not just
  // a startup failure.
  const STARTUP_GRACE_MS = 7 * 60 * 1000
  const RELISTEN_POLL_MS = 60 * 1000
  setTimeout(() => {
    setInterval(() => {
      if (!server.listening) {
        logger.error({ port }, 'Web server not listening -- exiting(1) for a clean launchd restart')
        process.exit(1)
      }
    }, RELISTEN_POLL_MS).unref()
  }, STARTUP_GRACE_MS).unref()

  // WEB_ONLY=true disables all background services (scheduler, pollers, monitors).
  // Used for staging preview instances that must not conflict with the live fleet
  // (duplicate schedule execution, Telegram 409, tmux manipulation, etc.).
  const webOnly = process.env['WEB_ONLY'] === 'true'
  if (webOnly) {
    logger.info('[staging] WEB_ONLY mode: background services disabled')
  }

  const routerInterval = webOnly ? undefined : startMessageRouter()
  if (!webOnly) logger.info('Agent message router started (5s poll)')

  // Telegram inbox wake-nudge for sub-agents, on its own sub-second cadence so an
  // inbound message never waits on the router tick. No-op unless
  // SUBAGENT_TELEGRAM_WAKE_ENABLED (the watcher early-outs on a boolean).
  const telegramWakeInterval = webOnly ? undefined : startTelegramInboxWakeWatcher()
  if (!webOnly) logger.info('Telegram inbox wake watcher started (500ms poll)')

  // Answers Boss's OWN inbound Telegram message on behalf of a sub-agent whose
  // process is dead ("nem elek most") -- never fires on an autonomous
  // crash/restart by itself. See src/web/dead-agent-reply.ts.
  const deadAgentReplyInterval = webOnly ? undefined : startDeadAgentReplyWatcher()
  if (!webOnly && deadAgentReplyInterval) logger.info('Dead-agent Telegram reply watcher started (5s poll)')

  const scheduleInterval = webOnly ? undefined : startScheduleRunner()
  if (!webOnly) logger.info('Schedule runner started (60s poll)')

  // Pre-start the interactive agent worker (subscription backend) so the first
  // heartbeat / scheduled generation after boot does not pay the cold-boot
  // latency. runViaWorker still lazy-starts + restarts it on demand, so this is
  // a warm-up, not a hard dependency. Skipped on the SDK rollback backend.
  if (!webOnly && (process.env.MARVEEN_AGENT_BACKEND || 'worker').toLowerCase() !== 'sdk') {
    import('./web/agent-worker.js')
      .then(m => { m.startWorkerSession(); logger.info('Interactive agent worker pre-started') })
      .catch(err => logger.warn({ err }, 'Failed to pre-start agent worker (will lazy-start on first use)'))
  }

  // WORKERBOOT1: nothing watched the worker sessions, so a death left no trace
  // and the cause stayed unknowable. This only notices and logs -- it does not
  // restart (the next request already re-creates the session) and does not try
  // to explain the death; that is what the log is for.
  let workerLivenessInterval: NodeJS.Timeout | undefined
  // The handle is assigned inside an async .then(), so a shutdown that runs
  // BEFORE the dynamic import resolves would clear an undefined and then the
  // import would start an interval nobody owns. A live setInterval keeps the
  // event loop alive, so that is not just a leak: the process would never exit.
  // The other monitors are synchronous calls and cannot hit this.
  let workerLivenessCancelled = false
  if (!webOnly && (process.env.MARVEEN_AGENT_BACKEND || 'worker').toLowerCase() !== 'sdk') {
    import('./web/worker-liveness.js')
      .then(m => {
        if (workerLivenessCancelled) return
        workerLivenessInterval = m.startWorkerLivenessMonitor()
        logger.info('Worker liveness monitor started (60s poll)')
      })
      .catch(err => logger.warn({ err }, 'Failed to start the worker liveness monitor'))
  }

  const pluginMonitorInterval = webOnly ? undefined : startChannelPluginMonitor()
  if (!webOnly) logger.info('Channel plugin health monitor started (60s poll)')

  // Userbot inbound-probe (gold-standard deafness detector). Safe no-op until
  // the prober session file + allowlist are configured. Wrapped so a failure
  // never crashes server startup.
  if (!webOnly) {
    try {
      startInboundProber()
    } catch (err) {
      logger.warn({ err }, 'Inbound prober failed to start')
    }
  }

  const channelHealthInterval = webOnly ? undefined : startChannelHealthMonitor()
  if (!webOnly) logger.info('Channel MCP health monitor started (60s poll, 45s offset)')

  // CostOps: reflect the local config's fixed costs into the ledger once at boot + every
  // 10 minutes. Deliberately NOT done inside the GET /api/costs/summary handler -- a read
  // endpoint must not write (was flagged in review); this is the one place that does.
  const costsSyncInterval = webOnly ? undefined : startCostsSyncTask()
  if (!webOnly) logger.info('CostOps fixed-cost sync started (10min poll + startup)')

  // Window layout: keep the off-machine GitHub copy fresh twice a day. Pushes
  // only -- it never captures, so a timer can never overwrite Boss's deliberate
  // arrangement with whatever is on screen when it fires (kanban 79).
  const windowLayoutSyncInterval = webOnly ? undefined : startWindowLayoutSyncTask()
  if (!webOnly) logger.info('Window-layout GitHub backup started (12h poll, 5min startup delay)')

  const stuckInputInterval = webOnly ? undefined : startStuckInputWatcher()
  if (!webOnly) logger.info('Stuck-input watcher started (15s poll, 20s offset)')

  const stuckToolCallInterval = webOnly ? undefined : startStuckToolCallWatcher()
  if (!webOnly) logger.info('Stuck-tool-call watcher started (30s poll, 35s offset)')

  const inboxNudgeInterval = webOnly ? undefined : startInboxNudgeWatcher()
  if (!webOnly) logger.info('Inbox nudge watcher started (20s poll, 55s offset)')

  const reauthHealerInterval = webOnly ? undefined : startReauthHealer()
  if (!webOnly && reauthHealerInterval) logger.info('Reauth healer started (3min poll, 90s offset)')

  const uncommittedInterval = webOnly ? undefined : startUncommittedWorkWatcher()
  if (!webOnly) logger.info('Uncommitted-work watcher started (1h poll, 6min offset)')

  const limitWakeInterval = webOnly ? undefined : startLimitWakeRunner()
  if (!webOnly && limitWakeInterval) {
    logger.info(`Limit-reset wake runner started (${LIMIT_WAKE_INTERVAL_MS / 1000}s poll, ${LIMIT_WAKE_INITIAL_DELAY_MS / 1000}s offset)`)
  }

  // #416: live Telegram progress mirror (TELEGRAM_PROGRESS_MODE).
  const progressMirrorInterval = webOnly ? undefined : startProgressMirrorRunner()
  if (!webOnly) logger.info(`Progress mirror started (${PROGRESS_MIRROR_INTERVAL_MS / 1000}s poll)`)

  // #418: daily PR-throughput ledger (owner + GitHub key from the UI).
  const prLedgerInterval = webOnly ? undefined : startPrLedgerRunner()
  if (!webOnly) logger.info('PR ledger runner started (1h poll, collects daily)')

  const autoRestartInterval = webOnly ? undefined : startAutoRestartRunner()
  if (!webOnly) logger.info('Auto-restart runner started (60s poll, 40s offset)')

  const modelFallbackInterval = webOnly ? undefined : startModelFallbackRunner()
  if (!webOnly) logger.info('Model-fallback runner started (60s poll, 50s offset)')

  const contextGuardInterval = webOnly ? undefined : startContextGuardRunner()
  if (!webOnly) logger.info('Context-guard runner started (5min poll, 4.5min initial delay)')

  if (!webOnly) {
    startContextRestartGateRunner()
    logger.info('Context-restart gate runner started (per-agent poll, 3min initial delay)')
  }

  const updateCheckerInterval = webOnly ? undefined : startUpdateChecker()
  if (!webOnly) logger.info('Update checker started (15min poll)')

  const federationPollerInterval = webOnly ? undefined : startFederationPoller()
  if (!webOnly) logger.info('Federation manifest poller started (10min poll, 25s offset)')

  const capabilityRunnerInterval = webOnly ? undefined : startCapabilitySummaryRunner()

  // Code bridge: lease reaper + the optional dedicated /code Telegram bot.
  // They follow the master switch while running, so Start/Stop needs no dashboard restart (#993). The bot
  // also needs a CODE_BOT_TOKEN.
  // #1043: before the bots start reading -- the bot that moves to its programmer takes its read position along.
  if (!webOnly) {
    try { giveEveryProgrammerOwnSettings() } catch (err) { logger.warn({ err }, 'code-bridge: own settings migration failed') }
  }
  if (!webOnly) startCodeBridgeServices()
  // #1043: programmers made before each had its own executor get one. A worktree or staging copy never touches Windows.
  if (shouldRegisterHooks({ projectRoot: PROJECT_ROOT, webOnly, tmpDir: tmpdir() }).register) {
    setTimeout(() => { void provisionOwnExecutors() }, 60_000).unref()
  }
  if (!webOnly) logger.info('Capability summary runner started (5min poll, 65s offset; idle while federation is off)')

  // Collect token usage from JSONL transcripts every hour so the run-history
  // token estimates stay fresh without requiring a manual dashboard visit.
  // Sweep timed-out pending approvals every minute
  const approvalTimeoutInterval = startApprovalTimeoutSweeper()

  // Dispatched reviews that never came back (Boss 2026-08-23: "Folyamatban
  // (0/4)" counters on approvals from two weeks earlier). Nudges on a schedule
  // that follows the agent's STATE, then a terminal 'noresponse' -- see
  // approval-verification-sweep.ts. The startup call is the half that matters
  // after a restart: whatever was in flight when the machine went down has
  // nobody left to answer it.
  //
  // The sweep is async now (deciding "is this agent idle?" reads its pane), so
  // the catch has to be on the promise -- a plain try/catch around the call
  // would let a rejection escape as an unhandled one and take the process down.
  const runVerificationSweep = () => {
    void sweepApprovalVerifications().catch((err: unknown) => {
      logger.warn({ err }, 'Stale approval-verification sweep failed')
    })
  }
  runVerificationSweep()
  const verificationSweepInterval = gatedInterval('verification-sweep', runVerificationSweep, VERIFICATION_SWEEP_INTERVAL_MS)

  // Hourly sweep of expired browser-login sessions (7d idle / 30d absolute).
  // Runs regardless of WEB_ONLY -- it is a cheap indexed delete on the shared DB
  // and keeps auth_sessions from growing unboundedly on any instance.
  const authSessionSweepInterval = setInterval(() => {
    try {
      // File claims decay by timestamp, so a stale row never affects a decision
      // -- but nothing deleted them unless someone opened the dashboard page.
      const sweptClaims = sweepExpiredClaims()
      if (sweptClaims > 0) logger.info({ swept: sweptClaims }, 'Expired file claims swept')
      const swept = sweepExpiredSessions()
      if (swept > 0) logger.info({ swept }, 'Expired auth sessions swept')
      const sweptKeys = sweepExpiredDeviceKeys()
      if (sweptKeys > 0) logger.info({ swept: sweptKeys }, 'Expired device keys swept')
    } catch (err) {
      logger.warn({ err }, 'Auth session sweep failed')
    }
  }, 60 * 60 * 1000)

  // A Kuka nem raktar: ami LIFE_TRASH_DAYS napnal regebben kerult bele, magatol
  // elmegy. (Boss keresere, 2026-08-22.) A hatarideig barmikor visszahozhato.
  const kukaSepres = () => {
    // #395: a regi `Rendszer/Kuka` tartalma a gyokerbeli Kukaba koltozik,
    // mielott barmi urulne. Idempotens, ures regi Kukanal nem csinal semmit.
    try { migrateLegacyTrash() } catch (err) { logger.warn({ err }, 'A Kuka atkoltoztetese nem futott le') }
    try {
      const napok = Number(getEffectiveSettingValue('LIFE_TRASH_DAYS'))
      const r = autoPurgeTrash(napok)
      if (r.torolt > 0) logger.info({ torolt: r.torolt, napok }, 'Az Intezo Kukaja automatikusan urult')
    } catch (err) {
      logger.warn({ err }, 'A Kuka automatikus uritese nem futott le')
    }
  }
  kukaSepres()
  const kukaSepresInterval = gatedInterval('trash-sweep', kukaSepres, 24 * 60 * 60 * 1000)

  // #764: the public app pages the owner listed (Settings) are read once a day; a number that
  // went UP is reported on the owner's channel. The first reading only sets the baseline.
  // Not in a web-only test instance: it must not call out to the stores or message anyone.
  const appPageWatch = () => {
    runAppPageWatch({ notify: sendAppWatchAlert, lang: appWatchOwnerLang() === 'en' ? 'en' : 'hu' })
      .catch((err) => logger.warn({ err: String(err) }, '[app-watch] the daily check did not run'))
  }
  const appPageWatchFirst = webOnly ? undefined : setTimeout(appPageWatch, 5 * 60 * 1000)
  const appPageWatchInterval = webOnly ? undefined : gatedInterval('app-page-watch', appPageWatch, 24 * 60 * 60 * 1000)

  // #396: the daily full backup (Settings -> Backup sets the time).
  const stopBackupScheduler = startDashboardBackup()

  // #513: only the backups stay under Rendszer. The empty storage folders used
  // to go away only when someone opened the Depot page (measured live,
  // 2026-10-09: they were still there after a restart) -- so the sweep also
  // runs once shortly after start. rmdir only: it cannot remove content.
  // The same pass first puts back what an old migration buried under
  // Tárolók/GOOGLE_PHOTOS (the backups); rename only, never over a name.
  const pruneTimer = setTimeout(() => {
    try {
      const back = restoreBuriedSystemFolders()
      if (back.length) logger.info({ restored: back.length }, '[depot] buried system folders put back at start')
    } catch (err) { logger.warn({ err }, '[depot] putting back the buried system folders failed') }
    try {
      const removed = pruneEmptyStorageDirs()
      if (removed.length) logger.info({ removed: removed.length }, '[depot] empty storage folders removed at start')
    } catch (err) { logger.warn({ err }, '[depot] the start-up sweep of empty storage folders failed') }
  }, 20_000)
  pruneTimer.unref()

  // #972: the Word support files that stood under System/Munkapad/<id> (#781) move into their work item's own
  // "Feltöltések" folder; an id folder with no work item is left and logged. Few files, run once, after the start-up work.
  setTimeout(() => {
    try {
      const m = migrateWordStores()
      if (m.moved.length || m.orphans.length || m.failed.length) logger.info({ moved: m.moved.length, orphans: m.orphans, failed: m.failed }, '[munkapad] old support-file folders migrated at start')
    } catch (err: any) { logger.warn({ err: err?.message }, '[munkapad] migrating the old support-file folders failed') }
  }, 30_000).unref()

  // "De menet kozben is ha egy olyan altalanos skill jon letre azt is mind be
  // kell egetni!" (Boss, 2026-08-30) -- a letrehozas pillanataban valo beegetes
  // csak azt fogja meg, amit Marveen ir. Egy agens kozvetlenul is tehet fajlt a
  // ~/.claude/skills/ ala; ezt a sopres viszi at a seed-skills ala, hogy egy
  // friss telepites is megkapja. Nem ir felul meglevot.
  const skillSeederInterval = startGlobalSkillSeeder()
  const contextWatch = startContextWatch()

  // #506: the Telegram plugin drops which message an inbound one replies to; patch every installed copy.
  const replyMetaInterval = startTelegramReplyMetaPatcher()

  // #463: ki er most ra dolgozni -- 60 mp-enkent merve; aki visszaall, ugyanaz
  // kap uzenetet a sajat fuggo munkajaval (nem a fo agens).
  const availabilityInterval = startAvailabilityWatch()
  // #710: the main account's live quota is sampled every minute, with or without an open browser, for the Telegram alert.
  const liveUsageInterval = startLiveUsageSampler()
  // #461 fazis 2b: aki tetlen, tud dolgozni es nyitott kartyaja van, azt a dashboard
  // noszogatja (novekvo szunetekkel, plafonnal); nincs keret = nem szol.
  const cardNudgeInterval = startCardNudge()

  // Boss, 2026-10-01: a bekotott git-repo a Windows Intezoben is latszodjon a
  // projekt alatt. Indulaskor a mar meglevo bekotesek hivatkozasat potoljuk.
  setTimeout(() => {
    try { reconcileMountLinks(listMounts()) } catch (err: any) { logger.warn({ err: err?.message }, '[eletfa] hivatkozas-potlas nem sikerult') }
  }, 5000).unref()

  // #453 (Boss, TG 2087: "egyik agens se hagyjon szemetet maga utan soha"):
  // worktrees and work/* branches that provably hold no work -- clean, landed,
  // quiet for half a day, nobody standing in them -- are removed for every
  // agent alike. See src/web/worktree-sweeper.ts for the exact conditions.
  const worktreeSweep = (): void => {
    if (process.env.MARVEEN_WORKTREE_SWEEP === '0') return
    sweepWorktrees(liveSweepDeps(PROJECT_ROOT, CODE_WORKTREE_ROOT, () => listBusyCodeTaskWorkspaces(worktreeNameFor), join(STORE_DIR, 'worktree-sweep.log')))
      .then((r) => {
        if (r.skipped) logger.info({ reason: r.skipped }, '[worktree-sweep] nem futott')
        else if (r.removedWorktrees.length || r.removedBranches.length) {
          logger.info({ worktrees: r.removedWorktrees, branches: r.removedBranches }, '[worktree-sweep] landolt, tetlen worktree-k/agak torolve')
        }
      })
      .catch((err) => logger.warn({ err }, '[worktree-sweep] hiba'))
  }
  const worktreeSweepStart = setTimeout(worktreeSweep, 5 * 60_000)
  const worktreeSweepInterval = gatedInterval('worktree-sweep', worktreeSweep, SWEEP_INTERVAL_MS)
  // #873: linked Life-tree documents are watched; a move/rename is followed, a deletion is told to the owner.
  const stopLinkedDocsGuard = startLinkedDocsGuard()

  // #441 (Boss, 2026-09-29: 1A, 2A): every project gets its "Munkadarabok"
  // folder and the work item folders lying loose in the project root move under
  // it. Idempotent: a finished project costs one directory check.
  migrateAllWorkItemFoldersAsync()
    .then((wi) => { if (wi.moved || wi.skipped) logger.info(wi, '[workbench] work item folders moved under Munkadarabok') })
    .catch((err) => logger.warn({ err }, '[workbench] work item folder migration failed'))

  // #618 (Boss TG 3515): every work item folder always has its "Mellekletek" / "Attachments" subfolder.
  ensureAllAttachmentsFoldersAsync().catch((err) => logger.warn({ err }, '[workbench] attachments folders backfill failed'))

  // #434 (Boss: "frissites utan azonnal folytasa a felbeszakadt munkat!"): a
  // Workbench full-agent turn cut off by this restart continues by itself.
  try {
    const resumed = resumeInterruptedWorkbenchTurns()
    if (resumed.length) logger.info({ resumed }, '[workbench] interrupted turns resume')
  } catch (err) { logger.warn({ err }, '[workbench] resume of interrupted turns failed') }

  // Boss, 2026-11-17: a work that stopped on the usage limit continues by itself when the limit is back.
  try { startWorkbenchLimitResume() } catch (err) { logger.warn({ err }, '[workbench] limit resume watcher failed to start') }

  // #406, 13. pont: minden aktiv projektnek magatol elkeszul a mult heti
  // osszefoglalo, akkor is, ha senki nem nyitja meg a Munkapadot.
  const weeklySummaryInterval = startWeeklySummarySweeper((err) => logger.warn({ err }, '[workbench] heti osszefoglalo sikertelen'))
  // #406, otlet a5ecabbe: hatarido elotti emlekezteto a tulajdonos sajat csatornajan.
  const todoReminderInterval = startTodoReminderSweeper((err) => logger.warn({ err }, '[workbench] teendo-emlekezteto sikertelen'))

  // #387: az Intezo gyokere es elso szintje elore kilistazva, hogy az elso
  // kattintas se varjon. Kesleltetve, hogy az indulast ne lassitsa.
  const lifePrewarm = setTimeout(() => {
    try { prewarmOffThread() } catch (err) { logger.warn({ err }, '[life] elomelegites sikertelen') }
  }, 5_000)
  if (typeof lifePrewarm.unref === 'function') lifePrewarm.unref()

  // #390: a Claude-fiokok listaja (fiokonkent egy `claude auth status`)
  // aszinkron, parhuzamosan elore -- a Fiokok lap elso megnyitasa se varjon ra.
  const accountsPrewarm = setTimeout(() => {
    refreshAccountsInBackground().catch((err) => logger.warn({ err }, '[accounts] elomelegites sikertelen'))
    machineIdentityAsync().catch((err) => logger.warn({ err }, '[accounts] gep-azonossag elomelegites sikertelen'))
    prewarmOverviewCounts().catch((err) => logger.warn({ err }, '[overview] elomelegites sikertelen'))
    prewarmLoginProbes().catch((err) => logger.warn({ err }, '[health] bejelentkezes-proba elomelegites sikertelen'))
  }, 6_000)
  if (typeof accountsPrewarm.unref === 'function') accountsPrewarm.unref()

  // A projektek mappa-utja a szemelyek gyujtomappaja (Csalad) utan: ami a
  // koltoztetes elott a regi helyre mutatott, az inditaskor az ujra kerul (#359).
  try { healProjectFoldersForPersonsGroup() } catch (err) { logger.warn({ err }, '[projects] mappa-ut javitas sikertelen') }

  // Friss telepitesen a ket alap-projekt (rendszer + Iroda fejlesztese): a
  // kartya-kapu projektet kovetel, projekt nelkul nem volna mihez kotni (#374).
  try {
    const seed = seedDefaultProjects({ markerDir: STORE_DIR, brand: currentBrandName(), lang: APP_LANG })
    if (seed.seeded.length) logger.info({ seeded: seed.seeded }, '[projects] alap-projektek letrehozva (friss telepites)')
  } catch (err) { logger.warn({ err }, '[projects] alap-projektek letrehozasa sikertelen') }

  // A gepre telepitendo kulso programok (LibreOffice, FFmpeg, ...) hatter-merese:
  // az onellenorzes es a Varazslo ebbol a pillanatkepbol olvas (kanban d7acdd75).
  startSystemDepsMonitor()

  // A telepitett Claude program modell-kinalatanak megmerese. Ez az, ami eddig
  // HIANYZOTT: a Claude-lista ot helyen allt kezzel beirva, es SEMMI nem merte
  // ujra -- Boss (2026-09-23): "ez egy bug, nem frissiti a listat".
  //
  // A meres a CLI verziojahoz kotve gyorsitotarazott, tehat a Claude
  // frissitesekor MAGATOL megujul; nincs hozza sem idozito, sem kezi gomb. Az
  // itt megtalalt, nalunk meg nem szereplo azonositokat a Beallitasok is
  // elfogadja (registerDiscoveredClaudeModels) -- kulonben a felulet felkinalna
  // oket, a mentes viszont visszadobna.
  scanInstalledClaude()
    .then((r) => {
      registerDiscoveredClaudeModels(r.models.map((m) => m.id))
      if (!r.cliSeen) logger.info({ reason: r.reason }, 'Claude modell-meres: nem lattunk oda a telepitett programhoz')
      else if (r.models.length) logger.info({ models: r.models.map((m) => m.id) }, 'Claude modell-meres: a telepitett program ujabb modelleket ismer')
    })
    .catch((err) => logger.warn({ err }, 'Claude modell-meres nem futott le'))

  // The measurement above only sees what the INSTALLED program knows, and that
  // program never updated itself (agents run with DISABLE_AUTOUPDATER=1, and the
  // channels.sh updater only reaches npm installs). Owner (2026-09-29): "minimum
  // 2x naponta ezt ellenorizze le" -- so the dashboard updates it on a schedule.
  if (!webOnly) startClaudeCliUpdateScheduler()

  // Ha a helyi OCR/arcfelismero venv telepitve van (Boss level-2 jovahagyasa
  // utan, `scripts/install-vision.sh`), koti be a valodi adaptereket -- ha
  // nincs (friss telepites), csendben az alapertelmezett "nincs telepitve"
  // adapterek maradnak, lasd `life-inbox-analyze.ts`.
  // #988: the language list is asked for without blocking, then the adapters are wired.
  void primeOcrLanguages()
    .then(() => initVisionAdapters())
    .catch((err) => logger.warn({ err }, 'vision adapters could not be wired'))
  // #514: a hianyzo arcfelismerot a dashboard magatol felrakja (hatterben,
  // naponta legfeljebb egy probalkozas) -- nem kell a Varazslo gombja.
  if (!webOnly && !process.env.VITEST) autoInstallVision()

  const tokenCollectInterval = webOnly ? undefined : gatedInterval('token-collect', () => {
    collectTokenUsage().catch(err => logger.warn({ err }, 'Periodic token usage collection failed'))
  }, 60 * 60 * 1000)
  if (!webOnly) {
    collectTokenUsage().catch(err => logger.warn({ err }, 'Startup token usage collection failed'))
    logger.info('Token usage auto-collect started (1h poll + startup)')
  }

  // NOTE: startMcpListChecker() is intentionally NOT called here.
  //
  // Root cause: calling `claude mcp list` at boot time (30s delay) spawns the
  // Telegram plugin for a health check. The plugin claims the bot-token poller
  // slot, which 409-kills the live session-bridge process that already holds
  // the same token. On every deploy this caused the Telegram channel to go
  // offline within 33s of startup (3/3 observed deploys, 2026-06-04).
  //
  // The Connectors page already has a manual "Refresh" button that calls
  // refreshMcpListCache() on demand. The cache starts empty; users see their
  // connectors after the first manual refresh.
  //
  // Related: PR #269 fixed a DIFFERENT 409 source (runtime poller-flapping /
  // channel-coordinator 409 cooldown hysteresis). That fix and this one are
  // complementary -- both 409 vectors must be addressed.

  // Warm the Marveen bot username cache so /api/marveen returns @username on
  // the first dashboard load. Re-fetched lazily otherwise.
  refreshMarveenBotUsername().catch(() => {})

  // Reconcile the federation onboarding block in the main agent's CLAUDE.md
  // EARLY (before the channels session may read the file) and only on live
  // instances: a WEB_ONLY staging copy must never rewrite the persona file
  // (do NOT copy the hook backfill's ungated placement). The ensure heals
  // the two known loss vectors: update.sh --regen-claudemd and a stale
  // dashboard-editor buffer PUT.
  if (!webOnly) {
    ensureFederationClaudeMdSection()
    ensureAutonomySection(MAIN_AGENT_ID)
  }

  // Backfill the PreCompact hook into existing agents' settings.json so the
  // auto-skill / auto-memory flow runs on context compaction. No-op if the
  // agent already has its own hooks block.
  //
  // Guarded: a worktree checkout or a WEB_ONLY staging instance must NEVER
  // register hooks -- its PROJECT_ROOT is temporary, and baking it into the
  // user-global ~/.claude/settings.json leaves stale absolute paths behind
  // once the worktree is deleted. A failing (exit 2) UserPromptSubmit hook
  // then BLOCKS every prompt and deafens the main agent (2026-07-11 incident).
  const hookDecision = shouldRegisterHooks({ projectRoot: PROJECT_ROOT, webOnly, tmpDir: tmpdir() })
  if (!hookDecision.register) {
    logger.info({ reason: hookDecision.reason, projectRoot: PROJECT_ROOT }, 'Hook registration skipped')
  } else {
    // #988: dozens of synchronous file reads per agent. The event loop gets a turn
    // between agents, so the backfill no longer adds up into one freeze at boot.
    void (async () => { try {
      const patched: string[] = []
      const stalePatched: string[] = []
      const egressPatched: string[] = []
      const strayPatched: string[] = []
      const govPatched: string[] = []
      const statusLinePatched: string[] = []
      const skillsLinked: string[] = []
      const pruned: string[] = []
      const askBackWritten: string[] = []
      const askBackNoFile: string[] = []
      const askBackUnreadable: string[] = []
      // Include the main agent (MAIN_AGENT_ID) so the fleet hooks are also seeded
      // into the config dir it actually runs on (mainAgentEffectiveConfigDir --
      // the isolated dir since #290, else ~/.claude) alongside existing hooks
      // (e.g. telegram_progress.py). Before this the writers hardcoded ~/.claude,
      // which the isolated main agent no longer reads, so NO hook reached it.
      // The owner's own interactive Claude Code settings (VS Code, terminal):
      // fill permissions.defaultMode from the template when it was never set.
      // Once, not per agent -- see ensureUserPermissionMode for why.
      if (ensureUserPermissionMode()) logger.info('permissions.defaultMode backfilled into ~/.claude/settings.json')
      if (ensureUserRuleReminderPair()) logger.info('rule reminder SessionStart hook added to ~/.claude/settings.json')
      for (const agentName of [MAIN_AGENT_ID, ...listAgentNames()]) {
        await yieldToLoop()
        // Self-heal FIRST: drop entries this app previously wrote whose script
        // file no longer exists (e.g. a deleted worktree instance's paths), so
        // the re-registration below lands on a clean, unblocked settings file.
        pruned.push(...pruneStaleHooksFromSettingsFile(agentSettingsPath(agentName)))
        if (ensureAgentHooks(agentName)) patched.push(agentName)
        if (ensureAgentStalenessHook(agentName)) stalePatched.push(agentName)
        if (ensureEgressGate(agentName)) egressPatched.push(agentName)
        // A szemet-kapu ugyanugy MINDEN agensre megy, a fo agensre is:
        // a repo gyokerebe irt probaszkript ugyanolyan szemet barkitol.
        if (ensureStrayFileGate(agentName)) strayPatched.push(agentName)
        if (ensureGovernanceGatesRemoved(agentName)) govPatched.push(agentName)
        // The rate-limit snapshot producer: without it rate-limit-guard and the
        // Overview keret widget have nothing to read (fresh-install audit f97acc32).
        if (ensureStatusLine(agentName)) statusLinePatched.push(agentName)
        // Same knowledge for everyone, not just the supervisor (CLAUDE.md,
        // agens-paritas): link the agent at the shared skill library.
        if (ensureAgentSkills(agentName)) skillsLinked.push(agentName)
        ensureQuarantineReader(agentName)
        // The mandatory ask-back rule reaches EXISTING agents here, on boot --
        // not only on the next respawn. A rule that only new agents get is not
        // a fleet rule (Boss, 2026-08-24: "mindenhova tedd be").
        const askBack = ensureAskBackSection(agentName)
        if (askBack === 'written') askBackWritten.push(agentName)
        if (askBack === 'no-file') askBackNoFile.push(agentName)
        if (askBack === 'unreadable') askBackUnreadable.push(agentName)
        // Same treatment for the recheck rule (never restate a fact without
        // measuring it again). Its outcome is folded into the same three lists:
        // what matters per agent is "did every mandatory rule reach it".
        const recheck = ensureRecheckSection(agentName)
        if (recheck === 'written' && !askBackWritten.includes(agentName)) askBackWritten.push(agentName)
        if (recheck === 'unreadable' && !askBackUnreadable.includes(agentName)) askBackUnreadable.push(agentName)
        // ...and the wake greeting (first sentence after waking is a hello on
        // the owner's channel). Same folding: per agent what matters is
        // "did every mandatory rule reach it", not which one was missing.
        const greeting = ensureWakeGreetingSection(agentName)
        if (greeting === 'written' && !askBackWritten.includes(agentName)) askBackWritten.push(agentName)
        if (greeting === 'unreadable' && !askBackUnreadable.includes(agentName)) askBackUnreadable.push(agentName)
        // ...and the delegate-availability rule (check the recipient is online
        // BEFORE handing off work, 2026-08-29). Same folding as the others.
        // ...es a nyomtalan-munka szabaly (semmi ne keletkezzen magatol,
        // az ideiglenes fajl a munka vegen torolve, a vegen commit+push).
        const noStray = ensureNoStrayFilesSection(agentName)
        if (noStray === 'written' && !askBackWritten.includes(agentName)) askBackWritten.push(agentName)
        if (noStray === 'unreadable' && !askBackUnreadable.includes(agentName)) askBackUnreadable.push(agentName)
        const delegateCheck = ensureDelegateCheckSection(agentName)
        if (delegateCheck === 'written' && !askBackWritten.includes(agentName)) askBackWritten.push(agentName)
        if (delegateCheck === 'unreadable' && !askBackUnreadable.includes(agentName)) askBackUnreadable.push(agentName)
        // ...es a landolasi szabaly (PR + CI a main-re, scripts/land-pr.sh,
        // direkt push tilos). Eddig CSAK a telepitesi sablonban allt, ezert a
        // mar letezo agensek CLAUDE.md-jebe sosem jutott el (#230).
        const landing = ensureLandingSection(agentName)
        if (landing === 'written' && !askBackWritten.includes(agentName)) askBackWritten.push(agentName)
        if (landing === 'unreadable' && !askBackUnreadable.includes(agentName)) askBackUnreadable.push(agentName)
        // ...es az "egy hiba = egy kartya, azonnal keszre" doktrina (Boss,
        // 2026-09-07): egy hibat nem darabolunk szet tobb kartyara, nem tolunk
        // at masik kartya ala, es nem hagyunk felbe egy kartyat.
        const oneCard = ensureOneCardOneFixSection(agentName)
        if (oneCard === 'written' && !askBackWritten.includes(agentName)) askBackWritten.push(agentName)
        if (oneCard === 'unreadable' && !askBackUnreadable.includes(agentName)) askBackUnreadable.push(agentName)
        // ...es az azonositas-ellenorzesi szabaly (2026-09-08): mielott
        // valakinek (uzenet, commit, kartya-munka) szerzoseget kimondod,
        // konkret forrast kell ellenorizni, nem a temabol talalgatni.
        const identityRule = ensureAgentIdentitySection(agentName)
        if (identityRule === 'written' && !askBackWritten.includes(agentName)) askBackWritten.push(agentName)
        if (identityRule === 'unreadable' && !askBackUnreadable.includes(agentName)) askBackUnreadable.push(agentName)
        // ...es a "soha ne dolgozz kozvetlenul az elo tree-ben" szabaly (Boss,
        // 2026-09-12): minden munka izolalt worktree-ben + land-pr.sh; a fo
        // checkout main-jere kozvetlen commit megallitja az auto-deploy-t.
        const noLiveTree = ensureNoLiveTreeSection(agentName)
        if (noLiveTree === 'written' && !askBackWritten.includes(agentName)) askBackWritten.push(agentName)
        if (noLiveTree === 'unreadable' && !askBackUnreadable.includes(agentName)) askBackUnreadable.push(agentName)
        // ...es a "feladat vegen kotelezo kesz-jelzes a tulajdonosnak" szabaly
        // (2026-09-16): egy csendben befejezett feladat kivulrol lathatatlan,
        // a "ne kelljen figyelned" csak a HALADASRA vonatkozik, a keszre soha.
        const completionReport = ensureCompletionReportSection(agentName)
        if (completionReport === 'written' && !askBackWritten.includes(agentName)) askBackWritten.push(agentName)
        if (completionReport === 'unreadable' && !askBackUnreadable.includes(agentName)) askBackUnreadable.push(agentName)
        // ...es a "kesz kartya azonnal a varakozoba" szabaly (2026-09-19): a
        // kesz munkat AZONNAL waiting-be kell tenni; hatszor is in_progress-ben
        // ragadt kesz kartya, mert az agens elfelejtette tovabb mozgatni.
        const waitingMove = ensureKanbanWaitingMoveSection(agentName)
        if (waitingMove === 'written' && !askBackWritten.includes(agentName)) askBackWritten.push(agentName)
        if (waitingMove === 'unreadable' && !askBackUnreadable.includes(agentName)) askBackUnreadable.push(agentName)
        // ...es a "kartyara a sorszamaval hivatkozz" szabaly (kanban #369): a
        // tulajdonos a tablan a sorszamot latja, a 8 karakteres azonositot nem.
        const cardRef = ensureCardReferenceSection(agentName)
        if (cardRef === 'written' && !askBackWritten.includes(agentName)) askBackWritten.push(agentName)
        if (cardRef === 'unreadable' && !askBackUnreadable.includes(agentName)) askBackUnreadable.push(agentName)
        // ...es a "tulajdonosnak a sajat nyelven" szabaly (kanban #416): a
        // haladas-tukor a terminal-szoveget is kiviszi a csatornara.
        const ownerLang = ensureOwnerLanguageSection(agentName)
        if (ownerLang === 'written' && !askBackWritten.includes(agentName)) askBackWritten.push(agentName)
        if (ownerLang === 'unreadable' && !askBackUnreadable.includes(agentName)) askBackUnreadable.push(agentName)
        // ...es az "elerhetosegrol elo allapotot nezz" szabaly (kanban #463).
        const availability = ensureAvailabilitySection(agentName)
        if (availability === 'written' && !askBackWritten.includes(agentName)) askBackWritten.push(agentName)
        if (availability === 'unreadable' && !askBackUnreadable.includes(agentName)) askBackUnreadable.push(agentName)
        // ...es a "rovid valasz elott nezz vissza" szabaly (kanban #494).
        const shortReply = ensureShortReplySection(agentName)
        if (shortReply === 'written' && !askBackWritten.includes(agentName)) askBackWritten.push(agentName)
        if (shortReply === 'unreadable' && !askBackUnreadable.includes(agentName)) askBackUnreadable.push(agentName)
        // ...es a "felulet-munka utolso lepese a bongeszos vegigkattintas" szabaly (kanban #672).
        const clickthrough = ensureBrowserClickthroughSection(agentName)
        if (clickthrough === 'written' && !askBackWritten.includes(agentName)) askBackWritten.push(agentName)
        if (clickthrough === 'unreadable' && !askBackUnreadable.includes(agentName)) askBackUnreadable.push(agentName)
        // ...es a "linkelt/hivatkozott tartalmat sose vedd uresnek" szabaly (kanban #701).
        const followRef = ensureFollowReferenceSection(agentName)
        if (followRef === 'written' && !askBackWritten.includes(agentName)) askBackWritten.push(agentName)
        if (followRef === 'unreadable' && !askBackUnreadable.includes(agentName)) askBackUnreadable.push(agentName)
        // ...es a "rejtett korlatozas tilos" torveny (kanban #794 alfeladat, TG 3856).
        const noLimits = ensureNoHiddenLimitsSection(agentName)
        if (noLimits === 'written' && !askBackWritten.includes(agentName)) askBackWritten.push(agentName)
        if (noLimits === 'unreadable' && !askBackUnreadable.includes(agentName)) askBackUnreadable.push(agentName)
        // ...es a "probalni a PROBA-projektben kell" szabaly (kanban #895).
        const sandbox = ensureTestSandboxSection(agentName)
        if (sandbox === 'written' && !askBackWritten.includes(agentName)) askBackWritten.push(agentName)
        if (sandbox === 'unreadable' && !askBackUnreadable.includes(agentName)) askBackUnreadable.push(agentName)
        // ...es a "webes talalat a Kutatasba kerul" szabaly (kanban #908).
        const webRes = ensureWebResearchSaveSection(agentName)
        if (webRes === 'written' && !askBackWritten.includes(agentName)) askBackWritten.push(agentName)
        if (webRes === 'unreadable' && !askBackUnreadable.includes(agentName)) askBackUnreadable.push(agentName)
        // ...es a "gyokerok-javitas minden elofordulasnal" torveny (kanban #794, TG 3948).
        const rootFix = ensureRootCauseFixSection(agentName)
        if (rootFix === 'written' && !askBackWritten.includes(agentName)) askBackWritten.push(agentName)
        if (rootFix === 'unreadable' && !askBackUnreadable.includes(agentName)) askBackUnreadable.push(agentName)
        // ...es a "hibajavitashoz regresszios teszt" torveny (kanban #839).
        const regTest = ensureRegressionTestSection(agentName)
        if (regTest === 'written' && !askBackWritten.includes(agentName)) askBackWritten.push(agentName)
        if (regTest === 'unreadable' && !askBackUnreadable.includes(agentName)) askBackUnreadable.push(agentName)
        // ...es a "ne fagyaszd le a gepet" torveny (kanban #950).
        const noFreeze = ensureNoFreezeSection(agentName)
        if (noFreeze === 'written' && !askBackWritten.includes(agentName)) askBackWritten.push(agentName)
        if (noFreeze === 'unreadable' && !askBackUnreadable.includes(agentName)) askBackUnreadable.push(agentName)
        // ...es az "athelyezeskor nincs torles" torveny (2026-11-23).
        const noDelMove = ensureNoDeleteOnMoveSection(agentName)
        if (noDelMove === 'written' && !askBackWritten.includes(agentName)) askBackWritten.push(agentName)
        if (noDelMove === 'unreadable' && !askBackUnreadable.includes(agentName)) askBackUnreadable.push(agentName)
        // ...and "documents are not attached to channel messages" (TG 8333).
        const noFileSend = ensureNoFileSendSection(agentName)
        if (noFileSend === 'written' && !askBackWritten.includes(agentName)) askBackWritten.push(agentName)
        if (noFileSend === 'unreadable' && !askBackUnreadable.includes(agentName)) askBackUnreadable.push(agentName)
        // ...and "the issuing agent decides who gets which work" (TG 13768/13775).
        const dispatcherDecides = ensureDispatcherDecidesSection(agentName)
        if (dispatcherDecides === 'written' && !askBackWritten.includes(agentName)) askBackWritten.push(agentName)
        if (dispatcherDecides === 'unreadable' && !askBackUnreadable.includes(agentName)) askBackUnreadable.push(agentName)
        // ...es a "munkadarab mappaban csak Kontextus + Teendo" torveny (TG 4287).
        const itemFiles = ensureWorkItemFolderFilesSection(agentName)
        if (itemFiles === 'written' && !askBackWritten.includes(agentName)) askBackWritten.push(agentName)
        if (itemFiles === 'unreadable' && !askBackUnreadable.includes(agentName)) askBackUnreadable.push(agentName)
        // ...es az ablakos boritek levelfej (TG 4543).
        const letterHead = ensureLetterHeadSection(agentName)
        if (letterHead === 'written' && !askBackWritten.includes(agentName)) askBackWritten.push(agentName)
        if (letterHead === 'unreadable' && !askBackUnreadable.includes(agentName)) askBackUnreadable.push(agentName)
      }
      // ...and once machine-wide. An agent whose working directory is a git
      // worktree never loads agents/<name>/CLAUDE.md; ~/.claude/CLAUDE.md is
      // the only file every Claude Code session reads no matter where it runs.
      await yieldToLoop()
      ensureGlobalAskBackRule()
      ensureGlobalRecheckRule()
      ensureGlobalWakeGreetingRule()
      ensureGlobalDelegateCheckRule()
      ensureGlobalNoStrayFilesRule()
      ensureGlobalLandingRule()
      ensureGlobalOneCardOneFixRule()
      ensureGlobalAgentIdentityRule()
      ensureGlobalNoLiveTreeRule()
      await yieldToLoop()
      ensureGlobalCompletionReportRule()
      ensureGlobalKanbanWaitingMoveRule()
      ensureGlobalCardReferenceRule()
      ensureGlobalOwnerLanguageRule()
      ensureGlobalAvailabilityRule()
      ensureGlobalShortReplyRule()
      ensureGlobalBrowserClickthroughRule()
      ensureGlobalFollowReferenceRule()
      ensureGlobalNoHiddenLimitsRule()
      await yieldToLoop()
      ensureGlobalTestSandboxRule()
      ensureGlobalWebResearchSaveRule()
      ensureGlobalRootCauseFixRule()
      ensureGlobalRegressionTestRule()
      ensureGlobalNoFreezeRule()
      ensureGlobalNoDeleteOnMoveRule()
      ensureGlobalNoFileSendRule()
      ensureGlobalDispatcherDecidesRule()
      ensureGlobalWorkItemFolderFilesRule()
      ensureGlobalLetterHeadRule()
      // #799: hand-written CLAUDE.md sections above 700 bytes move (byte for byte)
      // to ~/.claude/rule-details/, leaving heading + digest + pointer behind.
      await yieldToLoop()
      try {
        if (!webOnly) compactClaudeMdFile(join(PROJECT_ROOT, 'CLAUDE.md'), 'main')
        compactAgentClaudeMds(join(PROJECT_ROOT, 'agents'))
        // Same diet for the skill listing: long descriptions shrink, the original stays in the skill body.
        if (!webOnly) compactSkillsDir(join(homedir(), '.claude', 'skills'))
      } catch (err) {
        logger.warn({ err }, 'claude-md compaction failed')
      }
      // A szallitott autonomy-katalogus uj kategoriai (kanban #336, 6. fazis).
      // Amit a telepites configja nem ismer, azt a rendszer "nincs jog"-nak
      // veszi -- helyesen --, DE akkor a tulajdonos a Beallitasok / Onallosag
      // lapon sem latja, tehat a feluletrol nem is tudna megadni. A hianyzot
      // ezert atmasoljuk a szallitott alapertekkel; a meglevot SOSE bantjuk.
      const autonomyAdded = ensureAutonomyCategories()
      if (autonomyAdded.added.length) {
        logger.info({ categories: autonomyAdded.added }, 'autonomy: missing categories copied from the shipped catalog')
      } else if (autonomyAdded.reason !== 'nothing_missing') {
        // A NULLA KET DOLGOT JELENT: "nincs mit potolni" csendes, de a "nem
        // lattam oda" (hianyzo vagy olvashatatlan fajl) kimondando.
        logger.warn({ reason: autonomyAdded.reason, detail: autonomyAdded.detail }, 'autonomy: categories could NOT be checked')
      }
      // Zero writes means two different things, so both are said out loud
      // rather than inferred from a count: 'no-file' agents are covered by the
      // machine-wide ~/.claude/CLAUDE.md (a worktree-based agent never loads
      // its own), while an unreadable file means the rule did NOT reach that
      // agent and needs a human.
      if (askBackWritten.length) logger.info({ agents: askBackWritten }, 'ask-back rule written into agent CLAUDE.md')
      if (askBackNoFile.length) logger.info({ agents: askBackNoFile }, 'ask-back rule: agent has no own CLAUDE.md, covered by ~/.claude/CLAUDE.md instead')
      if (askBackUnreadable.length) logger.warn({ agents: askBackUnreadable }, 'ask-back rule could NOT be written: agent CLAUDE.md unreadable')
      if (pruned.length) logger.info({ pruned }, 'Stale hook entries pruned from agent settings.json')
      if (patched.length) logger.info({ patched }, 'PreCompact hook backfilled into agent settings.json')
      if (stalePatched.length) logger.info({ patched: stalePatched }, 'staleness-guard UserPromptSubmit hook backfilled into agent settings.json')
      if (egressPatched.length) logger.info({ patched: egressPatched }, 'egress-gate WebFetch hook backfilled into agent settings.json')
      // A grant added to store/egress-allowlist.json must reach the reader
      // PROMPT copies without waiting for the next boot -- the egress-gate hook
      // reads the JSON live, the prompt copies do not (rebuilt from upstream 10e120ef).
      watchEgressAllowlistForReaderRender(listAgentNames, (agents) =>
        logger.info({ agents }, 'quarantine-reader definitions re-rendered after egress-allowlist.json change'))
      if (strayPatched.length) logger.info({ agents: strayPatched }, 'no-stray-files gate wired into agent settings')
      if (govPatched.length) logger.info({ patched: govPatched }, 'legacy governance hard-gates (email-send + self-pace) stripped from agent settings.json')
      if (statusLinePatched.length) logger.info({ patched: statusLinePatched }, 'statusLine (rate-limit snapshot) wired into agent settings.json')
      if (skillsLinked.length) logger.info({ linked: skillsLinked }, 'shared skill library linked into agent .claude/skills')
      // Every agent has just been brought up to the template; anything the main
      // agent has BEYOND it means the fleet is drifting apart again (Boss,
      // 2026-08-11: "nincs ilyen hogy az egyik igy fog viselkedni a masik meg
      // ugy"). Reported, never silently patched -- the fix belongs in the repo.
      // Both halves must be clean before claiming parity: the log used to say
      // "verified" while agents were running without the shared skill library,
      // because only the hook drift was consulted (lackor3's review).
      await yieldToLoop()
      const parity = checkAgentParity()
      // "Verified" is a claim about a MEASUREMENT, not about silence: the skill
      // half used to return an empty list on three blind branches, and this line
      // then announced parity for a check that never looked (kartya 3119f0bc).
      if (parity.drift.length === 0 && parity.skills.verdict === 'ok') {
        logger.info({ agentsExamined: parity.skills.examined }, 'Agent parity verified: every agent shares the same hooks and skill library')
      } else if (parity.drift.length === 0 && parity.skills.verdict === 'not_measured') {
        logger.warn({ reason: parity.skills.reason }, 'Agent parity NOT verified: the shared skill library could not be measured')
      }
    } catch (err) {
      logger.warn({ err }, 'Agent hook backfill skipped')
    } })()
  }

  try {
    ensureDefaultScheduledTasks()
    logger.info('Default scheduled tasks seeded')
  } catch (err) {
    logger.warn({ err }, 'Scheduled tasks seed skipped')
  }

  try {
    void sweepOrphanedBackgroundTasks()
  } catch (err) {
    logger.warn({ err }, 'Background task sweep skipped')
  }

  try {
    const swept = sweepOrphanTaskStates(Date.now())
    if (swept > 0) logger.info({ swept }, 'Orphan agent task-state records swept')
  } catch (err) {
    logger.warn({ err }, 'Task-state orphan sweep skipped')
  }

  const origClose = server.close.bind(server)
  server.close = (cb?: (err?: Error) => void) => {
    clearInterval(routerInterval)
    clearInterval(telegramWakeInterval)
    if (deadAgentReplyInterval) clearInterval(deadAgentReplyInterval)
    clearInterval(scheduleInterval)
    if (pluginMonitorInterval) clearInterval(pluginMonitorInterval)
    workerLivenessCancelled = true
    if (workerLivenessInterval) clearInterval(workerLivenessInterval)
    clearInterval(channelHealthInterval)
    if (costsSyncInterval) clearInterval(costsSyncInterval)
    if (windowLayoutSyncInterval) clearInterval(windowLayoutSyncInterval)
    clearInterval(stuckInputInterval)
    clearInterval(stuckToolCallInterval)
    if (inboxNudgeInterval) clearInterval(inboxNudgeInterval)
    if (reauthHealerInterval) clearInterval(reauthHealerInterval)
    if (limitWakeInterval) clearInterval(limitWakeInterval)
    if (uncommittedInterval) clearInterval(uncommittedInterval)
    clearInterval(autoRestartInterval)
    clearInterval(modelFallbackInterval)
    clearInterval(contextGuardInterval)
    clearInterval(approvalTimeoutInterval)
    clearInterval(verificationSweepInterval)
    clearInterval(authSessionSweepInterval)
    clearInterval(kukaSepresInterval)
    if (appPageWatchFirst) clearTimeout(appPageWatchFirst)
    if (appPageWatchInterval) clearInterval(appPageWatchInterval)
    stopBackupScheduler()
    clearInterval(skillSeederInterval)
    contextWatch.stop()
    clearInterval(replyMetaInterval)
    if (availabilityInterval) clearInterval(availabilityInterval)
    if (liveUsageInterval) clearInterval(liveUsageInterval)
    if (cardNudgeInterval) clearInterval(cardNudgeInterval)
    clearTimeout(worktreeSweepStart)
    clearInterval(worktreeSweepInterval)
    stopLinkedDocsGuard()
    clearInterval(weeklySummaryInterval)
    clearInterval(todoReminderInterval)
    clearInterval(updateCheckerInterval)
    if (federationPollerInterval) clearInterval(federationPollerInterval)
    if (capabilityRunnerInterval) clearInterval(capabilityRunnerInterval)
    if (progressMirrorInterval) clearInterval(progressMirrorInterval)
    if (prLedgerInterval) clearInterval(prLedgerInterval)
    clearInterval(tokenCollectInterval)
    stopDashboardTokenGuard()
    return origClose(cb)
  }

  return server
}
