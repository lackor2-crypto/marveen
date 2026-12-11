// Child process of split-processes.test.ts: runs ONE hand-out against a database file, and can be told to die or to
// stand still at a named point. Usage: split-child.ts '<json>'  (see ChildJob).
import { existsSync } from 'node:fs'
import { emptyRoles } from '../../context-broker.js'
import { initDatabase } from '../../db.js'
import { runSplitDispatch } from '../../web/split-dispatch.js'

export interface ChildJob {
  db: string
  body: Record<string, unknown>
  /** 'availability' = right after the request row committed; a number = after that part committed (before notify). */
  at?: 'availability' | number
  action?: 'kill' | 'wait'
  /** With action 'wait': the child blocks until this file exists. */
  go?: string
}

const job = JSON.parse(process.argv[2]!) as ChildJob

function point(where: 'availability' | number): void {
  if (job.at !== where) return
  if (job.action === 'kill') process.kill(process.pid, 'SIGKILL')
  process.stdout.write('ready\n')
  // A synchronous block on purpose: no timer and no promise of this process moves meanwhile.
  const cell = new Int32Array(new SharedArrayBuffer(4))
  while (!existsSync(job.go!)) Atomics.wait(cell, 0, 0, 20)
}

initDatabase(job.db)
const out = await runSplitDispatch('issuer', job.body, {
  broker: 'issuer',
  roles: { ...emptyRoles(), implementer: ['coder'] },
  availability: async () => {
    point('availability')
    return ['issuer', 'coder', 'rev', 'rev2'].map((agent) => ({ agent, available: true })) as never
  },
  afterPart: (index) => point(index),
})
process.stdout.write(`result ${JSON.stringify(out)}\n`)
process.exit(0)
