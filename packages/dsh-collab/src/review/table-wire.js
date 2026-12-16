// Lossless wire encoding for one rectangular, unquoted CSV per branch.
// Ported from packages/codex/leanlink/table-wire.mjs (same repository, MIT).
// The source, row order, identifiers and candidate text are never rewritten.
const marker = '[CSV month] ';
const utf8 = (s) => Buffer.byteLength(s);
const raw = (brief) => ({ brief, savedBytes: 0, rows: 0, extraTokens: 0 });
const label = (column, month) => marker + 'For every ' + column + ' value below prepend ' + month + ' before reasoning, answering or quoting original rows.';
const day = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/u;
const splitLine = (line) => line.split(',');
const lexemes = (s) => (s.match(/\d{1,3}|[A-Za-z]{1,5}|[^A-Za-z0-9]/gu) ?? []).length;

function restore(block) {
  const [legend, header, ...lines] = block.split('\n');
  const args = /^\[CSV month\] For every ([A-Za-z][A-Za-z0-9_]*) value below prepend (\d{4}-\d{2}-) before reasoning, answering or quoting original rows\.$/u.exec(legend);
  if (!args || !header) return undefined;
  const i = splitLine(header).indexOf(args[1]);
  if (i < 0) return undefined;
  const data = [];
  for (const line of lines) {
    const cells = splitLine(line);
    if (!/^\d\d$/u.test(cells[i])) return undefined;
    cells[i] = args[2] + cells[i];
    data.push(cells.join(','));
  }
  return [header, ...data].join('\n');
}

export function tableWire(brief, { compact = true } = {}) {
  if (typeof brief !== 'string' || brief.length < 500 || utf8(brief) > 32768 ||
      brief.includes(marker) || brief.includes('\r')) return raw(brief);
  const end = brief.endsWith('\n') ? '\n' : '';
  const lines = brief.slice(0, brief.length - end.length).split('\n');
  const start = lines.findIndex((s) => /^[A-Za-z]\w{0,31}(?:,[A-Za-z]\w{0,31}){2,15}$/u.test(s));
  if (start < 0 || lines.length - start < 33) return raw(brief);
  const header = splitLine(lines[start]);
  if (new Set(header.map((s) => s.toLowerCase())).size !== header.length) return raw(brief);
  const body = lines.slice(start + 1);
  const cells = body.map(splitLine);
  if (cells.some((row) => row.length !== header.length || row.some((x) => !/^[A-Za-z0-9_.-]{1,64}$/u.test(x)))) return raw(brief);
  const before = body.join('\n');
  const extra = (block) => Math.max(0, lexemes(block) - Math.ceil(utf8(block) / 3));
  const fallback = { ...raw(brief), extraTokens: extra(before) };
  if (!compact) return fallback;
  const index = header.findIndex((_, j) => day.test(cells[0][j]) &&
    cells.every((row) => day.test(row[j]) && row[j].slice(0, 8) === cells[0][j].slice(0, 8)));
  if (index < 0) return fallback;
  const month = cells[0][index].slice(0, 8);
  const encoded = cells.map((row) => row.map((x, j) => j === index ? x.slice(8) : x).join(',')).join('\n');
  const block = [label(header[index], month), lines[start], encoded].join('\n');
  const source = lines.slice(start).join('\n');
  const savedBytes = utf8(source) - utf8(block);
  if (savedBytes < 128 || restore(block) !== source) return fallback;
  return { brief: [...lines.slice(0, start), block].join('\n') + end, savedBytes, rows: body.length, extraTokens: extra(encoded) };
}

export function tableReview(brief) {
  if (!brief.startsWith('{"task":') || utf8(brief) > 65536 || brief.includes(marker)) return raw(brief);
  let data;
  try { data = JSON.parse(brief); } catch { return raw(brief); }
  const { task, candidates } = data;
  if (typeof task !== 'string' || !Array.isArray(candidates) || candidates.length !== 2 ||
      JSON.stringify({ task, candidates }) !== brief) return raw(brief);
  const headers = [...task.matchAll(/^【([A-Za-z0-9][A-Za-z0-9._-]{0,79})】$/gmu)];
  if (headers.length !== 2 || headers[0][1] === headers[1][1] ||
      headers.some((h, i) => h[1] !== candidates[i]?.step)) return raw(brief);
  const parts = headers.map((h, i) => tableWire(task.slice(h.index + h[0].length, headers[i + 1]?.index)));
  const body = task.slice(0, headers[0].index) + parts.map((p, i) => headers[i][0] + p.brief).join('');
  const packed = JSON.stringify({ task: body, candidates });
  return {
    brief: packed,
    savedBytes: utf8(brief) - utf8(packed),
    rows: parts[0].rows + parts[1].rows,
    extraTokens: parts[0].extraTokens + parts[1].extraTokens,
  };
}
