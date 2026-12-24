import { z } from 'zod';
import { initialCsatRules } from './csatTriggersDefaults.js';
const reasonSchema = z.enum([
    'rude',
    'closed',
    'ignored',
    'scripted',
    'dismissed',
    'unclear',
    'unresolved',
    'slow',
    'escalation',
    'exclude',
]);
// Normalize individual words only. Offsets always refer to the original UTF-16
// string even if a folded character has a different length.
function fold(word) {
    return word
        .normalize('NFC')
        .toLowerCase()
        .replace(/\p{M}/gu, '')
        .replace(/ə/gu, 'e')
        .replace(/ı/gu, 'i')
        .replace(/ö/gu, 'o')
        .replace(/ü/gu, 'u')
        .replace(/ş|sh|w/gu, 's')
        .replace(/ç|ch/gu, 'c')
        .replace(/ğ|gh/gu, 'g')
        .replace(/kh/gu, 'x')
        .replace(/ё/gu, 'е');
}
function words(text) {
    return Array.from(text.matchAll(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu), (match) => ({
        key: fold(match[0]),
        start: match.index,
        end: match.index + match[0].length,
    }));
}
const ruleSchema = z
    .object({
    phrase: z
        .string()
        .max(120)
        .regex(/^[\p{L}\p{M}\p{N} '’.,!?‐‑–—-]+$/u)
        .refine((phrase) => phrase.length <= 120 &&
        /\p{L}/u.test(phrase) &&
        (phrase.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 2)
        .transform((phrase) => phrase.trim().replace(/ +/gu, ' ')),
    reason: reasonSchema,
})
    .strict();
export const csatRulesSchema = z
    .custom((v) => Array.isArray(v) && v.length <= 500)
    .pipe(z.array(ruleSchema))
    .superRefine((rules, ctx) => {
    const seen = new Set();
    for (const rule of rules) {
        const key = words(rule.phrase)
            .map((word) => word.key)
            .join(' ');
        if (seen.has(key)) {
            ctx.addIssue({ code: 'custom', message: 'duplicate_phrase' });
            return;
        }
        seen.add(key);
    }
});
export function createCsatTriggersSchema(db) {
    db.exec(`CREATE TABLE IF NOT EXISTS qa_csat_triggers (
    id INTEGER PRIMARY KEY CHECK(id=1),
    version INTEGER NOT NULL CHECK(version>=1),
    rules_json TEXT NOT NULL CHECK(json_valid(rules_json) AND json_type(rules_json)='array'),
    updated_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms>=0)
  )`);
    db.prepare(`INSERT OR IGNORE INTO qa_csat_triggers(id,version,rules_json,updated_at_ms)
    VALUES(1,1,?,0)`).run(JSON.stringify(initialCsatRules()));
}
export function readCsatTriggers(db) {
    // A read-only diagnostic can be run on a snapshot predating the additive migration.
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='qa_csat_triggers'").get())
        return { version: 1, rules: initialCsatRules() };
    const row = db.prepare('SELECT version,rules_json FROM qa_csat_triggers WHERE id=1').get();
    if (!row)
        throw new Error('csat_dictionary_unavailable');
    return { version: row.version, rules: csatRulesSchema.parse(JSON.parse(row.rules_json)) };
}
/** One conditional UPDATE protects two admins editing the same revision. */
export function saveCsatTriggers(db, input, actor) {
    const result = db
        .prepare(`UPDATE qa_csat_triggers
    SET version=version+1,rules_json=?,updated_by_user_id=?,updated_at_ms=?
    WHERE id=1 AND version=?`)
        .run(JSON.stringify(input.rules), actor, Date.now(), input.version);
    return result.changes ? { version: input.version + 1, rules: input.rules } : null;
}
const tier = {
    rude: 'high',
    closed: 'high',
    ignored: 'high',
    scripted: 'high',
    dismissed: 'high',
    unclear: 'priority',
    unresolved: 'priority',
    escalation: 'escalation',
    slow: 'standard',
    rating: 'standard',
    exclude: 'standard',
};
const rank = { standard: 0, priority: 1, high: 2, escalation: 3 };
function questionnaire(mask, negated) {
    // All five boxes checked together provide no specific signal.
    if (!Number.isInteger(mask) || mask < 1 || mask >= 31)
        return 'rating';
    const selected = (bits, reason) => (mask & bits) !== 0 && !negated.some((hit) => hit.reason === reason);
    if (selected(8, 'rude'))
        return 'rude';
    if (selected(1, 'unclear'))
        return 'unclear';
    if (selected(2, 'unresolved'))
        return 'unresolved';
    return selected(4 | 16, 'slow') ? 'slow' : 'rating';
}
function negation(tokens, first, last) {
    const previous = tokens[first - 1];
    const next = tokens[last + 1];
    if (previous && ['не', 'not', 'never'].includes(previous.key))
        return { start: previous.start, end: tokens[last].end };
    // Apostrophes split English contractions into two tokens (wasn + t).
    const auxiliary = tokens[first - 2];
    if (previous?.key === 't' &&
        auxiliary &&
        ['wasn', 'weren', 'isn', 'aren', 'didn'].some((word) => auxiliary.key === fold(word)))
        return { start: auxiliary.start, end: tokens[last].end };
    if (next && ['deyil', 'deyildi', 'deyiller', 'olmadi', 'etmedi'].includes(next.key))
        return { start: tokens[first].start, end: next.end };
}
/** Hits are emitted left to right. Collapse overlaps and cap the wire response. */
function highlights(hits, primary) {
    const spans = [];
    for (const { start, end } of hits) {
        const previous = spans.at(-1);
        if (previous && start < previous.end)
            previous.end = Math.max(previous.end, end);
        else
            spans.push({ start, end });
    }
    if (spans.length > 32) {
        // Keep the winning phrase visible even after many lower-priority matches.
        if (primary && spans[31].end <= primary.start) {
            spans[31] = spans.find(({ end }) => end > primary.start);
        }
        spans.length = 32;
    }
    return spans;
}
/** Compile once per batch. Only literal word sequences are indexed, never user regexes. */
export function compileCsatTriggers(rules) {
    const root = { children: new Map() };
    for (const rule of rules) {
        let node = root;
        for (const { key } of words(rule.phrase)) {
            if (!node.children.has(key))
                node.children.set(key, { children: new Map() });
            node = node.children.get(key);
        }
        node.reason = rule.reason;
    }
    return (comment, reasons) => {
        const tokens = words(comment);
        const matches = [];
        const excluded = [];
        const negated = [];
        for (let first = 0; first < tokens.length; first++) {
            let node = root;
            for (let last = first; last < tokens.length; last++) {
                node = node.children.get(tokens[last].key);
                if (!node)
                    break;
                if (!node.reason)
                    continue;
                const span = { start: tokens[first].start, end: tokens[last].end };
                if (node.reason === 'exclude')
                    excluded.push(span);
                else {
                    const negative = negation(tokens, first, last);
                    if (negative)
                        negated.push({ ...negative, reason: node.reason });
                    else
                        matches.push({ ...span, reason: node.reason });
                }
            }
        }
        if (excluded.length || (negated.length && !matches.length))
            return {
                tier: 'standard',
                reason: 'exclude',
                highlights: highlights(excluded.length ? excluded : negated),
            };
        let reason = 'rating';
        for (const hit of matches)
            if (reason === 'rating' || rank[tier[hit.reason]] > rank[tier[reason]])
                reason = hit.reason;
        const primary = matches.find((hit) => hit.reason === reason);
        const selected = questionnaire(reasons, negated);
        if (reason === 'rating' || rank[tier[selected]] > rank[tier[reason]])
            reason = selected;
        return { tier: tier[reason], reason, highlights: highlights(matches, primary) };
    };
}
