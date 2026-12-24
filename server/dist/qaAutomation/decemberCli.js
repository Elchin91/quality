import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { availableCallCandidates } from '../callQa/candidates.js';
import { registerCallQaValidationFunctions } from '../callQa/schema.js';
import { availableChatSourceSql, unverifiedZeroCountsSql } from '../chatQa/samplingRepository.js';
import { hasQaColumn } from '../qaPurpose.js';
import { applyProfileLinks, planProfileLinks } from '../users/linkProfiles.js';
import { backupVerified } from '../users/linkProfilesCli.js';
import { canonicalAgentSql } from '../users/profileLinks.js';
import { createQaAutomationSchema } from './schema.js';
import { activateRecovery, recoveryPreview } from './recovery.js';
import { quotaFor } from './quota.js';
import { workDates } from './sampleQueries.js';
import { saveRosterCsv } from './repository.js';
import { RECOVERY_MONTH as month } from './samplingPolicy.js';
const payload = z
    .object({ pairs: z.array(z.unknown()).length(2), rosterCsv: z.string().min(1).max(5_000_000) })
    .strict();
const sha = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function filePath(path) {
    const file = resolve(path);
    if (!lstatSync(file).isFile() || realpathSync(file) !== file)
        throw new Error('unsafe_path');
    return file;
}
function open(path, readonly) {
    const db = new Database(path, { readonly, fileMustExist: true });
    registerCallQaValidationFunctions(db);
    db.pragma('foreign_keys=ON');
    return db;
}
function inventory(db, agentId, channel, through, now) {
    const q = quotaFor(db, agentId, now, channel === 'call' ? 'call' : 'chat', through);
    const days = workDates(db, q, through, now);
    let verifiedChats = 0, pendingChats = 0;
    const dates = new Set();
    if (channel !== 'call' && hasQaColumn(db, 'source_interactions', 'agent_id')) {
        const pendingSql = hasQaColumn(db, 'source_interactions', 'message_counts_verified_at')
            ? unverifiedZeroCountsSql
            : "source_system='m10' AND client_message_count=0 AND agent_message_count=0";
        const chats = db
            .prepare(`SELECT baku_date,eligibility_state,(${pendingSql}) pending
      FROM source_interactions WHERE ${canonicalAgentSql(db, 'source_interactions.agent_id')}=?
      AND baku_date BETWEEN ? AND ? AND eligibility_state IN ('pending','eligible')
      AND ${availableChatSourceSql(db)}`)
            .iterate(agentId, month + '-01', through);
        for (const row of chats) {
            if (!days.has(row.baku_date))
                continue;
            dates.add(row.baku_date);
            if (row.pending || row.eligibility_state === 'pending')
                pendingChats++;
            else
                verifiedChats++;
        }
    }
    const calls = channel !== 'chat' && hasQaColumn(db, 'call_source_records', 'source_ref')
        ? availableCallCandidates(db, {
            agents: [agentId],
            first: month + '-01',
            last: through,
        }).filter((x) => days.has(x.baku_date))
        : [];
    for (const row of calls)
        dates.add(row.baku_date);
    return {
        verifiedChats,
        pendingChats,
        calls: calls.length,
        recordingsReady: calls.filter((c) => c.recording_status === 'ready').length,
        materialDays: dates.size,
    };
}
function stage(db, input, now, confirm) {
    createQaAutomationSchema(db);
    const identities = planProfileLinks(db, input.pairs);
    const blocked = identities.entries.find((e) => e.status === 'blocked');
    if (blocked)
        throw new Error('profile_blocked_' + (blocked.index + 1) + '_' + blocked.reason);
    const ids = identities.entries.map((e) => e.agentId);
    const existing = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='qa_december_run'").get()
        ? db.prepare('SELECT input_hash,confirmation FROM qa_december_run WHERE id=1').get()
        : undefined;
    if (existing && (identities.planned || existing.input_hash !== sha(input)))
        throw new Error('different_recovery_already_active');
    if (!existing) {
        applyProfileLinks(db, input.pairs, identities.fingerprint);
        const saved = saveRosterCsv(db, {
            month,
            csv: input.rosterCsv,
            sourceKind: 'upload',
            sourceGid: '0',
            fetchedAtMs: now,
        });
        if (saved.fetchedAtMs !== now)
            throw new Error('roster_changed');
    }
    const preview = recoveryPreview(db, ids, now);
    const operators = preview
        .map((item) => {
        if (item.issue)
            throw new Error('recovery_blocked_' + item.issue);
        const { agentId } = item;
        const entry = identities.entries.find((e) => e.agentId === agentId);
        return {
            index: entry.index + 1,
            channel: item.channel,
            firstMorning: item.firstMorning,
            through: item.through,
            target: item.target,
            shifts: item.shifts,
            leaveDays: item.leaveDays,
            due: item.due,
            used: item.used,
            usedThrough: item.usedThrough,
            recovered: item.recovered,
            missing: item.missing,
            plan: item.plan,
            linkedHistory: entry.references,
            material: inventory(db, agentId, item.channel, item.through, now),
        };
    })
        .sort((a, b) => a.index - b.index);
    const fingerprint = existing?.confirmation ?? sha({ input, links: identities.fingerprint, preview, operators });
    if (confirm && confirm !== fingerprint)
        throw new Error('confirmation_mismatch');
    if (!existing) {
        activateRecovery(db, ids, now);
        db.exec(`CREATE TABLE IF NOT EXISTS qa_december_run(
      id INTEGER PRIMARY KEY CHECK(id=1),input_hash TEXT NOT NULL,confirmation TEXT NOT NULL,applied_at INTEGER NOT NULL)`);
        db.prepare('INSERT INTO qa_december_run VALUES (1,?,?,?)').run(sha(input), fingerprint, now);
    }
    if (db.pragma('foreign_key_check').length)
        throw new Error('foreign_key_check_failed');
    return { operators, fingerprint, existing: Boolean(existing), applied: !!confirm && !existing };
}
/** A dry run migrates a private, disposable SQLite replica, never the live file.
 * An apply validates the same identities, roster and numbers inside one write transaction. */
