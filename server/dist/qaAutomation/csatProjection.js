import Database from 'better-sqlite3';
import { closeSync, lstatSync, openSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createCsatSchema, CSAT_PROJECTION, csatStatus, refreshCsat } from './csatFeed.js';
function requireDirectory(path) {
    if (!isAbsolute(path) || !lstatSync(path).isDirectory() || realpathSync(path) !== path)
        throw new Error('invalid feed location');
}
export function publishCsat(source, output, now) {
    requireDirectory(source);
    requireDirectory(output);
    if (source === output)
        throw new Error('separate directories required');
    const path = join(output, CSAT_PROJECTION);
    try {
        closeSync(openSync(path, 'wx', 0o600));
    }
    catch (error) {
        if (error.code !== 'EEXIST')
            throw error;
    }
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0)
        throw new Error('invalid feed permissions');
    const db = new Database(path, { fileMustExist: true, timeout: 3000 });
    try {
        db.pragma('trusted_schema=OFF');
        db.pragma('secure_delete=ON');
        createCsatSchema(db);
        return refreshCsat(db, now, source, true);
    }
    finally {
        db.close();
    }
}
function main() {
    const mode = process.argv[2];
    if (!['--once', '--serve', '--health'].includes(mode) || process.argv.length !== 3)
        throw new Error('invalid feed command');
    process.umask(0o077);
    const dir = '/output';
    if (mode === '--health') {
        const db = new Database(join(dir, CSAT_PROJECTION), { readonly: true, fileMustExist: true });
        try {
            const now = Date.now();
            const status = csatStatus(db, now);
            console.log(JSON.stringify(status));
            if (status.state !== 'ready' || !status.attemptedAt || now - status.attemptedAt > 15 * 60000)
                process.exitCode = 1;
        }
        finally {
            db.close();
        }
        return;
    }
    const update = () => {
        const status = publishCsat('/source', dir, Date.now());
        console.log(JSON.stringify(status));
        if (mode === '--once' && status.state !== 'ready')
            process.exitCode = 1;
    };
    update();
    if (mode === '--serve')
        setInterval(() => {
            try {
                update();
            }
            catch {
                console.error('Could not update the private CSAT feed');
            }
        }, 5 * 60_000);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        main();
    }
    catch {
        console.error('Could not open the private CSAT feed');
        process.exitCode = 1;
    }
}
