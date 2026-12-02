'use strict';

// core-next/access.js — the one place that decides whether an actor may do something.
// Knows only structure: identities, rooms (and who owns them), feature placements,
// states, house grants (shared rooms), which things a private room's owner chose to
// show to whom, control grants, and feature-declared rules. It never knows any concrete name.

const ACTIONS = Object.freeze(['read', 'write', 'edit', 'delete', 'control', 'manifest']);
const TIERS = Object.freeze(['all', 'selected', 'none']);

function deny(reason, extra) { return Object.freeze({ allow: false, reason, ...(extra || {}) }); }
function allow(extra) { return Object.freeze({ allow: true, ...(extra || {}) }); }

function find(list, id) { return (list || []).find(x => x && x.id === id) || null; }

function stateOf(world, identity) {
  if (!identity || !identity.stateId) return null;
  return find(world.states, identity.stateId);
}
function isHidden(world, identityId) {
  const st = stateOf(world, find(world.identities, identityId));
  return !!(st && st.effects && st.effects.frontend === 'hide');
}

// an identity whose state revokes grants can do nothing anywhere — every shortcut asks this same question
function isActive(world, actorId) {
  const actor = find(world.identities, actorId);
  if (!actor) return false;
  const st = stateOf(world, actor);
  return !(st && st.effects && st.effects.grants === 'revoke');
}

// may this identity sign in (authentication only — every action is still decided by decide()):
// it exists, its state does not revoke grants, and it has not left (hidden). Design v5: left or revoked people do not get in.
function canSignIn(world, identityId) {
  return isActive(world, identityId) && !isHidden(world, identityId);
}

// whose private content a thing is (a thing moved out of an owned room keeps its origin); null = shared
function privacyOf(world, thing) {
  if (thing && thing.originPrivacy) return thing.originPrivacy;
  const room = find(world.rooms, thing && thing.roomId);
  return room && room.owner ? { owner: room.owner, roomId: room.id } : null;
}

function holdsControl(world, actorId) {
  return (world.controlGrants || []).some(g => g && g.subject === actorId);
}

// the relation type between two identities (relations are pairwise and undirected)
function relationTypeBetween(world, a, b) {
  const r = (world.relations || []).find(x => x && ((x.a === a && x.b === b) || (x.a === b && x.b === a)));
  return r ? r.typeId : null;
}

function houseGrantFor(world, actorId, roomId) {
  return (world.houseGrants || []).find(g => g && g.subject === actorId && g.roomId === roomId) || null;
}
function tierAllows(grant, featureId, action) {
  if (!grant || grant.tier === 'none') return { ok: false, hidden: true };
  if (grant.tier === 'all') {
    if (Array.isArray(grant.actions) && grant.actions.length && !grant.actions.includes(action)) return { ok: false, hidden: false };
    return { ok: true };
  }
  if (grant.tier === 'selected') {
    const feats = grant.features || {};
    const f = feats[featureId];
    if (!f) return { ok: false, hidden: true };
    if (f === 'all' || f === true) return { ok: true };
    if (Array.isArray(f)) return f.includes(action) ? { ok: true } : { ok: false, hidden: false };
    return { ok: false, hidden: true };
  }
  return { ok: false, hidden: true };
}

