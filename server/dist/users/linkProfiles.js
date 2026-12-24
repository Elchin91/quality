import { createHash } from 'node:crypto';
import { z } from 'zod';
import { normalizeRosterName } from '../qaAutomation/types.js';
import { createProfileLinksSchema, possibleNameKey, profileLinkMap } from './profileLinks.js';
const id = z.string().trim().min(1).max(128);
const pairSchema = z
    .object({
    email: z.string().trim().toLowerCase().email().max(254),
    externalId: z
        .union([z.string().regex(/^[1-9]\d{0,18}$/), z.number().int().positive().safe()])
        .transform(String),
    alias: z.string().trim().min(1).max(200),
    aliasAgentId: id.optional(),
    agentId: id.optional(),
    userId: id.optional(),
})
    .strict();
const schema = z.array(pairSchema).min(1).max(2);
const table = (db, name) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const normalized = (value) => value?.trim().toLowerCase() || null;
function referenceCounts(db, aliasId) {
    const counts = {};
    for (const [name, col] of [
        ['evaluations', 'agent_id'],
        ['appeals', 'agent_id'],
        ['chat_qa_tasks', 'agent_id'],
        ['call_qa_tasks', 'agent_id'],
        ['complaints', 'complained_agent_id'],
        ['source_interactions', 'agent_id'],
        ['call_source_records', 'agent_id'],
        ['qa_roster_links', 'agent_id'],
        ['qa_roster_system_links', 'agent_id'],
        ['agent_team_memberships', 'agent_id'],
    ]) {
        if (db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name=?').get(name, col))
            counts[name] = db
                .prepare(`SELECT COUNT(*) FROM ${name} WHERE ${col}=?`)
                .pluck()
                .get(aliasId);
    }
    return counts;
}
/** Both anchors must independently resolve to one active operator. No name-only auto-merge. */
function previewPair(db, pair, index, agents, links) {
    const blocked = (reason) => ({ index, status: 'blocked', reason });
    const owners = db
        .prepare(`SELECT id,agent_id,name,role,active FROM users WHERE lower(trim(email))=?`)
        .all(pair.email);
    const user = owners[0];
    if (owners.length !== 1 || user.role !== 'agent' || user.active !== 1 || !user.agent_id)
        return blocked('active_operator_required');
    const active = agents.find((a) => a.id === user.agent_id);
    if (!active ||
        links.has(active.id) ||
        (pair.userId && user.id !== pair.userId) ||
        (pair.agentId && active.id !== pair.agentId))
        return blocked('active_profile_conflict');
    if (normalized(active.email) && normalized(active.email) !== pair.email)
        return blocked('active_profile_email_conflict');
    if (db.prepare('SELECT 1 FROM users WHERE agent_id=? AND id<>?').get(active.id, user.id))
        return blocked('multiple_profile_owners');
    const source = table(db, 'external_agent_mappings')
        ? db
            .prepare("SELECT agent_id,status,source_email email FROM external_agent_mappings WHERE source_system='m10' AND external_agent_id=?")
            .get(pair.externalId)
        : undefined;
    const directory = table(db, 'calls_directory_users')
        ? db
            .prepare('SELECT agent_id,user_id,active,issue,COALESCE(email,derived_email) email FROM calls_directory_users WHERE calls_user_id=?')
            .get(pair.externalId)
        : undefined;
    const confirmed = source?.status === 'confirmed' && source.agent_id === active.id;
    const fromDirectory = directory?.agent_id === active.id &&
        directory.user_id === user.id &&
        normalized(directory.email) === pair.email;
    if ((!confirmed && !fromDirectory) ||
        source?.status === 'rejected' ||
        (directory && (directory.active !== 1 || directory.issue)) ||
        [source, directory].some((row) => row &&
            ((row.agent_id && row.agent_id !== active.id) ||
                (row.user_id && row.user_id !== user.id) ||
                (normalized(row.email) && normalized(row.email) !== pair.email))))
        return blocked('external_identity_conflict');
    const key = possibleNameKey(pair.alias);
    if (!key || ![user.name, active.name].some((name) => possibleNameKey(name) === key))
        return blocked('alias_identity_conflict');
    const candidates = agents.filter((a) => a.id !== active.id &&
        normalizeRosterName(a.name) === normalizeRosterName(pair.alias) &&
        (!pair.aliasAgentId || pair.aliasAgentId === a.id));
    if (candidates.length !== 1)
        return {
            ...blocked(candidates.length ? 'ambiguous_alias' : 'alias_not_found'),
            candidateIds: candidates.map((c) => c.id),
        };
    const old = candidates[0];
    if ((normalized(old.email) && normalized(old.email) !== pair.email) ||
        db.prepare('SELECT 1 FROM users WHERE agent_id=?').get(old.id))
        return blocked('alias_owned_or_email_conflict');
    if ((links.has(old.id) && links.get(old.id) !== active.id) ||
        [...links.values()].includes(old.id))
        return blocked('alias_link_conflict');
    if ((table(db, 'external_agent_mappings') &&
        db
            .prepare("SELECT 1 FROM external_agent_mappings WHERE agent_id=? AND status='confirmed'")
            .get(old.id)) ||
        (table(db, 'calls_directory_users') &&
            db.prepare('SELECT 1 FROM calls_directory_users WHERE agent_id=?').get(old.id)))
        return blocked('alias_source_conflict');
    const lead = (agentId) => table(db, 'agent_team_memberships')
        ? db
            .prepare('SELECT team_lead_user_id FROM agent_team_memberships WHERE agent_id=?')
            .pluck()
            .get(agentId)
        : undefined;
    const oldLead = lead(old.id);
    const currentLead = lead(active.id);
    if (oldLead && oldLead !== currentLead)
        return blocked('team_conflict');
    if (db.prepare("SELECT 1 FROM pragma_table_info('appeals') WHERE name='requester_user_id'").get() &&
        db
            .prepare('SELECT 1 FROM appeals WHERE agent_id=? AND requester_user_id IS NOT ? LIMIT 1')
            .get(old.id, user.id))
        return blocked('historical_requester_conflict');
    const references = referenceCounts(db, old.id);
    return {
        index,
        status: links.has(old.id) ? 'existing' : 'planned',
        userId: user.id,
        agentId: active.id,
        aliasAgentId: old.id,
        proof: digest({ user, source, directory, oldLead, currentLead }),
        references,
    };
}
export function planProfileLinks(db, input) {
    const parsed = schema.safeParse(input);
    if (!parsed.success)
        throw new Error('invalid_profile_pairs');
    const pairs = parsed.data;
    for (const field of ['email', 'externalId']) {
        if (new Set(pairs.map((p) => p[field])).size !== pairs.length)
            throw new Error('duplicate_profile_pair');
    }
    const agents = db
        .prepare('SELECT id,name,email,created_at FROM agents ORDER BY id')
        .all();
    const links = profileLinkMap(db);
    const review = pairs.map((pair, index) => previewPair(db, pair, index, agents, links));
    const entries = review.map(({ proof: _proof, ...entry }) => entry);
    const ids = new Set(entries.flatMap((e) => (e.agentId && e.aliasAgentId ? [e.agentId, e.aliasAgentId] : [])));
    if (ids.size !== 2 * entries.filter((e) => e.status !== 'blocked').length)
        throw new Error('overlapping_profile_pairs');
    // A replay with exactly the same participants is safe and does not require a second backup.
    const fingerprint = digest({
        pairs,
        profiles: agents.filter((a) => ids.has(a.id)),
        entries: review.map(({ status, ...rest }) => ({ ...rest, blocked: status === 'blocked' })),
    });
    return {
        fingerprint,
        entries,
        planned: entries.filter((e) => e.status === 'planned').length,
        existing: entries.filter((e) => e.status === 'existing').length,
        blocked: entries.filter((e) => e.status === 'blocked').length,
    };
}
export function applyProfileLinks(db, input, confirmation) {
    return db
        .transaction(() => {
        const plan = planProfileLinks(db, input);
        if (plan.blocked)
            throw new Error('profile_link_blocked');
        if (plan.fingerprint !== confirmation)
            throw new Error('profile_confirmation_mismatch');
        if (!plan.planned)
            return { ...plan, applied: 0 };
        createProfileLinksSchema(db);
        const add = db.prepare(`INSERT INTO agent_profile_links(alias_agent_id,canonical_agent_id,verified_at_ms,confirmation_hash)
      VALUES (?,?,?,?)`);
        for (const entry of plan.entries)
            if (entry.status === 'planned')
                add.run(entry.aliasAgentId, entry.agentId, Date.now(), confirmation);
        const verified = planProfileLinks(db, input);
        if (verified.blocked || verified.planned || verified.fingerprint !== confirmation)
            throw new Error('profile_link_verification_failed');
        if (db.pragma('foreign_key_check').length)
            throw new Error('profile_foreign_key_failure');
        return { ...verified, applied: plan.planned };
    })
        .immediate();
}
