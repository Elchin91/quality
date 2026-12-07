export function emptyReviewerOutcomes() {
    return {
        scored: 0,
        meanScore: null,
        appealed: 0,
        adjusted: 0,
        upheld: 0,
        leadRejected: 0,
        pendingAppeals: 0,
    };
}
// Verify the original author, operator, channel and contact before accepting a task publication.
function linked(channel) {
    const chat = channel === 'chat';
    const completedMs = chat
        ? 't.completed_at'
        : "ROUND(unixepoch(t.completed_at_utc,'subsec')*1000)";
    return `
    (e.type='${channel}' AND EXISTS (
      SELECT 1 FROM ${channel}_qa_tasks t
      WHERE t.evaluation_id=e.id AND t.status='completed' AND t.reviewer_user_id=e.evaluator_id
        AND ${completedMs}<@endMs
        AND t.agent_id IS e.agent_id AND e.source_ref='${channel}-qa:' || t.${chat ? 'interaction_id' : 'source_record_id'}
    ))`;
}
// Direct scorecards may have no source reference. Sheet imports use a source date in created_at.
const publications = `SELECT e.id, e.evaluator_id, e.score, e.created_at
  FROM evaluations e JOIN users u ON u.id=e.evaluator_id AND u.role='reviewer'
  WHERE e.status='completed' AND e.created_at>=@startMs AND e.created_at<@endMs
    AND (@channel='all' OR e.type=@channel)
    AND (
      (COALESCE(e.source_ref,'') NOT GLOB 'm10:*'
        AND COALESCE(e.source_ref,'') NOT GLOB 'chat-qa:*'
        AND COALESCE(e.source_ref,'') NOT GLOB 'call-qa:*' AND
        NOT EXISTS (SELECT 1 FROM chat_qa_tasks t WHERE t.evaluation_id=e.id) AND
        NOT EXISTS (SELECT 1 FROM call_qa_tasks t WHERE t.evaluation_id=e.id))
      OR ${linked('chat')} OR ${linked('call')}
    )`;
export function readReviewerDailyPublications(db, range) {
    return db
        .prepare(`WITH publications AS (${publications})
       SELECT date(created_at / 1000.0, 'unixepoch', '+4 hours') AS date,
         evaluator_id AS reviewerId, COUNT(*) AS count
       FROM publications GROUP BY date, evaluator_id ORDER BY date, evaluator_id`)
        .all(range);
}
export function readReviewerDayPublications(db, range) {
    const rows = db
        .prepare(`WITH publications AS (${publications})
    SELECT evaluator_id AS reviewerId, COUNT(*) AS count, MIN(created_at) AS firstMs, MAX(created_at) AS lastMs
    FROM publications GROUP BY evaluator_id`)
        .all(range);
    return new Map(rows.map(({ reviewerId, ...day }) => [reviewerId, day]));
}
/** Native publications, grouped by their original author. */
export function readReviewerOutcomes(db, range) {
    const rows = db
        .prepare(`WITH publications AS (${publications}), outcomes AS (
        SELECT p.evaluator_id, p.score, a.id AS appeal_id,
          CASE WHEN a.resolved_at>=a.created_at AND a.resolved_at<@endMs THEN a.status END AS decision
        FROM publications p LEFT JOIN appeals a ON a.evaluation_id=p.id
          AND (a.original_evaluator_user_id IS NULL OR a.original_evaluator_user_id=p.evaluator_id)
          AND a.created_at>=p.created_at AND a.created_at<@endMs
      )
      SELECT evaluator_id AS reviewerId, COUNT(*) AS scored, AVG(score) AS meanScore,
        COUNT(appeal_id) AS appealed,
        COUNT(CASE WHEN decision='adjusted' THEN 1 END) AS adjusted,
        COUNT(CASE WHEN decision='upheld' THEN 1 END) AS upheld,
        COUNT(CASE WHEN decision='lead_rejected' THEN 1 END) AS leadRejected
      FROM outcomes GROUP BY evaluator_id`)
        .all(range);
    return new Map(rows.map(({ reviewerId, ...result }) => [
        reviewerId,
        {
            ...result,
            pendingAppeals: result.appealed - result.adjusted - result.upheld - result.leadRejected,
        },
    ]));
}
