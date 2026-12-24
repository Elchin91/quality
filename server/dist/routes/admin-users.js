import { Router } from 'express';
import { z } from 'zod';
import { nanoid } from 'nanoid';
import { db } from '../db.js';
import { ALLOWED_DOMAIN, hashPassword, isAllowedEmail, normalizeEmail, requireAdmin, requireAuth, } from '../auth.js';
import { asyncHandler } from '../asyncHandler.js';
import { setTeamMembership } from '../team/service.js';
import { writeStaffAudit } from '../users/staffAudit.js';
import { deleteStaffRecord } from '../users/staffRemoval.js';
import { canonicalAgentId, possibleProfileCollision } from '../users/profileLinks.js';
import { enqueueReviewerRefill } from '../jobs/qaRefill.js';
import { configuredDefaultCapacity, reviewerReadiness, reviewerReadinessMap, updateReviewerProfile, REVIEWER_GROUPS, } from '../reviewerAssignment/repository.js';
export const adminUsersRouter = Router();
const AGENT_ALREADY_LINKED = 'agent profile already linked to another user';
const EMAIL_IN_USE = 'email already registered';
const PROFILE_EMAIL_IN_USE = 'email already belongs to another agent profile';
function assertStaffActor(actorId, expectedSession) {
    const actor = db.prepare('SELECT * FROM users WHERE id = ?').get(actorId);
    if (!actor ||
        actor.role !== 'admin' ||
        !actor.active ||
        actor.must_change_password ||
        (expectedSession !== undefined && (actor.session_version ?? 0) !== expectedSession))
        throw new Error('staff_actor_forbidden');
}
function isAgentLinkConstraint(error) {
    const message = error instanceof Error ? error.message : String(error);
    return (message.includes('users.agent_id') ||
        message.includes('idx_users_agent_unique') ||
        message.includes('historical_profile_is_linked'));
}
adminUsersRouter.get('/admin/users', requireAuth, requireAdmin, (_req, res) => {
    const rows = db
        .prepare(`SELECT u.id, u.email, u.name, u.role, u.agent_id, a.name AS agent_name,
              u.active, u.must_change_password, u.created_at, u.last_login_at
         FROM users u
         LEFT JOIN agents a ON a.id = u.agent_id
         ORDER BY u.created_at DESC`)
        .all();
    const assignments = reviewerReadinessMap(db, rows.filter(({ role }) => role === 'reviewer').map(({ id }) => id), configuredDefaultCapacity(db));
    res.json(rows.map((row) => {
        const assignment = assignments.get(row.id) ?? null;
        return {
            ...row,
            active: !!row.active,
            must_change_password: !!row.must_change_password,
            reviewer_available: assignment?.available ?? null,
            reviewer_capacity_override: assignment?.capacityOverride ?? null,
            reviewer_effective_capacity: assignment?.effectiveCapacity ?? null,
            reviewer_open_workload: assignment?.openWorkload ?? null,
            reviewer_groups: assignment?.groups ?? null,
            reviewer_ready: assignment?.ready ?? null,
            reviewer_readiness_reason: assignment?.reason ?? null,
            reviewer_profile_created_at: assignment?.profileCreatedAt ?? null,
            reviewer_profile_updated_at: assignment?.profileUpdatedAt ?? null,
            reviewer_profile_updated_by_user_id: assignment?.profileUpdatedByUserId ?? null,
        };
    }));
});
const createSchema = z.object({
    email: z
        .string()
        .trim()
        .email()
        .transform(normalizeEmail)
        .refine(isAllowedEmail, { message: `email must end with @${ALLOWED_DOMAIN}` }),
    name: z.string().trim().min(1).max(80),
    password: z
        .string()
        .min(8)
        .max(128)
        .refine((v) => /[A-Za-z]/.test(v) && /\d/.test(v), {
        message: 'password must contain a letter and a digit',
    }),
    role: z.enum(['admin', 'agent', 'team_lead', 'reviewer']).default('agent'),
    agent_id: z.string().optional().nullable(),
    team_lead_user_id: z.string().min(1).max(128).nullable().optional(),
});
adminUsersRouter.post('/admin/users', requireAuth, requireAdmin, asyncHandler(async (req, res) => {
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) {
        return res.status(400).json({ error: parsed.error.errors[0]?.message || 'invalid input' });
    }
    const { email, name, password, role } = parsed.data;
    const leadId = parsed.data.team_lead_user_id;
    if (role !== 'agent' && leadId != null)
        return res.status(400).json({ error: 'only agent users can have a team lead' });
    if (role !== 'agent' && parsed.data.agent_id) {
        return res.status(400).json({ error: 'only agent users can link an agent profile' });
    }
    const id = nanoid(12);
    const actor = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    const password_hash = await hashPassword(password);
    let agent_id = role === 'agent' ? (parsed.data.agent_id ?? null) : null;
    try {
        const createAccount = db.transaction(() => {
            assertStaffActor(req.user.id, actor?.session_version ?? 0);
            const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
            if (existing)
                return { status: 409, error: 'email already registered' };
            if (leadId != null &&
                !db
                    .prepare("SELECT 1 FROM users WHERE id=? AND role='team_lead' AND active=1")
                    .get(leadId))
                return { status: 400, error: 'invalid team lead' };
            if (agent_id) {
                const linkedAgent = db.prepare('SELECT id FROM agents WHERE id = ?').get(agent_id);
                if (!linkedAgent)
                    return { status: 400, error: 'agent not found' };
            }
            if (role === 'agent' && !agent_id) {
                // Auto-link to an existing managed profile, or create it atomically with the user.
                const matches = db
                    .prepare('SELECT id FROM agents WHERE lower(trim(email)) = ?')
                    .all(email);
                if (matches.length > 1)
                    return { status: 409, error: 'ambiguous agent profiles' };
                const match = matches[0];
                if (match) {
                    agent_id = match.id;
                }
                else {
                    if (possibleProfileCollision(db, name))
                        return { status: 409, error: 'existing profile must be selected' };
                    agent_id = nanoid(12);
                    db.prepare('INSERT INTO agents (id, name, email, avatar_url, created_at) VALUES (?, ?, ?, NULL, ?)').run(agent_id, name, email, Date.now());
                }
            }
            if (agent_id && canonicalAgentId(db, agent_id) !== agent_id)
                return { status: 409, error: AGENT_ALREADY_LINKED };
            const agentOwner = agent_id
                ? db.prepare('SELECT id FROM users WHERE agent_id = ? LIMIT 1').get(agent_id)
                : undefined;
            if (agentOwner)
                return { status: 409, error: AGENT_ALREADY_LINKED };
            db.prepare(`INSERT INTO users
             (id, email, password_hash, name, role, agent_id, active, must_change_password, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?)`).run(id, email, password_hash, name, role, agent_id, Date.now());
            if (agent_id &&
                leadId !== undefined &&
                !setTeamMembership(db, req.user.id, agent_id, leadId))
                throw new Error('staff_membership_conflict');
            writeStaffAudit(db, req.user.id, id, 'created', {
                role,
                agent_id,
                team_lead_user_id: leadId,
            });
            return { status: 200 };
        });
        const result = createAccount();
        if (result.status !== 200)
            return res.status(result.status).json({ error: result.error });
    }
    catch (error) {
        if (error instanceof Error && error.message === 'staff_actor_forbidden')
            return res.status(403).json({ error: 'administrator access changed; sign in again' });
        if (error instanceof Error && error.message === 'staff_membership_conflict')
            return res.status(409).json({ error: 'staff membership changed; retry' });
        if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') {
            if (isAgentLinkConstraint(error)) {
                return res.status(409).json({ error: AGENT_ALREADY_LINKED });
            }
            return res.status(409).json({ error: 'email already registered' });
        }
        throw error;
    }
    res.json({ id, email, name, role, agent_id, active: 1, must_change_password: true });
}));
const patchSchema = z
    .object({
    email: createSchema.shape.email.optional(),
    role: z.enum(['admin', 'agent', 'team_lead', 'reviewer']).optional(),
    active: z.boolean().optional(),
    name: z.string().trim().min(1).max(80).optional(),
    agent_id: z.string().nullable().optional(),
    new_password: z
        .string()
        .min(8)
        .max(128)
        .refine((v) => /[A-Za-z]/.test(v) && /\d/.test(v), {
        message: 'password must contain a letter and a digit',
    })
        .optional(),
    reviewer_available: z.boolean().optional(),
    team_lead_user_id: z.string().min(1).max(128).nullable().optional(),
    reviewer_groups: z.array(z.enum(REVIEWER_GROUPS)).min(1).max(REVIEWER_GROUPS.length).optional(),
})
    .strict()
    .refine((value) => Object.keys(value).length > 0, { message: 'empty patch' });
