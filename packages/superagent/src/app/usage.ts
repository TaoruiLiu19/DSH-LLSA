/**
 * Record-table numbers for one work order, read from the collaboration store that ran its work.
 *
 * The ticket store knows what a ticket produced, not what it consumed: agent and child counts, request counts and
 * token totals live in dsh-collab's SQLite store beside this one. Opening it read-only keeps the two plugins
 * independent — nothing is written, and an absent or incompatible store simply reports no usage.
 */
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** What the experiment record table asks for, as far as the host can measure it. */
export interface TicketUsage {
  /** Agents that took part, including the ticket's coordinator. */
  agents: number
  /** Delegated children, which is the "子 Agent 数" the record table wants deltas on. */
  children: number
  calls: number
  inputTokens: number
  outputTokens: number
  cachedInputTokens: number
}

/** The collaboration store that belongs to the profile owning `stateDir` (`…/dsh-llsa/collab/collaboration.sqlite`). */
export const collaborationStore = (stateDir: string): string => join(dirname(stateDir), 'collab', 'collaboration.sqlite')

export function ticketUsage(stateDir: string, ticketId: string): TicketUsage | undefined {
  const file = collaborationStore(stateDir)
  if (!ticketId || !existsSync(file)) return undefined
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(file, { readOnly: true })
    // A work order runs as `super-<ticketId>-<assignmentId>`; its JSON record names the ticket.
    const runs = db.prepare('SELECT id FROM runs WHERE data LIKE ?').all(`%"ticketId":"${ticketId}"%`).map(row => String(row.id))
    if (!runs.length) return undefined
    const marks = runs.map(() => '?').join(',')
    const agents = (db.prepare(`SELECT DISTINCT id FROM agents WHERE run_id IN (${marks})`).all(...runs) as unknown[]).length
    const children = Number((db.prepare(`SELECT count(*) AS n FROM work_items WHERE run_id IN (${marks})`).get(...runs) as { n: number }).n) || 0
    let calls = 0
    let inputTokens = 0
    let outputTokens = 0
    let cachedInputTokens = 0
    for (const row of db.prepare(`SELECT data FROM usage_calls WHERE run_id IN (${marks})`).all(...runs) as { data: string }[]) {
      const usage = JSON.parse(String(row.data)) as Record<string, unknown>
      calls++
      inputTokens += Number(usage.inputTokens) || 0
      outputTokens += Number(usage.outputTokens) || 0
      cachedInputTokens += Number(usage.cachedInputTokens) || 0
    }
    return { agents, children, calls, inputTokens, outputTokens, cachedInputTokens }
  } catch {
    // A store from another schema generation is reporting detail, never a reason to fail a status read.
    return undefined
  } finally {
    try { db?.close() } catch { /* already closed */ }
  }
}
