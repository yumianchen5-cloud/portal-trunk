'use strict';

// Generic JSON-only copy-on-write draft.
// It knows no trunk object type. Reads share the base tree; the first write to a
// container shallow-copies only that container and its ancestors. Mutations are
// recorded as ordered path ops for an append journal.

function err(code, message) { const e = new Error(message || code); e.code = code; return e; }

function normalizeJson(value, seen = new Set(), path = '$', inArray = false) {
  if (value === null) return null;
  const t = typeof value;
  if (t === 'string' || t === 'boolean') return value;
  if (t === 'number') {
    if (!Number.isFinite(value)) throw err('STORE_NON_JSON', path + ' has non-finite number');
    return value;
  }
  if (t === 'undefined') {
    if (inArray) throw err('STORE_NON_JSON', path + ' has undefined array item');
    return undefined; // object caller omits the key, matching JSON object semantics
  }
  if (t !== 'object') throw err('STORE_NON_JSON', path + ' has ' + t);
  if (seen.has(value)) throw err('STORE_NON_JSON', path + ' is cyclic');
  seen.add(value);
  let out;
  if (Array.isArray(value)) {
    out = value.map((v, i) => {
      const n = normalizeJson(v, seen, path + '[' + i + ']', true);
      if (n === undefined) throw err('STORE_NON_JSON', path + '[' + i + '] has undefined');
      return n;
    });
  } else {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw err('STORE_NON_JSON', path + ' must be plain object');
    out = {};
    for (const [k, v] of Object.entries(value)) {
      const n = normalizeJson(v, seen, path + '.' + k, false);
      if (n !== undefined) out[k] = n;
    }
  }
  seen.delete(value);
  return out;
}

function cloneJson(value, label = 'value') {
  if (value === undefined) throw err('STORE_NON_JSON', label + ' cannot be undefined');
  return normalizeJson(value, new Set(), label, false);
}

function assertJson(value, seen = new Set(), path = '$') {
  if (value === null) return;
  const t = typeof value;
  if (t === 'string' || t === 'boolean') return;
  if (t === 'number') {
    if (!Number.isFinite(value)) throw err('STORE_NON_JSON', path + ' has non-finite number');
    return;
  }
  if (t !== 'object') throw err('STORE_NON_JSON', path + ' has ' + t);
  if (seen.has(value)) throw err('STORE_NON_JSON', path + ' is cyclic');
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (!(i in value)) throw err('STORE_NON_JSON', path + ' has sparse array');
      assertJson(value[i], seen, path + '[' + i + ']');
    }
  } else {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw err('STORE_NON_JSON', path + ' must be plain object');
    for (const [k, v] of Object.entries(value)) assertJson(v, seen, path + '.' + k);
  }
  seen.delete(value);
}

function isObject(v) { return v !== null && typeof v === 'object'; }
function sourceOf(s) { return s.copy || s.base; }
function pathPart(prop) {
  if (typeof prop === 'symbol') return prop;
  if (/^(0|[1-9][0-9]*)$/.test(String(prop))) return Number(prop);
  return String(prop);
}

