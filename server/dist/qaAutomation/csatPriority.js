import { randomInt } from 'node:crypto';
import { z } from 'zod';
import { compileCsatTriggers, readCsatTriggers } from './csatTriggers.js';
import { activeSamples } from './sampleQueries.js';
export const roundSchema = z.enum(['high', 'priority', 'standard', 'spare']);
const matchers = new WeakMap();
// Check the revision inside every writer transaction. Retain only compiled
// admin rules in process memory, never the customers' comments.
function currentMatcher(db) {
    const cached = matchers.get(db);
    if (cached &&
        db.prepare('SELECT version FROM qa_csat_triggers WHERE id=1').pluck().get() === cached.version)
        return cached;
    const { version, rules } = readCsatTriggers(db);
    const matcher = { version, match: compileCsatTriggers(rules) };
    matchers.set(db, matcher);
    return matcher;
}
function slotFor(tier) {
    return tier === 'escalation' ? 'high' : tier;
}
/** Largest remainders for 50/25/25. Use the individual CSAT quota after leave. */
export function csatShares(n) {
    if (!Number.isInteger(n) || n < 0 || n > 8)
        throw new RangeError('invalid CSAT target');
    const high = 2 * Math.floor(n / 4) + [0, 1, 1, 1][n % 4];
    const priority = Math.floor(n / 4) + Number(n % 4 >= 2);
    return { high, priority, standard: n - high - priority };
}
/** Keep higher-priority places open for later shifts while the ordinary
 * quota can cover today's work. At launch or on the last shift, roll
 * unused places down through the tiers. Both channels share these counts. */
export function roundCapacity(db, agentId, month, target, round, futurePlaces) {
    const shares = csatShares(target);
    const sampled = activeSamples(db, agentId, month).filter((r) => r.kind === 'csat');
    const high = sampled.filter((r) => r.slot === 'high').length;
    const priority = sampled.filter((r) => r.slot === 'priority').length;
    const standard = Math.max(0, shares.standard - (sampled.length - high - priority));
    const required = Math.max(0, target - sampled.length - futurePlaces);
    const available = Math.max(0, shares.high + shares.priority - high - priority);
    if (round === 'high')
        return Math.max(0, Math.min(shares.high - high, available));
    if (round === 'priority')
        return Math.min(available, Math.max(0, shares.priority - priority, required - standard));
    if (round === 'standard')
        return Math.max(standard, required);
    return required;
}
export function priorityPlan(db, month) {
    const index = new Map();
    const feedback = db
        .prepare(`SELECT r.request_id,f.comment,f.reasons
    FROM qa_csat_ratings r JOIN qa_csat_feedback f USING(request_id)
    WHERE r.survey_date>=?`)
        .all(month + '-01');
    if (feedback.length) {
        const { match } = currentMatcher(db);
        for (const row of feedback) {
            if (!row.comment && !row.reasons)
                continue;
            const slot = slotFor(match(row.comment, row.reasons).tier);
            if (slot !== 'standard')
                index.set(row.request_id, slot);
        }
    }
    const rounds = [];
    for (const slot of ['high', 'priority']) {
        if ([...index.values()].includes(slot))
            rounds.push(slot);
    }
    if (rounds.length)
        rounds.push('standard', 'spare');
    else if (feedback.length)
        rounds.push('standard');
    return { index, rounds };
}
export function forRound(index, round, requestId) {
    const slot = index.get(requestId) ?? 'standard';
    return round === 'spare' ? slot !== 'standard' : slot === round;
}
// Randomize within each tier. The existing date balancer then spreads the draw
// over different shifts instead of always selecting the first returned chat.
export function shuffleRated(rows) {
    for (let i = rows.length - 1; i > 0; i--) {
        const j = randomInt(i + 1);
        [rows[i], rows[j]] = [rows[j], rows[i]];
    }
}
function classify(db, requestId) {
    const row = db
        .prepare('SELECT comment,reasons FROM qa_csat_feedback WHERE request_id=?')
        .get(requestId);
    if (!row)
        return;
    const { version, match } = currentMatcher(db);
    const signal = match(row.comment, row.reasons);
    return { version, comment: row.comment, ...signal };
}
/** Recheck within the assignment transaction after any external recording or chat fetch. */
export function eligibleRound(db, requestId, round) {
    const slot = slotFor(classify(db, requestId)?.tier ?? 'standard');
    return round === 'spare' ? slot !== 'standard' : slot === round;
}
export function recordSelection(db, channel, taskId, requestId, round) {
    if (!db.inTransaction)
        throw new Error('selection must accompany task');
    const signal = classify(db, requestId);
    if (!signal)
        return;
    const slot = round === 'spare' ? 'standard' : slotFor(signal.tier);
    db.prepare(`INSERT INTO qa_csat_selections
    (channel,task_id,request_id,version,tier,reason,slot,comment,highlights)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(channel, taskId, requestId, signal.version, signal.tier, signal.reason, slot, signal.comment, JSON.stringify(signal.highlights));
}
/** A prior rollout could have already issued the exact CSAT task. Attach its
 * explanation once, without changing ownership, assignment or completion. */
export function attachExistingSelections(db) {
    return db
        .transaction(() => {
        let total = 0;
        for (const channel of ['call', 'chat']) {
            const missing = db
                .prepare(`SELECT l.task_id,l.request_id FROM qa_sample_log l
        JOIN ${channel}_qa_tasks t ON t.id=l.task_id AND t.status<>'cancelled'
        JOIN qa_csat_ratings r ON r.request_id=l.request_id AND r.channel=l.channel AND r.rating=l.rating
        JOIN qa_csat_feedback f ON f.request_id=l.request_id
        WHERE l.channel=? AND l.kind='csat'
          AND NOT EXISTS (SELECT 1 FROM qa_csat_selections s WHERE s.channel=l.channel AND s.task_id=l.task_id)`)
                .all(channel);
            for (const { task_id, request_id } of missing)
                recordSelection(db, channel, task_id, request_id);
            total += missing.length;
        }
        return total;
    })
        .immediate();
}
