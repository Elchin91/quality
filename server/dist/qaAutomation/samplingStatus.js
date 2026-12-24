import { recoveryStatus } from './recovery.js';
import { FIRST_CSAT_REVIEW, RECOVERY_MONTH, sampleBudget } from './samplingPolicy.js';
import { sampleCounts } from './sampleQueries.js';
/** Operational projections contain no request IDs, survey text or leave dates. */
export function selectionStatus(db, now, day, channel) {
    const month = day.slice(0, 7);
    const recovery = new Map((month === RECOVERY_MONTH ? recoveryStatus(db, now) : []).map((e) => [e.agentId, e]));
    const checks = db
        .prepare(`SELECT agent_id,kind,pending,reason,review_date FROM qa_sample_checks
    WHERE review_date BETWEEN ? AND ? AND channel=? ORDER BY review_date DESC,updated_at DESC`)
        .all(month + '-01', day, channel);
    return (q) => {
        if (q.group || month < RECOVERY_MONTH)
            return;
        const scheduled = q.agentId ? recovery.get(q.agentId) : undefined;
        if (!scheduled && day < FIRST_CSAT_REVIEW)
            return;
        const counts = q.agentId
            ? sampleCounts(db, q.agentId, month)
            : { csat: 0, recovery: 0, fill: 0 };
        const used = q.open + q.completed;
        const { csatTarget } = sampleBudget({
            target: q.target,
            reviewDate: day,
            due: q.due,
            used,
            rated: counts.csat,
        });
        const last = checks.find((row) => row.agent_id === q.agentId);
        const issue = last?.pending && (scheduled ? scheduled.missing : q.target - used) > 0 ? last.reason : null;
        return {
            ...counts,
            csatTarget,
            regular: Math.max(0, used - counts.csat),
            ...(scheduled ? { missing: scheduled.missing, recovery: scheduled.recovered } : {}),
            issue: scheduled?.issue ?? issue,
            checkedOn: last?.review_date ?? null,
        };
    };
}
