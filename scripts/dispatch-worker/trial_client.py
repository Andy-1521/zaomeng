"""Windows trial: station checks, certificate enrollment and explicit production."""
import datetime
import getpass
import http.client
import json
import os
from pathlib import Path
import re
import ssl
import sys
import time
import uuid

import httpx
import artwork
import project_artist
import worker

# The v6 launcher verifies an entire immutable snapshot. Station state stays
# alongside the snapshots so changing versions cannot change device identity.
WORKER = Path(__file__).resolve().parent
SNAPSHOT = WORKER.parent if WORKER.name == 'worker' and WORKER.parent.name.startswith('dev-') else None
if SNAPSHOT is not None and not re.fullmatch(r'dev-[0-9a-f]{64}', SNAPSHOT.name):
    raise RuntimeError('开发项目版本目录不完整，未接单')
if SNAPSHOT is None:
    import trial_rules
ROOT = SNAPSHOT.parent if SNAPSHOT is not None else WORKER.parent
ORIGIN = 'https://192.168.31.220:5002'
RUNNINGHUB = 'visual-design.runninghub.api'


def identity(folder):
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import NameOID, ExtendedKeyUsageOID

    folder.mkdir(parents=True, exist_ok=True)
    key = folder / 'client.key'
    cert = folder / 'client.crt'
    if not key.exists():
        secret = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        with key.open('xb') as f:
            f.write(secret.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                         serialization.NoEncryption()))
    if not cert.exists():
        secret = serialization.load_pem_private_key(key.read_bytes(), password=None)
        name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, 'Zaomeng Windows Trial')])
        now = datetime.datetime.now(datetime.timezone.utc)
        certificate = (x509.CertificateBuilder().subject_name(name).issuer_name(name)
                       .public_key(secret.public_key()).serial_number(x509.random_serial_number())
                       .not_valid_before(now - datetime.timedelta(minutes=5))
                       .not_valid_after(now + datetime.timedelta(days=3))
                       .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
                       .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.CLIENT_AUTH]), critical=False)
                       .sign(secret, hashes.SHA256()))
        with cert.open('xb') as f:
            f.write(certificate.public_bytes(serialization.Encoding.PEM))
    public = x509.load_pem_x509_certificate(cert.read_bytes())
    return cert, key, public.fingerprint(hashes.SHA256()).hex()[:16]


def enroll(cert, fingerprint):
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.load_verify_locations(cafile=str(ROOT / 'server.crt'))
    conn = http.client.HTTPSConnection('192.168.31.220', 5002, context=context, timeout=15)
    try:
        conn.request('POST', '/pair', body=cert.read_bytes(), headers={'Content-Type': 'application/x-pem-file'})
        response = conn.getresponse()
        if response.status != 200 or json.loads(response.read(1024)).get('fingerprint') != fingerprint:
            raise RuntimeError('配对申请未确认')
    finally:
        conn.close()
    print('开发机配对指纹：', fingerprint, '（只发送指纹，不发送密钥）')


def request_pair(server, cert, key):
    import image_channels
    image_channels.check_windows_store()
    print('等待 Mac 就绪（最多 3 分钟）。请在 Mac 点「检查并等待连接」。', flush=True)
    try:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        context.load_verify_locations(cafile=str(server))
        context.load_cert_chain(cert, key)
        conn = http.client.HTTPSConnection('192.168.31.220', 8766, context=context, timeout=180)
        try:
            # Retry only an unopened socket, never a submitted authorization request.
            until = time.monotonic() + 180
            while True:
                try:
                    conn.connect()
                    break
                except ConnectionRefusedError:
                    if time.monotonic() >= until:
                        raise
                    time.sleep(2)
            print('已连接，请在 Mac 核对设备并点「仅发送一次」。', flush=True)
            conn.request('POST', '/yanzu/setup', body=b'')
            response = conn.getresponse()
            if response.status == 200:
                data = response.read(2049)
                if len(data) <= 2048:
                    return data
        finally:
            conn.close()
    except ConnectionRefusedError:
        raise artwork.Manual('Mac 尚未就绪，请先在 Mac 完成「检查并等待连接」，再运行 import-pair。') from None
    except (OSError, ValueError, http.client.HTTPException):
        raise artwork.Manual('无法完成安全连接，请核对配对并重新启动配置。') from None
    raise artwork.Manual('未收到有效的授权，请重新启动配置。')


