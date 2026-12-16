// Shared validation vocabulary for the DSH LeanLink review workspace.
// Adapted from packages/codex/leanlink/store.mjs (same repository, MIT).
export const ID_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$';

export function hasVisibleText(text) {
  return typeof text === 'string' && /[^\p{White_Space}\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/u.test(text);
}

export class ReviewError extends Error {
  constructor(code, message, details = {}, status = undefined) {
    super(message);
    this.name = 'ReviewError';
    this.code = code;
    this.details = details;
    if (status !== undefined) this.status = status;
  }
}

export const invalid = (message, code = 'INVALID_ARGUMENT') =>
  new ReviewError(code, message, {}, 400);
