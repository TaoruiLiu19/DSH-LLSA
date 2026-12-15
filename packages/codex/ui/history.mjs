import { stripVTControlCharacters } from 'node:util';
import { ID_PATTERN, ToolError } from '../leanlink/store.mjs';
import { withholdDisputed } from '../leanlink/quick.mjs';
import { incrementalCurrent } from '../leanlink/branch-reuse.mjs';
import { earlierQuickAttempts, noneSent } from '../leanlink/recovery-attempts.mjs';
import { recoveryCurrent } from '../leanlink/resume.mjs';
import { counts } from '../leanlink/consult.mjs';

const id = new RegExp(ID_PATTERN);
const validID = value => typeof value === 'string' && id.test(value);
const corrupt = () => new ToolError('ARCHIVE_INTEGRITY', '工单回执无法核验。');

// Order by the latest entry, as Archive.lookup does, but filter to Quick before
// limiting. Neither Quick nor its recovery journal exists in every archive.
function query(archive, workspace, limit, run) {
  archive.scope(workspace);
  if (!validID(workspace) || !Number.isSafeInteger(limit) || limit < 1 || limit > 50)
    throw new ToolError('INVALID_ARGUMENT', '请检查工作区 ID 和记录数（1 至 50）。');
  const { db } = archive;
  const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
  if (!table.get('quick_reviews')) return [];
  const journal = table.get('pair_recovery');
  return db.prepare(`SELECT q.workspace, q.run, q.receipt, r.input_version AS currentVersion, r.last_seq AS currentSeq,
      (SELECT summary FROM entries s WHERE s.workspace=q.workspace AND s.run=q.run
        AND s.input_version=1 AND s.summary IS NOT NULL ORDER BY s.seq DESC LIMIT 1) AS summary
      ${journal ? ', p.initial_quick AS initial, p.final_quick IS NULL AND p.initial_quick IS NOT NULL AS recovering' : ''}
    FROM quick_reviews q
    JOIN runs r ON r.workspace=q.workspace AND r.run=q.run
    JOIN entries e ON e.workspace=r.workspace AND e.run=r.run AND e.seq=r.last_seq
    ${journal ? 'LEFT JOIN pair_recovery p ON p.workspace=q.workspace AND p.run=q.run AND p.input_version=1' : ''}
    WHERE q.workspace=? ${run === undefined ? '' : 'AND q.run=?'}
    ORDER BY e.rowid DESC LIMIT ?`).all(workspace, ...(run === undefined ? [] : [run]), limit);
}

function decode(row, encoded) {
  let r;
  try { r = JSON.parse(encoded); } catch { throw corrupt(); }
  if (r?.workspace !== row.workspace || r.run !== row.run || r.inputVersion !== 1 ||
      !Number.isSafeInteger(r.throughSeq) || r.throughSeq < 1 ||
      !['incomplete', 'reviewed', 'disputed'].includes(r.status) || !Array.isArray(r.calls) ||
      [r.results, r.reused].some(rows => rows != null && (!Array.isArray(rows) || rows.some(x => !x || typeof x !== 'object'))) ||
      (r.status !== 'incomplete' && (!Array.isArray(r.results) || typeof r.coverage?.complete !== 'boolean')))
    throw corrupt();
  delete r.ticket;
  if (r.status !== 'reviewed') delete r.final;
  // Never treat malformed or missing usage as a zero-cost call.
  r.calls = r.calls.map(call => {
    const u = call?.usage;
    const usage = counts({ input_tokens:u?.input, cached_input_tokens:u?.cached, output_tokens:u?.output });
    return { ...call, usage };
  });
  return withholdDisputed(r);
}

function replay(archive,row) {
  const { workspace, run, currentVersion, currentSeq } = row;
  const base = { workspace, run, currentVersion, currentSeq, newTurns:0, replayed:true };
  // While a continuation is in flight the old partial is still in quick_reviews.
  // It must not be offered as a fresh opportunity to resume.
  if (row.recovering || row.receipt === null)
    return { ...base, status:'unconfirmed', historical:currentVersion !== 1 };
  const saved = decode(row, row.receipt);
  // Validate the original record, before normalization of usage and status.
  const original=JSON.parse(row.receipt);
  const verified=incrementalCurrent(archive,original,row) && recoveryCurrent(archive,original);
  const historical=currentVersion!==saved.inputVersion || currentSeq!==saved.throughSeq || !verified;
  if(!verified || (historical && saved.pair))delete saved.final;
  return { ...saved, ...base, historical };
}

function summary(value) {
  if (!value) return '';
  const line = stripVTControlCharacters(value.split(/[\r\n\u0085\u2028\u2029]/u, 1)[0])
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, '').trim();
  const chars = Array.from(line);
  return chars.slice(0, 48).join('') + (chars.length > 48 ? '…' : '');
}

