#!/usr/bin/env node
// Run on a workstation with access to both Google Sheets and Quality.
import { readFile, stat } from 'node:fs/promises';
import https from 'node:https';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { parseRosterCsv } from '../server/dist/qaAutomation/rosterParser.js';
import { bakuMonth, bakuMonthBounds } from '../server/dist/qaAutomation/types.js';
import { previousBakuDay } from '../server/dist/qaAutomation/reviewWindow.js';

const api = '/api/admin/chat-qa/automation';
const config = new URL('../.runtime/quality-roster/', import.meta.url);
const inputLimit = 10_000_000;
const usage = [
  'node scripts/quality-roster.mjs ГГГГ-ММ [--check] [--csv файл.csv]',
  'Без --csv команда читает вкладку месяца из Google Sheets на этом компьютере.',
  '--check проверяет график без входа в Quality и без отправки на сервер.',
  'Для загрузки понадобятся доступ к Quality и учётная запись администратора.',
].join('\n');

class RosterError extends Error {}

export function checkMonth(month, now) {
  const current = bakuMonth(now);
  const next = bakuMonth(bakuMonthBounds(current).end);
  const review = previousBakuDay(now).date.slice(0, 7);
  const allowed = [...new Set([review, current, next])];
  if (!allowed.includes(month)) {
    throw new RosterError('Quality сейчас принимает график за ' + allowed.join(', ') + '.');
  }
}

export async function readGoogle(month, fetcher = fetch) {
  try {
    const { fetchCurrentRosterCsv } = await import('../server/dist/qaAutomation/googleSheets.js');
    const result = await fetchCurrentRosterCsv({
      month,
      fetcher: (url, options) => {
        const endpoint = new URL(url);
        if (!endpoint.pathname.endsWith('/htmlview')) endpoint.searchParams.set('range', 'A1:AI');
        return fetcher(endpoint, options);
      },
    });
    return result.csv;
  } catch (error) {
    const reasons = {
      roster_month_unavailable:
        'Вкладка за ' + month + ' не найдена. Проверьте, опубликован ли график.',
      roster_schema_invalid: 'Даты или разделы графика не совпадают с шаблоном за ' + month + '.',
      roster_ambiguous: 'Нельзя однозначно выбрать вкладку за ' + month + '.',
      ERR_MODULE_NOT_FOUND:
        'Нужны зависимости проекта. Выполните npm ci --prefix server --ignore-scripts в папке Quality.',
    };
    throw new RosterError(
      (reasons[error.code] ?? 'Не удалось прочитать график из Google Sheets.') +
        ' Если график уже скачан, укажите --csv и путь к файлу.',
    );
  }
}

async function readLocal(path) {
  try {
    const file = await stat(path);
    if (!file.isFile() || file.size > inputLimit) throw new Error();
    return new TextDecoder('utf-8', { fatal: true }).decode(await readFile(path));
  } catch {
    throw new RosterError('Нужен читаемый CSV в UTF-8 размером до 10 МБ.');
  }
}

// Rebuild the smallest calendar accepted by the existing upload API. Exclude notes,
// payroll data, unrelated teams and the original wording of non-working days.
function calendar(people, month) {
  const { start, end } = bakuMonthBounds(month);
  const dates = Array.from(
    { length: (end - start) / 86_400_000 },
    (_, index) => month + '-' + String(index + 1).padStart(2, '0'),
  );
  const rows = [['', '', '', '', ...dates]];
  for (const channel of ['chat', 'call', 'mixed']) {
    if (channel !== 'mixed') rows.push(['', channel === 'chat' ? 'Chats' : 'Calls']);
    for (const person of people.filter((p) => p.channel === channel)) {
      const values = new Map(person.shifts.map((s) => [s.date, s.startsAt + '-' + s.endsAt]));
      for (const day of person.leaveDates ?? []) values.set(day, 'Vacation');
      rows.push([
        person.sourceId ?? '',
        person.name,
        '',
        '',
        ...dates.map((d) => values.get(d) ?? 'off'),
      ]);
    }
    if (channel !== 'mixed') rows.push(['', 'Hours']);
  }
  const quote = (value) => '"' + value.replaceAll('"', '""') + '"';
  return rows.map((row) => row.map(quote).join(',')).join('\r\n');
}

