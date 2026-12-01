import { isIP } from 'node:net';
import { createTransport } from 'nodemailer';
import { z } from 'zod';
import { Semaphore } from '../chatQa/boundedPool.js';
const mailbox = z.string().email().max(254).regex(/^\S+$/u);
const hostnameLabel = /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i;
const maxActiveDeliveries = 8;
const maxQueuedDeliveries = 32;
const deliverySlots = new Semaphore(maxActiveDeliveries);
let outstandingDeliveries = 0;
const copy = {
    ru: {
        subject: 'Восстановление пароля Quality',
        text: (code) => `Код для сброса пароля в Quality: ${code}\n\nКод действует 10 минут. Если вы не запрашивали сброс, можете проигнорировать это письмо.`,
    },
    en: {
        subject: 'Reset your Quality password',
        text: (code) => `Your Quality password reset code is ${code}.\n\nThis code is valid for 10 minutes. If you did not request a reset, you can ignore this email.`,
    },
    az: {
        subject: 'Quality şifrəsinin bərpası',
        text: (code) => `Quality şifrənizi sıfırlamaq üçün kod: ${code}\n\nKod 10 dəqiqə ərzində etibarlıdır. Şifrənizi sıfırlamaq üçün müraciət etməmisinizsə, bu məktubu nəzərə almaya bilərsiniz.`,
    },
};
export function getPasswordResetMailer(env = process.env) {
    const host = env.SMTP_HOST;
    const from = env.SMTP_FROM;
    const portText = env.SMTP_PORT || '587';
    const port = Number(portText);
    const user = env.SMTP_USER || '';
    const pass = env.SMTP_PASSWORD || '';
    if (!host ||
        host.length > 253 ||
        (!isIP(host) && !host.split('.').every((label) => hostnameLabel.test(label))) ||
        !from ||
        !mailbox.safeParse(from).success ||
        !/^\d{1,5}$/u.test(portText) ||
        port < 1 ||
        port > 65535 ||
        Boolean(user) !== Boolean(pass) ||
        /[\r\n\0]/u.test(user + pass))
        return null;
    return {
        async sendCode({ to, code, language = 'ru' }) {
            if (outstandingDeliveries >= maxActiveDeliveries + maxQueuedDeliveries ||
                !mailbox.safeParse(to).success ||
                !/^\d{8}$/u.test(code))
                throw new Error('reset_mail_failed');
            outstandingDeliveries++;
            try {
                // FIFO and a 20-second deadline per wave bound the wait for all 32 queued senders.
                await deliverySlots.run(async () => {
                    const transport = createTransport({
                        host,
                        port,
                        secure: port === 465,
                        requireTLS: port !== 465,
                        tls: { minVersion: 'TLSv1.2', rejectUnauthorized: true },
                        ...(user ? { auth: { user, pass } } : {}),
                        dnsTimeout: 5000,
                        connectionTimeout: 5000,
                        greetingTimeout: 5000,
                        socketTimeout: 10000,
                        disableFileAccess: true,
                        disableUrlAccess: true,
                        logger: false,
                        debug: false,
                    });
                    const message = copy[language];
                    await transport.sendMail({
                        from: { name: 'Quality', address: from },
                        to: { name: '', address: to },
                        envelope: { from, to: [to] },
                        subject: message.subject,
                        text: message.text(code),
                        signal: AbortSignal.timeout(20000),
                    });
                });
            }
            catch {
                // The relay can include recipients and credentials in its diagnostic text.
                throw new Error('reset_mail_failed');
            }
            finally {
                outstandingDeliveries--;
            }
        },
    };
}
