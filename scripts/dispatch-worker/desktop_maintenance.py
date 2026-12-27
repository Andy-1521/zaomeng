"""Optional Windows login task. Only local, interactive setup can opt in to named orders."""
import argparse
from contextlib import contextmanager, ExitStack, redirect_stderr, redirect_stdout
import hashlib
import json
import os
from pathlib import Path
import runpy
import stat
import sys
import tempfile
import time


ROOT = Path(r'D:\临摹画师\开发试运行\989f05c515a7')
LAUNCHER_SHA256 = 'e9521e6217450f0dda4b5d72b2ed2e10f1bfa70c1f141b67ca1c897c9e0c5e71'
PREVIOUS_ENTRY = '69d34851f3a93b4fa016bdb3282028fa05da62235317427a288a4f6115ac8693'
CONSOLE_ENTRY = '304667d0f016cf01536ad46edaeebaabf8792c59e121f12f4f91cfeba0013a84'
CONTROL_C_EXIT = 0xC000013A
NAME = 'Zaomeng Artist - 普通维护 989f05c515a7'
ORDER_NAME = 'Zaomeng Artist - 指定单维护 989f05c515a7'
SOURCE = 'Zaomeng.DesktopMaintenance/1'
ORDER_SOURCE = 'Zaomeng.DesktopMaintenance/NamedOrders/1'
VALIDATE_ONLY, CREATE, UPDATE, DISABLED = 1, 2, 4, 8
INTERACTIVE, LEAST_PRIVILEGE = 3, 0
AT_LOGON, EXECUTE, IGNORE_NEW = 9, 0, 2
QUEUED, RUNNING = 2, 4
HEALTH_NAME = 'maintenance-health.json'
HEALTH_CODES = {'permission', 'share-unavailable', 'io-error'}


def interpreter(*, console):
    return ROOT / 'venv/Scripts' / ('python.exe' if console else 'pythonw.exe')


def check_location(*, setup=False, ordinary_run=False):
    script, python = Path(__file__).absolute(), Path(sys.executable)
    if setup:
        if script.parents[2] != ROOT or script.parent.name != 'worker' or script.name != 'desktop_maintenance.py':
            raise RuntimeError('请从已核验的私有开发版本开始设置')
    elif script != ROOT/'desktop_maintenance.py':
        raise RuntimeError('请在私有安装目录运行维护入口')
    if python != interpreter(console=not ordinary_run):
        raise RuntimeError('启动方式不符，管理命令请使用画师自己的 venv\\Scripts\\python.exe')
    for path in (ROOT.parent.parent, ROOT.parent, ROOT, python.parent.parent, python.parent, script, python):
        info = path.lstat()
        if (path.resolve(strict=True) != path or getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
                or (path in (script, python) and (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1))):
            raise RuntimeError('维护入口或安装目录不是独立私有路径')


