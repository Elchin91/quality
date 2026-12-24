import { readCallQaPolicy } from '../callQa/policy.js';
import { assignAutomaticCallQaTask } from '../callQa/automaticAssignment.js';
import { CallQaServiceError } from '../callQa/errors.js';
import { ChatQaServiceError, createAutomaticTask } from '../chatQa/service.js';
import { prepareRatedChatRequest } from '../chatQa/ratedRequest.js';
import { getAutomationEnabled } from './repository.js';
import { readDelivery } from './dailyRepository.js';
import { listRosterQuota } from './quota.js';
import { startMorning } from './recovery.js';
import { bakuReviewDay } from './reviewWindow.js';
import { bakuMonthBounds } from './types.js';
import { balanceDates, FIRST_CSAT_REVIEW, RECOVERY_MONTH } from './samplingPolicy.js';
import { budgetFor, launchState, recordSample, sampleAllowed, sampleReason, workDates, } from './sampleLog.js';
import { candidates, workloadByDate, } from './sampleCandidates.js';
import { eligibleRound, forRound, priorityPlan, roundCapacity, shuffleRated, } from './csatPriority.js';
const CHUNK = 64;
const done = { done: true, assigned: 0 };
function stage({ reviewDate, phase }) {
    const month = reviewDate.slice(0, 7);
    if (phase !== 'after')
        return reviewDate >= FIRST_CSAT_REVIEW ? 'csat' : null;
    if (month === RECOVERY_MONTH && reviewDate < '2026-12-31')
        return 'recovery';
    return reviewDate >= FIRST_CSAT_REVIEW &&
        bakuReviewDay(reviewDate).end === bakuMonthBounds(month).end
        ? 'fill'
        : null;
}
function subjectsFor(input, kind) {
    const { db, reviewDate, channel } = input;
    const now = input.clock().getTime();
    const subjects = [];
    let mixed = false;
    const recovery = input.phase !== 'launch' && reviewDate.startsWith(RECOVERY_MONTH)
        ? startMorning(db, reviewDate, now)
        : [];
    if (kind === 'recovery' && !recovery.length)
        return { subjects, mixed };
    for (const q of listRosterQuota(db, now, reviewDate)) {
        if (!q.agentId ||
            q.group ||
            !['ready', 'not_due'].includes(q.reason) ||
            (q.channel !== channel && q.channel !== 'mixed'))
            continue;
        let remaining;
        let split;
        if (kind === 'recovery') {
            remaining = recovery.find((x) => x.agentId === q.agentId)?.remaining ?? 0;
        }
        else {
            const budget = budgetFor(db, q, reviewDate, now, input.phase === 'launch');
            remaining = budget[kind];
            if (remaining > 0 && input.round) {
                // A full lower tier must not release ordinary Mixed work before
                // the other channel has finished checking the previous tier.
                mixed ||= q.channel === 'mixed';
                remaining = Math.min(remaining, roundCapacity(db, q.agentId, q.month, budget.csatTarget, input.round, budget.futurePlaces));
            }
            split = budget.split;
        }
        if (remaining <= 0)
            continue;
        const dates = workDates(db, q, reviewDate, now);
        if (!dates.size)
            continue;
        subjects.push({ agentId: q.agentId, remaining, dates, split });
        mixed ||= q.channel === 'mixed';
    }
    return { subjects, mixed };
}
function waitingForOtherChannel({ db, reviewDate, channel, clock }) {
    const other = channel === 'chat' ? 'call' : 'chat';
    const pending = db
        .prepare(`SELECT CASE WHEN d.status IN ('syncing','assigning') THEN MAX(d.created_at,d.updated_at)
       ELSE d.created_at END FROM qa_daily_deliveries d WHERE d.review_date=? AND d.channel=?
    AND d.status<>'delivered' AND NOT EXISTS(SELECT 1 FROM qa_sample_passes p WHERE p.channel=d.channel
      AND p.review_date=d.review_date AND p.kind='csat')`)
        .pluck()
        .get(reviewDate, other);
    // Give the second source its chance, without blocking a healthy channel indefinitely.
    return pending !== undefined && clock().getTime() - pending < 30 * 60_000;
}
async function assign(input, kind, candidate) {
    const { db, reviewDate, clock, signal } = input;
    const { agentId, contactDate, requestId, rating } = candidate;
    const base = { agentId, contactDate, reviewDate };
    const sample = kind === 'csat'
        ? { ...base, kind, requestId: requestId, rating: rating, round: input.round }
        : { ...base, kind };
    signal.throwIfAborted();
    if (input.channel === 'call') {
        if (!input.prepareCall)
            return 'recording_unavailable';
        try {
            await input.prepareCall({ sourceRecordId: candidate.id, signal });
        }
        catch {
            signal.throwIfAborted();
            return 'recording_unavailable';
        }
        signal.throwIfAborted();
        assignAutomaticCallQaTask({
            db,
            sourceRecordId: candidate.id,
            clock,
            signal,
            sample,
            deliveryDate: reviewDate,
        });
        return null;
    }
    const source = await input.chatSource();
    let interactionId = candidate.id;
    if (sample.kind === 'csat') {
        const prepared = await prepareRatedChatRequest({
            db,
            source,
            signal,
            clock,
            requestId: sample.requestId,
            eligibleAgentIds: new Set([agentId]),
            reviewDate: contactDate,
        });
        if (!prepared || prepared.agentId !== agentId || prepared.contactDate !== contactDate)
            return 'ineligible';
        interactionId = prepared.interactionId;
    }
    await createAutomaticTask({
        db,
        source,
        interactionId,
        evaluatedAgentId: agentId,
        clock,
        signal,
        reason: sampleReason(sample),
        deliveryDate: reviewDate,
        beforeTaskInsert: (tx, evidence) => {
            if (!sampleAllowed(tx, 'chat', sample, evidence))
                throw new ChatQaServiceError('duplicate_task', 409);
        },
        afterTaskInsert: (tx, event) => recordSample(tx, 'chat', sample, event.taskId, event.createdAt),
    });
    return null;
}
function checkpoint(input, kind, subject, total, excluded, reason) {
    input.db
        .prepare(`INSERT INTO qa_sample_checks(review_date,channel,agent_id,kind,candidates,excluded,pending,reason,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(review_date,channel,agent_id,kind) DO UPDATE SET
      candidates=MAX(qa_sample_checks.candidates,excluded.candidates),
      excluded=qa_sample_checks.excluded+excluded.excluded,pending=excluded.pending,
      reason=excluded.reason,updated_at=excluded.updated_at`)
        .run(input.reviewDate, input.channel, subject.agentId, kind, total, excluded, subject.remaining, subject.remaining ? reason : null, input.clock().getTime());
}
const passKey = (launch, round) => (launch ? 'csat_launch' : 'csat') + (round && round !== 'spare' ? '_' + round : '');
/** Mixed workers must both try the previous tier before either can take a
 * lower one. A failed or disabled peer never blocks a healthy source forever. */
