// Pure logic for the parallel hand-out (#1057 / #1070; owner's law 2026-12-06, TG 9941): the agent marked as the one
// who issues the work splits a job into parts and the SYSTEM hands the parts to live, available agents -- so the
// split does not depend on the issuing agent remembering to do it. Speed comes first (as many parts as there are
// available agents), tokens second. No I/O here: the route reads the live availability and sends the messages.
import type { BrokerRoles } from './context-broker.js'

export interface WorkPart {
  title: string
  /** What to do, with the files / errors that matter. */
  brief: string
}

export interface AvailableAgent {
  agent: string
  available: boolean
}

export type PartKind = 'self' | 'handed' | 'kept'

export interface PartAssignment {
  index: number
  part: WorkPart
  /** Who does it: the dispatcher itself, or the agent it is handed to. */
  to: string
  kind: PartKind
}

export interface SplitPlan {
  assignments: PartAssignment[]
  /** Agents that were live and available (dispatcher excluded), in the order they are offered work. */
  recipients: string[]
}

/**
 * Who may be given a part, best first: live and available only, never the dispatcher. Holders of the implementer
 * role come first, then agents with no role, then the ones that only plan or check (they are given work last, and
 * only when there are more parts than other hands). The model behind a card never counts -- only the ticks do.
 */
export function rankRecipients(dispatcher: string, availability: AvailableAgent[], roles: BrokerRoles): string[] {
  const holds = (a: string, r: keyof BrokerRoles): boolean => (roles[r] || []).includes(a)
  const tier = (a: string): number => holds(a, 'implementer') ? 0 : (holds(a, 'planner') || holds(a, 'checker')) ? 2 : 1
  const seen = new Set<string>()
  return availability
    .filter((a) => a.available && a.agent !== dispatcher && !a.agent.includes('/') && !seen.has(a.agent) && !!seen.add(a.agent))
    .map((a) => a.agent)
    .sort((x, y) => tier(x) - tier(y) || x.localeCompare(y))
}

/**
 * The first part is the dispatcher's own (it works too, it does not only hand out). Every further part goes to the
 * next available agent; parts left over when the agents run out stay with the dispatcher, and the plan says so.
 */
export function planSplit(
  parts: WorkPart[],
  dispatcher: string,
  availability: AvailableAgent[],
  roles: BrokerRoles,
): SplitPlan {
  const recipients = rankRecipients(dispatcher, availability, roles)
  const assignments: PartAssignment[] = parts.map((part, index) => {
    if (index === 0) return { index, part, to: dispatcher, kind: 'self' as const }
    const r = recipients[index - 1]
    return r ? { index, part, to: r, kind: 'handed' as const } : { index, part, to: dispatcher, kind: 'kept' as const }
  })
  return { assignments, recipients }
}

/** The message a receiving agent gets. Always says who to report back to and what the report must contain. */
export function partMessage(dispatcher: string, total: number, a: PartAssignment, cardRef: string | null): string {
  return [
    `[Munkareszlet ${a.index + 1}/${total}${cardRef ? ` -- ${cardRef}` : ''}] ${dispatcher} osztotta ki neked, hogy a munka PARHUZAMOSAN keszuljon (gyorsasag az elso).`,
    `Feladat: ${a.part.title}`,
    a.part.brief,
    `Csak ezt a reszt csinald, a tobbit mas csinalja. Ha kesz, jelezz vissza ${dispatcher}-nek (inter-agent uzenet): hogy KESZ, es pontosan mit csinaltal (fajlok, commit/PR, teszt-eredmeny). A tulajdonost nem kerdezed.`,
  ].join('\n')
}

/** The line that goes on the kanban card so the split is visible on the board. */
export function cardComment(dispatcher: string, plan: SplitPlan, failed: Record<string, string>): string {
  const rows = plan.assignments.map((a) => {
    const why = failed[String(a.index)]
    const who = a.kind === 'self' ? `${a.to} (sajat resz)` : a.kind === 'kept' ? `${a.to} (nem volt tobb elerheto agens, nala marad)` : why ? `${a.to} -- NEM kezbesult: ${why}; ${dispatcher}-nel marad` : a.to
    return `${a.index + 1}. ${a.part.title} -> ${who}`
  })
  return `Parhuzamos munkakiosztas (${dispatcher}, ${plan.assignments.length} resz, ${plan.recipients.length} elerheto agens):\n${rows.join('\n')}`
}