def verify_pythonw():
    path = interpreter(console=False)
    if not path.is_file():
        raise RuntimeError('画师专用 venv 缺少 pythonw.exe，未更改登录任务')
    info = path.lstat()
    if (path.resolve(strict=True) != path or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or
            getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
        raise RuntimeError('画师专用 pythonw.exe 路径异常，未更改登录任务')


def verified_launcher():
    path = ROOT/'artist-orders.pyz'
    info = path.lstat()
    if (path.resolve(strict=True) != path or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or
            getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT or
            info.st_size > 2*1024**2 or hashlib.sha256(path.read_bytes()).hexdigest() != LAUNCHER_SHA256):
        raise RuntimeError('私有启动器校验不符，不运行或替换启动器')
    return path


def current_user():
    import win32api
    import win32con
    import win32security
    token = win32security.OpenProcessToken(win32api.GetCurrentProcess(), win32con.TOKEN_QUERY)
    if win32security.GetTokenInformation(token, win32security.TokenElevation):
        raise RuntimeError('请从日常登录账号的普通 PowerShell 运行，不要以管理员身份运行')
    sid = win32security.GetTokenInformation(token, win32security.TokenUser)[0]
    identifier = win32security.ConvertSidToStringSid(sid)
    if identifier in ('S-1-5-18', 'S-1-5-19', 'S-1-5-20'):
        raise RuntimeError('不允许由系统服务账号运行')
    name, domain, _ = win32security.LookupAccountSid(None, sid)
    return identifier, domain + '\\' + name


def arguments(orders):
    mode = 'run-orders' if orders else 'run'
    return f'-I -B -X utf8 "{ROOT / "desktop_maintenance.py"}" {mode}'


def definition(service, sid, *, orders=False):
    job = service.NewTask(0)
    job.RegistrationInfo.Source = ORDER_SOURCE if orders else SOURCE
    job.RegistrationInfo.Description = ('造梦开发画师：允许已配对 Mac 指定开发订单，制作可能付费。不自动领取。'
                                        if orders else '造梦开发画师普通维护，不授权跟单。')
    principal = job.Principal
    principal.UserId = sid
    principal.LogonType = INTERACTIVE
    principal.RunLevel = LEAST_PRIVILEGE
    settings = job.Settings
    settings.Hidden = False
    settings.Enabled = False
    settings.WakeToRun = False
    settings.AllowDemandStart = True
    settings.MultipleInstances = IGNORE_NEW
    settings.ExecutionTimeLimit = 'PT0S'
    settings.RestartInterval = 'PT1M'
    settings.RestartCount = 3
    settings.DisallowStartIfOnBatteries = False
    settings.StopIfGoingOnBatteries = False
    trigger = job.Triggers.Create(AT_LOGON)
    trigger.UserId = sid
    trigger.Enabled = True
    action = job.Actions.Create(EXECUTE)
    action.Path = str(interpreter(console=orders))
    action.WorkingDirectory = str(ROOT)
    action.Arguments = arguments(orders)
    return job


def com_error(exc, code):
    # IDispatch may wrap a Win32 error inside EXCEPINFO.
    detail = getattr(exc, 'excepinfo', None)
    return getattr(exc, 'hresult', None) == code or bool(detail and detail[5] == code)


def existing(folder, name=NAME):
    try:
        return folder.GetTask(name)
    except FileNotFoundError:
        return None
    except Exception as exc:
        if com_error(exc, -2147024894):
            return None
        raise


def same_account(value, user):
    if not isinstance(value, str) or not value.strip():
        return False
    if value.casefold() in {name.casefold() for name in user}:
        return True
    # A local account may be read back without the computer name. Never compare suffixes.
    if value.upper().startswith('S-1-') or value.startswith('\\\\'):
        return False
    try:
        import win32security
        sid, _, kind = win32security.LookupAccountName(None, value)
        return kind == 1 and win32security.ConvertSidToStringSid(sid) == user[0]
    except Exception:
        return False


def check_owner(task, user, *, orders=False, legacy_console=False):
    job = task.Definition
    checks = {
        'RegistrationInfo.Source': job.RegistrationInfo.Source == (ORDER_SOURCE if orders else SOURCE),
        'Principal.RunLevel': job.Principal.RunLevel == LEAST_PRIVILEGE,
        'Principal.LogonType': job.Principal.LogonType == INTERACTIVE,
        'Principal.UserId': same_account(job.Principal.UserId, user),
        'Settings.Hidden': not job.Settings.Hidden,
        'Settings.WakeToRun': not job.Settings.WakeToRun,
        'Settings.MultipleInstances': job.Settings.MultipleInstances == IGNORE_NEW,
        'Actions.Count': job.Actions.Count == 1,
        'Triggers.Count': job.Triggers.Count == 1,
    }
    if checks['Triggers.Count']:
        trigger = job.Triggers.Item(1)
        checks['Trigger.Type'] = trigger.Type == AT_LOGON
        if checks['Trigger.Type']:
            checks['Trigger.Enabled'] = trigger.Enabled
            checks['Trigger.UserId'] = same_account(trigger.UserId, user)
    if checks['Actions.Count']:
        action = job.Actions.Item(1)
        checks['Action.Type'] = action.Type == EXECUTE
        if checks['Action.Type']:
            checks['Action.Path'] = action.Path == str(interpreter(console=orders or legacy_console))
            checks['Action.WorkingDirectory'] = action.WorkingDirectory == str(ROOT)
            checks['Action.Arguments'] = action.Arguments == arguments(orders)
    different = [field for field, matches in checks.items() if not matches]
    if different:
        raise RuntimeError('同名任务配置不同，不接管：' + '、'.join(different))


def detach_console():
    # Detach only this task, not the user's terminal. Keep the scheduler as process owner.
    import ctypes
    sys.stdin = open(os.devnull, 'r')
    sys.stdout = sys.stderr = open(os.devnull, 'w')
    ctypes.WinDLL('kernel32').FreeConsole()


def health_error(exc):
    if isinstance(exc, PermissionError):
        return 'permission'
    if isinstance(exc, FileNotFoundError) or getattr(exc, 'winerror', None) in (53, 64, 67, 121, 1231, 1232):
        return 'share-unavailable'
    return 'io-error'


def write_health(folder, state, failures, last_success, error):
    path = folder / HEALTH_NAME
    staged = None
    try:
        folder_info = folder.lstat()
        if (not stat.S_ISDIR(folder_info.st_mode) or
                getattr(folder_info, 'st_file_attributes', 0) & getattr(stat, 'FILE_ATTRIBUTE_REPARSE_POINT', 0)):
            return False
        if os.path.lexists(path):
            info = path.lstat()
            if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or
                    getattr(info, 'st_file_attributes', 0) & getattr(stat, 'FILE_ATTRIBUTE_REPARSE_POINT', 0)):
                return False
        payload = json.dumps({'schema': 1, 'state': state, 'consecutiveErrors': failures,
                              'lastSuccess': last_success, 'lastError': error},
                             sort_keys=True, separators=(',', ':')).encode('ascii')
        fd, name = tempfile.mkstemp(prefix='.maintenance-health-', dir=folder)
        staged = Path(name)
        with os.fdopen(fd, 'wb') as dest:
            dest.write(payload)
            dest.flush()
            os.fsync(dest.fileno())
        os.replace(staged, path)
        staged = None
        return True
    except (OSError, TypeError, ValueError):
        return False
    finally:
        if staged is not None:
            try:
                staged.unlink(missing_ok=True)
            except OSError:
                pass


