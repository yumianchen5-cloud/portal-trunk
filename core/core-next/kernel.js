'use strict';

// core-next/kernel.js — the trunk's single write path.
// It holds no data: the storage layer (trunk-store/) is handed in as `store` and keeps
// the house's data; this file only decides what may change and how.
// Knows slots, never names. Features register what kind of things they hold,
// their own lifecycle, which common capabilities they CAN use, their line types
// and their own rules. Humans decide, as data, everything else.
//
// One rule for every write (#3a2069da §2): the store holds two planes in one transaction.
//   fact plane   — what the house is now: identities, rooms, grants, settings, keys, things, lines, receipts…
//                  Every fact has a stable address ref = {coll, key}; it is only ever written by apply().
//   commit plane — the bookkeeping that makes a commit and its effects hold: the event record itself,
//                  seq / ids, idempotent requests, intents, archive / recovery notes.
// Everything goes through commit(origin, body), the one place this file opens a transaction.
// A commit whose fact changes are not empty carries exactly one event, and that event lists them:
// {ref, before, after}, where before/after is the fact's value or ABSENT (null — a fact is never null).

const crypto = require('crypto');
const { decide, relationTypeBetween, canSignIn, privacyOf } = require('./access');
const { createEventReader } = require('./events');
const { BUILTIN, BUILTIN_IDS, INPUT, INPUT_IDS, BUILTIN_SETTINGS } = require('./capabilities');

