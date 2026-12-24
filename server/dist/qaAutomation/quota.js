import { getAutomationEnabled, readRosterSnapshot, rosterIsFresh } from './repository.js';
import { monthlyAssignedTaskCounts, operatorTaskCounts } from './channelQuota.js';
import { profileLinkMap } from '../users/profileLinks.js';
import { bakuReviewDay, previousBakuDay } from './reviewWindow.js';
import { telesalesPeople } from './fixedSchedule.js';
import { bakuMonth, bakuMonthBounds, cumulativeShiftTarget, MONTHLY_EVALUATION_TARGET, LEAVE_POLICY_START, monthlyEvaluationTarget, shiftStartMs, shiftEndMs, } from './types.js';
function clockMs(now) {
    const value = now instanceof Date ? now.getTime() : now;
    if (!Number.isSafeInteger(value) || value < 0)
        throw new RangeError('invalid quota clock');
    return value;
}
function tableExists(db, name) {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}
/** An ambiguous historical link must not supply an arbitrary schedule after a profile merge. */
function rosterLinks(db, snapshot, aliases) {
    const links = new Map();
    if (!snapshot ||
        !tableExists(db, 'qa_roster_links') ||
        !tableExists(db, 'qa_roster_system_links'))
        return links;
    const people = new Map(snapshot.people.map((person) => [person.key, person]));
    const rows = db
        .prepare(`SELECT person_key,agent_id,'manual' origin FROM qa_roster_links
    UNION ALL SELECT person_key,agent_id,'system' origin FROM qa_roster_system_links WHERE month=?
    ORDER BY origin`)
        .all(snapshot.month);
    const manualKeys = new Set();
    for (const row of rows) {
        const person = people.get(row.person_key);
        if (!person)
            continue;
        const id = aliases.get(row.agent_id) ?? row.agent_id;
        const current = links.get(id);
        if (row.origin === 'manual')
            manualKeys.add(person.key);
        else if (manualKeys.has(person.key) || current?.origin === 'manual')
            continue;
        links.set(id, current === undefined ? { person, origin: row.origin } : null);
    }
    return links;
}
export function counts(db, agentId, month, throughDate) {
    const { completed, open, used } = operatorTaskCounts(db, agentId, month, undefined, {
        throughDate,
    });
    return { completed, open, used };
}
function operatorBudget(db, agentId, recordDate) {
    if (!agentId)
        throw new Error('invalid quota subject');
    const month = bakuMonth(clockMs(recordDate));
    const snapshot = tableExists(db, 'qa_roster_snapshots') ? readRosterSnapshot(db, month) : null;
    const aliases = profileLinkMap(db);
    const link = rosterLinks(db, snapshot, aliases).get(aliases.get(agentId) ?? agentId);
    const target = link === null ? 0 : monthlyEvaluationTarget(month, link?.person.leaveDates);
    const { used } = counts(db, agentId, month);
    return {
        month,
        target,
        used,
        remaining: Math.max(0, target - used),
        mixed: link?.person.channel === 'mixed',
    };
}
/** Shared regular-task cap in the contact's Baku month, including manual reservations. */
export function operatorMonthlyCapacity(db, agentId, recordDate) {
    const { month, target, used, remaining } = operatorBudget(db, agentId, recordDate);
    return { month, target, used, remaining };
}
/** Both channels draw from the same operator budget; no mandatory 10+10 split. */
export function operatorChannelCapacity(db, agentId, recordDate, channel) {
    if (!['chat', 'call'].includes(channel))
        throw new Error('invalid quota subject');
    const { month, mixed, remaining } = operatorBudget(db, agentId, recordDate);
    const used = monthlyAssignedTaskCounts(db, agentId, month, channel).total;
    return { mixed, used, remaining };
}
function result(db, person, agentId, linkOrigin, month, nowMs, fresh, enabled, requestedChannel, reviewDate) {
    const reviewDay = reviewDate ? bakuReviewDay(reviewDate) : previousBakuDay(nowMs);
    const monthStart = bakuMonthBounds(month).start;
    const leave = month >= LEAVE_POLICY_START ? person.leaveDates : undefined;
    const target = monthlyEvaluationTarget(month, leave);
    let shifts = person.shifts;
    let carryFresh = true;
    const previous = readRosterSnapshot(db, bakuMonth(monthStart - 1));
    const previousPerson = previous?.people.find((entry) => entry.key === person.key);
    const carry = previousPerson?.shifts.filter((shift) => shiftEndMs(shift) > monthStart) ?? [];
    if (carry.length && !leave?.includes(month + '-01')) {
        shifts = [...carry, ...shifts];
        if (reviewDay.start === monthStart)
            carryFresh = rosterIsFresh(previous, nowMs);
    }
    const begunShifts = shifts.filter((shift) => shiftStartMs(shift) < reviewDay.end).length;
    const workedPreviousDay = !leave?.includes(reviewDay.date) &&
        shifts.some((shift) => shiftStartMs(shift) < reviewDay.end && shiftEndMs(shift) > reviewDay.start);
    const hasUnknownShift = person.invalidShiftDates.length > 0;
    const due = hasUnknownShift ? 0 : cumulativeShiftTarget(shifts, reviewDay.end - 1, target);
    const { completed, open, used, reviewDayUsed, usedThroughDay } = agentId
        ? operatorTaskCounts(db, agentId, month, reviewDay.date)
        : { completed: 0, open: 0, used: 0, reviewDayUsed: 0, usedThroughDay: 0 };
    const dailyLimit = shifts.length ? Math.ceil(target / shifts.length) : 0;
    const remaining = hasUnknownShift || !workedPreviousDay
        ? 0
        : Math.max(0, Math.min(target - used, due - usedThroughDay, dailyLimit - reviewDayUsed));
    let reason;
    if (!fresh || !carryFresh)
        reason = 'roster_stale';
    else if (!agentId)
        reason = 'unmapped';
    else if (hasUnknownShift)
        reason = 'unknown_shift';
    else if (requestedChannel && person.channel !== 'mixed' && person.channel !== requestedChannel)
        reason = 'channel_mismatch';
    else if (!shifts.length)
        reason = 'no_shifts';
    else if (used >= target)
        reason = 'target_reached';
    else if (!remaining)
        reason = 'not_due';
    else if (!enabled)
        reason = 'automation_disabled';
    else
        reason = 'ready';
    return {
        month,
        personKey: person.key,
        personName: person.name,
        sourceId: person.sourceId,
        agentId,
        linkOrigin,
        channel: person.channel,
        allowed: reason === 'ready',
        target,
        due,
        completed,
        open,
        remaining,
        totalShifts: shifts.length,
        begunShifts,
        invalidShiftDates: person.invalidShiftDates,
        reason,
        channelFallback: false,
    };
}
function emptyQuota(month, agentId, reason) {
    return {
        month,
        personKey: null,
        personName: null,
        sourceId: null,
        agentId,
        linkOrigin: null,
        channel: null,
        allowed: false,
        target: reason === 'unmapped' ? 0 : MONTHLY_EVALUATION_TARGET,
        due: 0,
        completed: 0,
        open: 0,
        remaining: 0,
        totalShifts: 0,
        begunShifts: 0,
        invalidShiftDates: [],
        reason,
    };
}
/** Recheck this inside the task-creation transaction, after any external recording work. */
export function quotaFor(db, agentId, now, channel, reviewDate) {
    if (!agentId || !['chat', 'call'].includes(channel))
        throw new Error('invalid quota subject');
    const nowMs = clockMs(now);
    const month = (reviewDate ? bakuReviewDay(reviewDate) : previousBakuDay(nowMs)).date.slice(0, 7);
    const snapshot = readRosterSnapshot(db, month);
    const aliases = profileLinkMap(db);
    const id = aliases.get(agentId) ?? agentId;
    const link = rosterLinks(db, snapshot, aliases).get(id);
    if (link === null)
        return emptyQuota(month, id, 'unmapped');
    const person = link?.person;
    if (!person) {
        // A person in the uploaded roster keeps that schedule; otherwise Telesales use weekdays.
        const fixed = telesalesPeople(db, month, nowMs).find((row) => (aliases.get(row.agentId) ?? row.agentId) === id);
        if (fixed)
            return {
                ...result(db, fixed.person, id, 'system', month, nowMs, fixed.fresh, getAutomationEnabled(db), channel, reviewDate),
                group: 'telesales',
            };
        return emptyQuota(month, id, snapshot ? 'not_in_roster' : 'roster_unavailable');
    }
    return result(db, person, id, link?.origin ?? null, month, nowMs, rosterIsFresh(snapshot, nowMs), getAutomationEnabled(db), channel, reviewDate);
}
/** Read-only preview includes unconfirmed people without exposing their schedule to reviewers. */
export function listRosterQuota(db, now, reviewDate) {
    const nowMs = clockMs(now);
    const month = (reviewDate ? bakuReviewDay(reviewDate) : previousBakuDay(nowMs)).date.slice(0, 7);
    const snapshot = readRosterSnapshot(db, month);
    const enabled = getAutomationEnabled(db);
    const aliases = profileLinkMap(db);
    const links = rosterLinks(db, snapshot, aliases);
    const byPerson = new Map();
    for (const [agentId, link] of links) {
        if (link)
            byPerson.set(link.person.key, { agentId, origin: link.origin });
    }
    const fresh = snapshot && rosterIsFresh(snapshot, nowMs);
    const rostered = (snapshot?.people ?? []).map((person) => {
        const link = byPerson.get(person.key);
        return result(db, person, link?.agentId ?? null, link?.origin ?? null, month, nowMs, Boolean(fresh), enabled, undefined, reviewDate);
    });
    const linked = new Set(links.keys());
    for (const row of telesalesPeople(db, month, nowMs)) {
        const id = aliases.get(row.agentId) ?? row.agentId;
        if (linked.has(id))
            continue;
        linked.add(id);
        rostered.push({
            ...result(db, row.person, id, 'system', month, nowMs, row.fresh, enabled, undefined, reviewDate),
            group: 'telesales',
        });
    }
    return rostered;
}