def read_health(folder):
    path = folder / HEALTH_NAME
    try:
        info = path.lstat()
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > 4096 or
                getattr(info, 'st_file_attributes', 0) & getattr(stat, 'FILE_ATTRIBUTE_REPARSE_POINT', 0)):
            return None
        data = json.loads(path.read_text(encoding='ascii'))
        if (set(data) != {'schema', 'state', 'consecutiveErrors', 'lastSuccess', 'lastError'} or
                data['schema'] != 1 or data['state'] not in ('online', 'retrying') or
                type(data['consecutiveErrors']) is not int or data['consecutiveErrors'] < 0 or
                type(data['lastSuccess']) is not int or data['lastSuccess'] < 0 or
                data['lastError'] not in HEALTH_CODES | {None}):
            return None
        return data
    except (OSError, ValueError, TypeError, RecursionError):
        return None


def health_is_fresh(path, *, max_age=120):
    try:
        info = path.lstat()
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or
                getattr(info, 'st_file_attributes', 0) & getattr(stat, 'FILE_ATTRIBUTE_REPARSE_POINT', 0)):
            return False
        age = time.time() - info.st_mtime
        return 0 <= age <= max_age
    except OSError:
        return False


def ordinary_station_loop(station, local):
    failures = 0
    last_success = 0
    last_health = None
    last_health_write = 0.0
    while True:
        try:
            station.poll()
        except OSError as exc:
            failures += 1
            state, error = 'retrying', health_error(exc)
            now = time.monotonic()
            if state != last_health or now - last_health_write >= 60:
                if write_health(local, state, failures, last_success, error):
                    last_health, last_health_write = state, now
            time.sleep(min(60, 2 ** min(failures - 1, 6)))
            continue
        failures = 0
        state = 'online'
        last_success = int(time.time())
        now = time.monotonic()
        if state != last_health or now - last_health_write >= 60:
            if write_health(local, state, 0, last_success, None):
                last_health, last_health_write = state, now
        time.sleep(1)


