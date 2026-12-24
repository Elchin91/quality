import { hasQaColumn } from '../qaPurpose.js';
import { readRosterSnapshot, rosterIsFresh } from './repository.js';
import { bakuReviewDay } from './reviewWindow.js';
import { bakuMonth, bakuMonthBounds, shiftEndMs, shiftStartMs } from './types.js';
import { relatedAgentIds } from '../users/profileLinks.js';
export function createSampleSchema(db) {
    db.exec(`
    CREATE TABLE IF NOT EXISTS qa_december_recovery(
      agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE RESTRICT,
      person_key TEXT NOT NULL UNIQUE, through_date TEXT NOT NULL, first_morning TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS qa_recovery_days(
      agent_id TEXT NOT NULL REFERENCES qa_december_recovery(agent_id),
      review_date TEXT NOT NULL, planned INTEGER NOT NULL CHECK(planned BETWEEN 0 AND 20),
      PRIMARY KEY(agent_id,review_date)
    );
    CREATE TABLE IF NOT EXISTS qa_sample_log(
      channel TEXT NOT NULL CHECK(channel IN ('chat','call')),
      task_id TEXT NOT NULL, agent_id TEXT NOT NULL,
      contact_date TEXT NOT NULL, review_date TEXT NOT NULL, created_at INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('csat','recovery','fill')),
      request_id TEXT, rating INTEGER, PRIMARY KEY(channel,task_id),
      CHECK((kind='csat' AND request_id IS NOT NULL AND rating IS NOT NULL AND rating IN (1,2,3))
         OR (kind<>'csat' AND request_id IS NULL AND rating IS NULL))
    );
    CREATE INDEX IF NOT EXISTS qa_sample_subject ON qa_sample_log(agent_id,contact_date,kind);
    CREATE INDEX IF NOT EXISTS qa_sample_request ON qa_sample_log(request_id) WHERE request_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS qa_csat_selections(
      channel TEXT NOT NULL, task_id TEXT NOT NULL, request_id TEXT NOT NULL,
      version INTEGER NOT NULL, tier TEXT NOT NULL CHECK(tier IN ('high','priority','standard','escalation')),
      reason TEXT NOT NULL, slot TEXT NOT NULL CHECK(slot IN ('high','priority','standard')),
      comment TEXT NOT NULL CHECK(length(comment)<=1500),
      highlights TEXT NOT NULL CHECK(json_valid(highlights)),
      PRIMARY KEY(channel,task_id),
      FOREIGN KEY(channel,task_id) REFERENCES qa_sample_log(channel,task_id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS qa_sample_passes(
      review_date TEXT NOT NULL, channel TEXT NOT NULL, kind TEXT NOT NULL,
      completed_at INTEGER NOT NULL,
      PRIMARY KEY(review_date,channel,kind)
    );
    CREATE TABLE IF NOT EXISTS qa_sample_rejections(
      review_date TEXT NOT NULL, channel TEXT NOT NULL, kind TEXT NOT NULL,
      source_id TEXT NOT NULL, reason TEXT NOT NULL,
      PRIMARY KEY(review_date,channel,kind,source_id)
    );
    CREATE TABLE IF NOT EXISTS qa_sample_checks(
      review_date TEXT NOT NULL, channel TEXT NOT NULL, agent_id TEXT NOT NULL,
      kind TEXT NOT NULL, candidates INTEGER NOT NULL, excluded INTEGER NOT NULL,
      pending INTEGER NOT NULL, reason TEXT, updated_at INTEGER NOT NULL,
      PRIMARY KEY(review_date,channel,agent_id,kind)
    );
  `);
}
export function activeSamples(db, agentId, month) {
    const result = [];
    if (!hasQaColumn(db, 'qa_sample_log', 'kind'))
        return result;
    const selections = hasQaColumn(db, 'qa_csat_selections', 'slot');
    const detail = selections
        ? 'LEFT JOIN qa_csat_selections s ON s.channel=l.channel AND s.task_id=l.task_id AND s.request_id=l.request_id'
        : '';
    const ids = relatedAgentIds(db, agentId);
    for (const channel of ['chat', 'call']) {
        const table = channel + '_qa_tasks';
        if (!hasQaColumn(db, table, 'id'))
            continue;
        const rows = db
            .prepare(`SELECT l.kind,l.contact_date,l.review_date,l.request_id,${selections ? 's.slot' : 'NULL AS slot'} FROM qa_sample_log l
      JOIN ${table} t ON t.id=l.task_id AND t.status<>'cancelled'
      ${detail}
      WHERE l.channel=? AND l.agent_id IN (${ids.map(() => '?').join(',')})
        AND l.contact_date BETWEEN ? AND ?`)
            .all(channel, ...ids, month + '-01', month + '-31');
        result.push(...rows);
    }
    return result;
}
export function sampleCounts(db, agentId, month) {
    const counts = { csat: 0, recovery: 0, fill: 0 };
    for (const row of activeSamples(db, agentId, month))
        counts[row.kind]++;
    return counts;
}
/** Include the prior month's overnight tail only with a reliable previous roster.
 * A vacation cell overrides a shift crossing midnight. */
export function workDates(db, q, until, now) {
    const dates = new Set();
    const snapshot = readRosterSnapshot(db, q.month);
    const person = snapshot?.people.find((p) => p.key === q.personKey);
    if (!snapshot ||
        !person ||
        !rosterIsFresh(snapshot, now) ||
        person.invalidShiftDates.length ||
        until.slice(0, 7) !== q.month ||
        q.group ||
        !q.agentId)
        return dates;
    const start = bakuMonthBounds(q.month).start;
    const prev = readRosterSnapshot(db, bakuMonth(start - 1));
    const shifts = [...person.shifts];
    if (prev && rosterIsFresh(prev, now)) {
        const carry = prev.people.find((p) => p.key === person.key);
        if (carry)
            shifts.push(...carry.shifts.filter((s) => shiftEndMs(s) > start));
    }
    const end = bakuReviewDay(until).end;
    for (const shift of shifts) {
        const from = Math.max(start, shiftStartMs(shift));
        const to = Math.min(end, shiftEndMs(shift));
        for (let ms = from; ms < to;) {
            const date = new Date(ms + 14400000).toISOString().slice(0, 10);
            if (!person.leaveDates?.includes(date))
                dates.add(date);
            ms = bakuReviewDay(date).end;
        }
    }
    return dates;
}