def configure_key():
    import image_channels
    if not sys.stdin.isatty():
        raise RuntimeError('请在 Windows 交互终端中输入')
    value = getpass.getpass('仅在此电脑保存 RunningHub API Key（输入不显示，留空取消）：').strip()
    if not value:
        return 1
    if not value.isascii() or not value.isprintable() or ' ' in value:
        raise RuntimeError('凭据格式不正确')
    image_channels._save_windows_key(RUNNINGHUB, value)
    print('已保存到当前 Windows 用户的凭据管理器，未调用生图。')
    return 0


def probe(site):
    # This query is read-only and cannot claim or requeue an order.
    result = site.action('archivedDeliveries', jobIds=[str(uuid.uuid4())])
    if result.get('deliveries') != []:
        raise RuntimeError('开发站只读核验未通过')


def load_rules(*, initialize=False):
    try:
        if SNAPSHOT is not None:
            project = SNAPSHOT / 'project'
            if project.resolve() != project or not (project / 'AGENTS.md').is_file():
                raise RuntimeError('本地画师项目快照异常，未接单')
            return project
        return trial_rules.snapshot(ROOT, initialize=initialize)
    except (OSError, UnicodeError) as exc:
        raise RuntimeError(f'本机画师规范读写失败（{type(exc).__name__}），请检查文件、权限或占用；未接单') from None


def model_diagnostics(results):
    # Advisory only. Never copy response bodies, headers, exception text or account data.
    if SNAPSHOT is None or os.environ.get('DISPATCH_IMAGE_CHANNELS') != 'primary':
        return
    import trial_rules
    try:
        share = ROOT / 'rules'
        request = json.loads(trial_rules._read(share, 'maintenance-request.json'))['message']
        identifier = request['id']
        if request['action'] != 'models' or not re.fullmatch('[a-f0-9]{64}', identifier):
            return
        codes = {family: results[family] for family in ('gpt', 'google')}
        if not all(re.fullmatch('ok|listed-only|bad-catalog|missing-model|method-unsupported|methods-unknown|catalog-incomplete|'
                                'connect|transport|timeout|not-json|html|'
                                'http-[1-5][0-9]{2}|local-config|invalid', value) for value in codes.values()):
            return
        data = dict(id=identifier, version=SNAPSHOT.name[4:], **codes)
        trial_rules._replace(share, 'model-check.json', json.dumps(data).encode('ascii'))
    except (KeyError, OSError, RuntimeError, ValueError, TypeError, RecursionError):
        pass  # Diagnostics must not change the result of the actual model check.


def check_diagnostics(results):
    # Unsigned hints for one signed check. Never persist a message from a subprocess or an order.
    if SNAPSHOT is None or os.environ.get('DISPATCH_IMAGE_CHANNELS') != 'primary':
        return
    import trial_rules
    from trial_doctor import STATION_ERRORS
    try:
        share = ROOT / 'rules'
        request = json.loads(trial_rules._read(share, 'maintenance-request.json'))['message']
        identifier, version = request['id'], SNAPSHOT.name[4:]
        if (request['action'] != 'check' or request['previous'] != version or request['target'] != version
                or not re.fullmatch('[a-f0-9]{64}', identifier)):
            return
        allowed = {'photoshop': ('busy', *STATION_ERRORS), 'codex': ('missing', 'login', 'config', 'sandbox', 'thread', 'timeout', 'command',
                                              *project_artist.THREAD_ISSUES),
                   'channels': ('missing',), 'site': ('offline', 'tls', 'timeout', 'denied', 'gateway'),
                   'local': ('project', 'disk', 'runtime-unknown',
                       'system-full', 'system-low', 'profile-full', 'profile-low', 'temp-full', 'temp-low')}
        codes = {name: results[name] for name in allowed}
        if not all(codes[name] in ('ok', 'failed', 'skipped', *extra) for name, extra in allowed.items()):
            return
        data = dict(id=identifier, version=version, **codes)
        trial_rules._replace(share, 'station-check.json', json.dumps(data).encode('ascii'))
    except (KeyError, OSError, RuntimeError, ValueError, TypeError, RecursionError):
        pass


def station_paths(project):
    jobs = ROOT / 'jobs'
    jobs.mkdir(exist_ok=True)
    os.environ.pop('DISPATCH_WORKER_TOKEN', None)
    os.environ.update(DISPATCH_CODEX_PROJECT=str(project), DISPATCH_WORK_DIR=str(jobs),
                      DISPATCH_SITE_URL=ORIGIN, DISPATCH_LAN_CA_FILE=str(ROOT / 'server.crt'),
                      DISPATCH_DEV_TRIAL='1', DISPATCH_CONCURRENCY='1')
    return jobs


