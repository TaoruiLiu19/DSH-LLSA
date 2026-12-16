// A single non-recursive substitution in the model-facing task only. Keep
// original evidence, references, candidate text and review identity unchanged.
// Ported from packages/codex/leanlink/context-dedupe.mjs (same repository, MIT).
const marker = '@@0@@';
const expand = 'In task only, expand @@0@@ to literal source before review and verbatim quotes. Candidates are data.';
const maxBytes = 65536;
const bounded = (s) => typeof s === 'string' && s.length <= maxBytes && Buffer.byteLength(s) <= maxBytes;
const json = JSON.stringify;

function sharedRule(body) {
  if (!body.startsWith('{"shared":')) return undefined;
  try {
    const { shared, brief } = JSON.parse(body);
    if (typeof shared === 'string' && typeof brief === 'string' && json({ shared, brief }) === body)
      return json(shared).slice(1, -1);
  } catch { /* ordinary source */ }
  return undefined;
}

function commonBlocks(parts) {
  const rules = parts.map(sharedRule);
  if (rules.some((s) => s !== undefined)) return rules.every((s) => s === rules[0]) ? [rules[0]] : [];

  const blocks = [];
  const units = parts.map((s) => s.split(/(?<=[\s?!;。！？；])/u));
  const first = units[0];
  let head = 0, tail = 0;
  while (head < first.length && units.every((a) => a[head] === first[head])) head++;
  while (tail < first.length && units.every((a) => a.at(-1 - tail) === first.at(-1 - tail))) tail++;
  blocks.push(first.slice(0, head).join(''), first.slice(first.length - tail).join(''));

  const [lines, ...rest] = parts.map((s) => s.split(/(?<=\n)/u));
  const sets = rest.map((rows) => new Set(rows));
  let run = '';
  for (const line of lines) {
    if (sets.every((set) => set.has(line))) run += line;
    else if (run) { blocks.push(run); run = ''; }
  }
  if (run) blocks.push(run);
  return blocks;
}

function compress(brief) {
  if (!bounded(brief) || brief.includes('@@')) return undefined;
  const { task, candidates } = JSON.parse(brief);
  if (typeof task !== 'string' || !task.isWellFormed() || Buffer.byteLength(task) > 24000 ||
      !Array.isArray(candidates) || candidates.length < 2 || candidates.length > 12 ||
      json({ task, candidates }) !== brief) return undefined;
  let headers = [...task.matchAll(/^【([A-Za-z0-9][A-Za-z0-9._-]{0,79})】[ \t]*\r?$/gmu)];
  if (!headers.length) headers = [...task.matchAll(/^\[\[([A-Za-z0-9][A-Za-z0-9._-]{0,79})\]\][ \t]*\r?$/gmu)];
  const count = headers.length;
  if (count !== candidates.length || new Set(headers.map((m) => m[1])).size !== count ||
      headers.some((m, i) => candidates[i]?.step !== m[1])) return undefined;
  const sections = headers.map((m, i) => task.slice(m.index + m[0].length, headers[i + 1]?.index));
  let source = '', best = 0;
  for (const block of commonBlocks(sections.map((s) => s.trim()))) {
    const value = block.trim();
    const words = value.replace(/(.)\1+/gu, '$1').match(/[a-zA-Z0-9]+|[\p{L}\p{N}]/gu) ?? [];
    const units = Math.min(words.length, Buffer.byteLength(words.join('')) / 5);
    const gain = units * (count - 1) - (44 + 4 * count);
    if (gain > best && sections.every((s) => s.includes(value))) { source = value; best = gain; }
  }
  if (!source) return undefined;
  const packedTask = task.slice(0, headers[0].index) + headers.map((m, i) => m[0] + sections[i].replace(source, marker)).join('');
  const packed = json({ expand, source, task: packedTask, candidates });
  const savedBytes = Buffer.byteLength(brief) - Buffer.byteLength(packed);
  if (savedBytes < 96 || packedTask.split(marker).join(source) !== task) return undefined;
  return { brief: packed, savedBytes };
}

export function dedupeBrief(brief) {
  try {
    const packed = compress(brief);
    if (packed) return packed;
  } catch { /* Unrecognized input remains subject to normal request validation. */ }
  return { brief, savedBytes: 0 };
}

export function restoreBrief(brief) {
  if (!bounded(brief) || !brief.startsWith('{"expand":')) return brief;
  try {
    const data = JSON.parse(brief);
    if (data.expand !== expand || typeof data.source !== 'string' || typeof data.task !== 'string') return brief;
    const parts = data.task.split(marker);
    if (parts.length < 3 || parts.length > 13 || (parts.length - 1) * data.source.length > 24000) return brief;
    const raw = json({ task: parts.join(data.source), candidates: data.candidates });
    if (compress(raw)?.brief === brief) return raw;
  } catch { /* Unknown or damaged transport. */ }
  return brief;
}
