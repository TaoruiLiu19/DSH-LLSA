import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, renameSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { isAbsolute, join, parse, resolve, sep } from 'node:path';

const MAX_BYTES = 1_048_576;
const MAX_ISSUES = 24;
export const MAX_ARTIFACT_REPAIRS = 3;
export const MAX_REPAIR_CRITERIA = 12;
export const MAX_CRITERION_DESCRIPTION = 160;
const STEP = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/u;
const DIGEST = /^[a-f0-9]{64}$/u;
const UNSAFE_CHARACTER = /[<>:"|?*\p{Cc}]/u;
const DEVICE_NAME = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])$/iu;
const utf8 = new TextDecoder('utf-8', { fatal: true });

export class ArtifactFileError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

function fail(code, message, details) {
  throw new ArtifactFileError(code, message, details);
}

function artifactPath(value) {
  if (typeof value !== 'string' || !value.length || !value.isWellFormed() || Buffer.byteLength(value) > 1024) {
    fail('INVALID_ARGUMENT', 'Use a nonempty workspace-relative artifact path');
  }
  const path = value.replaceAll('\\', '/');
  for (const part of path.split('/')) {
    if (!part || part === '.' || part === '..' || /[. ]$/u.test(part) || UNSAFE_CHARACTER.test(part) ||
        DEVICE_NAME.test(part.split('.')[0].trimEnd()) || Buffer.byteLength(part) > 255) {
      fail('INVALID_ARGUMENT', 'Artifact path contains an unsafe component');
    }
  }
  return path;
}

function object(value, keys, label) {
  if (!value || typeof value !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
      Reflect.ownKeys(value).some(key => !keys.includes(key))) {
    fail('INVALID_ARGUMENT', 'Invalid ' + label);
  }
  return value;
}

function exactString(value, label) {
  if (typeof value !== 'string' || !value.length || value.length > 256 || !value.isWellFormed() ||
      /\p{Cc}/u.test(value)) {
    fail('INVALID_ARGUMENT', 'Invalid ' + label);
  }
  return value;
}

function headingName(value) {
  return exactString(exactString(value, 'heading').trim().replace(/^#{1,6}[ \t]+/u, ''), 'heading').normalize('NFC');
}

function count(value, label, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum || value > MAX_BYTES) {
    fail('INVALID_ARGUMENT', 'Invalid ' + label);
  }
  return value;
}

function uniqueList(values, normalize, label, maximum = 32) {
  if (!Array.isArray(values) || !values.length || values.length > maximum) {
    fail('INVALID_ARGUMENT', 'Invalid ' + label);
  }
  const normalized = Array.from(values, normalize);
  const seen = new Set(normalized.map(value => typeof value === 'string' ? value : value.heading));
  if (seen.size !== normalized.length) fail('INVALID_ARGUMENT', 'Duplicate ' + label);
  return normalized;
}

function normalizedChecks(value) {
  const keys = ['headings', 'markdownLists', 'uniqueHttpsLinks', 'relativeLinks', 'jsonRequiredKeys'];
  const checks = object(value, keys, 'artifact checks');
  const result = {};
  if (Object.hasOwn(checks, 'headings')) result.headings = uniqueList(checks.headings, headingName, 'headings');
  if (Object.hasOwn(checks, 'markdownLists')) {
    result.markdownLists = uniqueList(checks.markdownLists, raw => {
      const list = object(raw, ['heading', 'count', 'maxDefinitionCharacters'], 'Markdown list rule');
      return {
        heading: headingName(list.heading),
        count: count(list.count, 'Markdown list count'),
        ...(Object.hasOwn(list, 'maxDefinitionCharacters')
          ? { maxDefinitionCharacters: count(list.maxDefinitionCharacters, 'definition limit', 1) }
          : {}),
      };
    }, 'Markdown list headings');
  }
  if (Object.hasOwn(checks, 'uniqueHttpsLinks')) {
    const links = object(checks.uniqueHttpsLinks, ['heading', 'count'], 'HTTPS links rule');
    result.uniqueHttpsLinks = { heading: headingName(links.heading), count: count(links.count, 'HTTPS link count') };
  }
  if (Object.hasOwn(checks, 'relativeLinks')) {
    result.relativeLinks = uniqueList(checks.relativeLinks, artifactPath, 'relative links');
  }
  if (Object.hasOwn(checks, 'jsonRequiredKeys')) {
    result.jsonRequiredKeys = uniqueList(checks.jsonRequiredKeys, key => exactString(key, 'JSON key'), 'JSON keys');
  }
  return result;
}

function normalizedRepair(value) {
  const { limit, criteria } = object(value, ['limit', 'criteria'], 'artifact repair policy');
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > MAX_ARTIFACT_REPAIRS ||
      !Array.isArray(criteria) || criteria.length > MAX_REPAIR_CRITERIA) {
    fail('INVALID_ARGUMENT', 'Invalid artifact repair limit or criteria');
  }
  const seen = new Set();
  const declared = Array.from(criteria, raw => {
    const { id, description, requiresEvidence } = object(raw, ['id', 'description', 'requiresEvidence'], 'artifact repair criterion');
    if (typeof id !== 'string' || STEP.exec(id)?.[0] !== id || seen.has(id) || typeof description !== 'string' ||
        !description.isWellFormed() || !description.trim() || /\p{Cc}/u.test(description) ||
        Array.from(description).length > MAX_CRITERION_DESCRIPTION ||
        (Object.hasOwn(raw, 'requiresEvidence') && typeof requiresEvidence !== 'boolean')) {
      fail('INVALID_ARGUMENT', 'Artifact repair criteria need distinct IDs and short descriptions');
    }
    seen.add(id);
    return { id, description: description.trim(), ...(requiresEvidence ? { requiresEvidence } : {}) };
  });
  return { limit, criteria: declared };
}

