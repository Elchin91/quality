import { hasQaColumn } from '../qaPurpose.js';
export function emptyReviewerWork() {
    return {
        assigned: 0,
        started: 0,
        completed: 0,
        cancelled: 0,
        open: 0,
        overdue: 0,
        openUnknownDeadline: 0,
        onTime: 0,
        withDeadline: 0,
        waitMedianMs: null,
        cycleMedianMs: null,
        firstStartMs: null,
        lastStartMs: null,
        dayStarts: 0,
    };
}
function time(value) {
    if (value === null)
        return null;
    const ms = typeof value === 'number' ? value : Date.parse(value);
    return Number.isSafeInteger(ms) ? ms : null;
}
function median(values) {
    if (!values.length)
        return null;
    values.sort((a, b) => a - b);
    const middle = Math.floor(values.length / 2);
    return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}
// Keep open carryover and subsequent transitions of those tasks. A chat's latest assigned_at
// can be after the cutoff even when its original assignment belongs to the reporting period.
function overlapping(channel) {
    const suffix = channel === 'chat' ? '' : '_utc';
    return `t.created_at${suffix} < @until
    AND (t.completed_at${suffix} IS NULL OR t.completed_at${suffix} >= @since)
    AND (t.cancelled_at${suffix} IS NULL OR t.cancelled_at${suffix} >= @since)`;
}
function taskRows(db, ch, range) {
    const suffix = ch === 'chat' ? '' : '_utc';
    const source = ch === 'chat' ? 'interaction_id' : 'source_record_id';
    return db
        .prepare(`
    SELECT t.id,t.reviewer_user_id reviewer,t.status,t.assigned_at${suffix} assigned,
      t.created_at${suffix} created,t.started_at${suffix} started,t.completed_at${suffix} completed,
      t.cancelled_at${suffix} cancelled,t.deadline_at${suffix} deadline,e.id publication
    FROM ${ch}_qa_tasks t LEFT JOIN evaluations e ON e.id=t.evaluation_id
      AND e.evaluator_id=t.reviewer_user_id AND e.status='completed' AND e.type='${ch}'
      AND e.agent_id IS t.agent_id AND e.source_ref='${ch}-qa:'||t.${source}
    WHERE ${overlapping(ch)} AND t.reviewer_user_id IS NOT NULL`)
        .iterate(range);
}
function chatHistory(db, range) {
    const byTask = new Map();
    const events = db
        .prepare(`SELECT e.task_id task,e.event_type kind,e.actor_user_id actor,
      json_extract(e.metadata_json,'$.from_reviewer_user_id') donor,
      json_extract(e.metadata_json,'$.to_reviewer_user_id') receiver,
      json_extract(e.metadata_json,'$.assignment_explanation') =
        'Automatic redistribution preserving monthly assignment fairness' preservesDeadline,
      e.created_at at
    FROM chat_qa_tasks t JOIN chat_qa_events e ON e.task_id=t.id
    WHERE ${overlapping('chat')} AND e.event_type IN ('started','reassigned')
    ORDER BY e.task_id,e.created_at,e.rowid`)
        .iterate(range);
    for (const event of events) {
        const history = byTask.get(event.task) ?? [];
        history.push(event);
        byTask.set(event.task, history);
    }
    return byTask;
}
function callTransfers(db, range) {
    const previous = new Set();
    const repairs = new Map();
    // Only authoritative replacement metadata identifies a transfer. An unrelated manual
    // assignment for the same recording after a real cancellation is a separate task.
    const rows = db
        .prepare(`SELECT t.id task,p.id previous,p.assigned_at_utc previousAssigned,
      t.reviewer_user_id=p.reviewer_user_id sameReviewer
    FROM call_qa_events e JOIN call_qa_tasks t ON t.id=e.task_id
    JOIN call_qa_tasks p ON p.id=json_extract(e.metadata_json,'$.previous_task_id')
    WHERE e.event_type='assigned' AND e.actor_role='system' AND e.created_at_utc=t.assigned_at_utc
      AND json_extract(e.metadata_json,'$.selection') IN ('rebalance','rebalance_repair')
      AND p.source_record_id=t.source_record_id AND p.cancelled_at_utc=e.created_at_utc
      AND ${overlapping('call')}`)
        .iterate(range);
    for (const row of rows) {
        previous.add(row.previous);
        const at = time(row.previousAssigned);
        if (row.sameReviewer && at !== null)
            repairs.set(row.task, at);
    }
    // A complaint handoff records two admin events in one transaction on the same
    // source. This path has no previous_task_id, so require an unambiguous pair.
    if (!hasQaColumn(db, 'call_qa_tasks', 'purpose'))
        return { previous, repairs };
    const complaintHandoffs = db
        .prepare(`
    SELECT p.id
    FROM call_qa_tasks p
    JOIN call_qa_events c ON c.task_id=p.id AND c.event_type='cancelled'
      AND c.actor_role='admin' AND c.reason='Complaint reassignment' AND c.created_at_utc=p.cancelled_at_utc
    JOIN call_qa_events e ON e.source_record_id=c.source_record_id AND e.created_at_utc=c.created_at_utc
      AND e.actor_user_id=c.actor_user_id AND e.actor_role='admin' AND e.reason=c.reason AND e.event_type='assigned'
    JOIN call_qa_tasks t ON t.id=e.task_id AND t.source_record_id=p.source_record_id
      AND t.purpose='complaint' AND t.assigned_at_utc=e.created_at_utc AND t.reviewer_user_id<>p.reviewer_user_id
    WHERE p.purpose='complaint' AND p.cancelled_at_utc>=@since AND p.cancelled_at_utc<@until
    GROUP BY p.id HAVING COUNT(*)=1`)
        .pluck()
        .iterate(range);
    for (const id of complaintHandoffs)
        previous.add(id);
    return { previous, repairs };
}
function chatAssignments(t, transfers) {
    const assigned = time(t.assigned);
    if (assigned === null)
        return [];
    if (!transfers.length)
        return [{ owner: t.reviewer, at: assigned, received: true }];
    const first = transfers[0];
    const created = time(t.created);
    const chain = [];
    if (created !== null && created <= first.at)
        chain.push({ owner: first.donor, at: created, received: true });
    for (const x of transfers)
        chain.push({ owner: x.receiver, at: x.at, received: true });
    return chain;
}
function atTime(history, at, owner) {
    for (let i = history.length - 1; i >= 0; i--) {
        const assignment = history[i];
        if (assignment.at <= at && (owner === undefined || assignment.owner === owner))
            return assignment;
    }
    return undefined;
}
/** Personal receipts include transfers to the reviewer. Completions require a linked publication. */
export function readReviewerWork(db, bounds) {
    const samples = new Map();
    const reviewers = db
        .prepare("SELECT id FROM users WHERE role='reviewer'")
        .pluck()
        .all();
    for (const id of reviewers)
        samples.set(id, { work: emptyReviewerWork(), waits: [], cycles: [] });
    const sample = (id) => (id ? samples.get(id) : undefined);
    const inside = (at) => at >= bounds.startMs && at < bounds.endMs;
    const onDay = (at) => at >= bounds.dayStartMs && at < bounds.dayEndMs;
    const numeric = {
        since: Math.min(bounds.startMs, bounds.dayStartMs),
        until: Math.max(bounds.endMs, bounds.dayEndMs),
    };
    // Legacy UTC strings may omit fractional seconds. Broaden the lexical SQL prefilter
    // by one second, then apply the exact millisecond boundaries to parsed timestamps below.
    const iso = {
        since: new Date(numeric.since - 1000).toISOString(),
        until: new Date(numeric.until + 1000).toISOString(),
    };
    for (const ch of ['chat', 'call']) {
        if (bounds.channel !== 'all' && bounds.channel !== ch)
            continue;
        const chats = ch === 'chat' ? chatHistory(db, numeric) : undefined;
        const calls = ch === 'call' ? callTransfers(db, iso) : undefined;
        for (const t of taskRows(db, ch, ch === 'chat' ? numeric : iso)) {
            const events = chats?.get(t.id) ?? [];
            const transfers = events.filter((e) => e.kind === 'reassigned');
            const assigned = time(t.assigned);
            const repairAt = calls?.repairs.get(t.id);
            const history = ch === 'chat'
                ? chatAssignments(t, transfers)
                : assigned === null
                    ? []
                    : [{ owner: t.reviewer, at: assigned, received: repairAt === undefined }];
            for (const h of history) {
                const receiver = sample(h.owner);
                if (receiver && h.received && inside(h.at))
                    receiver.work.assigned++;
            }
            const completed = time(t.completed);
            const cancelled = time(t.cancelled);
            const deadline = time(t.deadline);
            const cutoff = bounds.endMs - 1;
            const open = atTime(history, cutoff);
            const stillOpen = (completed === null ? t.status !== 'completed' : completed > cutoff) &&
                (cancelled === null ? t.status !== 'cancelled' : cancelled > cutoff);
            const active = sample(open?.owner);
            if (active && stillOpen) {
                active.work.open++;
                if (deadline === null || transfers.some((e) => e.at > cutoff && !e.preservesDeadline))
                    active.work.openUnknownDeadline++;
                else if (deadline < cutoff)
                    active.work.overdue++;
            }
            const holder = sample(t.reviewer);
            if (holder && cancelled !== null && inside(cancelled) && !calls?.previous.has(t.id))
                holder.work.cancelled++;
            const started = time(t.started);
            if (started !== null) {
                const h = atTime(history, started);
                const event = events.find((e) => e.kind === 'started' && e.at === started);
                // If a transfer and a start share a timestamp, the actor is definitive. Without
                // the original actor the order of those two operations cannot be recovered.
                const owner = event
                    ? event.actor
                    : transfers.some((e) => e.at === started)
                        ? null
                        : h?.owner;
                const starter = sample(owner);
                if (starter && inside(started)) {
                    starter.work.started++;
                    const receipt = repairAt ?? atTime(history, started, owner)?.at;
                    if (receipt !== undefined && started >= receipt)
                        starter.waits.push(started - receipt);
                }
                if (starter && onDay(started)) {
                    starter.work.dayStarts++;
                    starter.work.firstStartMs = Math.min(starter.work.firstStartMs ?? started, started);
                    starter.work.lastStartMs = Math.max(starter.work.lastStartMs ?? started, started);
                }
            }
            if (!holder || completed === null || t.status !== 'completed' || !t.publication)
                continue;
            if (inside(completed)) {
                holder.work.completed++;
                const receipt = repairAt ?? assigned;
                if (receipt !== null && completed >= receipt)
                    holder.cycles.push(completed - receipt);
                if (deadline !== null) {
                    holder.work.withDeadline++;
                    if (completed <= deadline)
                        holder.work.onTime++;
                }
            }
        }
    }
    const result = new Map();
    for (const [id, { work, waits, cycles }] of samples) {
        work.waitMedianMs = median(waits);
        work.cycleMedianMs = median(cycles);
        result.set(id, work);
    }
    return result;
}
