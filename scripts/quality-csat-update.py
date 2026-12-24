"""Upgrade only the existing Quality reader. CSAT's own services are read-only inputs."""
import datetime
import json
import re
import sys


def show_csat_result(raw, require):
    """Only print validated counts and known state labels, never connector output."""
    rows = [line[12:] for line in raw.splitlines() if line.startswith('CSAT_RESULT ')]
    require(len(rows) == 1, 'Missing CSAT result. Check status before retrying update-csat.')
    try:
        result = json.loads(rows[0])
        require(isinstance(result, dict), 'Unexpected CSAT result')
        day = datetime.date.fromisoformat(result['reviewDate']).isoformat()
    except (KeyError, TypeError, ValueError):
        raise SystemExit('Invalid CSAT result')
    success = {'complete': 'готово', 'already_processed': 'уже обработано',
               'outside_window': 'разовый запуск вне периода, действует обычный график'}
    problems = {
        'daily_pending': 'утренняя выдача ещё не завершена',
        'feed_not_ready': 'нет свежих данных CSAT',
        'roster_not_ready': 'нет актуального декабрьского графика',
        'automation_disabled': 'автораспределение выключено',
        'source_unavailable': 'недоступен источник обращений',
        'reviewer_unavailable': 'нет доступного оценщика',
        'recording_unavailable': 'не удалось получить запись звонка',
        'calls_disabled': 'проверки звонков отключены',
        'interrupted': 'выдача прервана',
    }
    failed = False
    print('Quality работает. Отбор CSAT за период до', day, 'включительно.')
    for channel, label in (('chat', 'Чаты'), ('call', 'Звонки')):
        row = result.get(channel)
        require(isinstance(row, dict), 'Missing CSAT channel')
        state, count = row.get('state'), row.get('assigned')
        require(type(count) is int and count >= 0 and isinstance(state, str) and
                (state in success or state in problems), 'Invalid CSAT channel result')
        message = success[state] if state in success else f'{problems[state]} ({state})'
        print(f'{label} · новых заданий {count} · {message}')
        failed |= state in problems
    require(not failed, 'Проверьте указанный статус и повторите update-csat. Выданные задания сохранены.')
    print('Следующая автоматическая выдача запланирована на 09:00 по Баку.')


def verify_feedback(raw):
    try:
        row = json.loads(raw)
    except (TypeError, ValueError):
        raise SystemExit('Некорректный ответ источника CSAT') from None
    keys = ('feedbackVersion', 'feedbackRows', 'chat', 'call')
    if (not isinstance(row, dict) or row.get('state') != 'ready'
            or any(type(row.get(k)) is not int or row[k] < 0 for k in keys)
            or row['feedbackVersion'] != 1 or row['feedbackRows'] != row['chat'] + row['call']):
        raise SystemExit('Нет свежего полного набора CSAT с полями комментария и причин. Выдача остановлена.')


def upgrade(service, image_id, *, run, field, container, project, projector):
    # Preview the candidate in a disposable private folder before touching the
    # existing reader. Retain the four original rating columns for the old API.
    src = service.connect(image_id, False, reader_check=verify_feedback)
    output, env, command = service.reader_config(src)

    def reader():
        cid = container(project + '-csat-feed', 'feed')
        service.check_reader(cid, src, output)
        return cid

    def check(cid):
        if field(cid, 'Image') != image_id:
            raise SystemExit('Unexpected Quality CSAT reader image')
        verify_feedback(run('exec', cid, *projector, '--health', context='Quality CSAT reader health',
                            diagnostic=True))

    def switch(tag):
        run(*command, 'up', '-d', '--no-deps', '--pull', 'never', '--no-build', '--wait',
            '--wait-timeout', '100', 'feed', env={**env, 'QUALITY_FEED_IMAGE': tag},
            context='Quality CSAT reader update')

    active = reader()
    current = field(active, 'Image')
    if not re.fullmatch('sha256:[a-f0-9]{64}', current):
        raise SystemExit('Invalid active CSAT reader image')
    if current == image_id:
        # The hourly CSAT snapshot can recover before the next reader poll.
        # Refresh the isolated copy now, then check the persisted result.
        verify_feedback(run('exec', active, *projector, '--once', context='Quality CSAT refresh',
                            diagnostic=True))
        check(active)
    else:
        stamp = datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dt%H%M%S%fz')
        saved = 'quality-sampling:reader-previous-' + stamp
        run('image', 'tag', current, saved, context='Save previous Quality reader')
        if container(project, 'api') != service.api or reader() != active:
            raise SystemExit('Quality changed during CSAT check')
        try:
            switch(service.image)
            check(reader())
        except (SystemExit, KeyboardInterrupt, ValueError, TypeError, KeyError, OSError):
            print('Проверка не прошла. Возвращаю прежнюю версию модуля чтения CSAT.', file=sys.stderr)
            switch(saved)
            raise
    print('Данные CSAT проверены. Комментарии и причины доступны в Quality.', flush=True)
