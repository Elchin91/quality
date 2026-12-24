import Database from 'better-sqlite3';
import { existsSync, readFileSync, lstatSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { bakuReviewDay } from './reviewWindow.js';
import { bakuMonth, bakuMonthBounds } from './types.js';
import { EMPTY_FEEDBACK, ensureFeedbackStorage, maskCsatComment, projectionFeedback, purgeFeedback, saveFeedback, sourceFeedback, } from './csatFeedback.js';
const VIEW = 'dlh.market_research_landing.vw_m10_service_csat_realtime_dashboard';
const FORMAT = 'm10-service-csat-details-v1';
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const STALE_MS = 3 * 3600_000;
const RETRY_MS = 5 * 60_000;
export const CSAT_PROJECTION = 'quality-csat.db';
export function createCsatSchema(db) {
    db.exec(`
    CREATE TABLE IF NOT EXISTS qa_csat_ratings (
      request_id TEXT PRIMARY KEY, channel TEXT NOT NULL CHECK(channel IN ('chat','call')),
      survey_date TEXT NOT NULL, rating INTEGER NOT NULL CHECK(rating IN (1,2,3))
    );
    CREATE INDEX IF NOT EXISTS qa_csat_channel_day ON qa_csat_ratings(channel,survey_date);
    CREATE TABLE IF NOT EXISTS qa_csat_status (
      id INTEGER PRIMARY KEY CHECK(id=1), attempted_at INTEGER, refreshed_at INTEGER,
      state TEXT NOT NULL, chat INTEGER NOT NULL, call INTEGER NOT NULL
    );
  `);
    ensureFeedbackStorage(db);
}
export function csatStatus(db, now) {
    const row = db
        .prepare('SELECT state,attempted_at attemptedAt,refreshed_at refreshedAt,chat,call FROM qa_csat_status WHERE id=1')
        .get();
    if (!row)
        return { state: 'unconfigured', attemptedAt: null, refreshedAt: null, chat: 0, call: 0 };
    if (row.state === 'ready' && row.refreshedAt && now - row.refreshedAt > STALE_MS)
        row.state = 'stale';
    return row;
}
export function csatRatings(db, channel, month) {
    bakuMonthBounds(month);
    // A response can arrive the following month. The contact date is checked
    // independently in the source, never inferred from the survey day.
    return db
        .prepare(`SELECT request_id requestId,rating,survey_date surveyDate FROM qa_csat_ratings
    WHERE channel=? AND survey_date>=? ORDER BY survey_date,request_id`)
        .all(channel, month + '-01');
}
class SnapshotFailure extends Error {
    state;
    constructor(state) {
        super(state);
        this.state = state;
    }
}
function upstreamFailed(dir, at) {
    const marker = join(dir, 'refresh-error.json');
    try {
        const stat = lstatSync(marker);
        if (!stat.isFile() || stat.size > 4096)
            return true;
        const failure = JSON.parse(readFileSync(marker, 'utf8'));
        const failedAt = Date.parse(failure.at);
        return !Number.isFinite(failedAt) || failedAt > at;
    }
    catch (error) {
        return error.code !== 'ENOENT';
    }
}
function checkedAnswer(row, today, max) {
    if (typeof row.requestId !== 'string' ||
        !UUID.test(row.requestId) ||
        !Number.isInteger(row.rating) ||
        row.rating < 1 ||
        row.rating > max ||
        !['chat', 'call'].includes(row.channel) ||
        typeof row.surveyDate !== 'string' ||
        row.surveyDate > today)
        throw new SnapshotFailure('invalid');
    bakuReviewDay(row.surveyDate);
    row.requestId = row.requestId.toLowerCase();
    if (typeof row.comment !== 'string' ||
        !Number.isInteger(row.reasons) ||
        row.reasons < 0 ||
        row.reasons > 31)
        throw new SnapshotFailure('invalid');
    row.comment = maskCsatComment(row.comment);
}
/** The web service sees only the low ratings and their masked feedback. */
function projection(dir, now, previous, from) {
    if (!isAbsolute(dir))
        throw new SnapshotFailure('invalid');
    const path = join(dir, CSAT_PROJECTION);
    if (!lstatSync(path).isFile())
        throw new SnapshotFailure('invalid');
    const src = new Database(path, { readonly: true, fileMustExist: true, timeout: 1000 });
    try {
        src.pragma('query_only=ON');
        src.pragma('trusted_schema=OFF');
        return src.transaction(() => {
            const meta = csatStatus(src, now);
            const { refreshedAt: at, attemptedAt: attempt } = meta;
            if (!['unavailable', 'invalid', 'incomplete', 'upstream_error', 'ready', 'stale'].includes(meta.state) ||
                !attempt ||
                !Number.isSafeInteger(attempt) ||
                attempt > now + RETRY_MS)
                throw new SnapshotFailure('invalid');
            if (!at)
                throw new SnapshotFailure(['ready', 'stale'].includes(meta.state) ? 'incomplete' : meta.state);
            if (!Number.isSafeInteger(at) || at < 0 || at > attempt + RETRY_MS)
                throw new SnapshotFailure('invalid');
            if ((previous.refreshedAt ?? 0) > at)
                throw new SnapshotFailure('incomplete');
            const today = new Date(now + 4 * 3600000).toISOString().slice(0, 10);
            const all = new Map();
            const counts = { chat: 0, call: 0 };
            const { feedbackVersion, feedbackRows } = projectionFeedback(src);
            if (feedbackVersion && feedbackRows !== meta.chat + meta.call)
                throw new SnapshotFailure('incomplete');
            for (const row of src
                .prepare(`SELECT r.request_id requestId,r.channel,r.survey_date surveyDate,r.rating,
             ${feedbackVersion ? 'f.comment, f.reasons' : EMPTY_FEEDBACK}
           FROM qa_csat_ratings r
           ${feedbackVersion ? 'JOIN qa_csat_feedback f ON f.request_id=r.request_id' : ''}`)
                .iterate()) {
                checkedAnswer(row, today, 3);
                counts[row.channel]++;
                if (row.surveyDate < from)
                    continue;
                if (all.has(row.requestId))
                    throw new SnapshotFailure('invalid');
                all.set(row.requestId, row);
            }
            if (counts.chat !== meta.chat || counts.call !== meta.call)
                throw new SnapshotFailure('incomplete');
            const state = now - attempt > 3 * RETRY_MS ? 'unavailable' : meta.state;
            return { at, all, state, feedbackVersion };
        })();
    }
    catch (error) {
        if (error instanceof SnapshotFailure)
            throw error;
        throw new SnapshotFailure('invalid');
    }
    finally {
        src.close();
    }
}
function snapshot(dir, now, previous, from) {
    if (!dir)
        throw new SnapshotFailure('unconfigured');
    if (!isAbsolute(dir))
        throw new SnapshotFailure('invalid');
    // Open by path on every refresh: the CSAT process atomically renames its database.
    const src = new Database(join(dir, 'trino.db'), {
        readonly: true,
        fileMustExist: true,
        timeout: 1000,
    });
    try {
        src.pragma('query_only=ON');
        src.pragma('trusted_schema=OFF');
        const metadata = Object.fromEntries(src
            .prepare(`SELECT key,value FROM metadata
      WHERE key IN ('source','format','refreshed_at','row_count')`)
            .all().map((x) => [x.key, x.value]));
        const at = Date.parse(metadata.refreshed_at);
        if (metadata.source !== VIEW ||
            metadata.format !== FORMAT ||
            !Number.isSafeInteger(at) ||
            at > now + 5 * 60_000 ||
            !/^[1-9]\d*$/.test(metadata.row_count))
            throw new SnapshotFailure('invalid');
        if ((previous.refreshedAt ?? 0) > at ||
            src.prepare('SELECT count(*) FROM facts').pluck().get() !== Number(metadata.row_count) ||
            !src.prepare('SELECT 1 FROM facts WHERE rating IS NOT NULL LIMIT 1').get())
            throw new SnapshotFailure('incomplete');
        const all = new Map();
        const today = new Date(now + 4 * 3600000).toISOString().slice(0, 10);
        const feedback = sourceFeedback(src);
        const rows = src
            .prepare(`SELECT request_id requestId,day surveyDate,rating,${feedback.sql},
      CASE channel WHEN 'Çat' THEN 'chat' ELSE 'call' END channel FROM facts
      WHERE day>=? AND channel IN ('Çat','Zəng mərkəzi') AND rating IS NOT NULL`)
            .iterate(from);
        for (const row of rows) {
            checkedAnswer(row, today, 5);
            if (all.has(row.requestId))
                throw new SnapshotFailure('invalid');
            all.set(row.requestId, row);
        }
        return {
            at,
            all,
            state: upstreamFailed(dir, at) ? 'upstream_error' : 'ready',
            feedbackVersion: feedback.version,
        };
    }
    catch (error) {
        if (error instanceof SnapshotFailure)
            throw error;
        throw new SnapshotFailure('invalid');
    }
    finally {
        src.close();
    }
}
/** Keep ratings and sanitized feedback for the same two survey months. */
export function refreshCsat(db, now, dir = process.env.QUALITY_CSAT_DIR ?? '', force = false, mode = 'source') {
    const previous = csatStatus(db, now);
    if (!force &&
        previous.attemptedAt &&
        now - previous.attemptedAt >= 0 &&
        now - previous.attemptedAt < RETRY_MS)
        return previous;
    const from = bakuMonth(bakuMonthBounds(bakuMonth(now)).start - 1) + '-01';
    ensureFeedbackStorage(db);
    const save = db.prepare(`INSERT OR REPLACE INTO qa_csat_status(id,state,attempted_at,refreshed_at,chat,call)
    VALUES(1,@state,@attemptedAt,@refreshedAt,@chat,@call)`);
    try {
        const read = mode === 'projection' ? projection : snapshot;
        const { at, all, state, feedbackVersion } = read(dir, now, previous, from);
        const counts = { chat: 0, call: 0 };
        const pending = new Map();
        for (const answer of all.values()) {
            if (answer.rating > 3)
                continue;
            pending.set(answer.requestId, answer);
            counts[answer.channel]++;
        }
        const feedbackRows = db
            .transaction(() => {
            const current = csatStatus(db, now);
            if ((current.refreshedAt ?? 0) > at)
                throw new SnapshotFailure('incomplete');
            const remove = [];
            const validate = mode !== 'projection' || current.refreshedAt === at;
            for (const row of db
                .prepare('SELECT request_id requestId,channel,survey_date surveyDate,rating FROM qa_csat_ratings')
                .iterate()) {
                const next = all.get(row.requestId);
                if (validate && row.surveyDate >= from && next?.channel !== row.channel)
                    throw new SnapshotFailure('incomplete');
                if (next?.channel === row.channel &&
                    next.surveyDate === row.surveyDate &&
                    next.rating === row.rating)
                    pending.delete(row.requestId);
                else
                    remove.push(row.requestId);
            }
            // Avoid rewriting the whole monthly selection on every heartbeat.
            const drop = db.prepare('DELETE FROM qa_csat_ratings WHERE request_id=?');
            for (const id of remove)
                drop.run(id);
            const add = db.prepare('INSERT INTO qa_csat_ratings(request_id,channel,survey_date,rating) VALUES(@requestId,@channel,@surveyDate,@rating)');
            for (const answer of pending.values())
                add.run(answer);
            const rows = saveFeedback(db, all);
            if (rows !== counts.chat + counts.call)
                throw new SnapshotFailure('incomplete');
            if (mode === 'publish' && db.pragma('user_version', { simple: true }) !== feedbackVersion)
                db.pragma(`user_version=${feedbackVersion}`);
            save.run({
                state,
                attemptedAt: now,
                refreshedAt: at,
                ...counts,
            });
            return rows;
        })
            .immediate();
        return { ...csatStatus(db, now), feedbackVersion, feedbackRows };
    }
    catch (error) {
        db.transaction(() => {
            const current = csatStatus(db, now);
            // A publisher outage must not extend the private retention window.
            if (db.prepare('DELETE FROM qa_csat_ratings WHERE survey_date<?').run(from).changes) {
                purgeFeedback(db);
                const count = db.prepare('SELECT COUNT(*) FROM qa_csat_ratings WHERE channel=?').pluck();
                current.chat = Number(count.get('chat'));
                current.call = Number(count.get('call'));
            }
            save.run({
                ...current,
                attemptedAt: now,
                state: error instanceof SnapshotFailure ? error.state : 'unavailable',
            });
        }).immediate();
    }
    return csatStatus(db, now);
}
export function refreshConfiguredCsat(db, now, source = process.env.QUALITY_CSAT_DIR, projected = process.env.QUALITY_CSAT_FEED_DIR ??
    (process.env.DATA_DIR === '/var/lib/agentscore-storage/data'
        ? '/var/lib/agentscore-storage/csat-feed'
        : ''), force = false) {
    if (source)
        return refreshCsat(db, now, source, force);
    if (projected && (existsSync(projected) || csatStatus(db, now).attemptedAt))
        return refreshCsat(db, now, projected, force, 'projection');
    return csatStatus(db, now);
}
