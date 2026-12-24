import { z } from 'zod';
import { CSAT_COMMENT_LENGTH } from './csatFeedback.js';
const summary = z.object({
    tier: z.enum(['high', 'priority', 'standard', 'escalation']),
    reason: z.enum([
        'rude',
        'closed',
        'ignored',
        'scripted',
        'dismissed',
        'unclear',
        'unresolved',
        'slow',
        'escalation',
        'rating',
        'exclude',
    ]),
});
const feedback = z
    .object({
    comment: z.string().min(1).max(CSAT_COMMENT_LENGTH),
    highlights: z
        .array(z.object({ start: z.number().int().nonnegative(), end: z.number().int().positive() }))
        .max(32),
})
    .refine(({ comment, highlights }) => highlights.every(({ start, end }, i) => start >= (highlights[i - 1]?.end ?? 0) &&
    start < end &&
    end <= comment.length &&
    !/[\uDC00-\uDFFF]/u.test(comment.charAt(start)) &&
    !/[\uDC00-\uDFFF]/u.test(comment.charAt(end))));
function safeJson(schema, value) {
    if (typeof value !== 'string' || value.length > 14000)
        return;
    try {
        return schema.safeParse(JSON.parse(value)).data;
    }
    catch {
        return;
    }
}
function csatSample(db, channel, taskAlias, withRating) {
    const columns = db.pragma('table_info(qa_sample_log)');
    const required = ['channel', 'task_id', 'kind'];
    if (withRating)
        required.push('rating');
    if (!required.every((field) => columns.some(({ name }) => name === field)))
        return null;
    return `sample.channel='${channel}' AND sample.task_id=${taskAlias}.id AND sample.kind='csat'`;
}
/** Join on task, channel and request. Never select a comment for a list or admin query. */
function signalColumns(db, sample, detail = false) {
    if (!db.pragma('table_info(qa_csat_selections)').length)
        return '';
    const join = `FROM qa_sample_log sample JOIN qa_csat_selections picked
    ON picked.channel=sample.channel AND picked.task_id=sample.task_id
    AND picked.request_id=sample.request_id WHERE ${sample}`;
    const marker = `,(SELECT json_object('tier',picked.tier,'reason',picked.reason) ${join}) AS csat_signal`;
    return detail
        ? marker +
            `,(SELECT json_object('comment',picked.comment,'highlights',json(picked.highlights))
    ${join} AND tasks.status<>'cancelled' AND picked.comment<>'') AS csat_feedback`
        : marker;
}
/** Admin views expose the category only, never the score or customer text. */
export function adminCsatSql(db, channel, taskAlias = 'tasks') {
    const sample = csatSample(db, channel, taskAlias, false);
    return sample
        ? `EXISTS (SELECT 1 FROM qa_sample_log sample WHERE ${sample}) AS selected_by_csat` +
            signalColumns(db, sample)
        : '0 AS selected_by_csat';
}
export function adminCsatFields(value, signal) {
    if (value !== 1)
        return {};
    const data = safeJson(summary, signal);
    return { selected_by_csat: true, ...(data && { csat_signal: data }) };
}
export function reviewerCsatSql(db, channel, detail = false) {
    const sample = csatSample(db, channel, 'tasks', true);
    return sample
        ? `(SELECT sample.rating FROM qa_sample_log sample WHERE ${sample} AND sample.rating IN (1,2,3)) AS csat_rating` +
            signalColumns(db, sample, detail)
        : 'NULL AS csat_rating';
}
export function reviewerCsatFields(value, signal, comment) {
    if (value !== 1 && value !== 2 && value !== 3)
        return {};
    const data = safeJson(summary, signal);
    const detail = data && safeJson(feedback, comment);
    return {
        csat_rating: value,
        ...(data && { csat_signal: data }),
        ...(detail && { csat_feedback: detail }),
    };
}