export function validateArtifactOutputs(outputs) {
  if (!Array.isArray(outputs) || !outputs.length || outputs.length > 12) {
    fail('INVALID_ARGUMENT', 'Declare between one and twelve artifact outputs');
  }
  const steps = new Set();
  const paths = new Set();
  return Array.from(outputs, raw => {
    const { step, path, checks, repair } = object(raw, ['step', 'path', 'checks', 'repair'], 'artifact output');
    if (typeof step !== 'string' || !STEP.test(step)) fail('INVALID_ARGUMENT', 'Invalid artifact step');
    const normalizedPath = artifactPath(path);
    const pathKey = normalizedPath.normalize('NFC').toLowerCase();
    const stepKey = step.toLowerCase();
    if (steps.has(stepKey) || paths.has(pathKey)) {
      fail('INVALID_ARGUMENT', 'Artifact outputs need distinct steps and paths');
    }
    if ([...paths].some(prior => pathKey.startsWith(prior + '/') || prior.startsWith(pathKey + '/'))) {
      fail('INVALID_ARGUMENT', 'One artifact path cannot be a directory for another output');
    }
    steps.add(stepKey);
    paths.add(pathKey);
    return { step, path: normalizedPath, ...(Object.hasOwn(raw, 'checks') ? { checks: normalizedChecks(checks) } : {}),
      ...(Object.hasOwn(raw, 'repair') ? { repair: normalizedRepair(repair) } : {}) };
  });
}

function bytesAndText(body) {
  if (typeof body !== 'string' && !(body instanceof Uint8Array)) {
    fail('INVALID_ARGUMENT', 'Artifact must contain UTF-8 text');
  }
  const length = typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength;
  if (length > MAX_BYTES) fail('ARTIFACT_LIMIT', 'Artifact exceeds the 1 MiB byte limit');
  if (typeof body === 'string' && !body.isWellFormed()) {
    fail('INVALID_ARGUMENT', 'Artifact must contain valid UTF-8 text');
  }
  const bytes = Buffer.from(body);
  let text;
  try {
    text = utf8.decode(bytes);
  } catch {
    fail('INVALID_ARGUMENT', 'Artifact must contain valid UTF-8 text');
  }
  if (!text.trim() || text.includes('\0')) fail('INVALID_ARGUMENT', 'Artifact text must be nonempty and contain no NUL');
  return { bytes, text };
}

