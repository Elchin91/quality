import { canonicalAgentSql, expandAgentIds, profileLinkMap } from '../users/profileLinks.js';
import { reviewerIdentity } from './reviewerIdentity.js';
import { criteriaKeysFor, isQaV2Kind } from '../prompts/scorecardRegistry.js';
import { buildEffectiveEvaluationWhere, businessDateSql, effectiveCriteriaSql, effectiveScoreSql, metadataDimensionSql, } from '../effectiveEvaluations.js';
import { periodKey } from './filters.js';
import { andWhere, hasCriticalViolation, SCORECARD_KIND_ORDER, scorecardFilterSql, scorecardKindSql, toScorecardKind, } from './scorecardFilter.js';
const UNKNOWN = '__unknown__';
const round = (value) => +value.toFixed(2);
const average = (rows) => rows.length ? round(rows.reduce((sum, row) => sum + row.score, 0) / rows.length) : null;
function metadata(row) {
    try {
        const value = JSON.parse(row.source_metadata_json);
        return value && typeof value === 'object' ? value : {};
    }
    catch {
        return {};
    }
}
function dimension(row, key) {
    const value = metadata(row)[key];
    return typeof value === 'string' && value.trim() ? value.trim() : UNKNOWN;
}
function loadRows(database, filters, identity, previous = false) {
    let from = filters.from;
    let to = filters.to;
    if (previous && filters.fromMs !== undefined && filters.toExclusiveMs !== undefined) {
        const duration = filters.toExclusiveMs - filters.fromMs;
        from = new Date(filters.fromMs - duration + 4 * 3_600_000).toISOString().slice(0, 10);
        to = new Date(filters.fromMs - 1 + 4 * 3_600_000).toISOString().slice(0, 10);
    }
    const where = buildEffectiveEvaluationWhere({
        from,
        to,
        agentIds: expandAgentIds(database, filters.agentIds),
        teamLeaders: filters.teamLeaders,
        teamDirectory: database,
        reviewers: filters.reviewers,
        reviewerIdentity: identity,
        classifiers: filters.classifiers,
    });
    const hasAppeals = Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='appeals'").get());
    const joins = hasAppeals
        ? 'LEFT JOIN appeals ap ON ap.evaluation_id = e.id LEFT JOIN evaluation_revisions er ON er.evaluation_id = e.id'
        : '';
    const score = hasAppeals ? effectiveScoreSql() : 'e.score';
    const criteria = hasAppeals ? effectiveCriteriaSql() : 'e.criteria_json';
    const whereSql = andWhere(where.sql, scorecardFilterSql(filters.scorecard, 'e', criteria));
    const agentId = canonicalAgentSql(database, 'e.agent_id');
    const rows = database
        .prepare(`SELECT e.id, ${agentId} AS agent_id, a.name AS agent_name, ${score} AS score,
              ${identity.keySql()} AS reviewer_key,
              ${metadataDimensionSql('team_leader', 'e', database)} AS team_leader_key,
              ${criteria} AS criteria_json, e.source_metadata_json, e.created_at,
              ${businessDateSql()} AS business_date,
              ${scorecardKindSql('e', criteria)} AS scorecard
         FROM evaluations e
         LEFT JOIN agents a ON a.id = ${agentId}
         ${joins}
         ${whereSql}
         ORDER BY e.created_at, e.id`)
        .all(...where.args);
    return rows.map((row) => ({ ...row, scorecard: toScorecardKind(row.scorecard) }));
}
function unknownContactCount(database, filters, identity) {
    const where = buildEffectiveEvaluationWhere({
        agentIds: expandAgentIds(database, filters.agentIds),
        teamLeaders: filters.teamLeaders,
        teamDirectory: database,
        reviewers: filters.reviewers,
        reviewerIdentity: identity,
        classifiers: filters.classifiers,
    });
    const hasRevisions = Boolean(database
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='evaluation_revisions'")
        .get());
    const criteria = hasRevisions ? effectiveCriteriaSql() : 'e.criteria_json';
    const sql = andWhere(andWhere(where.sql, scorecardFilterSql(filters.scorecard, 'e', criteria)), `${businessDateSql()} IS NULL`);
    return Number(database
        .prepare(`SELECT COUNT(*) FROM evaluations e
    ${hasRevisions ? 'LEFT JOIN evaluation_revisions er ON er.evaluation_id=e.id' : ''} ${sql}`)
        .pluck()
        .get(...where.args));
}
function parseCriteria(row) {
    try {
        const value = JSON.parse(row.criteria_json);
        return value && typeof value === 'object' && !Array.isArray(value)
            ? value
            : {};
    }
    catch {
        return {};
    }
}
function criterionRows(kind, rows) {
    const parsed = rows.map(parseCriteria);
    return criteriaKeysFor(kind).map((key) => {
        const values = parsed
            .map((criteria) => criteria[key])
            .filter((value) => typeof value === 'number' && Number.isFinite(value));
        const mean = values.length
            ? values.reduce((sum, value) => sum + value, 0) / values.length
            : null;
        const row = {
            key,
            average: mean === null ? null : round(mean),
            applicable_count: values.length,
            not_applicable_count: rows.length - values.length,
        };
        if (isQaV2Kind(kind))
            row.pass_rate = mean === null ? null : round(mean * 100);
        return row;
    });
}
/** One criterion breakdown per checklist present in the rows (never mixes scales). */
function criteriaSections(rows) {
    return SCORECARD_KIND_ORDER.flatMap((kind) => {
        const values = rows.filter((row) => row.scorecard === kind);
        if (!values.length)
            return [];
        const section = {
            scorecard: kind,
            evaluation_count: values.length,
            criteria: criterionRows(kind, values),
        };
        if (isQaV2Kind(kind))
            section.critical_violations = criticalViolations(values);
        return [section];
    });
}
function criticalViolations(rows) {
    return rows.filter((row) => hasCriticalViolation(row.scorecard, parseCriteria(row))).length;
}
function breakdown(rows, getKey, labelForKey = (key) => (key === UNKNOWN ? 'Unknown' : key)) {
    const groups = new Map();
    for (const row of rows) {
        const key = getKey(row);
        const group = groups.get(key);
        if (group)
            group.push(row);
        else
            groups.set(key, [row]);
    }
    return [...groups.entries()]
        .map(([key, values]) => ({
        key,
        label: labelForKey(key),
        count: values.length,
        average_score: average(values),
        below_60_count: values.filter((row) => row.score < 60).length,
        pass_80_rate: round((values.filter((row) => row.score >= 80).length * 100) / values.length),
    }))
        .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}
