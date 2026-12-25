"""Windows v6: one explicit development order, including legacy approved plates."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import uuid


STATES = {
    'checking': '正在自检', 'busy': '等待 Photoshop 或画师工作站空闲', 'waiting': '等待指定订单',
    'offline': '开发站暂时离线，等待重连', 'claiming': '正在领取', 'preview': '正在制作画面',
    'approval': '等待网站人工确认画面', 'approved': '正在制作已确认画面的 PSD',
    'submitted': '本轮已提交网站，结果以审稿页为准', 'stopped': '已停止等单',
    'failed': '制作中断，请核对本单记录', 'expired': '等单时限已到',
    'changed': '启用版本已改变，请核对后重新启动',
    'mismatch': '订单、阶段或送审版本不符，已停止。核对最新要求及费用后重新跟单',
    'claim-error': '领取或报停结果不明，先核对网站，不自动重试', 'error': '检查未通过，请核对本机环境和开发站授权',
    'billing': '本机有待核对的生图记录，未开始本轮制作',
}
REQUEUED = '提交时要求已更新，网站已转待续作。已停止跟单，请先核对新要求及费用。'
ONCE_STATES = {
    'busy': '工作站忙，单次制版已停止',
    'offline': '开发站离线，单次制版已停止',
    'approval': '本次未领取：没有可领取的指定版次，请核对平面确认及队列',
}


def status_text(data):
    status = data['status']
    if status == 'mismatch' and data.get('requeued') is True:
        return REQUEUED
    if data.get('once') is True and status in ONCE_STATES:
        return ONCE_STATES[status]
    return STATES[status]


def current(project, state):
    try:
        data = json.loads(project.rules._read(state, 'status.json'))
    except FileNotFoundError:
        return None
    if (data['status'] not in STATES or not re.fullmatch('[0-9a-f]{32}', data['run']) or
            not re.fullmatch('DP[A-Za-z0-9_-]{1,48}', data['number'])):
        raise ValueError('本机等单状态异常')
    return data


def running(project, state):
    if not os.path.lexists(state / '.dev-task.lock'):
        return False
    try:
        with project.idle_guard(state):
            return False
    except project.Busy:
        return True


def summary(project, state):
    data = current(project, state)
    if not data:
        return {'running': False, 'status': '未启动过后台跟单'}
    return {'running': running(project, state), 'status': status_text(data), 'orderNumber': data['number']}


def write_state(project, state, name, value):
    # On Windows an overlapping status reader can briefly block an atomic replace.
    for delay in (.03, .08, .2, .4, None):
        try:
            project.rules._replace(state, name, value)
            return
        except PermissionError:
            if delay is None:
                raise
            time.sleep(delay)


class Watch:
    def __init__(self, project, folder, number, *, job_id=None, run_id=None, flat_version=None):
        if not isinstance(number, str) or not re.fullmatch('DP[A-Za-z0-9_-]{1,48}', number):
            raise ValueError('请使用完整的 DP 单号')
        if (job_id, run_id) != (None, None) and (str(uuid.UUID(job_id)) != job_id or
                not re.fullmatch('[0-9a-f]{32}', run_id or '')):
            raise ValueError('指定任务或运行编号无效')
        if flat_version is not None and (not job_id or type(flat_version) is not int or not 0 < flat_version < 2**31):
            raise ValueError('只制版需要指定任务和有效的平面稿版本')
        self.job_id, self.launch_id = job_id, run_id
        self.requested_flat_version = flat_version
        self.plate_for = job_id if flat_version is not None else None
        self.flat_version = flat_version
        self.project, self.folder, self.number = project, folder, number
        self.root = folder.parent
        self.state = self.root / 'watch'
        self.deadline = time.time() + 4*3600
        self.once = False

    def report(self, status):
        data = dict(status=status, run=self.run_id, number=self.number, version=self.folder.name[4:])
        if self.job_id:
            data['job'] = self.job_id
        if self.once:
            data['once'] = True
        # The signed v6 protocol has only mismatch. Keep the more specific
        # website receipt local, independent of possibly older attempt history.
        if status == 'mismatch' and self.requeued:
            data['requeued'] = True
        write_state(self.project, self.state, 'status.json', json.dumps(data).encode('ascii'))
        return status

    def finish(self, status):
        # A local write failure cannot undo the website's submission or stop receipt.
        try:
            self.report(status)
        except (OSError, RuntimeError):
            print('本机跟单状态未写入，请先核对网站记录。', flush=True)
        return status

    def ending(self):
        try:
            if self.project.rules._read(self.state, 'stop') == self.run_id.encode('ascii'):
                return 'stopped'
        except FileNotFoundError:
            pass
        if time.time() >= self.deadline:
            return 'expired'

    def wait(self, seconds):
        until = time.monotonic() + seconds
        while time.monotonic() < until and not self.ending():
            time.sleep(1)

    def run(self, client, *, expires=None, once=False):
        if once and self.requested_flat_version is None:
            raise ValueError('单次制版必须指定已确认的平面稿版本')
        self.state.mkdir(exist_ok=True)
        # A separate lifetime lock leaves maintenance available between polls.
        with self.project.idle_guard(self.state):
            if running(self.project, self.root / 'auto'):
                raise self.project.Busy('自动试单正在运行，请先停止并确认空闲')
            if expires is not None and time.time() > expires:
                raise RuntimeError('启动确认超时，未领取')
            self.once = once
            self.run_id = self.launch_id or uuid.uuid4().hex
            self.requeued = False
            self.plate_for = self.job_id if self.requested_flat_version is not None else None
            self.flat_version = self.requested_flat_version
            self.local_history_checked = False
            self.report('checking')
            self.site = None
            try:
                if expires is not None:
                    # An orphaned slow child must not start after its launcher timed out.
                    while time.time() < expires:
                        try:
                            if self.project.rules._read(self.state, 'permit') == self.run_id.encode('ascii'):
                                break
                        except FileNotFoundError:
                            pass
                        time.sleep(.1)
                    else:
                        return self.finish('expired')
                return self.finish(self.loop(client, once=once))
            except Exception:
                self.finish('error')
                raise
            finally:
                if self.site is not None:
                    self.site.client.close()

    def loop(self, client, *, once=False):
        delay = 20
        waiting_for_photoshop = False
        while True:
            end = self.ending()
            if end:
                return end
            try:
                with self.project.idle_guard(self.root):
                    if self.project.active(self.root) != self.folder:
                        return 'changed'
                    if self.site is None:
                        self.report('checking')
                        try:
                            scope = {'plate_only': True} if self.requested_flat_version is not None else {}
                            # An initial busy document may have been closed by quitting Photoshop.
                            if waiting_for_photoshop:
                                client.artwork.check_photoshop_idle(active_only=True)
                                if end := self.ending():
                                    return end
                                self.site = client.watch_site(active_only=True, **scope)
                            else:
                                self.site = client.watch_site(**scope)
                        except client.artwork.PhotoshopBusy:
                            waiting_for_photoshop = True
                            # Safe only before claiming. Never retry an ambiguous production result.
                            raise self.project.Busy('Photoshop 有打开的文档') from None
                    result = self.poll(client)
            except self.project.Busy:
                result = 'busy'
            if once or result not in ('busy', 'offline', 'waiting', 'approval'):
                return result
            self.report(result)
            self.wait(delay if result == 'offline' else 20)
            delay = min(delay*2, 120) if result == 'offline' else 20

    def submitted_flat(self, version):
        self.flat_version = version

    def submission_requeued(self):
        self.requeued = True

    def poll(self, client):
        from thread_history import inspect_attempts, known_billing_clear
        # Back off only on an unambiguous read failure. Never retry a lost claim response.
        try:
            client.probe(self.site)
        except client.httpx.HTTPError as exc:
            if not client.worker.transient_site_error(exc):
                raise
            return 'offline'
        jobs = self.root / 'jobs'
        client.artwork.check_plate_space(jobs)
        scope = {}
        if self.job_id:
            if (not self.plate_for or self.requested_flat_version is not None) and (
                    inspect_attempts(jobs, self.number, self.job_id)['billing'] != 'clear'):
                return 'billing'
            scope['jobId'] = self.job_id
        elif not self.local_history_checked:
            # Avoid scanning every order in the workstation on each idle poll.
            if not known_billing_clear(jobs, self.number):
                return 'billing'
            self.local_history_checked = True
        if self.plate_for:
            scope.update(jobId=self.plate_for, approvedOnly=True, expectedFlatVersion=self.flat_version)
        else:
            scope['singleReview'] = True
        # The desktop can change between preflight, waiting for work and PSD approval.
        try:
            client.artwork.check_photoshop_idle(active_only=True)
        except client.artwork.PhotoshopBusy:
            return 'busy'
        end = self.ending()
        if end:
            return end
        self.report('claiming')
        try:
            result = self.site.action('claimOrder', orderNumber=self.number, **scope)
        except client.httpx.HTTPStatusError as exc:
            return 'mismatch' if self.plate_for and exc.response.status_code == 409 else 'claim-error'
        except (client.httpx.HTTPError, ValueError):
            return 'claim-error'
        if not isinstance(result, dict) or 'job' not in result:
            return 'mismatch'
        job = result['job']
        if job is None:
            return 'approval' if self.plate_for else 'waiting'
        if not isinstance(job, dict) or not isinstance(job.get('order'), dict):
            return 'mismatch'
        stage, order = job.get('flatStage'), job['order']
        single_review = job.get('singleReview', False)
        if (order.get('orderNumber') != self.number or type(order.get('imageOnly')) is not bool or
                type(single_review) is not bool or (single_review and (stage != 'preview' or order['imageOnly'])) or
                not isinstance(job.get('jobId'), str) or not job['jobId'] or stage not in ('preview', 'approved') or
                (self.job_id and job['jobId'] != self.job_id) or
                (self.plate_for and (stage != 'approved' or job['jobId'] != self.plate_for or
                                     type(job.get('flatVersion')) is not int or job['flatVersion'] != self.flat_version)) or
                (stage == 'approved' and order['imageOnly'])):
            return 'mismatch'
        lease = job.get('lease')
        try:
            if str(uuid.UUID(job['jobId'])) != job['jobId'] or not isinstance(lease, str) or not 16 <= len(lease) <= 256:
                return 'mismatch'
        except ValueError:
            return 'mismatch'
        if not self.job_id and not self.plate_for:
            # A number-only watch learns the exact job here, including attempts with unreadable summaries.
            if inspect_attempts(jobs, self.number, job['jobId'])['billing'] != 'clear':
                reason = '本机有未确认的生图记录，已停止制作，请核对上游任务及扣费'
                return 'billing' if client.worker.stop_before_production(self.site, job, reason) else 'claim-error'
        try:
            self.report(stage)
        except (OSError, RuntimeError):
            reason = '制作端无法写入跟单状态，本轮未开始制作，请检查本机磁盘空间、文件占用和目录权限'
            return 'failed' if client.worker.stop_before_production(self.site, job, reason) else 'claim-error'
        submitted = client.worker.run_job(self.site, job, jobs, record_trial=True, scoped_trial=True,
                                          on_flat_review=self.submitted_flat, on_requeued=self.submission_requeued)
        if self.requeued:
            return 'mismatch'
        if submitted is None:
            return 'claim-error'
        if not submitted:
            return 'failed'
        if single_review or stage == 'approved' or order['imageOnly']:
            return 'submitted'
        if type(self.flat_version) is not int or self.flat_version < 1:
            return 'mismatch'
        self.plate_for = job['jobId']
        return 'approval'


def bootstrap():
    if sys.platform != 'win32' or not sys.flags.isolated or not sys.dont_write_bytecode:
        raise RuntimeError('请用 Windows 画师环境和 -I -B 启动')
    path = Path(__file__).absolute()
    root = path.parents[2]
    launcher = root / ('artist-orders.pyz' if sys.argv[1:] == ['control'] else 'artist-v6.pyz')
    if (launcher.resolve(strict=True) != launcher or launcher.stat().st_nlink != 1 or
            path.resolve(strict=True) != path or Path(sys.executable) != root / 'venv/Scripts/python.exe'):
        raise RuntimeError('请从已核验的私有安装目录启动')
    sys.path.insert(0, str(launcher))
    import trial_project as project
    if root != project.update.ROOT or path != project.active(root) / 'worker/trial_watch.py':
        raise RuntimeError('不是当前启用的开发画师版本')
    return project, path


def stop(project, state, data):
    write_state(project, state, 'stop', data['run'].encode('ascii'))


def observation(project, root, number, job):
    from thread_history import inspect_attempts
    state = root / 'watch'
    live = running(project, state)
    data = current(project, state)
    same = data and data['number'] == number and data.get('job') == job
    run = data['run'] if same else None
    stopping = False
    if live and same:
        try:
            stopping = project.rules._read(state, 'stop') == run.encode('ascii')
        except FileNotFoundError:
            pass
    return dict(run=run, running=live, stopping=stopping,
                state=data['status'] if same else ('other' if live else 'none'),
                **inspect_attempts(root / 'jobs', number, job))


def report_exit(project, folder, msg, status):
    # Optional, unsigned hint for this status request. Never change the signed watch result.
    from thread_history import EXIT_HINTS, exit_diagnostic, failed_process
    try:
        version = folder.name[4:]
        if (not failed_process(status) or msg['previous'] != version or
                not re.fullmatch('[a-f0-9]{64}', msg['id'])):
            return
        code = exit_diagnostic(folder.parent/'jobs', msg['number'], msg['job'], status['stage'], status['attempt'])
        if code in EXIT_HINTS:
            hint = dict(id=msg['id'], version=version, attempt=status['attempt'], code=code)
            project.rules._replace(folder.parent/'rules', 'watch-check.json', json.dumps(hint).encode('ascii'))
    except (KeyError, OSError, RuntimeError, ValueError, TypeError):
        pass


def control(project, folder, msg):
    """Only the opted-in supervisor calls this on a verified private snapshot."""
    root, state = folder.parent, folder.parent / 'watch'
    number, job = msg['number'], msg['job']

    def observe():
        return observation(project, root, number, job)

    if msg['action'] == 'watch-status':
        status = observe()
        report_exit(project, folder, msg, status)
        return dict(result='ok', watch=status)
    if msg['action'] == 'watch-stop':
        # Never block behind Photoshop. A stale marker cannot stop a newer run.
        data = current(project, state)
        if (not data or not running(project, state) or data.get('job') != job or
                data['number'] != number or data['run'] != msg['run']):
            return dict(result='changed')
        stop(project, state, data)
        status = observe()
        if status['run'] != msg['run'] or (status['running'] and not status['stopping']):
            return dict(result='changed')
        return dict(result='ok', watch=status)
    plate_only = 'flatVersion' in msg
    if msg['action'] != 'watch-start' or msg.get('paid') is not (not plate_only):
        return dict(result='failed')
    try:
        with project.idle_guard(root):
            if project.active(root) != folder or folder.name[4:] != msg['previous']:
                return dict(result='changed')
            state.mkdir(exist_ok=True)
            status = observe()
            if status['running'] or running(project, root / 'auto'):
                return dict(result='busy')
            if status['billing'] != 'clear':
                return dict(result='billing')
            expires = msg['issued'] + 30
            if msg['prior'] != status['run'] or time.time() >= expires:
                return dict(result='changed')
            run = msg['id'][:32]
            args = ('--job', job, '--run-id', run, '--expires', str(expires))
            if plate_only:
                args += ('--flat-version', str(msg['flatVersion']))
            child = spawn(folder / 'worker/trial_watch.py', number, *args)
            for _ in range(100):
                data = current(project, state)
                if data and data['run'] == run and running(project, state):
                    status = observe()
                    if status['running'] and status['run'] == run and time.time() < expires - 1:
                        write_state(project, state, 'permit', run.encode('ascii'))
                        return dict(result='ok', watch=status)
                if child.poll() is not None:
                    break
                time.sleep(.1)
            return dict(result='failed')
    except project.Busy:
        return dict(result='busy')


def spawn(path, number, *args):
    flags = subprocess.CREATE_NO_WINDOW | getattr(subprocess, 'BELOW_NORMAL_PRIORITY_CLASS', 0)
    return subprocess.Popen([sys.executable, '-I', '-B', '-X', 'utf8', path, 'run', number, *args],
                            cwd=path.parents[2], creationflags=flags,
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def launch_plate(project, folder, watcher):
    try:
        with project.idle_guard(watcher.root):
            if project.active(watcher.root) != folder:
                return 'changed'
            watcher.state.mkdir(exist_ok=True)
            if running(project, watcher.state):
                return 'busy'
            expires = int(time.time()) + 30
            run = watcher.launch_id
            child = spawn(folder / 'worker/trial_watch.py', watcher.number, '--job', watcher.job_id,
                          '--run-id', run, '--expires', str(expires), '--flat-version',
                          str(watcher.requested_flat_version), '--once')
    except project.Busy:
        return 'busy'
    # Release the workstation lock before permitting the detached child to try it once.
    for _ in range(100):
        if child.poll() is not None or time.time() >= expires - 1:
            break
        data = current(project, watcher.state)
        if (data and data['run'] == run and data['number'] == watcher.number and data.get('job') == watcher.job_id and
                data.get('version') == folder.name[4:] and data.get('once') is True and
                data['status'] == 'checking' and running(project, watcher.state) and time.time() < expires - 1):
            write_state(project, watcher.state, 'permit', run.encode('ascii'))
            return 'started'
        time.sleep(.1)
    return 'unconfirmed'


def local_plate(project, folder, args):
    if project.checked_version(args.expect) != folder.name[4:]:
        raise RuntimeError('启用版本不符，未领取')
    watcher = Watch(project, folder, args.number, job_id=args.job, run_id=uuid.uuid4().hex,
                    flat_version=args.flat_version)
    if not sys.stdin.isatty() or not sys.stdout.isatty():
        raise RuntimeError('只允许从 Windows 本机交互终端确认单次制版')
    print(f'{watcher.number} / {watcher.job_id} / V{watcher.requested_flat_version}：单次制版，不生图，不交付。')
    if input('确认本次执行请输入 PLATE，其他输入取消：') != 'PLATE':
        print('已取消，未领取。')
        return 1
    status = launch_plate(project, folder, watcher)
    if status == 'started':
        print('已授权后台执行一次制版。可关闭终端；用 status 和审稿页核对结果，尚未送审。')
        return 0
    print(ONCE_STATES.get(status) or STATES.get(status) or '未收到启动确认，请先核对 status，不要重复启动。')
    return 1


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='action', required=True)
    commands.add_parser('start').add_argument('number')
    plate = commands.add_parser('plate-once', help='机主本机确认后只领取一次已确认画面的 PSD')
    plate.add_argument('number')
    plate.add_argument('--job', required=True)
    plate.add_argument('--flat-version', required=True, type=int)
    plate.add_argument('--expect', required=True, help='已核对的 Windows 启用项目完整摘要')
    run = commands.add_parser('run')
    run.add_argument('number')
    run.add_argument('--job')
    run.add_argument('--run-id')
    run.add_argument('--expires', type=int)
    run.add_argument('--flat-version', type=int)
    run.add_argument('--once', action='store_true', help=argparse.SUPPRESS)
    commands.add_parser('control')
    commands.add_parser('status')
    commands.add_parser('stop')
    args = parser.parse_args()
    project, path = bootstrap()
    folder = path.parents[1]
    state = folder.parent / 'watch'
    if args.action == 'plate-once':
        return local_plate(project, folder, args)
    if args.action == 'control':
        sys.path.insert(1, str(path.parent))
        import trial_maintenance
        msg = json.loads(sys.stdin.buffer.read(trial_maintenance.LIMIT))
        trial_maintenance.validate_watch(msg)
        print(json.dumps(control(project, folder, msg)))
        return 0
    if args.action == 'run' and ((args.job is None) != (args.expires is None) or
                                 (args.run_id is None) != (args.expires is None) or
                                 (args.once and (args.flat_version is None or args.expires is None))):
        raise ValueError('指定跟单启动参数不完整')
    if args.action in ('status', 'stop'):
        data = current(project, state)
        if not data or not running(project, state):
            print('未运行。' + ('上次记录：' + status_text(data) if data else ''))
        elif args.action == 'stop':
            stop(project, state, data)
            print('已请求停止等单，领取中的阶段将继续完成。')
        else:
            print(data['number'], status_text(data))
        return 0
    watcher = Watch(project, folder, args.number, job_id=getattr(args, 'job', None),
                    run_id=getattr(args, 'run_id', None), flat_version=getattr(args, 'flat_version', None))
    if args.action == 'start':
        state.mkdir(exist_ok=True)
        if running(project, state):
            raise RuntimeError('已有后台任务，请先核对 status')
        old = current(project, state)
        child = spawn(path, args.number)
        for _ in range(100):
            if child.poll() is not None:
                break
            data = current(project, state)
            if data and data != old and data['number'] == args.number and running(project, state):
                print('已启动后台等单：', args.number, status_text(data))
                return 0
            time.sleep(.1)
        raise RuntimeError('未收到启动确认，请先检查 status，不要重复启动')
    sys.path.insert(1, str(path.parent))
    import trial_client
    result = watcher.run(trial_client, expires=args.expires, once=args.once)
    print(status_text(dict(status=result, once=args.once, requeued=watcher.requeued)))
    return 0 if result in ('submitted', 'stopped', 'expired') else 1


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (ValueError, RuntimeError, OSError, ImportError) as error:
        sys.exit('后台等单未完成，请核对 status 和检查结果：' + type(error).__name__)
