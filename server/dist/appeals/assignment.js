import { randomInt } from 'node:crypto';
import { AppealError } from './types.js';
export function normalizeAlias(label) {
    const normalized = label?.normalize('NFKC').trim().toLocaleLowerCase('az');
    return normalized || null;
}
export function cryptoRandomIndex(length) {
    return randomInt(length);
}
export function eligibleReviewers(db, options, currentReviewerId) {
    const alias = normalizeAlias(options.originalReviewerLabel);
    const mappedOriginal = alias
        ? db.prepare('SELECT user_id FROM reviewer_aliases WHERE normalized_label = ?').get(alias)?.user_id
        : undefined;
    if (!mappedOriginal) {
        if (!options.originalEvaluatorUserId)
            return [];
        // Historical imports can record the importing admin as evaluator. Only a mapped
        // signature identifies whose evaluation must be excluded for these records.
        if (options.evaluationId &&
            db
                .prepare("SELECT 1 FROM users WHERE id=? AND role='admin'")
                .get(options.originalEvaluatorUserId) &&
            db
                .prepare("SELECT 1 FROM evaluations WHERE id=? AND source_ref LIKE 'm10:%'")
                .get(options.evaluationId))
            return [];
    }
    const excluded = new Set([options.originalEvaluatorUserId, mappedOriginal, currentReviewerId]);
    return db
        .prepare(`SELECT id,name FROM users
      WHERE role='reviewer' AND active=1 AND must_change_password=0
      ORDER BY id`)
        .all().filter(({ id }) => !excluded.has(id));
}
export function selectEligibleReviewer(db, options) {
    const candidates = eligibleReviewers(db, options);
    if (!candidates.length)
        return null;
    const index = (options.randomIndex ?? cryptoRandomIndex)(candidates.length);
    if (!Number.isInteger(index) || index < 0 || index >= candidates.length)
        throw new RangeError('random index out of range');
    return candidates[index].id;
}
export function reassignmentOptions(db, appeal) {
    if (appeal.status !== 'pending_assignment' && appeal.status !== 'pending_review')
        return [];
    return eligibleReviewers(db, {
        originalEvaluatorUserId: appeal.original_evaluator_user_id,
        originalReviewerLabel: appeal.original_reviewer_label,
        evaluationId: appeal.evaluation_id,
    }, appeal.assigned_reviewer_id);
}
export function reassignmentTarget(db, appeal, selection, randomIndex) {
    if (appeal.status !== 'pending_assignment' && appeal.status !== 'pending_review') {
        throw new AppealError('appeal_state_conflict', 409);
    }
    if (selection) {
        if (selection.expected_assigned_reviewer_id !== appeal.assigned_reviewer_id) {
            throw new AppealError('appeal_state_conflict', 409);
        }
        if (!reassignmentOptions(db, appeal).some(({ id }) => id === selection.reviewer_id)) {
            throw new AppealError('reviewer_unavailable', 409);
        }
        return selection.reviewer_id;
    }
    // Existing clients retry automatic routing for unassigned work or an unavailable assignee.
    if (appeal.status === 'pending_review' &&
        (!appeal.assigned_reviewer_id ||
            db
                .prepare("SELECT 1 FROM users WHERE id=? AND role='reviewer' AND active=1 AND must_change_password=0")
                .get(appeal.assigned_reviewer_id)))
        throw new AppealError('appeal_state_conflict', 409);
    return selectEligibleReviewer(db, {
        originalEvaluatorUserId: appeal.original_evaluator_user_id,
        originalReviewerLabel: appeal.original_reviewer_label,
        evaluationId: appeal.evaluation_id,
        randomIndex,
    });
}
