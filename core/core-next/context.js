'use strict';

// core-next/context.js
//
// Public Context Projection boundary.
//
// This module knows no concrete domain vocabulary and stores nothing. A caller
// chooses the smallest sufficient projection for the action, while this module
// makes the boundary
// explicit:
//   - what was actually delivered;
//   - what authority/source distinctions were preserved;
//   - what was omitted and where to drill down;
//   - what extra sources are required before a critical action;
//   - an ephemeral, actor/action/source-bound read proof.
//
// The read proof returned here is NOT the world's Receipt fact
// (delivered/seen/handled). The caller may keep it ephemerally. Canonical truth
// remains in the caller's source store.
//
// The caller must build projection/omitted/locators from an already-authorized
// source view for this actor. Hidden facts are not "omitted"; they are outside
// the actor's candidate set and must not affect counts, hints, or locators.

const crypto = require('crypto');

const COMPLETENESS = Object.freeze(['summary', 'partial', 'full', 'reconstructed']);
const COMPLETE = new Set(COMPLETENESS);

function fail(code, message) {
  const e = new Error(message || code);
  e.code = code;
  throw e;
}

function text(v, label) {
  const s = String(v == null ? '' : v).trim();
  if (!s) fail('INVALID_CONTEXT', label + ' required');
  return s;
}

function jsonClone(value, label = 'value') {
  try {
    const raw = JSON.stringify(value);
    if (raw === undefined) fail('INVALID_CONTEXT', label + ' must be JSON data');
    return JSON.parse(raw);
  } catch (e) {
    if (e && e.code) throw e;
    fail('INVALID_CONTEXT', label + ' must be JSON data');
  }
}

function canonical(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonical);
  const out = {};
  for (const k of Object.keys(value).sort()) out[k] = canonical(value[k]);
  return out;
}

