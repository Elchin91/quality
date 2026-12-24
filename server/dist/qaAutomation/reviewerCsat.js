function csatSample(db, channel, taskAlias, withRating) {
    const columns = db.pragma('table_info(qa_sample_log)');
    const required = ['channel', 'task_id', 'kind'];
    if (withRating)
        required.push('rating');
    if (!required.every((field) => columns.some(({ name }) => name === field)))
        return null;
    return `FROM qa_sample_log sample
    WHERE sample.channel='${channel}' AND sample.task_id=${taskAlias}.id AND sample.kind='csat'`;
}
/** Admin views expose selection only, even when the request has a recorded score. */
export function adminCsatSql(db, channel, taskAlias = 'tasks') {
    const sample = csatSample(db, channel, taskAlias, false);
    return sample ? `EXISTS (SELECT 1 ${sample}) AS selected_by_csat` : '0 AS selected_by_csat';
}
export function adminCsatFields(value) {
    return value === 1 ? { selected_by_csat: true } : {};
}
/** Project only the score for this task. The assignment reason may contain private free text. */
export function reviewerCsatSql(db, channel) {
    const sample = csatSample(db, channel, 'tasks', true);
    return sample
        ? `(SELECT sample.rating ${sample} AND sample.rating IN (1,2,3)) AS csat_rating`
        : 'NULL AS csat_rating';
}
export function reviewerCsatFields(value) {
    return value === 1 || value === 2 || value === 3 ? { csat_rating: value } : {};
}
