/** Ownership of locally submitted work orders survives the calling tool turn and Session reload. */
import type { DatabaseSync } from 'node:sqlite'

export interface DesktopInboxPage { beforeSeq?: number, limit?: number }
interface DesktopSubmission { seq: number, triggerId: string }

export class DesktopInbox {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS local_desktop_submission (
      seq INTEGER PRIMARY KEY, trigger_id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL
    ); CREATE INDEX IF NOT EXISTS local_desktop_submission_session
      ON local_desktop_submission(session_id, seq DESC)`)
  }

  bind(triggerId: string, sessionId: string): void {
    this.db.prepare('INSERT INTO local_desktop_submission(trigger_id, session_id) VALUES (?, ?)').run(triggerId, sessionId)
  }

  owner(triggerId: string): string | undefined {
    const row = this.db.prepare('SELECT session_id AS owner FROM local_desktop_submission WHERE trigger_id=?').get(triggerId)
    return typeof row?.owner === 'string' ? row.owner : undefined
  }

  page(sessionId: string, { beforeSeq = Number.MAX_SAFE_INTEGER, limit = 10 }: DesktopInboxPage) {
    if (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 20)
      throw new Error('Use a positive beforeSeq and an inbox limit from 1 to 20')
    const rows = this.db.prepare(`SELECT seq, trigger_id AS triggerId FROM local_desktop_submission
      WHERE session_id=? AND seq<? ORDER BY seq DESC LIMIT ?`).all(sessionId, beforeSeq, limit + 1) as unknown as DesktopSubmission[]
    const items = rows.slice(0, limit)
    return { items, nextBeforeSeq: rows.length > limit ? items.at(-1)!.seq : null }
  }
}
