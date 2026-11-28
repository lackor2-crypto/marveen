// #1008: reads the live fleet for agent-live-gate.ts and puts it in front of the
// message queue. "Live" means all three: signed in, running, below its usage
// wall. The main agent is judged by the same rule as everybody else.
import { MAIN_AGENT_ID } from '../config.js'
import { decideRecipient, type NotLiveReason, type RecipientDecision } from '../agent-live-gate.js'
import { setAgentMessageGate } from '../db.js'
import { listAgentNames, readAgentModel, readAgentRemoteHost } from './agent-config.js'
import { agentSessionName, sessionExistsOnHost } from './agent-process.js'
import { agentLoginMissing } from './agent-login-missing.js'
import { MAIN_CHANNELS_SESSION } from './main-agent.js'
import { isAgentQuotaBlocked } from './agent-availability.js'
import { isAgentSignedOut } from './agent-availability-watch.js'
import { readRateLimitSnapshot } from './rate-limit-status-io.js'
import { pickSmartestWorker, type WorkerCandidate } from './smartest-worker.js'

/** Every agent this install runs itself. */
export function fleetAgentNames(): string[] {
  return [MAIN_AGENT_ID, ...listAgentNames()]
}

export function isAgentSessionUp(agent: string): boolean {
  // A remote agent's session is on another machine: asking would block the event
  // loop on ssh, and the delivery path already checks it there.
  if (agent !== MAIN_AGENT_ID && readAgentRemoteHost(agent)) return true
  return sessionExistsOnHost(null, agent === MAIN_AGENT_ID ? MAIN_CHANNELS_SESSION : agentSessionName(agent))
}

/** Why this agent cannot take work right now, or null when it can. */
export function agentNotLiveReason(agent: string, now: number = Date.now()): NotLiveReason | null {
  if (isAgentSignedOut(agent, now) || agentLoginMissing(agent)) return 'signed_out'
  if (!isAgentSessionUp(agent)) return 'stopped'
  if (isAgentQuotaBlocked(agent, now)) return 'quota'
  return null
}

export function liveWorkerCandidate(agent: string): WorkerCandidate {
  const snap = readRateLimitSnapshot(agent)
  return {
    agent,
    model: readAgentModel(agent),
    running: agentNotLiveReason(agent) === null,
    // Only the 5-hour window counts; the weekly number is display only.
    fiveHourPct: snap?.fiveHour?.usedPct ?? null,
    usageAt: snap?.updatedAt && snap.updatedAt > 0 ? snap.updatedAt : null,
  }
}

/** The best live agent outside `exclude`, or null when nobody can work. */
export function pickLiveStandIn(exclude: string[] = [], now: number = Date.now()): string | null {
  const names = fleetAgentNames().filter((a) => !exclude.includes(a))
  return pickSmartestWorker(names.map(liveWorkerCandidate), now)?.agent ?? null
}

export function decideLiveRecipient(from: string, to: string): RecipientDecision {
  // The owner, a federated address and anything that is not an agent of this
  // install are not ours to judge.
  if (!fleetAgentNames().includes(to)) return { action: 'deliver' }
  return decideRecipient(from, to, { notLive: agentNotLiveReason, standIn: pickLiveStandIn })
}

/** Called once at server start. */
export function registerAgentLiveGate(): void {
  setAgentMessageGate(decideLiveRecipient)
}