def serve_ordinary(launcher):
    # The pinned zip's interactive serve() requires python.exe. Keep its signed
    # station in this scheduled pythonw process instead of spawning a second host.
    sys.path.insert(0, str(launcher))
    import trial_maintenance as protocol
    share = ROOT / 'rules'
    local = Path(os.environ['LOCALAPPDATA']) / 'ZaomengDispatch/trial' / ROOT.name
    with protocol.project.idle_guard(ROOT, supervisor=True), open(os.devnull, 'w') as sink, \
            redirect_stdout(sink), redirect_stderr(sink):
        key, trusted = protocol.station_identity(local, None)
        station = protocol.Station(ROOT, key, trusted, orders=False)
        # Match the launcher's Windows-owned inbox without replacing an existing request.
        protocol.rules._validate_path(share, True)
        inbox = share / protocol.REQUEST
        if not os.path.lexists(inbox):
            with inbox.open('xb') as dest:
                dest.write(b'-')
        protocol.rules._read(share, protocol.REQUEST, min_size=0)
        ordinary_station_loop(station, local)


@contextmanager
def guard(*, supervisor=False, check_watch=False):
    # Reuse the private launcher's OS locks, never import from the shared draft.
    sys.path.insert(0, str(verified_launcher()))
    import trial_project as project
    with ExitStack() as stack:
        if supervisor:
            stack.enter_context(project.idle_guard(ROOT, supervisor=True))
        if check_watch and os.path.lexists(ROOT/'watch'):
            try:
                stack.enter_context(project.idle_guard(ROOT/'watch'))
            except project.Busy:
                raise RuntimeError('仍有指定单等待或制作，请先停止该单后续领取并等本轮结束，再切换维护模式') from None
        stack.enter_context(project.idle_guard(ROOT))
        yield project


def stage_entry(project, *, repair=False, backup_only=False):
    source = Path(__file__).absolute()
    snapshot = project.active(ROOT)
    if source != snapshot/'worker/desktop_maintenance.py':
        raise RuntimeError('启用版已变化，不使用历史安装入口')
    data = project.rules._read(snapshot, 'worker/desktop_maintenance.py')
    target = ROOT / source.name
    if repair:
        old = project.rules._read(ROOT, target.name)
        if old != data:
            digest = hashlib.sha256(old).hexdigest()
            if digest not in (PREVIOUS_ENTRY, CONSOLE_ENTRY):
                raise RuntimeError('私有入口不是本次待修复的旧版，未覆盖')
            backup = target.with_suffix('.py.before-pythonw' if digest == CONSOLE_ENTRY else '.py.before-repair')
            if not os.path.lexists(backup):
                with backup.open('xb') as stream:
                    stream.write(old)
            if project.rules._read(ROOT, backup.name) != old or project.rules._read(ROOT, target.name) != old:
                raise RuntimeError('入口或备份已变化，未覆盖')
            if backup_only:
                return
            project.rules._replace(ROOT, target.name, data)
    elif not os.path.lexists(target):
        with target.open('xb') as stream:
            stream.write(data)
    if project.rules._read(ROOT, target.name) != data:
        raise RuntimeError('现有维护入口与核验版本不同，未覆盖，请先核对')


