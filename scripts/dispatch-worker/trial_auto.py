"""Local opt-in for a bounded, developer-only queue. No general or named claim fallback."""
import argparse
from contextlib import ExitStack
import hashlib
import json
from pathlib import Path
import re
import signal
import stat
import sys
import time
import uuid


LAUNCHER_SHA256 = 'e9521e6217450f0dda4b5d72b2ed2e10f1bfa70c1f141b67ca1c897c9e0c5e71'
STATES = {
    'checking': '自检中', 'busy': '等待工作站空闲', 'offline': '等待开发站恢复', 'idle': '等待新试单',
    'claiming': '正在领取', 'working': '正在制作', 'submitted': '已提交待审', 'exhausted': '试单已达上限',
    'stopped': '已停止接新单', 'expired': '等待时间已到', 'changed': '已换版，请重新核对',
    'denied': '试单未开放、授权失效或试用期已结束', 'other': '指定单正在运行',
    'error': '自检或连接未通过，请检查工作站与开发站授权',
    'catalog-offline': '模型目录暂时无法连接，等待重查', 'catalog-failed': '模型目录仍不可用，未接单',
    'space': '制作磁盘空间不足，未接单', 'photoshop': '无法确认 Photoshop 状态，未接单',
    'billing': '费用记录异常', 'failed': '制作或送审未正常完成', 'mismatch': '领取回执不符',
    'claim-error': '网站回执不明', 'blocked': '请先核对上次订单和费用', 'checked': '已人工核对上一次运行',
}
HOLD = {'claiming', 'working', 'billing', 'failed', 'mismatch', 'claim-error'}
PROGRESS = {'checking', 'busy', 'offline', 'catalog-offline', 'idle', 'working', 'submitted'}


def read_status(project, state):
    try:
        data = json.loads(project.rules._read(state, 'status.json'))
    except FileNotFoundError:
        return None
    if (not isinstance(data, dict) or data.get('status') not in STATES or
            not re.fullmatch('[a-f0-9]{32}', data.get('run', '')) or
            not re.fullmatch('DP[A-Za-z0-9_-]{1,48}', data.get('number', 'DPnone'))):
        raise ValueError('自动试单状态异常')
    return data


def stop(project, folder):
    from trial_watch import write_state
    state = folder.parent / 'auto'
    previous = read_status(project, state)
    if previous:
        write_state(project, state, 'stop', previous['run'].encode('ascii'))


def confirm(phrase):
    if not sys.stdin or not sys.stdin.isatty() or input('请输入“' + phrase + '”确认：').strip() != phrase:
        raise RuntimeError('未确认，不启动或变更试单')


