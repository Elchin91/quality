import Database from 'better-sqlite3';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { availableCallCandidates } from '../callQa/candidates.js';
import { MysqlChatSourceClient } from '../chatQa/mysqlSource.js';
import { listRatedChatCandidates } from '../chatQa/ratedRequest.js';
import { loadChatSourceConfig } from '../chatQa/sourceConfig.js';
import { isChatRequestId } from '../chatQa/sourceRequestIdentity.js';
import { csatRatings, refreshConfiguredCsat } from './csatFeed.js';
import { FEEDBACK_COLUMNS } from './csatFeedback.js';
import { bakuReviewDay, previousBakuDay } from './reviewWindow.js';
/** Counts only. Availability here precedes the on-demand 5+5 and audio checks.
 * The same exact reader and task exclusions are used as in the morning delivery. */
export async function checkCsatCoverage(db, source, through, signal) {
    const end = bakuReviewDay(through).end;
    const month = through.slice(0, 7);
    const first = month + '-01';
    const start = bakuReviewDay(first).start;
    // A late response can arrive after midnight, even on the first day of the next month.
    const ids = (channel) => csatRatings(db, channel, month).map((r) => r.requestId);
    const callIds = new Set(ids('call'));
    const records = db
        .prepare(`SELECT substr(lower(source_ref),15) requestId,count(*) n,min(baku_date) day
    FROM call_source_records WHERE lower(source_ref) IN
     (SELECT 'calls-request:'||value FROM json_each(?)) GROUP BY lower(source_ref)`)
        .all(JSON.stringify([...callIds]));
    const unique = records.filter((row) => row.n === 1);
    const calls = new Set(unique.filter((row) => row.day >= first && row.day <= through).map((row) => row.requestId));
    const agents = db
        .prepare("SELECT agent_id FROM users WHERE role='agent' AND active=1 AND agent_id IS NOT NULL")
        .pluck()
        .all();
    const available = availableCallCandidates(db, {
        first,
        last: through,
        rated: true,
        agents,
    }).filter((r) => r.request_id && calls.has(r.request_id));
    const call = {
        received: callIds.size,
        matched: unique.length,
        unresolved: callIds.size - unique.length,
        outsideContactWindow: unique.length - calls.size,
        available: available.length,
        alreadyStored: available.filter((r) => r.recording_status === 'ready').length,
    };
    const chatIds = ids('chat');
    const base = { through, call };
    if (!chatIds.length)
        return {
            ...base,
            chat: { received: 0, matched: 0, unresolved: 0, available: 0, conversations: 0 },
        };
    if (!source?.listRatedRequests || !source.loadRatedConversation)
        return { ...base, chat: { received: chatIds.length, error: 'exact_reader_unavailable' } };
    try {
        const supported = chatIds.filter(isChatRequestId);
        const rows = await source.listRatedRequests(supported, signal);
        const inside = rows.filter((row) => row.completedAt && row.completedAt.getTime() >= start && row.completedAt.getTime() < end);
        const metadata = {
            listRatedRequests: async () => inside,
            loadRatedConversation: source.loadRatedConversation.bind(source),
            loadConversation: source.loadConversation.bind(source),
            listCompletedConversations: source.listCompletedConversations.bind(source),
            preflight: source.preflight.bind(source),
            close: async () => { },
        };
        const candidates = await listRatedChatCandidates({
            db,
            source: metadata,
            signal,
            requestIds: supported,
        });
        const keys = new Set(candidates.map((c) => c.requestId));
        const conversations = new Set(inside.filter((r) => keys.has(r.requestId)).map((r) => r.conversationId));
        return {
            ...base,
            chat: {
                received: chatIds.length,
                matched: rows.length,
                unresolved: chatIds.length - rows.length,
                outsideContactWindow: rows.length - inside.length,
                available: candidates.length,
                conversations: conversations.size,
            },
        };
    }
    catch {
        return { ...base, chat: { received: chatIds.length, error: 'exact_read_failed' } };
    }
}
/** A read-only preview must never target the main tables, including on an older Quality DB. */
export function prepareCsatPreview(db) {
    db.pragma('temp_store=MEMORY');
    db.exec(`CREATE TEMP TABLE qa_csat_ratings AS SELECT * FROM main.qa_csat_ratings LIMIT 0;
    CREATE TEMP TABLE qa_csat_status AS SELECT * FROM main.qa_csat_status LIMIT 0;
    CREATE TEMP TABLE qa_csat_feedback ${FEEDBACK_COLUMNS};`);
}
async function main() {
    const { values } = parseArgs({
        strict: true,
        allowPositionals: false,
        options: {
            db: { type: 'string' },
            through: { type: 'string' },
            preview: { type: 'boolean' },
            'import-only': { type: 'boolean' },
        },
    });
    if (!values.db || (values['import-only'] && (values.preview || values.through)))
        throw new Error();
    const now = Date.now(), yesterday = previousBakuDay(now).date;
    const through = values.through ?? yesterday;
    if (through > yesterday)
        throw new Error();
    bakuReviewDay(through);
    const db = new Database(values.db, {
        fileMustExist: true,
        readonly: !!values.preview,
        timeout: 5000,
    });
    let source = null;
    try {
        if (values.preview)
            prepareCsatPreview(db);
        const status = refreshConfiguredCsat(db, now, undefined, undefined, true);
        if (status.state !== 'ready' || values['import-only']) {
            console.log(JSON.stringify({ status }));
            if (status.state !== 'ready')
                process.exitCode = 1;
            return;
        }
        db.pragma('query_only=ON');
        try {
            const config = loadChatSourceConfig({ ...process.env, CHAT_SOURCE_BACKEND: 'mysql' });
            if (config)
                source = new MysqlChatSourceClient(config);
        }
        catch {
            source = null;
        }
        const coverage = await checkCsatCoverage(db, source, through, AbortSignal.timeout(120000));
        console.log(JSON.stringify({ status, coverage }));
        if ('error' in coverage.chat ||
            (coverage.call.received > 0 && !coverage.call.matched) ||
            (coverage.chat.received > 0 && !coverage.chat.matched))
            process.exitCode = 2;
    }
    finally {
        await source?.close();
        db.close();
    }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch(() => {
        console.error('csat_check_failed');
        process.exitCode = 1;
    });
}