def repairable_normal(folder, user, *, legacy_console=False):
    task = folder.GetTask(NAME)
    check_owner(task, user, legacy_console=legacy_console)
    settings = task.Definition.Settings
    disabled = not task.Enabled and not settings.Enabled and task.State == 1
    interrupted = (legacy_console and task.Enabled and settings.Enabled and task.State == 3
                   and task.LastTaskResult & 0xffffffff == CONTROL_C_EXIT)
    if not (disabled or interrupted) or task.GetInstances(0).Count:
        raise RuntimeError('仅能恢复已禁用或控制台中断且无实例的普通维护任务，未修改')
    if settings.RestartCount != 3 or settings.RestartInterval not in ('PT1M', 'PT60S'):
        raise RuntimeError('Settings.RestartCount 或 RestartInterval 不符，未恢复')
    return task


def migrate_console(service, folder, user, project):
    stage_entry(project, repair=True, backup_only=True)
    job = definition(service, user[0])
    folder.RegisterTaskDefinition(NAME, job, VALIDATE_ONLY, user[0], None, INTERACTIVE)
    repairable_normal(folder, user, legacy_console=True)
    if existing(folder, ORDER_NAME) is not None:
        raise RuntimeError('已有指定单任务，未切换')
    # UPDATE (not CREATE_OR_UPDATE) cannot recreate a task removed during setup.
    folder.RegisterTaskDefinition(NAME, job, UPDATE | DISABLED, user[0], None, INTERACTIVE)
    repairable_normal(folder, user)


def owner_choice():
    if not sys.stdin or not sys.stdin.isatty():
        raise RuntimeError('仅限机主在 Windows 本机交互选择，未安装')
    print('登录后启动可见的画师计划任务，限本账号。异常退出每分钟重试一次，最多三次。')
    print('输入 1：普通维护，仅允许已配对的 Mac 更新和检查画师。')
    print('输入 指定单：另允许该 Mac 逐单查询和启动开发制作，可能产生生图费用，直到停用。')
    print('都不会自动抢单或交付。可用私有入口的 disable 停用或 uninstall 卸载。')
    return {'1': False, '指定单': True}.get(input('确认安装请按上面输入，回车取消：').strip())


def show_status(task, *, orders=False):
    mode = '指定单维护（启动制作可能付费）' if orders else '普通维护'
    print('任务模式：' + mode)
    enabled, state, count = task.Enabled, task.State, task.GetInstances(0).Count
    label = {1: '已禁用', QUEUED: '排队中', 3: '就绪', RUNNING: '运行中'}.get(state, '状态未知')
    print('登录启动：' + ('已启用' if enabled else '已停用') +
          f'；任务计划：{label}；实例数：{count}；上次结果：{task.LastTaskResult}。')
    try:
        verified_launcher()
    except (OSError, RuntimeError):
        print('私有启动器校验未通过，请核对安装目录中的 artist-orders.pyz，暂勿启动或切换。')
        return
    if enabled and state == RUNNING and count == 1:
        print('是否在线以 Mac 新签名回执为准。')
        if not orders:
            local_app_data = os.environ.get('LOCALAPPDATA')
            local = Path(local_app_data) / 'ZaomengDispatch/trial' / ROOT.name if local_app_data else None
            health_path = local / HEALTH_NAME if local else None
            health = read_health(local) if local else None
            if health is None:
                print('共享轮询记录：尚无有效记录。')
            elif not health_is_fresh(health_path):
                print('共享轮询记录已过期；轮询状态未知，不能据此判断维护在线。')
            else:
                label = {'online': '最近轮询成功', 'retrying': '共享 I/O 失败，正在退避重试'}[health['state']]
                when = (time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(health['lastSuccess']))
                        if health['lastSuccess'] else '尚未成功')
                error = {'permission': '权限或共享占用', 'share-unavailable': '共享不可达',
                         'io-error': '其他 I/O 错误', None: '无'}[health['lastError']]
                print(f"共享轮询：{label}；最近成功 {when}；连续失败 {health['consecutiveErrors']} 次；分类 {error}。")
    elif count or state in (QUEUED, RUNNING):
        print('仍有实例或启动尚未确认，请稍后复查 status，暂勿切换或重复启动。')
    elif enabled and state == 3:
        if task.LastTaskResult & 0xffffffff == CONTROL_C_EXIT:
            print('上次退出：0xC000013A（控制台中断），不是订单失败记录。')
        print('当前无运行实例。请先核对上次结果及其他维护窗口，确认空闲后可用 enable 恢复' + mode + '。')
    elif not enabled and state == 1:
        print('维护任务无运行实例。')
    else:
        print('任务状态尚未确认，请稍后复查 status，暂勿切换。')


