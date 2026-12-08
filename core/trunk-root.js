'use strict';

// trunk-root.js — the one place in the house that opens the trunk.
// Every caller that needs the trunk gets it from here; nobody else may call
// createKernel / createJournalStore / createJournalAdapter (the gate baseline
// checks this). One root per process: the journal adapter's flock already stops
// a second process, this stops a second root inside the same process.
// What a root hands out: kernel (writes go through doors), views (reads go
// through doors), read() as a deep read-only view, snapshot() as a copy.
// It never hands out the store.

const { createJournalAdapter } = require('./trunk-store/journal-adapter');
const { createJournalStore } = require('./trunk-store/journal-store');
const { emptyState } = require('./core-next/schema');
const { createKernel } = require('./core-next/kernel');
const { createViews } = require('./core-next/views');
const { installTrunkMemory } = require('./trunk-memory');
const { createTrunkSearch } = require('./trunk-search');

let current = null;

function rootErr(code, message) { const e = new Error(message || code); e.code = code; return e; }

function readOnly(value, cache = new WeakMap()) {
  if (value === null || typeof value !== 'object') return value;
  const known = cache.get(value); if (known) return known;
  const reject = () => { throw rootErr('TRUNK_READ_ONLY', 'trunk state is read-only; write through the kernel'); };
  const proxy = new Proxy(value, {
    get(t, k, r) { return readOnly(Reflect.get(t, k, r), cache); },
    getOwnPropertyDescriptor(t, k) {
      const d = Reflect.getOwnPropertyDescriptor(t, k); if (!d) return d;
      const out = { ...d }; if ('value' in out) out.value = readOnly(out.value, cache); return out;
    },
    set: reject,
    defineProperty: reject,
    deleteProperty: reject,
    setPrototypeOf: reject,
    preventExtensions: reject,
  });
  cache.set(value, proxy);
  return proxy;
}

function createTrunkRoot({ dir, clock, authenticate, now, connectorFor = () => null } = {}) {
  if (!dir) throw rootErr('INVALID', 'dir required');
  if (typeof authenticate !== 'function') throw rootErr('INVALID', 'authenticate required');
  if (current) throw rootErr('ROOT_ALREADY_CREATED', 'trunk root already open in this process at ' + current.dir);

  const adapter = createJournalAdapter({ dir });
  let store;
  try { store = createJournalStore({ empty: emptyState, adapter }); }
  catch (e) { try { adapter.close(); } catch { /* ignore */ } throw e; }

  const kernel = createKernel({ store, clock, authenticate });
  const views = createViews({ store, kernel, authenticate, now });
  const memory = installTrunkMemory({ kernel, connectorFor });
  const search = createTrunkSearch({ store, views });
  let closed = false;

  const root = Object.freeze({
    dir,
    kernel,
    views,
    memory,
    search,
    registerFeature: kernel.registerFeature,
    registerSettingSpec: kernel.registerSettingSpec,
    registerDomain: kernel.registerDomain,
    dispatchLoop: kernel.dispatch,
    audit: Object.freeze({ record: kernel.recordAccess, read: kernel.readAudits, archive: kernel.archiveAudits }),
    status: () => ({ store: store.stats() }),
    read: () => readOnly(store.read()),
    snapshot: () => store.snapshot(),
    recovered: () => store.recovered(),
    stats: () => store.stats(),
    maintenance: () => store.maintenance(),
    close() {
      if (closed) return;
      closed = true;
      try { adapter.close(); } finally { if (current === slot) current = null; }
    },
  });
  const slot = { dir, root };
  current = slot;
  return root;
}

module.exports = { createTrunkRoot };
