"""Interactive Windows login task for the standalone artist. No remote command channel."""
import argparse
from contextlib import redirect_stderr, redirect_stdout
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys


SITES = {'development': 'http://127.0.0.1:5001', 'acceptance': 'http://127.0.0.1:5001',
         'guided': 'http://127.0.0.1:5001', 'production': 'https://zaomengai.icu',
         'resident_test': 'http://127.0.0.1:5016'}
LABELS = {'development': '开发', 'acceptance': '隔离验收', 'guided': '日常开发单笔', 'production': '正式',
          'resident_test': '常驻开发验收'}
SOURCE = 'Zaomeng.ArtistStation/1'


def validate_file(path):
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or
            getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT or
            path.resolve(strict=True) != path):
        raise RuntimeError('运行文件不是独立的本地文件')


def configure(root):
    config = json.loads((root / 'station.json').read_bytes())
    mode, hosts, slots = config['mode'], config['hosts'], config['slots']
    if (set(config) != {'mode', 'hosts', 'slots'} or mode not in SITES or root.name != mode or
            (mode in ('acceptance', 'guided', 'resident_test') and slots != 1) or
            not isinstance(hosts, list) or not hosts or not all(re.fullmatch('[a-z0-9.-]+', h) for h in hosts) or
            type(slots) is not int or not 1 <= slots <= 20):
        raise RuntimeError('画师站点或并发配置不符')
    for key in list(os.environ):
        if key.upper().startswith(('DISPATCH_', 'PYTHON')):
            del os.environ[key]
    os.environ.update(DISPATCH_SITE_URL=SITES[mode], DISPATCH_ASSET_HOSTS=','.join(hosts),
                      DISPATCH_CONCURRENCY=str(slots), DISPATCH_CODEX_PROJECT=str(root / 'project'),
                      DISPATCH_WORK_DIR=str(root / 'jobs'))
    if mode == 'resident_test':
        os.environ.update(DISPATCH_RESIDENT_TEST='1', DISPATCH_IMAGE_CHANNELS='primary')
    elif mode == 'production':
        os.environ['DISPATCH_PRODUCTION_STATION'] = '1'
    return mode


def check_install(root, *, control=False):
    if (sys.platform != 'win32' or sys.version_info[:2] != (3, 12) or sys.maxsize < 2**32 or
            not sys.flags.isolated or not sys.dont_write_bytecode or not sys.flags.utf8_mode or
            root.parent != Path(r'D:\临摹画师\独立画师') or root.name not in SITES or
            Path(sys.executable) != root / 'venv/Scripts/python.exe'):
        raise RuntimeError('请从 Windows 独立画师安装目录运行')
    folders = [root.parent.parent, root.parent, root, root / 'worker', root / 'jobs']
    if not control:
        folders.append(root / 'project')
    for folder in folders:
        if folder.resolve(strict=True) != folder or not folder.is_dir():
            raise RuntimeError('画师目录不能是共享或重定向目录')
    validate_file(Path(sys.executable))
    manifest = root / 'manifest.json'
    validate_file(manifest)
    files = json.loads(manifest.read_bytes())
    if control:
        names = ('worker/windows_service.py', 'worker/desktop_maintenance.py')
        files = {name: files[name] for name in names}
    elif not {'worker/windows_service.py', 'worker/worker.py', 'station.json'} <= files.keys():
        raise RuntimeError('安装文件清单不完整')
    for name, digest in files.items():
        path = root / name
        if root not in path.resolve(strict=True).parents:
            raise RuntimeError('安装路径不符')
        validate_file(path)
        if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
            raise RuntimeError('安装文件已变动，请先核对版本')
    if not control and {p.name for p in (root / 'worker').iterdir()} != {n[7:] for n in files if n.startswith('worker/')}:
        raise RuntimeError('程序目录与安装清单不符')


def command(root):
    return f'-I -B -X utf8 "{root / "worker/windows_service.py"}" run'


