import { DatabaseSync } from 'node:sqlite';
import { ModelRequestJournal } from './model-request-journal.mjs';

/** Reserve a logical workflow scope before handing its effect to the model journal. */
export class CoordinatorRequestLog {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS coordinator_requests (
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, identity TEXT NOT NULL, prior TEXT,
        state TEXT NOT NULL CHECK(state IN ('pending','completed','failed'))
      );
      CREATE UNIQUE INDEX IF NOT EXISTS coordinator_pending_scope
        ON coordinator_requests(scope) WHERE state='pending';
      CREATE TABLE IF NOT EXISTS coordinator_observations (
        id TEXT PRIMARY KEY, seen_answer TEXT, blocked INTEGER NOT NULL
      );
    `);
    this.journal = new ModelRequestJournal(this.db);
  }

  get(id) {
    return this.db.prepare('SELECT * FROM coordinator_requests WHERE id=?').get(id);
  }

  latest(scope) {
    return this.db.prepare('SELECT id, state FROM coordinator_requests WHERE scope=? ORDER BY rowid DESC LIMIT 1').get(scope);
  }

  claim({ id, scope, explicitPrior, priorHint, replayOnly, identify }) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.get(id);
      // A recorded null is a fresh turn, even when the caller now has a newer checkpoint.
      const prior = explicitPrior ?? (existing ? existing.prior : priorHint ?? null);
      const identity = identify(prior);
      const record = { id, scope, identity, prior };
      let decision;
      if (existing) {
        decision = existing.scope === scope && existing.identity === identity
          ? { status: 'claimed', existing: true, record } : { status: 'conflict' };
      } else if (replayOnly) {
        decision = { status: 'not_recorded' };
      } else {
        const latest = this.latest(scope);
        if (latest?.state === 'pending') {
          decision = { status: 'pending', id: latest.id };
        } else if (prior && (latest?.state !== 'completed' || latest.id !== prior)) {
          decision = { status: 'stale_predecessor' };
        } else {
          this.db.prepare("INSERT INTO coordinator_requests VALUES (?,?,?,?,'pending')").run(id, scope, identity, prior);
          decision = { status: 'claimed', existing: false, record };
        }
      }
      this.db.exec('COMMIT');
      return decision;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  finish(id, status) {
    const state = status === 'completed' ? 'completed' : 'failed';
    this.db.prepare("UPDATE coordinator_requests SET state=? WHERE id=? AND state='pending'").run(state, id);
  }

  observeFailure(id, { seenAnswerSha256, recoveryBlocked }) {
    if (!seenAnswerSha256 && !recoveryBlocked) return;
    this.db.prepare('INSERT INTO coordinator_observations VALUES (?,?,?)')
      .run(id, seenAnswerSha256 ?? null, Number(Boolean(recoveryBlocked)));
  }

  observations(id) {
    return this.db.prepare('SELECT * FROM coordinator_observations WHERE id=?').get(id);
  }

  journalOptions(record) {
    return { scope: record.scope, requestId: record.id, requestIdentity: record.identity,
      isCurrent: () => this.get(record.id)?.identity === record.identity };
  }

  async read(record, verify = async () => undefined) {
    return this.journal.reconcile({ ...this.journalOptions(record), verify });
  }

  async run(record, send) {
    return this.journal.run({ ...this.journalOptions(record), send });
  }

  close() { this.db.close(); }
}
