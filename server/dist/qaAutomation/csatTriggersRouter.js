import { Router } from 'express';
import { z } from 'zod';
import { CSAT_COMMENT_LENGTH } from './csatFeedback.js';
import { compileCsatTriggers, csatRulesSchema, readCsatTriggers, saveCsatTriggers, } from './csatTriggers.js';
const edit = z
    .object({
    version: z.number().int().positive().safe(),
    rules: csatRulesSchema,
})
    .strict();
const preview = z
    .object({
    rules: csatRulesSchema,
    comment: z.string().max(CSAT_COMMENT_LENGTH),
    reasons: z.number().int().min(0).max(31),
})
    .strict();
function invalid(res, error) {
    const duplicate = error.issues.some((issue) => issue.message === 'duplicate_phrase');
    return res.status(400).json({ error: duplicate ? 'duplicate_phrase' : 'invalid_input' });
}
/** Mounted behind the same administrator guard as the automation settings. */
export function createCsatTriggersRouter(db) {
    const router = Router();
    router.use((_req, res, next) => {
        res.set('Cache-Control', 'no-store');
        next();
    });
    router.get('/', (_req, res) => res.json(readCsatTriggers(db)));
    router.put('/', (req, res) => {
        const parsed = edit.safeParse(req.body);
        if (!parsed.success)
            return invalid(res, parsed.error);
        const saved = saveCsatTriggers(db, parsed.data, req.user.id);
        if (!saved)
            return res.status(409).json({ error: 'version_conflict' });
        return res.json(saved);
    });
    router.post('/preview', (req, res) => {
        const parsed = preview.safeParse(req.body);
        if (!parsed.success)
            return invalid(res, parsed.error);
        const { rules, comment, reasons } = parsed.data;
        return res.json(compileCsatTriggers(rules)(comment, reasons));
    });
    return router;
}
