// #1008: "does this agent have a Claude login to work with, right now?" -- read
// from disk, so a sign-out counts at once instead of at the next availability
// tick. Used by the message gate and by the scheduler's capability check.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MAIN_AGENT_ID } from '../config.js'
import { credentialsSignedOut } from '../availability-transitions.js'
import { mainAgentEffectiveConfigDir, readAgentModel, resolveMainAgentConfigDir } from './agent-config.js'
import { agentSpawnConfigDir } from './agent-process.js'
import { activeYearKeyFile } from './claude-year-key.js'

/** The agent's Claude account has no login left on disk and no one-year key
 *  stands in for it. Anything unreadable = false: a failed read is not a
 *  sign-out. */
export function agentLoginMissing(agent: string): boolean {
  try {
    // A model served by another provider does not use the Claude login.
    if (!/^(claude|opus|sonnet|haiku|fable)/i.test(readAgentModel(agent))) return false
    let configDir: string | null
    let loginDir: string
    if (agent === MAIN_AGENT_ID) {
      configDir = resolveMainAgentConfigDir() ?? null
      loginDir = mainAgentEffectiveConfigDir()
    } else {
      const spawn = agentSpawnConfigDir(agent)
      if (spawn.useFleetToken) return false
      configDir = spawn.configDir
      loginDir = configDir ?? mainAgentEffectiveConfigDir()
    }
    if (activeYearKeyFile(configDir)) return false
    return credentialsSignedOut(readFileSync(join(loginDir, '.credentials.json'), 'utf-8'))
  } catch {
    return false
  }
}
