/**
 * Archives the files a finished ticket left behind in a shared workspace.
 *
 * Every ticket in a shared workspace writes the same directory, so a second work order starts on top of the first
 * one's drafts. Clearing the directory outright would delete the only copy of deliverables that were never registered
 * as downloadable artifacts, so the archive moves them into `delivered/<ticketId>/` instead: the shared directory ends
 * up empty for the next ticket, and this ticket's output stays addressable and verifiable by its manifest.
 */
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, cpSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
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
export interface DeliveredFile { path: string, bytes: number, sha256: string }
export interface DeliveredArchive { target: string, files: DeliveredFile[] }
interface Manifest { ticketId: string, at: string, from: string, files: (Omit<DeliveredFile, 'sha256'> & { sha256?: string })[] }

const MANIFEST = 'manifest.json'

function hashFile(absolute: string, path: string): DeliveredFile {
  const fd = openSync(absolute, 'r')
  try {
    const before = fstatSync(fd)
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(64 * 1024)
    let bytes = 0
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null)
      if (!read) break
      hash.update(buffer.subarray(0, read))
      bytes += read
    }
    const after = fstatSync(fd)
    if (before.size !== bytes || after.size !== bytes || before.mtimeMs !== after.mtimeMs) throw new Error('An archived file changed while reading its receipt')
    return { path, bytes, sha256: hash.digest('hex') }
  } finally { closeSync(fd) }
}

function walk(absolute: string, relative: string, into: DeliveredFile[]): void {
  const stats = lstatSync(absolute)
  if (stats.isDirectory()) {
    for (const child of readdirSync(absolute)) walk(join(absolute, child), `${relative}/${child}`, into)
    return
  }
  if (stats.isFile()) into.push(hashFile(absolute, relative))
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
function recorded(target: string, ticketId: string): Manifest['files'] {
  try {
    const prior = JSON.parse(readFileSync(join(target, MANIFEST), 'utf8')) as Manifest
    return Array.isArray(prior.files) && prior.ticketId === ticketId ? prior.files : []
  } catch { return [] }
}

/** The delivery already archived for `ticketId`, or `undefined` while it has none. */
export function deliveredFiles(stateDir: string, ticketId: string): { directory: string, files: DeliveredFile[] } | undefined {
  const directory = join(stateDir, 'delivered', ticketId)
  const files = verifiedArchive(directory, ticketId)
  return files.length ? { directory, files } : undefined
}

/** Older manifests only stored sizes. Keep them readable and verify known hashes against current bytes. */
function verifiedArchive(directory: string, ticketId: string): DeliveredFile[] {
  return recorded(directory, ticketId).flatMap(file => {
    try {
      if (typeof file?.path !== 'string' || /[\\:]/u.test(file.path)) return []
      const segments = file.path.split('/')
      if (segments.some(part => !part || part === '.' || part === '..')) return []
      let absolute = directory
      if (!lstatSync(absolute).isDirectory()) return []
      for (const segment of segments.slice(0, -1)) {
        absolute = join(absolute, segment)
        if (!lstatSync(absolute).isDirectory()) return []
      }
      absolute = join(absolute, segments.at(-1)!)
      if (!lstatSync(absolute).isFile()) return []
      const current = hashFile(absolute, file.path)
      return current.bytes === file.bytes && (file.sha256 === undefined || file.sha256 === current.sha256) ? [current] : []
    } catch { return [] }
  })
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
  const entries = existsSync(directory) ? readdirSync(directory) : []
  const existing = recorded(target, ticketId)
  if (!entries.length && !existsSync(target)) return { target, files: [] }

  mkdirSync(target, { recursive: true })
  for (const name of entries) {
    let destination = join(target, name)
    for (let suffix = 2; existsSync(destination) || basename(destination).toLowerCase() === MANIFEST; suffix++) destination = join(target, `${name}.${suffix}`)
    move(join(directory, name), destination)
  }

  const files: DeliveredFile[] = []
  for (const name of readdirSync(target)) if (name !== MANIFEST) walk(join(target, name), name, files)
  const merged = new Map(existing.map(file => [file.path, file]))
  for (const file of files) {
    const prior = merged.get(file.path)
    if (!prior || (prior.sha256 === undefined && prior.bytes === file.bytes)) merged.set(file.path, file)
  }
  const manifest: Manifest = { ticketId, at, from: directory, files: [...merged.values()].sort((a, b) => a.path.localeCompare(b.path)) }
  const verified = files.filter(file => merged.get(file.path)?.sha256 === file.sha256).sort((a, b) => a.path.localeCompare(b.path))
  if (!entries.length && existing.length && JSON.stringify(existing) === JSON.stringify(manifest.files)) return { target, files: verified }
  const pending = `${target}.${MANIFEST}.${randomUUID()}.tmp`
  try {
    writeFileSync(pending, `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' })
    renameSync(pending, join(target, MANIFEST))
  } finally { rmSync(pending, { force: true }) }
  return { target, files: verified }
}
