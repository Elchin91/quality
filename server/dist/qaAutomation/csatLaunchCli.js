import Database from 'better-sqlite3';
import { realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readCallQaPolicy } from '../callQa/policy.js';
import { createCallQaRuntime } from '../callQa/runtime.js';
import { registerCallQaRuntimeFunctions } from '../callQa/schema.js';
import { MysqlChatSourceClient } from '../chatQa/mysqlSource.js';
import { loadChatSourceConfig } from '../chatQa/sourceConfig.js';
import { refreshConfiguredCsat } from './csatFeed.js';
import { attachExistingSelections } from './csatPriority.js';
import { launchDay, launchState } from './sampleLog.js';
import { runSupplemental } from './supplemental.js';
/** No ordinary draw, reviewer rebalance, source resync or recovery activation.
 * Each successful insert is durable, even if the user loses their SSH session. */
export async function runCsatLaunch(input) {
    const { db, clock, signal } = input;
    const reviewDate = launchDay(clock().getTime());
    const progress = { chat: { state: '', assigned: 0 }, call: { state: '', assigned: 0 } };
    // Alternate the channels at tier boundaries so Mixed never spends the
    // last place on a lower-priority chat just because that job ran first.
    for (let chunk = 0; chunk < 100; chunk++) {
        for (const channel of ['chat', 'call']) {
            const row = progress[channel];
            if (row.state)
                continue;
            signal.throwIfAborted();
            const state = launchState(db, channel, reviewDate, clock().getTime());
            if (state !== 'ready') {
                row.state = state;
                continue;
            }
            if (channel === 'call' && !readCallQaPolicy(db).enabled) {
                row.state = 'calls_disabled';
                continue;
            }
            const other = channel === 'chat' ? 'call' : 'chat';
            const result = await runSupplemental({
                ...input,
                channel,
                reviewDate,
                phase: 'launch',
                coordinateLaunch: !progress[other].state,
            });
            row.assigned += result.assigned;
            if (result.problem)
                row.state = result.problem;
            else if (result.done) {
                const after = launchState(db, channel, reviewDate, clock().getTime());
                row.state = after === 'already_processed' ? 'complete' : 'interrupted';
            }
        }
        if (progress.chat.state && progress.call.state)
            break;
    }
    for (const row of Object.values(progress))
        row.state ||= 'interrupted';
    return { reviewDate, ...progress };
}
async function main() {
    const data = process.env.DATA_DIR;
    if (process.argv.length !== 3 || process.argv[2] !== '--apply' || !data || !isAbsolute(data))
        throw new Error('invalid launch arguments');
    const path = join(data, 'data.db');
    if (realpathSync(path) !== path)
        throw new Error('unsafe data path');
    const db = new Database(path, { fileMustExist: true, timeout: 5000 });
    let chat;
    let calls;
    try {
        registerCallQaRuntimeFunctions(db);
        db.pragma('foreign_keys = ON');
        const status = refreshConfiguredCsat(db, Date.now(), undefined, undefined, true);
        if (status.state !== 'ready' ||
            status.feedbackVersion !== 1 ||
            status.feedbackRows !== status.chat + status.call)
            throw new Error('incomplete CSAT feedback');
        attachExistingSelections(db);
        const result = await runCsatLaunch({
            db,
            clock: () => new Date(),
            signal: AbortSignal.timeout(10 * 60_000),
            chatSource: async () => {
                if (chat)
                    return chat;
                const config = loadChatSourceConfig({ ...process.env, CHAT_SOURCE_BACKEND: 'mysql' });
                if (!config)
                    throw new Error('exact reader unavailable');
                chat = new MysqlChatSourceClient(config);
                return chat;
            },
            prepareCall: async (request) => {
                calls ??= createCallQaRuntime({
                    db,
                    uploadsRoot: join(data, 'uploads'),
                    env: process.env,
                    startCacheMaintenance: false,
                });
                await calls.automation.prepareSelectedCallRecording(request);
            },
        });
        console.log('CSAT_RESULT ' + JSON.stringify(result));
    }
    finally {
        await Promise.allSettled([chat?.close(), calls?.close()]);
        db.close();
    }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch(() => {
        console.error('csat_launch_failed');
        process.exitCode = 1;
    });
}
