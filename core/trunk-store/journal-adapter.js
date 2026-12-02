'use strict';

// Synthetic candidate for Design v10. Generic JSON journal storage: no trunk
// object names, no core-next dependency, no live wiring.

const fsReal = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { applyOpsInPlace, cloneJson, assertJson } = require('./cow-draft');

const JOURNAL_FORMAT = 'trunk-store.journal.v1';
const SNAPSHOT_FORMAT = 'trunk-store.snapshot.v1';
const DAILY_KEEP = 7;
const GENESIS = 'GENESIS';
const HELD = new Set();
const DIR_FSYNC_UNSUPPORTED = new Set(['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'EISDIR']);

function err(code, message) { const e = new Error(message || code); e.code = code; return e; }
function sha(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort()) out[k] = stable(value[k]);
    return out;
  }
  return value;
}
function hashJson(value) { return sha(JSON.stringify(stable(value))); }

function createJournalAdapter({
  dir,
  name = 'trunk',
  fs = fsReal,
  pid = process.pid,
  today = () => new Date().toISOString().slice(0, 10),
} = {}) {
  if (!dir) throw err('INVALID', 'dir required');

  const journal = path.join(dir, name + '.journal');
  const checkpoint = path.join(dir, name + '.checkpoint');
  const previousCheckpoint = path.join(dir, name + '.prev.checkpoint');
  const lock = path.join(dir, name + '.lock');
  const dailyDir = path.join(dir, 'daily');
  const archiveDir = path.join(dir, 'archive');
  const diagnosticsDir = path.join(dir, 'diagnostics');

  let lockFd = null;
  let closed = false;
  let poisoned = false;
  let seq = 0;
  let digest = GENESIS;
  let recoveredInfo = null;
  let backupErr = null;
  let maintenanceErr = null;
  let appendedBytes = 0;
  let checkpointSeq = 0;

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  takeLock();

  function takeLock() {
    const key = path.resolve(dir) + '|' + name + '|' + pid;
    if (HELD.has(key)) throw err('STORE_LOCKED', dir + ' is already open in this process');
    const fd = fs.openSync(lock, 'a+', 0o600);
    let r;
    try { r = spawnSync('flock', ['--nonblock', '--exclusive', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] }); }
    catch (e) { fs.closeSync(fd); throw err('STORE_LOCK_UNAVAILABLE', 'cannot run flock: ' + e.message); }
    if (r.error) { fs.closeSync(fd); throw err('STORE_LOCK_UNAVAILABLE', 'cannot run flock: ' + r.error.message); }
    if (r.status !== 0) { fs.closeSync(fd); throw err('STORE_LOCKED', 'another writer holds ' + lock); }
    lockFd = fd;
    HELD.add(key);
    try { fs.ftruncateSync(fd, 0); fs.writeSync(fd, String(pid)); } catch { /* diagnostic only */ }
  }

  function holdsLock() {
    if (lockFd === null) return false;
    try { return fs.fstatSync(lockFd).ino === fs.statSync(lock).ino; }
    catch { return false; }
  }

  function requireWritable() {
    if (closed) throw err('STORE_CLOSED');
    if (poisoned) throw err('STORE_REOPEN_REQUIRED', 'journal state is ambiguous; close and reopen before writing');
    if (!holdsLock()) throw err('STORE_LOCK_LOST', 'this writer no longer holds the lock in ' + dir);
  }

  function fsyncDir(d) {
    let fd = null;
    try {
      fd = fs.openSync(d, 'r');
      fs.fsyncSync(fd);
    } catch (e) {
      if (!DIR_FSYNC_UNSUPPORTED.has(e && e.code)) throw e;
    } finally {
      if (fd !== null) try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }

  function writeDurable(file, text, flag = 'w') {
    const fd = fs.openSync(file, flag, 0o600);
    try {
      const buf = Buffer.from(text);
      const wrote = fs.writeSync(fd, buf, 0, buf.length);
      if (wrote !== buf.length) throw err('STORE_WRITE_SHORT', 'short write: ' + wrote + '/' + buf.length);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }

  function forEachLineSync(file, onLine) {
    const fd = fs.openSync(file, 'r');
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    let carry = Buffer.alloc(0), carryOffset = 0, fileOffset = 0;
    try {
      for (;;) {
        const readOffset = fileOffset;
        const n = fs.readSync(fd, chunk, 0, chunk.length, null);
        if (!n) break;
        fileOffset += n;
        const nextOffset = carry.length ? carryOffset : readOffset;
        const next = carry.length ? Buffer.concat([carry, chunk.subarray(0, n)]) : Buffer.from(chunk.subarray(0, n));
        let start = 0;
        for (;;) {
          const nl = next.indexOf(10, start);
          if (nl < 0) break;
          if (onLine(next.subarray(start, nl).toString('utf8'), { offset: nextOffset + start, length: nl - start }) === false) return false;
          start = nl + 1;
        }
        carry = start < next.length ? Buffer.from(next.subarray(start)) : Buffer.alloc(0);
        carryOffset = nextOffset + start;
      }
      if (carry.length && onLine(carry.toString('utf8'), { offset: carryOffset, length: carry.length }) === false) return false;
      return true;
    } finally {
      fs.closeSync(fd);
    }
  }

  function snapshotText(state, snapSeq, headDigest) {
    assertJson(state);
    const body = JSON.stringify(state);
    const head = {
      format: SNAPSHOT_FORMAT,
      seq: Number(snapSeq || 0),
      headDigest: String(headDigest || GENESIS),
      length: Buffer.byteLength(body),
      sha256: sha(body),
    };
    return JSON.stringify(head) + '\n' + body;
  }

  function readSnapshotHeader(file) {
    let fd=null;
    try {
      fd=fs.openSync(file,'r');
      const chunks=[],buf=Buffer.allocUnsafe(4096);
      let total=0;
      for (;;) {
        const n=fs.readSync(fd,buf,0,buf.length,null);
        if(!n)break;
        const part=Buffer.from(buf.subarray(0,n)),nl=part.indexOf(10);
        if(nl>=0){chunks.push(part.subarray(0,nl));break}
        chunks.push(part);total+=n;
        if(total>64*1024)return{bad:'header-too-large'};
      }
      const raw=Buffer.concat(chunks).toString('utf8');
      if(!raw)return{bad:'header'};
      const head=JSON.parse(raw);
      if(!head||head.format!==SNAPSHOT_FORMAT||!Number.isSafeInteger(Number(head.seq))||Number(head.seq)<0)return{bad:'format'};
      return{seq:Number(head.seq||0),digest:String(head.headDigest||GENESIS),length:Number(head.length||0),head};
    } catch(e) {
      if(e&&e.code==='ENOENT')return{missing:true};
      return{bad:'header'};
    } finally { if(fd!==null)try{fs.closeSync(fd)}catch{} }
  }

  function readSnapshot(file) {
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); }
    catch (e) { if (e.code === 'ENOENT') return { missing: true }; return { bad: 'unreadable' }; }
    const nl = raw.indexOf('\n');
    if (nl < 0) return { bad: 'header' };
    let head;
    try { head = JSON.parse(raw.slice(0, nl)); } catch { return { bad: 'header' }; }
    const body = raw.slice(nl + 1);
    if (!head || head.format !== SNAPSHOT_FORMAT) return { bad: 'format' };
    if (Number(head.length) !== Buffer.byteLength(body) || head.sha256 !== sha(body)) return { bad: 'checksum' };
    let state;
    try { state = JSON.parse(body); assertJson(state); } catch { return { bad: 'body' }; }
    return { state, seq: Number(head.seq || 0), digest: String(head.headDigest || GENESIS) };
  }

  function frameFor(nextSeq, prevDigest, ops) {
    const normalizedOps = cloneJson(ops);
    const core = {
      format: JOURNAL_FORMAT,
      seq: Number(nextSeq),
      prevDigest: String(prevDigest),
      ops: normalizedOps,
      opsDigest: hashJson(normalizedOps),
    };
    return { ...core, frameDigest: hashJson(core) };
  }

  function validateFrame(frame) {
    if (!frame || frame.format !== JOURNAL_FORMAT || !Number.isSafeInteger(Number(frame.seq)) || Number(frame.seq) <= 0) return 'format';
    if (!Array.isArray(frame.ops) || frame.opsDigest !== hashJson(frame.ops)) return 'ops';
    const core = {
      format: frame.format,
      seq: Number(frame.seq),
      prevDigest: String(frame.prevDigest),
      ops: frame.ops,
      opsDigest: frame.opsDigest,
    };
    if (frame.frameDigest !== hashJson(core)) return 'checksum';
    return null;
  }

  function readJournalLines() {
    let raw = '';
    try { raw = fs.readFileSync(journal, 'utf8'); }
    catch (e) { if (e.code === 'ENOENT') return { raw: '', rows: [], trailingPartial: false }; throw e; }

    const rows = [];
    let offset = 0;
    const pieces = raw.split('\n');
    const trailingPartial = raw.length > 0 && !raw.endsWith('\n');
    const completeCount = trailingPartial ? pieces.length - 1 : pieces.length - 1;
    for (let i = 0; i < completeCount; i++) {
      const line = pieces[i];
      const bytes = Buffer.byteLength(line + '\n');
      if (line) rows.push({ line, start: offset, end: offset + bytes });
      offset += bytes;
    }
    return { raw, rows, trailingPartial, partialStart: offset };
  }

  function scanJournalLines(onLine) {
    let fd;
    try { fd = fs.openSync(journal, 'r'); }
    catch (e) { if (e.code === 'ENOENT') return { size: 0, trailingPartial: false, partialStart: 0 }; throw e; }
    const size = fs.fstatSync(fd).size;
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    let carry = Buffer.alloc(0);
    let position = 0;
    let carryStart = 0;
    try {
      for (;;) {
        const n = fs.readSync(fd, chunk, 0, chunk.length, null);
        if (!n) break;
        position += n;
        const next = carry.length ? Buffer.concat([carry, chunk.subarray(0, n)]) : Buffer.from(chunk.subarray(0, n));
        const base = carryStart;
        let start = 0;
        for (;;) {
          const nl = next.indexOf(10, start);
          if (nl < 0) break;
          const row = { line: next.subarray(start, nl).toString('utf8'), start: base + start, end: base + nl + 1, size };
          if (onLine(row) === false) return { size, trailingPartial: false, partialStart: row.end, stopped: true };
          start = nl + 1;
        }
        carry = start < next.length ? Buffer.from(next.subarray(start)) : Buffer.alloc(0);
        carryStart = position - carry.length;
      }
    } finally {
      fs.closeSync(fd);
    }
    return { size, trailingPartial: carry.length > 0, partialStart: carryStart };
  }

  function quarantineTail(start, reason) {
    const size = fs.statSync(journal).size;
    if (start >= size) return;
    fs.mkdirSync(diagnosticsDir, { recursive: true, mode: 0o700 });
    const tail = Buffer.alloc(size - start);
    const rfd = fs.openSync(journal, 'r');
    try { fs.readSync(rfd, tail, 0, tail.length, start); } finally { fs.closeSync(rfd); }
    const file = path.join(diagnosticsDir, name + '.tail-' + Date.now() + '.bad');
    writeDurable(file, tail);
    const fd = fs.openSync(journal, 'r+');
    try { fs.ftruncateSync(fd, start); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fsyncDir(dir);
    recoveredInfo = {
      from: 'journal_tail',
      reason,
      openedSequence: seq,
      lostAfterSequence: seq,
      diagnostic: file,
    };
  }

  function chooseBase(emptyState) {
    // The current checkpoint is the authority. Do not parse the previous checkpoint
    // unless recovery is actually needed: production snapshots can be hundreds of MB,
    // and parsing both plus cloning the winner multiplies cold-start heap for no value.
    const a = readSnapshot(checkpoint);
    if (a.state) return { state: a.state, seq: a.seq, digest: a.digest, source: 'checkpoint' };
    const b = readSnapshot(previousCheckpoint);
    if (b.state) {
      recoveredInfo = { from: 'previous_checkpoint', reason: a.missing ? 'current checkpoint missing' : a.bad, openedSequence: b.seq, lostAfterSequence: b.seq };
      return { state: b.state, seq: b.seq, digest: b.digest, source: 'previous_checkpoint' };
    }
    if (!a.missing && a.bad && !b.missing && b.bad) throw err('STORE_CORRUPT', 'both checkpoints unreadable');
    return { state: cloneJson(emptyState), seq: 0, digest: GENESIS, source: 'empty' };
  }

  function load(emptyState) {
    if (closed) throw err('STORE_CLOSED');
    assertJson(emptyState);
    recoveredInfo = null;
    const base = chooseBase(emptyState);
    let state = base.state;
    seq = base.seq;
    digest = base.digest;
    checkpointSeq = base.seq;

    let futureCount = 0;
    const info = scanJournalLines(row => {
      if (!row.line) return;
      let frame;
      try { frame = JSON.parse(row.line); }
      catch {
        if (row.end === row.size) { quarantineTail(row.start, 'journal tail json'); return false; }
        throw err('STORE_CORRUPT', 'invalid journal json before tail');
      }
      const bad = validateFrame(frame);
      if (bad) {
        if (row.end === row.size) { quarantineTail(row.start, 'journal tail ' + bad); return false; }
        throw err('STORE_CORRUPT', 'invalid journal frame before tail: ' + bad);
      }
      if (Number(frame.seq) <= seq) return;
      if (Number(frame.seq) !== seq + 1) throw err('STORE_CORRUPT', 'journal sequence gap at ' + frame.seq + ', expected ' + (seq + 1));
      if (String(frame.prevDigest) !== String(digest)) throw err('STORE_CORRUPT', 'journal digest chain break at ' + frame.seq);
      try { applyOpsInPlace(state, frame.ops); }
      catch (e) { throw err('STORE_CORRUPT', 'journal replay failed at ' + frame.seq + ': ' + e.message); }
      seq = Number(frame.seq);
      digest = String(frame.frameDigest);
      futureCount += 1;
    });

    if (info.trailingPartial) quarantineTail(info.partialStart, 'journal partial tail');

    if (futureCount) {
      try { assertJson(state); }
      catch (e) { throw err('STORE_CORRUPT', 'journal replay produced non-JSON state: ' + e.message); }
    }

    return { state, seq, digest, recovered: recoveredInfo };
  }

  function commit({ seq: nextSeq, prevDigest, ops } = {}) {
    requireWritable();
    if (Number(nextSeq) !== seq + 1) throw err('STORE_SEQUENCE', 'commit seq ' + nextSeq + ' expected ' + (seq + 1));
    if (String(prevDigest) !== String(digest)) throw err('STORE_SEQUENCE', 'prevDigest mismatch');
    const frame = frameFor(nextSeq, prevDigest, ops);
    const line = JSON.stringify(frame) + '\n';
    const existed = fs.existsSync(journal);
    const startSize = existed ? fs.statSync(journal).size : 0;
    let fd = null;
    try {
      fd = fs.openSync(journal, 'a', 0o600);
      const buf = Buffer.from(line);
      const wrote = fs.writeSync(fd, buf, 0, buf.length);
      if (wrote !== buf.length) throw err('STORE_WRITE_SHORT', 'short journal write: ' + wrote + '/' + buf.length);
      fs.fsyncSync(fd);
      if (!existed) fsyncDir(dir);
    } catch (e) {
      poisoned = true;
      // A synchronous write/fsync error returned to the caller: best-effort restore
      // the pre-transaction journal boundary. If the process dies instead, load()
      // independently decides whether the tail is a complete commit or a bad tail.
      try {
        if (fd !== null) { fs.ftruncateSync(fd, startSize); fs.fsyncSync(fd); }
        else if (fs.existsSync(journal)) {
          const rfd = fs.openSync(journal, 'r+');
          try { fs.ftruncateSync(rfd, startSize); fs.fsyncSync(rfd); } finally { fs.closeSync(rfd); }
        }
      } catch { /* remain poisoned; reopen/recovery is mandatory */ }
      throw e;
    } finally {
      if (fd !== null) try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    seq = Number(frame.seq);
    digest = frame.frameDigest;
    appendedBytes += Buffer.byteLength(line);
    return { seq, digest, appendedBytes: Buffer.byteLength(line) };
  }

  function writeSnapshotAtomic(file, state, snapSeq, headDigest) {
    const tmp = file + '.tmp-' + pid + '-' + Date.now();
    writeDurable(tmp, snapshotText(state, snapSeq, headDigest));
    fs.renameSync(tmp, file);
    fsyncDir(path.dirname(file));
  }

  function parseAllFramesStrict() {
    const info = readJournalLines();
    if (info.trailingPartial) throw err('STORE_CORRUPT', 'cannot compact with partial journal tail');
    const out = [];
    for (const row of info.rows) {
      let frame;
      try { frame = JSON.parse(row.line); } catch { throw err('STORE_CORRUPT', 'journal json'); }
      const bad = validateFrame(frame);
      if (bad) throw err('STORE_CORRUPT', 'journal frame ' + bad);
      out.push({ frame, line: row.line + '\n' });
    }
    return out;
  }

  function compactJournal(keepAfterSeq) {
    const tmp=journal+'.compact-'+pid+'-'+Date.now();
    let fd=null;
    try{
      fd=fs.openSync(tmp,'w',0o600);
      const info=scanJournalLines(row=>{
        if(!row.line)return;
        let frame;try{frame=JSON.parse(row.line)}catch{throw err('STORE_CORRUPT','journal json')}
        const bad=validateFrame(frame);if(bad)throw err('STORE_CORRUPT','journal frame '+bad);
        if(Number(frame.seq)<=Number(keepAfterSeq||0))return;
        const buf=Buffer.from(row.line+'\n'),wrote=fs.writeSync(fd,buf,0,buf.length);
        if(wrote!==buf.length)throw err('STORE_WRITE_SHORT','short compact write: '+wrote+'/'+buf.length);
      });
      if(info.trailingPartial)throw err('STORE_CORRUPT','cannot compact with partial journal tail');
      fs.fsyncSync(fd);fs.closeSync(fd);fd=null;
      fs.renameSync(tmp,journal);fsyncDir(dir);
    }catch(e){
      if(fd!==null)try{fs.closeSync(fd)}catch{}
      try{if(fs.existsSync(tmp))fs.unlinkSync(tmp)}catch{}
      throw e;
    }
  }

  function checkpointMaintenance(previousRoot, previousSeq, previousDigest) {
    if (!previousRoot || Number(previousSeq) <= 0) return false;
    const cur = readSnapshotHeader(checkpoint);
    if (!cur.bad && !cur.missing && Number(cur.seq) >= Number(previousSeq)) return false;
    const tmp = checkpoint + '.next-' + pid + '-' + Date.now();
    writeDurable(tmp, snapshotText(previousRoot, previousSeq, previousDigest));
    if (fs.existsSync(checkpoint)) fs.renameSync(checkpoint, previousCheckpoint);
    fs.renameSync(tmp, checkpoint);
    fsyncDir(dir);
    checkpointSeq = Number(previousSeq);

    const prev = readSnapshotHeader(previousCheckpoint);
    if (!prev.bad && !prev.missing) compactJournal(prev.seq);
    return true;
  }

  function dailyMaintenance(currentRoot, currentSeq, currentDigest) {
    fs.mkdirSync(dailyDir, { recursive: true, mode: 0o700 });
    const day = String(today());
    const file = path.join(dailyDir, name + '-' + day + '.snapshot');
    let wrote = false;
    if (!fs.existsSync(file)) {
      writeSnapshotAtomic(file, currentRoot, currentSeq, currentDigest);
      wrote = true;
    }
    const all = fs.readdirSync(dailyDir).filter(f => f.startsWith(name + '-') && f.endsWith('.snapshot')).sort();
    for (const f of all.slice(0, Math.max(0, all.length - DAILY_KEEP))) fs.unlinkSync(path.join(dailyDir, f));
    fsyncDir(dailyDir);
    return wrote;
  }

  function maintenance({ currentRoot, previousRoot, seq: currentSeq, previousSeq, digest: currentDigest, previousDigest } = {}) {
    requireWritable();
    let cp = false, daily = false;
    maintenanceErr = null;
    try {
      cp = checkpointMaintenance(previousRoot, previousSeq, previousDigest);
    } catch (e) {
      maintenanceErr = { at: String(today()), message: String(e && e.message || e), code: e && e.code || null };
    }
    try {
      daily = dailyMaintenance(currentRoot, currentSeq, currentDigest);
      backupErr = null;
    } catch (e) {
      backupErr = { at: String(today()), message: String(e && e.message || e), code: e && e.code || null };
    }
    return { checkpoint: cp, daily, maintenanceError: maintenanceErr, backupError: backupErr };
  }

  const ARCHIVE_INDEX_FORMAT = 'trunk-store.archive-index.v1';
  const archiveFile = collection => path.join(archiveDir, collection + '.jsonl');
  const archiveIndexFile = collection => path.join(archiveDir, collection + '.index.json');
  const refIndexKey = (coll, key) => String(coll || '') + '\u0000' + String(key || '');

  function sourceStamp(file) {
    try {
      const st = fs.statSync(file);
      return { size: Number(st.size || 0), mtimeMs: Number(st.mtimeMs || 0) };
    } catch (e) {
      if (e && e.code === 'ENOENT') return { size: 0, mtimeMs: 0 };
      throw e;
    }
  }

  function emptyArchiveIndex(collection, source = { size: 0, mtimeMs: 0 }) {
    return {
      format: ARCHIVE_INDEX_FORMAT,
      collection: String(collection),
      source: { size: Number(source.size) || 0, mtimeMs: Number(source.mtimeMs) || 0 },
      byId: {}, byThing: {}, byRef: {}, byKind: {}, factText: {},
      count: 0, unreadable: 0,
    };
  }

  function pushLoc(bag, key, loc) {
    if (!key) return;
    if (!bag[key]) bag[key] = [];
    bag[key].push(loc);
  }

  function addArchiveIndexRow(index, item, offset, length) {
    if (!item || typeof item !== 'object') return;
    const loc = [Number(offset) || 0, Number(length) || 0], id = String(item.id || '');
    if (id) index.byId[id] = loc;
    if (item.thingId) pushLoc(index.byThing, String(item.thingId), loc);
    if (item.kind) pushLoc(index.byKind, String(item.kind), loc);
    for (const change of Array.isArray(item.changes) ? item.changes : []) {
      if (!change || !change.ref) continue;
      const coll = String(change.ref.coll || ''), key = String(change.ref.key || '');
      if (!coll || !key) continue;
      pushLoc(index.byRef, refIndexKey(coll, key), loc);
      if (coll === 'thing') {
        const value = change.after !== undefined && change.after !== '__ABSENT__' ? change.after : change.before;
        let txt = '';
        try { txt = JSON.stringify(value || {}).toLowerCase(); } catch { /* ignore */ }
        if (txt) {
          const rk = refIndexKey(coll, key);
          index.factText[rk] = (index.factText[rk] ? index.factText[rk] + '\n' : '') + txt;
        }
      }
    }
    index.count = Number(index.count || 0) + 1;
  }

  function writeArchiveIndex(collection, index) {
    fs.mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
    const file = archiveIndexFile(collection), tmp = file + '.tmp-' + pid + '-' + Date.now();
    writeDurable(tmp, JSON.stringify(index));
    fs.renameSync(tmp, file);
    fsyncDir(archiveDir);
  }

  function loadArchiveIndex(collection) {
    const source = sourceStamp(archiveFile(collection));
    let index;
    try { index = JSON.parse(fs.readFileSync(archiveIndexFile(collection), 'utf8')); }
    catch { return null; }
    if (!index || index.format !== ARCHIVE_INDEX_FORMAT || index.collection !== String(collection)) return null;
    if (Number(index.source && index.source.size) !== source.size || Number(index.source && index.source.mtimeMs) !== source.mtimeMs) return null;
    return index;
  }

  function rebuildArchiveIndex(collection) {
    if (!/^[A-Za-z0-9_-]+$/.test(String(collection))) throw err('INVALID', 'archive name');
    const file = archiveFile(collection), before = sourceStamp(file), index = emptyArchiveIndex(collection, before);
    if (before.size) {
      forEachLineSync(file, (line, meta) => {
        if (!line) return;
        try { addArchiveIndexRow(index, JSON.parse(line), meta.offset, meta.length); }
        catch { index.unreadable += 1; }
      });
    }
    const after = sourceStamp(file);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw err('ARCHIVE_CHANGED', 'archive changed while index was rebuilding');
    index.source = after;
    writeArchiveIndex(collection, index);
    return { rebuilt: true, count: index.count, unreadable: index.unreadable, source: after };
  }

  function archiveIndexStatus(collection) {
    const source = sourceStamp(archiveFile(collection)), index = loadArchiveIndex(collection);
    return {
      collection: String(collection), indexed: !!index,
      sourceSize: source.size, indexedCount: index ? Number(index.count || 0) : 0,
      unreadable: index ? Number(index.unreadable || 0) : 0,
      indexFile: archiveIndexFile(collection),
    };
  }
  function archiveCollections() {
    try {
      return fs.readdirSync(archiveDir).filter(f=>f.endsWith('.jsonl')).map(f=>f.slice(0,-6)).filter(x=>/^[A-Za-z0-9_-]+$/.test(x)).sort();
    } catch (e) {
      if(e&&e.code==='ENOENT')return [];
      throw e;
    }
  }

  function readIndexedLocations(collection, locations) {
    const file = archiveFile(collection), items = [], seen = new Set();
    let unreadable = 0;
    if (!fs.existsSync(file)) return { items, unreadable };
    const fd = fs.openSync(file, 'r');
    try {
      for (const loc of Array.isArray(locations) ? locations : []) {
        const offset = Number(loc && loc[0]), length = Number(loc && loc[1]);
        if (!Number.isFinite(offset) || !Number.isFinite(length) || length < 1) continue;
        const lk = offset + ':' + length;
        if (seen.has(lk)) continue;
        seen.add(lk);
        const buf = Buffer.allocUnsafe(length), n = fs.readSync(fd, buf, 0, length, offset);
        if (n !== length) { unreadable += 1; continue; }
        try { items.push(JSON.parse(buf.toString('utf8'))); }
        catch { unreadable += 1; }
      }
    } finally { fs.closeSync(fd); }
    return { items, unreadable };
  }

  function readArchiveById(collection, id) {
    if (sourceStamp(archiveFile(collection)).size === 0) return { items: [], unreadable: 0 };
    const index = loadArchiveIndex(collection);
    if (!index) return null;
    const loc = index.byId && index.byId[String(id || '')];
    return loc ? readIndexedLocations(collection, [loc]) : { items: [], unreadable: index.unreadable || 0 };
  }

  function readArchiveByThing(collection, thingId) {
    if (sourceStamp(archiveFile(collection)).size === 0) return { items: [], unreadable: 0 };
    const index = loadArchiveIndex(collection);
    if (!index) return null;
    return readIndexedLocations(collection, (index.byThing && index.byThing[String(thingId || '')]) || []);
  }

  function readArchiveByRef(collection, coll, key) {
    if (sourceStamp(archiveFile(collection)).size === 0) return { items: [], unreadable: 0 };
    const index = loadArchiveIndex(collection);
    if (!index) return null;
    return readIndexedLocations(collection, (index.byRef && index.byRef[refIndexKey(coll, key)]) || []);
  }

  function readArchiveByKinds(collection, kinds) {
    if (sourceStamp(archiveFile(collection)).size === 0) return { items: [], unreadable: 0 };
    const index = loadArchiveIndex(collection);
    if (!index) return null;
    const locations = [];
    for (const kind of Array.isArray(kinds) ? kinds : []) locations.push(...((index.byKind && index.byKind[String(kind)]) || []));
    return readIndexedLocations(collection, locations);
  }

  function searchArchiveFactText(collection, coll, needle, { limit = 2000 } = {}) {
    if (sourceStamp(archiveFile(collection)).size === 0) return { ids: [], unreadable: 0, omitted: 0 };
    const index = loadArchiveIndex(collection);
    if (!index) return null;
    const q = String(needle || '').toLowerCase(), max = Math.max(1, Math.min(10000, Number(limit) || 2000));
    const ids = [], prefix = String(coll || '') + '\u0000';
    if (!q) return { ids, unreadable: index.unreadable || 0, omitted: 0 };
    for (const [rk, txt] of Object.entries(index.factText || {})) {
      if (!rk.startsWith(prefix) || !String(txt || '').includes(q)) continue;
      ids.push(rk.slice(prefix.length));
      if (ids.length >= max) break;
    }
    return { ids, unreadable: index.unreadable || 0, omitted: ids.length >= max ? 1 : 0 };
  }

  function appendArchive(collection, items) {
    requireWritable();
    if (!/^[A-Za-z0-9_-]+$/.test(String(collection))) throw err('INVALID', 'archive name');
    fs.mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
    const file = archiveFile(collection), beforeSource = sourceStamp(file);
    let index = loadArchiveIndex(collection);
    if (!index && beforeSource.size > 0) {
      rebuildArchiveIndex(collection);
      index = loadArchiveIndex(collection);
    }
    if (!index && beforeSource.size === 0) index = emptyArchiveIndex(collection, beforeSource);
    const incoming = Array.isArray(items) ? items : [], wanted = new Set(incoming.map(x => x && x.id).filter(Boolean));
    const already = wanted.size ? verifyArchiveIds(collection, wanted) : new Set();
    const pending = incoming.filter(x => !x || !x.id || !already.has(x.id));
    if (!pending.length) return;
    let lead = '';
    try {
      const size = fs.statSync(file).size;
      if (size > 0) {
        const rfd = fs.openSync(file, 'r');
        try {
          const b = Buffer.alloc(1);
          fs.readSync(rfd, b, 0, 1, size - 1);
          if (b[0] !== 10) lead = '\n';
        } finally { fs.closeSync(rfd); }
      }
    } catch (e) { if (e.code !== 'ENOENT') throw e; }

    const fd = fs.openSync(file, 'a', 0o600);
    let offset = beforeSource.size;
    try {
      if (lead) { fs.writeSync(fd, lead); offset += Buffer.byteLength(lead); }
      for (const item of pending) {
        const line = JSON.stringify(item), buf = Buffer.from(line + '\n');
        fs.writeSync(fd, buf, 0, buf.length);
        if (index) addArchiveIndexRow(index, item, offset, Buffer.byteLength(line));
        offset += buf.length;
      }
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fsyncDir(archiveDir);
    if (index) {
      index.source = sourceStamp(file);
      writeArchiveIndex(collection, index);
    }
  }

  function scanArchive(collection, visitor) {
    if (!/^[A-Za-z0-9_-]+$/.test(String(collection))) throw err('INVALID', 'archive name');
    if (typeof visitor !== 'function') throw err('INVALID', 'archive visitor required');
    const file = archiveFile(collection);
    if (!fs.existsSync(file)) return { scanned: 0, unreadable: 0, stopped: false };
    let scanned = 0, unreadable = 0, stopped = false;
    forEachLineSync(file, line => {
      if (!line) return;
      try {
        const item = JSON.parse(line); scanned += 1;
        if (visitor(item) === false) { stopped = true; return false; }
      } catch { unreadable += 1; }
    });
    return { scanned, unreadable, stopped };
  }

  function readArchive(collection, pred = () => true) {
    if (!/^[A-Za-z0-9_-]+$/.test(String(collection))) throw err('INVALID', 'archive name');
    const file = archiveFile(collection);
    if (!fs.existsSync(file)) return { items: [], unreadable: 0 };
    const items = [];
    let unreadable = 0;
    forEachLineSync(file, line => {
      if (!line) return;
      try {
        const item = JSON.parse(line);
        if (pred(item)) items.push(item);
      } catch { unreadable += 1; }
    });
    return { items, unreadable };
  }

  function verifyArchiveIds(collection, ids) {
    if (!/^[A-Za-z0-9_-]+$/.test(String(collection))) throw err('INVALID', 'archive name');
    const wanted = ids instanceof Set ? ids : new Set(ids || []), found = new Set(), index = loadArchiveIndex(collection);
    if (index) {
      for (const id of wanted) if (index.byId && index.byId[String(id)]) found.add(id);
      return found;
    }
    const file = archiveFile(collection);
    if (!fs.existsSync(file)) return found;
    forEachLineSync(file, line => {
      if (!line) return;
      try {
        const item = JSON.parse(line);
        if (item && wanted.has(item.id)) found.add(item.id);
      } catch { /* readArchive reports malformed lines; verification fails closed below */ }
    });
    return found;
  }

  function close() {
    if (closed) return;
    closed = true;
    HELD.delete(path.resolve(dir) + '|' + name + '|' + pid);
    if (lockFd !== null) {
      try { fs.closeSync(lockFd); } catch { /* ignore */ }
      lockFd = null;
    }
  }

  return {
    load,
    commit,
    maintenance,
    appendArchive,
    readArchive,
    scanArchive,
    readArchiveById,
    readArchiveByThing,
    readArchiveByRef,
    readArchiveByKinds,
    searchArchiveFactText,
    rebuildArchiveIndex,
    archiveIndexStatus,
    archiveCollections,
    verifyArchiveIds,
    close,
    recovered: () => recoveredInfo,
    backupError: () => backupErr,
    maintenanceError: () => maintenanceErr,
    stats: () => ({ seq, digest, appendedBytes, poisoned, checkpointSeq }),
    files: { journal, checkpoint, previousCheckpoint, lock, daily: dailyDir, archive: archiveDir, diagnostics: diagnosticsDir },
  };
}

module.exports = { createJournalAdapter, JOURNAL_FORMAT, SNAPSHOT_FORMAT, DAILY_KEEP, GENESIS };