function agentBreakdown(database, rows, selectedIds) {
    const agents = database
        .prepare(`SELECT id, name FROM agents WHERE ${canonicalAgentSql(database, 'agents.id')}=id
       ${selectedIds.length ? `AND id IN (${selectedIds.map(() => '?').join(',')})` : ''}
       ORDER BY name COLLATE NOCASE`)
        .all(...selectedIds);
    return agents.map(({ id, name }) => {
        const values = rows.filter((row) => row.agent_id === id);
        return {
            key: id,
            label: name,
            count: values.length,
            average_score: average(values),
            below_60_count: values.filter((row) => row.score < 60).length,
            pass_80_rate: values.length
                ? round((values.filter((row) => row.score >= 80).length * 100) / values.length)
                : null,
        };
    });
}
function trend(rows, previous, bucket, shift) {
    const aggregate = (items, timestampShift = 0) => {
        const groups = new Map();
        for (const row of items) {
            if (!row.business_date)
                continue;
            const effectiveTimestamp = Date.parse(`${row.business_date}T00:00:00+04:00`) + timestampShift;
            const key = periodKey(effectiveTimestamp, bucket);
            groups.set(key, [...(groups.get(key) ?? []), row]);
        }
        return groups;
    };
    const current = aggregate(rows);
    const prior = aggregate(previous, shift);
    return [...current.entries()]
        .map(([period, values]) => ({
        period,
        count: values.length,
        average_score: average(values),
        previous_average_score: average(prior.get(period) ?? []),
    }))
        .sort((a, b) => a.period.localeCompare(b.period));
}
function filterOptions(database, identity, scorecard) {
    const agents = database
        .prepare(`SELECT id, name AS label FROM agents WHERE ${canonicalAgentSql(database, 'agents.id')}=id ORDER BY name COLLATE NOCASE`)
        .all();
    const revisions = scorecard !== 'all' &&
        Boolean(database
            .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='evaluation_revisions'")
            .get());
    const matchesScorecard = scorecardFilterSql(scorecard, 'e', revisions ? effectiveCriteriaSql() : 'e.criteria_json');
    const rows = database
        .prepare(`SELECT e.source_metadata_json, ${identity.keySql()} AS reviewer_key,
    ${metadataDimensionSql('team_leader', 'e', database)} AS team_leader_key,
    ${matchesScorecard ?? '1'} AS matches_scorecard FROM evaluations e
    ${revisions ? 'LEFT JOIN evaluation_revisions er ON er.evaluation_id=e.id' : ''}`)
        .all();
    const matching = rows.filter((row) => row.matches_scorecard);
    const values = (keys) => [...new Set(keys)]
        .sort((a, b) => a.localeCompare(b))
        .map((value) => ({ value, label: value === UNKNOWN ? 'Unknown' : value }));
    return {
        agents,
        team_leaders: values(matching.map((row) => row.team_leader_key)),
        reviewers: [...new Set(matching.map((row) => row.reviewer_key))]
            .map((value) => ({ value, label: identity.labelForKey(value) }))
            .sort((a, b) => a.label.localeCompare(b.label)),
        classifiers: values(rows.map((row) => dimension(row, 'classifier'))),
    };
}
export function buildAnalyticsDashboard(database, filters) {
    const links = profileLinkMap(database);
    filters = {
        ...filters,
        agentIds: [...new Set(filters.agentIds.map((id) => links.get(id) ?? id))],
    };
    const identity = reviewerIdentity(database);
    const rows = loadRows(database, filters, identity);
    const unknownContactDateCount = unknownContactCount(database, filters, identity);
    const canCompare = filters.fromMs !== undefined && filters.toExclusiveMs !== undefined;
    const previous = canCompare ? loadRows(database, filters, identity, true) : [];
    const currentAverage = average(rows);
    const previousAverage = average(previous);
    const duration = canCompare && filters.fromMs !== undefined && filters.toExclusiveMs !== undefined
        ? filters.toExclusiveMs - filters.fromMs
        : 0;
    const criteria = criteriaSections(rows);
    // Risk management exists only on the M10 checklist.
    const risk = criteria
        .find((section) => section.scorecard === 'm10')
        ?.criteria.find((row) => row.key === 'risk_management') ?? {
        applicable_count: 0,
        not_applicable_count: 0,
    };
    const scoredAgents = new Set(rows.map((row) => row.agent_id).filter(Boolean)).size;
    const options = filterOptions(database, identity, filters.scorecard);
    const totalAgents = options.agents.length;
    return {
        unknown_contact_date_count: unknownContactDateCount,
        period_basis: 'contact',
        filters: options,
        applied_filters: {
            from: filters.from ?? null,
            to: filters.to ?? null,
            agent_id: filters.agentIds,
            team_leader: filters.teamLeaders,
            reviewer: identity.filterKeys(filters.reviewers),
            classifier: filters.classifiers,
            bucket: filters.bucket,
            scorecard: filters.scorecard,
        },
        kpis: {
            evaluation_count: rows.length,
            unknown_contact_date_count: rows.filter((row) => row.business_date === null).length,
            average_score: currentAverage,
            average_score_delta: currentAverage !== null && previousAverage !== null
                ? round(currentAverage - previousAverage)
                : null,
            scored_agents: scoredAgents,
            total_agents: totalAgents,
            coverage_rate: totalAgents ? round((scoredAgents * 100) / totalAgents) : 0,
            pass_80_rate: rows.length
                ? round((rows.filter((row) => row.score >= 80).length * 100) / rows.length)
                : null,
            below_60_count: rows.filter((row) => row.score < 60).length,
            critical_violations: criticalViolations(rows),
            risk_applicable_count: risk.applicable_count,
            risk_not_applicable_count: risk.not_applicable_count,
        },
        trend: trend(rows, previous, filters.bucket, duration),
        distribution: [
            { bucket: 'below_60', count: rows.filter((row) => row.score < 60).length },
            { bucket: '60_79', count: rows.filter((row) => row.score >= 60 && row.score < 80).length },
            { bucket: '80_89', count: rows.filter((row) => row.score >= 80 && row.score < 90).length },
            { bucket: '90_100', count: rows.filter((row) => row.score >= 90).length },
        ],
        criteria,
        agent_breakdown: agentBreakdown(database, rows, filters.agentIds),
        team_leader_breakdown: breakdown(rows, (row) => row.team_leader_key),
        reviewer_breakdown: breakdown(rows, (row) => row.reviewer_key, identity.labelForKey),
        classifier_breakdown: breakdown(rows, (row) => dimension(row, 'classifier')),
    };
}
