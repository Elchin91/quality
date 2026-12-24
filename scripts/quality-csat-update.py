"""Upgrade only the existing Quality reader. CSAT's own services are read-only inputs."""
import datetime
import json
import re
import sys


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
