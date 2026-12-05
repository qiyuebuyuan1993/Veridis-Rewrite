/** Owns SillyTavern generation/message/chat lifecycle routing and composition of host lifecycle side effects. Actual Program, AI, Diff, DOM, and persistence semantics remain in their subsystem owners. */
import { getAppContext } from './appContext.js';
import { streamingRuntimeState } from './streamingState.js';
import { applyCharacterPresetBinding } from '../presets/application.js';
import {
    performGlobalChatMaintenance,
    performIncrementalCleanse,
    getMessageIndexFromEvent,
} from '../chat/cleanse.js';
import { diffRuntimeState, refreshDiffViewer, resetDiffRuntimeState } from '../diff/state.js';
import { isAssistantMessage } from '../diff/tracking.js';
import { setCurrentSwipeText } from '../chat/messageBranch.js';
import { clearMessageDiffMeta, deleteMessageDiffSwipe, isMessageDiffReverted } from '../diff/messageMeta.js';
import { queueIncrementalChatSave } from '../chat/persistence.js';
import { markHostChatDirtyFromIndex } from '../integrations/tauriTavern.js';
import { getCurrentCharacterContext, getCurrentChatIdentity } from './context.js';
import { getMvuIntegrationSignal } from '../integrations/mvu.js';
import { getActiveAiRewriteBranchKeyForMessage, handleAiRewriteGenerationStarted, hasInvalidAiRewriteTarget, isLiveAiRewriteTargetMessage, markAiRewriteFinalCleanseReady, recordAiRewriteRuntimeDebug, resetAiRewriteRuntimeState, validateAiRewriteMessageTarget } from '../aiRewrite/index.js';
import { classifyHostGenerationStart, generationLifecycle } from './generationLifecycle.js';
import { handleStreamingToken, injectDiffButtonsStreamingSafe, resetStreamingProcessorInstallFailureState } from './streaming.js';
import { initDomObserver, initPersonaProtectionObserver } from '../dom/observer.js';
import { clearPendingShujukuRewrite, markLatestMessageShujukuRewritePending } from '../shujuku/realtime.js';
import { getMessageWriteCoordinator } from '../integrations/messageWriteCoordinator.js';
import { isCurrentStudioRevision, isStudioRewriteOutputPending, STUDIO_OUTPUT_PENDING, STUDIO_REWRITE_SAVED } from '../integrations/autoRewriteStudio.js';
import { logger } from '../log.js';

export function initRealtimeInterceptor() {
    generationLifecycle.configure({
        getCurrentChatId: getCurrentChatIdentity,
        getCurrentChat: () => getAppContext().chat,
        onLog: (stage, details) => recordAiRewriteRuntimeDebug(stage, details),
    });
    initPersonaProtectionObserver();
    initDomObserver({
        injectDiffButtons: injectDiffButtonsStreamingSafe,
    });
}


