/**
 * Archives the files a finished ticket left behind in a shared workspace.
 *
 * Every ticket in a shared workspace writes the same directory, so a second work order starts on top of the first
 * one's drafts. Clearing the directory outright would delete the only copy of deliverables that were never registered
 * as downloadable artifacts, so the archive moves them into `delivered/<ticketId>/` instead: the shared directory ends
 * up empty for the next ticket, and this ticket's output stays addressable and verifiable by its manifest.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Ticket } from '../core/model.ts'

/** Reports a worker has finished with: a ticket carrying one is not writing files any more. */
const SETTLED = new Set(['ready', 'failed', 'blocked', 'dropped'])

/**
 * Whether `other` may still write files into `directory`.
 *
 * An unfinished ticket holds the directory only while its latest assignment runs without a terminal report. Tickets
 * that ended, or whose worker already reported ready, failed or blocked, must not block a delivery — otherwise one
 * abandoned ticket keeps the shared directory from ever being cleared.
 */
export const stillWriting = (other: Pick<Ticket, 'ended' | 'execution' | 'assignments'>, directory: string): boolean => {
  if (other.ended || other.execution?.directory !== directory) return false
  const latest = other.assignments.at(-1)
  return latest?.state === 'running' && !SETTLED.has(latest.report?.state ?? '')
}

/** One archived file, relative to the delivery directory and POSIX-separated for a stable manifest. */
export interface DeliveredFile { path: string, bytes: number }
export interface DeliveredArchive { target: string, files: DeliveredFile[] }
interface Manifest { ticketId: string, at: string, from: string, files: DeliveredFile[] }

const MANIFEST = 'manifest.json'

function walk(absolute: string, relative: string, into: DeliveredFile[]): void {
  const stats = statSync(absolute)
  if (stats.isDirectory()) {
    for (const child of readdirSync(absolute)) walk(join(absolute, child), `${relative}/${child}`, into)
    return
  }
  if (stats.isFile()) into.push({ path: relative, bytes: stats.size })
}

/** Moves one entry, falling back to copy-and-remove when the archive is on another volume. */
function move(from: string, to: string): void {
  try { renameSync(from, to) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
    cpSync(from, to, { recursive: true })
    rmSync(from, { recursive: true, force: true })
  }
}

/** Files already recorded by an earlier attempt, so a retried archive keeps one complete manifest. */
function recorded(target: string, ticketId: string): DeliveredFile[] {
  try {
    const prior = JSON.parse(readFileSync(join(target, MANIFEST), 'utf8')) as Manifest
    return Array.isArray(prior.files) && prior.ticketId === ticketId ? prior.files : []
  } catch { return [] }
}

/** The delivery already archived for `ticketId`, or `undefined` while it has none. */
export function deliveredFiles(stateDir: string, ticketId: string): { directory: string, files: DeliveredFile[] } | undefined {
  const directory = join(stateDir, 'delivered', ticketId)
  const files = recorded(directory, ticketId)
  return files.length ? { directory, files } : undefined
}

/**
 * Archives what earlier work orders left in a shared directory, before a new assignment starts in it.
 *
 * A shared directory outlives its tickets, so files from a finished one are still there when the next worker opens it.
 * A worker then reads them as its own output and reports work it never did — the run of ticket d827847e wrote nothing,
 * found the previous eight documents, and answered "已交付 8 个 Markdown 文件 … 预计 100/100".
 */
export function archiveLeftovers(stateDir: string, directory: string, at: string): DeliveredArchive | undefined {
  const target = join(stateDir, 'delivered', '_leftover', at.replace(/[:.]/gu, '-'))
  const { files } = archiveWorkspace(directory, target, '_leftover', at)
  return files.length ? { target, files } : undefined
}

/**
 * Moves every entry of `directory` into `target`, then writes the manifest that lists them.
 *
 * The archive is idempotent: once the source is empty it does nothing, and a retry after a partial failure moves the
 * remainder and merges the manifest. A name already present in the target keeps its existing copy and the incoming one
 * gains a numeric suffix, so a later ticket that reused a filename cannot overwrite an earlier delivery.
 */
export function archiveWorkspace(directory: string, target: string, ticketId: string, at: string): DeliveredArchive {
  // An already-archived ticket reports what it delivered, so a retried effect still logs the real result.
  if (!existsSync(directory)) return { target, files: recorded(target, ticketId) }
  const entries = readdirSync(directory)
  if (!entries.length) return { target, files: recorded(target, ticketId) }

  mkdirSync(target, { recursive: true })
  for (const name of entries) {
    let destination = join(target, name)
    for (let suffix = 2; existsSync(destination); suffix++) destination = join(target, `${name}.${suffix}`)
    move(join(directory, name), destination)
  }

  const files: DeliveredFile[] = []
  for (const name of readdirSync(target)) if (name !== MANIFEST) walk(join(target, name), name, files)
  const merged = new Map(recorded(target, ticketId).map(file => [file.path, file]))
  for (const file of files) merged.set(file.path, file)
  const manifest: Manifest = { ticketId, at, from: directory, files: [...merged.values()].sort((a, b) => a.path.localeCompare(b.path)) }
  writeFileSync(join(target, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`)
  return { target, files: manifest.files }
}
