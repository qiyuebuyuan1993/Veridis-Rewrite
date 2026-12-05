const studioRuntimeKey = Symbol.for('st.auto-rewrite-studio.runtime');
export const STUDIO_REWRITE_SAVED = 'auto-rewrite-studio:rewrite-saved';
export const STUDIO_OUTPUT_PENDING = 'studio-output-pending';

function studioClaims(method, chat, messageId, message) {
    try {
        return globalThis[studioRuntimeKey]?.[method]?.(chat, messageId, message) === true;
    } catch {
        return false;
    }
}

export function willStudioAutoRewriteDraft(chat, messageId, message) {
    return studioClaims('willAutoRewriteDraft', chat, messageId, message);
}

export function isStudioRewriteOutputPending(chat, messageId, message) {
    return studioClaims('isRewriteOutputPending', chat, messageId, message);
}

export function isCurrentStudioRevision(message, { swipeId, revisionId }) {
    if (!message || !Number.isInteger(swipeId) || swipeId < 0 || message.swipe_id !== swipeId
        || typeof revisionId !== 'string' || !revisionId
        || !Array.isArray(message.swipes) || typeof message.mes !== 'string') return false;
    const swipe = message.swipes[swipeId];
    const swipeText = typeof swipe === 'string' ? swipe : swipe?.mes;
    const revision = message.extra?.auto_rewrite_revision;
    return swipeText === message.mes && revision?.id === revisionId && revision.rewrittenSwipe === swipeId;
}
