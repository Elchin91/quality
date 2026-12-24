import { bakuReviewDay } from './reviewWindow.js';
import { bakuMonthBounds } from './types.js';
// The 24 December delivery covers completed contacts through the 23rd in Baku.
export const FIRST_CSAT_REVIEW = '2026-12-23';
export const RECOVERY_MONTH = '2026-12';
/** The two channels spend one budget. A late score can fill an unused place
 * from an earlier shift until the final delivery for the contact month. */
export function sampleBudget(input) {
    const { reviewDate, target, due, used, rated } = input;
    const month = reviewDate.slice(0, 7);
    const eligible = reviewDate >= FIRST_CSAT_REVIEW && !input.group;
    const closing = eligible && bakuReviewDay(reviewDate).end === bakuMonthBounds(month).end;
    const csatTarget = eligible ? Math.round(target * 0.4) : 0;
    const room = Math.max(0, Math.min(due, target) - used);
    return {
        csatTarget,
        csat: Math.max(0, Math.min(room, csatTarget - rated)),
        ordinary: Math.max(0, Math.min(room, target - csatTarget - (used - rated))),
        // Recompute after CSAT and the regular daily pass, including manual changes.
        fill: closing ? room : 0,
    };
}
/** Matrix indexed by delivery day, then by operator. Both individual and
 * combined daily totals differ by at most one. Recompute from unissued work. */
export function spreadRecovery(missing, days) {
    if (!Number.isInteger(days) ||
        days < 0 ||
        days > 31 ||
        missing.some((n) => !Number.isSafeInteger(n) || n < 0))
        throw new RangeError('invalid recovery plan');
    if (!days)
        return [];
    const base = missing.map((n) => Math.floor(n / days));
    const extras = missing.map((n) => n % days);
    const total = extras.reduce((a, b) => a + b, 0);
    return Array.from({ length: days }, (_, i) => {
        const amounts = [...base];
        const n = Math.ceil((total * (i + 1)) / days) - Math.ceil((total * i) / days);
        const order = extras.map((_, idx) => idx).sort((a, b) => extras[b] - extras[a] || a - b);
        for (const index of order.slice(0, n)) {
            extras[index]--;
            amounts[index]++;
        }
        return amounts;
    });
}
/** Round robin across dates with the fewest already assigned contacts. */
export function balanceDates(available, used, max) {
    const pool = [...available].map(([date, items]) => ({
        date,
        items,
        count: used.get(date) ?? 0,
        index: 0,
    }));
    const result = [];
    while (result.length < max) {
        const next = pool
            .filter((x) => x.index < x.items.length)
            .sort((a, b) => a.count - b.count || a.date.localeCompare(b.date))[0];
        if (!next)
            break;
        result.push(next.items[next.index++]);
        next.count++;
    }
    return result;
}
