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
import { launchDay, launchState } from './sampleLog.js';
import { runSupplemental } from './supplemental.js';
/** No ordinary draw, reviewer rebalance, source resync or recovery activation.
 * Each successful insert is durable, even if the user loses their SSH session. */
export async function runCsatLaunch(input) {
    const { db, clock, signal } = input;
    const reviewDate = launchDay(clock().getTime());
    async function issue(channel) {
        let assigned = 0;
        for (let chunk = 0; chunk < 100; chunk++) {
            signal.throwIfAborted();
            const state = launchState(db, channel, reviewDate, clock().getTime());
            if (state !== 'ready')
                return { state, assigned };
            if (channel === 'call' && !readCallQaPolicy(db).enabled)
                return { state: 'calls_disabled', assigned };
            const result = await runSupplemental({ ...input, channel, reviewDate, phase: 'launch' });
            assigned += result.assigned;
            if (result.problem)
                return { state: result.problem, assigned };
            if (result.done) {
                const after = launchState(db, channel, reviewDate, clock().getTime());
                return { state: after === 'already_processed' ? 'complete' : 'interrupted', assigned };
            }
        }
        return { state: 'interrupted', assigned };
    }
    const chat = await issue('chat');
    const call = await issue('call');
    return { reviewDate, chat, call };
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
        refreshConfiguredCsat(db, Date.now(), undefined, undefined, true);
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
