#!/usr/bin/env python3
"""Install a GitHub build or offline image without editing the server checkout or CSAT."""
import argparse
import datetime
import hashlib
import io
import json
import os
from pathlib import Path
import re
import runpy
import stat
import subprocess
import sys
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parents[1]
CONFIG = ROOT / 'config/production'
STORAGE = '/var/lib/agentscore-storage'
DATABASE = STORAGE + '/data/data.db'
IMAGE = 'quality-sampling:20261223'
PACKAGE = ROOT / 'quality-image.tar.gz'
CLI = ['node', 'server/dist/qaAutomation/decemberCli.js', '--db', DATABASE, '--input', '-']
PROJECTOR = ['node', 'server/dist/qaAutomation/csatProjection.js']
CHECK = ['node', 'server/dist/qaAutomation/csatCheckCli.js', '--db', DATABASE]
LAUNCH = ['node', 'server/dist/qaAutomation/csatLaunchCli.js', '--apply']
READ_ONLY = ['--rm', '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges=true']
PROJECT = os.getenv('QUALITY_COMPOSE_PROJECT', 'quality')
CSAT = os.getenv('CSAT_COMPOSE_PROJECT', 'csat')


def require(ok, message):
    if not ok:
        raise SystemExit(message)


def safe_diagnostic(raw):
    try:
        result = json.loads(raw)
    except (ValueError, UnicodeError):
        return
    if not isinstance(result, dict):
        return
    report = {}
    status = result.get('status', result)
    if isinstance(status, dict) and status.get('state') in (
            'unconfigured', 'unavailable', 'invalid', 'incomplete', 'upstream_error', 'ready', 'stale'):
        report['state'] = status['state']
    coverage = result.get('coverage')
    for channel in ('chat', 'call'):
        row = coverage.get(channel) if isinstance(coverage, dict) else None
        if isinstance(row, dict):
            report[channel] = {key: row[key] for key in ('received', 'matched', 'unresolved', 'available')
                               if type(row.get(key)) is int and row[key] >= 0}
            if row.get('error') in ('exact_reader_unavailable', 'exact_read_failed'):
                report[channel]['error'] = row['error']
    if report:
        print(json.dumps(report), flush=True)


def run(*args, data=None, env=None, context='Docker', allow_error=False, diagnostic=False):
    result = subprocess.run(['docker', *args], input=data, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, env={**os.environ, **(env or {})}, check=False)
    if result.returncode:
        if allow_error:
            return ''
        if diagnostic and result.returncode in (1, 2):
            safe_diagnostic(result.stdout)
        # Docker and Compose can echo environment values. Only surface safe CLI codes.
        lines = result.stderr.decode(errors='replace').strip().splitlines()
        code = lines[-1] if lines and re.fullmatch('[a-z0-9_]{3,96}', lines[-1]) else ''
        raise SystemExit(f'{context} failed. {code}'.rstrip())
    return result.stdout.decode().strip()


def show_csat_result(raw):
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


def read_private(path):
    file = path.absolute()
    require(file.resolve() == file and file.is_file(), 'Private input must be a regular file')
    info = file.stat()
    require(info.st_nlink == 1 and not (info.st_mode & 0o077), 'Use a private file with mode 600')
    require(0 < info.st_size <= 6_000_000, 'Invalid private input size')
    return file.read_bytes()


def mount_for(mounts, target, writable):
    mounts = [v for v in mounts if v.get('Destination') == target]
    require(len(mounts) == 1 and mounts[0]['Type'] == 'bind' and mounts[0]['RW'] == writable,
            'Unexpected container mount')
    path = Path(mounts[0]['Source'])
    require(path.is_absolute() and path != Path('/') and path.resolve() == path and path.is_dir()
            and ',' not in str(path), 'Invalid host mount')
    return path


def container(project, service):
    require(re.fullmatch('[a-z0-9][a-z0-9_-]*', project), 'Invalid project name')
    ids = run('ps', '-q', '--filter', f'label=com.docker.compose.project={project}',
              '--filter', f'label=com.docker.compose.service={service}').split()
    require(len(ids) == 1, f'Expected exactly one running {project}/{service}')
    return ids[0]


def field(cid, key):
    return json.loads(run('inspect', '--format', '{{json .' + key + '}}', cid))


def verify_feed_environment(env):
    require(not env.get('QUALITY_CSAT_DIR') and
            env.get('QUALITY_CSAT_FEED_DIR', STORAGE + '/csat-feed') == STORAGE + '/csat-feed',
            'A different CSAT source is configured in Quality')


