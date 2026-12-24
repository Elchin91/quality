import { MysqlChatSourceClient } from './mysqlSource.js';
import { loadChatSourceConfig } from './sourceConfig.js';
/** Exact reads always use the reporting request and its one message-conversation ID.
 * An installation using the HTTP catalog can keep its existing regular read path. */
export function createRatedChatSource(env, ordinary, create = (config) => new MysqlChatSourceClient(config)) {
    let dedicated = null;
    let closed = false;
    return {
        async get() {
            if (closed)
                return null;
            if (dedicated)
                return dedicated;
            const primary = await ordinary();
            if (closed)
                return null;
            if (primary?.listRatedRequests && primary.loadRatedConversation)
                return primary;
            if (env.CHAT_SOURCE_BACKEND?.trim() === 'mysql')
                return null;
            try {
                const config = loadChatSourceConfig({ ...env, CHAT_SOURCE_BACKEND: 'mysql' });
                if (!config)
                    return null;
                dedicated ??= create(config);
                return dedicated;
            }
            catch {
                return null;
            }
        },
        async close() {
            closed = true;
            await dedicated?.close();
            dedicated = null;
        },
    };
}