class TrialQueue:
    def __init__(self, project, folder, check_enabled=None, *, foreground=False):
        self.project, self.folder = project, folder
        self.root = folder.parent
        self.state = self.root / 'auto'
        self.check_enabled = check_enabled
        self.stop_requested = False
        self.foreground = foreground
        self.last_progress = None

    def report(self, status):
        from trial_watch import write_state
        data = dict(run=self.run_id, version=self.folder.name[4:], status=status, at=int(time.time()))
        if self.number:
            data['number'] = self.number
        write_state(self.project, self.state, 'status.json', json.dumps(data).encode('ascii'))
        # A claim is provisional on every idle poll. Show only confirmed transitions.
        if self.foreground and status in PROGRESS and status != self.last_progress:
            self.last_progress = status
            number = self.number if status in ('working', 'submitted') else None
            try:
                print(STATES[status] + ('：' + number if number else ''), flush=True)
            except (OSError, ValueError):
                pass  # A lost console must not interrupt a claimed order.
        return status

    def ending(self):
        if self.stop_requested:
            return 'stopped'
        try:
            if self.project.rules._read(self.state, 'stop') == self.run_id.encode('ascii'):
                return 'stopped'
        except FileNotFoundError:
            pass
        if time.monotonic() >= self.until:
            return 'expired'

    def wait(self, seconds):
        until = time.monotonic() + seconds
        while time.monotonic() < until and not self.ending():
            time.sleep(1)

    def run(self, client):
        from trial_watch import running
        self.state.mkdir(exist_ok=True)
        with self.project.idle_guard(self.state):
            previous = read_status(self.project, self.state)
            if previous and previous['status'] in HOLD:
                return 'blocked'
            if running(self.project, self.root / 'watch'):
                return 'other'
            self.run_id, self.number, self.claims = uuid.uuid4().hex, None, 0
            self.until = time.monotonic() + 4*3600
            self.report('checking')
            self.site = None
            try:
                return self.loop(client)
            finally:
                if self.site is not None:
                    self.site.client.close()

    def loop(self, client):
        delay, deferred, catalog_failures = 20, False, 0
        while not (end := self.ending()):
            with ExitStack() as stack:
                try:
                    stack.enter_context(self.project.idle_guard(self.root))
                except self.project.Busy:
                    result = 'busy'
                else:
                    if self.project.active(self.root) != self.folder:
                        return self.report('changed')
                    try:
                        if self.site is None:
                            if deferred:
                                client.artwork.check_photoshop_idle(active_only=True)
                            self.site = client.watch_site(active_only=deferred)
                        result = self.precheck(client)
                    except client.CatalogOffline:
                        catalog_failures += 1
                        result = 'catalog-offline' if catalog_failures <= 3 else 'catalog-failed'
                    except client.artwork.PhotoshopBusy:
                        deferred = True
                        result = 'busy'
                    except client.artwork.PlateSpaceLow:
                        result = 'space'
                    except client.artwork.PhotoshopUnavailable:
                        result = 'photoshop'
                    except (client.artwork.Manual, OSError, RuntimeError, ValueError, client.httpx.HTTPError):
                        result = 'error'
                    # Never classify an exception after the claim boundary as a retryable preflight.
                    if result is None:
                        result = self.claim(client)
            self.report(result)
            offline = result in ('offline', 'catalog-offline')
            if not offline and result not in ('busy', 'idle', 'submitted'):
                return result
            if self.claims >= 5:
                return self.report('exhausted')
            self.wait(delay if offline else 20)
            delay = min(delay*2, 120) if offline else 20
        return self.report(end)

    def precheck(self, client):
        try:
            client.probe(self.site)
        except client.httpx.HTTPError as exc:
            if client.worker.transient_site_error(exc):
                return 'offline'
            if isinstance(exc, client.httpx.HTTPStatusError) and exc.response.status_code in (401, 403):
                return 'denied'
            return 'error'
        client.artwork.check_plate_space(self.root / 'jobs')
        client.artwork.check_photoshop_idle(active_only=True)
        if self.check_enabled:
            try:
                self.check_enabled(self.folder)
            except RuntimeError:
                return 'denied'
        return self.ending()

    def claim(self, client):
        # Persist uncertainty before sending. Even a power loss must not replay a claim on login.
        self.number = None
        self.report('claiming')
        if end := self.ending():
            return end
        try:
            result = self.site.action('claimTrial')
        except client.httpx.HTTPStatusError as exc:
            return 'denied' if exc.response.status_code in (401,403) else 'claim-error'
        except (client.httpx.HTTPError, ValueError):
            return 'claim-error'
        if not isinstance(result, dict) or result.get('trial') is not True or 'job' not in result:
            return 'mismatch'
        job = result['job']
        if job is None:
            return 'exhausted' if result.get('exhausted') is True else 'idle'
        if not owned(job):
            return 'mismatch'
        if 'exhausted' in result or not fresh(job):
            reason = '自动试单仅支持新单首轮，回执信息不符，未开始制作'
            return 'mismatch' if client.worker.stop_before_production(self.site, job, reason) else 'claim-error'
        self.claims += 1
        self.number = job['order']['orderNumber']
        return self.make(client, job)

    def make(self, client, job):
        from thread_history import inspect_attempts, known_billing_clear
        jobs = self.root / 'jobs'
        try:
            self.report('working')
            clear = (known_billing_clear(jobs, self.number) and
                     inspect_attempts(jobs, self.number, job['jobId'])['billing'] == 'clear')
        except (OSError, ValueError, RuntimeError):
            clear = False
        if not clear:
            reason = '自动试单的本机状态或费用记录待核对，未开始制作'
            return 'billing' if client.worker.stop_before_production(self.site, job, reason) else 'claim-error'
        ok = client.worker.run_job(self.site, job, jobs, record_trial=True, scoped_trial=True)
        if ok is None:
            return 'claim-error'
        return 'submitted' if ok is True else 'failed'


