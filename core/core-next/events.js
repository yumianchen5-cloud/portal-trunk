'use strict';

// core-next/events.js — the one way to read events. Live events and archived ones (moved, never gone)
// come back together, de-duplicated (an interrupted archive can leave one in both places) and in order.
// Callers never need to know an archive exists. Who may see what is still decided by access.decide().
// An event lists the facts it changed ({ref, before, after}); touching() finds the commits of one fact,
// which is that fact's whole history.

const num = e => Number(String(e.id).split('-').pop());
const touches = (e, coll, key) => (e.changes || []).some(c => c.ref.coll === coll && (key == null || c.ref.key === key));

function createEventReader(store) {
  const archived = pred => (typeof store.readArchive === 'function' ? store.readArchive('events', pred) : { items: [], unreadable: 0 });
  function merge(live, arch) {
    const seen = new Set(), out = [];
    for (const e of [...arch, ...live]) { if (seen.has(e.id)) continue; seen.add(e.id); out.push(e); }
    return out.sort((a, b) => num(a) - num(b));
  }
  // s: the current state, or a transaction's draft (so a write sees its own new events)
  return function events(s) {
    return {
      all() { const e = new Error('unbounded full-history read is forbidden; use a scoped event query'); e.code = 'UNBOUNDED_HISTORY_READ'; throw e; },
      byId(id) {
        const live=s.events.find(e=>e.id===id);if(live)return live;
        const a=typeof store.readArchiveById==='function'?store.readArchiveById('events',id):archived(e=>e.id===id);
        return a.items[0]||null;
      },
      forThing(thingId) {
        const a = typeof store.readArchiveByThing==='function'?store.readArchiveByThing('events',thingId):archived(e=>e.thingId===thingId);
        return { list: merge(s.events.filter(e => e.thingId === thingId), a.items), unreadable: a.unreadable };
      },
      latestFor(thingId) { const l = this.forThing(thingId).list; return l[l.length - 1] || null; },
      searchFactText(coll, needle, {limit=2000}={}) {
        const q=String(needle||'').toLowerCase(),max=Math.max(1,Math.min(10000,Number(limit)||2000)),ids=new Set();
        if(!q)return{ids:[],unreadable:0,omitted:0};
        const inspect=e=>{
          for(const ch of e&&e.changes||[]){
            if(!ch||!ch.ref||ch.ref.coll!==coll)continue;
            const hay=JSON.stringify(ch.after !== undefined && ch.after !== '__ABSENT__' ? ch.after : ch.before || {}).toLowerCase();
            if(!hay.includes(q))continue;
            ids.add(ch.ref.key);if(ids.size>=max)return false;
          }
        };
        for(const e of s.events||[]){if(inspect(e)===false)break}
        let unreadable=0,omitted=0;
        if(ids.size<max&&typeof store.searchArchiveFactText==='function'){
          const r=store.searchArchiveFactText('events',coll,q,{limit:max-ids.size});
          unreadable=Number(r&&r.unreadable||0);omitted=Number(r&&r.omitted||0);
          for(const id of r&&r.ids||[]){ids.add(id);if(ids.size>=max)break}
        }else if(ids.size<max){
          const a=archived(e=>inspect(e)!==false);unreadable=a.unreadable||0;
          for(const e of a.items||[]){if(inspect(e)===false){omitted=1;break}}
        }
        return{ids:[...ids],unreadable,omitted};
      },
      ofKinds(kinds) {
        const a = typeof store.readArchiveByKinds==='function'?store.readArchiveByKinds('events',kinds):archived(e=>kinds.includes(e.kind));
        return { list: merge(s.events.filter(e => kinds.includes(e.kind)), a.items), unreadable: a.unreadable };
      },
      // the commits that changed one fact (key given) or any fact of one collection (key omitted)
      touching(coll, key) {
        if (key == null) { const e = new Error('unbounded history read requires an explicit fact key'); e.code = 'UNBOUNDED_HISTORY_READ'; throw e; }
        const a = typeof store.readArchiveByRef==='function'?store.readArchiveByRef('events',coll,key):archived(e=>touches(e,coll,key));
        return { list: merge(s.events.filter(e => touches(e, coll, key)), a.items), unreadable: a.unreadable };
      },
    };
  };
}

module.exports = { createEventReader };