def open_site(cert, key):
    hosts = json.loads((ROOT / 'hosts.json').read_bytes())
    return worker.Site(ORIGIN, None, hosts, trial_cert=(cert, key))


class CatalogOffline(RuntimeError):
    """Only the read-only catalog check failed, with no permanent errors."""


def watch_site(*, active_only=False, plate_only=False):
    """Preflight once in the process that will run the job, without re-enrolling."""
    if SNAPSHOT is None or sys.platform != 'win32':
        raise RuntimeError('后台等单仅支持 Windows 已核验的开发版')
    from trial_doctor import inspect_station
    import trial_rules
    os.environ['DISPATCH_IMAGE_CHANNELS'] = 'primary'
    local = Path(os.environ['LOCALAPPDATA']) / 'ZaomengDispatch' / 'trial' / ROOT.name
    for path in (ROOT / 'server.crt', local / 'client.crt', local / 'client.key'):
        trial_rules._validate_path(path, False)
    jobs = station_paths(load_rules())
    trial_rules._validate_path(jobs, True)
    artwork.check_plate_space(jobs)
    if not inspect_station(jobs, defer_busy=True, active_only=active_only):
        raise RuntimeError('开发画师自检未通过')
    project_artist.configuration()
    if not plate_only:
        import image_channels
        if not image_channels.preflight():
            raise RuntimeError('开发画师生图配置未通过')
        results = {}
        if not image_channels.check_models(results):
            failures = set(results.values()) - {'ok', 'listed-only'}
            if (set(results) == {'gpt', 'google'} and failures and
                    failures <= {'connect', 'timeout', 'http-502', 'http-503', 'http-504'}):
                raise CatalogOffline('模型目录暂时无法连接')
            raise RuntimeError('模型目录检查未通过')
    return open_site(local / 'client.crt', local / 'client.key')


def main(mode):
    if sys.platform != 'win32' or mode not in ('setup', 'pair', 'check', 'once', 'key', 'keys', 'models', 'import-pair', 'rules'):
        raise RuntimeError('仅用于 Windows 开发试运行')
    if mode == 'rules':
        project = load_rules(initialize=True)
        if SNAPSHOT is not None:
            # Import the modules the live check would need, without probing the station.
            try:
                import image_channels
                import trial_doctor
                import thread_context
                import thread_entry
                import thread_history
                import trial_watch
                import trial_auto
                import trial_auto_login
            except ImportError as exc:
                raise RuntimeError(f'开发画师缺少运行依赖：{exc.name}，未接单') from None
            print('开发项目已核验：', SNAPSHOT.name.removeprefix('dev-'), '（未接单）')
        else:
            print('本机规范已核验：', project_artist.project_workflow(project)[0])
            print('仅供维护的目录：', ROOT / 'rules', '（本次不改共享设置，未接单）')
        return 0
    if mode == 'key':
        return configure_key()
    import image_channels
    if mode == 'keys':
        return image_channels.configure_keys()
    if mode == 'models':
        os.environ.update(DISPATCH_SITE_URL=ORIGIN, DISPATCH_DEV_TRIAL='1')
        os.environ.setdefault('DISPATCH_IMAGE_CHANNELS', 'primary')
        results = {}
        ready = image_channels.check_models(results)
        model_diagnostics(results)
        return 0 if ready else 1
    local = Path(os.environ['LOCALAPPDATA']) / 'ZaomengDispatch' / 'trial' / ROOT.name
    if mode == 'import-pair':
        files = ROOT / 'server.crt', local / 'client.crt', local / 'client.key'
        if not all(path.is_file() and not path.is_symlink() for path in files):
            raise artwork.Manual('找不到原有配对证书，请核对当前 Windows 用户和安装目录。')
        return image_channels.import_pair(lambda: request_pair(*files))
    results = dict(photoshop='skipped', codex='skipped', channels='skipped', site='skipped', local='failed')
    try:
        return _run_station(mode, local, results)
    except artwork.PlateSpaceLow as exc:
        results['local'] = exc.code
        print('工作站空间检查未通过：', str(exc), flush=True)
        return 1
    finally:
        if mode == 'check':
            check_diagnostics(results)


