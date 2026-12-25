import { contactDateSql } from './contactPeriod.js';
import { canonicalAgentSql } from './users/profileLinks.js';
export function businessDateSql(alias = 'e') {
    return contactDateSql(alias);
}
export function effectiveScoreSql(alias = 'e', revisionAlias = 'er') {
    return `COALESCE(${revisionAlias}.new_score, ${alias}.score)`;
}
export function effectiveCriteriaSql(alias = 'e', revisionAlias = 'er') {
    return `COALESCE(${revisionAlias}.new_criteria_json, ${alias}.criteria_json)`;
}
export function effectiveEvaluationProjection(alias = 'e', revisionAlias = 'er', appealAlias = 'ap') {
    return {
        select: `${alias}.*,
      CASE WHEN ${revisionAlias}.id IS NULL THEN NULL ELSE ${alias}.score END AS original_score,
      CASE WHEN ${revisionAlias}.id IS NULL THEN NULL ELSE ${alias}.criteria_json END AS original_criteria_json,
      ${effectiveScoreSql(alias, revisionAlias)} AS score,
      ${effectiveCriteriaSql(alias, revisionAlias)} AS criteria_json,
      ${appealAlias}.id AS appeal_id,
      ${appealAlias}.status AS appeal_status,
      CASE WHEN ${revisionAlias}.id IS NULL THEN 0 ELSE 1 END AS has_revision`,
        joins: `LEFT JOIN appeals ${appealAlias} ON ${appealAlias}.evaluation_id = ${alias}.id
      LEFT JOIN evaluation_revisions ${revisionAlias} ON ${revisionAlias}.evaluation_id = ${alias}.id`,
    };
}
function addRepeatedFilter(conditions, args, expression, values) {
    if (!values?.length)
        return;
    conditions.push(`${expression} IN (${values.map(() => '?').join(', ')})`);
    args.push(...values);
}
/** Match the normalized values exposed by analytics filter options and breakdowns. */
export function metadataDimensionSql(key, alias = 'e', teamDirectory) {
    const metadata = `CASE WHEN json_valid(${alias}.source_metadata_json) THEN ${alias}.source_metadata_json ELSE '{}' END`;
    const value = `json_extract(${metadata}, '$.${key}')`;
    const whitespace = 'char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)';
    const label = `CASE WHEN typeof(${value})='text' THEN NULLIF(TRIM(${value}, ${whitespace}), '') END`;
    // Imports can hold a historical label. Live QA only records the operator,
    // so resolve missing labels through the same verified profile as Management.
    if (key === 'team_leader' &&
        teamDirectory &&
        teamDirectory
            .prepare("SELECT COUNT(*)=2 FROM sqlite_master WHERE type='table' AND name IN ('agent_team_memberships','users')")
            .pluck()
            .get()) {
        const agent = canonicalAgentSql(teamDirectory, `${alias}.agent_id`);
        return `COALESCE(${label}, (
      SELECT NULLIF(TRIM(lead.name, ${whitespace}), '')
        FROM agent_team_memberships membership
        JOIN users lead ON lead.id=membership.team_lead_user_id AND lead.role='team_lead'
       WHERE membership.agent_id=${agent}
    ), '__unknown__')`;
    }
    return `COALESCE(${label}, '__unknown__')`;
}
export function buildEffectiveEvaluationWhere(filters, alias = 'e', revisionAlias = 'er') {
    const conditions = [];
    const args = [];
    const date = businessDateSql(alias);
    const effectiveScore = effectiveScoreSql(alias, revisionAlias);
    if (filters.from) {
        conditions.push(`${date} >= ?`);
        args.push(filters.from);
    }
    if (filters.to) {
        conditions.push(`${date} <= ?`);
        args.push(filters.to);
    }
    addRepeatedFilter(conditions, args, `${alias}.agent_id`, filters.agentIds);
    addRepeatedFilter(conditions, args, metadataDimensionSql('team_leader', alias, filters.teamLeaders?.length ? filters.teamDirectory : undefined), filters.teamLeaders);
    addRepeatedFilter(conditions, args, filters.reviewerIdentity?.keySql(alias) ?? metadataDimensionSql('reviewer', alias), filters.reviewerIdentity && filters.reviewers
        ? filters.reviewerIdentity.filterKeys(filters.reviewers)
        : filters.reviewers);
    addRepeatedFilter(conditions, args, metadataDimensionSql('classifier', alias), filters.classifiers);
    if (filters.scoreMin !== undefined) {
        conditions.push(`${effectiveScore} >= ?`);
        args.push(filters.scoreMin);
    }
    if (filters.scoreMax !== undefined) {
        conditions.push(`${effectiveScore} <= ?`);
        args.push(filters.scoreMax);
    }
    return { sql: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '', args };
}
