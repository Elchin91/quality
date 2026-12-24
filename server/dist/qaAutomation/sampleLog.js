import { z } from 'zod';
import { getAutomationEnabled } from './repository.js';
import { quotaFor } from './quota.js';
import { recoveryAllowance, reservedRecovery } from './recovery.js';
import { sampleBudget, FIRST_CSAT_MONTH, RECOVERY_MONTH } from './samplingPolicy.js';
import { activeSamples, sampleCounts, workDates } from './sampleQueries.js';
import { previousBakuDay } from './reviewWindow.js';
export { sampleCounts, workDates } from './sampleQueries.js';
const fields = {
    agentId: z.string().min(1).max(200),
    reviewDate: z.string().date(),
    contactDate: z.string().date(),
};
export const sampleInput = z.discriminatedUnion('kind', [
    z
        .object({
        ...fields,
        kind: z.literal('csat'),
        requestId: z.string().uuid(),
        rating: z.number().int().min(1).max(3),
    })
        .strict(),
    z.object({ ...fields, kind: z.literal('recovery') }).strict(),
    z.object({ ...fields, kind: z.literal('fill') }).strict(),
]);
export function sampleReason(sample) {
    if (sample.kind === 'csat')
        return 'CSAT · ' + sample.rating + '/5';
    if (sample.kind === 'recovery')
        return 'December 2026 · missed review';
    return 'Month-end · regular review';
}
export function budgetFor(db, q, reviewDate) {
    const rated = q.agentId && q.month >= FIRST_CSAT_MONTH ? sampleCounts(db, q.agentId, q.month).csat : 0;
    return sampleBudget({
        target: q.target,
        due: q.due,
        used: q.completed + q.open,
        rated,
        reviewDate,
        group: q.group,
    });
}
export function ordinaryRemaining(db, q, reviewDate, now = Date.now()) {
    if (!q.allowed)
        return 0;
    if (q.month === RECOVERY_MONTH && !q.group && q.agentId) {
        const reserve = reservedRecovery(db, q.agentId, reviewDate ?? previousBakuDay(now).date, now);
        if (reserve > 0)
            return Math.max(0, Math.min(q.remaining, q.due - q.completed - q.open - reserve));
    }
    if (q.month < FIRST_CSAT_MONTH || q.group)
        return q.remaining;
    // Unspecified date is used by older workers. The ordinary reserve only depends on the month.
    return Math.min(q.remaining, budgetFor(db, q, reviewDate ?? q.month + '-01').ordinary);
}
export function sampleAllowed(db, channel, sample, evidence) {
    if (!db.inTransaction ||
        !getAutomationEnabled(db) ||
        sample.agentId !== evidence.agentId ||
        sample.contactDate !== evidence.contactDate ||
        sample.contactDate > sample.reviewDate ||
        sample.reviewDate > previousBakuDay(evidence.createdAt).date ||
        sample.contactDate.slice(0, 7) !== sample.reviewDate.slice(0, 7))
        return false;
    const q = quotaFor(db, sample.agentId, evidence.createdAt, channel, sample.reviewDate);
    if (q.group ||
        !['ready', 'not_due'].includes(q.reason) ||
        !workDates(db, q, sample.reviewDate, evidence.createdAt).has(sample.contactDate))
        return false;
    if (sample.kind === 'recovery')
        return recoveryAllowance(db, sample.agentId, sample.reviewDate, evidence.createdAt) > 0;
    const budget = budgetFor(db, q, sample.reviewDate);
    if (sample.kind === 'fill')
        return budget.fill > 0;
    if (channel === 'call' &&
        db
            .prepare("SELECT count(*) FROM call_source_records WHERE lower(source_ref)='calls-request:'||?")
            .pluck()
            .get(sample.requestId) !== 1)
        return false;
    if (budget.csat <= 0 ||
        sample.requestId !== evidence.requestId?.toLowerCase() ||
        activeSamples(db, sample.agentId, q.month).some((x) => x.request_id === sample.requestId))
        return false;
    return Boolean(db
        .prepare(`SELECT 1 FROM qa_csat_ratings
    WHERE request_id=? AND channel=? AND rating=? AND survey_date>=?`)
        .get(sample.requestId, channel, sample.rating, q.month + '-01'));
}
export function recordSample(db, channel, sample, taskId, now) {
    if (!db.inTransaction)
        throw new Error('sample must accompany task');
    db.prepare(`INSERT INTO qa_sample_log(channel,task_id,agent_id,contact_date,review_date,created_at,kind,request_id,rating)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(channel, taskId, sample.agentId, sample.contactDate, sample.reviewDate, now, sample.kind, sample.kind === 'csat' ? sample.requestId : null, sample.kind === 'csat' ? sample.rating : null);
}
