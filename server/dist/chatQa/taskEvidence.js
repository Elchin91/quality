import { ComplaintError } from '../complaints/types.js';
import { captureContactContext } from '../contactContext/context.js';
import { normalizeConversation } from './normalize.js';
import { ratedMessagesEligible } from './ratedRequest.js';
import { ordinaryChatSourceSql, ratedChannelBlocked, ratedScope } from './ratedSchema.js';
import { ChatQaServiceError, fail, jsonArray, nowFrom, validateConversation, } from './serviceSupport.js';
import { loadChatEvidence, persistedConversationEvidence } from './sourceEvidenceStore.js';
import { SourceDiagnosticError, sourceDiagnosticFromError } from './sourceDiagnostics.js';
function checkOrdinaryScope(db, interactionId) {
    if (!db
        .prepare(`SELECT 1 FROM source_interactions WHERE id=? AND ${ordinaryChatSourceSql(db)}`)
        .get(interactionId))
        fail('duplicate_task');
}
export function complaintCatalog(input, row, normalized) {
    return input.complaint && row.message_counts_verified_at == null
        ? {
            ...row,
            client_message_count: normalized.clientMessageCount,
            agent_message_count: normalized.agentMessageCount,
        }
        : row;
}
export async function prepareTaskEvidence(input) {
    const initial = input.db
        .prepare('SELECT * FROM source_interactions WHERE id=?')
        .get(input.interactionId);
    if (!initial)
        fail('not_found', 404);
    const evidence = persistedConversationEvidence(input.db, initial.id, initial.conversation_id);
    if (!evidence) {
        if (input.deliveryDate)
            throw new SourceDiagnosticError('source_join_incomplete');
        fail('source_unavailable');
    }
    if (evidence.rated) {
        if (input.assignmentOrigin !== 'automatic' || !input.beforeTaskInsert || !input.afterTaskInsert)
            fail('source_unavailable');
        if (ratedChannelBlocked(input.db, evidence.rated))
            fail('duplicate_task');
    }
    else
        checkOrdinaryScope(input.db, initial.id);
    let normalized;
    try {
        const loaded = await loadChatEvidence(input.source, evidence, input.signal);
        const counted = input.complaint && initial.message_counts_verified_at == null
            ? normalizeConversation(loaded)
            : null;
        normalized = normalizeConversation(loaded, {
            clientMeaningfulMessageCount: counted?.clientMessageCount ?? initial.client_message_count,
            agentMeaningfulMessageCount: counted?.agentMessageCount ?? initial.agent_message_count,
            distinctAgentCount: jsonArray(initial.external_agent_ids_json).length,
        });
        validateConversation(complaintCatalog(input, initial, normalized), normalized);
    }
    catch (error) {
        if (error instanceof ChatQaServiceError || error instanceof ComplaintError)
            throw error;
        if (input.deliveryDate) {
            input.signal?.throwIfAborted();
            const code = sourceDiagnosticFromError(error);
            if (code !== 'source_catalog_failed' || error instanceof SourceDiagnosticError)
                throw new SourceDiagnosticError(code);
        }
        fail('source_unavailable');
    }
    const now = nowFrom(input.clock);
    await captureContactContext(input.db, input.source.contactContext, {
        channel: 'chat',
        sourceId: initial.id,
        requestIds: evidence.requestIds,
        nowMs: now.getTime(),
    }, input.signal);
    return { normalized, now, evidence };
}
export function checkTaskScope(db, interaction, evidence, normalized, agentId) {
    if (!evidence.rated) {
        checkOrdinaryScope(db, interaction.id);
        return;
    }
    const current = ratedScope(db, interaction.id);
    if (!current ||
        current.requestId !== evidence.rated.requestId ||
        current.channelId !== evidence.rated.channelId ||
        current.messageConversationId !== evidence.rated.messageConversationId ||
        current.externalAgentId !== evidence.rated.externalAgentId ||
        current.completedAtUtc !== evidence.rated.completedAtUtc ||
        interaction.agent_id !== agentId ||
        !ratedMessagesEligible(db, normalized, agentId))
        fail('source_unavailable');
    if (ratedChannelBlocked(db, current))
        fail('duplicate_task');
}