function metering(archive,row, receipt) {
  // A completed recovery replaces the replay receipt. The original calls
  // remain in initial_quick and are counted once, never from a retained reader.
  const prior = row.initial ? decode(row, row.initial) : null;
  const previous=prior?earlierQuickAttempts(archive,{workspace:row.workspace,run:row.run,inputVersion:1},row.initial):[];
  const calls = [...previous.flatMap(raw=>decode(row,raw).calls), ...(prior?.calls ?? []), ...(receipt.calls ?? [])];
  const known = calls.filter(c => c.usage);
  const total = key => known.reduce((sum, c) => sum + c.usage[key], 0);
  const input = total('input'), cached = total('cached'), output = total('output');
  const uncertain = receipt.status === 'unconfirmed' || (receipt.recovery && !prior);
  return { knownTurns:known.length, unknownTurns:uncertain ? null : calls.length - known.length,
    tokens:Number.isSafeInteger(input + output) ? input + output : null, input, cached, output };
}

export function listRecent(archive, workspace = archive.workspacePin ?? 'quick', limit = 10) {
  return query(archive, workspace, limit).map(row => {
    if (!validID(row.run)) throw corrupt();
    // Project explicitly. The list never returns task bodies, results or tickets.
    const item = { workspace, run:row.run, summary:summary(row.summary) };
    try {
      const receipt = replay(archive,row);
      const { status, historical, finishedAt } = receipt;
      const time = typeof finishedAt === 'string' && Number.isFinite(Date.parse(finishedAt))
        ? new Date(finishedAt).toISOString() : null;
      const partial = status === 'incomplete' && receipt.reason === 'partial';
      const restart=status==='incomplete' && receipt.pair && receipt.reason==='failed' &&
        noneSent({...receipt,status:'failed'});
      const main=status==='incomplete' && receipt.pair && (!receipt.recovery || receipt.mainSetup?.started===false) &&
        (receipt.mainSetup?.started===false || receipt.calls?.at(-1)?.step==='@main') &&
        ['deadline','runtime','response_invalid'].includes(receipt.reason);
      return { ...item, status, historical, partial,...(restart?{restart:true}:{}),...(main?{main:true}:{}), finishedAt:time, ...metering(archive,row, receipt) };
    } catch (error) {
      if (error.code !== 'ARCHIVE_INTEGRITY') throw error;
      return { ...item, status:'unconfirmed', finishedAt:null, knownTurns:0, unknownTurns:null, tokens:null };
    }
  });
}

// Resolve the run ID from the displayed snapshot, never a freshly sorted index.
export function readRecent(archive, workspace = archive.workspacePin ?? 'quick', run) {
  if (!validID(run)) throw new ToolError('INVALID_ARGUMENT', '工单 ID 格式有误。');
  const [row] = query(archive, workspace, 1, run);
  if (!row) throw new ToolError('NOT_FOUND', '当前工作区找不到该 Quick 复核工单。');
  return replay(archive,row);
}

const labels = { reviewed:'已复核', disputed:'有分歧，未发布汇总', incomplete:'未完成', unconfirmed:'结果未确认' };
const localTime = new Intl.DateTimeFormat('sv-SE', { dateStyle:'short', timeStyle:'short' });

export function formatRecent(rows) {
  const lines = ['工单累计历史用量含补缺。查看本地记录新增 0 次模型调用，不产生新费用。'];
  if (!rows.length) return lines[0] + '\n当前工作区暂无 Quick 复核工单。';
  lines.push('工作区 ' + rows[0].workspace + '    最近的 Quick 复核工单（按最近活动排序）');
  for (const [index, row] of rows.entries()) {
    const time = row.finishedAt ? localTime.format(new Date(row.finishedAt)) : '时间未记录';
    const status = (row.historical ? '历史回执，已有更新 · ' : '') + (row.restart&&!row.historical?'未提交，可预览恢复':row.main?'主审未完成':row.partial ? '分审未完成' : labels[row.status]);
    lines.push(`${index + 1}  ${time}  ${status}  ${row.run}` + (row.summary ? '  「' + row.summary + '」' : ''));
    const known = row.tokens !== null && (row.knownTurns || row.unknownTurns === 0)
      ? `已知 ${row.knownTurns} 回合，共 ${row.tokens} Token（未命中输入 ${row.input - row.cached}，缓存输入 ${row.cached}，输出 ${row.output}）`
      : '用量无法核对';
    lines.push('   ' + known + (row.unknownTurns === null ? '，总回合数未确认' : `，用量未知 ${row.unknownTurns} 回合`));
  }
  return lines.join('\n');
}
