import { ratedScope } from './ratedSchema.js';
import { SourceDiagnosticError } from './sourceDiagnostics.js';
import { isApprovedChatCatalogSeed } from './sourcePolicy.js';
export function persistedConversationEvidence(db, interactionId, conversationId) {
    if (conversationId === `rated:${interactionId}`) {
        const rated = ratedScope(db, interactionId);
        return rated ? { conversationId, requestIds: [rated.requestId], rated } : null;
    }
    const rows = db
        .prepare(`SELECT request_uuid AS requestId FROM source_interaction_requests
       WHERE interaction_id=? ORDER BY request_uuid LIMIT 251`)
        .all(interactionId);
    if (rows.length === 0 || rows.length > 250)
        return null;
    return { conversationId, requestIds: rows.map(({ requestId }) => requestId) };
}
/** A missing request-scoped reader is never a reason to expose the whole channel. */
export async function loadChatEvidence(source, evidence, signal) {
    const scope = evidence.rated;
    if (!scope)
        return signal ? source.loadConversation(evidence, signal) : source.loadConversation(evidence);
    if (!source.loadRatedConversation)
        throw new SourceDiagnosticError('source_connection_failed');
    const loaded = await source.loadRatedConversation(scope, signal);
    const [request] = loaded.requests;
    if (evidence.requestIds.length !== 1 ||
        evidence.requestIds[0] !== scope.requestId ||
        loaded.requests.length !== 1 ||
        loaded.conversationId !== scope.channelId ||
        !request ||
        request.conversationId !== scope.channelId ||
        request.requestId !== scope.requestId ||
        request.agentUserId !== scope.externalAgentId ||
        request.completedAt?.getTime() !== scope.completedAtUtc ||
        !isApprovedChatCatalogSeed(request) ||
        loaded.messages.some((m) => m.conversationId !== scope.channelId ||
            (m.owner?.trim().toLowerCase() === 'agent' && m.userId !== scope.externalAgentId)))
        throw new SourceDiagnosticError('source_identity_conflict');
    const { conversationId } = evidence;
    return {
        conversationId,
        requests: [{ ...request, conversationId }],
        messages: loaded.messages.map((m) => ({ ...m, conversationId })),
    };
}