def verify(task, desktop, user, root):
    job = task.Definition
    settings = job.Settings
    if (job.RegistrationInfo.Source != SOURCE or job.Actions.Count != 1 or job.Triggers.Count != 1 or
            not desktop.same_account(job.Principal.UserId, user) or job.Principal.RunLevel != desktop.LEAST_PRIVILEGE or
            job.Principal.LogonType != desktop.INTERACTIVE or settings.Hidden or settings.WakeToRun or
            settings.MultipleInstances != desktop.IGNORE_NEW or not settings.AllowDemandStart or
            settings.StopIfGoingOnBatteries or settings.ExecutionTimeLimit != 'PT0S' or
            settings.RestartCount != 3 or settings.RestartInterval not in ('PT1M', 'PT60S')):
        raise RuntimeError('同名任务配置不同，不接管')
    action, trigger = job.Actions.Item(1), job.Triggers.Item(1)
    if (trigger.Type != desktop.AT_LOGON or not trigger.Enabled or not desktop.same_account(trigger.UserId, user) or
            getattr(getattr(trigger, 'Repetition', None), 'Interval', '') or action.Type != desktop.EXECUTE or
            action.WorkingDirectory != str(root) or action.Arguments != command(root) or
            action.Path != str(root / 'venv/Scripts/python.exe')):
        raise RuntimeError('登录任务的程序或触发方式不同，不接管')


def local_owner():
    import ctypes
    from ctypes import wintypes
    if (not sys.stdin or not sys.stdin.isatty() or not sys.stdout or not sys.stdout.isatty() or
            any(os.environ.get(k) for k in ('SSH_CLIENT', 'SSH_CONNECTION', 'SSH_TTY'))):
        return False
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.WTSGetActiveConsoleSessionId.restype = wintypes.DWORD
    session = wintypes.DWORD()
    return bool(kernel.ProcessIdToSessionId(os.getpid(), ctypes.byref(session)) and
                session.value not in (0, 0xffffffff) and session.value == kernel.WTSGetActiveConsoleSessionId())


def busy(task, desktop):
    return task.State in (desktop.QUEUED, desktop.RUNNING) or task.GetInstances(0).Count > 0


