// The code bridge's master switch, read LIVE (card #993).
//
// It used to be a boot-time constant: pressing "Start" on the dashboard only saved the setting, while the running
// process kept the old value -- no Telegram poller, every task endpoint answering 503 -- until some later restart
// happened to pick it up. The card looked alive, the owner's message just sat at Telegram.
//
// It is asked on every bridge request and every couple of seconds by the watcher, so it must not touch the disk
// on the main thread: the override layer is already in memory, and the .env value behind it is read once and
// then refreshed in the background (a hand edit of .env still takes effect within seconds).
import { getSettingDefinition } from '../config-registry.js'
import { readEnvFile, readEnvFileAsync } from '../env.js'
import { getOverrides } from '../settings-store.js'

const KEY = 'CODE_BRIDGE_ENABLED'
const ENV_REFRESH_MS = 2000

let fromEnv: { value: string | undefined; at: number } | null = null
let refreshing = false

function refreshEnvValue(): void {
  if (refreshing) return
  refreshing = true
  void readEnvFileAsync([KEY])
    .then((env) => { fromEnv = { value: env[KEY], at: Date.now() } })
    // Unreadable for a moment (slow or network drive): the value already held stays.
    .catch(() => {})
    .finally(() => { refreshing = false })
}

function envValue(): string | undefined {
  if (!fromEnv) fromEnv = { value: readEnvFile([KEY])[KEY], at: Date.now() }
  else if (Date.now() - fromEnv.at >= ENV_REFRESH_MS) refreshEnvValue()
  return fromEnv.value
}

export function codeBridgeEnabled(): boolean {
  const raw = String(getOverrides()[KEY] ?? envValue() ?? getSettingDefinition(KEY)!.default).trim().toLowerCase()
  return !['0', 'false', 'no', 'off'].includes(raw)
}
