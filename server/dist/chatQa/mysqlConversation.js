import { boundedSqlLimit } from '../sourceSqlLimit.js';
import { assertSourceEvidenceBudget, MAX_MESSAGES_PER_CONVERSATION } from './evidenceSecurity.js';
import { MYSQL_CHAT_PROJECTION, MysqlChatIdentityError, mysqlChatRequests, publicMysqlChatRequest, } from './mysqlSourceRows.js';
import * as aggregates from './sourceAggregates.js';
import { batchCatalogValues, CATALOG_LIMITS } from './sourceCatalog.js';
import { placeholders, sourceFailure, toBoolean, toDate } from './sourceClientMapping.js';
import { SourceDiagnosticError } from './sourceDiagnostics.js';
import { normalizeAgentUserId, requireConversationId } from './sourceIdentity.js';
import { isApprovedChatCatalogSeed } from './sourcePolicy.js';
import { normalizeRequestId } from './sourceRequestIdentity.js';
/** Read only the requested UUIDs. A broken replica for one UUID must not bless it via a good row. */
export async function mysqlRatedRequests(pool, requestIds, signal) {
    if (requestIds.length > CATALOG_LIMITS.globalRecords)
        throw new SourceDiagnosticError('source_catalog_limit');
    const ids = [...new Set(requestIds.map(normalizeRequestId))];
    const accepted = [];
    for (const batch of batchCatalogValues(ids, CATALOG_LIMITS.siblingBatchSize)) {
        signal?.throwIfAborted();
        const limit = CATALOG_LIMITS.siblingRecordsPerBatch + 1;
        const [rows] = await pool.execute(`SELECT ${MYSQL_CHAT_PROJECTION} FROM report.chat_report r
       LEFT JOIN omni.conversation c ON c.request_id = r.request_id
       WHERE r.request_id IN (${placeholders(batch)})
       ORDER BY r.request_id, r.id, c.id LIMIT ${boundedSqlLimit(limit, limit)}`, batch);
        signal?.throwIfAborted();
        if (rows.length >= limit)
            throw new SourceDiagnosticError('source_catalog_limit');
        const groups = new Map(batch.map((id) => [id, []]));
        for (const row of rows) {
            const group = groups.get(normalizeRequestId(row.requestId));
            if (!group)
                throw new SourceDiagnosticError('source_identity_conflict');
            group.push(row);
        }
        for (const group of groups.values()) {
            if (!group.length)
                continue;
            try {
                const [request] = mysqlChatRequests(group);
                if (request?.agentUserId && isApprovedChatCatalogSeed(request))
                    accepted.push(request);
            }
            catch (error) {
                if (!(error instanceof MysqlChatIdentityError))
                    throw error;
            }
        }
    }
    return accepted;
}
export async function mysqlRatedConversation(pool, scope, addTopics, signal) {
    const [request] = await mysqlRatedRequests(pool, [scope.requestId], signal);
    if (!request ||
        request.requestId !== scope.requestId ||
        request.conversationId !== scope.channelId ||
        request.messageConversationId !== scope.messageConversationId ||
        request.agentUserId !== scope.externalAgentId ||
        request.completedAt?.getTime() !== scope.completedAtUtc)
        throw new SourceDiagnosticError('source_identity_conflict');
    await addTopics([request]);
    signal?.throwIfAborted();
    const conversation = await mysqlConversation(pool, [request], scope.channelId);
    signal?.throwIfAborted();
    return conversation;
}
/** Common bounded read, after the caller has verified every request and message ID. */
export async function mysqlConversation(pool, requests, conversationId) {
    const messageIds = aggregates.boundedMessageIds(requests, (item) => item.messageConversationId);
    const [rows] = await pool.execute(`SELECT id, conversation_id AS conversationId, content, caption, created_time AS createdAt, owner, type,
      user_id AS userId, CAST(is_deleted AS UNSIGNED) AS isDeleted,
      CAST(is_edited AS UNSIGNED) AS isEdited, file_name AS fileName,
      extension, service_message_id AS serviceMessageId
     FROM omni.message WHERE conversation_id IN (${placeholders(messageIds)})
     ORDER BY created_time ASC, id ASC LIMIT ${boundedSqlLimit(MAX_MESSAGES_PER_CONVERSATION + 1, MAX_MESSAGES_PER_CONVERSATION + 1)}`, messageIds);
    if (rows.length > MAX_MESSAGES_PER_CONVERSATION)
        throw sourceFailure('conversation size');
    const translated = aggregates.translateAllowedMessageRows(rows, new Set(messageIds), conversationId);
    if (!translated)
        throw new SourceDiagnosticError('source_identity_conflict');
    assertSourceEvidenceBudget(rows);
    return {
        conversationId,
        requests: requests.map(publicMysqlChatRequest),
        messages: translated.map(mapMessage),
    };
}
function mapMessage(row) {
    return {
        id: String(row.id),
        conversationId: requireConversationId(row.conversationId),
        content: row.content,
        caption: row.caption,
        createdAt: toDate(row.createdAt),
        owner: row.owner,
        type: row.type,
        userId: normalizeAgentUserId(row.userId),
        isDeleted: toBoolean(row.isDeleted),
        isEdited: toBoolean(row.isEdited),
        fileName: row.fileName,
        extension: row.extension,
        serviceMessageId: row.serviceMessageId === null ? null : String(row.serviceMessageId),
    };
}