def verify_api(api, user, storage, ports):
    verify_feed_environment(api.get('environment', {}))
    mounts = api.get('volumes', [])
    require(api.get('user') == user and not api.get('privileged')
            and api.get('environment', {}).get('DATA_DIR') == STORAGE + '/data'
            and len(mounts) == 1 and mounts[0].get('type') == 'bind'
            and mounts[0].get('target') == STORAGE and mounts[0].get('source') == str(storage)
            and not mounts[0].get('read_only'), 'Quality user or storage would change')
    current = {(key, binding['HostIp'], binding['HostPort'])
               for key, bindings in ports.items() for binding in (bindings or [])}
    planned = {(str(port['target']) + '/' + port.get('protocol', 'tcp'),
                port.get('host_ip', ''), str(port['published'])) for port in api.get('ports', [])}
    require(current == planned, 'Quality port bindings would change')


def verified_image():
    # Depending on the Engine's image store, Id is the exported OCI index,
    # the single-platform manifest or the underlying image configuration.
    expected = (ROOT / 'image.id').read_text().splitlines()
    require(1 <= len(expected) <= 3 and all(re.fullmatch('sha256:[a-f0-9]{64}', x) for x in expected),
            'Invalid image manifest')
    current = run('image', 'inspect', '--format', '{{.Id}}', IMAGE, allow_error=True)
    if not current:
        require(PACKAGE.is_file() and not PACKAGE.is_symlink(), 'Missing offline image')
        digest = hashlib.sha256()
        with PACKAGE.open('rb') as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b''):
                digest.update(chunk)
        require(digest.hexdigest() == (ROOT / 'image.sha256').read_text().strip(),
                'Offline image checksum mismatch')
        run('load', '-i', str(PACKAGE), context='Offline import')
        current = run('image', 'inspect', '--format', '{{.Id}}', IMAGE)
    require(current in expected, 'Unexpected image under release tag')
    return current


def build_context(root, manifest, base):
    """Send only verified compiled files to Docker. Never submit the checkout or .env."""
    require(re.fullmatch('quality-sampling-base:[a-f0-9]{64}', base), 'Invalid base image')
    output = io.BytesIO()
    with tarfile.open(fileobj=output, mode='w') as archive:
        def add(name, data):
            entry = tarfile.TarInfo(name)
            entry.size, entry.mode = len(data), 0o644
            archive.addfile(entry, io.BytesIO(data))

        add('Dockerfile', (f'FROM {base}\nWORKDIR /app\nCOPY server/dist/ ./server/dist/\n'
                           'COPY dist/ ./dist/\n').encode())
        seen = set()
        for line in manifest.decode('ascii').splitlines():
            digest, _, name = line.partition('  ')
            require(re.fullmatch(r'(?:server/dist/(?:[\w-]+/)*[\w.-]+\.js|dist/(?:assets/)?'
                                 r'[\w-][\w.-]*\.(?:js|css|png|svg|ico|ttf|woff2?|txt|html))', name)
                    and name not in seen and re.fullmatch('[a-f0-9]{64}', digest), 'Invalid release manifest')
            file = root / name
            require(file.resolve() == file and file.is_file() and file.stat().st_nlink == 1,
                    'Unsafe release file')
            data = file.read_bytes()
            require(hashlib.sha256(data).hexdigest() == digest, 'Release file checksum mismatch')
            seen.add(name)
            add(name, data)
        require({'dist/index.html', 'server/dist/index.js', CLI[1], CHECK[1], PROJECTOR[1], LAUNCH[1]} <= seen,
                'Incomplete release manifest')
    return output.getvalue()


def image_matches(image, manifest):
    result = run('run', *READ_ONLY, '--pull', 'never', '--read-only', '-i',
                 '--entrypoint', 'sha256sum', image, '--check', '--strict', '-',
                 data=manifest, allow_error=True)
    return bool(result) and len(result.splitlines()) == len(manifest.splitlines())


def private_dir(path, user):
    uid, gid = map(int, user.split(':'))
    if not path.exists() and not path.is_symlink():
        path.mkdir(mode=0o700)
        if os.geteuid() == 0:
            os.chown(path, uid, gid)
    info = path.lstat()
    require(path.resolve() == path and stat.S_ISDIR(info.st_mode) and (info.st_uid, info.st_gid) == (uid, gid)
            and stat.S_IMODE(info.st_mode) == 0o700, 'Incompatible private directory')
    return path


