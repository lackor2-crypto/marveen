import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PROJECT_ROOT } from '../config.js'
import { atomicWriteFileSync } from './atomic-write.js'
import {
  normalizeGateConfig,
  DEFAULT_GATE_CONFIG,
  type GateConfig,
  type ContextReadingState,
} from '../context-restart-gate.js'

const CONFIG_PATH = join(PROJECT_ROOT, 'store', 'context-restart-gate.json')
const STATE_PATH  = join(PROJECT_ROOT, 'store', 'context-restart-gate-state.json')

// ---- Config (per-agent, keyed by agent name) --------------------------------

function readConfigRaw(): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(CONFIG_PATH, 'utf-8'))
    return (parsed && typeof parsed === 'object') ? parsed as Record<string, unknown> : {}
  } catch { return {} }
}

export function readGateConfig(name: string): GateConfig {
  const raw = readConfigRaw()
  return name in raw ? normalizeGateConfig(raw[name]) : { ...DEFAULT_GATE_CONFIG }
}

export function writeGateConfig(name: string, cfg: unknown): GateConfig {
  const normalized = normalizeGateConfig(cfg)
  const raw = readConfigRaw()
  raw[name] = normalized
  atomicWriteFileSync(CONFIG_PATH, JSON.stringify(raw, null, 2))
  return normalized
}

// ---- State (per-agent run-state: blocking streak tracking) ------------------

export interface GateRunState {
  /** Epoch ms when continuous blocking started; null when not blocked. */
  firstBlockedAt: number | null
  /** Epoch ms of the last persistent-block alert sent to bigme. */
  lastAlertAt: number | null
  /** Epoch ms when the last /clear was successfully sent. */
  lastClearAt: number | null
  /** Epoch ms when the last /compact was successfully sent. */
  lastCompactAt: number | null
  /** Context size at that moment, so the NEXT sweep can tell whether it worked. */
  lastCompactTokens: number | null
  /**
   * Smallest context observed since that compaction was dispatched.
   *
   * This is the evidence chooseReclaimAction needs, and lastCompactTokens alone
   * could not provide it. Comparing the pre-compaction size against the LIVE
   * size cannot tell "the compaction failed" from "the compaction worked and
   * the agent has been busy since" -- and the old code read the second as the
   * first, then wiped the session for it.
   */
  lastCompactMinSeen: number | null
}

const EMPTY_STATE: GateRunState = {
  firstBlockedAt: null,
  lastAlertAt: null,
  lastClearAt: null,
  lastCompactAt: null,
  lastCompactTokens: null,
  lastCompactMinSeen: null,
}

function readStateRaw(): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(STATE_PATH, 'utf-8'))
    return (parsed && typeof parsed === 'object') ? parsed as Record<string, unknown> : {}
  } catch { return {} }
}

function normalizeState(raw: unknown): GateRunState {
  const o = (raw && typeof raw === 'object') ? raw as Record<string, unknown> : {}
  const msOrNull = (v: unknown): number | null =>
    (typeof v === 'number' && Number.isFinite(v) && v > 0) ? Math.floor(v) : null
  return {
    firstBlockedAt:    msOrNull(o.firstBlockedAt),
    lastAlertAt:       msOrNull(o.lastAlertAt),
    lastClearAt:       msOrNull(o.lastClearAt),
    lastCompactAt:     msOrNull(o.lastCompactAt),
    lastCompactTokens: msOrNull(o.lastCompactTokens),
    lastCompactMinSeen: msOrNull(o.lastCompactMinSeen),
  }
}

export function readGateRunState(name: string): GateRunState {
  const raw = readStateRaw()
  return name in raw ? normalizeState(raw[name]) : { ...EMPTY_STATE }
}

export function writeGateRunState(name: string, state: GateRunState): void {
  const raw = readStateRaw()
  raw[name] = state
  atomicWriteFileSync(STATE_PATH, JSON.stringify(raw, null, 2))
}

/** A switched-off gate is not "blocking": drop the streak, so switching it on again starts the clock from zero. */
export function forgetBlockStreak(name: string): void {
  const state = readGateRunState(name)
  if (state.firstBlockedAt === null && state.lastAlertAt === null) return
  writeGateRunState(name, { ...state, firstBlockedAt: null, lastAlertAt: null })
}

// ---- Live status (observability only, never an input to a decision) ---------
//
// The gate evaluates every few minutes and logs its decision at debug level,
// which the info-level logger drops -- so from the outside an enabled gate with
// a 100000 threshold and an agent sitting at 300207 looked identical to a
// broken one (Boss, 2026-08-12: "ezt mondtam hogy nem mukodik"). This file is
// the answer to "why has it not cleared?": last decision, its reason, and the
// numbers it was made from, one entry per agent.

const STATUS_PATH = join(PROJECT_ROOT, 'store', 'context-restart-gate-status.json')

export interface GateStatus {
  ts: number
  action: string
  reason: string
  contextTokens: number | null
  /** Why contextTokens is null: 'fresh' = live session that has not run a turn,
   *  'no-usage' = turns exist but carry no token counts (quota-limited agent),
   *  'unknown' = transcript unreadable. Absent on entries written before this. */
  contextState?: ContextReadingState
  thresholdTokens: number
  enabled: boolean
  aboveThreshold: boolean
}

export function writeGateStatus(name: string, status: GateStatus): void {
  let raw: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(readFileSync(STATUS_PATH, 'utf-8'))
    if (parsed && typeof parsed === 'object') raw = parsed as Record<string, unknown>
  } catch { /* first write */ }
  raw[name] = status
  try { atomicWriteFileSync(STATUS_PATH, JSON.stringify(raw, null, 2)) } catch { /* observability must never break the gate */ }
}

export function readGateStatus(name: string): GateStatus | null {
  try {
    const parsed = JSON.parse(readFileSync(STATUS_PATH, 'utf-8'))
    const entry = (parsed && typeof parsed === 'object') ? (parsed as Record<string, unknown>)[name] : null
    return (entry && typeof entry === 'object') ? entry as GateStatus : null
  } catch { return null }
}
