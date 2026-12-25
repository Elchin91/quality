import { channelContact } from '../contactContext/reviewerContact.js';
import { nanoid } from 'nanoid';
import { bakuReviewDay } from '../qaAutomation/reviewWindow.js';
import { DEFAULT_CHAT_ELIGIBILITY_POLICY, evaluateEligibility } from './eligibility.js';
import { normalizeConversation } from './normalize.js';
import { ratedChannelBlocked, ratedChannelBlockCheck, ratedScope } from './ratedSchema.js';
import { eligibleAgentMappings, nowFrom, runImmediate } from './serviceSupport.js';
import { batchCatalogValues, CATALOG_LIMITS } from './sourceCatalog.js';
import { SourceDiagnosticError } from './sourceDiagnostics.js';
import { loadChatEvidence } from './sourceEvidenceStore.js';
import { normalizeMessageConversationId } from './sourceIdentity.js';
import { isApprovedChatCatalogSeed } from './sourcePolicy.js';
import { normalizeRequestId } from './sourceRequestIdentity.js';
function approved(request) {
    return (isApprovedChatCatalogSeed(request) &&
        !request.sourceIdentityIncomplete &&
        !!request.agentUserId &&
        !!request.conversationId &&
        normalizeMessageConversationId(request.messageConversationId) ===
            request.messageConversationId &&
        DEFAULT_CHAT_ELIGIBILITY_POLICY.approvedChannels.some((channel) => channel.toLowerCase() === request.communicationType?.toLowerCase()));
}
function requestScope(request) {
    return {
        channelId: request.conversationId,
        requestId: request.requestId,
        messageConversationId: request.messageConversationId,
        completedAtUtc: request.completedAt.getTime(),
        externalAgentId: request.agentUserId,
    };
}
/** Resolve the operator and contact day without reading any conversation text. */
async function resolveRatedChatCandidates(input) {
    input.signal?.throwIfAborted();
    const day = input.reviewDate === undefined ? null : bakuReviewDay(input.reviewDate);
    if (input.requestIds.length > CATALOG_LIMITS.globalRecords)
        throw new SourceDiagnosticError('source_catalog_limit');
    if (!input.requestIds.length || input.eligibleAgentIds?.size === 0)
        return [];
    const ids = new Set(input.requestIds.map(normalizeRequestId));
    if (!input.source.listRatedRequests || !input.source.loadRatedConversation)
        throw new SourceDiagnosticError('source_connection_failed');
    if (input.db.inTransaction)
        throw new SourceDiagnosticError('source_persistence_failed');
    const requests = await input.source.listRatedRequests([...ids], input.signal);
    input.signal?.throwIfAborted();
    const seen = new Set();
    const scopes = [];
    for (const request of requests) {
        if (!ids.has(request.requestId) || seen.has(request.requestId))
            throw new SourceDiagnosticError('source_identity_conflict');
        seen.add(request.requestId);
        if (!approved(request))
            continue;
        const scope = requestScope(request);
        if (day && (scope.completedAtUtc < day.start || scope.completedAtUtc >= day.end))
            continue;
        scopes.push(scope);
    }
    const external = [...new Set(scopes.map((scope) => scope.externalAgentId))];
    const mappings = new Map();
    for (const batch of batchCatalogValues(external, 500)) {
        for (const row of eligibleAgentMappings(input.db, batch)) {
            mappings.set(row.external_agent_id, row.agent_id);
        }
    }
    const result = [];
    const blocked = ratedChannelBlockCheck(input.db);
    for (const scope of scopes) {
        const agentId = mappings.get(scope.externalAgentId);
        if (!agentId || (input.eligibleAgentIds && !input.eligibleAgentIds.has(agentId)))
            continue;
        if (blocked(scope))
            continue;
        const { requestId, completedAtUtc } = scope;
        const contactDate = new Date(completedAtUtc + 4 * 3_600_000).toISOString().slice(0, 10);
        result.push({ candidate: { agentId, requestId, completedAtUtc, contactDate }, scope });
    }
    return result;
}
export async function listRatedChatCandidates(input) {
    const resolved = await resolveRatedChatCandidates(input);
    return resolved.map(({ candidate }) => candidate);
}
export function ratedMessagesEligible(db, normalized, agentId) {
    const settings = db
        .prepare('SELECT min_client_messages, min_agent_messages FROM chat_sampling_policy WHERE id=1')
        .get();
    if (!settings)
        return false;
    return evaluateEligibility({
        ...normalized,
        mappedAgentActive: true,
        mappingStatus: 'confirmed',
        mappedAgentId: agentId,
    }, {
        ...DEFAULT_CHAT_ELIGIBILITY_POLICY,
        minClientMessages: Math.max(5, settings.min_client_messages),
        minAgentMessages: Math.max(5, settings.min_agent_messages),
    }).eligible;
}
/** Persist a private, request-scoped catalog entry. The transcript is retained only at assignment. */
export async function prepareRatedChatRequest(input) {
    const { db, signal } = input;
    const [resolved] = await resolveRatedChatCandidates({ ...input, requestIds: [input.requestId] });
    if (!resolved)
        return null;
    const { candidate, scope } = resolved;
    const { requestId, agentId, completedAtUtc, contactDate } = candidate;
    const existing = db
        .prepare('SELECT interaction_id FROM chat_qa_rated_requests WHERE request_uuid=?')
        .pluck()
        .get(requestId);
    const interactionId = existing ?? nanoid();
    const conversationId = `rated:${interactionId}`;
    let source;
    try {
        source = await loadChatEvidence(input.source, {
            conversationId,
            requestIds: [requestId],
            rated: scope,
        }, signal);
    }
    catch (error) {
        signal?.throwIfAborted();
        if (error instanceof SourceDiagnosticError && error.code === 'source_identity_conflict')
            return null;
        throw error;
    }
    signal?.throwIfAborted();
    const counts = normalizeConversation(source);
    const normalized = normalizeConversation(source, {
        clientMeaningfulMessageCount: counts.clientMessageCount,
        agentMeaningfulMessageCount: counts.agentMessageCount,
        distinctAgentCount: counts.externalAgentIds.length,
    });
    const now = nowFrom(input.clock).getTime();
    return runImmediate(db, () => {
        if (ratedChannelBlocked(db, scope))
            return null;
        const [mapping] = eligibleAgentMappings(db, [scope.externalAgentId]);
        if (mapping?.agent_id !== agentId || !ratedMessagesEligible(db, normalized, agentId))
            return null;
        const current = db
            .prepare(`
      SELECT interaction_id FROM chat_qa_rated_requests
      WHERE request_uuid=? OR message_conversation_id=?
    `)
            .pluck()
            .all(requestId, scope.messageConversationId);
        if (current.length && (current.length !== 1 || current[0] !== interactionId))
            return null;
        if (existing) {
            const bound = ratedScope(db, interactionId);
            if (!bound ||
                bound.channelId !== scope.channelId ||
                bound.messageConversationId !== scope.messageConversationId ||
                bound.externalAgentId !== scope.externalAgentId ||
                bound.completedAtUtc !== scope.completedAtUtc)
                return null;
        }
        const classifiers = source.requests[0].classifiers;
        db.prepare(`
      INSERT INTO source_interactions
        (id,source_system,conversation_id,completed_at_utc,baku_date,channels_json,queues_json,
         classifiers_json,external_agent_ids_json,agent_id,client_message_count,agent_message_count,
         eligibility_state,first_seen_at,last_seen_at,message_counts_verified_at,customer_contact)
      VALUES (?,'m10',?,?,?,?,?,?,?,?,?,?,'eligible',?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        classifiers_json=excluded.classifiers_json,agent_id=excluded.agent_id,
        client_message_count=excluded.client_message_count,agent_message_count=excluded.agent_message_count,
        eligibility_state='eligible',last_seen_at=excluded.last_seen_at,
        message_counts_verified_at=excluded.message_counts_verified_at,
        customer_contact=COALESCE(excluded.customer_contact,source_interactions.customer_contact)
    `).run(interactionId, conversationId, completedAtUtc, contactDate, JSON.stringify(normalized.channels), JSON.stringify(normalized.queues), JSON.stringify(Array.isArray(classifiers) ? classifiers : []), JSON.stringify(normalized.externalAgentIds), agentId, normalized.clientMessageCount, normalized.agentMessageCount, now, now, now, channelContact(scope.channelId, normalized.channels)?.value ?? null);
        if (!existing)
            db.prepare(`
      INSERT INTO chat_qa_rated_requests
        (interaction_id,request_uuid,channel_id,message_conversation_id,external_agent_id,completed_at_utc)
      VALUES (?,?,?,?,?,?)
    `).run(interactionId, requestId, scope.channelId, scope.messageConversationId, scope.externalAgentId, completedAtUtc);
        return { ...candidate, interactionId, conversationId };
    });
}
