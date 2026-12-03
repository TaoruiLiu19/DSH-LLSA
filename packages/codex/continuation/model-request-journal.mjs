import { createHash } from 'node:crypto';

const hash = text => createHash('sha256').update(text).digest('hex');

function requestKey(scope, requestId, requestIdentity) {
  if ([scope, requestId, requestIdentity].some(value => typeof value !== 'string' || !value)) {
    throw new TypeError('Expected a durable scope, request ID and serialized request identity');
  }
  return [hash(JSON.stringify([scope, requestId])), hash(requestIdentity)];
}

function current(isCurrent) {
  try { return isCurrent() === true; } catch { return false; }
}

function encodeReceipt(response) {
  const value = JSON.stringify(response);
  const decoded = typeof value === 'string' ? JSON.parse(value) : null;
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    throw new TypeError('The transport must supply a verified JSON receipt');
  }
  return value;
}

/** A durable receipt for a host-scheduled, side-effect-free model request. */
export class ModelRequestJournal {
  #running = new Map();

  constructor(db) {
    this.db = db;
    this.db.exec(`CREATE TABLE IF NOT EXISTS model_request_receipts (
      id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('reserved','completed','uncertain')),
      value TEXT
    );
    CREATE TABLE IF NOT EXISTS model_request_acceptances (
      id TEXT PRIMARY KEY REFERENCES model_request_receipts(id), value TEXT NOT NULL
    );`);
  }

  /** Keep the original effect ID and serialized request identity on redelivery. */
  async run({ scope, requestId, requestIdentity, isCurrent, send }) {
    const [id, fingerprint] = requestKey(scope, requestId, requestIdentity);
    if (!current(isCurrent)) return { status: 'superseded' };
    const claim = this.db.prepare(`INSERT INTO model_request_receipts (id,fingerprint,state)
      VALUES (?,?,'reserved') ON CONFLICT(id) DO NOTHING`).run(id, fingerprint).changes === 1;

    let receipt;
    if (claim) {
      const attempt = Promise.resolve().then(async () => {
        if (!current(isCurrent)) {
          this.db.prepare("DELETE FROM model_request_receipts WHERE id=? AND state='reserved'").run(id);
          return { status: 'superseded' };
        }
        return this.#settle(id, () => send({ recordAccepted: handle => this.#recordAccepted(id, fingerprint, handle) }));
      });
      this.#running.set(id, attempt);
      try { receipt = await attempt; }
      finally { this.#running.delete(id); }
    } else {
      const row = this.#read(id);
      if (!row) return { status: 'pending' };
      if (row.fingerprint !== fingerprint) return { status: 'conflict' };
      if (row.state === 'reserved') {
        const attempt = this.#running.get(id);
        if (!attempt) return { status: 'pending' };
        receipt = await attempt;
      } else {
        receipt = { status: row.state, value: JSON.parse(row.value) };
      }
    }
    return current(isCurrent) ? { ...receipt, replayed: !claim } : { status: 'superseded' };
  }

  /** Look up an independently verified terminal receipt without sending a model request. */
  async reconcile({ scope, requestId, requestIdentity, isCurrent, verify }) {
    const [id, fingerprint] = requestKey(scope, requestId, requestIdentity);
    if (!current(isCurrent)) return { status: 'superseded' };
    const before = this.#read(id);
    if (!before) return { status: 'missing' };
    if (before.fingerprint !== fingerprint) return { status: 'conflict' };
    if (before.state === 'completed') return { status: 'completed', value: JSON.parse(before.value), replayed: true };

    // The caller owns provider authentication and validates that the receipt belongs to this exact effect.
    const accepted = this.#accepted(id);
    const response = await verify(accepted);
    if (!current(isCurrent)) return { status: 'superseded' };
    if (response != null) {
      const value = encodeReceipt(response);
      this.db.prepare(`UPDATE model_request_receipts SET state='completed', value=?
        WHERE id=? AND fingerprint=? AND state IN ('reserved','uncertain')`).run(value, id, fingerprint);
    }
    const after = this.#read(id);
    if (!after) return { status: 'missing' };
    if (after.fingerprint !== fingerprint) return { status: 'conflict' };
    return after.state === 'reserved' ? { status: 'pending' }
      : { status: after.state, value: JSON.parse(after.value), replayed: true };
  }

  #read(id) {
    return this.db.prepare('SELECT fingerprint,state,value FROM model_request_receipts WHERE id=?').get(id);
  }

  #accepted(id) {
    const row = this.db.prepare('SELECT value FROM model_request_acceptances WHERE id=?').get(id);
    return row && JSON.parse(row.value);
  }

  #recordAccepted(id, fingerprint, handle) {
    const value = encodeReceipt(handle);
    this.db.prepare(`INSERT INTO model_request_acceptances (id,value)
      SELECT id,? FROM model_request_receipts WHERE id=? AND fingerprint=? AND state IN ('reserved','uncertain')
      ON CONFLICT(id) DO NOTHING`).run(value, id, fingerprint);
    const row = this.db.prepare('SELECT value FROM model_request_acceptances WHERE id=?').get(id);
    if (row?.value !== value) throw new Error('Model request acceptance conflicts with the original dispatch');
  }

  async #settle(id, send) {
    let state = 'completed', value;
    try {
      value = encodeReceipt(await send());
    } catch (error) {
      state = 'uncertain';
      try { value = encodeReceipt({ usage: error?.usage ?? null }); }
      catch { value = '{"usage":null}'; }
    }
    // A failed write leaves the reservation in place. A new delivery may inspect
    // the unresolved effect, but will not automatically charge a second call.
    const updated = this.db.prepare("UPDATE model_request_receipts SET state=?, value=? WHERE id=? AND state='reserved'")
      .run(state, value, id);
    if (updated.changes !== 1) {
      const row = this.#read(id);
      if (row?.state === 'completed') return { status: 'completed', value: JSON.parse(row.value) };
      throw new Error('Model receipt reservation was lost');
    }
    return { status: state, value: JSON.parse(value) };
  }
}
