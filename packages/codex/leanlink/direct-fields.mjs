// Host-only opt-in. A candidate can supply a value, never the destination
// key. Keep an immutable JSON snapshot independent of mutable reader objects.
import {hasVisibleText, ID_PATTERN, ToolError} from './store.mjs';

const id = new RegExp(ID_PATTERN);
const safeKey = k => hasVisibleText(k) && k.isWellFormed() &&
  k !== 'prototype' && !Object.hasOwn(Object.prototype, k);
const invalid = () => new ToolError('INVALID_STRUCTURE', 'Invalid direct-field delivery');
const passthrough = Object.freeze({keys:Object.freeze([]), assemble:final => final});

export function normalizeDirectKeys(keys, steps) {
  if (keys === undefined) return;
  if (!Array.isArray(keys) || !keys.length || !Array.isArray(steps) ||
      new Set(keys).size !== keys.length || new Set(steps).size !== steps.length ||
      !Array.from(keys).every(k => safeKey(k) && id.test(k) && steps.includes(k)))
    throw new ToolError('INVALID_ARGUMENT', 'Choose a nonempty, distinct subset of review steps');
  return Object.freeze(steps.filter(k => keys.includes(k)));
}

function validNumber(value) {
  return Number.isFinite(value) && !Object.is(value, -0) &&
    (!Number.isInteger(value) || Number.isSafeInteger(value));
}

// Preflight an already decoded business object. JSON.stringify alone silently
// drops undefined, executes getters, fills sparse arrays and rounds numbers.
function checkValue(value, seen = new WeakSet()) {
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'number' && validNumber(value)) return;
  if (typeof value === 'string' && value.isWellFormed()) return;
  if (typeof value !== 'object' || seen.has(value)) throw invalid();
  seen.add(value);
  const array = Array.isArray(value);
  const proto = Object.getPrototypeOf(value);
  if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) throw invalid();
  const keys = Reflect.ownKeys(value);
  if (array && keys.length !== value.length + 1) throw invalid();
  for (const [i, key] of keys.entries()) {
    if (array && key === 'length') continue;
    if (array ? key !== String(i) : !safeKey(key)) throw invalid();
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (!field.enumerable || !Object.hasOwn(field, 'value')) throw invalid();
    checkValue(field.value, seen);
  }
}

// Preserve raw JSON lexemes when joining fields. Count structural colons at
// every depth to catch duplicate keys, including escaped aliases collapsed
// by JSON.parse. Reject numbers the runtime cannot round-trip exactly.
function parseFragment(text) {
  if (typeof text !== 'string') throw invalid();
  let members = 0;
  const data = JSON.parse(text, (_, value, context) => {
    if (typeof value === 'number' && (!validNumber(value) || JSON.stringify(value) !== context.source))
      throw invalid();
    if (typeof value === 'string' && !value.isWellFormed()) throw invalid();
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const keys = Object.keys(value);
      if (!keys.every(safeKey)) throw invalid();
      members += keys.length;
    }
    return value;
  });
  if (!data || typeof data !== 'object' ||
      text.replace(/"(?:[^"\\]|\\.)*"/gu, '').split(':').length !== members + 1) throw invalid();
  return data;
}

export function planDirectFields(directKeys, wire) {
  if (!directKeys?.length || !Array.isArray(wire)) return passthrough;
  const parts = [];
  let keys;
  try {
    keys = normalizeDirectKeys(directKeys, wire.map(row => row.step));
    for (const key of keys) {
      const {text, exceptions} = wire.find(row => row.step === key);
      if (exceptions !== undefined && (!Array.isArray(exceptions) || exceptions.length)) return passthrough;
      let raw;
      if (typeof text === 'string') {
        parseFragment(text);
        raw = text.trim();
      } else {
        if (!text || typeof text !== 'object') return passthrough;
        checkValue(text);
        raw = JSON.stringify(text);
      }
      parts.push(JSON.stringify(key)+':'+raw);
    }
  } catch { return passthrough; }
  const fields = parts.join(',');
  return Object.freeze({keys, assemble(final) {
    try {
      const data = parseFragment(final);
      if (Array.isArray(data) || keys.some(key => Object.hasOwn(data, key))) throw invalid();
      const other = final.trim().slice(1,-1).trim();
      return '{'+fields+(other ? ','+other : '')+'}';
    } catch { throw invalid(); }
  }});
}
