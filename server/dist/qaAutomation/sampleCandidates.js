import { availableCallCandidates } from '../callQa/candidates.js';
import { listRatedChatCandidates } from '../chatQa/ratedRequest.js';
import { isChatRequestId } from '../chatQa/sourceRequestIdentity.js';
import { availableChatCandidates } from '../chatQa/samplingRepository.js';
import { verifyPendingForReviewDay } from '../chatQa/pendingVerification.js';
import { hasQaColumn, regularTaskPredicate } from '../qaPurpose.js';
import { taskContactDateSql } from '../contactPeriod.js';
import { relatedAgentIds } from '../users/profileLinks.js';
import { csatRatings } from './csatFeed.js';
import { bakuReviewDay } from './reviewWindow.js';
export function workloadByDate(db, agentId, month) {
    const ids = relatedAgentIds(db, agentId);
    const result = new Map();
    for (const channel of ['chat', 'call']) {
        const table = channel + '_qa_tasks';
        if (!hasQaColumn(db, table, 'status'))
            continue;
        const rows = db
            .prepare(`SELECT ${taskContactDateSql(db, channel, 't')} contact_date,COUNT(*) n
      FROM ${table} t WHERE t.agent_id IN (SELECT value FROM json_each(?))
        AND t.status<>'cancelled' AND ${regularTaskPredicate(db, table, 't')}
      GROUP BY contact_date HAVING contact_date BETWEEN ? AND ?`)
            .all(JSON.stringify(ids), month + '-01', month + '-31');
        for (const row of rows)
            result.set(row.contact_date, (result.get(row.contact_date) ?? 0) + row.n);
    }
    return result;
}
async function ordinaryChats(input, subjects, first) {
    const { db, reviewDate, clock, signal } = input;
    const source = await input.chatSource();
    let requests = new Map();
    // A normal delivery may have skipped message verification when the operator
    // was unmapped or blocked by a bad roster. Validate those contacts now.
    for (const s of subjects) {
        const covered = workloadByDate(db, s.agentId, first.slice(0, 7));
        const dates = [...s.dates].sort((a, b) => (covered.get(a) ?? 0) - (covered.get(b) ?? 0));
        for (const date of dates) {
            const need = requests.get(date) ?? new Map();
            need.set(s.agentId, Math.max(1, Math.ceil(s.remaining / dates.length)));
            requests.set(date, need);
        }
    }
    let failed = false, retry = false;
    const allowed = new Map(subjects.map((s) => [s.agentId, s.dates]));
    const list = [];
    const period = { start: bakuReviewDay(first).start, end: bakuReviewDay(reviewDate).end };
    // If several days have no usable conversations, increase the requested
    // supply only on shifts that can still have more. Each extra round either
    // fills the deficit or removes exhausted dates from consideration.
    while (requests.size) {
        for (const [date, need] of requests) {
            signal.throwIfAborted();
            const result = await verifyPendingForReviewDay({ db, source, deliveryDate: reviewDate, clock, signal }, bakuReviewDay(date), clock(), need);
            if (result.failed)
                failed = true;
            if (result.moreWork && !result.failed && result.excluded)
                retry = true;
            if (result.failed >= 5 && !result.eligible)
                break;
        }
        const supply = new Map();
        list.length = 0;
        for (const row of availableChatCandidates(db, reviewDate, period)) {
            if (!allowed.has(row.agentId) || row.completedAtUtc === undefined)
                continue;
            const contactDate = new Date(row.completedAtUtc + 14400000).toISOString().slice(0, 10);
            if (!allowed.get(row.agentId).has(contactDate))
                continue;
            const byDate = supply.get(row.agentId) ?? new Map();
            byDate.set(contactDate, (byDate.get(contactDate) ?? 0) + 1);
            supply.set(row.agentId, byDate);
            list.push({ agentId: row.agentId, id: row.interactionId, contactDate });
        }
        const next = new Map();
        for (const subject of subjects) {
            const byDate = supply.get(subject.agentId);
            if (!byDate)
                continue;
            const missing = subject.remaining - [...byDate.values()].reduce((a, b) => a + b, 0);
            if (missing <= 0)
                continue;
            const expandable = [...byDate].filter(([day, n]) => n >= (requests.get(day)?.get(subject.agentId) ?? Infinity));
            for (const [day, have] of expandable) {
                const need = next.get(day) ?? new Map();
                need.set(subject.agentId, have + Math.ceil(missing / expandable.length));
                next.set(day, need);
            }
        }
        requests = next;
    }
    return { list, failed, retry };
}
export async function candidates(input, kind, subjects, acceptRequest) {
    const { db, channel, reviewDate, signal } = input;
    const first = reviewDate.slice(0, 7) + '-01';
    const agents = subjects.map((s) => s.agentId);
    if (!subjects.length)
        return { list: [], failed: false };
    if (channel === 'call') {
        const records = availableCallCandidates(db, {
            first,
            last: reviewDate,
            agents,
            rated: kind === 'csat',
        });
        return {
            list: records
                .filter((row) => !acceptRequest || (row.request_id && acceptRequest(row.request_id)))
                .map((row) => ({
                id: row.id,
                agentId: row.agent_id,
                contactDate: row.baku_date,
                requestId: row.request_id ?? undefined,
                rating: row.rating ?? undefined,
            })),
            failed: false,
        };
    }
    if (kind !== 'csat')
        return ordinaryChats(input, subjects, first);
    const scores = csatRatings(db, 'chat', reviewDate.slice(0, 7)).filter((x) => !acceptRequest || acceptRequest(x.requestId));
    if (!scores.length)
        return { list: [], failed: false };
    const lookup = new Map(scores.map((row) => [row.requestId, row.rating]));
    const source = await input.chatSource();
    const matches = await listRatedChatCandidates({
        db,
        source,
        signal,
        eligibleAgentIds: new Set(agents),
        requestIds: [...lookup.keys()].filter(isChatRequestId),
    });
    return {
        list: matches.map((row) => ({
            agentId: row.agentId,
            contactDate: row.contactDate,
            id: row.requestId,
            requestId: row.requestId,
            rating: lookup.get(row.requestId),
        })),
        failed: false,
    };
}
