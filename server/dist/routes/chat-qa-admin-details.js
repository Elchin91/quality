import { isDeepStrictEqual } from 'node:util';
import { asyncRoute, chatQaPrivateEvidenceHeaders, idSchema, invalid, safeTranscript, sendError, } from '../chatQa/http.js';
import { interactionDetail } from '../chatQa/httpQueries.js';
import { normalizeConversation } from '../chatQa/normalize.js';
import { ordinaryChatSourceSql } from '../chatQa/ratedSchema.js';
import { matchesCatalogIdentity } from '../chatQa/serviceSupport.js';
import { persistedConversationEvidence } from '../chatQa/sourceEvidenceStore.js';
import { isApprovedChatCatalogSeed } from '../chatQa/sourcePolicy.js';
// Only never-assigned ordinary catalog rows are eligible for a live read. In particular,
// a missing, cancelled or expired task snapshot must never cause a new source fetch.
function catalogScope(db, id, now) {
    const row = db
        .prepare(`
    SELECT si.conversation_id,si.completed_at_utc,si.baku_date,si.channels_json,si.queues_json,
           si.external_agent_ids_json,si.message_counts_verified_at,si.client_message_count,
           si.agent_message_count
      FROM source_interactions si JOIN chat_sampling_policy p ON p.id=1
     WHERE si.id=? AND si.source_system='m10' AND ${ordinaryChatSourceSql(db, 'si')}
       AND si.transcript_json IS NULL AND si.transcript_deleted_at IS NULL
       AND si.transcript_retention_until IS NULL AND p.retention_days>0
       AND si.completed_at_utc>? - p.retention_days*86400000 AND si.completed_at_utc<=?
       AND NOT EXISTS (SELECT 1 FROM chat_qa_tasks t WHERE t.interaction_id=si.id)
  `)
        .get(id, now, now);
    if (!row)
        return null;
    const evidence = persistedConversationEvidence(db, id, row.conversation_id);
    return evidence && !evidence.rated ? { row, evidence } : null;
}
async function catalogPreview(db, runtime, id, clock) {
    const scope = catalogScope(db, id, clock().getTime());
    if (!scope)
        return null;
    const { row, evidence } = scope;
    const source = runtime.getSource();
    if (!source)
        return null;
    try {
        const loaded = await source.loadConversation(evidence, AbortSignal.timeout(20_000));
        const ids = loaded.requests.map((request) => request.requestId).sort();
        if (!isDeepStrictEqual(ids, evidence.requestIds) ||
            loaded.requests.some((r) => r.sourceIdentityIncomplete || !isApprovedChatCatalogSeed(r)) ||
            !isDeepStrictEqual(scope, catalogScope(db, id, clock().getTime())))
            return null;
        // Pending chats have no stored counts yet. Reconcile them as in pendingVerification
        // but do not update eligibility, persist content or start an assignment.
        const counts = normalizeConversation(loaded);
        const normalized = normalizeConversation(loaded, {
            clientMeaningfulMessageCount: counts.clientMessageCount,
            agentMeaningfulMessageCount: counts.agentMessageCount,
            distinctAgentCount: counts.externalAgentIds.length,
        });
        if (!matchesCatalogIdentity(row, normalized))
            return null;
        if (row.message_counts_verified_at !== null &&
            (row.client_message_count !== normalized.clientMessageCount ||
                row.agent_message_count !== normalized.agentMessageCount))
            return null;
        return safeTranscript(JSON.stringify(normalized.messages));
    }
    catch {
        return null;
    }
}
export function registerAdminChatDetails(router, db, runtime, clock) {
    const read = (preview) => asyncRoute(async (req, res) => {
        const parsed = idSchema.safeParse(req.params.id);
        if (!parsed.success)
            return invalid(res);
        try {
            const item = interactionDetail(db, parsed.data, clock().getTime());
            if (!item)
                return res.status(404).json({ error: 'not_found', code: 'not_found' });
            if (item.task?.status === 'cancelled')
                item.transcript = null;
            if (!preview)
                return res.json(item);
            const transcript = item.task
                ? item.transcript
                : await catalogPreview(db, runtime, parsed.data, clock);
            res.json({ transcript });
        }
        catch (error) {
            sendError(res, error, 'source_unavailable');
        }
    });
    router.get('/admin/chat-interactions/:id', chatQaPrivateEvidenceHeaders, read(false));
    router.get('/admin/chat-interactions/:id/transcript', chatQaPrivateEvidenceHeaders, read(true));
}
