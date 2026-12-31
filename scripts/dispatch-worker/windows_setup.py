"""Offline, check-only bootstrap. The builder pins the manifest into this standalone file."""
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile


MANIFEST_SHA256 = 'BUILD_MANIFEST_SHA256'
# SHA-256 of the sorted {wheels/name: sha256} JSON for the 25 Python 3.12 x64 wheels.
WHEELS_SHA256 = 'f57ed4414688cb954fd77f88524e86e2a68d114ac4ed5449ae92e44922cc53d4'
WORKER = ('worker.py', 'artwork.py', 'artist_usage.py', 'project_artist.py', 'project_files.py', 'assemble.jsx', 'guard_check.jsx',
          'flat_check.py', 'trial_doctor.py', 'desktop_maintenance.py', 'windows_service.py', 'windows_station.py')
MODES = ('development', 'acceptance', 'guided', 'resident_test', 'production')


def command(args):
    return ('@echo off\r\nsetlocal DisableDelayedExpansion\r\nset "NoDefaultCurrentDirectoryInExePath=1"\r\n'
            'cd /d "%~dp0" || (echo Extract to a local drive first. & pause & exit /b 1)\r\n' + args +
            '\r\nset "code=%errorlevel%"\r\npause\r\nexit /b %code%\r\n').encode('ascii')


INSTALL = command('set "python=%LOCALAPPDATA%\\Programs\\Python\\Python312\\python.exe"\r\n'
                  'if exist "%python%" (\r\n  "%python%" -I -B -X utf8 windows_setup.py\r\n'
                  ') else (\r\n  py -3.12 -I -B -X utf8 windows_setup.py\r\n)')
MENU = command('if not exist "installed" (echo Installation incomplete. Run setup again. & pause & exit /b 1)\r\n'
               '"venv\\Scripts\\python.exe" -I -B -X utf8 worker\\windows_service.py menu')


def worker_names(mode):
    if mode == 'production':
        return WORKER + ('image_channels.py', 'runninghub_images.py', 'artwork_history.py')
    if mode == 'resident_test':
        return WORKER + ('windows_resident.py', 'image_channels.py')
    if mode == 'guided':
        return WORKER + ('windows_acceptance.py', 'windows_guided.py')
    if mode == 'acceptance':
        return WORKER + ('windows_acceptance.py',)
    return WORKER + (('windows_pilot.py', 'image_channels.py', 'trial_auto.py') if mode == 'development' else ())


def validate_config(config):
    if (not isinstance(config, dict) or set(config) != {'mode', 'hosts', 'slots'} or
            config['mode'] not in MODES or
            (config['mode'] in ('acceptance', 'guided', 'resident_test') and config['slots'] != 1) or
            type(config['slots']) is not int or not 1 <= config['slots'] <= 20 or
            not isinstance(config['hosts'], list) or not config['hosts'] or
            not all(isinstance(h, str) and re.fullmatch('[a-z0-9.-]+', h) for h in config['hosts'])):
        raise ValueError('站点配置不符')
    return config['mode']


