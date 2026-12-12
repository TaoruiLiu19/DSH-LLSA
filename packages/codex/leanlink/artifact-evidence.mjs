import { ArtifactFileError, withoutInlineComments } from './artifact-files.mjs';

const MAX_REFS = 12;
const MAX_HEADINGS = 4;
const MAX_ARTIFACT_BYTES = 1_048_576;
export const MAX_ARTIFACT_RANGE_BYTES = 16_384;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const invalid = message => new ArtifactFileError('INVALID_ARGUMENT', message);

function nonemptyText(value) {
  return typeof value === 'string' && value.isWellFormed() && Boolean(value.trim());
}

function readSelection(selection) {
  if (!selection || !nonemptyText(selection.ref) || !nonemptyText(selection.path) ||
      typeof selection.text !== 'string' || !selection.text.isWellFormed()) {
    throw invalid('Each artifact selection needs a reference, path and UTF-8 text');
  }
  const { text, sections, range, prior } = selection;
  if ((sections === undefined) === (range === undefined)) {
    throw invalid('Select sections or a byte range.');
  }
  if (sections !== undefined && (!Array.isArray(sections) || !sections.length || sections.length > MAX_HEADINGS ||
      Array.from(sections).some(heading => !nonemptyText(heading) || heading !== heading.trim() ||
      heading.length > 256 || /\p{Cc}/u.test(heading)) ||
      new Set(sections.map(heading => heading.normalize('NFC'))).size !== sections.length)) {
    throw invalid('Select distinct, exact Markdown heading titles');
  }
  if (Buffer.byteLength(text) > MAX_ARTIFACT_BYTES) throw invalid('Artifact evidence source exceeds 1 MiB');
  return Buffer.from(text);
}

function readPrior(prior, sections) {
  if (prior === undefined) return undefined;
  if (!prior || !nonemptyText(prior.ref)) throw invalid('Prior artifact evidence needs a reference');
  const { ref, text } = prior;
  if (typeof text === 'string' && text.isWellFormed()) {
    if (Buffer.byteLength(text) > MAX_ARTIFACT_BYTES) throw invalid('Prior artifact evidence exceeds 1 MiB');
    const data = Buffer.from(text);
    return { ref, data, ...(sections ? { matches: findSections(text, sections, data.length) } : {}) };
  }
  if (!(text instanceof Uint8Array)) throw invalid('Prior artifact evidence must contain valid UTF-8');
  if (text.byteLength > MAX_ARTIFACT_BYTES) throw invalid('Prior artifact evidence exceeds 1 MiB');
  const data = Buffer.from(text);
  let decoded;
  try {
    decoded = utf8.decode(data);
  } catch {
    throw invalid('Prior artifact evidence must contain valid UTF-8');
  }
  return { ref, data, ...(sections ? { matches: findSections(decoded, sections, data.length) } : {}) };
}

function setextCaption(line) {
  const title = line.trim();
  if (!title || /^(?: {4}| {0,3}\t)/u.test(line) || /^(?:[<>]|[-+*][ \t]|\d+[.)][ \t])/u.test(title)) return undefined;
  if (/^(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/u.test(title)) return undefined;
  return title;
}