export async function runDecemberCli(argv, now = Date.now()) {
    const { values: v } = parseArgs({
        args: argv,
        strict: true,
        allowPositionals: false,
        options: {
            db: { type: 'string' },
            input: { type: 'string' },
            'dry-run': { type: 'boolean' },
            apply: { type: 'boolean' },
            backup: { type: 'string' },
            confirm: { type: 'string' },
        },
    });
    if (!v.db ||
        !v.input ||
        !!v['dry-run'] === !!v.apply ||
        (v.apply ? !v.backup || !/^[a-f0-9]{64}$/.test(v.confirm ?? '') : v.backup || v.confirm))
        throw new Error('invalid_parameters');
    const file = filePath(v.db);
    if (v.input !== '-' && lstatSync(filePath(v.input)).size > 6000000)
        throw new Error('invalid_input');
    const json = readFileSync(v.input === '-' ? 0 : v.input, 'utf8');
    if (Buffer.byteLength(json) > 6_000_000)
        throw new Error('invalid_input');
    const parsed = payload.safeParse(JSON.parse(json));
    if (!parsed.success)
        throw new Error('invalid_input');
    const input = parsed.data;
    const dir = mkdtempSync(join(tmpdir(), 'quality-december-'));
    const copy = join(dir, 'replica.db');
    const source = open(file, true);
    try {
        await backupVerified(source, copy);
        const trial = open(copy, false);
        const result = (() => {
            try {
                return trial.transaction(() => stage(trial, input, now)).immediate();
            }
            finally {
                trial.close();
            }
        })();
        if (!v.apply)
            return result;
        if (v.confirm !== result.fingerprint)
            throw new Error('confirmation_mismatch');
        if (result.existing)
            return result;
        await backupVerified(source, v.backup);
    }
    finally {
        source.close();
        rmSync(dir, { recursive: true, force: true });
    }
    const db = open(file, false);
    try {
        return db.transaction(() => stage(db, input, now, v.confirm)).immediate();
    }
    finally {
        db.close();
    }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    runDecemberCli(process.argv.slice(2))
        .then((value) => process.stdout.write(JSON.stringify(value) + '\n'))
        .catch((error) => {
        const code = error instanceof Error && /^[a-z0-9_]+$/.test(error.message)
            ? error.message
            : 'december_run_failed';
        process.stderr.write(code + '\n');
        process.exitCode = 1;
    });
}
