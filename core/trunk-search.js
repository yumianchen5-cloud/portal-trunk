'use strict';

const { createEventReader } = require('./core-next/events');
const { ABSENT } = require('./core-next/kernel');

function createTrunkSearch({ store, views } = {}) {
  if (!store || !views) throw new Error('store and views required');
  const sources = new Map();
  const events = createEventReader(store);

  function registerSource({ id, query, resolve }) {
    const sid = String(id || '').trim();
    if (!sid) throw new Error('source id required');
    if (sources.has(sid)) throw new Error('duplicate source ' + sid);
    if (typeof query !== 'function' || typeof resolve !== 'function') throw new Error('source query/resolve required');
    sources.set(sid, Object.freeze({ id: sid, query, resolve }));
  }

  function trunkCandidates(cred, q, mode) {
    const needle = String(q || '').toLowerCase();
    if (!needle) return [];
    if (mode !== 'history') {
      return views.search(cred, needle).map(x => ({ sourceRef: 'trunk:thing:' + x.id, kind: 'fact', id: x.id }));
    }
    const s = store.read(), found=events(s).searchFactText('thing',needle,{limit:2000});
    const out = [];
    for (const id of found.ids) if (views.history(cred, id)) out.push({ sourceRef: 'trunk:thing:' + id, kind: 'fact', id });
    return out;
  }

  function resolveTrunk(cred, ref, mode) {
    const p = String(ref || '').match(/^trunk:thing:(.+)$/); if (!p) return null;
    const id = p[1];
    if (mode === 'history') {
      const h = views.history(cred, id); if (!h) return null;
      return { sourceRef: ref, kind: 'fact', id, history: h };
    }
    const thing = views.getThing(cred, id); if (!thing) return null;
    return { sourceRef: ref, kind: 'fact', id, thing };
  }

  registerSource({ id: 'trunk', query: trunkCandidates, resolve: resolveTrunk });

  async function query(cred, q, mode = 'daily') {
    const batches = await Promise.all([...sources.values()].map(async src => {
      const rows = await src.query(cred, q, mode);
      if (!Array.isArray(rows)) throw new Error('search source ' + src.id + ' must return an array');
      return rows.map(row => ({ src, row }));
    }));
    const groups = new Map();
    for (const hit of batches.flat()) {
      const ref = hit.row && String(hit.row.sourceRef || '');
      if (!ref) continue;
      if (!groups.has(ref)) groups.set(ref, []);
      groups.get(ref).push(hit);
    }

    const items = [];
    for (const [sourceRef, group] of groups) {
      const resolved = [];
      for (const hit of group) {
        const value = await hit.src.resolve(cred, sourceRef, mode);
        if (value) resolved.push({ sourceId: hit.src.id, value });
      }
      if (!resolved.length) continue;
      const fact = resolved.find(x => x.sourceId === 'trunk');
      if (sourceRef.startsWith('trunk:thing:') && !fact) continue;
      const primary = fact || resolved[0];
      items.push({
        ...primary.value,
        sourceRef,
        sources: resolved.map(x => x.sourceId),
        related: resolved.filter(x => x !== primary).map(x => ({ sourceId: x.sourceId, value: x.value })),
      });
    }
    return { items, count: items.length, omitted: 0 };
  }

  return Object.freeze({ registerSource, query, sourceIds: () => [...sources.keys()] });
}

module.exports = { createTrunkSearch };