export function prepareRoster(raw, month) {
  let people;
  try {
    if (Buffer.byteLength(raw) > inputLimit || raw.includes('\uFFFD')) throw new Error();
    people = parseRosterCsv(raw, month);
  } catch {
    throw new RosterError(
      'Проверьте даты за ' + month + ', разделы графика, кодировку и повторы сотрудников.',
    );
  }
  const invalid = people.flatMap((p) => p.invalidShiftDates);
  if (invalid.length) {
    throw new RosterError(
      'Нераспознанных смен — ' +
        invalid.length +
        '. Проверьте даты ' +
        [...new Set(invalid)].slice(0, 5).join(', ') +
        '.',
    );
  }
  const shifts = people.reduce((sum, p) => sum + p.shifts.length, 0);
  if (!shifts) throw new RosterError('В графике нет рабочих смен. Загрузка отменена.');
  const csv = calendar(people, month);
  if (
    Buffer.byteLength(csv) > 5_000_000 ||
    JSON.stringify(parseRosterCsv(csv, month)) !== JSON.stringify(people)
  ) {
    throw new RosterError('Не удалось подготовить график без потери данных.');
  }
  const leave = people.reduce((sum, p) => sum + (p.leaveDates?.length ?? 0), 0);
  return { month, csv, people: people.length, shifts, leave };
}

async function credentials() {
  const { stdin, stdout } = process;
  if (!stdin.isTTY || !stdout.isTTY)
    throw new RosterError('Запустите команду в интерактивном терминале.');
  let silent = false;
  const output = new Writable({
    write(chunk, encoding, done) {
      if (!silent) stdout.write(chunk);
      done();
    },
  });
  const rl = createInterface({ input: stdin, output, terminal: true, historySize: 0 });
  const cancel = new AbortController();
  rl.once('SIGINT', () => cancel.abort());
  rl.once('close', () => cancel.abort());
  try {
    const email = (
      await rl.question('Email администратора Quality > ', { signal: cancel.signal })
    ).trim();
    if (!email) throw new Error();
    silent = true;
    stdout.write('Пароль Quality (ввод скрыт) > ');
    const password = await rl.question('', { signal: cancel.signal });
    if (!password) throw new Error();
    return { email, password };
  } catch {
    throw new RosterError('Вход отменён. График не отправлен.');
  } finally {
    rl.close();
    if (silent) stdout.write('\n');
  }
}

// Load this workstation's verified endpoint once, before asking for credentials.
export async function connection(read = readFile) {
  try {
    const origin = (await read(new URL('origin', config), 'utf8')).trim();
    const url = new URL(origin);
    if (url.protocol !== 'https:' || url.origin !== origin) throw new Error();
    const ca = await read(new URL('quality-public.pem', config));
    if (!ca.length) throw new Error();
    return { origin, request: qualityRequest.bind(null, origin, ca) };
  } catch {
    throw new RosterError(
      'Проверьте адрес HTTPS в файле origin и сертификат quality-public.pem в .runtime/quality-roster/.',
    );
  }
}

// No redirects. Login credentials and the in-memory cookie go only to Quality.
async function qualityRequest(origin, ca, path, body, cookie) {
  if (
    ![
      '/api/health',
      '/api/auth/login',
      '/api/auth/logout',
      api + '/upload-roster',
      api + '/status',
    ].includes(path)
  )
    throw new RosterError('Неизвестный адрес API Quality.');
  const headers = { Origin: origin, Accept: 'application/json' };
  if (body) headers['Content-Type'] = 'application/json';
  if (cookie) headers.Cookie = cookie;
  const options = {
    ca,
    rejectUnauthorized: true,
    method: body ? 'POST' : 'GET',
    headers,
    signal: AbortSignal.timeout(30_000),
  };
  return new Promise((resolve, reject) => {
    const failure = (error) =>
      reject(
        new RosterError(
          /CERT|SELF_SIGNED|ISSUER|VERIFY_LEAF/.test(error.code ?? '')
            ? 'Сертификат Quality не прошёл проверку. Сверьте сертификат в .runtime/quality-roster/quality-public.pem.'
            : 'Нет ответа от Quality. Проверьте доступ к серверу и VPN.',
        ),
      );
    const req = https.request(origin + path, options, (res) => {
      res.on('error', failure);
      if (res.statusCode !== 200) {
        res.resume();
        const status = res.statusCode;
        const messages = {
          400: 'Проверьте месяц и данные запроса.',
          401: 'Не удалось войти в Quality. Проверьте email и пароль.',
          403: 'У этой учётной записи нет доступа к загрузке.',
          422: 'Quality отклонил формат графика.',
          429: 'Слишком много запросов. Повторите попытку позже.',
        };
        reject(new RosterError(messages[status] ?? 'Quality вернул HTTP ' + status + '.'));
        return;
      }
      const parts = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > 5_000_000) res.destroy(new Error('response too large'));
        else parts.push(chunk);
      });
      res.on('end', () => {
        try {
          const data = JSON.parse(Buffer.concat(parts).toString('utf8'));
          const session = res.headers['set-cookie']?.find((c) => c.startsWith('access_token='));
          resolve({ data, cookie: session?.split(';', 1)[0] });
        } catch {
          reject(new RosterError('Неожиданный ответ Quality.'));
        }
      });
    });
    req.on('error', failure);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

