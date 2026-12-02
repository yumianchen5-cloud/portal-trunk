'use strict';

// core-next/views.js — every read goes through the same decide(). Settings,
// projections and the calendar are derived from registrations + data; none of
// them knows any concrete feature, room or person.

const { decide, canReadGrantsOf, isHidden } = require('./access');
const { createEventReader } = require('./events');
const { BUILTIN, BUILTIN_SETTINGS, INPUT } = require('./capabilities');
const { ABSENT, FACTS } = require('./kernel');

function createViews({ store, kernel, authenticate, now = () => new Date() }) {
  const rulesFor = kernel._rulesFor;
  const actorOf = cred => { const a = authenticate(cred); if (!a) { const e = new Error('UNAUTHENTICATED'); e.code = 'UNAUTHENTICATED'; throw e; } return a; };
  // One permission question, different filters by use: may this actor see this thing at all (canSee) —
  // everyday lists also leave out deleted things (visible); history keeps them, deletion leaves a trace.
  const canSee = (w, actor, th) => decide(w, actor, 'read', { kind: 'thing', thing: th }, rulesFor).allow;
  const visible = (w, actor, th) => !th.tombstone && canSee(w, actor, th);
  const inHouse = (w, actor) => decide(w, actor, 'read', { kind: 'directory' }).allow; // still here at all (state not revoked)
  const events = createEventReader(store);
  // A thing's past versions are not stored on the thing: they are read off the commits that raised its
  // version (#3a2069da §2.4), in the shape #e8 always gave them. Removal and purge raise the version too,
  // but were never a past version, so they are not listed.
  const PAST = {
    'thing.updated': b => ({ body: b.body, time: b.time }),
    'thing.corrected': b => ({ body: b.body, time: b.time }),
    'thing.transitioned': b => ({ state: b.state }),
    'thing.ended': b => ({ state: b.state }),
    'feature.upgraded': (b, e) => ({ body: b.body, featureVersion: b.featureVersion || e.payload.from, reason: 'feature-upgrade' }),
  };
  function pastByThing(list, only) {
    const out = new Map();
    for (const e of list) {
      const shape = PAST[e.kind]; if (!shape) continue;
      for (const ch of e.changes || []) {
        if (ch.ref.coll !== 'thing' || (only && ch.ref.key !== only) || !ch.before || !ch.after || !(ch.after.version > ch.before.version)) continue;
        const v = { version: ch.before.version, ...shape(ch.before, e), at: e.at, by: e.actor };
        if (!out.has(ch.ref.key)) out.set(ch.ref.key, []);
        out.get(ch.ref.key).push(structuredClone(v));
      }
    }
    return out;
  }
  const versionsOf = (s, id) => pastByThing(events(s).touching('thing', id).list, id).get(id) || [];
  const withPast = (th, past) => ({ ...structuredClone(th), history: past || [] });

  function currentThing(cred, id) {
    const s = store.read(), actor = actorOf(cred), th = s.things[id];
    if (!th || !visible(s.world, actor, th)) return null;
    return withPast(th, []);
  }
  function getThing(cred, id) {
    const s = store.read(), actor = actorOf(cred), th = s.things[id];
    if (!th || !visible(s.world, actor, th)) return null;
    return withPast(th, versionsOf(s, id));
  }
  function listThings(cred, filter = {}) {
    const s = store.read(), actor = actorOf(cred);
    const list = Object.values(s.things).filter(t => visible(s.world, actor, t))
      .filter(t => !filter.featureId || t.featureId === filter.featureId)
      .filter(t => !filter.roomId || t.roomId === filter.roomId);
    // Current lists stay bounded: history is an explicit read (getThing/history), never an
    // implicit full-archive scan attached to every row.
    return list.map(t => withPast(t, []));
  }
  // history and tombstones are judged against the thing they belong to (kept access context), never on their own
  function history(cred, thingId) {
    const s = store.read(), actor = actorOf(cred), th = s.things[thingId];
    if (!th || !canSee(s.world, actor, th)) return null;   // history keeps deleted things (with their tombstone)
    const ev = events(s).forThing(thingId);                // live and archived together
    const versions = pastByThing(ev.list, thingId).get(thingId) || [];
    const out = { thing: { id: th.id, state: th.state, version: th.version, tombstone: th.tombstone ? { ...th.tombstone } : null }, versions, events: ev.list.map(e => ({ ...e })) };
    if (ev.unreadable) out.archiveUnreadable = ev.unreadable; // said out loud, not hidden
    return out;
  }
  // ---------- any fact at any point: read off the commits (#3a2069da 2.4) ----------
  // Who may look at a fact's past is the same door as who may look at the fact: judged on the fact as it
  // is now, or — once it is gone — as it last was. Someone who could not read it learns nothing (NOT_FOUND).
  const DIRECTORY_FACTS = new Set(['identity', 'state', 'room', 'relationType', 'lineType', 'relation']);
  function mayRead(s, actor, coll, v) {
    const w = s.world;
    if (!inHouse(w, actor)) return false;
    const thingOk = id => { const th = s.things[id]; return !!th && canSee(w, actor, th); };
    const controlOk = () => decide(w, actor, 'control', { kind: 'control' }).allow;
    if (DIRECTORY_FACTS.has(coll)) return decide(w, actor, 'read', { kind: 'directory' }).allow;
    switch (coll) {
      case 'thing': return canSee(w, actor, v);
      case 'occurrence': return thingOk(v.planThingId);
      case 'line': return thingOk(v.from) && thingOk(v.to);
      case 'receipt': return v.recipientId === actor || controlOk();
      case 'houseGrant': case 'controlGrant': return canReadGrantsOf(w, actor, v.subject);
      case 'key': case 'credential': return controlOk();
      case 'placement':
        return !!(v && v.roomId) && decide(w, actor, 'manifest', { kind: 'room', roomId: v.roomId }, rulesFor).allow;
      case 'setting': {
        const scope = v && v.scope;
        if (!scope || !scope.kind) return false;
        if (scope.kind === 'identity') return decide(w, actor, 'read', { kind: 'self', subject: scope.id }).allow;
        if (scope.kind === 'room') return !!scope.id && decide(w, actor, 'read', { kind: 'roomSettings', roomId: scope.id }, rulesFor).allow;
        if (scope.kind === 'house') return controlOk();
        return false;
      }
      default:
        if (coll.startsWith('domain:')) return controlOk();
        return false;
    }
  }
  function notFound() { const e = new Error('NOT_FOUND'); e.code = 'NOT_FOUND'; return e; }
  // every change of one fact, oldest first, after the read door
  function factChanges(cred, ref) {
    const s = store.read(), actor = actorOf(cred);
    const coll = String(ref && ref.coll || ''), key = String(ref && ref.key || '');
    if (!FACTS[coll] && !kernel._factKind(coll)) throw notFound();
    const list = events(s).touching(coll, key).list;
    const out = [];
    for (const e of list) for (const c of e.changes) if (c.ref.coll === coll && c.ref.key === key) out.push({ eventId: e.id, seq: e.seq, at: e.at, kind: e.kind, before: c.before, after: c.after });
    const now = kernel._factAt(coll, key);
    const judge = now !== ABSENT ? now : [...out].reverse().map(x => x.after !== ABSENT ? x.after : x.before).find(v => v !== ABSENT);
    if (judge == null || !mayRead(s, actor, coll, judge)) throw notFound();
    return { s, list: out };
  }
  // what the fact was right after a given commit (ABSENT then, or never seen: NOT_FOUND)
  function at(cred, ref, atEventId) {
    const { s, list } = factChanges(cred, ref);
    const mark = events(s).byId(atEventId); if (!mark) throw notFound();
    const upTo = list.filter(x => x.seq <= mark.seq);
    const last = upTo[upTo.length - 1];
    if (!last || last.after === ABSENT) throw notFound();
    return structuredClone(last.after);
  }
  function versions(cred, ref) {
    return factChanges(cred, ref).list.map(x => ({ eventId: x.eventId, seq: x.seq, at: x.at, kind: x.kind, value: x.after === ABSENT ? ABSENT : structuredClone(x.after) }));
  }
  function search(cred, q) {
    const needle = String(q || '').toLowerCase(); if (!needle) return [];
    const searchable = new Set(kernel._features().filter(f => f.input[INPUT.SEARCH]).map(f => f.id)); // each feature's own yes/no
    return listThings(cred).filter(t => searchable.has(t.featureId) && JSON.stringify(t.body || {}).toLowerCase().includes(needle)).map(t => ({ id: t.id, featureId: t.featureId, roomId: t.roomId }));
  }
  function lines(cred, thingId) {
    const s = store.read(), actor = actorOf(cred);
    return Object.values(s.lines).filter(l => !l.tombstone && (l.from === thingId || l.to === thingId))
      .filter(l => [l.from, l.to].every(x => s.things[x] && visible(s.world, actor, s.things[x])))
      .map(l => ({ ...l }));
  }
  function people(cred) {
    const s = store.read(), actor = actorOf(cred);
    if (!inHouse(s.world, actor)) return [];             // state revokes grants → denied everything, the list of people included
    return s.world.identities.filter(i => !isHidden(s.world, i.id)).map(i => ({ id: i.id, kind: i.kind, displayName: i.displayName }));
  }
  function relations(cred) {
    const s = store.read(), actor = actorOf(cred);
    if (!inHouse(s.world, actor)) return [];
    return s.world.relations.filter(r => !isHidden(s.world, r.a) && !isHidden(s.world, r.b)).map(r => ({ ...r }));
  }
  // grants a subject holds (shared rooms only): the subject itself or a control holder may look
  function grantsOf(cred, subjectId) {
    const s = store.read(), actor = actorOf(cred), w = s.world;
    return canReadGrantsOf(w, actor, subjectId) ? w.houseGrants.filter(g => g.subject === subjectId).map(g => ({ ...g, kind: 'house' })) : null;
  }
  function receipts(cred, thingId) {
    const s = store.read(), actor = actorOf(cred), th = s.things[thingId];
    if (!th || !visible(s.world, actor, th)) return null;
    // one receipt per event, newest change first
    return s.receipts.filter(r => r.thingId === thingId && r.recipientId === actor).map(r => ({ ...r }))
      .sort((a, b) => Number(String(b.eventId).split('-').pop()) - Number(String(a.eventId).split('-').pop()));
  }

  // Settings: one surface, grouped by whose each setting is. Controls grow only where a spec applies; values are data or the spec default.
  function control(w, sp, scope, about) {
    const row = kernel._settingRecord(w, sp.id, scope, about);
    return { specId: sp.id, declaredBy: { ...sp.declaredBy }, scope: { ...scope }, about: about ? { ...about } : null,
      value: kernel._settingValue(w, sp.id, scope, about), version: row ? Number(row.version || 0) : 0, persisted: !!row };
  }
  function controlsFor(w, scope, featureOk) {
    const out = [];
    for (const sp of kernel._specs()) {
      if (!sp.scopes.includes(scope.kind)) continue;
      if (sp.about !== 'feature') { out.push(control(w, sp, scope, null)); continue; }
      for (const f of kernel._features()) if (sp.appliesTo(f) && featureOk(f.id)) out.push(control(w, sp, scope, { featureId: f.id, roomId: null }));
    }
    // narrower records someone already set (e.g. hide one feature in one room) show up as their own controls
    for (const r of w.settings) if (r.scope.kind === scope.kind && (r.scope.id || null) === (scope.id || null) && r.about && r.about.roomId && featureOk(r.about.featureId)) {
      const sp = kernel._specs().find(x => x.id === r.specId); if (sp) out.push(control(w, sp, scope, r.about));
    }
    return out;
  }
  // what the storage layer had to say (an older copy opened, events archived): control holders only
  function notices(cred) {
    const s = store.read(), actor = actorOf(cred);
    if (!decide(s.world, actor, 'control', { kind: 'control' }).allow) return [];
    return events(s).ofKinds(['store.recovered', 'events.archived']).list.map(e => ({ id: e.id, kind: e.kind, at: e.at, payload: { ...e.payload } })); // archived notices still count
  }
  function settingsSurface(cred) {
    const s = store.read(), actor = actorOf(cred), w = s.world;
    if (!w.identities.find(i => i.id === actor)) return null;
    if (!inHouse(w, actor)) return null;                 // revoked: no settings surface at all (mine, rooms, shared, house)
    const ctl = decide(w, actor, 'control', { kind: 'control' }).allow; // a revoked control holder sees no house data
    const placementOf = id => w.placements.find(p => p.featureId === id) || null;
    // my own settings grow only for features I can actually reach — human or AI, same logic
    const reachable = fid => { const pl = placementOf(fid); return !!pl && decide(w, actor, 'read', { kind: 'feature', featureId: fid, roomId: pl.roomId }, rulesFor).allow; };
    const mine = {
      controls: controlsFor(w, { kind: 'identity', id: actor }, reachable),
      relations: w.relations.filter(r => (r.a === actor || r.b === actor) && !isHidden(w, r.a === actor ? r.b : r.a)).map(r => ({ ...r })),
    };
    const rooms = w.rooms.filter(r => r.owner === actor || (!r.owner && ctl)).map(r => ({
      roomId: r.id, owner: r.owner || null,
      features: w.placements.filter(p => p.roomId === r.id).map(p => ({ featureId: p.featureId, status: p.status })),
      controls: controlsFor(w, { kind: 'room', id: r.id }, fid => { const pl = placementOf(fid); return !!pl && pl.roomId === r.id; }),
      // what the owner chose to show, and to whom (things born here, wherever they sit now)
      shared: r.owner !== actor ? [] : Object.values(s.things)
        .filter(t => !t.tombstone && Array.isArray(t.sharedWith) && t.sharedWith.length && (t.originPrivacy ? t.originPrivacy.roomId === r.id : t.roomId === r.id))
        .map(t => ({ thingId: t.id, sharedWith: [...t.sharedWith] })),
    }));
    const house = !ctl ? null : {
      controls: controlsFor(w, { kind: 'house', id: null }, () => true),
      identities: w.identities.filter(i => !isHidden(w, i.id)).map(i => ({ ...i })),
      left: w.identities.filter(i => isHidden(w, i.id)).map(i => ({ ...i })),
      states: w.states.map(x => ({ ...x })), rooms: w.rooms.map(r => ({ ...r })),
      relationTypes: w.relationTypes.map(x => ({ ...x })), lineTypes: w.lineTypes.map(x => ({ ...x })),
      houseGrants: w.houseGrants.map(x => ({ ...x })), controlHolders: w.controlGrants.map(g => g.subject),
      keys: w.keys.map(k => ({ id: k.id, identityId: k.identityId, createdAt: k.createdAt, revokedAt: k.revokedAt })),
      credentials: w.credentials.map(c => ({ id: c.id, identityId: c.identityId, verifierId: c.verifierId, createdAt: c.createdAt, revokedAt: c.revokedAt })), // never the ref
      verifiers: kernel._verifiers(),
      notices: notices(cred),
      features: kernel._features().map(f => { const pl = placementOf(f.id); return { featureId: f.id, roomId: pl ? pl.roomId : null, status: pl ? pl.status : 'not-placed' }; }),
    };
    return { mine, rooms, house };
  }
  // what an identity's front end lists: what they may read, minus what they chose not to see
  function frontList(cred, filter = {}) {
    const s = store.read(), actor = actorOf(cred);
    const hiddenBy = s.world.settings.filter(x => x.specId === BUILTIN_SETTINGS.VIEW && x.scope.kind === 'identity' && x.scope.id === actor && x.about && x.value && x.value.hidden).map(x => x.about);
    return listThings(cred, filter).filter(t => !hiddenBy.some(x => x.featureId === t.featureId && (!x.roomId || x.roomId === t.roomId)));
  }

  // Projection: what an identity sees on waking, and at a room's door.
  function projection(cred, { target = 'startup', roomId = null } = {}) {
    const s = store.read(), actor = actorOf(cred), t = now().getTime();
    const out = [];
    for (const f of kernel._features()) {
      if (!f.capabilities[BUILTIN.PROJECTION]) continue;
      const pl = s.world.placements.find(p => p.featureId === f.id);
      if (!pl || pl.status !== 'active') continue;
      const sw = kernel._settingValue(s.world, BUILTIN.PROJECTION, { kind: 'room', id: pl.roomId }, { featureId: f.id }); // the switch belongs to the room the feature is in
      if (!sw || !sw.enabled) continue;
      const pr = sw.params || {}, targets = pr.targets || ['startup'];
      if (!targets.includes(target)) continue;
      if (target === 'door' && pl.roomId !== roomId) continue;
      for (const th of Object.values(s.things)) {
        if (th.featureId !== f.id || !visible(s.world, actor, th)) continue;
        if (isHidden(s.world, th.authorId)) continue; // whoever left is not in the waking view; their things stay in history
        if (pr.content && pr.content.length && !pr.content.includes(th.state)) continue;
        const stayMs = Number(pr.stayMinutes || 0) * 60000;
        if (stayMs && t - Date.parse(th.createdAt) > stayMs) continue; // leaves the view; receipts untouched
        out.push({ thingId: th.id, featureId: f.id, state: th.state, how: pr.how || 'list' });
      }
    }
    return out;
  }

  // Calendar = projection of time across every visible thing; knows no feature.
  function localDate(tz, d) {
    const value=d instanceof Date?d:new Date(d);
    if(!Number.isFinite(value.getTime())){const e=new Error('INVALID_TIME');e.code='INVALID_TIME';throw e;}
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(value);
  }
  // a repeat rule's dates come from the rule plugged in from outside (the trunk follows no calendar of its own);
  // a rule nobody plugged in yields no planned dates — facts already stored still show
  function slotsOf(rec, from, to) {
    const rule = kernel._timeRule(rec && rec.rule); if (!rule) return [];
    const out = rule.slots(structuredClone(rec), from, to);
    return Array.isArray(out) ? out.filter(d => typeof d === 'string' && d >= from && d <= to).slice(0, 5000) : [];
  }
  const tzRequired = () => { const e = new Error('TZ_REQUIRED'); e.code = 'TZ_REQUIRED'; return e; };
  function calendar(cred, { from, to, tz }) {
    const s = store.read(), actor = actorOf(cred), out = [];
    for (const th of Object.values(s.things)) {
      if (!visible(s.world, actor, th)) continue;                // facts show even if the thing has no time any more
      const zone = tz || (th.time && th.time.tz) || null; // the trunk picks no time zone for anyone
      // what already happened is a stored fact and always shows on its own date, whatever the plan says now
      const facts = s.occurrences.filter(o => o.planThingId === th.id);
      const shown = new Set();
      if (th.time && th.time.recurrence) {
        for (const slot of slotsOf(th.time.recurrence, from, to)) {
          const f = facts.find(o => o.slot === slot);
          if (f) shown.add(f);
          out.push({ thingId: th.id, date: f && f.landedOn ? f.landedOn : slot, slot, fact: f ? f.outcome : null });
        }
      }
      for (const f of facts) {
        if (shown.has(f)) continue;
        const date = f.landedOn || f.slot;
        if (date >= from && date <= to) out.push({ thingId: th.id, date, slot: f.slot, fact: f.outcome });
      }
      if (!th.time || th.time.recurrence) continue;
      {
        const at = th.time.occursAt || th.time.dueAt; if (!at) continue;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(at) && !zone) throw tzRequired();
        const date = /^\d{4}-\d{2}-\d{2}$/.test(at) ? at : localDate(zone, new Date(at));
        if (date >= from && date <= to) out.push({ thingId: th.id, date, slot: null, fact: null });
      }
    }
    return out.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
  }
  function today(tz) { if (!tz) throw tzRequired(); return localDate(tz, now()); }

  return { currentThing, getThing, listThings, frontList, history, at, versions, search, lines, people, relations, grantsOf, receipts, settingsSurface, notices, projection, calendar, today };
}

module.exports = { createViews };