def manage(mode, service, user):
    check_location(setup=mode == 'setup', ordinary_run=mode == 'run')
    folder = service.GetFolder('\\')
    if mode == 'validate':
        verified_launcher()
        verify_pythonw()
        folder.RegisterTaskDefinition(NAME, definition(service, user[0]), VALIDATE_ONLY, user[0], None, INTERACTIVE)
        print('任务定义语法通过，未安装或启动；不代表已获注册权限或验证了登录启动。')
        return
    normal, named = existing(folder), existing(folder, ORDER_NAME)
    if normal is not None and named is not None:
        raise RuntimeError('发现两种维护任务，未操作。请先在任务计划程序核对')
    orders = named is not None
    task = named if orders else normal
    repair = mode == 'setup' and normal is not None
    if mode in ('setup', 'install') and task is not None and not repair:
        raise RuntimeError('已有维护任务，未重复安装或切换权限。请先查询 status')
    if repair:
        actions = normal.Definition.Actions
        legacy = (actions.Count == 1 and actions.Item(1).Type == EXECUTE
                  and actions.Item(1).Path == str(interpreter(console=True)))
        repairable_normal(folder, user, legacy_console=legacy)
        verify_pythonw()
        prompt = ('输入 1 备份旧入口并将原普通维护任务改为 pythonw 登录启动（无需终端），不接单，其他输入取消：'
                  if legacy else '输入 1 恢复已禁用的普通维护任务，不接单，其他输入取消：')
        if not sys.stdin or not sys.stdin.isatty() or input(prompt).strip() != '1':
            print('已取消，未恢复。')
            return
    elif task is not None:
        check_owner(task, user, orders=orders)
    if mode == 'setup' and not repair:
        orders = owner_choice()
        if orders is None:
            print('已取消，未安装。')
            return
    if mode == 'enable' and orders:
        if not sys.stdin or not sys.stdin.isatty() or input('恢复指定单维护可能产生生图费用，输入 指定单 确认：').strip() != '指定单':
            print('未恢复指定单维护。')
            return
    name = ORDER_NAME if orders else NAME
    if mode == 'status':
        if task is None:
            print('维护任务未安装。')
        else:
            print(name)
            show_status(task, orders=orders)
        return
    if task is None and mode not in ('install', 'setup'):
        raise RuntimeError('未安装维护任务')
    if mode in ('run', 'run-orders'):
        if (mode == 'run-orders') != orders or not task.Enabled or task.State != RUNNING:
            raise RuntimeError('启动模式与已启用的登录任务不符')
        launcher = verified_launcher()
        if not orders:
            return serve_ordinary(launcher)
        detach_console()
        sys.argv = [str(launcher), 'maintain-orders']
        runpy.run_path(str(launcher), run_name='__main__')
        return

    if mode in ('setup', 'install', 'enable'):
        with guard(supervisor=True, check_watch=True) as project:
            if existing(folder, NAME if orders else ORDER_NAME) is not None:
                raise RuntimeError('已存在其他维护模式，未安装或恢复')
            if not orders:
                verify_pythonw()
            if repair:
                repairable_normal(folder, user, legacy_console=legacy)
                if legacy:
                    migrate_console(service, folder, user, project)
                stage_entry(project, repair=True)
                task = repairable_normal(folder, user)
            elif mode in ('setup', 'install'):
                if mode == 'setup':
                    stage_entry(project)
                job = definition(service, user[0], orders=orders)
                if mode == 'setup':
                    folder.RegisterTaskDefinition(name, job, VALIDATE_ONLY, user[0], None, INTERACTIVE)
                # Never arm the login trigger until the scheduler's saved definition is checked.
                folder.RegisterTaskDefinition(name, job, CREATE | DISABLED, user[0], None, INTERACTIVE)
                task = folder.GetTask(name)
                check_owner(task, user, orders=orders)
                if task.Definition.Settings.RestartCount != 3 or task.Definition.Settings.RestartInterval not in ('PT1M', 'PT60S'):
                    raise RuntimeError('失败重启配置未通过，未启用')
                if task.Enabled or task.Definition.Settings.Enabled:
                    task.Enabled = False
                    raise RuntimeError('任务未按禁用状态创建，已停用，请先检查任务计划程序')
            if task.State in (RUNNING, QUEUED) or task.GetInstances(0).Count:
                raise RuntimeError('该任务已在运行或排队，没有重复启动')
            task.Enabled = True
        try:
            task.Run(None)
        except Exception:
            task.Enabled = False
            raise
        print(name, '已请求启动，登录时自动启动。仅从 Mac 新回执确认在线。')
        if mode == 'setup':
            for _ in range(30):
                if task.State == RUNNING and task.GetInstances(0).Count == 1:
                    # The venv redirector starts before the interpreter has loaded the station.
                    time.sleep(2)
                    break
                time.sleep(.2)
            show_status(folder.GetTask(name), orders=orders)
        return
    if mode not in ('disable', 'stop', 'uninstall'):
        raise RuntimeError('未知操作')
    if task.State in (RUNNING, QUEUED) or task.GetInstances(0).Count:
        # An in-flight check or activation owns this lock. Do not interrupt it.
        with guard(check_watch=orders):
            task.Enabled = False
            task.Stop(0)
            for _ in range(50):
                if not task.GetInstances(0).Count:
                    break
                time.sleep(.1)
            else:
                raise RuntimeError('任务已禁用，尚未确认退出，暂勿切换维护模式')
    else:
        task.Enabled = False
        if task.GetInstances(0).Count:
            raise RuntimeError('停用时任务刚刚启动，请再次执行停用并确认退出')
    if mode == 'uninstall':
        folder.DeleteTask(name, 0)
        print('已卸载', name, '未修改项目或跟单。')
    else:
        print('已停用', name)


