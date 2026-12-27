"""Windows developer release format and local, explicitly approved snapshot launcher."""
import argparse
from contextlib import contextmanager
import errno
import hashlib
import json
import os
from pathlib import Path, PureWindowsPath
import re
import signal
import subprocess
import sys
import tempfile
import unicodedata

import trial_rules as rules
import trial_update as update


CANDIDATE = 'project-candidate.json'
RECEIPT = 'project-loaded.txt'
ACTIVE = 'dev-active.txt'
FORMAT = 'zaomeng-dev-project/1'
REQUIRED = {'worker/' + name for name in ('trial_client.py', 'worker.py', 'project_artist.py', 'artwork.py',
                                         'assemble.jsx', 'project_files.py', 'flat_check.py', 'image_channels.py',
                                         'trial_doctor.py')} | {
    'project/AGENTS.md', 'project/交接/项目交接.md', f'project/{rules.SKILL}/SKILL.md',
    f'project/{rules.SKILL}/references/订单制作入口.md',
}
MODES = ('rules', 'check', 'models', 'key', 'keys', 'import-pair', 'once')
SENSITIVE = re.compile(r'(?i)\bsk-[a-z0-9_-]{18,}|-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|'
                       r'''[\w.-]*(?:api_?key|password|secret|token)["']?\s*[:=]\s*["'][^"'\r\n]{8,}["']''')


class Busy(RuntimeError):
    """The station already has a foreground task or a maintenance window."""


@contextmanager
def idle_guard(root, *, supervisor=False):
    rules._validate_path(root, True)
    path = root / ('.dev-maintain.lock' if supervisor else '.dev-task.lock')
    if os.path.lexists(path):
        rules._validate_path(path, False, min_size=0)
    # Keep the same file across launches. Closing the descriptor releases the OS lock.
    with path.open('a+b') as lock:
        rules._validate_path(path, False, min_size=0)
        if not os.path.samestat(path.lstat(), os.fstat(lock.fileno())):
            raise RuntimeError('开发画师锁文件已变化')
        lock.seek(0)
        try:
            if os.name == 'nt':
                import msvcrt
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            if exc.errno not in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
                raise
            raise Busy('开发画师维护窗口已在运行' if supervisor else '开发画师正忙，请等待当前操作完成') from None
        yield


def checked_version(value):
    if not isinstance(value, str) or not re.fullmatch('[a-f0-9]{64}', value):
        raise RuntimeError('请核对完整的 64 位开发项目摘要')
    return value


def _path(name, folder=False):
    parts = name.split('/')
    valid = (parts[0] in ('worker', 'project') and len(parts) <= 12 and
             len(name.encode('utf-16-le')) <= 260 and
             (folder or (len(parts) > 1 and name.endswith(('.py', '.jsx', '.md', '.json')))))
    if parts[0] == 'project' and len(parts) > 1:
        valid &= parts[1] in ('AGENTS.md', 'README.md', '交接', '.agents')
        if parts[1] == '.agents' and len(parts) > 2:
            valid &= parts[2] == 'skills'
    for part in parts:
        if (not re.fullmatch(r'[\w-][\w .-]*|\.agents', part) or part.endswith(('.', ' '))
                or PureWindowsPath(part).is_reserved() or part.casefold().split('.')[0] in {
                    'jobs', 'logs', 'venv', 'orders', 'order', 'certs', 'keys', 'credentials', 'secret',
                    'secrets', 'tokens', 'token', 'password', 'artwork-jobs', '__pycache__', '视觉设计'}):
            valid = False
    if not valid:
        raise RuntimeError('不支持的开发项目路径：' + name)


def encode(files):
    if not isinstance(files, dict) or len(files) > 512 or not REQUIRED.issubset(files):
        raise RuntimeError('开发项目清单不完整或超过 512 个文件')
    seen = {}
    for name, text in files.items():
        _path(name)
        # A path cannot be both a file and directory, even under a Windows alias.
        parts = name.split('/')
        for depth in range(1, len(parts) + 1):
            prefix = '/'.join(parts[:depth])
            key = unicodedata.normalize('NFC', prefix).casefold()
            item = prefix, depth == len(parts)
            if seen.setdefault(key, item) != item:
                raise RuntimeError('存在同名文件或目录冲突：' + name)
        if (not isinstance(text, str) or '\0' in text or (not text.strip() and not name.endswith('/__init__.py'))
                or SENSITIVE.search(text)):
            raise RuntimeError('开发文件为空、非文本或疑含凭据：' + name)
        try:
            if name.endswith('.py'):
                compile(text.encode(), name, 'exec', dont_inherit=True)
            elif name.endswith('.json'):
                json.loads(text)
        except (SyntaxError, ValueError, RecursionError) as exc:
            raise RuntimeError(f'开发文件语法检查失败：{name}，行 {getattr(exc, "lineno", "?")}') from None
    data = json.dumps({'format': FORMAT, 'release': update.RELEASE, 'files': files}, sort_keys=True,
                      ensure_ascii=False, separators=(',', ':')).encode()
    if len(data) > rules.LIMIT:
        raise RuntimeError('开发源码包超过 2 MiB')
    return data


def decode(data):
    try:
        if len(data) <= rules.LIMIT:
            files = json.loads(data.decode())['files']
            if data == encode(files):
                return files
    except (KeyError, TypeError, ValueError, RecursionError):
        pass
    raise RuntimeError('开发项目包损坏或版本不符')


