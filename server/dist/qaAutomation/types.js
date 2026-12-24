export const MONTHLY_EVALUATION_TARGET = 20;
export const LEAVE_POLICY_START = '2026-12';
export const MAX_SNAPSHOT_AGE_MS = 24 * 60 * 60 * 1_000;
/** An uploaded month schedule covers its month plus the next month's first-day carry-over. */
export const MAX_UPLOADED_SNAPSHOT_AGE_MS = 62 * 24 * 60 * 60 * 1_000;
/** Uploaded schedules use this placeholder sheet ID; real Google gids are never 0. */
export const UPLOADED_ROSTER_GID = '0';
/** Shared comparison key; never use a fuzzy match for automatic identity mapping. */
export function normalizeRosterName(name) {
    return name.trim().normalize('NFKC').replace(/\s+/g, ' ').toLocaleLowerCase('az');
}
export function bakuMonth(nowMs) {
    if (!Number.isSafeInteger(nowMs) || nowMs < 0)
        throw new RangeError('invalid clock');
    return new Date(nowMs + 4 * 60 * 60 * 1_000).toISOString().slice(0, 7);
}
export function bakuMonthBounds(month) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month))
        throw new Error('invalid roster month');
    const [year, monthNumber] = month.split('-').map(Number);
    return {
        start: Date.UTC(year, monthNumber - 1, 1) - 4 * 60 * 60 * 1_000,
        end: Date.UTC(year, monthNumber, 1) - 4 * 60 * 60 * 1_000,
    };
}
export function shiftStartMs(shift) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(shift.date);
    const time = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(shift.startsAt);
    if (!match || !time)
        throw new Error('invalid roster shift');
    const [, year, month, day] = match.map(Number);
    const dateMs = Date.UTC(year, month - 1, day);
    if (new Date(dateMs).toISOString().slice(0, 10) !== shift.date) {
        throw new Error('invalid roster shift date');
    }
    return dateMs + Number(time[1]) * 3_600_000 + Number(time[2]) * 60_000 - 4 * 3_600_000;
}
export function shiftEndMs(shift) {
    const start = shiftStartMs(shift);
    const time = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(shift.endsAt);
    if (!time)
        throw new Error('invalid roster shift end');
    const startMinutes = Number(shift.startsAt.slice(0, 2)) * 60 + Number(shift.startsAt.slice(3));
    const endMinutes = Number(time[1]) * 60 + Number(time[2]);
    const durationMinutes = (endMinutes - startMinutes + 1_440) % 1_440;
    if (!durationMinutes)
        throw new Error('invalid zero-length roster shift');
    return start + durationMinutes * 60_000;
}
export function monthlyEvaluationTarget(month, leaveDates = []) {
    const { start, end } = bakuMonthBounds(month);
    if (month < LEAVE_POLICY_START || !leaveDates.length)
        return MONTHLY_EVALUATION_TARGET;
    const days = (end - start) / 86_400_000;
    const leave = new Set(leaveDates);
    for (const date of leave) {
        if (!date.startsWith(month + '-') ||
            !/^\d{4}-\d\d-\d\d$/.test(date) ||
            Number(date.slice(-2)) < 1 ||
            Number(date.slice(-2)) > days)
            throw new RangeError('invalid roster leave date');
    }
    return 2 * leave.size > days
        ? Math.round((MONTHLY_EVALUATION_TARGET * (days - leave.size)) / days)
        : MONTHLY_EVALUATION_TARGET;
}
export function cumulativeShiftTarget(shifts, nowMs, target = MONTHLY_EVALUATION_TARGET) {
    if (!shifts.length)
        return 0;
    if (!Number.isSafeInteger(nowMs) || nowMs < 0)
        throw new RangeError('invalid clock');
    if (!Number.isInteger(target) || target < 0 || target > MONTHLY_EVALUATION_TARGET)
        throw new RangeError('invalid monthly target');
    const begun = shifts.filter((shift) => shiftStartMs(shift) <= nowMs).length;
    return Math.ceil((target * begun) / shifts.length);
}