def main():
    parser = argparse.ArgumentParser(description='开发画师登录任务。仅本机交互 setup 可另选指定单。')
    parser.add_argument('mode', choices=('setup', 'validate', 'install', 'status', 'disable', 'stop', 'enable',
                                         'uninstall', 'run', 'run-orders'))
    args = parser.parse_args()
    if (sys.platform != 'win32' or sys.version_info[:2] != (3, 12) or sys.maxsize < 2**32 or
            not sys.flags.isolated or not sys.dont_write_bytecode or not sys.flags.utf8_mode):
        parser.error('请用原 Windows 画师 venv 的 64 位 Python 3.12，加 -I -B -X utf8')
    try:
        import win32com.client
        user = current_user()
        service = win32com.client.Dispatch('Schedule.Service')
        service.Connect()
        manage(args.mode, service, user)
    except RuntimeError as exc:
        parser.exit(1, f'画师维护中止：{exc}\n')
    except Exception as exc:
        if isinstance(exc, PermissionError) or com_error(exc, -2147024891):
            parser.exit(1, '普通账号访问被拒绝。请核对目录权限和任务计划策略，不要提权，保留原手动入口。\n')
        parser.exit(1, f'画师维护未完成（{type(exc).__name__}），请检查原账号、安装目录及任务计划程序。\n')


if __name__ == '__main__':
    main()