function verifyUpload(roster, receipt, status, earliest) {
  const { month, people } = roster;
  const visible = [status.roster_status?.current, status.roster_status?.next].find(
    (r) => r?.month === month,
  );
  const stored = visible ?? (status.month === month ? status.roster : null);
  return (
    receipt?.month === month &&
    receipt.source_kind === 'upload' &&
    receipt.people === people &&
    Number.isSafeInteger(receipt.fetched_at_ms) &&
    receipt.fetched_at_ms >= earliest &&
    (!visible || visible.ready === true) &&
    stored?.source_kind === 'upload' &&
    stored.fetched_at_ms === receipt.fetched_at_ms
  );
}

export async function publishRoster(
  roster,
  { request, ask = credentials, log = console.log } = {},
) {
  if (!request) {
    const server = await connection();
    request = server.request;
    log(
      'Загрузка графика за ' +
        roster.month +
        ' в ' +
        server.origin +
        '. Для отмены нажмите Ctrl+C.',
    );
  }
  const { data: health } = await request('/api/health');
  if (health?.ok !== true || !Number.isSafeInteger(health.ts))
    throw new RosterError('Quality недоступен.');
  checkMonth(roster.month, health.ts);
  const { data, cookie } = await request('/api/auth/login', await ask());
  if (!cookie || cookie === 'access_token=') throw new RosterError('Quality не подтвердил вход.');
  try {
    if (data?.user?.role !== 'admin')
      throw new RosterError('Нужна учётная запись администратора Quality.');
    if (data.user.must_change_password !== false)
      throw new RosterError('Сначала смените пароль в Quality.');
    try {
      const { month, csv } = roster;
      const { data: receipt } = await request(api + '/upload-roster', { month, csv }, cookie);
      const { data: status } = await request(api + '/status', undefined, cookie);
      if (!verifyUpload(roster, receipt, status, health.ts)) throw new Error();
    } catch (error) {
      const reason = error instanceof RosterError ? error.message + ' ' : '';
      throw new RosterError(
        reason + 'Загрузка не подтверждена. Проверьте график в Quality перед повторной отправкой.',
      );
    }
  } finally {
    await request('/api/auth/logout', {}, cookie).catch(() => {});
  }
}

export async function run(
  args,
  { google = readGoogle, publish = publishRoster, log = console.log } = {},
) {
  let cli;
  try {
    cli = parseArgs({
      args,
      allowPositionals: true,
      options: {
        help: { type: 'boolean', short: 'h' },
        check: { type: 'boolean' },
        csv: { type: 'string' },
      },
    });
  } catch {
    throw new RosterError(usage);
  }
  if (cli.values.help) return log(usage);
  const [month] = cli.positionals;
  if (
    cli.positionals.length !== 1 ||
    !/^\d{4}-(0[1-9]|1[0-2])$/.test(month) ||
    cli.values.csv === ''
  ) {
    throw new RosterError(usage);
  }
  const csv = cli.values.csv ? await readLocal(cli.values.csv) : await google(month);
  const roster = prepareRoster(csv, month);
  log(
    month +
      ' · ' +
      (cli.values.csv ? 'CSV' : 'Google Sheets') +
      ' · операторов ' +
      roster.people +
      ' · смен ' +
      roster.shifts +
      ' · дней отпуска ' +
      roster.leave,
  );
  if (cli.values.check) return log('График проверен. В Quality ничего не отправлено.');
  await publish(roster, { log });
  log('Quality подтвердил загрузку графика за ' + month + ' для Chats, Calls и Mixed.');
}

if (import.meta.main) {
  run(process.argv.slice(2)).catch((error) => {
    console.error(
      error instanceof RosterError
        ? error.message
        : 'Не удалось завершить операцию. Проверьте состояние Quality.',
    );
    process.exitCode = 1;
  });
}