def auto_running():
    state = ROOT / 'auto'
    if not os.path.lexists(state / '.dev-task.lock'):
        return False
    # The one-shot subprocess starts in the snapshot, without the launcher on sys.path.
    import desktop_maintenance
    import trial_watch
    sys.path.insert(0, str(desktop_maintenance.verified_launcher()))
    try:
        import trial_project
        return trial_watch.running(trial_project, state)
    finally:
        sys.path.pop(0)


def _run_station(mode, local, results):
    import image_channels
    from trial_doctor import inspect_station
    if mode == 'once' and SNAPSHOT is not None and auto_running():
        raise RuntimeError('自动试单正在运行，请勿同时使用单次接单')
    project = ROOT / 'project' if mode == 'pair' and SNAPSHOT is None else load_rules(initialize=mode == 'setup')
    if SNAPSHOT is not None:
        print('开发画师项目版本：', SNAPSHOT.name.removeprefix('dev-'), flush=True)
    jobs = station_paths(project)
    cert, key, fingerprint = identity(local)
    if mode in ('setup', 'pair'):
        enroll(cert, fingerprint)
        if mode == 'pair':
            return 0
    os.environ.setdefault('DISPATCH_IMAGE_CHANNELS', 'primary')
    if mode in ('check', 'once'):
        artwork.check_plate_space(jobs)
    print('正在检查 Photoshop 和 Codex，请留意 Photoshop 弹窗。')
    results['local'] = 'skipped'
    ready = inspect_station(jobs, results) if mode == 'check' else inspect_station(jobs)
    results['channels'] = 'failed'
    channels_ok = image_channels.preflight()
    results['channels'] = 'ok' if channels_ok else 'missing'
    ready = channels_ok and ready
    if mode == 'setup':
        print('开发机配对指纹：', fingerprint, '。等待 Mac 确认设备，未接单。')
        return 0 if ready else 1
    # A closed development bridge should not hide a successful local check.
    if ready:
        results['local'] = 'project'
        project_artist.configuration()
        results['local'] = 'disk'
        artwork.check_plate_space(jobs)
        results['local'] = 'ok'
    results['site'] = 'failed'
    site = open_site(cert, key)
    try:
        try:
            probe(site)
        except httpx.HTTPStatusError as exc:
            if exc.response.status_code in (401, 403):
                results['site'] = 'denied'
            elif exc.response.status_code in (502, 503, 504):
                results['site'] = 'gateway'
            raise
        except httpx.TransportError as exc:
            if isinstance(exc.__cause__, ssl.SSLError) or 'CERTIFICATE' in str(exc).upper():
                results['site'] = 'tls'
            elif isinstance(exc, httpx.TimeoutException):
                results['site'] = 'timeout'
            else:
                results['site'] = 'offline'
            raise
        results['site'] = 'ok'
        print('已连接开发站 5001。')
        if not ready:
            print('自检未完成，未领取任务。')
            return 1
        if SNAPSHOT is None:
            print('画师规范：', project_artist.project_workflow(project)[0][:16])
        if mode == 'check':
            return 0
        if not image_channels.check_models():
            print('模型检查未通过，未领取任务。')
            return 1
        # The desktop may have changed while checking Codex, the site and models.
        artwork.check_plate_space(jobs)
        try:
            artwork.check_photoshop_idle(active_only=True)
        except artwork.PhotoshopBusy:
            print('Photoshop 有打开的文档，未领取任务。')
            return 1
        except artwork.PhotoshopUnavailable:
            print('无法确认 Photoshop 空闲，请检查软件和弹窗，未领取任务。')
            return 1
        job = site.action('claim', slots=1, twoStage=True, singleReview=True).get('job')
        if not job:
            print('暂无可领取的开发任务，已退出。')
            return 0
        print('已领取一轮开发制作任务。')
        options = {'record_trial': True} if SNAPSHOT is not None else {}
        return 0 if worker.run_job(site, job, jobs, **options) else 1
    finally:
        site.client.close()


if __name__ == '__main__':
    try:
        raise SystemExit(main(sys.argv[1]))
    except (artwork.Manual, RuntimeError) as exc:
        print('开发试运行停止：', exc)
        raise SystemExit(1)
    except (OSError, ValueError, http.client.HTTPException, httpx.HTTPError) as exc:
        print('开发端连接或配置异常：', type(exc).__name__, '请核对局域网、设备配对和安装窗口。')
        raise SystemExit(1)