adminUsersRouter.patch('/admin/users/:id', requireAuth, requireAdmin, asyncHandler(async (req, res) => {
    const parsed = patchSchema.safeParse(req.body);
    if (!parsed.success) {
        return res.status(400).json({ error: parsed.error.errors[0]?.message || 'invalid input' });
    }
    const actor = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    const passwordHash = parsed.data.new_password === undefined
        ? undefined
        : await hashPassword(parsed.data.new_password);
    // Re-read identity after asynchronous hashing; all remaining checks and writes are synchronous.
    const target = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
    if (!target)
        return res.status(404).json({ error: 'not found' });
    const requestedLead = parsed.data.team_lead_user_id;
    const finalAgentId = parsed.data.agent_id === undefined ? target.agent_id : parsed.data.agent_id;
    if (requestedLead !== undefined &&
        ((parsed.data.role ?? target.role) !== 'agent' || !finalAgentId))
        return res.status(400).json({ error: 'only agent users can have a team lead' });
    if (requestedLead != null &&
        !db
            .prepare("SELECT 1 FROM users WHERE id=? AND role='team_lead' AND active=1")
            .get(requestedLead))
        return res.status(400).json({ error: 'invalid team lead' });
    const resultingRole = parsed.data.role ?? target.role;
    if (parsed.data.agent_id) {
        const requestedAgent = db
            .prepare('SELECT id FROM agents WHERE id = ?')
            .get(parsed.data.agent_id);
        if (!requestedAgent)
            return res.status(400).json({ error: 'agent not found' });
    }
    if (resultingRole !== 'agent' && parsed.data.agent_id) {
        return res.status(400).json({ error: 'only agent users can link an agent profile' });
    }
    const resultingAgentId = resultingRole === 'agent'
        ? parsed.data.agent_id !== undefined
            ? parsed.data.agent_id
            : target.agent_id
        : null;
    if (resultingAgentId) {
        if (canonicalAgentId(db, resultingAgentId) !== resultingAgentId)
            return res.status(409).json({ error: AGENT_ALREADY_LINKED });
        if (parsed.data.name &&
            parsed.data.name !== target.name &&
            possibleProfileCollision(db, parsed.data.name, resultingAgentId))
            return res.status(409).json({ error: 'existing profile must be selected' });
        const linkedAgent = db.prepare('SELECT id FROM agents WHERE id = ?').get(resultingAgentId);
        if (!linkedAgent)
            return res.status(400).json({ error: 'agent not found' });
        const agentOwner = db
            .prepare('SELECT id FROM users WHERE agent_id = ? AND id <> ? LIMIT 1')
            .get(resultingAgentId, target.id);
        if (agentOwner)
            return res.status(409).json({ error: AGENT_ALREADY_LINKED });
    }
    if (resultingRole === 'agent' && !resultingAgentId) {
        return res.status(400).json({ error: 'agent role requires a linked agent profile' });
    }
    const updatesReviewerProfile = parsed.data.reviewer_available !== undefined || parsed.data.reviewer_groups !== undefined;
    if (updatesReviewerProfile && resultingRole !== 'reviewer') {
        return res.status(400).json({ error: 'reviewer assignment profile requires reviewer role' });
    }
    const updates = [];
    const args = [];
    const email = parsed.data.email;
    if (email !== undefined) {
        updates.push('email = ?');
        args.push(email);
    }
    if (parsed.data.role !== undefined) {
        updates.push('role = ?');
        args.push(parsed.data.role);
        if (parsed.data.role !== 'agent' &&
            target.agent_id !== null &&
            parsed.data.agent_id === undefined) {
            updates.push('agent_id = ?');
            args.push(null);
        }
    }
    if (parsed.data.active !== undefined) {
        updates.push('active = ?');
        args.push(parsed.data.active ? 1 : 0);
    }
    if (parsed.data.name !== undefined) {
        updates.push('name = ?');
        args.push(parsed.data.name);
    }
    if (parsed.data.agent_id !== undefined) {
        updates.push('agent_id = ?');
        args.push(parsed.data.agent_id);
    }
    if (parsed.data.new_password !== undefined) {
        updates.push('password_hash = ?');
        args.push(passwordHash);
        updates.push('must_change_password = 1');
        updates.push('session_version = session_version + 1');
    }
    if (!updates.length && !updatesReviewerProfile && requestedLead === undefined)
        return res.json({ ok: true });
    if (updates.length)
        args.push(req.params.id);
    try {
        db.transaction(() => {
            assertStaffActor(req.user.id, actor?.session_version ?? 0);
            if (email !== undefined) {
                if (db
                    .prepare('SELECT 1 FROM users WHERE lower(trim(email)) = ? AND id <> ?')
                    .get(email, target.id))
                    throw new Error(EMAIL_IN_USE);
                if (resultingAgentId &&
                    db
                        .prepare('SELECT 1 FROM agents WHERE lower(trim(email)) = ? AND id <> ?')
                        .get(email, resultingAgentId))
                    throw new Error(PROFILE_EMAIL_IN_USE);
            }
            if (target.role === 'admin' &&
                target.active &&
                (resultingRole !== 'admin' || parsed.data.active === false)) {
                const { c } = db
                    .prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'admin' AND active = 1")
                    .get();
                if (c <= 1)
                    throw new Error('cannot remove the last active admin');
            }
            if (updates.length) {
                db.prepare(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`).run(...args);
            }
            if (resultingAgentId && email !== undefined)
                db.prepare('UPDATE agents SET email = ? WHERE id = ?').run(email, resultingAgentId);
            if (resultingAgentId && parsed.data.name !== undefined && parsed.data.name !== target.name)
                db.prepare('UPDATE agents SET name = ? WHERE id = ?').run(parsed.data.name, resultingAgentId);
            if (requestedLead !== undefined &&
                !setTeamMembership(db, req.user.id, finalAgentId, requestedLead))
                throw new Error('staff_membership_conflict');
            writeStaffAudit(db, req.user.id, target.id, 'updated', {
                role: parsed.data.role,
                active: parsed.data.active,
                agent_id: parsed.data.agent_id,
                team_lead_user_id: requestedLead,
                password_reset: parsed.data.new_password !== undefined,
                email_changed: email !== undefined && email !== target.email ? true : undefined,
            });
            if (updatesReviewerProfile) {
                const current = reviewerReadiness(db, req.params.id, configuredDefaultCapacity(db));
                updateReviewerProfile(db, {
                    reviewerUserId: req.params.id,
                    available: parsed.data.reviewer_available ?? current.available,
                    capacityOverride: current.capacityOverride,
                    groups: parsed.data.reviewer_groups,
                    actorUserId: req.user.id,
                    now: Date.now(),
                });
            }
            if ((parsed.data.role ?? target.role) === 'reviewer' &&
                (parsed.data.active === true || parsed.data.role === 'reviewer' || updatesReviewerProfile)) {
                enqueueReviewerRefill(db, req.params.id, Date.now());
            }
        })();
    }
    catch (error) {
        if (error instanceof Error && error.message === 'staff_actor_forbidden')
            return res.status(403).json({ error: 'administrator access changed; sign in again' });
        if (error instanceof Error && error.message === 'cannot remove the last active admin')
            return res.status(400).json({ error: error.message });
        if (error instanceof Error && error.message === 'staff_membership_conflict')
            return res.status(409).json({ error: 'staff membership changed; retry' });
        if (error instanceof Error && [EMAIL_IN_USE, PROFILE_EMAIL_IN_USE].includes(error.message))
            return res.status(409).json({ error: error.message });
        if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') {
            if (isAgentLinkConstraint(error)) {
                return res.status(409).json({ error: AGENT_ALREADY_LINKED });
            }
            if (error instanceof Error && error.message.includes('users.email'))
                return res.status(409).json({ error: EMAIL_IN_USE });
        }
        throw error;
    }
    res.json({ ok: true });
}));
adminUsersRouter.delete('/admin/users/:id', requireAuth, requireAdmin, (req, res) => deleteStaffRecord(db, 'users', req, res));
adminUsersRouter.delete('/admin/staff/agents/:id', requireAuth, requireAdmin, (req, res) => deleteStaffRecord(db, 'agents', req, res));