// trustedBase: the caller guarantees base is already valid JSON (the store's own committed root).
// Every assigned value is validated when it is assigned, so a draft never has to re-check the whole tree.
function createCowDraft(base, { trustedBase = false } = {}) {
  if (!trustedBase) assertJson(base);
  const ops = [];
  const changedArrays = [];
  let clonedContainers = 0;
  const proxyToState = new WeakMap();
  const session = { active: true, rootState: null };

  function isAttached(s) {
    let cur = s;
    while (cur && cur.parent) cur = cur.parent;
    return cur === session.rootState;
  }

  function assertWritable(s) {
    if (!session.active) throw err('STORE_DRAFT_CLOSED', 'draft transaction is closed');
    if (!isAttached(s)) throw err('STORE_STALE_DRAFT', 'draft reference is detached from the current root');
  }

  function markChanged(s) {
    if (s.copy) return;
    s.copy = Array.isArray(s.base) ? s.base.slice() : { ...s.base };
    if (Array.isArray(s.copy)) changedArrays.push(s);
    clonedContainers += 1;
    if (s.parent) {
      markChanged(s.parent);
      s.parent.copy[s.parentKey] = s.copy;
    }
  }

  function proxyFor(value, path, parent = null, parentKey = null) {
    if (!isObject(value)) return value;
    const state = { base: value, copy: null, path, parent, parentKey, children: new Map(), proxy: null };
    const proxy = new Proxy(value, {
      get(_target, prop) {
        if (prop === Symbol.for('house.cow.state')) return state;
        const src = sourceOf(state);
        const valueNow = Reflect.get(src, prop, src);
        if (!isObject(valueNow)) return valueNow;
        const prior = state.children.get(prop);
        if (prior && sourceOf(prior) === valueNow) return prior.proxy;
        const child = proxyFor(valueNow, path.concat(pathPart(prop)), state, prop);
        state.children.set(prop, proxyToState.get(child));
        return child;
      },
      set(_target, prop, value) {
        assertWritable(state);
        if (typeof prop === 'symbol') return Reflect.set(sourceOf(state), prop, value);
        const next = cloneJson(value, 'assignment');
        markChanged(state);
        const prior = state.children.get(prop);
        if (prior) prior.parent = null;
        Reflect.set(state.copy, prop, next, state.copy);
        state.children.delete(prop);
        ops.push({ op: 'set', path: path.concat(pathPart(prop)), value: next });
        return true;
      },
      deleteProperty(_target, prop) {
        assertWritable(state);
        if (typeof prop === 'symbol') return Reflect.deleteProperty(sourceOf(state), prop);
        const src = sourceOf(state);
        if (!Reflect.has(src, prop)) return true;
        markChanged(state);
        const prior = state.children.get(prop);
        if (prior) prior.parent = null;
        Reflect.deleteProperty(state.copy, prop);
        state.children.delete(prop);
        ops.push({ op: 'delete', path: path.concat(pathPart(prop)) });
        return true;
      },
      ownKeys() { return Reflect.ownKeys(sourceOf(state)); },
      has(_target, prop) { return Reflect.has(sourceOf(state), prop); },
      getOwnPropertyDescriptor(_target, prop) {
        const d = Reflect.getOwnPropertyDescriptor(sourceOf(state), prop);
        return d ? { ...d } : undefined;
      },
      defineProperty(_target, prop, desc) {
        if ('get' in desc || 'set' in desc) throw err('STORE_NON_JSON', 'accessor properties are not JSON');
        if (!('value' in desc)) return true;
        return Reflect.set(state.proxy, prop, desc.value);
      },
      setPrototypeOf() { throw err('STORE_NON_JSON', 'prototype mutation is not JSON'); },
    });
    state.proxy = proxy;
    proxyToState.set(proxy, state);
    return proxy;
  }

  const root = proxyFor(base, []);
  session.rootState = proxyToState.get(root);

  function close() { session.active = false; }

  function finish() {
    if (!session.active) throw err('STORE_DRAFT_CLOSED', 'draft transaction is closed');
    const rootState = proxyToState.get(root);
    const next = rootState.copy || rootState.base;
    // Values were validated on assignment; the only thing a write can still break is an array with holes.
    for (const s of changedArrays) {
      if (!isAttached(s)) continue;
      const a = s.copy;
      for (let i = 0; i < a.length; i++) if (!(i in a)) throw err('STORE_NON_JSON', '$' + s.path.map(p => typeof p === 'number' ? '[' + p + ']' : '.' + String(p)).join('') + ' has sparse array');
    }
    const out = {
      root: next,
      ops: cloneJson(ops),
      changed: ops.length > 0,
      stats: { ops: ops.length, clonedContainers },
    };
    close();
    return out;
  }

  return { draft: root, finish, close };
}

function getParent(root, path, create = false) {
  if (!Array.isArray(path) || path.length === 0) return { parent: null, key: null };
  let cur = root;
  for (let i = 0; i < path.length - 1; i++) {
    const k = path[i];
    if (!isObject(cur)) throw err('STORE_JOURNAL_BAD', 'path crosses primitive');
    if (!(k in cur)) {
      if (!create) throw err('STORE_JOURNAL_BAD', 'path missing');
      cur[k] = typeof path[i + 1] === 'number' ? [] : {};
    }
    cur = cur[k];
  }
  return { parent: cur, key: path[path.length - 1] };
}

function applyOpsInPlace(root, ops) {
  if (!Array.isArray(ops)) throw err('STORE_JOURNAL_BAD', 'ops must be array');
  for (const row of ops) {
    if (!row || !Array.isArray(row.path) || !['set', 'delete'].includes(row.op)) throw err('STORE_JOURNAL_BAD', 'bad op');
    if (!row.path.length) throw err('STORE_JOURNAL_BAD', 'root replacement is not supported');
    const { parent, key } = getParent(root, row.path, false);
    if (!isObject(parent)) throw err('STORE_JOURNAL_BAD', 'bad parent');
    if (row.op === 'set') parent[key] = cloneJson(row.value, 'journal value');
    else {
      if (Array.isArray(parent) && typeof key === 'number') delete parent[key];
      else delete parent[key];
    }
  }
  // No whole-tree check here: set values are validated above, and replaying N frames must not cost N full walks.
  // Callers check the finished tree once (journal load, applyOps).
  return root;
}

function applyOps(base, ops) {
  const root = cloneJson(base);
  applyOpsInPlace(root, ops);
  assertJson(root);
  return root;
}

module.exports = { createCowDraft, applyOps, applyOpsInPlace, cloneJson, assertJson };
