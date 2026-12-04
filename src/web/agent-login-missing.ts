// #1008: "does this agent have a Claude login to work with, right now?" -- read
// from disk, so a sign-out counts at once instead of at the next availability
// tick. Used by the message gate and by the scheduler's capability check.
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { MAIN_AGENT_ID } from '../config.js'
import { credentialsSignedOut } from '../availability-transitions.js'
import {
  mainAgentEffectiveConfigDir, readAgentAuthMode, readAgentModel, readAgentRemoteHost, resolveMainAgentConfigDir,
} from './agent-config.js'
import { agentSpawnConfigDir } from './agent-process.js'
import { activeYearKeyFile } from './claude-year-key.js'

/** The agent's Claude account has no login left on disk and no one-year key
 *  stands in for it. Anything unreadable = false: a failed read is not a
 *  sign-out.
 *
 *  #1058: one case where an ABSENT login file does count. A sub-agent with a
 *  login directory of its own is launched with no other credential, so a
 *  directory that is there but holds no `.credentials.json` means nobody is
 *  logged in -- a verification handed to such an agent just waited forever. */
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
    let raw: string
    try {
      raw = readFileSync(join(loginDir, '.credentials.json'), 'utf-8')
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT'
        && agent !== MAIN_AGENT_ID
        && configDir !== null
        && ownLoginFileRequired(agent)
        // The directory itself must be visible: an unmounted drive is "could
        // not look", not "signed out".
        && statSync(configDir).isDirectory()
    }
    return credentialsSignedOut(raw)
  } catch {
    return false
  }
}

/** Whether the login file is the only place this agent's login can live. macOS
 *  keeps it in the Keychain, an API-key agent needs none, and a remote agent's
 *  directory is on another machine. */
function ownLoginFileRequired(agent: string): boolean {
  return process.platform !== 'darwin'
    && readAgentAuthMode(agent) !== 'api'
    && !readAgentRemoteHost(agent)
}
