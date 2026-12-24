import { regularTaskPredicate } from '../qaPurpose.js';
import { contactDateSql, taskContactDateSql } from '../contactPeriod.js';
import { relatedAgentIds } from '../users/profileLinks.js';
import { LEAVE_POLICY_START } from './types.js';
function columns(db, table) {
    return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name));
}
/**
 * One contact-date ledger for monthly, cumulative and daily limits. Verified aliases
 * share capacity, but the original evidence and its foreign keys stay unchanged.
 */
export function operatorTaskCounts(db, agentId, month, reviewDate, filter = {}) {
    const ids = relatedAgentIds(db, agentId);
    const fields = columns(db, 'evaluations');
    const records = [];
    const exclusions = [];
    for (const channel of ['chat', 'call']) {
        const table = `${channel}_qa_tasks`;
        const taskFields = columns(db, table);
        if (!taskFields.has('agent_id') || !taskFields.has('status'))
            continue;
        if (!filter.channel || filter.channel === channel) {
            records.push(`SELECT ${taskContactDateSql(db, channel, 't')} AS contact_day,
          t.status AS status,1 AS reserved
        FROM ${table} t WHERE t.agent_id IN subjects AND t.status<>'cancelled'
          AND ${regularTaskPredicate(db, table, 't')}`);
        }
        // Build each set once for all of the operator's historical reviews.
        const active = `FROM ${table} t WHERE t.agent_id IN subjects AND t.status<>'cancelled'`;
        if (taskFields.has('evaluation_id'))
            exclusions.push(`e.id NOT IN (SELECT t.evaluation_id ${active} AND t.evaluation_id IS NOT NULL)`);
        const sourceId = channel === 'chat' ? 'interaction_id' : 'source_record_id';
        if (taskFields.has(sourceId) && fields.has('source_ref'))
            exclusions.push(`(e.source_ref IS NULL OR e.source_ref NOT IN (
        SELECT '${channel}-qa:'||t.${sourceId} ${active} AND t.${sourceId} IS NOT NULL))`);
    }
    const currentPolicy = month >= LEAVE_POLICY_START;
    if (['id', 'agent_id', 'type', 'status', 'source_metadata_json'].every((key) => fields.has(key))) {
        const types = filter.channel
            ? 'e.type=@channel'
            : currentPolicy
                ? "e.type IN ('chat','call','unknown')"
                : "e.type IN ('chat','call')";
        records.push(`SELECT ${contactDateSql('e')} AS contact_day,e.status AS status,0 AS reserved
      FROM evaluations e
      WHERE e.agent_id IN subjects AND ${types} AND e.status='completed'
      AND ${regularTaskPredicate(db, 'evaluations', 'e')}
      ${exclusions.length ? `AND ${exclusions.join(' AND ')}` : ''}`);
    }
    if (!records.length)
        return { completed: 0, open: 0, used: 0, usedThroughDay: 0, reviewDayUsed: 0 };
    return db
        .prepare(`WITH subjects(id) AS (SELECT value FROM json_each(@ids)),
    contacts AS MATERIALIZED (${records.join(' UNION ALL ')})
    SELECT COUNT(*) AS used,
      COUNT(*) FILTER (WHERE status='completed') AS completed,
      COUNT(*) FILTER (WHERE status IN ('assigned','in_progress')) AS open,
      COUNT(*) FILTER (WHERE contact_day<=@day) AS usedThroughDay,
      COUNT(*) FILTER (WHERE contact_day=@day ${currentPolicy ? '' : 'AND reserved=1'}) AS reviewDayUsed
    FROM contacts WHERE substr(contact_day,1,7)=@month
      ${filter.throughDate ? 'AND contact_day<=@through' : ''}`)
        .get({
        ids: JSON.stringify(ids),
        month,
        day: reviewDate ?? month + '-31',
        channel: filter.channel ?? null,
        through: filter.throughDate ?? null,
    });
}
/** Per-channel reservations and completed standalone evaluations of the same type. */
export function monthlyAssignedTaskCounts(db, agentId, month, channel, throughDate) {
    const { completed, open, used } = operatorTaskCounts(db, agentId, month, undefined, {
        channel,
        throughDate,
    });
    return { completed, open, total: used };
}
/** Reserved work on the contact's Baku day, across both channels. */
export function reviewDayAssignedCount(db, agentId, day) {
    return operatorTaskCounts(db, agentId, day.date.slice(0, 7), day.date).reviewDayUsed;
}
