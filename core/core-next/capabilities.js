'use strict';

// core-next/capabilities.js — what the trunk itself owns, as names of slots only.
//
// The trunk owns two capabilities, both "let the right people see it": projection (waking view / a
// room's door) and delivery (pushed to someone through a channel plugged in from outside). Every
// other capability — handing things to someone's mind included — is registered from outside; the
// trunk knows only that capabilities exist. Whatever exists when a feature registers, the feature
// says yes or no to it out loud (两条闭环, 不适用要明写): a blank is refused.

const BUILTIN = Object.freeze({ PROJECTION: 'projection', DELIVERY: 'delivery' });
const BUILTIN_IDS = Object.freeze(Object.values(BUILTIN));

// The input box is written once; each feature declares which common input
// capabilities it supports. This is a feature declaration, not a human switch.
const INPUT = Object.freeze({ WRITE: 'write', EDIT: 'edit', DELETE: 'delete', MARK_SEEN: 'markSeen', MENTION: 'mention', SEARCH: 'search' });
const INPUT_IDS = Object.freeze(Object.values(INPUT));

// The trunk's own setting slots besides the capability switches: each identity's own front-end view.
const BUILTIN_SETTINGS = Object.freeze({ VIEW: 'view' });

module.exports = { BUILTIN, BUILTIN_IDS, INPUT, INPUT_IDS, BUILTIN_SETTINGS };
