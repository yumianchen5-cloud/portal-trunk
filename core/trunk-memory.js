'use strict';

const { decide } = require('./core-next/access');
const { ABSENT } = require('./core-next/kernel');

const MEMORY = 'memory';
const asText = v => typeof v === 'string' ? v.trim() : '';

function installTrunkMemory({ kernel, connectorFor = () => null } = {}) {
  if (!kernel) throw new Error('kernel required');

  const featureOf = id => kernel._features().find(f => f.id === id) || null;
  const paramsFor = subject => {
    const f = subject && featureOf(subject.featureId);
    return f && f.capabilityParams ? f.capabilityParams[MEMORY] || null : null;
  };
  const connector = id => {
    try { return connectorFor(id) || null; } catch { return null; }
  };

  function validateFeature({ enabled, params }) {
    if (!enabled) return !!params && !!asText(params.reason);
    return !!params
      && (params.episode === 'thing' || params.episode === 'event')
      && Array.isArray(params.significant)
      && params.significant.every(x => typeof x === 'string' && x.length)
      && typeof params.project === 'function'
      && (params.audience == null || typeof params.audience === 'function')
      && (params.supersedesLineType == null || typeof params.supersedesLineType === 'string');
  }

  function subjectOf(change, _ev, state) {
    const v = change.after !== ABSENT ? change.after : change.before;
    if (!v) return null;
    if (change.ref.coll === 'thing') return v.featureId ? v : null;
    if (change.ref.coll === 'occurrence') return v.planThingId ? state.thing(v.planThingId) : null;
    if (change.ref.coll === 'line') return v.to ? state.thing(v.to) : null;
    return null;
  }

  function targets(subject, change, ev, params, state) {
    if (!params || !params.significant.includes(ev.kind)) return [];
    const line = change.ref.coll === 'line' ? (change.after !== ABSENT ? change.after : change.before) : null;
    if (line && (!params.supersedesLineType || line.lineTypeId !== params.supersedesLineType)) return [];
    const extra = line && line.from ? state.thing(line.from) : null;
    const rules = kernel._rulesFor;
    const audience = params.audience ? new Set(params.audience(subject, ev)) : null;
    return (state.world.identities || []).map(x => x.id).filter(id => {
      if (!connector(id) || (audience && !audience.has(id))) return false;
      if (!decide(state.world, id, 'read', { kind: 'thing', thing: subject }, rules).allow) return false;
      if (extra && !decide(state.world, id, 'read', { kind: 'thing', thing: extra }, rules).allow) return false;
      return true;
    });
  }

  function consumer(ev, { subject, change, target }) {
    const params = paramsFor(subject);
    if (!params || !change) throw new Error('memory intent lost feature context');
    if (params.audience && !params.audience(subject, ev).includes(target)) return {skipped:'outside-memory-audience'};
    const c = connector(target);
    if (!c || typeof c.bindSource !== 'function') throw new Error('memory connector unavailable');

    const line = change.ref.coll === 'line' ? (change.after !== ABSENT ? change.after : change.before) : null;
    const supersede = !!(line && params.supersedesLineType && line.lineTypeId === params.supersedesLineType);
    let signal = 'updated';
    if (supersede) signal = 'superseded';
    else if (ev.correctionOf) signal = 'corrected';
    else if (change.before === ABSENT) signal = 'created';
    else if (change.after === ABSENT || (change.after && change.after.tombstone)) signal = 'removed';
    else {
      const f = featureOf(subject.featureId);
      if (f && change.after && f.terminal.includes(change.after.state)) signal = 'ended';
    }

    const fact = change.after;
    const projected = params.project(fact, ev, target) || {};
    const sourceRef = params.episode === 'event'
      ? 'trunk:event:' + (ev.correctionOf || ev.id)
      : 'trunk:thing:' + subject.id;
    const payload = {
      sourceRef,
      sourceVersion: ev.seq,
      signal,
      featureId: subject.featureId,
      title: projected.title == null ? '' : String(projected.title),
      text: projected.text == null ? '' : String(projected.text),
      tags: Array.isArray(projected.tags) ? projected.tags.map(String) : [],
      at: projected.eventTime == null ? ev.at : String(projected.eventTime),
    };
    if (ev.correctionOf) payload.correctionOf = 'trunk:event:' + ev.correctionOf;
    if (supersede && line.from) payload.supersededBy = 'trunk:thing:' + line.from;
    return c.bindSource(payload);
  }

  kernel.registerCapability({
    id: 'memory',
    owner: 'trunk-memory',
    defaultEnabled: true,
    validateFeature,
    subjectOf,
    targets,
    consumer,
  });

  return Object.freeze({
    id: MEMORY,
    failed: cred => kernel.failedIntents(cred).filter(x => x.capId === MEMORY),
  });
}

module.exports = { MEMORY, installTrunkMemory };
