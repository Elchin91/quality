import { nanoid } from 'nanoid';
import { normalizeRosterName } from '../qaAutomation/types.js';
import { assignableAgents, canonicalAgentId, possibleNameKey } from '../users/profileLinks.js';
const SOURCE_SYSTEM = 'm10';
function findAgent(db, row, mapping, previousAgentId) {
    const known = new Set();
    if (mapping?.status === 'confirmed' && mapping.agent_id)
        known.add(canonicalAgentId(db, mapping.agent_id));
    if (previousAgentId && db.prepare('SELECT 1 FROM agents WHERE id=?').get(previousAgentId))
        known.add(canonicalAgentId(db, previousAgentId));
    const email = row.email ?? row.derivedEmail;
    if (email) {
        const matches = db
            .prepare('SELECT role,agent_id FROM users WHERE lower(trim(email))=?')
            .all(email);
        if (matches.length) {
            if (matches.length !== 1 || matches[0].role !== 'agent' || !matches[0].agent_id)
                return { agentId: null, issue: 'email_collision' };
            known.add(matches[0].agent_id);
        }
        const profiles = db
            .prepare('SELECT id FROM agents WHERE lower(trim(email))=?')
            .pluck()
            .all(email);
        for (const id of profiles)
            known.add(canonicalAgentId(db, id));
    }
    if (known.size > 1)
        return { agentId: null, issue: 'mapping_conflict' };
    const mappedElsewhere = (id) => db
        .prepare(`SELECT 1 FROM external_agent_mappings WHERE source_system=? AND agent_id=?
      AND status='confirmed' AND external_agent_id<>?`)
        .get(SOURCE_SYSTEM, id, String(row.callsUserId));
    if (known.size === 1) {
        const [id] = known;
        if (mapping?.status !== 'confirmed' && mappedElsewhere(id))
            return { agentId: null, issue: 'mapping_conflict' };
        return { agentId: id, issue: null };
    }
    const key = normalizeRosterName(row.fullName);
    const profiles = assignableAgents(db);
    const named = profiles
        .filter((agent) => normalizeRosterName(agent.name) === key)
        .filter((agent) => !mappedElsewhere(agent.id));
    const possible = possibleNameKey(row.fullName);
    if (named.length > 1 ||
        profiles.some((p) => p.id !== named[0]?.id && possibleNameKey(p.name) === possible))
        return { agentId: null, issue: 'ambiguous_name' };
    // A name alone must never open a new login onto someone else's saved history.
    if (named[0] &&
        !db
            .prepare("SELECT 1 FROM users WHERE agent_id=? AND role='agent' AND active=1")
            .get(named[0].id))
        return { agentId: null, issue: 'ambiguous_name' };
    if (named[0] && row.email) {
        const addresses = db
            .prepare('SELECT email FROM users WHERE agent_id=? UNION SELECT email FROM agents WHERE id=?')
            .pluck()
            .all(named[0].id, named[0].id);
        if (addresses.some((value) => value && value.trim().toLowerCase() !== row.email))
            return { agentId: null, issue: 'mapping_conflict' };
    }
    return { agentId: named[0]?.id ?? null, issue: null };
}
/** Idempotent: a profile, an agent account and a confirmed Calls-ID mapping for one directory user. */
export function provisionDirectoryUser(db, row, previous, ctx) {
    const externalId = String(row.callsUserId);
    const mapping = db
        .prepare('SELECT id,agent_id,status FROM external_agent_mappings WHERE source_system=? AND external_agent_id=?')
        .get(SOURCE_SYSTEM, externalId);
    if (mapping?.status === 'rejected')
        return { agentId: null, userId: null, userCreated: false, issue: 'mapping_conflict' };
    const found = findAgent(db, row, mapping, previous.agentId);
    if (found.issue)
        return { agentId: null, userId: null, userCreated: false, issue: found.issue };
    let agentId = found.agentId;
    if (!agentId) {
        if (!row.active || !(row.email ?? row.derivedEmail))
            return {
                agentId: null,
                userId: null,
                userCreated: false,
                issue: row.active ? 'username_not_ascii' : 'mapping_conflict',
            };
        agentId = `calls-agent-${row.callsUserId}`;
        if (db.prepare('SELECT 1 FROM agents WHERE id=?').get(agentId))
            return { agentId: null, userId: null, userCreated: false, issue: 'mapping_conflict' };
        db.prepare('INSERT INTO agents (id,name,email,created_at) VALUES (?,?,?,?)').run(agentId, row.fullName, row.email ?? row.derivedEmail, ctx.nowMs);
    }
    let issue = null;
    let userCreated = false;
    let user = db
        .prepare(`SELECT id,active,role FROM users WHERE agent_id=?
       ORDER BY CASE WHEN id=? THEN 0 ELSE 1 END, active DESC, created_at LIMIT 1`)
        .get(agentId, previous.userId ?? '');
    if (!user && row.active) {
        const email = row.email ?? row.derivedEmail;
        if (!email)
            issue = 'username_not_ascii';
        else if (db.prepare('SELECT 1 FROM users WHERE lower(email)=?').get(email))
            issue = 'email_collision';
        else {
            const id = nanoid();
            db.prepare(`INSERT INTO users (id,email,password_hash,name,role,agent_id,active,must_change_password,created_at)
         VALUES (?,?,?,?,'agent',?,1,1,?)`).run(id, email, ctx.passwordHash, row.fullName, agentId, ctx.nowMs);
            user = { id, active: 1, role: 'agent' };
            userCreated = true;
        }
    }
    else if (user && previous.userCreatedBySync && previous.userId === user.id) {
        // Only accounts this sync created follow the Calls active flag; managed accounts stay as set.
        db.prepare('UPDATE users SET active=? WHERE id=?').run(row.active ? 1 : 0, user.id);
    }
    if (row.active && ctx.actorUserId && user?.role === 'agent') {
        if (mapping?.status === 'confirmed' && mapping.agent_id !== agentId)
            issue ??= 'mapping_conflict';
        else if (mapping?.status !== 'confirmed') {
            db.prepare(`INSERT INTO external_agent_mappings
           (id,source_system,external_agent_id,agent_id,source_email,source_name,status,
            confirmed_by_user_id,confirmed_at,created_at,updated_at)
         VALUES (?,?,?,?,?,?,'confirmed',?,?,?,?)
         ON CONFLICT(source_system,external_agent_id) DO UPDATE SET
           agent_id=excluded.agent_id,status='confirmed',
           confirmed_by_user_id=excluded.confirmed_by_user_id,
           confirmed_at=excluded.confirmed_at,updated_at=excluded.updated_at`).run(nanoid(), SOURCE_SYSTEM, externalId, agentId, row.email, row.fullName, ctx.actorUserId, ctx.nowMs, ctx.nowMs, ctx.nowMs);
        }
    }
    return {
        agentId,
        userId: user?.id ?? null,
        userCreated: userCreated || (previous.userCreatedBySync && previous.userId === user?.id),
        issue,
    };
}
