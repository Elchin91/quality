/** Project only the score for this task. The assignment reason may contain private free text. */
export function reviewerCsatSql(db, channel) {
    const columns = db.pragma('table_info(qa_sample_log)');
    if (!columns.some(({ name }) => name === 'rating'))
        return 'NULL AS csat_rating';
    return `(SELECT sample.rating FROM qa_sample_log sample
    WHERE sample.channel='${channel}' AND sample.task_id=tasks.id AND sample.kind='csat'
      AND sample.rating IN (1,2,3)) AS csat_rating`;
}
export function reviewerCsatFields(value) {
    return value === 1 || value === 2 || value === 3 ? { csat_rating: value } : {};
}
