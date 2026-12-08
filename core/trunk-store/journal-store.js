'use strict';

const { createCowDraft, cloneJson, assertJson } = require('./cow-draft');

function err(code, message) { const e = new Error(message || code); e.code = code; return e; }

function createJournalStore({ empty, adapter = null, initial = null } = {}) {
  if (typeof empty !== 'function') throw err('INVALID', 'empty() state factory required');

  let loaded = null;
  if (initial != null) {
    assertJson(initial);
    loaded = { state: cloneJson(initial), seq: 0, digest: 'initial' };
  } else if (adapter && adapter.load) {
    loaded = adapter.load(empty());
  }

  let state = loaded && loaded.state != null ? loaded.state : empty();
  assertJson(state);
  const archiveIndexRecovery=[];
  if(adapter&&typeof adapter.archiveCollections==='function'&&typeof adapter.archiveIndexStatus==='function'&&typeof adapter.rebuildArchiveIndex==='function'){
    for(const collection of adapter.archiveCollections()){
      const status=adapter.archiveIndexStatus(collection);
      if(Number(status&&status.sourceSize||0)>0&&!status.indexed){
        const rebuilt=adapter.rebuildArchiveIndex(collection);
        archiveIndexRecovery.push({collection,...rebuilt});
      }
    }
  }
  let seq = Number(loaded && loaded.seq || 0);
  let digest = String(loaded && loaded.digest || 'GENESIS');
  // After a cold load we know the current root but not necessarily head-1 as an
  // in-memory tree. Do not pretend current is "previous"; the first new commit
  // establishes the exact previousRoot/previousSeq pair for maintenance().
  let previousRoot = null;
  let previousSeq = null;
  let previousDigest = null;
  let inTx = false;
  const memArchive = new Map();
  const faults = { failNextCommit: false };
  const lastStats = { tx: null };

  function read() { return state; }

  function transact(fn) {
    if (inTx) throw err('NESTED_TX', 'nested transaction');
    if (typeof fn !== 'function') throw err('INVALID', 'transaction function required');
    inTx = true;
    let cow = null;
    try {
      cow = createCowDraft(state, { trustedBase: true });
      const result = fn(cow.draft);
      const built = cow.finish();
      if (!built.changed) {
        lastStats.tx = { ...built.stats, appendedBytes: 0, seq, noOp: true };
        return result;
      }
      if (faults.failNextCommit) {
        faults.failNextCommit = false;
        throw err('STORE_COMMIT_FAILED', 'store commit failed');
      }

      let committed = { seq: seq + 1, digest: null, appendedBytes: 0 };
      if (adapter && adapter.commit) {
        committed = adapter.commit({
          seq: seq + 1,
          prevDigest: digest,
          ops: built.ops,
        });
      }

      const oldRoot = state, oldSeq = seq, oldDigest = digest;
      state = built.root;
      seq = Number(committed.seq || (seq + 1));
      digest = String(committed.digest || ('mem:' + seq));
      previousRoot = oldRoot;
      previousSeq = oldSeq;
      previousDigest = oldDigest;
      lastStats.tx = {
        ...built.stats,
        appendedBytes: Number(committed.appendedBytes || 0),
        seq,
        noOp: false,
      };
      return result;
    } finally {
      if (cow) cow.close();
      inTx = false;
    }
  }

  function recovered() {
    return adapter && adapter.recovered ? adapter.recovered() : (loaded && loaded.recovered || null);
  }

  function archive(name, pred) {
    if (inTx) throw err('NESTED_TX', 'archive inside a transaction');
    if (!Array.isArray(state[name])) throw err('INVALID', 'not an array: ' + name);
    const moving = state[name].filter(pred);
    if (!moving.length) return { moved: 0 };
    if (adapter && adapter.appendArchive) adapter.appendArchive(name, moving);
    else memArchive.set(name, [...(memArchive.get(name) || []), ...cloneJson(moving)]);
    const ids = new Set(moving.map(x => x && x.id));
    const back = adapter && adapter.verifyArchiveIds
      ? adapter.verifyArchiveIds(name, ids)
      : new Set(readArchive(name, x => ids.has(x && x.id)).items.map(x => x && x.id));
    if ([...ids].some(id => !back.has(id))) throw err('ARCHIVE_VERIFY_FAILED', 'archived items could not be read back; live data kept');
    transact(d => { d[name] = d[name].filter(x => !ids.has(x && x.id)); });
    return { moved: moving.length };
  }

  function scanArchive(name, visitor) {
    if (typeof visitor !== 'function') throw err('INVALID', 'archive visitor required');
    if (adapter && adapter.scanArchive) return adapter.scanArchive(name, visitor);
    let scanned=0,stopped=false;
    for (const row of (memArchive.get(name) || [])) {
      scanned += 1;
      if (visitor(cloneJson(row)) === false) { stopped=true; break; }
    }
    return {scanned,unreadable:0,stopped};
  }

  function indexed(method,name,...args) {
    if(!adapter||typeof adapter[method]!=='function')return null;
    const out=adapter[method](name,...args);
    if(out===null)throw err('ARCHIVE_INDEX_NOT_READY','cold archive index is missing or stale: '+name);
    return out;
  }
  function readArchiveById(name,id) {
    const hit=indexed('readArchiveById',name,id);
    return hit || readArchive(name,x=>x&&x.id===id);
  }
  function readArchiveByThing(name,thingId) {
    const hit=indexed('readArchiveByThing',name,thingId);
    return hit || readArchive(name,x=>x&&x.thingId===thingId);
  }
  function readArchiveByRef(name,coll,key) {
    const hit=indexed('readArchiveByRef',name,coll,key);
    return hit || readArchive(name,x=>(x&&x.changes||[]).some(c=>c&&c.ref&&c.ref.coll===coll&&c.ref.key===key));
  }
  function readArchiveByKinds(name,kinds) {
    const list=Array.isArray(kinds)?kinds:[],hit=indexed('readArchiveByKinds',name,list);
    if(hit)return hit;
    const set=new Set(list);
    return readArchive(name,x=>x&&set.has(x.kind));
  }
  function searchArchiveFactText(name,coll,needle,options={}) {
    const hit=indexed('searchArchiveFactText',name,coll,needle,options);
    if(hit)return hit;
    const q=String(needle||'').toLowerCase(),max=Math.max(1,Math.min(10000,Number(options.limit)||2000)),ids=new Set();
    const r=scanArchive(name,e=>{
      for(const ch of e&&e.changes||[]){
        if(!ch||!ch.ref||ch.ref.coll!==coll)continue;
        let hay='';try{hay=JSON.stringify(ch.after!==undefined&&ch.after!=='__ABSENT__'?ch.after:ch.before||{}).toLowerCase()}catch(_){}
        if(!hay.includes(q))continue;
        ids.add(ch.ref.key);if(ids.size>=max)return false;
      }
    });
    return{ids:[...ids],unreadable:r.unreadable||0,omitted:r.stopped?1:0};
  }
  function rebuildArchiveIndex(name) {
    return adapter&&typeof adapter.rebuildArchiveIndex==='function'?adapter.rebuildArchiveIndex(name):{rebuilt:false,inMemory:true,collection:name};
  }
  function archiveIndexStatus(name) {
    return adapter&&typeof adapter.archiveIndexStatus==='function'?adapter.archiveIndexStatus(name):{collection:name,indexed:true,inMemory:true};
  }

  function readArchive(name, pred = () => true) {
    if (adapter && adapter.readArchive) {
      const r = adapter.readArchive(name, pred);
      return { items: r.items.filter(pred), unreadable: Number(r.unreadable || 0) };
    }
    return { items: (memArchive.get(name) || []).filter(pred).map(cloneJson), unreadable: 0 };
  }

  function maintenance() {
    if (!adapter || !adapter.maintenance) return { checkpoint: false, daily: false };
    return adapter.maintenance({
      currentRoot: state,
      previousRoot,
      seq,
      previousSeq,
      digest,
      previousDigest,
    });
  }

  function stats() {
    return {
      seq,
      digest,
      previousSeq,
      previousDigest,
      tx: lastStats.tx ? { ...lastStats.tx } : null,
      adapter: adapter && adapter.stats ? adapter.stats() : null,
      archiveIndexRecovery: archiveIndexRecovery.map(x=>({...x})),
    };
  }

  return {
    read,
    transact,
    recovered,
    archive,
    readArchive,
    scanArchive,
    readArchiveById,
    readArchiveByThing,
    readArchiveByRef,
    readArchiveByKinds,
    searchArchiveFactText,
    rebuildArchiveIndex,
    archiveIndexStatus,
    maintenance,
    stats,
    backupError: () => adapter && adapter.backupError ? adapter.backupError() : null,
    maintenanceError: () => adapter && adapter.maintenanceError ? adapter.maintenanceError() : null,
    faults,
    snapshot: () => cloneJson(state),
  };
}

module.exports = { createJournalStore };
