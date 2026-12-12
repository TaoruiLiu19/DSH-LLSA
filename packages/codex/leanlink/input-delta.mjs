import { hasVisibleText, MAX_TEXT_BYTES, ToolError } from './store.mjs';

// Resolve all anchors against the verified snapshot. A replacement cannot
// introduce or remove a match for another patch in this request.
export function applyInputDelta(text, patches) {
  if (!Array.isArray(patches) || patches.length < 1 || patches.length > 12) {
    throw new ToolError('INVALID_ARGUMENT', 'Supply between 1 and 12 input patches');
  }
  let bytes = Buffer.byteLength(text);
  const ranges = Array.from(patches, (patch, index) => {
    const { before, after } = patch ?? {};
    const details = { patch: index };
    if (typeof before !== 'string' || !before.length || !before.isWellFormed() ||
        typeof after !== 'string' || !after.isWellFormed() || Object.keys(patch).length !== 2) {
      throw new ToolError('INVALID_ARGUMENT', 'Use a nonempty before and a string after', details);
    }
    if (before === after) throw new ToolError('INPUT_PATCH_NOOP', 'The replacement must change the input', details);
    const start = text.indexOf(before);
    if (start < 0) throw new ToolError('INPUT_PATCH_NOT_FOUND', 'No exact match in the original input', details);
    if (text.indexOf(before, start + 1) >= 0) {
      throw new ToolError('INPUT_PATCH_AMBIGUOUS', 'The original input contains multiple matches', details);
    }
    bytes += Buffer.byteLength(after) - Buffer.byteLength(before);
    return { start, end: start + before.length, after, index };
  }).sort((a, b) => a.start - b.start);

  const parts = [];
  let cursor = 0;
  for (const { start, end, after, index } of ranges) {
    if (start < cursor) throw new ToolError('INPUT_PATCH_OVERLAP', 'Input patches overlap', { patch: index });
    parts.push(text.slice(cursor, start), after);
    cursor = end;
  }
  if (bytes > MAX_TEXT_BYTES) throw new ToolError('INVALID_ARGUMENT', 'Revised input exceeds 1 MiB');
  parts.push(text.slice(cursor));
  const result = parts.join('');
  if (result === text) throw new ToolError('INPUT_PATCH_NOOP', 'The patches leave the input unchanged');
  if (!hasVisibleText(result)) throw new ToolError('INVALID_ARGUMENT', 'Revised input must contain visible text');
  return result;
}
