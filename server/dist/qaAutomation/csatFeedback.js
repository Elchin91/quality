export const FEEDBACK_COLUMNS = `(
  request_id TEXT PRIMARY KEY, comment TEXT NOT NULL,
  reasons INTEGER NOT NULL CHECK(typeof(reasons)='integer' AND reasons BETWEEN 0 AND 31)
)`;
export const CSAT_COMMENT_LENGTH = 1500;
const REDACTED = '[…]';
const URL = /(?:[a-z][a-z\d+.-]{1,20}:\/\/|www\.|(?:[\p{L}\d-]{1,63}\.){1,8}[\p{L}]{2,24}(?=[/:?#!,.)]|\s|$))[^\s<>]*/giu;
const EMAIL = /[^\s@<>]{1,128}@[^\s@<>]+/gu;
const CREDENTIAL = /\b(?:authorization|bearer|(?:api|private)[ _-]?key|access[ _-]?token|token|password|passwd|(?:client[ _-]?)?secret)\b["']?\s*(?:is\s+|[:=]\s*)?(?:(?:bearer|basic)\s+)?(?:"[^"]*"|'[^']*'|[^\s,;|]+)/giu;
const SECRET = /(?<![\p{L}\p{N}])(?:(?:pin|otp|sms|f[iıİ]n)(?:[ -]?(?:kod[ui]?|code|код))?|cvv2?|cvc2?|şifrə(?:m)?|sifre|təsdiq kodu|пароль|код подтверждения|(?:request|account|client|customer|user|transaction|müştəri|клиент[а]?)?[ _-]?id|iban|passport|паспорт|hesab|vöen)(?![\p{L}\p{N}])["']?\s*(?:is\s+|[:=#№-]\s*)?(?:"[^"]*"|'[^']*'|[^\s,;|]+)/giu;
const ACCOUNT = /(?<![a-z\d])[a-z]{2}\d{2}(?:[ -]?[a-z\d]{4}){3,7}(?:[ -]?[a-z\d]{1,3})?(?![a-z\d])/giu;
const NAMED_ID = /\b(?:client|user|customer|cust|account|acc|request|transaction|fin)[_-][a-z0-9_-]{4,}/giu;
const LONG_ID = /(?<![\p{L}\p{N}_-])(?=[\p{L}\p{N}_-]{6,})(?=[\p{L}_-]*\p{N})(?=[\p{N}_-]*\p{L})[\p{L}\p{N}_-]+/gu;
const NUMBER = /(?:\+?\p{Nd}[\s()./–—-]*){5,}\p{Nd}|\p{Nd}{4,}/gu;
/** Mask before storage, including invalid card numbers. Keep short waiting times and scores. */
export function maskCsatComment(value) {
    if (typeof value !== 'string' || value.length > 65536)
        return '';
    const text = value
        .normalize('NFKC')
        .replaceAll('[...]', REDACTED)
        .replace(/[\p{Cf}\p{Cs}]/gu, '')
        .replace(/[\p{Cc}\s]+/gu, ' ')
        .replace(EMAIL, REDACTED)
        .replace(URL, REDACTED)
        .replace(ACCOUNT, REDACTED)
        .replace(CREDENTIAL, REDACTED)
        .replace(NAMED_ID, REDACTED)
        .replace(LONG_ID, REDACTED)
        .replace(NUMBER, REDACTED)
        .replace(SECRET, REDACTED)
        .replace(/[a-z\d_-]{32,}/giu, REDACTED)
        .trim();
    const end = CSAT_COMMENT_LENGTH;
    const last = text.charCodeAt(end - 1);
    return text.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end).trimEnd();
}
// The source stores flags as strings, not necessarily booleans. Only these negative
// answers are admitted. No raw JSON or answer text is returned to the publisher.
const REASON_MASK = [1, 2, 3, 4, 5]
    .map((n) => {
    const path = `'$."cc_reason${n}(-)"'`;
    return `CASE WHEN json_type(raw_json,${path}) IN ('true','integer','text')
    AND lower(trim(CAST(json_extract(raw_json,${path}) AS TEXT),char(9,10,13,32)))
      NOT IN ('','0','no','n','false','null') THEN ${1 << (n - 1)} ELSE 0 END`;
})
    .join(' + ');
export const EMPTY_FEEDBACK = "'' AS comment, 0 AS reasons";
/** A standalone importer may encounter the previous four-column cache before API startup. */
export function ensureFeedbackStorage(db) {
    if (db.prepare('PRAGMA table_info(qa_csat_feedback)').get())
        return;
    db.transaction(() => {
        db.exec(`CREATE TABLE IF NOT EXISTS qa_csat_feedback ${FEEDBACK_COLUMNS};
      INSERT OR IGNORE INTO qa_csat_feedback(request_id,comment,reasons)
      SELECT request_id,'',0 FROM qa_csat_ratings`);
    })();
}
export function sourceFeedback(db) {
    const columns = new Set(db.pragma('table_info(facts)').map((r) => r.name));
    if (!columns.has('comment') || !columns.has('raw_json'))
        return { version: 0, sql: EMPTY_FEEDBACK };
    return {
        version: 1,
        sql: `CASE WHEN rating IN (1,2,3) AND typeof(comment)='text'
      AND length(CAST(comment AS BLOB))<=65536 THEN comment ELSE '' END AS comment,
      CASE WHEN rating IN (1,2,3) AND typeof(raw_json)='text' AND json_valid(raw_json)
        THEN ${REASON_MASK} ELSE 0 END AS reasons`,
    };
}
/** user_version is reserved here only on the publisher's private database.
 * Adding empty tables during an upgrade is not evidence of a complete import. */
export function projectionFeedback(db) {
    const version = db.pragma('user_version', { simple: true });
    const exists = db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='qa_csat_feedback'")
        .get();
    const feedbackRows = exists
        ? Number(db.prepare('SELECT COUNT(*) FROM qa_csat_feedback').pluck().get())
        : 0;
    return { feedbackVersion: version === 1 ? 1 : 0, feedbackRows };
}
export function saveFeedback(db, answers) {
    const upsert = db.prepare(`INSERT INTO qa_csat_feedback(request_id,comment,reasons)
    VALUES(?,?,?) ON CONFLICT(request_id) DO UPDATE
    SET comment=excluded.comment,reasons=excluded.reasons
    WHERE qa_csat_feedback.comment<>excluded.comment OR qa_csat_feedback.reasons<>excluded.reasons`);
    purgeFeedback(db);
    for (const [id, row] of answers) {
        if (row.rating <= 3)
            upsert.run(id, row.comment, row.reasons);
    }
    return Number(db.prepare('SELECT COUNT(*) FROM qa_csat_feedback').pluck().get());
}
export function purgeFeedback(db) {
    db.prepare(`DELETE FROM qa_csat_feedback WHERE NOT EXISTS
    (SELECT 1 FROM qa_csat_ratings WHERE request_id=qa_csat_feedback.request_id)`).run();
}