export function bindHostLifecycleEvents() {
    const { eventSource, event_types } = getAppContext();
    let messageReceivedHasMvuPriority = false;
    let pendingInitiatingUserMessage = null;
    let currentCharacter = getCurrentCharacterContext();
    const handledStudioRevisions = new WeakMap();
    const updateMessageReceivedOrder = () => {
        if (!event_types.MESSAGE_RECEIVED) return;
        const needsMvuPriority = getMvuIntegrationSignal() === 'detected';
        if (needsMvuPriority === messageReceivedHasMvuPriority) return;
        if (needsMvuPriority) eventSource.makeFirst(event_types.MESSAGE_RECEIVED, onMessageReceived);
        else eventSource.makeLast(event_types.MESSAGE_RECEIVED, onMessageReceived);
        messageReceivedHasMvuPriority = needsMvuPriority;
    };
    const projectDiffButtonFromPayload = (payload) => {
        const { chat } = getAppContext();
        const index = getMessageIndexFromEvent(payload);
        if (index < 0 || !Array.isArray(chat) || !isAssistantMessage(chat[index])) return;
        injectDiffButtonsStreamingSafe([index]);
    };
    // The host may render/rebuild the toolbar after MESSAGE_RECEIVED. This is
    // display-only: never re-run finalization or emit another message event.
    if (event_types.CHARACTER_MESSAGE_RENDERED) {
        eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, projectDiffButtonFromPayload);
    }

    const runFinalStreamingCleanse = (payload, options = {}) => {
        if (options.acknowledgeGenerationId) {
            const targetValidation = validateAiRewriteMessageTarget(payload);
            if (!targetValidation.ok) {
                recordAiRewriteRuntimeDebug('message-target-rejected', {
                    generationId: options.acknowledgeGenerationId,
                    chatId: String(payload?.chatId || ''),
                    reason: targetValidation.reason,
                }, 'warn');
                return;
            }
        }
        const index = getMessageIndexFromEvent(payload);
        const session = generationLifecycle.getSession(String(payload?.generationId || ''));
        const frame = session?.messageId === index ? session.streamingFrame : null;
        const currentText = getAppContext().chat?.[index]?.mes;
        const cleanseResult = performIncrementalCleanse(payload, {
            visualOnly: false,
            diffSourceMes: currentText,
            streamingFrame: frame,
        });
        if (options.acknowledgeGenerationId
            && cleanseResult?.dataChanged === true
            && cleanseResult?.messageTextChanged === true) {
            const acknowledgement = generationLifecycle.acknowledgeInternalMessageMutation(options.acknowledgeGenerationId, {
                chatId: String(payload?.chatId || ''),
                chat: getAppContext().chat,
                messageId: cleanseResult.index,
                messageRef: cleanseResult.messageRef,
                beforeText: cleanseResult.beforeText,
                afterText: cleanseResult.afterText,
                source: options.acknowledgementSource || 'final-streaming-cleanse',
            });
            if (!acknowledgement.ok) {
                recordAiRewriteRuntimeDebug('internal-message-mutation-rejected', {
                    generationId: options.acknowledgeGenerationId,
                    chatId: String(payload?.chatId || ''),
                    index: cleanseResult.index,
                    reason: acknowledgement.reason,
                }, 'warn');
            }
        }
        if (options.acknowledgeGenerationId) generationLifecycle.clearStreamingProgram(options.acknowledgeGenerationId);
        return cleanseResult;
    };

    const finalizeGenerationMessageWithLease = (messageId, source, generationId = '') => {
        const { chat } = getAppContext();
        const resolution = generationLifecycle.bindMessage(messageId, {
            generationId,
            chatId: getCurrentChatIdentity(),
            chat,
            source,
        });
        if (!resolution.ok) {
            recordAiRewriteRuntimeDebug('payload-rejected', {
                source,
                reason: resolution.reason,
                generationId: generationLifecycle.getActive()?.generationId || '',
            }, 'warn');
            return;
        }
        if (source === STUDIO_REWRITE_SAVED
            && !generationLifecycle.validate(resolution.generationId, { chat, chatId: resolution.chatId }).ok) return;
        streamingRuntimeState.isStreamingGeneration = false;

        if (!generationLifecycle.markFinalSource(resolution.generationId, source)) {
            recordAiRewriteRuntimeDebug('finalization-deduped', {
                generationId: resolution.generationId,
                index: resolution.messageIndex,
                source,
                phase: generationLifecycle.getSession(resolution.generationId)?.phase || '',
            });
            return;
        }
        // Host continuation may reuse a branch; its new Original supersedes prior stages.
        if (!isMessageDiffReverted(resolution.message)) clearMessageDiffMeta(resolution.message);
        refreshDiffViewer(resolution.messageIndex);
        const stablePayload = {
            automatic: true,
            generationId: resolution.generationId,
            chatId: resolution.chatId,
            messageId: resolution.messageIndex,
            source,
        };
        projectDiffButtonFromPayload(stablePayload);
        const aiOwnsFinalCommit = markAiRewriteFinalCleanseReady(stablePayload);
        if (!aiOwnsFinalCommit) {
            runFinalStreamingCleanse(stablePayload, {
                acknowledgeGenerationId: resolution.generationId,
                acknowledgementSource: 'direct-final-cleanse',
            });
            return;
        }

        markLatestMessageShujukuRewritePending(resolution.messageIndex, 'ai-finalization');
        recordAiRewriteRuntimeDebug('final-cleanse-deferred-to-ai', {
            generationId: resolution.generationId,
            index: resolution.messageIndex,
            phase: 'direct',
        });
    };
    const deferPendingStudioOutput = (chat, messageId, message, source, generationId, chatId) => {
        if (source === STUDIO_REWRITE_SAVED || !isStudioRewriteOutputPending(chat, messageId, message)) return false;
        const resolution = generationLifecycle.bindMessage(messageId, {
            chat, chatId, generationId, source: STUDIO_OUTPUT_PENDING,
        });
        if (resolution.ok && generationLifecycle.markFinalSource(generationId, STUDIO_OUTPUT_PENDING)) {
            streamingRuntimeState.isStreamingGeneration = false;
            generationLifecycle.clearStreamingProgram(generationId);
        }
        return true;
    };
    const finalizeGenerationMessage = (messageId, source, generationId = '') => {
        const chat = getAppContext().chat;
        const message = chat?.[messageId];
        const chatId = getCurrentChatIdentity();
        const expectedGeneration = generationId || generationLifecycle.getActive()?.generationId || '';
        const fromStudio = source === STUDIO_REWRITE_SAVED;
        const current = () => {
            const session = generationLifecycle.getActive();
            return session?.generationId === expectedGeneration
                && Boolean(session.studioRevision) === fromStudio
                && getAppContext().chat === chat && getCurrentChatIdentity() === chatId
                && messageId === chat?.length - 1 && chat[messageId] === message;
        };
        const defer = () => deferPendingStudioOutput(chat, messageId, message, source, expectedGeneration, chatId);
        if (!current() || defer()) return;
        const finish = () => {
            if (!current() || defer()) return;
            return finalizeGenerationMessageWithLease(messageId, source, expectedGeneration);
        };
        const coordinator = getMessageWriteCoordinator();
        // A streaming AI request owns this lease while waiting for this final host receipt.
        if (!fromStudio && coordinator.isOwner(chat, 'veridis-rewrite')) return finish();
        // Host render/save hooks can emit events while another extension holds
        // the lease. Enqueue without making that hook await its own queue tail.
        void coordinator.run(chat, 'veridis-rewrite', finish)
            .catch(error => logger.error('最终正文协调失败，未继续净化', error));
    };

    eventSource.on(STUDIO_REWRITE_SAVED, (payload) => {
        const { chat, messageId, message, swipeId, revisionId } = payload || {};
        const revision = { swipeId, revisionId };
        const chatId = getCurrentChatIdentity();
        if (!chatId || !Array.isArray(chat) || getAppContext().chat !== chat
            || !Number.isInteger(messageId) || messageId !== chat.length - 1
            || chat[messageId] !== message || !isAssistantMessage(message)
            || !isCurrentStudioRevision(message, revision)) return;
        if (streamingRuntimeState.isStreamingGeneration && generationLifecycle.getActive()?.phase === 'active') return;

        const handled = handledStudioRevisions.get(message) || new Set();
        if (handled.has(revisionId)) return;
        const session = generationLifecycle.startGeneration({ chatId, chat, mode: 'studio-rewrite', studioRevision: revision });
        const resolution = generationLifecycle.bindMessage(messageId, {
            chat, chatId, generationId: session.generationId, source: STUDIO_REWRITE_SAVED,
        });
        if (!resolution.ok) return;
        handled.add(revisionId);
        handledStudioRevisions.set(message, handled);
        finalizeGenerationMessage(messageId, STUDIO_REWRITE_SAVED, session.generationId);
    });
    const cancelAutomaticGeneration = (reason) => {
        pendingInitiatingUserMessage = null;
        generationLifecycle.cancelActive(reason);
        resetAiRewriteRuntimeState(reason);
    };
    if (event_types.MESSAGE_SENT) eventSource.on(event_types.MESSAGE_SENT, (payload) => {
        const pending = pendingInitiatingUserMessage;
        pendingInitiatingUserMessage = null;
        const session = generationLifecycle.getActive();
        const { chat } = getAppContext();
        const index = getMessageIndexFromEvent(payload);
        // TT/ST can emit STARTED before appending this turn's user message.
        // Only that one append belongs to the new generation; later sends cancel it.
        if (pending && session === pending.session && session.phase === 'active'
            && session.messageRef === null && session.requestState === 'idle'
            && chat === session.chatRef && getCurrentChatIdentity() === session.chatId
            && index === pending.length && chat.length === pending.length + 1
            && (pending.length === 0 || (chat[pending.length - 1] === pending.tail
                && pending.tail?.mes === pending.tailText))
            && (chat[index]?.is_user === true || chat[index]?.role === 'user')) {
            recordAiRewriteRuntimeDebug('generation-initiating-user-message', {
                generationId: session.generationId, chatId: session.chatId, messageId: index,
            });
            return;
        }
        cancelAutomaticGeneration('next-user-message');
    });

    if (event_types.MESSAGE_EDITED) {
        eventSource.on(event_types.MESSAGE_EDITED, (payload) => {
            const { chat } = getAppContext();
            const index = getMessageIndexFromEvent(payload);
            const msg = Number.isInteger(index) && index >= 0 && Array.isArray(chat) ? chat[index] : null;
            if (!isAssistantMessage(msg) || typeof msg.mes !== 'string') return;

            if (msg.extra && typeof msg.extra === 'object' && Object.prototype.hasOwnProperty.call(msg.extra, 'display_text')) {
                delete msg.extra.display_text;
            }
            setCurrentSwipeText(msg, msg.mes);

            const session = generationLifecycle.getActive();
            if (session?.messageId === index) generationLifecycle.clearStreamingProgram(session.generationId);

            refreshDiffViewer(index);
            injectDiffButtonsStreamingSafe([index]);
        });
    }

    if (event_types.GENERATION_STARTED) eventSource.on(event_types.GENERATION_STARTED, (type, options, dryRun) => {
        const generationStart = classifyHostGenerationStart(type, options, dryRun);
        const { chat } = getAppContext();
        const tail = Array.isArray(chat) && chat.length > 0 ? chat[chat.length - 1] : null;
        const diagnostic = {
            mode: generationStart.mode,
            dryRun: dryRun === true,
            chatId: getCurrentChatIdentity(),
            chatLength: Array.isArray(chat) ? chat.length : null,
            tailRole: tail?.is_user === true ? 'user' : (tail ? 'assistant' : 'empty'),
            tailSwipeId: Number.isInteger(tail?.swipe_id) ? tail.swipe_id : null,
            tailSwipeCount: Array.isArray(tail?.swipes) ? tail.swipes.length : null,
            automaticTrigger: options?.automatic_trigger === true,
        };
        if (!generationStart.track) {
            recordAiRewriteRuntimeDebug('generation-start-ignored', {
                ...diagnostic,
                reason: generationStart.reason,
            });
            return;
        }
        // Character scripts may activate reactively; move the listener only on a priority transition.
        updateMessageReceivedOrder();
        recordAiRewriteRuntimeDebug('generation-start-observed', diagnostic);
        const session = generationLifecycle.startGeneration({
            chatId: getCurrentChatIdentity(),
            chat,
            mode: generationStart.mode,
        });
        pendingInitiatingUserMessage = ['normal', 'generation'].includes(generationStart.mode)
            && options?.automatic_trigger !== true && Array.isArray(chat)
            ? { session, length: chat.length, tail, tailText: tail?.mes } : null;
        streamingRuntimeState.isStreamingGeneration = true;
        resetStreamingProcessorInstallFailureState();
        handleAiRewriteGenerationStarted(session);
    });
    if (event_types.STREAM_TOKEN_RECEIVED) {
        const onStreamTokenReceived = () => {
            // A start excluded from automatic tracking can still produce host stream tokens.
            streamingRuntimeState.isStreamingGeneration = true;
            handleStreamingToken(finalizeGenerationMessage);
        };
        if (typeof eventSource.makeFirst === 'function') eventSource.makeFirst(event_types.STREAM_TOKEN_RECEIVED, onStreamTokenReceived);
        else eventSource.on(event_types.STREAM_TOKEN_RECEIVED, onStreamTokenReceived);
    }
    if (event_types.GENERATION_ENDED) eventSource.on(event_types.GENERATION_ENDED, (postOperationChatLength) => {
        pendingInitiatingUserMessage = null;
        streamingRuntimeState.isStreamingGeneration = false;
        recordAiRewriteRuntimeDebug('generation-ended-observed', {
            postOperationChatLength: Number.isInteger(postOperationChatLength) ? postOperationChatLength : null,
            generationId: generationLifecycle.getActive()?.generationId || '',
        });
    });
    if (event_types.GENERATION_STOPPED) eventSource.on(event_types.GENERATION_STOPPED, () => {
        pendingInitiatingUserMessage = null;
        streamingRuntimeState.isStreamingGeneration = false;
        recordAiRewriteRuntimeDebug('generation-stopped-observed', {
            generationId: generationLifecycle.getActive()?.generationId || '',
        });
    });
    const onMessageReceived = (messageId, hostGenerationType) => {
        const { chat } = getAppContext();
        const messageRef = Number.isInteger(messageId) && Array.isArray(chat) ? chat[messageId] : null;
        const streamingReceipt = generationLifecycle.consumeStreamingHostReceipt(messageId, messageRef);
        const activeSession = generationLifecycle.getActive();
        recordAiRewriteRuntimeDebug('message-received-observed', {
            messageId: Number.isInteger(messageId) ? messageId : null,
            hostGenerationType: String(hostGenerationType || ''),
            generationId: activeSession?.generationId || '',
            mode: activeSession?.mode || '',
            chatLength: Array.isArray(chat) ? chat.length : null,
        });
        finalizeGenerationMessage(messageId, 'message-received', streamingReceipt?.generationId || '');
    };
    if (event_types.MESSAGE_RECEIVED) {
        eventSource.on(event_types.MESSAGE_RECEIVED, onMessageReceived);
    }
    if (event_types.MESSAGE_SWIPED) eventSource.on(event_types.MESSAGE_SWIPED, (messageId) => {
        const index = Number.isInteger(messageId) && messageId >= 0 ? messageId : -1;
        if (index < 0) return;
        const { chat } = getAppContext();
        const msg = Array.isArray(chat) ? chat[index] : null;
        const activeSession = generationLifecycle.getActive();
        const isGenerationTarget = activeSession?.messageRef === msg;
        if (isGenerationTarget || isLiveAiRewriteTargetMessage(msg)) {
            cancelAutomaticGeneration('target-message-swiped');
        } else if (activeSession) {
            recordAiRewriteRuntimeDebug('message-swipe-ignored', {
                generationId: activeSession.generationId,
                index,
                reason: activeSession.messageRef ? 'other-message-swiped' : 'generation-target-not-bound',
            });
        }

        // Swipe navigation precedes any new generation; receipt/streaming owns finalization.
        projectDiffButtonFromPayload(index);
        refreshDiffViewer(index);
    });
    if (event_types.MESSAGE_SWIPE_DELETED) eventSource.on(event_types.MESSAGE_SWIPE_DELETED, (payload) => {
        const messageId = Number.isInteger(payload?.messageId) && payload.messageId >= 0 ? payload.messageId : -1;
        const deletedSwipeIndex = Number.isInteger(payload?.swipeId) && payload.swipeId >= 0 ? payload.swipeId : -1;
        const { chat } = getAppContext();
        const msg = Number.isInteger(messageId) && messageId >= 0 && Array.isArray(chat) ? chat[messageId] : null;
        if (!msg || !Number.isInteger(deletedSwipeIndex) || deletedSwipeIndex < 0) return;

        const activeBranchKey = getActiveAiRewriteBranchKeyForMessage(msg);
        const branchMatch = /^swipe:(\d+)$/.exec(activeBranchKey);
        const activeBranchIndex = branchMatch ? Number(branchMatch[1]) : -1;
        const invalidatesActiveBranch = activeBranchIndex >= 0 && deletedSwipeIndex <= activeBranchIndex;
        if (invalidatesActiveBranch) cancelAutomaticGeneration('target-swipe-structure-changed');
        if (deleteMessageDiffSwipe(msg, deletedSwipeIndex)) {
            markHostChatDirtyFromIndex(messageId);
            queueIncrementalChatSave();
        }
        if (diffRuntimeState.currentMessage === msg) resetDiffRuntimeState();
    });
    if (event_types.MESSAGE_DELETED) eventSource.on(event_types.MESSAGE_DELETED, (postDeleteChatLength) => {
        const { chat } = getAppContext();
        const activeSession = generationLifecycle.getActive();
        const boundMessageRef = activeSession?.messageRef || null;
        const reconciliation = generationLifecycle.reconcileMessageDeletion({
            chatId: getCurrentChatIdentity(),
            chat,
        });

        const invalidAiRewriteTarget = hasInvalidAiRewriteTarget(chat);
        recordAiRewriteRuntimeDebug('message-deleted-observed', {
            postDeleteChatLength: Number.isInteger(postDeleteChatLength) ? postDeleteChatLength : null,
            chatId: getCurrentChatIdentity(),
            chatLength: Array.isArray(chat) ? chat.length : null,
            generationId: activeSession?.generationId || '',
            mode: activeSession?.mode || '',
            targetBound: Boolean(boundMessageRef),
            messageId: reconciliation.messageId,
            outcome: reconciliation.cancel || invalidAiRewriteTarget
                ? 'target-invalidated'
                : reconciliation.reason,
        });
        if (reconciliation.cancel || invalidAiRewriteTarget) {
            cancelAutomaticGeneration(reconciliation.cancel ? reconciliation.reason : 'target-message-structure-changed');
        }
        refreshDiffViewer();
    });
    if (event_types.PRESET_CHANGED) {
        eventSource.on(event_types.PRESET_CHANGED, (payload) => {
            if (payload && payload.apiId && payload.apiId !== 'openai') return;
            applyCharacterPresetBinding(true);
        });
    }
    if (event_types.CHAT_CHANGED) {
        eventSource.on(event_types.CHAT_CHANGED, () => {
            const nextCharacter = getCurrentCharacterContext();
            if (nextCharacter.key !== currentCharacter.key || nextCharacter.name !== currentCharacter.name) {
                currentCharacter = nextCharacter;
                updateMessageReceivedOrder();
            }
            generationLifecycle.cancelActive('chat-changed');
            resetAiRewriteRuntimeState('chat-changed');
            clearPendingShujukuRewrite();
            resetDiffRuntimeState();
            resetStreamingProcessorInstallFailureState();
            applyCharacterPresetBinding(true);
            performGlobalChatMaintenance();
        });
    }

    window.addEventListener('beforeunload', () => {
        generationLifecycle.cancelActive('page-unload');
        resetAiRewriteRuntimeState('page-unload');
    }, { once: true });

}
