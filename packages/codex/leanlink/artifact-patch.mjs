export const ARTIFACT_PATCH_MAX_EDITS = 8;
export const ARTIFACT_PATCH_MAX_FIELD_BYTES = 16_384;
const ARTIFACT_MAX_BYTES = 1_048_576;

export class ArtifactPatchError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

function byteLength(value, limitBytes, details) {
  if (typeof value !== 'string' || !value.isWellFormed()) {
    throw new ArtifactPatchError('INVALID_ARGUMENT', 'Artifact patches require well-formed UTF-8 text', details);
  }
  const bytes = Buffer.byteLength(value);
  if (bytes > limitBytes) {
    throw new ArtifactPatchError('ARTIFACT_LIMIT', 'Artifact patch text exceeds the byte limit', { ...details, limitBytes });
  }
  return bytes;
}

export function applyArtifactPatch(text, edits) {
  let outputBytes = byteLength(text, ARTIFACT_MAX_BYTES, { field: 'text' });
  if (!Array.isArray(edits) || !edits.length || edits.length > ARTIFACT_PATCH_MAX_EDITS) {
    throw new ArtifactPatchError('INVALID_ARGUMENT', 'Supply between one and eight exact artifact edits');
  }

  // Find all ranges in the original before constructing the replacement text.
  const positions = Array.from(edits, (edit, index) => {
    const details = { edit: index };
    if (!edit || typeof edit !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(edit)) ||
        !Object.hasOwn(edit, 'before') || !Object.hasOwn(edit, 'after') || Reflect.ownKeys(edit).length !== 2) {
      throw new ArtifactPatchError('INVALID_ARGUMENT', 'Each artifact edit needs only before and after', details);
    }
    const { before, after } = edit;
    const beforeBytes = byteLength(before, ARTIFACT_PATCH_MAX_FIELD_BYTES, { ...details, field: 'before' });
    const afterBytes = byteLength(after, ARTIFACT_PATCH_MAX_FIELD_BYTES, { ...details, field: 'after' });
    if (!beforeBytes) throw new ArtifactPatchError('INVALID_ARGUMENT', 'An exact artifact anchor cannot be empty', details);
    if (before === after) throw new ArtifactPatchError('ARTIFACT_PATCH_NOOP', 'An artifact edit needs a changed replacement', details);

    const start = text.indexOf(before);
    if (start === -1) {
      throw new ArtifactPatchError('ARTIFACT_PATCH_NOT_FOUND', 'An exact artifact anchor is missing from the original', details);
    }
    if (text.indexOf(before, start + 1) !== -1) {
      throw new ArtifactPatchError('ARTIFACT_PATCH_AMBIGUOUS', 'An exact artifact anchor occurs more than once', details);
    }
    outputBytes += afterBytes - beforeBytes;
    return { index, start, end: start + before.length, after };
  }).sort((left, right) => left.start - right.start);

  const parts = [];
  let cursor = 0;
  for (const [position, edit] of positions.entries()) {
    if (edit.start < cursor) {
      throw new ArtifactPatchError('ARTIFACT_PATCH_OVERLAP', 'Artifact edits overlap in the original', {
        edit: edit.index, conflictingEdit: positions[position - 1].index,
      });
    }
    parts.push(text.slice(cursor, edit.start), edit.after);
    cursor = edit.end;
  }
  if (outputBytes > ARTIFACT_MAX_BYTES) {
    throw new ArtifactPatchError('ARTIFACT_LIMIT', 'The patched artifact exceeds the byte limit', { limitBytes: ARTIFACT_MAX_BYTES });
  }
  parts.push(text.slice(cursor));
  const output = parts.join('');
  if (output === text) {
    throw new ArtifactPatchError('ARTIFACT_PATCH_NOOP', 'The artifact edit batch does not change the original');
  }
  return output;
}