function findSections(text, wanted, length) {
  const matches = new Map(wanted.map(heading => [heading.normalize('NFC'), { count: 0 }]));
  const open = [];
  let offset = 0;
  let fence;
  let inComment = false;
  let caption;
  function recordHeading(title, level, start) {
    while (open.length && open.at(-1).level >= level) open.pop().last = start;
    const match = matches.get(title.normalize('NFC'));
    if (!match) return;
    match.count++;
    if (match.count === 1) {
      match.range = { first: start, last: length, end: start, level };
      open.push(match.range);
    }
  }

  for (const [raw] of text.matchAll(/[^\r\n]*(?:\r\n|[\r\n]|$)/gu)) {
    const start = offset;
    offset += Buffer.byteLength(raw);
    const content = raw.replace(/[\r\n]+$/u, '');
    const line = start === 0 ? content.replace(/^\ufeff/u, '') : content;
    const marker = /^ {0,3}(\x60{3,}|~{3,})(.*)$/u.exec(line);
    if (fence) {
      if (marker?.[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      continue;
    }
    if (inComment) {
      if (line.includes('-->')) inComment = false;
      continue;
    }
    if (marker && (marker[1][0] === '~' || !marker[2].includes('\x60'))) {
      fence = marker[1];
      caption = undefined;
      continue;
    }
    if (/^ {0,3}<!--/u.test(line)) {
      inComment = !line.includes('-->');
      caption = undefined;
      continue;
    }
    const visible = withoutInlineComments(line);
    const atx = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/u.exec(visible);
    const underline = /^ {0,3}(=+|-+)[ \t]*$/u.exec(visible);
    if (atx) {
      const title = (atx[2] ?? '').replace(/(?:^|[ \t]+)#+[ \t]*$/u, '').trim();
      recordHeading(title, atx[1].length, start);
      caption = undefined;
    } else if (underline) {
      if (caption) recordHeading(caption.title, underline[1][0] === '=' ? 1 : 2, caption.start);
      caption = undefined;
    } else {
      const title = setextCaption(visible);
      caption = title ? { title, start } : undefined;
    }
  }
  return matches;
}

function isContinuation(data, offset) {
  return (data[offset] & 0xc0) === 0x80;
}

function rangeWindow(data, range) {
  const { start = 0, bytes } = range ?? {};
  if (!Number.isSafeInteger(start) || start < 0 || start > data.length || isContinuation(data, start)) {
    throw new ArtifactFileError('INVALID_CURSOR', 'Select the returned nextStart or another UTF-8 byte boundary');
  }
  if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX_ARTIFACT_RANGE_BYTES) {
    throw invalid(`Select between 1 and ${MAX_ARTIFACT_RANGE_BYTES} bytes per range`);
  }
  let last = Math.min(start + bytes, data.length);
  while (last < data.length && isContinuation(data, last)) last++;
  return { data, first: start, end: start, last };
}

function smallestNext(window) {
  let next = window.end + 1;
  while (next < window.last && isContinuation(window.data, next)) next++;
  return next - window.end;
}

function consumeWindow(window, budget) {
  let end = Math.min(window.last, window.end + budget);
  while (end > window.end && isContinuation(window.data, end)) end--;
  const used = end - window.end;
  window.end = end;
  return used;
}

// Share the available bytes, first among files and then among their requested sections.
// Short windows release unused quota, and a residual quota may finish whole UTF-8 code points.
function spreadBudget(rows, budget) {
  let active = rows.filter(row => row.needsBytes());
  let total = 0;
  while (budget && active.length) {
    const share = Math.floor(budget / active.length);
    let used = 0;
    for (const row of active) used += row.consume(share);
    budget -= used;
    total += used;
    active = active.filter(row => row.needsBytes());
    if (used || !budget || !active.length) continue;
    for (const row of active) {
      const next = row.minimum();
      if (next <= budget) {
        const taken = row.consume(next);
        budget -= taken;
        total += taken;
        used += taken;
      }
    }
    if (!used) break;
    active = active.filter(row => row.needsBytes());
  }
  return total;
}

function budgetRow(window) {
  return {
    needsBytes: () => window.end < window.last,
    minimum: () => smallestNext(window),
    consume: budget => consumeWindow(window, budget),
  };
}

function fileBudgetRow(windows) {
  const rows = windows.map(budgetRow);
  return {
    needsBytes: () => rows.some(row => row.needsBytes()),
    minimum: () => Math.min(...rows.filter(row => row.needsBytes()).map(row => row.minimum())),
    consume: budget => spreadBudget(rows, budget),
  };
}

function describeSection(heading, match) {
  if (!match.count) return { heading, status: 'missing' };
  if (match.count > 1) return { heading, status: 'ambiguous' };
  const { data, first, end, last } = match.range;
  if (match.priorRef !== undefined) {
    return { heading, status: 'unchanged', priorRef: match.priorRef, start: first, end: last };
  }
  return {
    heading,
    status: end === last ? 'complete' : 'partial',
    ...(end === first && last > first ? { minBytes: smallestNext(match.range) } : {}),
    ...(end > first ? { text: data.toString('utf8', first, end) } : {}),
    start: first,
    end,
  };
}

function describeRange({ data, first, end, last }) {
  return { status: end === last ? 'complete' : 'partial', start: first, end, totalBytes: data.length,
    nextStart: end === data.length ? null : end,
    ...(end === first && last > first ? { minBytes: smallestNext({ data, end, last }) } : {}),
    ...(end > first ? { text: data.toString('utf8', first, end) } : {}) };
}

export function buildArtifactEvidence(selections, maxBytes) {
  if (!Array.isArray(selections) || !selections.length || selections.length > MAX_REFS ||
      !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_ARTIFACT_BYTES) {
    throw invalid('Select one to twelve artifacts with a positive byte budget of up to 1 MiB');
  }
  const seen = new Set();
  const files = Array.from(selections, selection => {
    const data = readSelection(selection);
    const { ref, path, sections, text } = selection;
    if (seen.has(ref)) throw invalid('Select each artifact reference once');
    seen.add(ref);
    if (selection.range !== undefined) {
      const range = rangeWindow(data, selection.range);
      if (selection.prior?.readRanges?.some(({ start, end }) => start <= range.first && end >= range.last) &&
          range.last > range.first) {
        const prior = readPrior(selection.prior);
        const old = prior.data;
        if (range.last <= old.length && !isContinuation(old, range.first) &&
            !isContinuation(old, range.last) &&
            data.subarray(range.first, range.last).equals(old.subarray(range.first, range.last))) {
          range.end = range.last;
          range.priorRef = prior.ref;
        }
      }
      return { ref, path, range, windows: [range] };
    }
    const matches = findSections(text, sections, data.length);
    const prior = readPrior(selection.prior, sections);
    const windows = [];
    for (const [heading, match] of matches) {
      if (match.count !== 1) continue;
      const { range } = match;
      const old = prior?.matches.get(heading);
      if (old?.count === 1 &&
          data.subarray(range.first, range.last).equals(prior.data.subarray(old.range.first, old.range.last))) {
        match.priorRef = prior.ref;
      } else {
        range.data = data;
        windows.push(range);
      }
    }
    return { ref, path, sections, matches, windows };
  });
  const evidenceBytes = spreadBudget(files.map(file => fileBudgetRow(file.windows)), maxBytes);
  return {
    items: files.map(({ ref, path, range, sections, matches }) => ({
      ref,
      path,
      ...(range ? { range: range.priorRef ? {
        status: 'unchanged', priorRef: range.priorRef, start: range.first, end: range.last,
        totalBytes: range.data.length, nextStart: range.last === range.data.length ? null : range.last,
      } : describeRange(range) } : {
        sections: sections.map(heading => describeSection(heading, matches.get(heading.normalize('NFC')))),
      }),
    })),
    evidenceBytes,
    maxBytes,
  };
}
