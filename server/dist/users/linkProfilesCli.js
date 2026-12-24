import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { registerCallQaValidationFunctions } from '../callQa/schema.js';
import { applyProfileLinks, planProfileLinks } from './linkProfiles.js';
const usage = 'Usage: linkProfilesCli --db existing.db --input pairs.json (--dry-run | --apply --confirm fingerprint --backup new.db)';
function options(argv) {
    const values = new Map();
    let mode = null;
    for (let index = 0; index < argv.length; index++) {
        const arg = argv[index];
        if (arg === '--dry-run' || arg === '--apply') {
            if (mode)
                throw new Error(usage);
            mode = arg === '--apply' ? 'apply' : 'dry-run';
        }
        else {
            if (!['--db', '--input', '--backup', '--confirm'].includes(arg) || values.has(arg))
                throw new Error(usage);
            const value = argv[++index];
            if (!value || value.startsWith('--'))
                throw new Error(usage);
            values.set(arg, value);
        }
    }
    const file = values.get('--db'), input = values.get('--input');
    const backup = values.get('--backup'), confirmation = values.get('--confirm') ?? '';
    if (!file ||
        !input ||
        !mode ||
        (mode === 'apply'
            ? !backup || !/^[0-9a-f]{64}$/.test(confirmation)
            : !!(backup || confirmation)))
        throw new Error(usage);
    return {
        file: path.resolve(file),
        input: input === '-' ? input : path.resolve(input),
        mode,
        backup: backup ? path.resolve(backup) : null,
        confirmation,
    };
}
function checkFile(file) {
    if (!fs.lstatSync(file).isFile() || fs.realpathSync(file) !== file)
        throw new Error('unsafe_profile_file_path');
}
function readPairs(file) {
    if (file !== '-') {
        checkFile(file);
        if (fs.statSync(file).size > 16384)
            throw new Error('invalid_profile_pairs');
    }
    const data = fs.readFileSync(file === '-' ? 0 : file, 'utf8');
    if (data.length > 16384)
        throw new Error('invalid_profile_pairs');
    try {
        return JSON.parse(data);
    }
    catch {
        throw new Error('invalid_profile_pairs');
    }
}
export async function backupVerified(db, file) {
    file = path.resolve(file);
    if (fs.realpathSync(path.dirname(file)) !== path.dirname(file))
        throw new Error('unsafe_profile_backup_path');
    fs.closeSync(fs.openSync(file, 'wx', 0o600));
    await db.backup(file);
    const copy = new Database(file, { readonly: true, fileMustExist: true });
    try {
        registerCallQaValidationFunctions(copy);
        if (copy.pragma('integrity_check', { simple: true }) !== 'ok' ||
            copy.pragma('foreign_key_check').length)
            throw new Error('profile_backup_verification_failed');
    }
    finally {
        copy.close();
    }
}
/** Local operator command. Preview opens an existing DB read-only and never runs startup migrations. */
export async function runLinkProfilesCli(argv) {
    const config = options(argv);
    checkFile(config.file);
    const input = readPairs(config.input);
    const db = new Database(config.file, {
        fileMustExist: true,
        readonly: config.mode === 'dry-run',
    });
    try {
        registerCallQaValidationFunctions(db);
        db.pragma('foreign_keys=ON');
        const plan = db.transaction(() => planProfileLinks(db, input)).deferred();
        if (config.mode === 'dry-run')
            return { ...plan, mode: config.mode, applied: 0, backupPath: null };
        if (plan.blocked)
            throw new Error('profile_link_blocked');
        if (plan.fingerprint !== config.confirmation)
            throw new Error('profile_confirmation_mismatch');
        if (!plan.planned)
            return { ...plan, mode: config.mode, applied: 0, backupPath: null };
        await backupVerified(db, config.backup);
        const result = applyProfileLinks(db, input, config.confirmation);
        return { ...result, mode: config.mode, backupPath: config.backup };
    }
    finally {
        db.close();
    }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    runLinkProfilesCli(process.argv.slice(2))
        .then((result) => {
        process.stdout.write(JSON.stringify(result) + '\n');
        if (result.blocked)
            process.exitCode = 2;
    })
        .catch((error) => {
        const message = error instanceof Error ? error.message : '';
        process.stderr.write((message === usage || /^(?:[a-z]+_)*profile_[a-z_]+$/.test(message)
            ? message
            : 'profile_link_failed') + '\n');
        process.exitCode = 1;
    });
}
