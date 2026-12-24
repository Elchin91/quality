import { z } from 'zod';
import { getAutomationEnabled, readRosterSnapshot, rosterIsFresh } from './repository.js';
import { quotaFor } from './quota.js';
import { recoveryAllowance, recoveryWindow } from './recovery.js';
import { sampleBudget, FIRST_CSAT_REVIEW, RECOVERY_MONTH } from './samplingPolicy.js';
import { activeSamples, sampleCounts, workDates } from './sampleQueries.js';
import { previousBakuDay } from './reviewWindow.js';
import { readDelivery } from './dailyRepository.js';
import { csatStatus } from './csatFeed.js';
import { eligibleRound, recordSelection, roundCapacity, roundSchema } from './csatPriority.js';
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
        round: roundSchema.optional(),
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
/** Only the most recently scheduled morning is eligible for the one-time launch. */
export function launchDay(now) {
    return previousBakuDay(now - 9 * 3600000).date;
}
export function launchState(db, channel, day, now) {
    if (day < FIRST_CSAT_REVIEW || day >= RECOVERY_MONTH + '-31' || day !== launchDay(now))
        return 'outside_window';
    if (!getAutomationEnabled(db))
        return 'automation_disabled';
    if (db
        .prepare(`SELECT 1 FROM qa_sample_passes WHERE channel=? AND
        (kind='csat_launch' OR (kind='csat' AND review_date=?)) LIMIT 1`)
        .get(channel, day))
        return 'already_processed';
    if (readDelivery(db, day, channel)?.status !== 'delivered' ||
        db.prepare('SELECT 1 FROM qa_daily_mornings WHERE completed_at IS NULL LIMIT 1').get())
        return 'daily_pending';
    if (csatStatus(db, now).state !== 'ready')
        return 'feed_not_ready';
    const snapshot = readRosterSnapshot(db, RECOVERY_MONTH);
    if (!snapshot || !rosterIsFresh(snapshot, now))
        return 'roster_not_ready';
    return 'ready';
}
export function budgetFor(db, q, reviewDate, now, launch = false) {
    const rated = q.agentId && reviewDate >= FIRST_CSAT_REVIEW ? sampleCounts(db, q.agentId, q.month).csat : 0;
    const used = q.completed + q.open;
    const recovery = q.month === RECOVERY_MONTH && q.agentId && !q.group
        ? recoveryWindow(db, q.agentId, reviewDate, now)
        : undefined;
    // An on-pace operator may take one future place at launch, across both
    // channels. Someone catching up to today's target must stop at that target.
    const advance = launch &&
        q.agentId &&
        !q.group &&
        !recovery?.missing &&
        used === q.due &&
        q.due < q.target &&
        q.begunShifts < q.totalShifts &&
        !db
            .prepare("SELECT 1 FROM qa_sample_log WHERE agent_id=? AND review_date=? AND kind='csat' LIMIT 1")
            .get(q.agentId, reviewDate)
        ? 1
        : 0;
    const budget = sampleBudget({
        target: q.target,
        due: q.due + advance,
        used,
        rated,
        reviewDate,
        group: q.group,
    });
    if (!recovery || (!recovery.missing && !recovery.issue))
        return {
            ...budget,
            split: undefined,
            futurePlaces: launch ? 0 : Math.max(0, q.target - q.due),
        };
    const room = recovery.issue
        ? 0
        : Math.max(0, Math.min(q.target, q.due) - used - recovery.missing);
    const split = { through: recovery.through, earlier: recovery.remaining, later: room };
    return {
        ...budget,
        futurePlaces: 0,
        split,
        csat: Math.min(budget.csat, split.earlier + split.later),
        // A recovering operator's last scheduled shift cannot be deferred to a
        // nonexistent later one. The separate recovery queue still tries CSAT first.
        ordinary: q.begunShifts === q.totalShifts ? room : Math.min(room, budget.ordinary),
    };
}
export function ordinaryRemaining(db, q, reviewDate, now = Date.now()) {
    if (!q.allowed)
        return 0;
    const day = reviewDate ?? previousBakuDay(now).date;
    if (day < FIRST_CSAT_REVIEW || q.group)
        return q.remaining;
    return Math.min(q.remaining, budgetFor(db, q, day, now).ordinary);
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
    const launch = readDelivery(db, sample.reviewDate, channel)?.status === 'delivered';
    if (launch &&
        (sample.kind !== 'csat' ||
            launchState(db, channel, sample.reviewDate, evidence.createdAt) !== 'ready'))
        return false;
    if (sample.kind === 'recovery')
        return recoveryAllowance(db, sample.agentId, sample.reviewDate, evidence.createdAt) > 0;
    const budget = budgetFor(db, q, sample.reviewDate, evidence.createdAt, launch);
    if (sample.kind === 'fill')
        return budget.fill > 0;
    const { split } = budget;
    if (split && (sample.contactDate <= split.through ? split.earlier : split.later) <= 0)
        return false;
    if (channel === 'call' &&
        db
            .prepare("SELECT count(*) FROM call_source_records WHERE lower(source_ref)='calls-request:'||?")
            .pluck()
            .get(sample.requestId) !== 1)
        return false;
    if (budget.csat <= 0 ||
        (sample.round &&
            (!eligibleRound(db, sample.requestId, sample.round) ||
                !roundCapacity(db, sample.agentId, q.month, budget.csatTarget, sample.round, budget.futurePlaces))) ||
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
    if (sample.kind === 'csat')
        recordSelection(db, channel, taskId, sample.requestId, sample.round);
}