function pendingTier(input) {
    if (!input.previous)
        return false;
    const { db, reviewDate, channel, clock, phase } = input;
    const other = channel === 'chat' ? 'call' : 'chat';
    if (other === 'call' && !readCallQaPolicy(db).enabled)
        return false;
    const launch = phase === 'launch';
    const pass = passKey(launch, input.previous);
    if (db
        .prepare('SELECT 1 FROM qa_sample_passes WHERE review_date=? AND channel=? AND kind IN (?,?)')
        .get(reviewDate, other, pass, passKey(launch)))
        return false;
    if (launch)
        return (input.coordinateLaunch && launchState(db, other, reviewDate, clock().getTime()) === 'ready');
    return waitingForOtherChannel(input);
}
export async function runSupplemental(input) {
    const kind = stage(input);
    if (kind !== 'csat' || !getAutomationEnabled(input.db))
        return runPass(input);
    const { db, reviewDate, channel } = input;
    const launch = input.phase === 'launch';
    if (launch
        ? launchState(db, channel, reviewDate, input.clock().getTime()) !== 'ready'
        : readDelivery(db, reviewDate, channel)?.status === 'delivered')
        return done;
    if (db
        .prepare("SELECT 1 FROM qa_sample_passes WHERE review_date=? AND channel=? AND kind='csat'")
        .get(reviewDate, channel))
        return done;
    const { index, rounds } = priorityPlan(db, reviewDate.slice(0, 7));
    if (!rounds.length)
        return runPass(input);
    let assigned = 0;
    let previous;
    for (const round of rounds) {
        const result = await runPass({
            ...input,
            round,
            previous,
            accepts: (id) => forRound(index, round, id),
        });
        assigned += result.assigned;
        if (!result.done || result.problem)
            return { ...result, assigned };
        previous = round;
    }
    return { done: true, assigned };
}
/** Supplemental work is checkpointed separately. Retrying a tier never
 * reopens a delivery or spends the same scheduled place twice. */