def digest(data):
    return hashlib.sha256(data).hexdigest()


def read_tree(root, *, draft=False):
    files = {}
    total = 0

    def visit(folder):
        nonlocal total
        rules._validate_path(folder, True)
        for entry in folder.iterdir():
            if draft and entry.name == '.DS_Store':
                continue
            name = entry.relative_to(root).as_posix()
            if entry.is_dir():
                _path(name, folder=True)
                visit(entry)
            else:
                _path(name)
                content = rules._read(root, name, min_size=0 if entry.name == '__init__.py' else 1)
                total += len(content)
                if total > rules.LIMIT or len(files) >= 512:
                    raise RuntimeError('开发项目文件过多或过大')
                files[name] = content.decode()
    visit(root)
    encode(files)
    return files


def write_tree(root, files):
    encode(files)
    root.mkdir()
    for name, text in files.items():
        path = root / name
        path.parent.mkdir(exist_ok=True, parents=True)
        with path.open('xb') as dest:
            dest.write(text.encode())
    if read_tree(root) != files:
        raise RuntimeError('开发项目写入后读回不一致')


def _station(root):
    if rules._read(root, 'release.sha256') != update.RELEASE.encode():
        raise RuntimeError('原安装版本不一致，未启用')


def verified(root, version):
    folder = root / ('dev-' + checked_version(version))
    if digest(encode(read_tree(folder))) != version:
        raise RuntimeError('本机开发快照已变化，拒绝使用或覆盖')
    return folder


def active(root):
    _station(root)
    return verified(root, rules._read(root, ACTIVE).decode('ascii'))


def run(root, folder, mode, channels='primary'):
    python = root / 'venv/Scripts/python.exe'
    worker = folder / 'worker'
    command = [python, '-E', '-s', '-X', 'utf8', '-B', '-u', worker / 'trial_client.py', mode]
    env = dict(os.environ, DISPATCH_IMAGE_CHANNELS=channels)
    if mode != 'once':
        return subprocess.call(command, cwd=worker, env=env)
    # A console Ctrl+C must not interrupt a paid stage or drop its parent-held lock.
    previous = signal.signal(signal.SIGINT, signal.SIG_IGN)
    try:
        flags = subprocess.CREATE_NEW_PROCESS_GROUP if os.name == 'nt' else 0
        return subprocess.call(command, cwd=worker, env=env, creationflags=flags)
    finally:
        signal.signal(signal.SIGINT, previous)


def activate(root, version):
    """Trust the operator's independent digest, never one supplied by the shared tree."""
    _station(root)
    folder = root / ('dev-' + checked_version(version))
    if not os.path.lexists(folder):
        data = rules._read(root / 'rules', CANDIDATE)
        if digest(data) != version:
            raise RuntimeError('候选项目与指定摘要不符，未启用')
        with tempfile.TemporaryDirectory(dir=root) as temp:
            staged = Path(temp) / 'src'
            write_tree(staged, decode(data))
            staged.rename(folder)
    verified(root, version)
    if run(root, folder, 'rules') != 0:
        raise RuntimeError('离线检查失败，原开发版本未切换')
    verified(root, version)
    rules._replace(root, ACTIVE, version.encode())
    try:
        rules._replace(root / 'rules', RECEIPT, version.encode())
    except (OSError, RuntimeError):
        print('已在本机启用，但未能写入共享回执。')
    print('已启用开发项目：', version, '（未接单）')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=('activate', 'status', 'maintain', 'maintain-orders', *MODES))
    parser.add_argument('--expect', help='仅用于启用或回退，需要从维护端独立确认的完整项目摘要')
    parser.add_argument('--trust', help='仅用于首次维护时确认 Mac 公钥')
    parser.add_argument('--channels', choices=('primary', 'rh-gpt', 'rh-google', 'rh-both'), default='primary')
    args = parser.parse_args()
    if sys.platform != 'win32' or sys.version_info[:2] != (3, 12) or sys.maxsize < 2**32:
        parser.error('仅用于 Windows 64 位 Python 3.12 开发机')
    root = update.ROOT
    try:
        if Path(sys.argv[0]).resolve().parent != root.resolve():
            parser.error('只能从本机私有安装根目录启动')
        if args.expect is not None and args.mode != 'activate':
            parser.error('只有 activate 接受 --expect')
        if args.trust is not None and args.mode != 'maintain':
            parser.error('只有 maintain 接受 --trust')
        if args.mode in ('maintain', 'maintain-orders'):
            try:
                import trial_maintenance
            except ImportError:
                parser.error('请使用已安装的画师专用 venv 启动维护，检查 cryptography 依赖')
            if args.mode == 'maintain-orders':
                if Path(sys.argv[0]).absolute() != root / 'artist-orders.pyz':
                    parser.error('指定跟单须使用本机独立的 artist-orders.pyz')
                rules._validate_path(root / 'artist-orders.pyz', False)
                return trial_maintenance.serve(root, None, orders=True)
            return trial_maintenance.serve(root, args.trust)
        if args.mode == 'status':
            folder = active(root)
            print('当前开发项目：', folder.name[4:], '（未接单）')
            return 0
        with idle_guard(root):
            if args.mode == 'activate':
                activate(root, args.expect)
                return 0
            return run(root, active(root), args.mode, args.channels)
    except (OSError, ValueError, RuntimeError) as exc:
        parser.exit(1, f'开发项目检查中止：{exc}\n')
