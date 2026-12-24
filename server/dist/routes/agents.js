import { Router } from 'express';
import { z } from 'zod';
import { nanoid } from 'nanoid';
import { db } from '../db.js';
import { deleteStaffRecord } from '../users/staffRemoval.js';
import { canonicalAgentId, canonicalAgentSql, possibleProfileCollision, relatedAgentIds, } from '../users/profileLinks.js';
export const agentsRouter = Router();
const agentShape = z.object({
    name: z.string().trim().min(1).max(200),
    email: z.string().trim().toLowerCase().email().max(254).optional().or(z.literal('')),
    avatar_url: z.string().url().optional().or(z.literal('')),
});
function conflict(profile, id) {
    if (possibleProfileCollision(db, profile.name, id))
        return true;
    if (!profile.email)
        return false;
    return !!db
        .prepare(`SELECT 1 FROM agents WHERE lower(trim(email))=? AND ${canonicalAgentSql(db, 'agents.id')} IS NOT ?
    UNION ALL SELECT 1 FROM users WHERE lower(trim(email))=? AND (agent_id IS NULL OR agent_id IS NOT ?) LIMIT 1`)
        .get(profile.email, id ?? null, profile.email, id ?? null);
}
agentsRouter.get('/agents', (_req, res) => {
    const rows = db
        .prepare(`SELECT a.*, COALESCE(s.eval_count,0) AS eval_count, COALESCE(s.avg_score,0) AS avg_score
         FROM agents a
         LEFT JOIN (
           SELECT ${canonicalAgentSql(db, 'e.agent_id')} AS owner, COUNT(e.id) AS eval_count, AVG(e.score) AS avg_score
           FROM evaluations e GROUP BY owner
         ) s ON s.owner=a.id
         WHERE ${canonicalAgentSql(db, 'a.id')}=a.id
         ORDER BY a.created_at DESC`)
        .all();
    res.json(rows);
});
agentsRouter.get('/agents/:id', (req, res) => {
    const agentIds = relatedAgentIds(db, req.params.id);
    const agentId = agentIds[0];
    const a = db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId);
    if (!a)
        return res.status(404).json({ error: 'not found' });
    const evals = db
        .prepare(`SELECT id, score, type, summary, created_at
         FROM evaluations e WHERE e.agent_id IN (${agentIds.map(() => '?').join(',')}) ORDER BY created_at DESC LIMIT 50`)
        .all(...agentIds);
    res.json({ ...a, evaluations: evals });
});
agentsRouter.post('/agents', (req, res) => {
    const parsed = agentShape.safeParse(req.body);
    if (!parsed.success)
        return res.status(400).json({ error: parsed.error.message });
    const id = nanoid(12);
    const created = db
        .transaction(() => {
        if (conflict(parsed.data))
            return false;
        db.prepare(`INSERT INTO agents (id, name, email, avatar_url, created_at) VALUES (?, ?, ?, ?, ?)`).run(id, parsed.data.name, parsed.data.email || null, parsed.data.avatar_url || null, Date.now());
        return true;
    })
        .immediate();
    if (!created)
        return res.status(409).json({ error: 'existing profile must be selected' });
    res.json({ id, ...parsed.data });
});
agentsRouter.put('/agents/:id', (req, res) => {
    const parsed = agentShape.safeParse(req.body);
    if (!parsed.success)
        return res.status(400).json({ error: parsed.error.message });
    const r = db
        .transaction(() => {
        if (canonicalAgentId(db, req.params.id) !== req.params.id ||
            conflict(parsed.data, req.params.id))
            return null;
        return db
            .prepare(`UPDATE agents SET name = ?, email = ?, avatar_url = ? WHERE id = ?`)
            .run(parsed.data.name, parsed.data.email || null, parsed.data.avatar_url || null, req.params.id);
    })
        .immediate();
    if (!r)
        return res.status(409).json({ error: 'existing profile must be selected' });
    if (!r.changes)
        return res.status(404).json({ error: 'not found' });
    res.json({ id: req.params.id, ...parsed.data });
});
agentsRouter.delete('/agents/:id', (req, res) => deleteStaffRecord(db, 'agents', req, res, true));
