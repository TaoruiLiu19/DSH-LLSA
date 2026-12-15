// Only classified provider and transport signals change scheduling.
import {sanitizeTelemetry} from '../continuation/provider-code.mjs';
// No work order, prompt, login, response body or credential is stored here.
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {ToolError} from './store.mjs';

const windowMs=60_000;
// Three patient calls plus bounded local setup and teardown. A dead worker's
// scheduling permit expires; a paid reservation never expires with it.
const permitMs=(process.env.CODEX_LEANLINK_RETRY_GRACE==='1'?15:12)*60_000;
const exists=db=>db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='review_pressure'").get();
function state(db,workspace){
  return exists(db) && db.prepare('SELECT * FROM review_pressure WHERE workspace=?').get(workspace);
}

export function overloaded(error){
  if(!error || error.started===false || error.accepted===false ||
     (error.reason!==undefined && error.reason!=='runtime') || error.providerCode==='usageLimitExceeded')return false;
  return error?.providerCode==='serverOverloaded' || error?.providerCode==='rateLimitExceeded' ||
    error?.httpStatus===429 || error?.httpStatus===503;
}

// Never interpret authentication, business decisions or message strings as
// load. Count repeated internal retries even on an eventually successful turn.
export function transportPressure(error){
  if(!error || error.reason==='cancelled' || error.reason==='stale' || error.providerCode==='usageLimitExceeded')return false;
  const t=sanitizeTelemetry(error.telemetry);
  if(['auth','identity','quota','protocol'].includes(t?.account?.at(-1)?.kind))return false;
  return (t?.retries??0)>=2 || (error.stage==='account' && error.accountIssue==='transport' && error.started===false) ||
    (error.accepted===true && error.reason==='deadline' && error.deadlineStage==='inference' && error.observed?.progress===false) ||
    (error.accepted===true && ['httpConnectionFailed','responseStreamConnectionFailed','responseStreamDisconnected'].includes(error.providerCode)) ||
    (t?.account?.filter(x=>['connect','timeout','overload','rpc'].includes(x.kind)).length??0)>=2;
}

// Record the signal immediately, even when a sibling is still returning.
// A bookkeeping failure must not obscure a charged turn's original receipt.
export function recordPressure(a,workspace,error){
  const hard=overloaded(error);
  if(!hard && !transportPressure(error))return;
  try{
    a.transaction(()=>{
      const db=a.db,now=Date.now();
      db.exec('CREATE TABLE IF NOT EXISTS review_pressure ('+
        'workspace TEXT PRIMARY KEY, strikes INTEGER NOT NULL, retry_at INTEGER NOT NULL,'+
        'serial_until INTEGER NOT NULL, owner TEXT, expires INTEGER) STRICT');
      const previous=state(db,workspace);
      const strikes=previous?.serial_until>now ? Math.min(4,previous.strikes+1) : 1;
      // The first connection incident serializes follow-up work. Only
      // repeated failures or an explicit overload require a cooling delay.
      const retryAt=Math.max(previous?.retry_at??0,now+(hard||strikes>1?1000*2**(strikes-1):0));
      db.prepare('INSERT INTO review_pressure(workspace,strikes,retry_at,serial_until) VALUES(?,?,?,?) '+
        'ON CONFLICT(workspace) DO UPDATE SET strikes=excluded.strikes,retry_at=excluded.retry_at,'+
        'serial_until=excluded.serial_until').run(workspace,strikes,retryAt,now+windowMs);
    });
  }catch { /* receipt storage is independent */ }
}

export function pressureInfo(a,workspace){
  const row=state(a.db,workspace),now=Date.now();
  if(!row)return;
  const busy=!!row.owner && row.expires>now;
  if(!busy && row.serial_until<=now)return;
  return {serial:true,busy,retryAfterMs:Math.max(0,row.retry_at-now)};
}

class CoolingDown extends ToolError {
  constructor(ms){
    super('REVIEW_BUSY','Codex is cooling down. No turn started. Preview again shortly.',{retryAfterMs:ms});
  }
}

// prepare() runs synchronously. Call admit() only inside the reservation
// transaction, after checking budgets and replay. On a cooldown the ENTIRE
// transaction rolls back before sleeping, including any one-shot ticket.
// There is deliberately no retry around execute().
export async function withAdmission(a,signal,prepare,execute){
  let lease,job;
  const admit=({workspace})=>{
    const info=pressureInfo(a,workspace);
    if(!info)return;
    if(!a.db.isTransaction)throw new Error('Admission must be atomic');
    if(info.busy)throw new ToolError('REVIEW_BUSY','Another review is running during overload protection. No turn started.');
    if(info.retryAfterMs>0)throw new CoolingDown(info.retryAfterMs);
    const owner=randomUUID();
    a.db.prepare('UPDATE review_pressure SET owner=?,expires=? WHERE workspace=?')
      .run(owner,Date.now()+permitMs,workspace);
    lease={workspace,owner};
  };
  try {job=prepare(admit)}
  catch(error){
    if(!(error instanceof CoolingDown)||error.details.retryAfterMs>8000)throw error;
    await delay(error.details.retryAfterMs,undefined,{signal});
    signal?.throwIfAborted();
    job=prepare(admit);
  }
  try {return await execute(job,!!lease)}
  finally{
    if(lease){
      try{
        a.db.prepare('UPDATE review_pressure SET owner=NULL,expires=NULL WHERE workspace=? AND owner=?')
          .run(lease.workspace,lease.owner);
      }catch { /* bounded by expires, never mask a review result */ }
    }
  }
}
