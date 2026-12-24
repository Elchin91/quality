import { hasQaColumn } from '../qaPurpose.js';
import { unusableSql } from '../qaUnusable/unusable.js';
/** The ordinary catalog retains full ownership of source_interaction_requests.request_uuid. */
export function createRatedChatSchema(db) {
    db.exec(`
    CREATE TABLE IF NOT EXISTS chat_qa_rated_requests (
      interaction_id TEXT PRIMARY KEY REFERENCES source_interactions(id) ON DELETE CASCADE,
      request_uuid TEXT NOT NULL UNIQUE,
      channel_id TEXT NOT NULL,
      message_conversation_id TEXT NOT NULL UNIQUE,
      external_agent_id TEXT NOT NULL,
      completed_at_utc INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_rated_chat_channel ON chat_qa_rated_requests(channel_id);
    CREATE INDEX IF NOT EXISTS idx_chat_customer_contact ON source_interactions(customer_contact)
      WHERE customer_contact IS NOT NULL;
    CREATE TRIGGER IF NOT EXISTS chat_qa_rated_scope_immutable
      BEFORE UPDATE ON chat_qa_rated_requests
      BEGIN SELECT RAISE(ABORT,'rated chat identity is immutable'); END;
  `);
}
function hasRatedSchema(db) {
    return Boolean(db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chat_qa_rated_requests'")
        .get());
}
export function ratedTaskCreatedAt(db, taskId) {
    if (!hasRatedSchema(db))
        return undefined;
    return db
        .prepare(`SELECT t.created_at FROM chat_qa_tasks t JOIN chat_qa_rated_requests r
     ON r.interaction_id=t.interaction_id WHERE t.id=?`)
        .pluck()
        .get(taskId);
}
export function ratedScope(db, interactionId) {
    if (!hasRatedSchema(db))
        return undefined;
    return db
        .prepare(`SELECT request_uuid requestId, channel_id channelId, message_conversation_id messageConversationId,
      external_agent_id externalAgentId, completed_at_utc completedAtUtc
     FROM chat_qa_rated_requests WHERE interaction_id=?`)
        .get(interactionId);
}
function blockedSource(db, id) {
    const evaluation = hasQaColumn(db, 'evaluations', 'source_ref')
        ? `OR EXISTS(SELECT 1 FROM evaluations rated_eval WHERE rated_eval.source_ref='chat-qa:'||${id})`
        : '';
    return `(EXISTS(SELECT 1 FROM chat_qa_tasks rated_task WHERE rated_task.interaction_id=${id}
               AND rated_task.status<>'cancelled')
          ${evaluation} OR NOT (${unusableSql(db, 'chat', id)}))`;
}
/** Keep synthetic rows private and prevent rechecking a channel via the ordinary catalog. */
export function ordinaryChatSourceSql(db, alias = 'source_interactions') {
    if (!hasRatedSchema(db))
        return '1=1';
    return `NOT EXISTS(SELECT 1 FROM chat_qa_rated_requests rated_self
                     WHERE rated_self.interaction_id=${alias}.id)
    AND NOT EXISTS(
      SELECT 1 FROM chat_qa_rated_requests rated
      WHERE (rated.channel_id=${alias}.conversation_id OR rated.channel_id=${alias}.customer_contact
        OR rated.message_conversation_id=CASE WHEN ${alias}.conversation_id LIKE 'http:%'
          THEN substr(${alias}.conversation_id,6) END
        OR rated.request_uuid IN (SELECT owned.request_uuid FROM source_interaction_requests owned
                                 WHERE owned.interaction_id=${alias}.id))
        AND ${blockedSource(db, 'rated.interaction_id')})`;
}
/** Every existing whole-channel task and every earlier rated task counts, across agents. */
export function ratedChannelBlockCheck(db) {
    const complaintOnly = hasQaColumn(db, 'source_interactions', 'complaint_only')
        ? 'OR si.complaint_only=1'
        : '';
    const query = db.prepare(`
    SELECT 1 FROM source_interactions si WHERE si.id IN (
      SELECT id FROM source_interactions WHERE source_system='m10' AND conversation_id IN (?,?)
      UNION SELECT id FROM source_interactions WHERE customer_contact=?
      UNION SELECT interaction_id FROM source_interaction_requests WHERE request_uuid=?
      UNION SELECT interaction_id FROM chat_qa_rated_requests
            WHERE channel_id=? OR request_uuid=? OR message_conversation_id=?
    ) AND (${blockedSource(db, 'si.id')} ${complaintOnly}) LIMIT 1
  `);
    return (scope) => Boolean(query.get(scope.channelId, 'http:' + scope.messageConversationId, scope.channelId, scope.requestId, scope.channelId, scope.requestId, scope.messageConversationId));
}
export function ratedChannelBlocked(db, scope) {
    return ratedChannelBlockCheck(db)(scope);
}