def manage(action, root, mode, desktop, service, user, worker):
    scheduler = service.GetFolder('\\')
    name = 'Zaomeng Artist - 独立画师 ' + LABELS[mode]
    stop = root / 'jobs/stop'
    task = desktop.existing(scheduler, name)
    if task:
        verify(task, desktop, user, root)
    if action == 'status':
        print(name, '未安装' if not task else '已启用' if task.Enabled else '已停用',
              '进程尚在运行' if task and busy(task, desktop) else '无运行实例')
        return 0
    if action == 'run':
        if not task or not task.Enabled or not task.Definition.Settings.Enabled or stop.exists() or task.State != desktop.RUNNING:
            raise RuntimeError('非已启用的登录任务')
        instances = task.GetInstances(0)
        instance = instances.Item(1) if instances.Count == 1 else None
        if (instance is None or instance.Path != '\\' + name or instance.State != desktop.RUNNING or
                instance.EnginePID <= 0 or instance.EnginePID not in (os.getpid(), os.getppid())):
            raise RuntimeError('未能核对计划任务进程')
        if mode == 'resident_test':
            from windows_resident import SECOND
            if os.path.lexists(root / 'jobs' / SECOND):
                task.Enabled = False
                print('已存在第二笔验收记录，停用验收登录任务，请核对送审和账单。')
                return 0
        result = worker.main([], managed=True)
        if mode == 'resident_test' and os.path.lexists(root / 'jobs' / SECOND):
            task.Enabled = False
            print('验收登录任务已停用，保留两笔记录供管理员核对。')
        return result
    if action in ('stop', 'uninstall'):
        if not task:
            print('未安装')
            return 0
        try:
            stop.touch()
        finally:
            task.Enabled = False
        task = scheduler.GetTask(name)
        verify(task, desktop, user, root)
        if task.Enabled or task.Definition.Settings.Enabled:
            raise RuntimeError('未确认停用，请在任务计划程序中核对')
        if busy(task, desktop):
            print('已停用，正在收尾。未强制中断制作，退出后可卸载。')
        elif action == 'uninstall':
            scheduler.DeleteTask(name, 0)
            print('已移除登录任务，保留工作稿和费用记录。')
        else:
            print('已停用')
        return 0
    if action != 'enable' or not local_owner():
        raise RuntimeError('启用仅限机主在 Windows 本机普通账号操作')
    if task and (task.Enabled or busy(task, desktop)):
        raise RuntimeError('已启用或正在收尾，未重复启动')
    from windows_station import require_clear
    require_clear(root / 'jobs', production=mode == 'production')
    if worker.main(['--doctor']) != 0:
        raise RuntimeError('自检失败，未安装')
    if mode == 'resident_test':
        print(f'{LABELS[mode]}站 {SITES[mode]}。本账号登录后自动启动，最多两笔新单。'
              '首单使用 Yanzu 谷歌或 GPT 主通道，至少一次付费生图；质量不合格可按需付费重画，不限次数。'
              '费用或回执不明停领核对。第二单须重启后领取，第二单及仅修改分层均禁止付费生图。'
              '仅送审，不交付，不接生产订单。')
    else:
        from windows_station import production_capacity
        maximum = int(os.environ.get('DISPATCH_CONCURRENCY', '1'))
        capacity = production_capacity(root / 'jobs', maximum)
        if not capacity:
            raise RuntimeError('正式画师并发配置异常，未启动')
        print(f'{LABELS[mode]}站 {SITES[mode]}。本账号登录后自动启动，网站切换到 Windows 后可自动接单。'
              f'当前并发 {capacity} 单，上限 {maximum} 单。按订单自主选用可用图片工具，可能多次付费生图，仅送审。')
    if input('同意启用此画师？输入 YES 确认：').strip() != 'YES':
        print('已取消')
        return 0
    if not task:
        job = desktop.definition(service, user[0])
        job.RegistrationInfo.Source = SOURCE
        job.RegistrationInfo.Description = name + '：登录后连接网站，接单可能付费，仅送审。'
        start = job.Actions.Item(1)
        start.Path = str(root / 'venv/Scripts/python.exe')
        start.WorkingDirectory = str(root)
        start.Arguments = command(root)
        for flags in (desktop.VALIDATE_ONLY, desktop.CREATE | desktop.DISABLED):
            scheduler.RegisterTaskDefinition(name, job, flags, user[0], None, desktop.INTERACTIVE)
        task = scheduler.GetTask(name)
        verify(task, desktop, user, root)
    if task.Enabled or task.Definition.Settings.Enabled or busy(task, desktop):
        raise RuntimeError('登录任务状态已变化，未启动')
    try:
        stop.unlink(missing_ok=True)
        task.Enabled = True
        task = scheduler.GetTask(name)
        verify(task, desktop, user, root)
        if not task.Enabled or not task.Definition.Settings.Enabled:
            raise RuntimeError('未确认登录任务启用')
        task.Run(None)
    except (Exception, KeyboardInterrupt):
        try:
            stop.touch()
        finally:
            task.Enabled = False
        raise
    print('已请求启动，下次登录自动运行。以网站显示的 Windows 心跳及订单进度为准。')
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['check', 'enable', 'stop', 'status', 'uninstall', 'run', 'menu', 'pilot', 'acceptance', 'guided'])
    args = parser.parse_args()
    root = Path(__file__).absolute().parents[1]
    if args.action == 'menu':
        print('独立画师 ·', LABELS[root.name], '站')
        if root.name == 'guided':
            option = input('1 检查环境  2 日常开发单笔制作  回车退出：')
            args.action = {'1':'check', '2':'guided'}.get(option)
        elif root.name == 'acceptance':
            option = input('1 检查环境  2 单笔开发验收  回车退出：')
            args.action = {'1':'check', '2':'acceptance'}.get(option)
        elif root.name == 'development':
            option = input('1 检查环境  2 单次开发试单  回车退出：')
            args.action = {'1':'check', '2':'pilot'}.get(option)
        else:
            option = input('1 查看状态  2 检查环境  3 启用并启动  4 停用  5 移除登录任务  回车退出：')
            args.action = {'1':'status','2':'check','3':'enable','4':'stop','5':'uninstall'}.get(option)
        if not args.action:
            return 0
    control = args.action in ('stop', 'uninstall', 'status')
    if control:
        check_install(root, control=True)
    else:
        check_install(root)
    mode = root.name if control else configure(root)
    sys.path.append(str(root / 'worker'))
    import desktop_maintenance as desktop
    import win32com.client
    user = desktop.current_user()
    if mode == 'guided':
        if args.action not in ('check', 'guided'):
            raise RuntimeError('日常单笔开发版只支持检查和单笔制作，不支持登录自启')
        import windows_guided
        return windows_guided.run(root, check_only=args.action == 'check')
    if args.action == 'guided':
        raise RuntimeError('仅限日常单笔开发版')
    if mode == 'acceptance':
        if args.action not in ('check', 'acceptance'):
            raise RuntimeError('隔离验收版只支持检查和单笔验收，不支持登录自启')
        import windows_acceptance
        return windows_acceptance.run(root, check_only=args.action == 'check')
    if args.action == 'acceptance':
        raise RuntimeError('单笔验收仅限独立验收站')
    if mode == 'development' and args.action in ('pilot', 'check'):
        import windows_pilot
        return windows_pilot.run(root, check_only=args.action == 'check')
    if args.action == 'pilot' or (mode == 'development' and not control):
        raise RuntimeError('开发版只支持限定试单，不启动普通队列')
    worker = None
    if not control:
        import worker
    if args.action == 'check':
        if mode == 'resident_test':
            return worker.main(['--doctor'])
        # Local installation check: only the enabled station contacts the queue.
        from trial_doctor import inspect_station
        from image_channels import GPT, GOOGLE, RH, FLUX, production_option, LABELS as channel_labels
        worker.artwork.check_plate_space(root / 'jobs')
        ok = inspect_station(root / 'jobs', {})
        image_keys = [GPT, GOOGLE]
        if production_option('runninghubImages') or production_option(FLUX):
            image_keys.append(RH)
        image_ready = False
        for key in (*image_keys, 'zaomeng.dispatch.worker'):
            label = channel_labels.get(key, '正式站取单')
            try:
                worker.keychain(key)
                image_ready |= key in image_keys
                print(label, '本机已配置')
            except worker.Manual:
                print(label, '本机未配置或不可读')
                if key not in image_keys:
                    ok = False
        print('仅检查本机，未接单、未调用付费生图、未注册登录任务。')
        return 0 if ok and image_ready else 1
    service = win32com.client.Dispatch('Schedule.Service')
    service.Connect()
    if args.action == 'run':
        log = root / 'station.log'
        if log.exists() and log.stat().st_size > 5 * 1024 ** 2:
            log.replace(root / 'previous.log')
        with log.open('a', encoding='utf-8', buffering=1) as stream, redirect_stdout(stream), redirect_stderr(stream):
            try:
                return manage(args.action, root, mode, desktop, service, user, worker)
            except Exception as exc:
                print('常驻启动或运行失败：', type(exc).__name__)
                raise
    return manage(args.action, root, mode, desktop, service, user, worker)


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception as exc:
        print('未完成，请核对本机环境和任务状态：', str(exc) if type(exc) is RuntimeError else type(exc).__name__)
        sys.exit(1)