def owned(job):
    return (isinstance(job, dict) and isinstance(job.get('jobId'), str) and
            re.fullmatch('[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}', job['jobId']) and
            isinstance(job.get('lease'), str) and re.fullmatch('[A-Za-z0-9_-]{16,256}', job['lease']))


def fresh(job):
    if not owned(job) or not isinstance(job.get('order'), dict):
        return False
    order = job['order']
    image = order.get('imageOnly')
    return (type(job.get('attempt')) is int and job['attempt'] == 1 and
            type(job.get('version')) is int and job['version'] == 1 and
            job.get('flatStage') == 'preview' and type(image) is bool and job.get('singleReview', False) is (not image) and
            isinstance(order.get('orderNumber'), str) and bool(re.fullmatch('DP[A-Za-z0-9_-]{1,48}', order['orderNumber'])))


def bootstrap(expected):
    if (sys.platform != 'win32' or sys.version_info[:2] != (3,12) or sys.maxsize < 2**32 or
            not sys.flags.isolated or not sys.dont_write_bytecode or not sys.flags.utf8_mode):
        raise RuntimeError('仅支持原 Windows 画师环境 -I -B -X utf8')
    path = Path(__file__).absolute()
    root = path.parents[2]
    launcher = root / 'artist-orders.pyz'
    info = launcher.lstat()
    if (launcher.resolve(strict=True) != launcher or info.st_nlink != 1 or not stat.S_ISREG(info.st_mode) or
            getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT or
            path.resolve(strict=True) != path or Path(sys.executable) != root / 'venv/Scripts/python.exe' or
            info.st_size > 2*1024**2 or hashlib.sha256(launcher.read_bytes()).hexdigest() != LAUNCHER_SHA256):
        raise RuntimeError('请从已核验的私有安装目录启动')
    sys.path.insert(0, str(launcher))
    import trial_project as project
    folder = project.active(root)
    if root != project.update.ROOT or path != folder / 'worker/trial_auto.py' or folder.name[4:] != expected:
        raise RuntimeError('与人工核验的启用版不符')
    sys.path.insert(1, str(path.parent))
    return project, folder


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=('start','status','stop','acknowledge','setup','disable','uninstall','run'))
    parser.add_argument('--expect', required=True)
    args = parser.parse_args()
    project, folder = bootstrap(args.expect)
    import trial_auto_login as login
    from trial_watch import running
    state = folder.parent / 'auto'
    if args.mode in ('setup','disable','uninstall'):
        return login.manage(args.mode, folder, project)
    if args.mode == 'stop':
        stop(project, folder)
        print('已请求停止后续领取，不中断当前制作。')
        return 0
    if args.mode == 'status':
        data = read_status(project, state)
        print('运行中' if running(project, state) else '未运行。上次记录：',
              STATES[data['status']] if data else '无', data.get('number','') if data else '')
        return 0
    if args.mode in ('start', 'acknowledge'):
        login.require_local_owner()
    station = TrialQueue(project, folder, login.require_enabled if args.mode == 'run' else None,
                         foreground=args.mode == 'start')
    if args.mode == 'acknowledge':
        with project.idle_guard(state):
            data = read_status(project, state)
            if not data or data['status'] not in HOLD:
                raise RuntimeError('无待核记录')
            print(STATES[data['status']], data.get('number','单号未知'), '核对网站记录和上游账单后方可解除暂停。')
            confirm('已核对订单和费用')
            station.run_id, station.number = data['run'], data.get('number')
            station.report('checked')
            return 0
    if args.mode == 'start':
        print('仅限开发站授权的测试买家，最多等单 4 小时，每个窗口最多 5 单，每单可能产生多次生图费用。')
        confirm('同意付费试单')
    else:
        login.require_enabled(folder)
    import trial_client
    def stop_after_job(*_):
        station.stop_requested = True
    signal.signal(signal.SIGINT, stop_after_job)
    result = station.run(trial_client)
    normal = result in ('stopped', 'expired', 'exhausted')
    print(STATES[result] + ('，本次未接单' if normal and not station.claims else ''))
    # Business stops must not trigger another paid attempt via scheduler recovery.
    return 0 if args.mode == 'run' or normal else 1


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (Exception, KeyboardInterrupt) as exc:
        print('自动试单中止，请检查本机状态：', type(exc).__name__)
        # Only an unhandled process crash may trigger Task Scheduler recovery.
        sys.exit(0 if sys.argv[1:2] == ['run'] else 1)
