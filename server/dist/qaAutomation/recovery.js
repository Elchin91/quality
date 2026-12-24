import { counts, quotaFor } from './quota.js';
import { getAutomationEnabled, readRosterSnapshot } from './repository.js';
import { bakuReviewDay, previousBakuDay } from './reviewWindow.js';
import { RECOVERY_MONTH as month, spreadRecovery } from './samplingPolicy.js';
import { activeSamples } from './sampleQueries.js';
import { bakuMonthBounds } from './types.js';
const day = 86400000;
const dateAt = (ms) => new Date(ms + 14400000).toISOString().slice(0, 10);
function enrolments(db) {
    return db
        .prepare(`SELECT agent_id agentId,person_key personKey,through_date through,first_morning firstMorning
    FROM qa_december_recovery ORDER BY agent_id`)
        .all();
}
export function firstDelivery(now) {
    const today = bakuReviewDay(dateAt(now));
    const first = now < today.start + 9 * 3600000 ? today.start : today.end;
    if (dateAt(first).slice(0, 7) !== month || first <= bakuMonthBounds(month).start + day)
        throw new Error('outside_recovery_window');
    return { firstMorning: dateAt(first), through: previousBakuDay(first - day).date };
}
function recoveryQuota(db, agentId, now, through) {
    const chat = quotaFor(db, agentId, now, 'chat', through);
    return chat.channel === 'call' ? quotaFor(db, agentId, now, 'call', through) : chat;
}
// A rated request from a missed shift also restores one review. It remains a
// single task with the CSAT reason, and can spend just one daily recovery slot.
function restored(db, entry) {
    const samples = activeSamples(db, entry.agentId, month);
    const result = samples.filter((r) => r.kind === 'recovery');
    const plans = db
        .prepare('SELECT review_date,planned FROM qa_recovery_days WHERE agent_id=?')
        .all(entry.agentId);
    const slots = new Map(plans.map((p) => [p.review_date, p.planned]));
    for (const r of result)
        slots.set(r.review_date, (slots.get(r.review_date) ?? 0) - 1);
    for (const r of samples) {
        const available = slots.get(r.review_date) ?? 0;
        if (available <= 0 ||
            r.kind !== 'csat' ||
            r.contact_date > entry.through ||
            r.review_date <= entry.through)
            continue;
        slots.set(r.review_date, available - 1);
        result.push(r);
    }
    return result;
}
function gap(db, entry, now, history = restored(db, entry)) {
    const { agentId, through } = entry;
    const q = recoveryQuota(db, agentId, now, through);
    const person = readRosterSnapshot(db, month)?.people.find((p) => p.key === q.personKey);
    let issue = null;
    if (!q.personKey ||
        entry.personKey !== q.personKey ||
        q.group ||
        !q.channel ||
        !['ready', 'not_due', 'target_reached'].includes(q.reason))
        issue = q.reason === 'ready' ? 'roster_mismatch' : q.reason;
    if (!person?.leaveDates)
        issue = 'reload_roster';
    const usedThrough = counts(db, agentId, month, through).used;
    const used = q.completed + q.open;
    // Work from later shifts can discharge the earlier deficit. Normal work
    // after the cutoff counts against the cap but doesn't erase that backlog.
    const replaced = history.filter((r) => r.contact_date > through).length;
    const missing = Math.max(0, Math.min(q.target - used, q.due - usedThrough - replaced));
    return {
        ...entry,
        channel: q.channel,
        target: q.target,
        used,
        usedThrough,
        due: q.due,
        leaveDays: person?.leaveDates?.length ?? null,
        shifts: q.totalShifts,
        missing,
        recovered: history.length,
        issue,
    };
}
function plan(db, entries, now, first) {
    const rows = entries.map((e) => gap(db, e, now));
    const start = bakuReviewDay(first).start;
    const days = Math.max(0, (bakuMonthBounds(month).end - start) / day);
    const allocations = spreadRecovery(rows.map((x) => (x.issue ? 0 : x.missing)), days);
    return rows.map((r, i) => ({
        ...r,
        plan: allocations.map((amounts, j) => ({ date: dateAt(start + j * day), count: amounts[i] })),
    }));
}
/** The explicit target list is provided by the administrator after profile verification. */
export function recoveryPreview(db, ids, now) {
    if (!ids.length || ids.length > 2 || new Set(ids).size !== ids.length || ids.some((id) => !id))
        throw new Error('invalid_recovery_subjects');
    const current = enrolments(db);
    if (current.some((e) => !ids.includes(e.agentId)))
        throw new Error('other_recovery_in_progress');
    const window = firstDelivery(now);
    const entries = ids
        .map((agentId) => {
        const existing = current.find((e) => e.agentId === agentId);
        if (existing)
            return existing;
        const q = recoveryQuota(db, agentId, now, window.through);
        if (!db
            .prepare("SELECT 1 FROM users WHERE agent_id=? AND role='agent' AND active=1")
            .get(agentId))
            throw new Error('inactive_account');
        return { agentId, personKey: q.personKey ?? '', ...window };
    })
        .sort((a, b) => a.agentId.localeCompare(b.agentId));
    return plan(db, entries, now, window.firstMorning);
}
export function activateRecovery(db, ids, now) {
    return db
        .transaction(() => {
        const entries = recoveryPreview(db, ids, now);
        if (!getAutomationEnabled(db))
            throw new Error('automation_disabled');
        for (const item of entries) {
            if (item.issue)
                throw new Error(item.issue);
            db.prepare(`INSERT INTO qa_december_recovery(agent_id,person_key,through_date,first_morning,created_at)
        VALUES(?,?,?,?,?) ON CONFLICT(agent_id) DO NOTHING`).run(item.agentId, item.personKey, item.through, item.firstMorning, now);
        }
        return entries;
    })
        .immediate();
}
function activeMorning(reviewDate, now) {
    const today = bakuReviewDay(dateAt(now));
    return (today.date.slice(0, 7) === month &&
        previousBakuDay(now).date === reviewDate &&
        now >= today.start + 9 * 3600000);
}
function remaining(db, entry, reviewDate, now) {
    const planned = Number(db
        .prepare('SELECT planned FROM qa_recovery_days WHERE agent_id=? AND review_date=?')
        .pluck()
        .get(entry.agentId, reviewDate) ?? 0);
    const history = restored(db, entry);
    const assigned = history.filter((r) => r.review_date === reviewDate).length;
    const current = gap(db, entry, now, history);
    return {
        ...current,
        planned,
        assigned,
        remaining: current.issue ? 0 : Math.max(0, Math.min(current.missing, planned - assigned)),
    };
}
export function recoveryAllowance(db, agentId, reviewDate, now) {
    const entry = enrolments(db).find((row) => row.agentId === agentId);
    return entry && activeMorning(reviewDate, now)
        ? remaining(db, entry, reviewDate, now).remaining
        : 0;
}
/** The rollout can follow an already completed delivery on the cutoff itself.
 * Its entire historical gap is still reserved until the first planned morning. */