function err(code, msg) { const e = new Error(msg || code); e.code = code; return e; }
function txt(v, label) { const s = String(v == null ? '' : v).trim(); if (!s) throw err('INVALID', label + ' required'); return s; }
function digest(v) { return crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex'); }
function utf8Digest(v) { return crypto.createHash('sha256').update(String(v), 'utf8').digest('hex'); }
const KEY_SCHEMES = Object.freeze(['json-sha256','sha256-utf8']);
function keyFingerprint(plaintext, scheme='json-sha256') {
  if (!KEY_SCHEMES.includes(scheme)) throw err('INVALID','unknown key fingerprint scheme');
  return scheme === 'sha256-utf8' ? utf8Digest(plaintext) : digest(String(plaintext || ''));
}
function cloneJsonData(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
const STRUCT_KINDS = Object.freeze(['human', 'ai']);
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_BACKOFF = Object.freeze([60_000, 300_000, 1_800_000, 7_200_000]);
function retryConfig(maxAttempts = DEFAULT_MAX_ATTEMPTS, backoff = DEFAULT_BACKOFF) {
  const n = Number(maxAttempts);
  if (!Number.isInteger(n) || n < 1) throw err('INVALID', 'maxAttempts must be a positive integer');
  if (!Array.isArray(backoff) || backoff.length !== n - 1 || backoff.some(x => !Number.isFinite(Number(x)) || Number(x) < 0)) throw err('INVALID', 'backoff length must equal maxAttempts-1');
  return Object.freeze({ maxAttempts: n, backoff: Object.freeze(backoff.map(Number)) });
}

// ---------- the fact plane: where each kind of fact lives and its own key ----------
const ABSENT = null;
const settingKey = r => [r.specId, r.scope.kind, r.scope.id || '', (r.about && r.about.featureId) || '', (r.about && r.about.roomId) || ''].join('|');
const inWorld = name => ({ get: s => s.world[name], set: (s, v) => { s.world[name] = v; } });
const FACTS = Object.freeze({
  identity: { ...inWorld('identities'), key: r => r.id },
  state: { ...inWorld('states'), key: r => r.id },
  room: { ...inWorld('rooms'), key: r => r.id },
  relationType: { ...inWorld('relationTypes'), key: r => r.id },
  lineType: { ...inWorld('lineTypes'), key: r => r.id },
  relation: { ...inWorld('relations'), key: r => r.id },
  placement: { ...inWorld('placements'), key: r => r.featureId + '|' + r.roomId },
  controlGrant: { ...inWorld('controlGrants'), key: r => r.subject },
  houseGrant: { ...inWorld('houseGrants'), key: r => r.subject + '|' + r.roomId },
  key: { ...inWorld('keys'), key: r => r.id, sealed: ['fingerprint'] },
  credential: { ...inWorld('credentials'), key: r => r.id, sealed: ['credentialRef'] },
  setting: { ...inWorld('settings'), key: settingKey },
  occurrence: { get: s => s.occurrences, set: (s, v) => { s.occurrences = v; }, key: r => r.id },
  receipt: { get: s => s.receipts, set: (s, v) => { s.receipts = v; }, key: r => r.eventId + '|' + r.recipientId },
  thing: { map: s => s.things, key: r => r.id },
  line: { map: s => s.lines, key: r => r.id },
});
function factAt(s, coll, key, F = FACTS[coll]) {
  if (F.map) { const m = F.map(s) || {}; return Object.prototype.hasOwnProperty.call(m, key) ? m[key] : ABSENT; }
  return F.get(s).find(r => F.key(r) === key) || ABSENT;
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// Authentication material lives only in the fact itself, never in the commit history that others may read
// (#e8: events never carry a credential ref). A change still says that it changed — not what it was.
const SEALED = '(sealed)';
function sealed(F, v) {
  const fields = F.sealed;
  if (!fields || v === ABSENT) return v;
  const out = { ...v }; for (const f of fields) if (f in out) out[f] = SEALED;
  return out;
}

function createKernel({ store, clock = () => new Date().toISOString(), authenticate } = {}) {
  if (!store) throw err('INVALID', 'store required');
  if (typeof authenticate !== 'function') throw err('INVALID', 'authenticate required');

  const features = new Map();      // code registrations
  const capabilities = new Map();  // capId -> { id, consumer? }
  const channels = new Map();      // delivery channels plugged in from outside: id -> consumer
  const verifiers = new Map();     // login verifiers plugged in from outside: id -> verify(proof) => { credentialRef } | null
  const timeRules = new Map();     // how a repeat rule turns into dates, plugged in from outside: id -> slots(rule, from, to) => ['YYYY-MM-DD', ...]
  for (const id of BUILTIN_IDS) { const rp = retryConfig(); capabilities.set(id, Object.freeze({ id, consumer: null, builtin: true, ...rp })); }
  const domains = new Map();       // registered domains: id -> { id, validate, ops }
  const domainKinds = new Map();   // 'domain:'+id -> its fact kind (records live in s.domains[id], keyed by their id)
  const kindOf = coll => FACTS[coll] || domainKinds.get(coll) || null;

  // ---------- settings: one slot — "whose is this". Code declares which settings exist; values are data. ----------
  const specs = new Map();
  const SCOPES = Object.freeze(['identity', 'room', 'house']);
  const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
  const strList = v => Array.isArray(v) && v.every(x => typeof x === 'string');
  function addSpec(sp) { if (specs.has(sp.id)) throw err('DUPLICATE', 'setting ' + sp.id); specs.set(sp.id, Object.freeze(sp)); }
  function registerSettingSpec(raw) {
    const p = raw && typeof raw === 'object' ? raw : {};
    const id = txt(p.id, 'setting id');
    const scopes = Array.isArray(p.scopes) ? [...new Set(p.scopes.map(x => txt(x, 'setting scope')))] : [txt(p.scope, 'setting scope')];
    if (!scopes.length || scopes.some(x => !SCOPES.includes(x))) throw err('INVALID', 'setting scope');
    const declaredBy = p.declaredBy && typeof p.declaredBy === 'object'
      ? { kind: txt(p.declaredBy.kind, 'declaredBy.kind'), id: txt(p.declaredBy.id, 'declaredBy.id') }
      : { kind: 'setting', id };
    const options = Array.isArray(p.options) ? cloneJsonData(p.options) : null;
    const validate = typeof p.validate === 'function' ? p.validate : (v => v !== undefined && (!options || options.some(o => same(o, v))));
    const sp = {
      id, declaredBy, scopes: Object.freeze(scopes), about: null, appliesTo: () => true,
      default: p.default === undefined ? null : cloneJsonData(p.default),
      options: options ? Object.freeze(options) : null,
      validate
    };
    addSpec(sp);
    return Object.freeze({ id: sp.id, declaredBy: { ...sp.declaredBy }, scopes: [...sp.scopes], default: cloneJsonData(sp.default) });
  }
  // a capability's switch belongs to the room the feature sits in
  const switchSpec = (capId, kind, defaultEnabled = false) => ({ id: capId, declaredBy: { kind, id: capId }, scopes: ['room'], about: 'feature',
    appliesTo: f => f.capabilities[capId] === true, default: { enabled: !!defaultEnabled, params: {} },
    validate: v => isObj(v) && typeof v.enabled === 'boolean' && (v.params == null || isObj(v.params)) });
  addSpec(switchSpec(BUILTIN.PROJECTION, 'trunk'));
  // what gets pushed to someone enters their mind: each identity's own, human or AI alike
  addSpec({ id: BUILTIN.DELIVERY, declaredBy: { kind: 'trunk', id: BUILTIN.DELIVERY }, scopes: ['identity'], about: 'feature',
    appliesTo: f => f.capabilities[BUILTIN.DELIVERY] === true, default: { enabled: false, channels: [], fromRelationTypes: null, events: null },
    validate: v => isObj(v) && typeof v.enabled === 'boolean' && strList(v.channels) && (v.fromRelationTypes == null || strList(v.fromRelationTypes)) && (v.events == null || strList(v.events)) });
  addSpec({ id: BUILTIN_SETTINGS.VIEW, declaredBy: { kind: 'trunk', id: BUILTIN_SETTINGS.VIEW }, scopes: ['identity'], about: 'feature',
    appliesTo: () => true, default: { hidden: false }, validate: v => isObj(v) && typeof v.hidden === 'boolean' });
  // a feature's own settings: the trunk knows only that they exist and whose they are, never what they mean
  function featureSpecs(f) {
    for (const [id, sp] of specs) if (sp.declaredBy.kind === 'feature' && sp.declaredBy.id === f.id) specs.delete(id);
    for (const d of f.settings) addSpec({ id: f.id + '/' + d.key, declaredBy: { kind: 'feature', id: f.id }, scopes: [d.scope], about: 'feature',
      appliesTo: x => x.id === f.id, default: d.default,
      validate: v => v !== undefined && (!d.options || d.options.some(o => JSON.stringify(o) === JSON.stringify(v))) && (!d.validate || d.validate(v) === true) });
  }
  const sameAbout = (a, b) => ((a && a.featureId) || null) === ((b && b.featureId) || null) && ((a && a.roomId) || null) === ((b && b.roomId) || null);
  function settingRec(w, specId, scope, about) {
    return w.settings.find(x => x.specId === specId && x.scope.kind === scope.kind && (x.scope.id || null) === (scope.id || null) && sameAbout(x.about, about)) || null;
  }
  function settingValue(w, specId, scope, about) {
    const r = settingRec(w, specId, scope, about), sp = specs.get(specId);
    return cloneJsonData(r ? r.value : (sp ? sp.default : null));
  }

  // ---------- registration (code) ----------
  function registerCapability({ id, owner = null, consumer = null, validateFeature = null, subjectOf = null, targets = null, defaultEnabled = false, maxAttempts = DEFAULT_MAX_ATTEMPTS, backoff = DEFAULT_BACKOFF }) {
    const cid = txt(id, 'capability id');
    if (capabilities.has(cid)) throw err('DUPLICATE', 'capability ' + cid);
    const capabilityOwner = owner == null ? null : txt(owner, 'capability owner');
    for (const [name, fn] of Object.entries({ consumer, validateFeature, subjectOf, targets })) if (fn != null && typeof fn !== 'function') throw err('INVALID', name + ' must be a function');
    const rp = retryConfig(maxAttempts, backoff);
    capabilities.set(cid, Object.freeze({ id: cid, owner: capabilityOwner, consumer, validateFeature, subjectOf, targets, defaultEnabled: !!defaultEnabled, ...rp }));
    addSpec(switchSpec(cid, 'capability', defaultEnabled));
  }
  function registerChannel({ id, consumer }) {
    const cid = txt(id, 'channel id');
    if (channels.has(cid)) throw err('DUPLICATE', 'channel ' + cid);
    if (typeof consumer !== 'function') throw err('INVALID', 'channel consumer required');
    channels.set(cid, consumer);
  }
  // a verifier only says which of its own credentials a proof matches; it never names a person and never grants anything
  function registerVerifier({ id, verify }) {
    const vid = txt(id, 'verifier id');
    if (verifiers.has(vid)) throw err('DUPLICATE', 'verifier ' + vid);
    if (typeof verify !== 'function') throw err('INVALID', 'verify required');
    verifiers.set(vid, verify);
  }
  // a repeat rule is plugged in like a verifier: the trunk never knows which calendar it follows
  function registerTimeRule({ id, slots }) {
    const rid = txt(id, 'time rule id');
    if (timeRules.has(rid)) throw err('DUPLICATE', 'time rule ' + rid);
    if (typeof slots !== 'function') throw err('INVALID', 'slots required');
    timeRules.set(rid, Object.freeze({ id: rid, slots }));
  }
  function registerFeature(spec) {
    const id = txt(spec && spec.id, 'feature id');
    if (features.has(id)) throw err('DUPLICATE', 'feature ' + id);
    const lc = spec.lifecycle || {};
    const initial = txt(lc.initial, 'lifecycle.initial');
    const transitions = lc.transitions || {};
    const caps = {};
    for (const [k, v] of Object.entries(spec.capabilities || {})) {
      if (!capabilities.has(k)) throw err('UNKNOWN_CAPABILITY', k);
      if (typeof v !== 'boolean') throw err('INVALID', 'capability ' + k + ' must be yes or no');
      caps[k] = v;
    }
    // never left blank: every capability that exists now (the trunk's two and any plugged in from outside) gets a yes or no.
    // One plugged in later is a no for features registered before it, until they register again.
    const capabilityParams = {};
    for (const [capId, cap] of capabilities) {
      if (typeof caps[capId] !== 'boolean') throw err('INVALID', 'feature must say yes or no to ' + capId);
      const params = spec.capabilityParams && spec.capabilityParams[capId];
      if (cap.validateFeature && cap.validateFeature({ enabled: caps[capId], params, feature: spec }) !== true) throw err('INVALID', 'feature capability params refused: ' + capId);
      if (params !== undefined) capabilityParams[capId] = Object.freeze({ ...params });
    }
    // the input box: one yes or no per slot, from the feature itself
    for (const k of Object.keys(spec.input || {})) if (!INPUT_IDS.includes(k)) throw err('INVALID', 'unknown input ' + k);
    const input = {};
    for (const k of INPUT_IDS) {
      const v = (spec.input || {})[k];
      if (typeof v !== 'boolean') throw err('INVALID', 'feature must say yes or no to input ' + k);
      input[k] = v;
    }
    const outcomes = (spec.outcomes || []).map(o => txt(o, 'outcome'));
    const settingsDecl = (spec.settings || []).map(d => {
      const key = txt(d && d.key, 'setting key');
      if (!SCOPES.includes(d.scope)) throw err('INVALID', 'setting scope');
      return Object.freeze({ key, scope: d.scope, default: d.default === undefined ? null : structuredClone(d.default),
        options: Array.isArray(d.options) ? structuredClone(d.options) : null, validate: typeof d.validate === 'function' ? d.validate : null });
    });
    const lineTypes = (spec.lineTypes || []).map(l => Object.freeze({ id: txt(l.id, 'lineType id'), onEndDeleted: l.onEndDeleted || 'tombstone', acyclic: l.acyclic === true, rule: l.rule || null }));
    features.set(id, Object.freeze({
      id, thingTypes: Object.freeze([...(spec.thingTypes || [])]), initial,
      transitions: Object.freeze({ ...transitions }), terminal: Object.freeze([...(lc.terminal || [])]),
      capabilities: Object.freeze(caps), capabilityParams: Object.freeze(capabilityParams), input: Object.freeze(input), outcomes: Object.freeze(outcomes), settings: Object.freeze(settingsDecl), lineTypes: Object.freeze(lineTypes),
      rules: typeof spec.rules === 'function' ? spec.rules : null,
      onDisable: spec.onDisable === 'drop' ? 'drop' : 'hold',
      projects: Object.freeze([...(spec.projects || [])]),
      version: Number(spec.version || 1),
    }));
    featureSpecs(features.get(id));
  }
  // upgrade: a newer version replaces the code registration; stored things keep the version they were written with.
  // If the new version cannot read old bodies it must supply migrate(body, fromVersion) — the old body stays in the commit history.
  function upgradeFeature(cred, spec, key) {
    const old = feature(spec && spec.id);
    if (!(Number(spec.version) > old.version)) throw err('INVALID', 'version must increase');
    try { return run(cred, 'feature.upgrade', { id: spec.id, version: spec.version }, key, (s, actor) => {
      must(s.world, actor, 'control', { kind: 'control' });
      features.delete(old.id);
      registerFeature(spec); // restored below if anything in this transaction (or its commit) fails
      const migrate = typeof spec.migrate === 'function' ? spec.migrate : null;
      for (const th of Object.values(s.things)) if (th.featureId === old.id && !th.tombstone) {
        const from = th.featureVersion || old.version;
        if (migrate) apply('thing', th.id, { ...th, body: migrate(cloneJsonData(th.body), from), version: th.version + 1, featureVersion: Number(spec.version) });
        else apply('thing', th.id, { ...th, featureVersion: from });
      }
      event(s, actor, 'feature.upgraded', null, { id: old.id, from: old.version, to: Number(spec.version), migrated: !!migrate });
      return { id: old.id, version: Number(spec.version) };
    }); } catch (e) { features.delete(old.id); features.set(old.id, old); featureSpecs(old); throw e; }
  }
  // uninstall: placement and the room/house settings about it go; everyone's own settings and the data stay until an explicit purge.
  function uninstallFeature(cred, p, key) {
    return run(cred, 'feature.uninstall', p, key, (s, actor) => {
      must(s.world, actor, 'control', { kind: 'control' }); feature(p.featureId);
      // wherever it is placed, the actor must be allowed to change that room — in someone's private room only its owner (看得见改不了)
      const placed = s.world.placements.filter(x => x.featureId === p.featureId);
      for (const pl of placed) must(s.world, actor, 'write', { kind: 'placement', roomId: pl.roomId });
      for (const pl of placed) apply('placement', FACTS.placement.key(pl), ABSENT);
      for (const x of s.world.settings.filter(x => x.about && x.about.featureId === p.featureId && x.scope.kind !== 'identity')) apply('setting', settingKey(x), ABSENT);
      dropPendingOf(s, p.featureId);
      event(s, actor, 'feature.uninstalled', null, { id: p.featureId }); return { id: p.featureId, uninstalled: true };
    });
  }
  function purgeFeatureData(cred, p, key) {
    return run(cred, 'feature.purge', p, key, (s, actor) => {
      must(s.world, actor, 'control', { kind: 'control' });
      if (s.world.placements.some(x => x.featureId === p.featureId)) throw err('IN_USE');
      // someone's private content (including things moved out of a private room) is never purged by anyone else: all or nothing
      for (const th of Object.values(s.things)) if (th.featureId === p.featureId && !th.tombstone) must(s.world, actor, 'write', { kind: 'privateContent', thing: th });
      let n = 0; for (const th of Object.values(s.things)) if (th.featureId === p.featureId && !th.tombstone) { apply('thing', th.id, { ...th, tombstone: { at: clock(), by: actor, reason: 'feature-purged' }, version: th.version + 1 }); n += 1; }
      event(s, actor, 'feature.purged', null, { id: p.featureId, count: n }); return { id: p.featureId, tombstoned: n };
    });
  }
  const feature = id => { const f = features.get(id); if (!f) throw err('UNKNOWN_FEATURE', id); return f; };
  // a feature's own rules may read its own settings — and can still only refuse, never allow (access.js honours allow:false only)
  // the feature's own yes/no for writing, editing and deleting is its first rule; its own rules come after. Both can only refuse.
  const ACTION_INPUT = Object.freeze({ write: INPUT.WRITE, edit: INPUT.EDIT, delete: INPUT.DELETE });
  const rulesFor = id => {
    const f = features.get(id); if (!f) return null;
    return (actor, action, target, world) => {
      const sw = ACTION_INPUT[action];
      if (sw && f.input[sw] !== true) return { allow: false, reason: 'FEATURE_SAYS_NO' };
      if (!f.rules) return null;
      return f.rules(actor, action, target, {
        setting: (key, scope) => settingValue(world, id + '/' + key, scope || { kind: 'house', id: null }, { featureId: id, roomId: null }),
      });
    };
  };

  // ---------- doors ----------
  function ctxActor(cred) { const a = authenticate(cred); if (!a) throw err('UNAUTHENTICATED'); return a; }
  // Every door a request passes is written down by the door itself (not guessed from the answer), so a
  // replay of that request can pass exactly the same doors again, as things stand now.
  let doors = null;
  function doorRef(target) {
    if (target && target.kind === 'thing') return { kind: 'thing', thingId: target.thing.id };
    return JSON.parse(JSON.stringify(target || {}));
  }
  function must(world, actor, action, target) {
    const d = decide(world, actor, action, target, rulesFor);
    if (!d.allow) { const e = err('DENIED', d.reason); e.hidden = !!d.hidden; throw e; }
    if (doors) doors.push({ action, target: doorRef(target) });
    return d;
  }
  // a thing someone may not even read is, to them, indistinguishable from one that does not exist
  function mustThing(world, actor, action, th) {
    const d = decide(world, actor, action, { kind: 'thing', thing: th }, rulesFor);
    if (d.allow) { if (doors) doors.push({ action, target: { kind: 'thing', thingId: th.id } }); return d; }
    if (action !== 'read' && decide(world, actor, 'read', { kind: 'thing', thing: th }, rulesFor).allow) { const e = err('DENIED', d.reason); e.hidden = false; throw e; }
    throw err('NOT_FOUND');
  }
  function nextId(s, p) { s.seq += 1; return p + '-' + s.seq; }
  // the latest event about a thing, live or archived (archived = moved, never gone)
  const events = createEventReader(store);               // the one way to read events, live and archived together
  const lastEventOf = (s, thingId) => events(s).latestFor(thingId);
  const eventOf = (s, eventId) => events(s).byId(eventId);

  // ---------- the one commit ----------
  // origin: { request: op } — reached only through run(): authenticate → idempotency → doors;
  //         { effect: name } — the kernel's own internal paths (bootstrap, delivery, compaction, archive, recovery);
  //         their events carry actor {internal: name}, never a house identity. Nothing outside this file can start one.
  let cur = null;
  function commit(origin, body) {
    if (cur) throw err('NESTED_COMMIT');
    return store.transact(s => {
      cur = { s, origin, changes: new Map(), ev: null, correctionOf: null };
      try {
        const result = body(s);
        finish(cur);
        return result;
      } finally { cur = null; }
    });
  }
  // the only way to write a fact: its ref, and its next value or ABSENT. The value read before the
  // first write of this commit is kept as `before`; `after` is read back when the commit finishes.
  function apply(coll, key, next) {
    if (!cur) throw err('INVALID', 'a fact is only written inside a commit');
    const F = kindOf(coll); if (!F) throw err('INVALID', 'unknown fact ' + coll);
    const k = String(key), s = cur.s;
    if (next !== ABSENT && F.key(next) !== k) throw err('INVALID', coll + ' key does not match its value');
    const id = coll + '\u0000' + k;
    if (!cur.changes.has(id)) { const b = factAt(s, coll, k, F); cur.changes.set(id, { ref: { coll, key: k }, before: b === ABSENT ? ABSENT : cloneJsonData(b) }); }
    if (F.map) { const m = F.mapW ? F.mapW(s) : F.map(s); if (next === ABSENT) delete m[k]; else m[k] = next; return next; }
    const list = F.get(s), i = list.findIndex(r => F.key(r) === k);
    if (next === ABSENT) { if (i >= 0) F.set(s, list.filter((_, j) => j !== i)); }
    else if (i >= 0) list[i] = next; else list.push(next);
    return next;
  }
  // an operation names its event (kind, thing, payload); the commit decides whether it is written
  function event(s, actor, kind, thingId, payload, correctionOf, history = 'durable') {
    if (!cur) throw err('INVALID', 'an event belongs to a commit');
    if (cur.ev) throw err('INVALID', 'one commit, one event: ' + cur.ev.kind + ' then ' + kind);
    if (!['durable','transient'].includes(history)) throw err('INVALID', 'event history must be durable or transient');
    cur.ev = { actor, kind, thingId: thingId || null, payload: payload || {}, correctionOf: correctionOf || null, history };
  }
  function finish(c) {
    const changes = [];
    for (const ch of c.changes.values()) {
      const F = kindOf(ch.ref.coll), a = factAt(c.s, ch.ref.coll, ch.ref.key, F);
      const after = a === ABSENT ? ABSENT : cloneJsonData(a);
      if (!same(ch.before, after)) changes.push({ ref: ch.ref, before: sealed(F, ch.before), after: sealed(F, after) });
    }
    if (changes.length && !c.ev) throw err('INVALID', 'facts changed without an event');
    const notice = c.origin.effect && c.ev && c.ev.notice; // the kernel's own notices (recovered, archived) carry no change
    if (!changes.length && !notice) return;
    const actor = c.origin.effect ? { internal: c.origin.effect } : c.ev.actor;
    const of = c.ev.correctionOf || c.correctionOf || null;
    // a correction is legal only against a commit that changed one of the facts this one changes;
    // what it replaces is that commit's unsent intents, nothing else
    if (of) {
      const target = eventOf(c.s, of);
      const touched = new Set(changes.map(x => x.ref.coll + '\u0000' + x.ref.key));
      if (!target || !(target.changes || []).some(x => touched.has(x.ref.coll + '\u0000' + x.ref.key))) throw err('INVALID', 'correction must point at a commit that changed the same fact');
    }
    const ev = { id: nextId(c.s, 'ev'), seq: c.s.seq, kind: c.ev.kind, actor, at: clock(), thingId: c.ev.thingId, payload: c.ev.payload, correctionOf: of, changes, ...(c.ev.history === 'transient' ? { history: 'transient' } : {}) };
    c.s.events.push(ev);
    if (of) for (const it of c.s.intents) if (it.status === 'pending' && it.eventId === of) { it.status = 'superseded'; it.supersededBy = ev.id; }
    if (changes.length) queueIntents(c.s, ev);
  }
  // one intent per capability subject. The capability sees read-only copies of facts; it never gets the store or apply().
  function intentRetryFields(capId) {
    const cap = capabilities.get(capId);
    if (!cap) throw err('UNKNOWN_CAPABILITY', capId);
    return { maxAttempts: cap.maxAttempts, backoff: [...cap.backoff], nextAttemptAt: null };
  }
  function capRead(s) {
    return Object.freeze({
      world: cloneJsonData(s.world),
      thing: id => { const v = s.things[String(id || '')]; return v ? cloneJsonData(v) : null; },
      occurrence: id => { const v = s.occurrences.find(x => x.id === id); return v ? cloneJsonData(v) : null; },
      line: id => { const v = s.lines[String(id || '')]; return v ? cloneJsonData(v) : null; },
    });
  }
  function capContext(s, cap, ev, changeRef = null) {
    let change = null, subject = null;
    if (cap.subjectOf) {
      change = (ev.changes || []).find(c => changeRef && c.ref.coll === changeRef.coll && c.ref.key === changeRef.key) || null;
      if (!change) return null;
      subject = cap.subjectOf(cloneJsonData(change), cloneJsonData(ev), capRead(s));
    } else {
      subject = ev.thingId ? s.things[ev.thingId] : null;
    }
    if (!subject || !subject.featureId) return null;
    const f = features.get(subject.featureId); if (!f || f.capabilities[cap.id] !== true) return null;
    const pl = findIn(s.world.placements, x => x.featureId === subject.featureId); if (!pl) return null;
    const sw = settingValue(s.world, cap.id, { kind: 'room', id: pl.roomId }, { featureId: subject.featureId });
    const params = (f.capabilityParams && f.capabilityParams[cap.id]) || null;
    return { subject: cloneJsonData(subject), change: change ? cloneJsonData(change) : null, feature: f, placement: pl, enabled: !!(sw && sw.enabled), params };
  }
  function queueIntents(s, ev) {
    for (const [capId, cap] of capabilities) {
      if (capId === BUILTIN.PROJECTION || capId === BUILTIN.DELIVERY) continue;
      if (cap.subjectOf) {
        for (const change of ev.changes || []) {
          const ctx = capContext(s, cap, ev, change.ref); if (!ctx || !ctx.enabled) continue;
          const targets = cap.targets ? cap.targets(ctx.subject, ctx.change, cloneJsonData(ev), ctx.params, capRead(s)) : [null];
          if (!Array.isArray(targets)) throw err('INVALID', 'capability targets must return an array');
          for (const target of targets) {
            const targetId = target == null ? null : txt(target, 'capability target');
            const effectKey = [capId, ev.id, change.ref.coll, change.ref.key, targetId || ''].join('|');
            if (s.intents.some(i => i.effectKey === effectKey)) continue;
            s.intents.push({ id: nextId(s, 'in'), capId, eventId: ev.id, changeRef: { ...change.ref }, target: targetId, effectKey, status: 'pending', attempts: 0, ...intentRetryFields(capId) });
          }
        }
        continue;
      }
      const th = ev.thingId ? s.things[ev.thingId] : null; if (!th) continue;
      const f = features.get(th.featureId); if (!f || f.capabilities[capId] !== true) continue;
      const pl = findIn(s.world.placements, x => x.featureId === th.featureId); if (!pl) continue;
      if (!settingValue(s.world, capId, { kind: 'room', id: pl.roomId }, { featureId: th.featureId }).enabled) continue;
      s.intents.push({ id: nextId(s, 'in'), capId, eventId: ev.id, status: 'pending', attempts: 0, ...intentRetryFields(capId) });
    }
    const th = ev.thingId ? s.things[ev.thingId] : null;
    if (th) {
      const f = features.get(th.featureId);
      if (f && f.capabilities[BUILTIN.DELIVERY] === true) deliveryIntents(s, ev, th);
    }
  }
  function dropPendingOf(s, featureId) {
    for (const it of s.intents) if (it.status === 'pending') { const ev = eventOf(s, it.eventId); const th = ev && ev.thingId && s.things[ev.thingId]; if (th && th.featureId === featureId) it.status = 'dropped'; }
  }
  // delivery: each identity's own setting decides (human or AI alike); only someone who may read the thing (through the one door) is told; one intent per event+target+channel
  // the one test for "should this person be told about this event" — asked when queueing and asked again when sending
  function deliveryPref(w, personId, ev, th) {
    if (personId === ev.actor) return null;
    const pref = settingValue(w, BUILTIN.DELIVERY, { kind: 'identity', id: personId }, { featureId: th.featureId });
    if (!pref || !pref.enabled) return null;
    if (pref.events && pref.events.length && !pref.events.includes(ev.kind)) return null;
    if (pref.fromRelationTypes && pref.fromRelationTypes.length && !pref.fromRelationTypes.includes(relationTypeBetween(w, personId, ev.actor))) return null;
    if (!decide(w, personId, 'read', { kind: 'thing', thing: th }, rulesFor).allow) return null;
    return pref;
  }
  function deliveryIntents(s, ev, th) {
    for (const person of s.world.identities) {
      const pref = deliveryPref(s.world, person.id, ev, th);
      if (!pref) continue;
      const chans = (pref.channels || []).filter(c => channels.has(c));
      for (const ch of chans) {
        const effectKey = ev.id + '|' + person.id + '|' + ch;
        if (s.intents.some(i => i.effectKey === effectKey)) continue;
        s.intents.push({ id: nextId(s, 'in'), capId: BUILTIN.DELIVERY, eventId: ev.id, target: person.id, channel: ch, effectKey, status: 'pending', attempts: 0, ...intentRetryFields(BUILTIN.DELIVERY) });
      }
    }
  }
  function idem(s, actor, op, key, params) {
    if (!key) return null;
    const k = actor + '|' + op + '|' + key, fp = digest(params);
    const prev = s.requests[k];
    if (prev) { if (prev.fp !== fp) throw err('IDEMPOTENCY_KEY_REUSE'); return { replay: prev }; }
    return { put: (result, passed) => { s.requests[k] = { fp, result, doors: passed || [], at: clock() }; return result; } };
  }
  // A replayed request gets its earlier answer only if it passes, now, every door the original passed.
  function reopenDoors(s, actor, passed) {
    must(s.world, actor, 'read', { kind: 'directory' });   // still in the house at all (decide step 2), then the doors themselves
    for (const dr of passed || []) {
      if (dr.target.kind === 'thing') { const th = s.things[dr.target.thingId]; if (!th) throw err('NOT_FOUND'); mustThing(s.world, actor, dr.action, th); }
      else must(s.world, actor, dr.action, dr.target);
    }
  }
  function run(cred, op, params, key, body) {
    const actor = ctxActor(cred);
    return commit({ request: op }, s => {
      const corr = params && params.correction;
      if (corr && typeof corr === 'object') cur.correctionOf = txt(corr.of, 'correction.of');
      const r = idem(s, actor, op, key, params);
      if (r && r.replay) { reopenDoors(s, actor, r.replay.doors); return { ...r.replay.result, duplicate: true }; }
      doors = [];
      try { const result = body(s, actor); return r ? r.put(result, doors) : result; }
      finally { doors = null; }
    });
  }
  const findIn = (list, pred) => list.find(pred) || null;

  // ---------- control plane (data a human fills in) ----------
  function bootstrap(seed) { // S0 only: seed the first control holder in an empty store
    return commit({ effect: 'bootstrap' }, s => {
      if (s.world.identities.length) throw err('ALREADY_BOOTSTRAPPED');
      const id = txt(seed.id, 'identity id');
      if (seed.kind !== 'human') throw err('INVALID', 'first identity must be human');
      apply('identity', id, { id, kind: 'human', displayName: seed.displayName || id, stateId: null });
      apply('controlGrant', id, { subject: id });
      event(s, null, 'house.bootstrapped', null, { id });
      return { id };
    });
  }
  const control = (cred, op, params, key, fn) => run(cred, op, params, key, (s, actor) => { must(s.world, actor, 'control', { kind: 'control' }); return fn(s, actor); });

  function putIdentity(cred, p, key) {
    return control(cred, 'putIdentity', p, key, (s, actor) => {
      const id = txt(p.id, 'identity id');
      if (!STRUCT_KINDS.includes(p.kind)) throw err('INVALID', 'kind');
      if (p.stateId && !findIn(s.world.states, x => x.id === p.stateId)) throw err('UNKNOWN_STATE');
      const ex = findIn(s.world.identities, x => x.id === id);
      if (ex && ex.kind !== p.kind) throw err('INVALID', 'kind is immutable');
      const rec = { id, kind: p.kind, displayName: p.displayName || id, stateId: p.stateId || null };
      apply('identity', id, ex ? { ...ex, ...rec } : rec);
      event(s, actor, 'identity.put', null, { id });
      return rec;
    });
  }

  function putSimple(coll, op, validate) {
    return (cred, p, key) => control(cred, op, p, key, (s, actor) => {
      const id = txt(p.id, op + ' id'); const rec = validate(s, { ...p, id });
      apply(coll, id, rec);
      event(s, actor, op, null, { id }); return rec;
    });
  }
  const putState = putSimple('state', 'state.put', (s, p) => ({ id: p.id, displayName: p.displayName || p.id, effects: { grants: p.effects && p.effects.grants === 'revoke' ? 'revoke' : 'keep', frontend: p.effects && p.effects.frontend === 'hide' ? 'hide' : 'show' } }));
  const putRoom = putSimple('room', 'room.put', (s, p) => {
    if (p.owner && !findIn(s.world.identities, x => x.id === p.owner)) throw err('UNKNOWN_IDENTITY');
    // same rule as moving a feature out: content born under an owner stays that owner's, whoever owns the room next
    const ex = findIn(s.world.rooms, r => r.id === p.id);
    if (ex && ex.owner && ex.owner !== (p.owner || null)) {
      for (const th of Object.values(s.things)) if (th.roomId === ex.id && !th.originPrivacy) apply('thing', th.id, { ...th, originPrivacy: { owner: ex.owner, roomId: ex.id } });
    }
    return { id: p.id, displayName: p.displayName || p.id, owner: p.owner || null };
  });
  const putRelationType = putSimple('relationType', 'relationType.put', (s, p) => ({ id: p.id, displayName: p.displayName || p.id }));
  const putLineType = putSimple('lineType', 'lineType.put', (s, p) => ({ id: p.id, displayName: p.displayName || p.id, onEndDeleted: p.onEndDeleted === 'cascade' ? 'cascade' : 'tombstone', acyclic: p.acyclic === true, ownerFeatureId: null }));

  // who may write a relation is decided in access.js (a human for their own, otherwise control)
  function mayRelate(s, actor, a, b) { must(s.world, actor, 'write', { kind: 'relation', a, b }); }
  function relate(cred, p, key) {
    return run(cred, 'relate', p, key, (s, actor) => {
      mayRelate(s, actor, p.a, p.b);
      for (const x of [p.a, p.b]) if (!findIn(s.world.identities, i => i.id === x)) throw err('UNKNOWN_IDENTITY');
      if (!findIn(s.world.relationTypes, t => t.id === p.typeId)) throw err('UNKNOWN_RELATION_TYPE');
      const ex = p.id ? findIn(s.world.relations, r => r.id === p.id) : null;
      if (p.id && !ex) throw err('NOT_FOUND');
      if (ex && (ex.a !== p.a || ex.b !== p.b)) throw err('INVALID', 'a relation keeps its two ends; change the type or remove it');
      if (ex) { const from = ex.typeId; const next = apply('relation', ex.id, { ...ex, typeId: p.typeId }); event(s, actor, 'relation.changed', null, { id: ex.id, from, to: p.typeId }); return { ...next }; }
      const rec = { id: nextId(s, 'rel'), a: p.a, b: p.b, typeId: p.typeId };
      apply('relation', rec.id, rec); event(s, actor, 'relation.put', null, { id: rec.id }); return { ...rec };
    });
  }
  function unrelate(cred, p, key) {
    return run(cred, 'unrelate', p, key, (s, actor) => {
      const ex = findIn(s.world.relations, r => r.id === p.id); if (!ex) throw err('NOT_FOUND');
      mayRelate(s, actor, ex.a, ex.b);
      const record = { ...cloneJsonData(ex), tombstone: { at: clock(), by: actor } };
      apply('relation', ex.id, ABSENT);
      event(s, actor, 'relation.removed', null, { id: ex.id, record }); return { removed: ex.id };
    });
  }
  function grantShape(p) {
    if (!['all', 'selected', 'none'].includes(p.tier)) throw err('INVALID', 'tier');
    return { tier: p.tier, features: p.features || undefined, actions: p.actions || undefined };
  }
  // shared rooms: house control decides what each identity may use there
  function setHouseGrant(cred, p, key) {
    return control(cred, 'houseGrant', p, key, (s, actor) => {
      if (!findIn(s.world.identities, x => x.id === p.subject)) throw err('UNKNOWN_IDENTITY');
      const room = findIn(s.world.rooms, x => x.id === p.roomId); if (!room) throw err('UNKNOWN_ROOM');
      if (room.owner) throw err('ROOM_NOT_SHARED');
      const rec = { subject: p.subject, roomId: p.roomId, ...grantShape(p) };
      apply('houseGrant', p.subject + '|' + p.roomId, rec); event(s, actor, 'houseGrant.put', null, { subject: p.subject, roomId: p.roomId }); return rec;
    });
  }
  // one way to change any setting: which one, whose, about what. Only whoever it belongs to may change it.
  function setSetting(cred, p, key) {
    return run(cred, 'setting', p, key, (s, actor) => {
      const w = s.world, sp = specs.get(String((p && p.specId) || '')); if (!sp) throw err('UNKNOWN_SETTING', p && p.specId);
      const kind = (p.scope && p.scope.kind) || sp.scopes[0];
      if (!sp.scopes.includes(kind)) throw err('INVALID', 'scope');
      let about = null;
      if (sp.about === 'feature') {
        const fid = txt(p.about && p.about.featureId, 'about.featureId'), f = feature(fid);
        if (!sp.appliesTo(f)) throw err('CAPABILITY_NOT_DECLARED');
        about = { featureId: fid, roomId: (p.about && p.about.roomId) || null };
      }
      let id = (p.scope && p.scope.id) || null;
      if (kind === 'identity') {
        id = id || actor;
        if (!findIn(w.identities, x => x.id === id)) throw err('UNKNOWN_IDENTITY');
        must(w, actor, 'write', { kind: 'self', subject: id }); // nobody, not even the control layer, sets someone else's own settings
      } else if (kind === 'room') {
        const pl = about && findIn(w.placements, x => x.featureId === about.featureId);
        id = id || (pl ? pl.roomId : null);
        const room = findIn(w.rooms, r => r.id === id); if (!room) throw err('UNKNOWN_ROOM');
        if (about && (!pl || pl.roomId !== id)) throw err('INVALID', 'feature is not in that room');
        must(w, actor, 'write', { kind: 'roomSettings', roomId: room.id });
      } else {
        id = null; must(w, actor, 'control', { kind: 'control' });
      }
      let value = structuredClone(p.value);
      if (isObj(sp.default) && isObj(value)) value = { ...structuredClone(sp.default), ...value };
      if (!sp.validate(value)) throw err('INVALID', 'value');
      const scope = { kind, id };
      const ex = settingRec(w, sp.id, scope, about);
      const currentVersion = ex ? Number(ex.version || 0) : 0;
      if (p.expectedVersion != null && Number(p.expectedVersion) !== currentVersion) {
        const e = err('VERSION_CONFLICT', 'setting version conflict'); e.currentVersion = currentVersion; throw e;
      }
      if (ex && same(ex.value, value)) return { specId: sp.id, scope, about, value: cloneJsonData(ex.value), version: currentVersion, changed: false, persisted: true };
      const rec = ex ? { ...ex, value, version: currentVersion + 1, at: clock(), by: actor } : { specId: sp.id, scope, about, value, version: 1, at: clock(), by: actor };
      apply('setting', settingKey(rec), rec);
      event(s, actor, 'setting.put', null, { specId: sp.id, scope, about });
      return { specId: sp.id, scope, about, value: cloneJsonData(value), version: rec.version, changed: true, persisted: true };
    });
  }
  function setControl(cred, p, key) {
    return control(cred, 'controlGrant', p, key, (s, actor) => {
      const target = findIn(s.world.identities, x => x.id === p.subject);
      if (!target) throw err('UNKNOWN_IDENTITY');
      if (target.kind !== 'human') throw err('INVALID', 'control layer is for humans');
      const has = s.world.controlGrants.some(g => g.subject === p.subject);
      if (p.on && !has) apply('controlGrant', p.subject, { subject: p.subject });
      if (!p.on) {
        if (s.world.controlGrants.length === 1 && has) throw err('LAST_CONTROL_HOLDER');
        if (has) apply('controlGrant', p.subject, ABSENT);
      }
      event(s, actor, 'control.put', null, { subject: p.subject, on: !!p.on }); return { subject: p.subject, on: !!p.on };
    });
  }
  // placing / disabling / moving a feature: control layer, or the owner of a private room for its own room
  function placement(cred, p, key) {
    return run(cred, 'placement', p, key, (s, actor) => {
      feature(p.featureId);
      const room = findIn(s.world.rooms, r => r.id === p.roomId); if (!room) throw err('UNKNOWN_ROOM');
      must(s.world, actor, 'write', { kind: 'placement', roomId: room.id });
      const ex = findIn(s.world.placements, x => x.featureId === p.featureId);
      const status = p.status === 'disabled' ? 'disabled' : 'active';
      if (ex && ex.roomId !== p.roomId) {
        const fromRoom = findIn(s.world.rooms, r => r.id === ex.roomId);
        // moving between rooms: the actor must be allowed to place in both
        if (fromRoom) must(s.world, actor, 'write', { kind: 'placement', roomId: fromRoom.id });
        for (const th of Object.values(s.things)) if (th.featureId === p.featureId && th.roomId === ex.roomId) {
          const originPrivacy = fromRoom && fromRoom.owner && !th.originPrivacy ? { owner: fromRoom.owner, roomId: fromRoom.id } : th.originPrivacy;
          apply('thing', th.id, { ...th, originPrivacy, roomId: p.roomId });
        }
        // 人类: 功能挪到别的房间，开关回到默认，由新房间说了算 — the old room's switches for it go with the move
        for (const x of s.world.settings.filter(x => x.about && x.about.featureId === p.featureId && x.scope.kind === 'room' && x.scope.id === ex.roomId)) apply('setting', settingKey(x), ABSENT);
        apply('placement', FACTS.placement.key(ex), ABSENT);
        apply('placement', p.featureId + '|' + p.roomId, { featureId: p.featureId, roomId: p.roomId, status });
      } else if (ex) apply('placement', FACTS.placement.key(ex), { ...ex, status });
      else apply('placement', p.featureId + '|' + p.roomId, { featureId: p.featureId, roomId: p.roomId, status });
      if (status === 'disabled' && feature(p.featureId).onDisable === 'drop') dropPendingOf(s, p.featureId);
      event(s, actor, 'placement.put', null, { featureId: p.featureId, roomId: p.roomId, status });
      return { featureId: p.featureId, roomId: p.roomId, status };
    });
  }
  // delete a room / relation type / state / line type: refused while in use; the event keeps the record
  function removeWorld(cred, p, key) {
    return control(cred, 'world.remove', p, key, (s, actor) => {
      const kinds = { room: 'room', relationType: 'relationType', state: 'state', lineType: 'lineType' };
      const coll = kinds[p.kind]; if (!coll) throw err('INVALID', 'kind');
      const used = {
        room: () => s.world.placements.some(x => x.roomId === p.id) || Object.values(s.things).some(t => t.roomId === p.id),
        relationType: () => s.world.relations.some(r => r.typeId === p.id),
        state: () => s.world.identities.some(i => i.stateId === p.id),
        lineType: () => Object.values(s.lines).some(l => l.lineTypeId === p.id && !l.tombstone),
      }[p.kind]();
      if (used) throw err('IN_USE');
      const ex = factAt(s, coll, String(p.id)); if (!ex) throw err('NOT_FOUND');
      const record = { ...cloneJsonData(ex), tombstone: { at: clock(), by: actor } };
      apply(coll, p.id, ABSENT);
      event(s, actor, 'world.removed', null, { kind: p.kind, id: p.id, record }); return { removed: p.id };
    });
  }

  // ---------- things ----------
  function createThing(cred, p, key) {
    return run(cred, 'thing.create', p, key, (s, actor) => {
      const f = feature(p.featureId);
      if (f.thingTypes.length && !f.thingTypes.includes(p.typeId)) throw err('UNKNOWN_THING_TYPE');
      must(s.world, actor, 'write', { kind: 'feature', featureId: p.featureId, roomId: p.roomId });
      const pl = findIn(s.world.placements, x => x.featureId === p.featureId && x.roomId === p.roomId);
      if (!pl) throw err('FEATURE_NOT_IN_ROOM');
      checkTime(p.time);
      const mentions = mentionsFor(s, f, p.mentions);
      // `history` stays in the shape and stays empty: a thing's past is its commit history (views.history)
      const th = { id: nextId(s, 'th'), featureId: p.featureId, typeId: p.typeId || null, roomId: p.roomId, authorId: actor, createdAt: clock(), state: f.initial, body: structuredClone(p.body || {}), time: p.time ? structuredClone(p.time) : null, version: 1, history: [], tombstone: null, originPrivacy: null, sharedWith: [], mentions, featureVersion: f.version };
      apply('thing', th.id, th); event(s, actor, 'thing.created', th.id, { state: th.state });
      return { id: th.id, version: 1 };
    });
  }
  // a private room's owner picks one thing and who may look at it (look, not change); nothing else ever opens private content
  function shareThing(cred, p, key) {
    return run(cred, 'thing.share', p, key, (s, actor) => {
      const t = liveThing(s, p && p.thingId);
      mustThing(s.world, actor, 'read', t); // whoever cannot see it learns nothing
      if (!privacyOf(s.world, t)) throw err('INVALID', 'not private content');
      must(s.world, actor, 'write', { kind: 'share', thing: t });
      const list = [...new Set((p.with || []).map(String))].filter(id => id !== actor);
      for (const id of list) if (!findIn(s.world.identities, x => x.id === id)) throw err('UNKNOWN_IDENTITY', id);
      apply('thing', t.id, { ...t, sharedWith: list }); // #e8 §3d: sharing does not change the thing's version
      event(s, actor, 'thing.shared', t.id, { count: list.length });
      return { thingId: t.id, sharedWith: [...list] };
    });
  }
  // a repeat rule must be one plugged in from outside; the trunk computes no calendar of its own
  function checkTime(t) { if (t && t.recurrence && !timeRules.has(String(t.recurrence.rule || ''))) throw err('UNKNOWN_TIME_RULE', String(t.recurrence.rule || '')); }
  // a feature that says yes to "must mention" refuses a thing that mentions nobody
  function mentionsFor(s, f, list) {
    const ids = [...new Set((list || []).map(String))];
    for (const id of ids) if (!findIn(s.world.identities, x => x.id === id)) throw err('UNKNOWN_IDENTITY', id);
    if (f.input[INPUT.MENTION] && !ids.length) throw err('MENTION_REQUIRED');
    return ids;
  }
  function liveThing(s, id) { const t = s.things[id]; if (!t || t.tombstone) throw err('NOT_FOUND'); return t; }
  function checkVersion(t, v) { if (v !== t.version) throw err('VERSION_CONFLICT'); }
  function updateThing(cred, id, p, key) {
    return run(cred, 'thing.update', { id, ...p }, key, (s, actor) => {
      const t = liveThing(s, id);
      mustThing(s.world, actor, 'edit', t); // who may not see it learns nothing, not even its version
      checkVersion(t, p.expectedVersion);
      const next = { ...t, version: t.version + 1 };
      if (p.body) next.body = structuredClone(p.body);
      if (p.time !== undefined) { checkTime(p.time); next.time = p.time ? structuredClone(p.time) : null; }
      apply('thing', id, next);
      // 人类: 改错了——源头改对，还没发的提醒跟着改. `correction: true` means: the last commit that changed this thing.
      if (p.correction === true) { const l = events(s).touching('thing', id).list; if (l.length) cur.correctionOf = l[l.length - 1].id; }
      event(s, actor, p.correction ? 'thing.corrected' : 'thing.updated', id, { version: next.version });
      return { id, version: next.version };
    });
  }
  function transition(cred, id, p, key) {
    return run(cred, 'thing.transition', { id, ...p }, key, (s, actor) => {
      const t = liveThing(s, id);
      mustThing(s.world, actor, 'edit', t); // who may not see it learns nothing, not even its version
      checkVersion(t, p.expectedVersion);
      const f = feature(t.featureId), allowed = f.transitions[t.state] || [];
      if (!allowed.includes(p.to)) throw err('ILLEGAL_TRANSITION');
      const next = apply('thing', id, { ...t, state: p.to, version: t.version + 1 });
      event(s, actor, f.terminal.includes(p.to) ? 'thing.ended' : 'thing.transitioned', id, { to: p.to });
      return { id, version: next.version, state: next.state };
    });
  }
  function removeThing(cred, id, p, key) {
    return run(cred, 'thing.remove', { id, ...p }, key, (s, actor) => {
      const t = liveThing(s, id);
      mustThing(s.world, actor, 'delete', t); // who may not see it learns nothing, not even its version
      checkVersion(t, p.expectedVersion);
      apply('thing', id, { ...t, tombstone: { at: clock(), by: actor }, version: t.version + 1 });
      for (const l of Object.values(s.lines)) if (!l.tombstone && (l.from === id || l.to === id)) {
        const lt = lineTypeOf(s, l.lineTypeId);
        const tombstone = lt && lt.onEndDeleted === 'cascade' ? { at: clock(), by: actor, reason: 'end-deleted' } : { at: clock(), by: actor, reason: 'end-deleted', keptFor: 'history' };
        apply('line', l.id, { ...l, tombstone });
      }
      event(s, actor, 'thing.removed', id, {});
      return { id, removed: true };
    });
  }

  // ---------- time: one occurrence of a recurring plan is a stored fact ----------
  function recordOccurrence(cred, p, key) {
    return run(cred, 'occurrence', p, key, (s, actor) => {
      const plan = liveThing(s, p.planThingId);
      if (!plan.time || !plan.time.recurrence) throw err('NOT_A_PLAN');
      mustThing(s.world, actor, 'write', plan);
      // which outcomes exist is the feature's own word; the trunk only keeps the fact (and the date it landed on, if not its slot)
      if (!feature(plan.featureId).outcomes.includes(p.outcome)) throw err('INVALID', 'outcome');
      if (s.occurrences.some(o => o.planThingId === plan.id && o.slot === p.slot)) throw err('OCCURRENCE_EXISTS');
      const rec = { id: nextId(s, 'oc'), planThingId: plan.id, slot: txt(p.slot, 'slot'), outcome: p.outcome, landedOn: p.landedOn || null, at: clock(), by: actor };
      apply('occurrence', rec.id, rec); event(s, actor, 'occurrence.recorded', plan.id, { slot: rec.slot, outcome: rec.outcome });
      return { ...rec };
    });
  }

  // an occurrence is a fact like any other: it can be changed (and corrected), with the same door as recording it
  function updateOccurrence(cred, p, key) {
    return run(cred, 'occurrence.update', p, key, (s, actor) => {
      const oc = findIn(s.occurrences, o => o.id === p.id); if (!oc) throw err('NOT_FOUND');
      const plan = liveThing(s, oc.planThingId);
      mustThing(s.world, actor, 'write', plan);
      const next = { ...oc };
      if (p.outcome !== undefined) { if (!feature(plan.featureId).outcomes.includes(p.outcome)) throw err('INVALID', 'outcome'); next.outcome = p.outcome; }
      if (p.landedOn !== undefined) next.landedOn = p.landedOn || null;
      apply('occurrence', oc.id, next);
      event(s, actor, p.correction ? 'occurrence.corrected' : 'occurrence.updated', plan.id, { id: oc.id, slot: next.slot, outcome: next.outcome });
      return { ...next };
    });
  }

  // ---------- domains: a registry of its own, written through the same commit ----------
  // A domain brings its records, its ops and its own validation; the doors are the trunk's existing
  // ones only (control, or a person's own). Its records live under s.domains[id], keyed by their id.
  const DOOR_KINDS = Object.freeze(['control', 'self']);
  function registerDomain({ id, validate = null, ops = {}, rekeyIdentity = null } = {}) {
    const did = txt(id, 'domain id');
    if (domains.has(did)) throw err('DUPLICATE', 'domain ' + did); // its records are 'domain:'+id, never a built-in fact
    if (validate && typeof validate !== 'function') throw err('INVALID', 'validate must be a function');
    if (rekeyIdentity && typeof rekeyIdentity !== 'function') throw err('INVALID', 'rekeyIdentity must be a function');
    const table = {};
    for (const [name, op] of Object.entries(ops)) {
      if (!op || !DOOR_KINDS.includes(op.door && op.door.kind)) throw err('INVALID', 'op ' + name + ': door must be control or self');
      if (typeof op.apply !== 'function') throw err('INVALID', 'op ' + name + ': apply required');
      const eventKind = op.eventKind || did + '.' + name;
      if (!eventKind.startsWith(did + '.')) throw err('INVALID', 'op ' + name + ': event kind must be in ' + did + '.*');
      const history = op.history == null ? 'durable' : String(op.history);
      if (!['durable','transient'].includes(history)) throw err('INVALID', 'op ' + name + ': history must be durable or transient');
      table[name] = Object.freeze({ door: op.door.kind, apply: op.apply, eventKind, history });
    }
    if (!Object.keys(table).length) throw err('INVALID', 'a domain needs at least one op');
    const coll = 'domain:' + did;
    domainKinds.set(coll, Object.freeze({
      map: s => (s.domains && s.domains[did]) || {},
      mapW: s => { if (!s.domains) s.domains = {}; if (!s.domains[did]) s.domains[did] = {}; return s.domains[did]; },
      key: r => r.id,
    }));
    domains.set(did, Object.freeze({ id: did, validate, ops: Object.freeze(table), coll, rekeyIdentity }));
  }
  function domainOp(cred, domainId, opName, params = {}, key) {
    const d = domains.get(String(domainId || '')); if (!d) throw err('UNKNOWN_DOMAIN', domainId);
    const op = d.ops[opName]; if (!op) throw err('UNKNOWN_OP', opName);
    return run(cred, d.coll + '.' + opName, params, key, (s, actor) => {
      let subject = null;
      if (op.door === 'control') must(s.world, actor, 'control', { kind: 'control' });
      else { subject = txt(params.subject, 'subject'); must(s.world, actor, 'write', { kind: 'self', subject }); }
      // what an op may write: its own records, and identities (a person's own only, behind the self door)
      const put = (coll, k, next) => {
        if (coll === d.coll) return apply(coll, k, next === ABSENT ? ABSENT : cloneJsonData(next));
        if (coll === 'identity' && (op.door === 'control' || String(k) === subject)) return apply(coll, k, next === ABSENT ? ABSENT : cloneJsonData(next));
        throw err('DENIED', 'domain ' + d.id + ' cannot write ' + coll);
      };
      const read = (coll, k) => { if (coll !== d.coll && coll !== 'identity') throw err('DENIED', 'domain ' + d.id + ' cannot read ' + coll); return cloneJsonData(factAt(s, coll, String(k), kindOf(coll))); };
      const keys = (coll = d.coll) => { if (coll !== d.coll) throw err('DENIED', 'domain ' + d.id + ' cannot list keys of ' + coll); return Object.keys((s.domains && s.domains[d.id]) || {}); };
      const result = op.apply({ apply: put, read, keys, actor, subject, params: cloneJsonData(params), ABSENT });
      if (d.validate && d.validate(cloneJsonData((s.domains && s.domains[d.id]) || {})) !== true) throw err('INVALID', 'domain ' + d.id + ' refused the result');
      event(s, actor, op.eventKind, null, { op: opName }, null, op.history);
      return result === undefined ? { ok: true } : cloneJsonData(result);
    });
  }


  // Identity IDs are technical addresses. A rekey changes the live address without
  // changing the person/AI, and every current-domain owner that holds identity refs
  // participates in the same trunk commit. Domains that do not register a hook are
  // intentionally treated as history/provenance and are left untouched.
  function rekeyIdentity(cred, p = {}, key) {
    return run(cred, 'identity.rekey', p, key, (s, actor) => {
      must(s.world, actor, 'control', { kind: 'control' });
      const fromId = txt(p.fromId, 'fromId'), toId = txt(p.toId, 'toId');
      if (fromId === toId) throw err('INVALID', 'identity rekey needs a different id');
      const sourceWho = factAt(s, 'identity', fromId, FACTS.identity), targetWho = factAt(s, 'identity', toId, FACTS.identity);
      const resumed = sourceWho === ABSENT && targetWho !== ABSENT && p.resume === true;
      if (sourceWho === ABSENT && !resumed) throw err('NOT_FOUND', 'identity ' + fromId);
      if (sourceWho !== ABSENT && targetWho !== ABSENT) throw err('DUPLICATE', 'identity ' + toId);
      const who = resumed ? targetWho : sourceWho;
      const requiredDomains = Array.isArray(p.requiredDomains) ? [...new Set(p.requiredDomains.map(x => String(x || '').trim()).filter(Boolean))] : [];
      for (const domainId of requiredDomains) {
        const d = domains.get(domainId);
        if (!d || typeof d.rekeyIdentity !== 'function') throw err('IDENTITY_REKEY_DOMAIN_UNAVAILABLE', domainId);
      }

      // Precompute every domain projection first. Any collision/validation failure
      // aborts before a fact is changed.
      const domainPlans = [];
      for (const d of domains.values()) {
        if (typeof d.rekeyIdentity !== 'function') continue;
        const before = cloneJsonData((s.domains && s.domains[d.id]) || {});
        const after = d.rekeyIdentity(before, { fromId, toId, actor });
        if (!after || typeof after !== 'object' || Array.isArray(after)) throw err('INVALID', 'domain ' + d.id + ' returned an invalid rekey projection');
        if (d.validate && d.validate(cloneJsonData(after)) !== true) throw err('INVALID', 'domain ' + d.id + ' refused identity rekey');
        domainPlans.push({ d, before, after: cloneJsonData(after) });
      }

      const moveFact = (coll, oldKey, next, newKey = null) => {
        const F = kindOf(coll); if (!F) throw err('INVALID', 'unknown fact kind ' + coll);
        const old = factAt(s, coll, String(oldKey), F); if (old === ABSENT) return;
        const targetKey = newKey == null ? String(oldKey) : String(newKey);
        if (targetKey !== String(oldKey) && factAt(s, coll, targetKey, F) !== ABSENT) throw err('CONFLICT', coll + ' target already exists: ' + targetKey);
        apply(coll, String(oldKey), ABSENT);
        apply(coll, targetKey, cloneJsonData(next));
      };

      if (!resumed) moveFact('identity', fromId, { ...who, id: toId }, toId);

      for (const row of [...(s.world.controlGrants || [])]) if (row.subject === fromId)
        moveFact('controlGrant', FACTS.controlGrant.key(row), { ...row, subject: toId }, FACTS.controlGrant.key({ ...row, subject: toId }));
      for (const row of [...(s.world.houseGrants || [])]) if (row.subject === fromId)
        moveFact('houseGrant', FACTS.houseGrant.key(row), { ...row, subject: toId }, FACTS.houseGrant.key({ ...row, subject: toId }));
      for (const row of [...(s.world.relations || [])]) if (row.a === fromId || row.b === fromId)
        apply('relation', row.id, { ...row, a: row.a === fromId ? toId : row.a, b: row.b === fromId ? toId : row.b });
      for (const row of [...(s.world.keys || [])]) if (row.identityId === fromId)
        apply('key', row.id, { ...row, identityId: toId });
      for (const row of [...(s.world.credentials || [])]) if (row.identityId === fromId)
        apply('credential', row.id, { ...row, identityId: toId });
      for (const row of [...(s.world.rooms || [])]) if (row.owner === fromId)
        apply('room', row.id, { ...row, owner: toId });
      for (const row of [...(s.world.settings || [])]) if (row.scope && row.scope.kind === 'identity' && row.scope.id === fromId) {
        const next = { ...row, scope: { ...row.scope, id: toId } };
        moveFact('setting', settingKey(row), next, settingKey(next));
      }
      for (const row of [...(s.receipts || [])]) if (row.recipientId === fromId) {
        const next = { ...row, recipientId: toId };
        moveFact('receipt', FACTS.receipt.key(row), next, FACTS.receipt.key(next));
      }
      // Pending delivery targets are commit-plane routing state, not historical
      // authorship. Move only the live target; event/audit history remains old-id provenance.
      for (const intent of s.intents || []) if ((intent.status === 'pending' || intent.status === 'failed') && intent.target === fromId) intent.target = toId;

      for (const { d, before, after } of domainPlans) {
        const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
        for (const k of keys) {
          const b = Object.prototype.hasOwnProperty.call(before, k) ? before[k] : ABSENT;
          const a = Object.prototype.hasOwnProperty.call(after, k) ? after[k] : ABSENT;
          if (same(b, a)) continue;
          apply(d.coll, k, a === ABSENT ? ABSENT : a);
        }
      }
      event(s, actor, 'identity.rekeyed', null, { fromId, toId, resumed });
      return { fromId, toId, kind: who.kind, resumed };
    });
  }

  // ---------- access audit: bookkeeping in the commit plane, never a fact, never an event ----------
  function recordAccess(cred, p = {}, key) {
    return run(cred, 'access.record', p, key, (s, actor) => {
      if (!s.audits) s.audits = [];
      const rec = { id: nextId(s, 'au'), at: clock(), actor, op: txt(p.op, 'op'), targetClass: txt(p.targetClass, 'targetClass'), targetRef: p.targetRef ? cloneJsonData(p.targetRef) : null, meta: p.meta ? cloneJsonData(p.meta) : null };
      s.audits.push(rec);
      return { id: rec.id };
    });
  }
  function readAudits(cred, filter = {}) {
    const s = store.read(), actor = ctxActor(cred);
    const all = s.audits || [];
    const control = decide(s.world, actor, 'control', { kind: 'control' }).allow;
    return all.filter(a => control || a.actor === actor).filter(a => !filter.actor || a.actor === filter.actor).map(a => cloneJsonData(a));
  }
  function archiveAudits(cred, p) {
    const actor = ctxActor(cred), s = store.read();
    must(s.world, actor, 'control', { kind: 'control' });
    const before = txt(p && p.before, 'before');
    if (!s.audits || !s.audits.length) return { moved: 0 };
    if (typeof store.archive !== 'function') throw err('INVALID', 'storage cannot archive');
    return store.archive('audits', a => a.at < before); // moved, never deleted
  }

  // ---------- lines ----------
  function lineTypeOf(s, id) {
    const human = findIn(s.world.lineTypes, x => x.id === id); if (human) return human;
    for (const f of features.values()) { const lt = f.lineTypes.find(x => x.id === id); if (lt) return { ...lt, ownerFeatureId: f.id }; }
    return null;
  }
  function link(cred, p, key) {
    return run(cred, 'line.create', p, key, (s, actor) => {
      const lt = lineTypeOf(s, p.lineTypeId); if (!lt) throw err('UNKNOWN_LINE_TYPE');
      const a = liveThing(s, p.from), b = liveThing(s, p.to);
      mustThing(s.world, actor, 'write', a);
      mustThing(s.world, actor, 'read', b);
      if (lt.rule) { const r = lt.rule(actor, a, b, s); if (r && r.allow === false) throw err('DENIED', r.reason || 'LINE_RULE'); }
      if (lt.acyclic) { // would b reach a through live lines of this type?
        const seen = new Set(), stack = [b.id];
        while (stack.length) { const c = stack.pop(); if (c === a.id) throw err('LINE_CYCLE'); if (seen.has(c)) continue; seen.add(c);
          for (const l of Object.values(s.lines)) if (!l.tombstone && l.lineTypeId === lt.id && l.from === c) stack.push(l.to); }
      }
      const rec = { id: nextId(s, 'ln'), from: a.id, to: b.id, lineTypeId: lt.id, tombstone: null };
      apply('line', rec.id, rec); event(s, actor, 'line.created', a.id, { line: rec.id }); return { ...rec };
    });
  }

  // ---------- receipts: delivered / seen / handled, per recipient ----------
  // delivered / seen / handled are per event and per person (design: Receipt {eventId, recipientId, …}).
  // Without eventId it means the latest change of that thing — what the person is looking at now.
  // A receipt's own event is not about the thing (thingId null): marking something seen tells nobody.
  function mark(cred, p, key) {
    return run(cred, 'receipt', p, key, (s, actor) => {
      const t = liveThing(s, p.thingId);
      mustThing(s.world, actor, 'read', t);
      if (!['delivered', 'seen', 'handled'].includes(p.what)) throw err('INVALID', 'what');
      if (p.what === 'seen' && !feature(t.featureId).input[INPUT.MARK_SEEN]) throw err('DENIED', 'FEATURE_SAYS_NO');
      const ev = p.eventId ? eventOf(s, p.eventId) : lastEventOf(s, t.id);
      if (!ev || ev.thingId !== t.id) throw err('NOT_FOUND');
      const r = findIn(s.receipts, x => x.eventId === ev.id && x.recipientId === actor)
        || { eventId: ev.id, thingId: t.id, recipientId: actor, delivered: null, seen: null, handled: null };
      const next = apply('receipt', ev.id + '|' + actor, { ...r, [p.what]: r[p.what] || clock() });
      event(s, actor, 'receipt.put', null, { eventId: ev.id, what: p.what });
      return { ...next };
    });
  }

  // ---------- keys: plaintext leaves once, only a fingerprint stays ----------
  function issueKey(cred, p, key) {
    let plaintext = null;
    const rec = control(cred, 'key.issue', { identityId: p.identityId, n: p.nonce || null }, key, (s, actor) => {
      if (!findIn(s.world.identities, x => x.id === p.identityId)) throw err('UNKNOWN_IDENTITY');
      plaintext = crypto.randomBytes(24).toString('base64url');
      const r = { id: nextId(s, 'key'), identityId: p.identityId, fingerprint: keyFingerprint(plaintext,'json-sha256'), scheme: 'json-sha256', createdAt: clock(), revokedAt: null };
      apply('key', r.id, r); event(s, actor, 'key.issued', null, { id: r.id, identityId: p.identityId }); return { id: r.id };
    });
    return plaintext ? { ...rec, plaintext } : rec; // duplicates never re-reveal
  }
  function importKeyFingerprint(cred, p, key) {
    return control(cred, 'key.import', p, key, (s, actor) => {
      if (!findIn(s.world.identities, x => x.id === p.identityId)) throw err('UNKNOWN_IDENTITY');
      const scheme = p.scheme == null ? 'json-sha256' : txt(p.scheme,'scheme');
      if (!KEY_SCHEMES.includes(scheme)) throw err('INVALID','unknown key fingerprint scheme');
      const r = { id: nextId(s, 'key'), identityId: p.identityId, fingerprint: txt(p.fingerprint, 'fingerprint'), scheme, createdAt: clock(), revokedAt: null, imported: true };
      apply('key', r.id, r); event(s, actor, 'key.imported', null, { id: r.id }); return { id: r.id };
    });
  }
  function revokeKey(cred, p, key) {
    return control(cred, 'key.revoke', p, key, (s, actor) => {
      const r = findIn(s.world.keys, k => k.id === p.id); if (!r) throw err('NOT_FOUND');
      apply('key', r.id, { ...r, revokedAt: r.revokedAt || clock() }); event(s, actor, 'key.revoked', null, { id: r.id }); return { id: r.id, revoked: true };
    });
  }
  function identityForKey(plaintext) { // authentication only: who holds this key (null if unknown or the key is revoked). What they may do is decided per action by decide().
    const w = store.read().world;
    const cache = new Map();
    for (const k of w.keys) {
      if (!k || k.revokedAt) continue;
      const scheme = k.scheme || 'json-sha256'; // pre-scheme rows keep their original semantics
      if (!KEY_SCHEMES.includes(scheme)) continue;
      if (!cache.has(scheme)) cache.set(scheme,keyFingerprint(plaintext,scheme));
      if (k.fingerprint === cache.get(scheme)) return k.identityId;
    }
    return null;
  }

  // ---------- login credentials: the trunk keeps only "this verifier's credential ref belongs to this identity" ----------
  function bindCredential(cred, p, key) {
    return control(cred, 'credential.bind', p, key, (s, actor) => {
      const who = findIn(s.world.identities, x => x.id === p.identityId); if (!who) throw err('UNKNOWN_IDENTITY');
      if (who.kind !== 'human') throw err('INVALID', 'login credentials are for humans; AIs use keys');
      const vid = txt(p.verifierId, 'verifier id'); if (!verifiers.has(vid)) throw err('UNKNOWN_VERIFIER');
      const ref = txt(p.credentialRef, 'credential ref');
      const taken = s.world.credentials.find(c => !c.revokedAt && c.verifierId === vid && c.credentialRef === ref);
      if (taken && taken.identityId !== who.id) throw err('CREDENTIAL_TAKEN');
      if (taken) return { id: taken.id };
      const r = { id: nextId(s, 'cred'), identityId: who.id, verifierId: vid, credentialRef: ref, createdAt: clock(), revokedAt: null };
      apply('credential', r.id, r); event(s, actor, 'credential.bound', null, { id: r.id, identityId: who.id, verifierId: vid }); return { id: r.id };
    });
  }
  function unbindCredential(cred, p, key) {
    return control(cred, 'credential.unbind', p, key, (s, actor) => {
      const r = findIn(s.world.credentials, c => c.id === p.id); if (!r) throw err('NOT_FOUND');
      apply('credential', r.id, { ...r, revokedAt: r.revokedAt || clock() }); event(s, actor, 'credential.unbound', null, { id: r.id, identityId: r.identityId, verifierId: r.verifierId }); return { id: r.id, revoked: true };
    });
  }
  // for a credential adapter: proof -> verifier -> bound, active identity id; anything else -> null. Never trusts a claimed actor.
  function identityForLogin(verifierId, proof) {
    const verify = verifiers.get(String(verifierId || '')); if (!verify) return null;
    let out = null; try { out = verify(proof); } catch { return null; }
    const ref = out && typeof out.credentialRef === 'string' ? out.credentialRef : null; if (!ref) return null;
    const w = store.read().world;
    const b = w.credentials.find(c => !c.revokedAt && c.verifierId === verifierId && c.credentialRef === ref); if (!b) return null;
    const who = w.identities.find(i => i.id === b.identityId); if (!who) return null;
    if (!canSignIn(w, who.id)) return null; // left / revoked people do not get in (the one rule, in access.js); every action is still decided by decide()
    return who.id;
  }

  // ---------- post-commit consumers ----------
  // Every intent is asked again at send time with the same tests used when it was queued:
  // revoked shares, revoked people and switched-off prefs are dropped, not sent; a disabled
  // feature's queue is held (nothing sent, nothing lost). A consumer that returns a promise
  // is only counted done when that promise resolves. "In flight" lives only in this process's memory:
  // after a restart it is gone and the intent is simply pending again (sent again rather than never).
  // If recording the outcome fails, the intent stays pending and is retried; the failure is kept in
  // dispatchProblems(), not swallowed.
  const inflight = new Set();
  const problems = [];
  function noteProblem(intentId, error) { problems.push({ intentId, error, at: clock() }); if (problems.length > 50) problems.shift(); }
  function sendVerdict(s, it, ev) {
    if (!ev) return 'drop';
    const th = ev.thingId ? s.things[ev.thingId] : null;
    const pl = th ? findIn(s.world.placements, x => x.featureId === th.featureId) : null;
    if (it.capId === BUILTIN.DELIVERY) {
      if (!th || !pl) return 'drop';
      if (pl.status === 'disabled') return 'hold';
      const pref = deliveryPref(s.world, it.target, ev, th);
      if (!pref || !(pref.channels || []).includes(it.channel)) return 'drop';
      return 'send';
    }
    const cap = capabilities.get(it.capId); if (!cap) return 'drop';
    if (cap.subjectOf) {
      const ctx = capContext(s, cap, ev, it.changeRef); if (!ctx) return 'drop';
      if (ctx.placement.status === 'disabled') return 'hold';
      if (!ctx.enabled) return 'drop';
      if (cap.targets) {
        const targets = cap.targets(ctx.subject, ctx.change, cloneJsonData(ev), ctx.params, capRead(s));
        if (!Array.isArray(targets) || !targets.some(x => x == null ? it.target == null : String(x) === String(it.target))) return 'drop';
      }
      return 'send';
    }
    if (th && !pl) return 'drop';
    if (pl && pl.status === 'disabled') return 'hold';
    if (th && !settingValue(s.world, it.capId, { kind: 'room', id: pl.roomId }, { featureId: th.featureId }).enabled) return 'drop';
    return 'send';
  }
  // an intent's own status is bookkeeping; the receipt a successful delivery leaves is a fact, written by this effect
  function receiptJson(value) {
    if (value === undefined) return null;
    try { return cloneJsonData(value); }
    catch { throw err('INVALID', 'consumer receipt must be JSON'); }
  }
  function retryAt(it, at) {
    const delay = Number((it.backoff || [])[Math.max(0, it.attempts - 1)] || 0);
    return new Date(Date.parse(at) + delay).toISOString();
  }
  function settleIntent(d, it, ok, error, receipt, at) {
    if (ok) {
      it.status = 'done'; it.lastError = null; it.nextAttemptAt = null; it.failedAt = null;
      it.receipt = receiptJson(receipt);
    } else {
      it.lastError = error || 'consumer failed';
      if (it.attempts >= it.maxAttempts) { it.status = 'failed'; it.failedAt = at; it.nextAttemptAt = null; }
      else it.nextAttemptAt = retryAt(it, at);
    }
    if (!(ok && it.capId === BUILTIN.DELIVERY)) return;
    const ev = eventOf(d, it.eventId); if (!ev || !ev.thingId) return;
    const rc = findIn(d.receipts, x => x.eventId === ev.id && x.recipientId === it.target)
      || { eventId: ev.id, thingId: ev.thingId, recipientId: it.target, delivered: null, seen: null, handled: null };
    if (rc.delivered) return;
    apply('receipt', ev.id + '|' + it.target, { ...rc, delivered: clock() });
    if (!cur.ev) event(d, null, 'receipt.delivered', null, {});
  }
  const dueAt = (it, nowMs) => !it.nextAttemptAt || (Number.isFinite(Date.parse(it.nextAttemptAt)) && Date.parse(it.nextAttemptAt) <= nowMs);
  function dispatch() {
    const s = store.read(), done = [], waiting = [];
    const roundAt = clock(), roundMs = Date.parse(roundAt);
    if (!Number.isFinite(roundMs)) throw err('INVALID', 'clock must return an ISO date');
    // failed is terminal for automatic sending, but not stale forever: every round rechecks whether it is still allowed.
    for (const it of s.intents.filter(i => i.status === 'failed')) {
      if (sendVerdict(s, it, eventOf(s, it.eventId)) === 'drop') done.push({ id: it.id, reconcileDrop: true, error: 'no longer allowed' });
    }
    for (const it of s.intents.filter(i => i.status === 'pending' && !inflight.has(i.id) && dueAt(i, roundMs))) {
      const ev = eventOf(s, it.eventId);
      const verdict = sendVerdict(s, it, ev);
      if (verdict === 'hold') continue;
      if (verdict === 'drop') { done.push({ id: it.id, dropped: true, error: 'no longer allowed' }); continue; }
      const cap = capabilities.get(it.capId);
      let ok = false, error = null, out, receipt = null;
      try {
        if (it.capId === BUILTIN.DELIVERY) { const ch = channels.get(it.channel); if (!ch) throw new Error('channel gone'); out = ch(structuredClone(ev), { target: it.target, correction: !!ev.correctionOf }); }
        else if (cap && typeof cap.consumer === 'function') {
          const ctx = cap.subjectOf ? capContext(s, cap, ev, it.changeRef) : null;
          out = cap.consumer(structuredClone(ev), { subject: ctx ? ctx.subject : (ev.thingId && s.things[ev.thingId] ? cloneJsonData(s.things[ev.thingId]) : null), change: ctx ? ctx.change : null, target: it.target || null, correction: !!ev.correctionOf });
        }
        if (out && typeof out.then === 'function') { inflight.add(it.id); waiting.push([it.id, out]); }
        else { receipt = receiptJson(out); ok = true; }
      } catch (e) { error = String(e && e.message || e); }
      done.push(out && typeof out.then === 'function' ? { id: it.id, ok: null, pending: true, error: null, attemptAt: roundAt } : { id: it.id, ok, error, receipt, attemptAt: roundAt });
    }
    // handlers first (they run later, asynchronously), so a failed record below never strands a send in flight
    for (const [id, p] of waiting) {
      const finishSend = (ok, error, value) => {
        inflight.delete(id);
        let receipt = null;
        if (ok) try { receipt = receiptJson(value); } catch (e) { ok = false; error = String(e && e.message || e); }
        const at = clock();
        try { commit({ effect: 'delivery' }, d => { const it = d.intents.find(i => i.id === id); if (!it || it.status !== 'pending') return; settleIntent(d, it, ok, error, receipt, at); }); }
        catch (e) { noteProblem(id, 'recording ' + (ok ? 'success' : 'failure') + ' failed: ' + String(e && e.message || e)); } // stays pending → retried
      };
      p.then(v => finishSend(true, null, v), e => finishSend(false, String(e && e.message || e), null));
    }
    if (done.length) try { commit({ effect: 'delivery' }, d => { for (const r of done) { const it = d.intents.find(i => i.id === r.id); if (!it) continue;
      if (r.reconcileDrop && it.status === 'failed') { it.status = 'dropped'; it.droppedReason = r.error; continue; }
      if (it.status !== 'pending') continue;
      if (r.dropped) { it.status = 'dropped'; it.droppedReason = r.error; continue; }
      it.attempts += 1; it.lastAttemptAt = r.attemptAt;
      if (r.pending) continue;
      settleIntent(d, it, r.ok, r.error, r.receipt, r.attemptAt); } }); } catch (e) { for (const r of done) noteProblem(r.id, 'recording dispatch failed: ' + String(e && e.message || e)); throw e; }
    return done;
  }

  // Failed intents are visible only to the person they target; untargeted work belongs to control.
  // The current send verdict is recomputed on read, so revoked access disappears before reconcile writes dropped.
  function failedIntents(cred) {
    const s = store.read(), actor = ctxActor(cred), control = decide(s.world, actor, 'control', { kind: 'control' }).allow;
    return s.intents.filter(it => it.status === 'failed')
      .filter(it => it.target ? it.target === actor : control)
      .filter(it => sendVerdict(s, it, eventOf(s, it.eventId)) === 'send')
      .map(it => cloneJsonData(it));
  }
  function retryIntent(cred, p, key) {
    return run(cred, 'intent.retry', p, key, (s, actor) => {
      const it = s.intents.find(x => x.id === p.id); if (!it || it.status !== 'failed') throw err('NOT_FOUND');
      if (it.target) { if (it.target !== actor) throw err('DENIED'); must(s.world, actor, 'write', { kind: 'self', subject: actor }); }
      else must(s.world, actor, 'control', { kind: 'control' });
      const verdict = sendVerdict(s, it, eventOf(s, it.eventId));
      if (verdict === 'drop') { it.status = 'dropped'; it.droppedReason = 'no longer allowed'; return { id: it.id, status: 'dropped' }; }
      if (verdict === 'hold') return { id: it.id, status: 'failed', held: true };
      it.status = 'pending'; it.attempts = 0; it.nextAttemptAt = null; it.failedAt = null; it.lastError = null;
      return { id: it.id, status: 'pending' };
    });
  }

  // Internal maintenance for stale idempotency namespaces. Callers must name the
  // exact internal key fragment they are retiring; ordinary business requests stay untouched.
  function compactRequests({ dropContains = [], dropLegacyContains = [], before = null } = {}) {
    const needles=[...new Set((Array.isArray(dropContains)?dropContains:[]).map(x=>String(x||'')).filter(Boolean))];
    const legacy=[...new Set((Array.isArray(dropLegacyContains)?dropLegacyContains:[]).map(x=>String(x||'')).filter(Boolean))];
    const cutoff=before==null?'':String(before||'').trim();
    const shouldDrop=(key,row)=>{
      if(needles.some(n=>key.includes(n)))return true;
      if(legacy.some(n=>key.includes(n))&&!(row&&row.at))return true;
      if(cutoff&&row&&row.at&&String(row.at)<cutoff)return true;
      return false;
    };
    const current=store.read().requests||{},pending=Object.entries(current).filter(([key,row])=>shouldDrop(key,row)).length;
    if(!pending)return{removed:0,remaining:Object.keys(current).length};
    return commit({effect:'compaction'},d=>{
      let removed=0;
      for(const [key,row] of Object.entries(d.requests||{})){
        if(!shouldDrop(key,row))continue;
        delete d.requests[key];removed++;
      }
      return{removed,remaining:Object.keys(d.requests||{}).length};
    });
  }

  // keep the queue from growing forever: finished intents beyond keepPerCap fold into counts
  function compactIntents({ keepPerCap = 50 } = {}) {
    return commit({ effect: 'compaction' }, d => {
      const live = [], byCap = new Map();
      for (const it of d.intents) { if (it.status === 'pending' || it.status === 'failed') { live.push(it); continue; } const g = byCap.get(it.capId) || []; g.push(it); byCap.set(it.capId, g); }
      d.intentSummary = d.intentSummary || {};
      const kept = [];
      for (const [cap, g] of byCap) { const keep = g.slice(-Math.max(0, keepPerCap)), gone = g.slice(0, g.length - keep.length); kept.push(...keep);
        if (gone.length) { const sum = d.intentSummary[cap] || { count: 0, states: {} }; sum.count += gone.length; for (const x of gone) sum.states[x.status] = (sum.states[x.status] || 0) + 1; d.intentSummary[cap] = sum; } }
      d.intents = [...live, ...kept];
      return { live: live.length, kept: kept.length };
    });
  }

  // ---------- archive (rule agreed 10.10 13:58: moved, never deleted, still found) ----------
  // When things count as old is the control holder's call (passed in as `before`); events a
  // pending intent still needs stay live.
  function archiveEvents(cred, p) {
    const actor = ctxActor(cred), s = store.read();
    must(s.world, actor, 'control', { kind: 'control' });
    const before = txt(p && p.before, 'before');
    if (typeof store.archive !== 'function') throw err('INVALID', 'storage cannot archive');
    const pending = new Set(s.intents.filter(i => i.status === 'pending' || i.status === 'failed').map(i => i.eventId));
    const cold = e => e.at < before && !pending.has(e.id);
    const transientIds = new Set(s.events.filter(e => cold(e) && e.history === 'transient').map(e => e.id));
    const r = store.archive('events', e => cold(e) && e.history !== 'transient');
    const retired = transientIds.size;
    commit({ effect: 'archive' }, d => {
      if (retired) d.events = d.events.filter(e => !transientIds.has(e.id));
      event(d, null, 'events.archived', null, { before, moved: r.moved, retired, by: actor });
      cur.ev.notice = true;
    });
    return { ...r, retired };
  }

  // the storage layer had to open an older copy: write it down, so whoever holds control is told
  const recoveredFrom = typeof store.recovered === 'function' ? store.recovered() : null;
  if (recoveredFrom) commit({ effect: 'recovery' }, s => { event(s, null, 'store.recovered', null, { ...recoveredFrom }); cur.ev.notice = true; });

  return {
    registerChannel, registerVerifier, registerTimeRule, compactRequests, compactIntents, archiveEvents, failedIntents, retryIntent, dispatchProblems: () => problems.map(p => ({ ...p })), _inflight: () => [...inflight],
    registerCapability, registerFeature, upgradeFeature, uninstallFeature, purgeFeatureData, bootstrap,
    putIdentity, rekeyIdentity, putState, putRoom, putRelationType, putLineType, relate, unrelate, setHouseGrant, registerSettingSpec, setSetting, setControl, placement, removeWorld,
    createThing, updateThing, shareThing, transition, removeThing, recordOccurrence, updateOccurrence, link, mark,
    registerDomain, domainOp, recordAccess, readAudits, archiveAudits,
    issueKey, importKeyFingerprint, revokeKey, identityForKey, bindCredential, unbindCredential, identityForLogin, dispatch,
    _features: () => [...features.values()], _capabilities: () => [...capabilities.values()], _verifiers: () => [...verifiers.keys()], _specs: () => [...specs.values()], _settingValue: settingValue, _settingRecord: (w,specId,scope,about) => { const r=settingRec(w,specId,scope,about); return r?cloneJsonData(r):null; }, _rulesFor: rulesFor, _timeRule: id => timeRules.get(String(id || '')) || null, _lineTypeOf: id => lineTypeOf(store.read(), id),
    _factKind: coll => !!kindOf(String(coll || '')), _factAt: (coll, key) => { const F = kindOf(String(coll || '')); if (!F) return ABSENT; const v = factAt(store.read(), String(coll), String(key), F); return v === ABSENT ? ABSENT : cloneJsonData(v); },
  };
}

module.exports = { createKernel, ABSENT, FACTS };