import { callDirectionSql } from '../callsDirectory/groups.js';
import { hasQaColumn, ordinarySourcePredicate } from '../qaPurpose.js';
import { unusableSql } from '../qaUnusable/unusable.js';
import { canonicalAgentSql } from '../users/profileLinks.js';
import { callDurationSql } from './policy.js';
/** One catalog and eligibility contract for both the daily draw and catch-up.
 * For a rated inbound call apply the stricter of 30 s and the admin policy. */
export function availableCallCandidates(db, options) {
    const { first, last, deliveryDate, limit, agents, rated } = options;
    const duration = callDurationSql(db, 'records');
    const agent = canonicalAgentSql(db, 'records.agent_id');
    const mapping = canonicalAgentSql(db, 'mappings.agent_id');
    const evaluated = hasQaColumn(db, 'evaluations', 'source_ref');
    const order = agents
        ? 'records.baku_date, RANDOM()'
        : `
    (SELECT COUNT(*) FROM call_qa_tasks tasks
      JOIN call_source_records prior ON prior.id=tasks.source_record_id
      WHERE tasks.agent_id=${agent} AND prior.baku_date=records.baku_date
      AND tasks.status<>'cancelled') ASC, RANDOM()`;
    return db
        .prepare(`SELECT records.id,${agent} agent_id,records.baku_date,records.recording_status,
       ${rated ? 'score.request_id,score.rating' : 'NULL request_id,NULL rating'}
     FROM call_source_records records
     JOIN external_agent_mappings mappings
       ON mappings.source_system='m10' AND mappings.external_agent_id=records.external_agent_id
       AND ${mapping}=${agent} AND mappings.status='confirmed'
     ${rated
        ? `JOIN qa_csat_ratings score ON score.channel='call'
         AND lower(records.source_ref)='calls-request:'||score.request_id
         AND NOT EXISTS(SELECT 1 FROM call_source_records other
           WHERE lower(other.source_ref)=lower(records.source_ref) AND other.id<>records.id)`
        : ''}
     WHERE records.baku_date BETWEEN ? AND ?
       AND records.agent_id IS NOT NULL AND records.eligibility_status='eligible'
       AND records.eligibility_reason IS NULL
       AND ${ordinarySourcePredicate(db, 'call_source_records', 'records')}
       AND records.eligibility_decision_version=1 AND records.recording_locator IS NOT NULL
       AND ${callDirectionSql(db, 'records')} AND ${duration.sql}
       AND ${unusableSql(db, 'call', 'records.id')}
       ${evaluated ? `AND NOT EXISTS(SELECT 1 FROM evaluations e WHERE e.source_ref='call-qa:'||records.id)` : ''}
       ${rated ? `AND records.direction='in' AND records.duration_seconds>=30 AND score.survey_date>=?` : ''}
       ${agents
        ? `AND ${agent} IN (SELECT value FROM json_each(?))
          AND EXISTS(SELECT 1 FROM users a WHERE a.agent_id=${agent} AND a.role='agent' AND a.active=1)`
        : ''}
       ${deliveryDate
        ? `AND NOT EXISTS(SELECT 1 FROM qa_daily_delivery_items i WHERE i.review_date=?
             AND i.channel='call' AND i.source_id=records.id)`
        : ''}
       AND NOT EXISTS(SELECT 1 FROM call_qa_tasks tasks
         WHERE tasks.source_record_id=records.id AND tasks.status<>'cancelled')
       ORDER BY ${order} LIMIT ?`)
        .all(first, last, ...duration.params, ...(rated ? [first] : []), ...(agents ? [JSON.stringify(agents)] : []), ...(deliveryDate ? [deliveryDate] : []), limit ?? -1);
}