// target: { kind:'control' }                          — house-level control action
//         { kind:'directory' }                        — who lives here and how they relate (any active identity reads)
//         { kind:'self', subject }                    — what belongs to one identity: own settings (write: only them),
//                                                       own grants (read: them or a control holder)
//         { kind:'relation', a, b }                   — writing a relation: anyone for their own end, otherwise control
//         { kind:'share', thing }                     — choosing who may look at one private thing: its privacy owner only
//         { kind:'roomSettings', roomId }             — a room's settings: its owner; a shared room's: control
//         { kind:'privateContent', thing }            — touching content as a whole (e.g. purging a feature's data):
//                                                       shared content passes; private content only for its owner
//         { kind:'placement', roomId }                — placing / disabling / moving features in a room: its owner;
//                                                       a shared room's: control. In someone's private room control
//                                                       sees the feature list but changes nothing (read-only placement management).
//         { kind:'room', roomId }                     — room manifest / entry
//         { kind:'feature', featureId, roomId }       — using a feature in a room
//         { kind:'thing', thing }                     — a thing (content)
// rulesFor(featureId) → optional function(actor, action, target, world) → {allow:false,reason}|null
function decide(world, actorId, action, target, rulesFor) {
  if (!ACTIONS.includes(action)) return deny('UNKNOWN_ACTION');
  const actor = find(world.identities, actorId);
  if (!actor) return deny('UNKNOWN_ACTOR');
  const state = stateOf(world, actor);
  if (state && state.effects && state.effects.grants === 'revoke') return deny('STATE_REVOKED', { hidden: state.effects.frontend === 'hide' });
  if (!target || typeof target !== 'object') return deny('NO_TARGET');

  if (target.kind === 'control') {
    return holdsControl(world, actorId) ? allow() : deny('NO_CONTROL');
  }
  if (target.kind === 'directory') return allow();
  if (target.kind === 'self') {
    if (target.subject === actorId) return allow();
    if (action === 'read' && holdsControl(world, actorId)) return allow();
    return deny('NOT_YOURS');
  }
  if (target.kind === 'relation') {
    if (target.a === actorId || target.b === actorId) return allow(); // A relation endpoint manages its own relation, equally for human and AI identities.
    return holdsControl(world, actorId) ? allow() : deny('NO_CONTROL');
  }
  if (target.kind === 'share') {
    const pv = privacyOf(world, target.thing);
    if (!pv) return deny('NOT_PRIVATE');
    return pv.owner === actorId ? allow() : deny('NOT_PRIVACY_OWNER');
  }
  if (target.kind === 'privateContent') {
    const pv = privacyOf(world, target.thing);
    return !pv || pv.owner === actorId ? allow() : deny('PRIVATE_CONTENT');
  }
  if (target.kind === 'roomSettings' || target.kind === 'placement') {
    const rm = find(world.rooms, target.roomId);
    if (!rm) return deny('UNKNOWN_ROOM');
    if (rm.owner && rm.owner === actorId) return allow();
    if (rm.owner) return deny('NOT_ROOM_OWNER');       // someone else's private room: nobody but its owner changes it
    return holdsControl(world, actorId) ? allow() : deny('NO_CONTROL');
  }

  const roomId = target.kind === 'thing' ? (target.thing && target.thing.roomId) : target.roomId;
  const room = find(world.rooms, roomId);
  if (!room) return deny('UNKNOWN_ROOM');

  // ownership: whose content this is. A thing moved out of an owned room keeps its origin.
  const privacy = target.kind === 'thing' && target.thing.originPrivacy
    ? target.thing.originPrivacy
    : (room.owner ? { owner: room.owner, roomId: room.id } : null);
  const isOwner = !!privacy && privacy.owner === actorId;

  if (target.kind === 'room' || action === 'manifest') {
    if (isOwner) return allow();
    if (holdsControl(world, actorId) && (action === 'manifest' || action === 'read')) return allow({ manifestOnly: !!privacy });
    if (privacy) return deny('PRIVATE', { hidden: true }); // a private room never opens as a whole
    const g = houseGrantFor(world, actorId, roomId);
    return g && g.tier !== 'none' ? allow() : deny('NO_ROOM_GRANT', { hidden: true });
  }

  const featureId = target.kind === 'thing' ? target.thing.featureId : target.featureId;

  // private content: only the owner, and whoever the owner picked for this one thing (to look, not to change).
  // Control, house grants and relations never count here.
  if (privacy && !isOwner) {
    const picked = target.kind === 'thing' && Array.isArray(target.thing.sharedWith) && target.thing.sharedWith.includes(actorId);
    if (!picked) return deny('PRIVATE_CONTENT', { hidden: true });
    if (action !== 'read') return deny('SHARED_READ_ONLY');
  }

  const placement = (world.placements || []).find(p => p && p.featureId === featureId && p.roomId === roomId) || null;
  if (!placement) return deny('FEATURE_NOT_IN_ROOM', { hidden: true });
  if (placement.status === 'disabled') return deny('FEATURE_DISABLED', { hidden: true });

  if (!privacy) {
    const t = tierAllows(houseGrantFor(world, actorId, roomId), featureId, action);
    if (!t.ok) return deny(t.hidden ? 'NO_GRANT' : 'ACTION_NOT_GRANTED', { hidden: !!t.hidden });
  }

  const rule = typeof rulesFor === 'function' ? rulesFor(featureId) : null;
  if (typeof rule === 'function') {
    const r = rule(actorId, action, target, world);
    if (r && r.allow === false) return deny(r.reason || 'FEATURE_RULE');
  }
  return allow();
}

// Who may read which control-plane facts (eyes only) — thin names over decide(), not a second rule.
function canReadRelations(world, actorId) {
  return decide(world, actorId, 'read', { kind: 'directory' }).allow;
}
function canReadGrantsOf(world, actorId, subjectId) {
  return decide(world, actorId, 'read', { kind: 'self', subject: subjectId }).allow;
}

module.exports = { ACTIONS, TIERS, decide, canReadRelations, canReadGrantsOf, canSignIn, privacyOf, holdsControl, isActive, isHidden, relationTypeBetween };