async function runPass(input) {
    const { db, reviewDate, channel, signal, clock } = input;
    const kind = stage(input);
    if (!kind || !getAutomationEnabled(db))
        return done;
    const launch = input.phase === 'launch';
    const interrupted = () => launch &&
        (launchState(db, channel, reviewDate, clock().getTime()) !== 'ready' ||
            (channel === 'call' && !readCallQaPolicy(db).enabled));
    if (launch) {
        if (interrupted())
            return done;
    }
    else if (readDelivery(db, reviewDate, channel)?.status === 'delivered')
        return done;
    const key = [reviewDate, channel, kind];
    const singleDraw = input.round === 'standard' && !input.previous;
    const checkpointKind = kind === 'csat' ? passKey(launch, singleDraw ? undefined : input.round) : kind;
    if (db
        .prepare('SELECT 1 FROM qa_sample_passes WHERE review_date=? AND channel=? AND kind=?')
        .get(reviewDate, channel, checkpointKind))
        return done;
    const finish = (assigned) => {
        if (interrupted())
            return { done: true, assigned, problem: 'interrupted' };
        db.prepare('INSERT OR IGNORE INTO qa_sample_passes VALUES(?,?,?,?)').run(reviewDate, channel, checkpointKind, clock().getTime());
        return { done: true, assigned };
    };
    if (!launch && channel === 'call' && !readCallQaPolicy(db).enabled)
        return finish(0);
    const { subjects, mixed } = subjectsFor(input, kind);
    if (mixed && pendingTier(input))
        return { done: false, assigned: 0, busy: true };
    if (!subjects.length)
        return kind === 'recovery' ? done : finish(0);
    if (kind === 'fill' && mixed && waitingForOtherChannel(input))
        return { done: false, assigned: 0, busy: true };
    signal.throwIfAborted();
    let pool;
    try {
        pool = await candidates(input, kind, subjects, input.accepts);
        if (kind === 'csat')
            shuffleRated(pool.list);
    }
    catch (error) {
        signal.throwIfAborted();
        if (error instanceof Error && error.name === 'SqliteError')
            throw error;
        for (const s of subjects)
            checkpoint(input, kind, s, 0, 0, 'source_unavailable');
        if (launch)
            return { ...done, problem: 'source_unavailable' };
        return finish(0);
    }
    const rejected = new Set(db
        .prepare(`SELECT source_id FROM qa_sample_rejections
    WHERE review_date=? AND channel=? AND kind=?`)
        .pluck()
        .all(...key));
    const perAgent = new Map();
    for (const row of pool.list) {
        if (rejected.has(row.id))
            continue;
        const byDate = perAgent.get(row.agentId) ?? new Map();
        if (!byDate.has(row.contactDate))
            byDate.set(row.contactDate, []);
        byDate.get(row.contactDate).push(row);
        perAgent.set(row.agentId, byDate);
    }
    let assigned = 0, attempts = 0;
    let problem;
    for (const subject of subjects) {
        let temporary;
        const poolForAgent = perAgent.get(subject.agentId) ?? new Map();
        const split = subject.split;
        for (const date of poolForAgent.keys()) {
            if (!subject.dates.has(date) ||
                (split && !(date <= split.through ? split.earlier : split.later)))
                poolForAgent.delete(date);
        }
        const total = [...poolForAgent.values()].reduce((sum, rows) => sum + rows.length, 0);
        const ordered = balanceDates(poolForAgent, workloadByDate(db, subject.agentId, reviewDate.slice(0, 7)), CHUNK + 1);
        let excluded = 0;
        let reason = pool.failed ? 'source_unavailable' : 'no_candidates';
        for (const candidate of ordered) {
            if (!subject.remaining)
                break;
            const bucket = split && candidate.contactDate <= split.through ? 'earlier' : 'later';
            if (split && !split[bucket])
                continue;
            if (attempts >= CHUNK) {
                checkpoint(input, kind, subject, total, excluded, temporary ?? 'in_progress');
                // Temporary failures are deliberately not blacklisted. Do not start
                // another batch that would just retry the same unavailable recordings.
                if (temporary || problem)
                    return { done: true, assigned, problem: temporary ?? problem };
                return { done: false, assigned };
            }
            signal.throwIfAborted();
            attempts++;
            try {
                reason = await assign(input, kind, candidate);
            }
            catch (error) {
                signal.throwIfAborted();
                if (error instanceof CallQaServiceError || error instanceof ChatQaServiceError) {
                    if (error.code === 'reviewer_unavailable') {
                        checkpoint(input, kind, subject, total, excluded, 'reviewer_unavailable');
                        if (launch)
                            return { done: true, assigned, problem: 'reviewer_unavailable' };
                        return finish(assigned);
                    }
                    reason = error.code;
                }
                else {
                    if (error instanceof Error && error.name === 'SqliteError')
                        throw error;
                    reason = 'source_unavailable';
                }
            }
            if (!reason) {
                assigned++;
                subject.remaining--;
                if (split)
                    split[bucket]--;
                continue;
            }
            if (interrupted())
                return { done: true, assigned, problem: 'interrupted' };
            // A dictionary edit during an external fetch can move this request
            // to a later tier. It is still eligible for re-evaluation there.
            if (input.round &&
                candidate.requestId &&
                !eligibleRound(db, candidate.requestId, input.round)) {
                excluded++;
                continue;
            }
            if (launch && (reason === 'source_unavailable' || reason === 'recording_unavailable')) {
                temporary = reason;
                excluded++;
                continue;
            }
            db.prepare('INSERT OR IGNORE INTO qa_sample_rejections VALUES(?,?,?,?,?)').run(...key, candidate.id, reason);
            excluded++;
        }
        if (subject.remaining && temporary)
            problem ??= temporary;
        checkpoint(input, kind, subject, total, excluded, temporary ?? reason ?? 'no_candidates');
    }
    if (problem)
        return { done: true, assigned, problem };
    if (pool.retry && subjects.some((s) => s.remaining > 0))
        return { done: false, assigned };
    return finish(assigned);
}