export function recoveryWindow(db, agentId, reviewDate, now) {
    if (!reviewDate.startsWith(month + '-') || reviewDate >= month + '-31')
        return;
    const entry = enrolments(db).find((row) => row.agentId === agentId);
    if (!entry)
        return;
    const current = remaining(db, entry, reviewDate, now);
    return {
        through: entry.through,
        missing: current.missing,
        issue: current.issue,
        remaining: activeMorning(reviewDate, now) && reviewDate > entry.through ? current.remaining : 0,
    };
}
export function startMorning(db, reviewDate, now) {
    if (!activeMorning(reviewDate, now) || !getAutomationEnabled(db))
        return [];
    return db
        .transaction(() => {
        const today = dateAt(now);
        const entries = enrolments(db).filter((e) => e.firstMorning <= today);
        for (const item of plan(db, entries, now, today)) {
            if (item.issue)
                continue;
            db.prepare('INSERT OR IGNORE INTO qa_recovery_days(agent_id,review_date,planned) VALUES(?,?,?)').run(item.agentId, reviewDate, item.plan[0].count);
        }
        return entries.map((e) => remaining(db, e, reviewDate, now));
    })
        .immediate();
}
export function recoveryStatus(db, now) {
    return enrolments(db).map((e) => gap(db, e, now));
}
