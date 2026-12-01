import { createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { accountsForLoginEmail, hashPassword, normalizeEmail, verifyPassword } from '../auth.js';
import { enqueueReviewerRefill } from '../jobs/qaRefill.js';
import { logger } from '../logger.js';
const lifetime = 10 * 60_000;
const cooldown = 60_000;
const sendWindow = 60 * 60_000;
const maxSends = 3;
const maxFailures = 5;
// Production already requires JWT_SECRET at startup. A restart without it in development
// intentionally expires outstanding codes rather than persisting a well-known fallback key.
const digestKey = createHmac('sha256', process.env.JWT_SECRET || randomBytes(32))
    .update('agentscore:password-reset-code:v1')
    .digest();
function digest(userId, nonce, code) {
    return createHmac('sha256', digestKey)
        .update(JSON.stringify([userId, nonce, code]))
        .digest();
}
function account(db, email) {
    // Older imports may differ in case or contain surrounding spaces. An ambiguous
    // normalized address cannot establish which account is entitled to the mailbox.
    const rows = accountsForLoginEmail(db, email);
    return rows.length === 1 && rows[0].active === 1 ? rows[0] : null;
}
function challengeFor(db, userId) {
    return db.prepare('SELECT * FROM password_reset_challenges WHERE user_id=?').get(userId);
}
export function requestPasswordReset(db, mailer, email, language) {
    const outgoing = db
        .transaction(() => {
        const now = Date.now();
        const user = account(db, email);
        if (!user)
            return;
        const previous = challengeFor(db, user.id);
        if (previous && now < previous.issued_at + cooldown)
            return;
        const sameWindow = previous && now < previous.window_started_at + sendWindow;
        const sent = sameWindow ? previous.sent_count : 0;
        if (sent >= maxSends)
            return;
        const nonce = randomUUID();
        const code = String(randomInt(100_000_000)).padStart(8, '0');
        db.prepare(`INSERT INTO password_reset_challenges
      (user_id,email,session_version,nonce,digest,issued_at,expires_at,failed_attempts,window_started_at,sent_count)
      VALUES(?,?,?,?,?,?,?,0,?,?)
      ON CONFLICT(user_id) DO UPDATE SET email=excluded.email,session_version=excluded.session_version,
        nonce=excluded.nonce,digest=excluded.digest,issued_at=excluded.issued_at,expires_at=excluded.expires_at,
        failed_attempts=0,window_started_at=excluded.window_started_at,sent_count=excluded.sent_count`).run(user.id, user.email, user.session_version, nonce, digest(user.id, nonce, code), now, now + lifetime, sameWindow ? previous.window_started_at : now, sent + 1);
        return { userId: user.id, to: normalizeEmail(user.email), nonce, code };
    })
        .immediate();
    if (!outgoing)
        return;
    // Do not leak mailbox membership through the SMTP round-trip time or response status.
    void Promise.resolve()
        .then(() => mailer.sendCode({ to: outgoing.to, code: outgoing.code, language }))
        .catch(() => {
        logger.warn('password reset mail delivery failed');
        try {
            if (db.open)
                db.prepare('UPDATE password_reset_challenges SET digest=NULL WHERE user_id=? AND nonce=?').run(outgoing.userId, outgoing.nonce);
        }
        catch {
            logger.error('could not invalidate an undelivered password reset code');
        }
    });
}
export async function confirmPasswordReset(db, email, code, password) {
    const verified = db
        .transaction(() => {
        const user = account(db, email);
        if (!user)
            return;
        const challenge = challengeFor(db, user.id);
        if (!challenge?.digest ||
            challenge.email !== user.email ||
            challenge.session_version !== user.session_version ||
            challenge.expires_at <= Date.now() ||
            challenge.failed_attempts >= maxFailures)
            return;
        if (!timingSafeEqual(challenge.digest, digest(user.id, challenge.nonce, code))) {
            db.prepare('UPDATE password_reset_challenges SET failed_attempts=failed_attempts+1 WHERE user_id=?').run(user.id);
            return;
        }
        return { user, nonce: challenge.nonce };
    })
        .immediate();
    if (!verified)
        return 'invalid_reset_code';
    const { user, nonce } = verified;
    if (await verifyPassword(password, user.password_hash))
        return 'password_unchanged';
    const hash = await hashPassword(password);
    // Recheck after asynchronous bcrypt work. Only the current challenge can win;
    // the users trigger consumes it in the very same transaction as the password change.
    const changed = db
        .transaction(() => {
        const now = Date.now();
        if (account(db, email)?.id !== user.id)
            return false;
        const result = db
            .prepare(`UPDATE users SET password_hash=?,must_change_password=0,session_version=session_version+1
      WHERE id=? AND email=? AND session_version=? AND password_hash=? AND active=1 AND EXISTS
        (SELECT 1 FROM password_reset_challenges WHERE user_id=users.id AND nonce=? AND digest IS NOT NULL
         AND expires_at>? AND failed_attempts<?)`)
            .run(hash, user.id, user.email, user.session_version, user.password_hash, nonce, now, maxFailures);
        if (result.changes && user.role === 'reviewer')
            enqueueReviewerRefill(db, user.id, now);
        return result.changes === 1;
    })
        .immediate();
    return changed ? null : 'invalid_reset_code';
}