class Deployment:
    image = IMAGE

    def __init__(self):
        self.api = container(PROJECT, 'api')
        self.user = field(self.api, 'Config.User')
        require(re.fullmatch('[1-9][0-9]*:[1-9][0-9]*', self.user), 'Expected non-root Quality user')
        self.storage = mount_for(field(self.api, 'Mounts'), STORAGE, True)
        self.data = self.storage / 'data'
        require(not self.data.is_symlink() and (self.data / 'data.db').is_file()
                and not (self.data / 'data.db').is_symlink(), 'Missing existing Quality database')
        self.read_mount = ['--user', self.user, '--mount',
                           f'type=bind,src={self.data},dst={STORAGE}/data,readonly']

    def release_image(self, build):
        if (ROOT / 'image.id').is_file():
            return verified_image()
        manifest = (CONFIG / 'quality-runtime.sha256').read_bytes()
        current = field(self.api, 'Image')
        require(re.fullmatch('sha256:[a-f0-9]{64}', current), 'Invalid running API image')
        base = 'quality-sampling-base:' + current[7:]
        data = build_context(ROOT, manifest, base)
        installed = image_matches(current, manifest)
        require(installed or build, 'Install the Quality release first')
        release = hashlib.sha256(manifest).hexdigest()[:20]
        self.image = ('quality-sampling:active-' + current[7:] if installed else
                      'quality-sampling:git-' + release + '-' + current[7:23])
        candidate = run('image', 'inspect', '--format', '{{.Id}}', self.image, allow_error=True)
        if not candidate:
            if installed:
                run('image', 'tag', current, self.image, context='Reference current Quality image')
            else:
                print('Building from the current Quality image without downloads...', flush=True)
                run('image', 'tag', current, base, context='Reference running API')
                run('build', '--network=none', '--pull=false', '--tag', self.image, '-',
                    data=data, context='Local Quality build')
            candidate = run('image', 'inspect', '--format', '{{.Id}}', self.image)
        require((candidate == current if installed else image_matches(candidate, manifest)),
                'Unexpected build under Quality release tag')
        return candidate

    def preview(self, payload):
        raw = run('run', *READ_ONLY, '--pull', 'never', '-i', *self.read_mount, self.image, *CLI, '--dry-run',
                  data=payload, context='Preview on disposable replica')
        result = json.loads(raw)
        require(len(result['operators']) == 2, 'Incomplete preview')
        print(json.dumps(result, indent=2), flush=True)
        return result

    def compose(self):
        labels = field(self.api, 'Config.Labels')
        checkout = Path(labels['com.docker.compose.project.working_dir'])
        require(checkout.is_absolute() and checkout.resolve() == checkout and
                (checkout / '.env').is_file() and (checkout / 'compose.yaml').is_file(),
                'Expected existing Quality Compose deployment')
        files = labels.get('com.docker.compose.project.config_files', '').split(',')
        require(files[0] == str(checkout / 'compose.yaml') and
                all(f == str(CONFIG / 'quality-release.yaml') for f in files[1:]),
                'Additional server overrides detected, refusing to drop them')
        command = ['compose', '--compatibility', '--project-name', PROJECT, '--project-directory', str(checkout),
                   '--env-file', str(checkout / '.env'), '--file', str(checkout / 'compose.yaml'),
                   '--file', str(CONFIG / 'quality-release.yaml')]
        config = json.loads(run(*command, 'config', '--format', 'json',
                                env={'QUALITY_SAMPLING_IMAGE': self.image}, context='Quality Compose config'))
        api = config['services']['api']
        require(api['image'] == self.image, 'Unexpected release image')
        verify_api(api, self.user, self.storage, field(self.api, 'HostConfig.PortBindings'))
        return command

    def save_backup(self, stamp):
        backup = private_dir(self.storage / 'quality-backups', self.user)
        name = f'pre-sampling-{stamp}.db'
        script = """import Database from './server/node_modules/better-sqlite3/lib/index.js';
import {backupVerified} from './server/dist/users/linkProfilesCli.js';
const db = new Database(process.argv[1], {readonly:true, fileMustExist:true});
try { await backupVerified(db,process.argv[2]); } finally { db.close(); }"""
        run('run', *READ_ONLY, '--read-only', *self.read_mount, '--mount',
            f'type=bind,src={backup},dst=/backup', self.image, 'node', '--input-type=module',
            '-e', script, DATABASE, '/backup/' + name, context='Pre-update backup')
        require((backup / name).stat().st_size > 0, 'Missing pre-update backup')
        print('Verified database backup', backup / name, flush=True)

    def deploy(self, image_id, payload):
        plan = self.preview(payload)
        if not plan['existing']:
            answer = input('Для обновления Quality и запуска восстановления введите APPLY: ')
            require(answer.strip() == 'APPLY', 'Cancelled. No change to Quality or CSAT.')
        return self.apply(image_id, payload, plan['fingerprint'])

    def install_api(self, image_id, *, recovery_exists=False):
        """Switch just the Quality API. A code update needs no private roster or recovery writes."""
        stamp = datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')
        current = field(self.api, 'Image')
        if current != image_id:
            require(not recovery_exists, 'Recovery already active under another release')
            command = self.compose()
            self.save_backup(stamp)
            saved = 'quality-sampling:previous-' + stamp.lower()
            run('image', 'tag', current, saved, context='Preserve previous API image')
            print('Previous image', saved, flush=True)
            up = ['up', '-d', '--no-deps', '--no-build', '--pull', 'never',
                  '--wait', '--wait-timeout', '150', 'api']
            require(container(PROJECT, 'api') == self.api, 'Quality changed during preview')
            try:
                run(*command, *up, env={'QUALITY_SAMPLING_IMAGE': self.image}, context='Quality health check')
                self.api = container(PROJECT, 'api')
                require(field(self.api, 'Image') == image_id, 'API image mismatch')
            except SystemExit as error:
                print('Health check failed. Restoring the previous API image.', file=sys.stderr)
                run(*command, *up, env={'QUALITY_SAMPLING_IMAGE': saved}, context='Restore previous API')
                raise error
        return stamp

    def apply(self, image_id, payload, confirm):
        require(re.fullmatch('[a-f0-9]{64}', confirm), 'Use the fingerprint from preview')
        plan = self.preview(payload)
        require(plan['fingerprint'] == confirm, 'State changed. Run preview again')
        stamp = self.install_api(image_id, recovery_exists=plan['existing'])
        backup = STORAGE + '/data/before-december-' + stamp + '.db'
        result = json.loads(run('exec', '-i', self.api, *CLI, '--apply', '--confirm', confirm,
                                '--backup', backup, data=payload, context='December recovery'))
        require(result['existing'] or result['applied'], 'Recovery was not activated')
        if result['applied']:
            print('Verified pre-recovery backup', self.data / Path(backup).name)
        print('December recovery active. Existing tasks preserved.')
        return self.status()

    def source(self):
        web = container(CSAT, 'web')
        src = mount_for(field(web, 'Mounts'), '/state', False)
        sync = container(CSAT, 'sync')
        require(mount_for(field(sync, 'Mounts'), '/state', True) == src, 'CSAT web/sync paths differ')
        require(src != self.storage and self.storage not in src.parents and src not in self.storage.parents,
                'Expected separate CSAT and Quality storage')
        snap = src / 'trino.db'
        require(snap.is_file() and not snap.is_symlink() and snap.stat().st_gid == 21001
                and snap.stat().st_mode & 0o040, 'CSAT snapshot unavailable to the reader group')
        return src

    def connect(self, image_id, enable, *, reader_check=None):
        src = self.source()
        installed = field(self.api, 'Image') == image_id
        require(installed or not enable, 'Install the Quality release first')
        verify_feed_environment(dict(v.split('=', 1) for v in field(self.api, 'Config.Env') if '=' in v))
        # The projection is private, never mounted into CSAT, and is removed even on failure.
        with tempfile.TemporaryDirectory(prefix='qa-feed-check-', dir=self.storage) as temp:
            if os.geteuid() == 0:
                os.chown(temp, *map(int, self.user.split(':')))
            private_dir(Path(temp), self.user)
            check = run('run', *READ_ONLY, '--read-only', '--user', self.user, '--group-add', '21001',
                        '--mount', f'type=bind,src={src},dst=/source,readonly',
                        '--mount', f'type=bind,src={temp},dst=/output',
                        self.image, *PROJECTOR, '--once', context='CSAT read-only check', diagnostic=True)
            if reader_check:
                reader_check(check)
                return src
            print('CSAT snapshot', check, flush=True)
            require(json.loads(check)['state'] == 'ready', 'Check CSAT source freshness')
            if not installed:
                print('Snapshot only. Repeat csat-check after installing Quality to verify exact matches.')
                return
            preview = run('exec', '-e', 'QUALITY_CSAT_DIR=', '-e',
                          f'QUALITY_CSAT_FEED_DIR={STORAGE}/{Path(temp).name}',
                          self.api, *CHECK, '--preview', diagnostic=True,
                          context='Quality exact match preflight')
            print('Quality read-only preview', preview, flush=True)
        if not enable:
            return
        require(container(PROJECT, 'api') == self.api, 'Quality changed during CSAT preview')
        output, env, command = self.reader_config(src)
        run(*command, 'up', '-d', '--pull', 'never', '--no-build', '--wait', '--wait-timeout', '100',
            'feed', env=env, context='CSAT reader')
        self.check_reader(container(PROJECT + '-csat-feed', 'feed'), src, output)
        status = run('exec', self.api, *CHECK, '--import-only', diagnostic=True,
                     context='CSAT reader running but initial import')
        print('Quality read check', status)

    def reader_config(self, src):
        output = private_dir(self.storage / 'csat-feed', self.user)
        env = {'QUALITY_FEED_USER': self.user, 'QUALITY_FEED_SOURCE': str(src),
               'QUALITY_FEED_OUTPUT': str(output), 'QUALITY_FEED_IMAGE': self.image}
        command = ['compose', '--project-name', PROJECT + '-csat-feed',
                   '--env-file', '/dev/null', '--file', str(CONFIG / 'quality-csat.yaml')]
        return output, env, command

    def check_reader(self, feed, src, output):
        mounts = field(feed, 'Mounts')
        require(len(mounts) == 2 and mount_for(mounts, '/source', False) == src and
                mount_for(mounts, '/output', True) == output and
                field(feed, 'Config.User') == self.user and field(feed, 'HostConfig.ReadonlyRootfs') and
                field(feed, 'HostConfig.NetworkMode') == 'none', 'Invalid feed isolation')

    def upgrade_reader(self, image_id):
        helper = ROOT / 'scripts/quality-csat-update.py'
        require(helper.resolve() == helper and helper.is_file(), 'Missing CSAT update helper')
        upgrade = runpy.run_path(str(helper))['upgrade']
        upgrade(self, image_id, run=run, field=field, container=container, project=PROJECT, projector=PROJECTOR)

    def launch_csat(self, image_id):
        require(container(PROJECT, 'api') == self.api and field(self.api, 'Image') == image_id,
                'Quality changed after installation, stopping CSAT launch')
        env = dict(v.split('=', 1) for v in field(self.api, 'Config.Env') if '=' in v)
        verify_feed_environment(env)
        require(env.get('DATA_DIR') == STORAGE + '/data', 'Unexpected Quality data directory')
        print('Проверяю CSAT и распределяю подходящие обращения. Обычные задания сохраняются.', flush=True)
        show_csat_result(run('exec', self.api, *LAUNCH, context='CSAT launch (retry update-csat)'))

    def status(self):
        script = """import Database from './server/node_modules/better-sqlite3/lib/index.js';
import {csatStatus} from './server/dist/qaAutomation/csatFeed.js';
import {recoveryStatus} from './server/dist/qaAutomation/recovery.js';
const db = new Database(process.argv[1], {readonly:true,fileMustExist:true});
try {
 const now = Date.now();
 const operators = recoveryStatus(db,now).map(({channel,target,used,missing,recovered,issue})=>
   ({channel,target,used,missing,recovered,issue}));
 console.log(JSON.stringify({operators,csat:csatStatus(db,now)}));
} finally { db.close(); }"""
        print(run('exec', self.api, 'node', '--input-type=module', '-e', script, DATABASE, context='Quality status'))


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest='action', required=True)
    for name in ('preview', 'apply', 'deploy', 'update', 'update-csat', 'csat-check', 'csat-on', 'status'):
        part = sub.add_parser(name)
        if name in ('preview', 'apply', 'deploy'):
            part.add_argument('private_file', type=Path)
        if name == 'apply':
            part.add_argument('fingerprint')
    args = parser.parse_args()
    deployment = Deployment()
    if args.action == 'status':
        return deployment.status()
    if args.action in ('update', 'update-csat'):
        image_id = deployment.release_image(True)
        if args.action == 'update-csat':
            deployment.upgrade_reader(image_id)
        deployment.install_api(image_id)
        if args.action == 'update-csat':
            return deployment.launch_csat(image_id)
        return deployment.status()
    if args.action in ('csat-check', 'csat-on'):
        return deployment.connect(deployment.release_image(False), args.action == 'csat-on')
    payload = read_private(args.private_file)
    image_id = deployment.release_image(True)
    if args.action == 'deploy':
        return deployment.deploy(image_id, payload)
    if args.action == 'preview':
        return deployment.preview(payload)
    return deployment.apply(image_id, payload, args.fingerprint)


if __name__ == '__main__':
    try:
        main()
    except (EOFError, KeyboardInterrupt):
        sys.exit('Interrupted. Check Quality status before retrying.')
    except (OSError, KeyError, ValueError, TypeError):
        sys.exit('Check container settings, private file permissions and free disk space.')