function digest(value) {
  return crypto.createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

function normalizeSource(raw, label = 'source') {
  const x = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const ref = text(x.ref, label + '.ref');
  const hasVersion = x.version !== undefined && x.version !== null && String(x.version).trim() !== '';
  const hasDigest = x.digest !== undefined && x.digest !== null && String(x.digest).trim() !== '';
  if (!hasVersion && !hasDigest) fail('INVALID_CONTEXT', label + ' needs version or digest');
  return Object.freeze({
    ref,
    ...(hasVersion ? { version: jsonClone(x.version, label + '.version') } : {}),
    ...(hasDigest ? { digest: text(x.digest, label + '.digest') } : {}),
    ...(x.kind == null ? {} : { kind: text(x.kind, label + '.kind') }),
  });
}

function normalizeAuthority(raw, i) {
  const x = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = jsonClone(x, 'authority[' + i + ']');
  out.kind = text(x.kind, 'authority[' + i + '].kind');
  out.ref = text(x.ref, 'authority[' + i + '].ref');
  return Object.freeze(out);
}

function normalizeLocator(raw, label) {
  if (typeof raw === 'string') return Object.freeze({ locator: text(raw, label) });
  const x = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return Object.freeze({
    ...(x.kind == null ? {} : { kind: text(x.kind, label + '.kind') }),
    locator: text(x.locator, label + '.locator'),
    ...(x.ref == null ? {} : { ref: text(x.ref, label + '.ref') }),
  });
}

function normalizeOmitted(raw, i) {
  const x = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {
    kind: text(x.kind, 'omitted[' + i + '].kind'),
    locator: text(x.locator, 'omitted[' + i + '].locator'),
  };
  if (x.count !== undefined && x.count !== null) {
    const n = Number(x.count);
    if (!Number.isSafeInteger(n) || n < 0) fail('INVALID_CONTEXT', 'omitted[' + i + '].count');
    out.count = n;
  }
  return Object.freeze(out);
}

function normalizeObligation(raw, i) {
  const x = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return Object.freeze({
    kind: text(x.kind, 'readObligations[' + i + '].kind'),
    locator: text(x.locator, 'readObligations[' + i + '].locator'),
    required: x.required !== false,
    satisfied: x.satisfied === true,
    ...(x.ref == null ? {} : { ref: text(x.ref, 'readObligations[' + i + '].ref') }),
  });
}

function createContextEnvelope({
  action,
  completeness,
  source,
  projection,
  authority = [],
  sourceLocators = [],
  omitted = [],
  requiredSources = [],
  readObligations = [],
} = {}) {
  const act = text(action, 'action');
  const c = text(completeness, 'completeness');
  if (!COMPLETE.has(c)) fail('INVALID_CONTEXT', 'unknown completeness: ' + c);

  const src = normalizeSource(source, 'source');
  const locators = (Array.isArray(sourceLocators) ? sourceLocators : []).map((x, i) => normalizeLocator(x, 'sourceLocators[' + i + ']'));
  const missing = (Array.isArray(omitted) ? omitted : []).map(normalizeOmitted);
  const deps = (Array.isArray(requiredSources) ? requiredSources : []).map((x, i) => normalizeSource(x, 'requiredSources[' + i + ']'));
  const obligations = (Array.isArray(readObligations) ? readObligations : []).map(normalizeObligation);
  if (!Array.isArray(authority)) fail('INVALID_CONTEXT', 'authority must be an array');
  const auth = authority.map(normalizeAuthority);
  const delivered = jsonClone(projection, 'projection');

  if (c === 'full' && missing.length) fail('INVALID_CONTEXT', 'full context cannot claim omitted content');

  const envelope = {
    contract: 'context-projection.v1',
    action: act,
    completeness: c,
    source: src,
    projection: delivered,
    authority: auth,
    sourceLocators: locators,
    omitted: missing,
    requiredSources: deps,
    readObligations: obligations,
  };

  return Object.freeze(jsonClone(envelope));
}

function receiptProjection(envelope) {
  const e = envelope || {};
  if (e.contract !== 'context-projection.v1') fail('INVALID_CONTEXT', 'context envelope required');
  return {
    contract: e.contract,
    action: e.action,
    completeness: e.completeness,
    source: e.source,
    projection: e.projection,
    authority: e.authority,
    sourceLocators: e.sourceLocators,
    omitted: e.omitted,
    requiredSources: e.requiredSources,
    readObligations: e.readObligations,
  };
}

function createContextReadReceipt({ actor, action, envelope, at = null } = {}) {
  const who = text(actor, 'actor');
  const act = text(action, 'action');
  const p = receiptProjection(envelope);
  if (p.action !== act) fail('INVALID_CONTEXT', 'receipt action does not match envelope action');

  const blocked = (p.readObligations || []).filter(x => x.required !== false && x.satisfied !== true);
  if (blocked.length) {
    const e = new Error('required context sources have not been read');
    e.code = 'CONTEXT_READ_REQUIRED';
    e.obligations = blocked.map(x => ({ ...x }));
    throw e;
  }

  const rec = {
    contract: 'context-read-receipt.v1',
    actor: who,
    action: act,
    source: jsonClone(p.source),
    contextDigest: digest(p),
    ...(at == null ? {} : { at: text(at, 'at') }),
  };
  return Object.freeze(rec);
}

function assertContextReadReceipt(receipt, { actor, action, envelope } = {}) {
  const r = receipt && typeof receipt === 'object' ? receipt : {};
  const who = text(actor, 'actor');
  const act = text(action, 'action');
  const p = receiptProjection(envelope);

  const fresh =
    r.contract === 'context-read-receipt.v1' &&
    r.actor === who &&
    r.action === act &&
    p.action === act &&
    r.contextDigest === digest(p);

  if (!fresh) fail('CONTEXT_REREAD_REQUIRED', 'context source or projection changed; read the current context again');
  return true;
}

module.exports = {
  COMPLETENESS,
  createContextEnvelope,
  createContextReadReceipt,
  assertContextReadReceipt,
};
