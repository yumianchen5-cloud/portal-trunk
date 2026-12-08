'use strict';

const DEFAULT_PREVIEW_LIMIT = 160;

function normalizeWorkMessageText(v) {
  return String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
}

function threadPreview(thread, { previewLimit = DEFAULT_PREVIEW_LIMIT } = {}) {
  const messages = Array.isArray(thread && thread.messages) ? thread.messages : [];
  const last = messages.at(-1) || {};
  const raw = normalizeWorkMessageText(last.deleted ? '（这条已删除）' : last.text);
  const limit = Math.max(1, Number(previewLimit) || DEFAULT_PREVIEW_LIMIT);
  const truncated = raw.length > limit;
  return {
    contract: 'work-message-thread-preview.v1',
    mode: 'preview',
    threadId: String(thread && thread.id || ''),
    canonicalWorkRef: String(thread && thread.canonicalWorkRef || ''),
    kind: String(thread && thread.kind || 'collaboration'),
    title: String(thread && thread.title || '未命名'),
    latestMessageId: String(last.id || ''),
    latestFrom: String(last.from || thread && thread.createdBy || ''),
    previewText: truncated ? raw.slice(0, limit) : raw,
    previewLimit: limit,
    truncated,
    fullLocator: { action: 'work_message_read', threadId: String(thread && thread.id || '') },
    messageCount: messages.length,
    updatedAt: String(last.at || ''),
    mentions: Array.isArray(thread && thread.mentions) ? [...thread.mentions] : [],
    status: String(thread && thread.status || 'open'),
  };
}

function listPreviewEnvelope(threads, { requestedLimit = 40, previewLimit = DEFAULT_PREVIEW_LIMIT } = {}) {
  const limit = Math.max(1, Number(requestedLimit) || 40);
  const rows = Array.isArray(threads) ? threads : [];
  const hasMore = rows.length > limit;
  return {
    contract: 'work-message-list.v1',
    mode: 'preview',
    returned: Math.min(rows.length, limit),
    requestedLimit: limit,
    hasMore,
    threads: rows.slice(0, limit).map(t => threadPreview(t, { previewLimit })),
  };
}

module.exports = {
  DEFAULT_PREVIEW_LIMIT,
  normalizeWorkMessageText,
  threadPreview,
  listPreviewEnvelope,
};