export function withoutInlineComments(line) {
  return line.includes('<!--') ? stripInlineMarkup(line, false) : line;
}

function isSetextCaption(line) {
  return Boolean(line.trim()) &&
    !/^ {0,3}(?:<|>|(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$))/u.test(line) &&
    !/^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,}|=+[ \t]*)$/u.test(line);
}

function markdownOutline(text) {
  const lines = text.split(/\r\n?|\n/u);
  const headings = [];
  const visible = [];
  let fence;
  let comment = false;
  let caption;
  for (const [index, raw] of lines.entries()) {
    const previousCaption = caption;
    caption = undefined;
    const marker = /^ {0,3}(\x60{3,}|~{3,})(.*)$/u.exec(raw);
    if (fence) {
      if (marker?.[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      visible.push('');
      continue;
    }
    if (comment || /^ {0,3}<!--/u.test(raw)) {
      comment = !raw.includes('-->');
      visible.push('');
      continue;
    }
    if (marker && (marker[1][0] === '~' || !marker[2].includes('\x60'))) {
      fence = marker[1];
      visible.push('');
      continue;
    }
    if (/^(?: {4}| {0,3}\t)/u.test(raw)) {
      visible.push('');
      continue;
    }

    const line = withoutInlineComments(raw);
    visible.push(line);
    const atx = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/u.exec(line);
    if (atx) {
      const heading = (atx[2] ?? '').replace(/(?:^|[ \t]+)#+[ \t]*$/u, '').trim().normalize('NFC');
      headings.push({ heading, level: atx[1].length, line: index, bodyLine: index + 1 });
      continue;
    }
    const setext = /^ {0,3}(=+|-+)[ \t]*$/u.exec(line);
    if (setext && previousCaption !== undefined) {
      headings.push({ heading: previousCaption, level: setext[1][0] === '=' ? 1 : 2, line: index - 1, bodyLine: index + 1 });
      continue;
    }
    if (isSetextCaption(line)) caption = line.trim().normalize('NFC');
  }
  return { visible, headings };
}

function escaped(text, index) {
  let start = index;
  while (start > 0 && text[start - 1] === '\\') start--;
  return (index - start) % 2 === 1;
}

// Whichever opens first shields the other syntax. Index possible closers once,
// so unmatched delimiters never require rescanning the remainder of the text.
function stripInlineMarkup(text, hideCode) {
  const delimiters = [...text.matchAll(/\x60+|<!--|-->/gu)];
  if (delimiters.length < 2) return text;
  const nextByLength = new Map();
  const closing = [];
  let commentEnd;
  for (let index = delimiters.length - 1; index >= 0; index--) {
    const token = delimiters[index];
    if (token[0] === '-->') commentEnd = index;
    else if (token[0] === '<!--') {
      if (!escaped(text, token.index)) closing[index] = commentEnd;
    } else {
      // Only the first backtick of an opening run can be escaped. Backslashes
      // inside a code span are literal, including just before its closing run.
      const length = token[0].length;
      closing[index] = nextByLength.get(length - Number(escaped(text, token.index)));
      nextByLength.set(length, index);
    }
  }
  const pieces = [];
  let start = 0;
  for (let index = 0; index < delimiters.length; index++) {
    if (closing[index] === undefined) continue;
    const open = delimiters[index];
    index = closing[index];
    if (!hideCode && open[0] !== '<!--') continue;
    pieces.push(text.slice(start, open.index), ' ');
    start = delimiters[index].index + delimiters[index][0].length;
  }
  pieces.push(text.slice(start));
  return pieces.join('');
}

function linkTargets(lines) {
  const targets = [];
  const paragraph = [];
  const link = /\[(?<label>[^[\]\n]+)\]\((?<target><[^<>\n]+>|(?:[^()\s<>[\]]|\([^()\s<>[\]]*\))+)(?:[ \t]+["'][^"'\n]*["'])?\)/gu;
  function flush() {
    if (!paragraph.length) return;
    const source = paragraph.join('\n');
    paragraph.length = 0;
    if (!source.includes('](')) return;
    const text = stripInlineMarkup(source, true);
    for (const match of text.matchAll(link)) {
      const start = match.index;
      if (escaped(text, start) || escaped(text, start + 1 + match.groups.label.length) ||
          escaped(text, start + match[0].length - 1) ||
          (text[start - 1] === '!' && !escaped(text, start - 1))) continue;
      targets.push(match.groups.target.replace(/^<|>$/gu, ''));
    }
  }
  // Inline spans can cross a soft break but cannot bridge separate blocks.
  // The outline already replaced fenced code and block comments with blank lines.
  for (const line of lines) {
    if (!line.trim()) { flush(); continue; }
    const standalone = /^ {0,3}#{1,6}(?:[ \t]|$)/u.test(line) ||
      /^ {0,3}(?:=+[ \t]*|(?:-[ \t]*)+|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/u.test(line);
    const startsQuote = /^ {0,3}>/u.test(line) && !/^ {0,3}>/u.test(paragraph.at(-1) ?? '');
    if (standalone || startsQuote || /^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+/u.test(line)) flush();
    paragraph.push(line);
    if (standalone) flush();
  }
  flush();
  return targets;
}

function httpsTargets(targets) {
  const unique = new Set();
  for (const target of targets) {
    if (!/^https:\/\//iu.test(target)) continue;
    try {
      const url = new URL(target);
      if (url.hostname && !url.username && !url.password) {
        url.hash = '';
        unique.add(url.href);
      }
    } catch {
      // A malformed link does not satisfy the structure check.
    }
  }
  return unique;
}

function relativeTargets(targets) {
  const unique = new Set();
  for (const value of targets) {
    try {
      const target = decodeURIComponent(value.split(/[?#]/u, 1)[0]).replace(/^\.\/+/u, '');
      unique.add(artifactPath(target));
    } catch {
      // External and malformed links are outside this rule.
    }
  }
  return unique;
}

function markdownIssues(text, checks, issue) {
  const { visible, headings } = markdownOutline(text);
  const required = new Set([
    ...(checks.headings ?? []),
    ...(checks.markdownLists ?? []).map(rule => rule.heading),
    ...(checks.uniqueHttpsLinks ? [checks.uniqueHttpsLinks.heading] : []),
  ]);
  const sections = new Map();
  for (const heading of required) {
    const matches = headings.filter(row => row.heading === heading);
    if (!matches.length) issue('missing_heading', { heading });
    else if (matches.length > 1) issue('duplicate_heading', { heading });
    else {
      const start = matches[0];
      const end = headings.find(row => row.line > start.line && row.level <= start.level)?.line;
      sections.set(heading, visible.slice(start.bodyLine, end));
    }
  }
  for (const { heading, count, maxDefinitionCharacters } of checks.markdownLists ?? []) {
    const lines = sections.get(heading);
    if (!lines) continue;
    const entries = lines.filter(line => /^ {0,3}(?:[-*+]|\d+[.)])[ \t]+/u.test(line));
    if (entries.length !== count) issue('list_count', { heading, expected: count, actual: entries.length });
    const terms = new Set();
    for (const [index, line] of entries.entries()) {
      const match = /^ {0,3}- \*\*([^*]+)\*\*：(.+)$/u.exec(line);
      if (!match?.[1].trim() || !match[2].trim()) {
        issue('list_item_format', { heading, item: index + 1 });
        continue;
      }
      const term = match[1].trim().normalize('NFC').toLowerCase();
      if (terms.has(term)) issue('duplicate_list_term', { heading, item: index + 1 });
      terms.add(term);
      const actual = [...match[2].replace(/\s/gu, '')].length;
      if (maxDefinitionCharacters !== undefined && actual > maxDefinitionCharacters) {
        issue('definition_too_long', { heading, item: index + 1, expected: maxDefinitionCharacters, actual });
      }
    }
  }
  if (checks.uniqueHttpsLinks) {
    const { heading, count } = checks.uniqueHttpsLinks;
    const lines = sections.get(heading);
    if (lines) {
      const actual = httpsTargets(linkTargets(lines)).size;
      if (actual !== count) issue('https_link_count', { heading, expected: count, actual });
    }
  }
  if (checks.relativeLinks) {
    const targets = relativeTargets(linkTargets(visible));
    for (const target of checks.relativeLinks) {
      if (!targets.has(target)) issue('missing_relative_link', { target });
    }
  }
}

export function checkArtifactText(output, body) {
  const issues = [];
  let omitted = 0;
  function issue(code, details = {}) {
    if (issues.length < MAX_ISSUES) issues.push({ path: output.path, code, ...details });
    else omitted++;
  }
  let text;
  try {
    ({ text } = bytesAndText(body));
  } catch (error) {
    if (!(error instanceof ArtifactFileError)) throw error;
    issue(error.code === 'ARTIFACT_LIMIT' ? 'artifact_too_large' : 'invalid_text', { message: error.message });
    return issues;
  }
  const checks = output.checks ?? {};
  if (checks.headings || checks.markdownLists || checks.uniqueHttpsLinks || checks.relativeLinks) {
    markdownIssues(text, checks, issue);
  }
  if (checks.jsonRequiredKeys) {
    let value;
    try { value = JSON.parse(text); } catch { /* diagnosed below */ }
    if (!value || typeof value !== 'object' || Array.isArray(value)) issue('invalid_json_object');
    else {
      for (const key of checks.jsonRequiredKeys) {
        if (!Object.hasOwn(value, key)) issue('missing_json_key', { key });
      }
    }
  }
  if (omitted) issues.push({ path: output.path, code: 'additional_issues', count: omitted });
  return issues;
}

function identity(left, right) {
  return Boolean(left && right && left.dev === right.dev && left.ino === right.ino);
}

function sameFile(left, right) {
  return identity(left, right) && left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

const inspect = path => lstatSync(path, { bigint: true, throwIfNoEntry: false });

function requireDirectory(info) {
  if (!info?.isDirectory() || info.isSymbolicLink()) {
    fail('ARTIFACT_PATH_UNSAFE', 'Artifact directories must exist and cannot be symbolic links');
  }
}

function rootDirectories(root) {
  if (typeof root !== 'string' || !isAbsolute(root) || /^[\\/]{2}[?.][\\/]/u.test(root)) {
    fail('ARTIFACT_SCOPE_REQUIRED', 'Configure an absolute artifact workspace directory');
  }
  const absolute = resolve(root);
  const anchor = parse(absolute).root;
  const parts = absolute.slice(anchor.length).split(sep).filter(Boolean);
  let directory = anchor;
  const directories = [{ path: directory, info: inspect(directory) }];
  requireDirectory(directories[0].info);
  for (const part of parts) {
    directory = join(directory, part);
    const info = inspect(directory);
    requireDirectory(info);
    directories.push({ path: directory, info });
  }
  return directories;
}

function locate(root, artifact, create = false) {
  const directories = rootDirectories(root);
  const components = artifact.split('/');
  const leaf = components.pop();
  let directory = directories.at(-1).path;
  for (const part of components) {
    const next = join(directory, part);
    let info = inspect(next);
    if (!info && create) {
      if (!sameDirectories(directories)) fail('ARTIFACT_CONFLICT', 'Artifact directory changed while preparing the output');
      try { mkdirSync(next); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      info = inspect(next);
    }
    if (!info) return { directories, target: null, info: undefined };
    requireDirectory(info);
    directories.push({ path: next, info });
    directory = next;
  }
  const target = join(directory, leaf);
  const info = inspect(target);
  if (info && (!info.isFile() || info.isSymbolicLink() || info.nlink > 1n)) {
    fail('ARTIFACT_PATH_UNSAFE', 'Artifact must be a regular file without links');
  }
  return { directories, target, info };
}

function sameDirectories(directories) {
  return directories.every(({ path, info }) => {
    const current = inspect(path);
    return current?.isDirectory() && !current.isSymbolicLink() && identity(info, current);
  });
}

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function liveFingerprint(location) {
  if (!location.info) return null;
  if (location.info.size > MAX_BYTES) fail('ARTIFACT_LIMIT', 'Existing artifact exceeds the 1 MiB byte limit');
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const descriptor = openSync(location.target, flags);
  try {
    const before = fstatSync(descriptor, { bigint: true });
    if (!before.isFile() || before.nlink > 1n || !sameFile(location.info, before)) {
      fail('ARTIFACT_CONFLICT', 'Artifact changed while reading its fingerprint');
    }
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let used = 0;
    while (used < bytes.length) {
      const length = readSync(descriptor, bytes, used, bytes.length - used);
      if (!length) break;
      used += length;
    }
    if (used !== Number(before.size) || !sameFile(before, fstatSync(descriptor, { bigint: true })) ||
        !sameDirectories(location.directories) || !sameFile(before, inspect(location.target))) {
      fail('ARTIFACT_CONFLICT', 'Artifact changed while reading its fingerprint');
    }
    return hash(bytes.subarray(0, used));
  } finally {
    closeSync(descriptor);
  }
}

function withArtifactIO(operation) {
  try {
    return operation();
  } catch (error) {
    if (error instanceof ArtifactFileError) throw error;
    if (['ELOOP', 'ENOTDIR'].includes(error.code)) fail('ARTIFACT_PATH_UNSAFE', 'Artifact path is unsafe');
    fail('ARTIFACT_IO', 'Unable to access the artifact workspace', { systemCode: error.code });
  }
}

export function artifactFingerprint(root, path) {
  const pathKey = artifactPath(path);
  return withArtifactIO(() => liveFingerprint(locate(root, pathKey)));
}

export function publishArtifact(root, path, body, priorSha256) {
  const pathKey = artifactPath(path);
  if (priorSha256 !== null && (typeof priorSha256 !== 'string' || !DIGEST.test(priorSha256))) {
    fail('INVALID_ARGUMENT', 'Prior artifact SHA-256 must be a lowercase digest or null');
  }
  const { bytes } = bytesAndText(body);
  const receipt = { path: pathKey, bytes: bytes.length, sha256: hash(bytes) };
  return withArtifactIO(() => {
    const original = locate(root, pathKey);
    const originalDigest = liveFingerprint(original);
    if (originalDigest === receipt.sha256) return receipt;
    if (originalDigest !== priorSha256) fail('ARTIFACT_CONFLICT', 'Artifact changed since it was assigned');
    const location = original.target ? original : locate(root, pathKey, true);
    const stagingPath = join(location.directories.at(-1).path, '.leanlink-' + randomBytes(16).toString('hex') + '.tmp');
    let staged;
    let stagedInfo;
    try {
      if (!sameDirectories(location.directories)) fail('ARTIFACT_CONFLICT', 'Artifact directory changed before staging');
      const descriptor = openSync(stagingPath, 'wx', 0o600);
      staged = true;
      try {
        writeFileSync(descriptor, bytes);
        fsyncSync(descriptor);
        stagedInfo = fstatSync(descriptor, { bigint: true });
      } finally {
        closeSync(descriptor);
      }
      const current = locate(root, pathKey);
      if (!sameDirectories(location.directories) || current.target !== location.target ||
          !sameFile(stagedInfo, inspect(stagingPath))) {
        fail('ARTIFACT_CONFLICT', 'Artifact directory or staged file changed before publication');
      }
      const currentDigest = liveFingerprint(current);
      if (currentDigest === receipt.sha256) return receipt;
      if (currentDigest !== priorSha256) fail('ARTIFACT_CONFLICT', 'Artifact changed before publication');
      // Rename publishes the whole file at once. The digest guard is a separate filesystem operation.
      renameSync(stagingPath, current.target);
      staged = false;
      return receipt;
    } finally {
      if (staged && sameDirectories(location.directories)) {
        try { unlinkSync(stagingPath); } catch { /* A failed cleanup must not mask the operation error. */ }
      }
    }
  });
}
