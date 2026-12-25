import { Router } from 'express';
import { readContactContext } from '../contactContext/context.js';
import { reviewerCallNumberSql, chatContactColumns, reviewerChatContact, phoneDigits, } from '../contactContext/reviewerContact.js';
const TASK_ID = /^[A-Za-z0-9_-]{1,128}$/u;
const EMPTY = { contact: null, contact_kind: null, classifiers: [] };
function columnExists(db, table, column) {
    return db.prepare(`PRAGMA table_info(${table})`).all().some(({ name }) => name === column);
}
/** CSAT stores one request's paths. The regular catalog groups them by request. */
function catalogClassifiers(raw) {
    if (typeof raw !== 'string')
        return [];
    let groups;
    try {
        groups = JSON.parse(raw);
    }
    catch {
        return [];
    }
    if (!Array.isArray(groups))
        return [];
    const paths = new Set();
    for (const group of groups) {
        for (const item of Array.isArray(group) ? group : [group]) {
            // The HTTP source stores strings, MySQL stores { path }. Ignore other metadata.
            const value = typeof item === 'string' ? item : item?.path;
            if (typeof value !== 'string' || value.length > 16_384)
                continue;
            const path = value.trim().replace(/\s+/gu, ' ');
            if (path)
                paths.add(path);
        }
    }
    return Array.from(paths, (path) => ({ path, note: null }));
}
function catalogContact(db, channel, sourceId) {
    const fetched = readContactContext(db, channel, sourceId) ?? EMPTY;
    if (channel === 'call') {
        const number = columnExists(db, 'call_source_records', 'caller_number')
            ? db
                .prepare(`SELECT ${reviewerCallNumberSql(db)} FROM call_source_records records WHERE records.id=?`)
                .pluck()
                .get(sourceId)
            : fetched.contact_kind === 'phone'
                ? fetched.contact
                : null;
        const contact = phoneDigits(number, null);
        return { contact, contact_kind: contact ? 'phone' : null, classifiers: fetched.classifiers };
    }
    const row = columnExists(db, 'source_interactions', 'channels_json')
        ? db
            .prepare(`SELECT si.channels_json,si.classifiers_json,${chatContactColumns(db)}
                  FROM source_interactions si WHERE si.id=?`)
            .get(sourceId)
        : undefined;
    const resolved = reviewerChatContact(row ?? {
        channels_json: '[]',
        cached_contact: fetched.contact,
        cached_contact_kind: fetched.contact_kind,
    });
    const other = fetched.contact_kind === 'other' ? fetched.contact : null;
    return {
        contact: resolved?.value ?? other,
        contact_kind: resolved?.kind ?? (other ? 'other' : null),
        classifiers: fetched.classifiers.length
            ? fetched.classifiers
            : catalogClassifiers(row?.classifiers_json),
    };
}
/** Customer number and agent classifier for one task: its reviewer or an admin only. */
export function createContactContextRouter(options) {
    const router = Router();
    router.get('/qa/contact-context/:channel/:taskId', (req, res) => {
        res.setHeader('Cache-Control', 'private, no-store');
        if (!req.user)
            return res.status(401).json({ error: 'unauthenticated', code: 'unauthenticated' });
        if (req.user.role !== 'reviewer' && req.user.role !== 'admin')
            return res.status(403).json({ error: 'forbidden', code: 'forbidden' });
        const channel = req.params.channel;
        const taskId = req.params.taskId;
        if ((channel !== 'chat' && channel !== 'call') || !TASK_ID.test(taskId))
            return res.status(400).json({ error: 'invalid_input', code: 'invalid_input' });
        const reviewerOnly = req.user.role === 'reviewer';
        const row = options.db
            .prepare(channel === 'chat'
            ? `SELECT interaction_id source_id FROM chat_qa_tasks
             WHERE id=? ${reviewerOnly ? 'AND reviewer_user_id=?' : ''}`
            : `SELECT source_record_id source_id FROM call_qa_tasks
             WHERE id=? ${reviewerOnly ? 'AND reviewer_user_id=?' : ''}`)
            .get(...(reviewerOnly ? [taskId, req.user.id] : [taskId]));
        if (!row)
            return res.status(404).json({ error: 'not_found', code: 'not_found' });
        return res.json(catalogContact(options.db, channel, row.source_id));
    });
    return router;
}