def validate_wheels(files):
    wheels = {key: value for key, value in files.items() if key.startswith('wheels/')}
    digest = sha256(json.dumps(wheels, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
    if digest != WHEELS_SHA256:
        raise ValueError('Windows 离线依赖与已核对的 3.12 x64 版本不符')


def validate_path(path, directory=False):
    info = path.lstat()
    valid = stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode) and info.st_nlink == 1
    if not valid or getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        raise RuntimeError('安装目录或文件异常，不使用链接或重定向目录')


def local_folder(path, *, create=False):
    if not path.is_absolute() or '..' in path.parts or path.drive.startswith('\\\\'):
        raise RuntimeError('请使用本地绝对目录')
    if sys.platform == 'win32':
        import ctypes
        if ctypes.windll.kernel32.GetDriveTypeW(str(path.anchor)) != 3:
            raise RuntimeError('请先完整解压到 Windows 本机硬盘')
    for folder in (*reversed(path.parents), path):
        if create and not os.path.lexists(folder):
            folder.mkdir()
        validate_path(folder, directory=True)
    if path.resolve(strict=True) != path:
        raise RuntimeError('安装路径已重定向')


def _check_tree(root, files, *, installed):
    required = set(files) | {'manifest.json'}
    required.update({'jobs', '管理画师.cmd'} if installed else {'windows_setup.py', '安装并检查.cmd'})
    folders = {p.as_posix() for name in files for p in Path(name).parents if p.parts}
    optional = {'installed', 'installing', 'station.log', 'previous.log', 'project/视觉设计', 'venv'} if installed else set()
    pending = [root]
    while pending:
        for path in pending.pop().iterdir():
            name = path.relative_to(root).as_posix()
            if name not in required | folders | optional:
                raise RuntimeError('发现清单外的程序或安装文件，请核对目录')
            validate_path(path, name in folders or name in ('jobs', 'project/视觉设计', 'venv'))
            if name in folders:
                pending.append(path)
            required.discard(name)
    if required:
        raise RuntimeError('安装文件缺失，请重新完整解压或核对本机版本')
    entry, data = ('管理画师.cmd', MENU) if installed else ('安装并检查.cmd', INSTALL)
    if (root / entry).read_bytes() != data:
        raise RuntimeError('启动入口已变动')
    for name, expected in files.items():
        if sha256((root / name).read_bytes()).hexdigest() != expected:
            raise RuntimeError('安装文件校验失败，请核对安装包及本机版本')


def stage(source, parent, *, pilot=False):
    local_folder(source)
    local_folder(parent)
    validate_path(source / 'manifest.json')
    manifest = (source / 'manifest.json').read_bytes()
    if sha256(manifest).hexdigest() != MANIFEST_SHA256:
        raise RuntimeError('安装清单校验失败，请重新完整解压')
    files = json.loads(manifest)
    if ('station.json' not in files or any(not re.fullmatch('[0-9a-f]{64}', digest) or
            any(part in ('', '.', '..') or ':' in part or '\\' in part for part in name.split('/'))
            for name, digest in files.items())):
        raise ValueError('安装清单路径或摘要异常')
    validate_wheels(files)
    _check_tree(source, files, installed=False)
    mode = validate_config(json.loads((source / 'station.json').read_bytes()))
    if pilot and mode != 'development':
        raise RuntimeError('试单入口仅限开发版，未安装或启动正式画师')
    if {n for n in files if n.startswith('worker/')} != {'worker/' + n for n in worker_names(mode)}:
        raise RuntimeError('画师版本与站点不符')
    root = parent / mode
    if os.path.lexists(root):
        local_folder(root)
        validate_path(root / 'manifest.json')
        if (root / 'manifest.json').read_bytes() != manifest:
            raise RuntimeError('已有其他版本，请先核对运行状态并保留工作目录，未覆盖')
        _check_tree(root, files, installed=True)
        return root
    with tempfile.TemporaryDirectory(dir=parent) as tmp:
        dest = Path(tmp) / 'station'
        dest.mkdir()
        for name in files:
            target = dest / name
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open('xb') as handle:
                handle.write((source / name).read_bytes())
        (dest / 'jobs').mkdir()
        (dest / '管理画师.cmd').write_bytes(MENU)
        (dest / 'manifest.json').write_bytes(manifest)
        _check_tree(dest, files, installed=True)
        dest.rename(root)
    return root


def environment_digest(venv):
    validate_path(venv, directory=True)
    digest = sha256(MANIFEST_SHA256.encode('ascii'))
    pending = [venv]
    while pending:
        for path in sorted(pending.pop().iterdir()):
            folder = stat.S_ISDIR(path.lstat().st_mode)
            validate_path(path, folder)
            if folder:
                pending.append(path)
            else:
                digest.update(path.relative_to(venv).as_posix().encode() + b'\0' + sha256(path.read_bytes()).digest())
    validate_path(venv / 'Scripts/python.exe')
    validate_path(venv / 'pyvenv.cfg')
    return digest.hexdigest().encode('ascii')


def prepare_environment(root):
    venv = root / 'venv'
    python = venv / 'Scripts/python.exe'
    marker, pending = root / 'installed', root / 'installing'
    if marker.exists():
        if marker.read_bytes() != environment_digest(venv):
            raise RuntimeError('已安装的 Python 环境已变化，未执行，请核对本机版本')
        return python
    if pending.exists():
        if pending.read_bytes() != MANIFEST_SHA256.encode('ascii'):
            raise RuntimeError('上次安装记录不符，未覆盖原环境')
        if venv.exists():
            # A venv contains absolute paths. Keep the failed one and rebuild at its final path.
            backup = Path(tempfile.mkdtemp(prefix='未完成安装-', dir=root.parent))
            venv.rename(backup / 'venv')
            print('上次未完成的环境已保留在：', backup)
    else:
        if os.path.lexists(venv):
            raise RuntimeError('已有未确认的 Python 环境，未覆盖')
        with pending.open('xb') as handle:
            handle.write(MANIFEST_SHA256.encode('ascii'))
    print('安装离线依赖…', flush=True)
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith(('PIP_', 'PYTHON'))}
    env['PIP_CONFIG_FILE'] = os.devnull
    subprocess.run([sys.executable, '-I', '-B', '-m', 'venv', '--copies', venv], cwd=root, env=env, check=True)
    validate_path(venv, directory=True)
    validate_path(venv / 'Scripts', directory=True)
    validate_path(python)
    validate_path(root / 'wheels', directory=True)
    wheels = sorted((root / 'wheels').iterdir())
    hashes = {}
    for path in wheels:
        validate_path(path)
        hashes['wheels/' + path.name] = sha256(path.read_bytes()).hexdigest()
    validate_wheels(hashes)
    pip = [python, '-I', '-B', '-m', 'pip', '--isolated', '--disable-pip-version-check', '--no-input', '--no-cache-dir']
    subprocess.run([*pip, 'install', '-q', '--no-index', '--no-deps', '--only-binary=:all:', *wheels],
                   cwd=root, env=env, check=True)
    subprocess.run([*pip, 'check'], cwd=root, env=env, check=True)
    with tempfile.TemporaryDirectory(dir=root.parent) as tmp:
        staged = Path(tmp) / 'installed'
        staged.write_bytes(environment_digest(venv))
        staged.rename(marker)
    pending.unlink()
    return python


