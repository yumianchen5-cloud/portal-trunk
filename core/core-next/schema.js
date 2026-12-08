'use strict';

// core-next/schema.js — the shape of the house's data: which kinds of slot exist.
// A definition only. The data itself lives in the storage layer (trunk-store/),
// which builds an empty house from this and never needs to know what the slots mean.

function emptyState() {
  return {
    world: {
      identities: [], states: [], rooms: [], placements: [], controlGrants: [],
      houseGrants: [],
      relationTypes: [], relations: [], lineTypes: [], keys: [], credentials: [],
      settings: [],
    },
    things: {}, occurrences: [], lines: {}, events: [], receipts: [], intents: [], requests: {},
    seq: 0,
  };
}

module.exports = { emptyState };
