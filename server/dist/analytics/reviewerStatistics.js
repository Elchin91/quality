import { z } from 'zod';
import { bakuReviewDay } from '../qaAutomation/reviewWindow.js';
import { bakuDate } from './filters.js';
import { emptyReviewerOutcomes, readReviewerDailyPublications, readReviewerDayPublications, readReviewerOutcomes, } from './reviewerOutcomes.js';
import { emptyReviewerWork, readReviewerWork } from './reviewerWork.js';
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const querySchema = z
    .object({
    from: date,
    to: date,
    day: date,
    channel: z.enum(['all', 'chat', 'call']).default('all'),
})
    .strict();
export function reviewerStatisticsWindow(query, nowMs) {
    const parsed = querySchema.safeParse(query);
    if (!parsed.success)
        return null;
    const { from, to, day, channel } = parsed.data;
    if (from > day || day > to || to > bakuDate(nowMs))
        return null;
    try {
        const startMs = bakuReviewDay(from).start;
        const endMs = Math.min(bakuReviewDay(to).end, nowMs + 1);
        const selectedDay = bakuReviewDay(day);
        return {
            from,
            to,
            day,
            channel,
            startMs,
            endMs,
            dayStartMs: selectedDay.start,
            dayEndMs: Math.min(selectedDay.end, endMs),
        };
    }
    catch (error) {
        if (error instanceof RangeError)
            return null;
        throw error;
    }
}
export function buildReviewerStatistics(db, period, asOfMs) {
    return db
        .transaction(() => {
        const reviewers = db
            .prepare("SELECT id, name, active, last_login_at FROM users WHERE role='reviewer' ORDER BY name COLLATE NOCASE, id")
            .all();
        const work = readReviewerWork(db, period);
        const outcomes = readReviewerOutcomes(db, period);
        const publications = readReviewerDayPublications(db, {
            startMs: period.dayStartMs,
            endMs: period.dayEndMs,
            channel: period.channel,
        });
        return {
            from: period.from,
            to: period.to,
            day: period.day,
            channel: period.channel,
            asOfMs,
            dailyPublications: readReviewerDailyPublications(db, period),
            rows: reviewers.map((person) => {
                const { lastStartMs, ...tasks } = work.get(person.id) ?? emptyReviewerWork();
                const day = publications.get(person.id);
                const first = [tasks.firstStartMs, day?.firstMs].filter((time) => time != null);
                const last = [lastStartMs, day?.lastMs].filter((time) => time != null);
                return {
                    userId: person.id,
                    name: person.name,
                    active: Boolean(person.active),
                    lastLoginMs: person.last_login_at,
                    work: {
                        ...tasks,
                        dayPublications: day?.count ?? 0,
                        lastPublicationMs: day?.lastMs ?? null,
                        firstActionMs: first.length ? Math.min(...first) : null,
                        lastActionMs: last.length ? Math.max(...last) : null,
                    },
                    quality: outcomes.get(person.id) ?? emptyReviewerOutcomes(),
                };
            }),
        };
    })
        .deferred();
}