def install(*, pilot=False):
    if sys.platform != 'win32' or sys.version_info[:2] != (3, 12) or sys.maxsize < 2**32 or not sys.flags.isolated:
        raise RuntimeError('需要 Windows 64 位 Python 3.12，请使用安装入口')
    import ctypes
    if ctypes.windll.shell32.IsUserAnAdmin():
        raise RuntimeError('请使用普通账号，不要以管理员身份启动')
    parent = Path(r'D:\临摹画师\独立画师')
    local_folder(parent, create=True)
    if shutil.disk_usage(parent).free < 2 * 1024 ** 3:
        raise RuntimeError('请核对 D 盘安装目录和可用空间')
    try:
        lock = os.open(parent / '.install.lock', os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_TEMPORARY)
    except FileExistsError:
        raise RuntimeError('另一个安装窗口正在运行，请勿重复打开') from None
    try:
        root = stage(Path(__file__).absolute().parent, parent, pilot=pilot)
        python = prepare_environment(root)
    finally:
        os.close(lock)
    return check_station(root, python, pilot=pilot)


def check_station(root, python, *, pilot=False):
    print('画师已安装。日常管理请双击：', root / '管理画师.cmd', flush=True)
    service = [python, '-I', '-B', '-X', 'utf8', root / 'worker/windows_service.py']
    if pilot:
        if root.name != 'development':
            raise RuntimeError('试单入口仅限开发版')
        return subprocess.call([*service, 'pilot'], cwd=root)
    code = subprocess.call([*service, 'check'], cwd=root)
    if code == 0 and sys.stdin and sys.stdin.isatty() and input('检查通过，输入 1 进入管理菜单，直接回车退出：').strip() == '1':
        return subprocess.call([*service, 'menu'], cwd=root)
    return code


def main(args):
    if args not in ([], ['pilot']):
        raise ValueError('仅支持安装检查或开发版试单入口')
    return install(pilot=bool(args))


if __name__ == '__main__':
    try:
        sys.exit(main(sys.argv[1:]))
    except FileNotFoundError:
        print('缺少安装文件、Python 或目标磁盘。请先把安装包完整解压至本机，并核对 D 盘。')
        sys.exit(1)
    except Exception as exc:
        print('安装或检查未完成：', str(exc) if type(exc) in (RuntimeError, ValueError) else type(exc).__name__)
        sys.exit(1)
