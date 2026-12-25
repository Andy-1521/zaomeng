"""Build a worker-only patch for the existing Windows trial installation."""
import argparse
import hashlib
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from zipfile import BadZipFile, ZIP_DEFLATED, ZipFile


RELEASE = '989f05c515a7b1b0f82caaf99093342fc019f0a8a0b614aa99c7cc1ae42fdf1d'
ROOT = Path(r'D:\临摹画师\开发试运行') / RELEASE[:12]


def digest(path):
    result = hashlib.sha256()
    with path.open('rb') as source:
        while chunk := source.read(1024 * 1024):
            result.update(chunk)
    return result.hexdigest()


def validate_names(names):
    if any(not re.fullmatch(r'\w+\.(py|jsx)', name) for name in names):
        raise RuntimeError('制作程序清单异常')


def build(bundle, target):
    from trial_build import HERE, WORKER
    if digest(bundle) != RELEASE:
        raise RuntimeError('原安装包版本不符')
    validate_names(WORKER)
    if any((HERE / name).is_symlink() for name in WORKER):
        raise RuntimeError('制作程序不可使用链接')
    payload = {name: (HERE / name).read_bytes() for name in WORKER}
    files = {name: hashlib.sha256(data).hexdigest() for name, data in payload.items()}
    with ZipFile(target, 'x', compression=ZIP_DEFLATED) as app:
        app.write(__file__, 'trial_update.py')
        for name, data in payload.items():
            app.writestr('worker/' + name, data)
        app.writestr('__main__.py', f'from trial_update import launch\nraise SystemExit(launch({files!r}))\n')
    return files


def install(root, app, files):
    if (root / 'release.sha256').read_bytes() != RELEASE.encode('ascii'):
        raise RuntimeError('原安装版本不符，未更新')
    validate_names(files)
    folder = root / ('worker-' + hashlib.sha256(repr(files).encode()).hexdigest()[:12])
    if not os.path.lexists(folder):
        with tempfile.TemporaryDirectory(dir=root) as tmp, ZipFile(app) as archive:
            staged = Path(tmp) / 'worker'
            staged.mkdir()
            for name, expected in files.items():
                data = archive.read('worker/' + name)
                if hashlib.sha256(data).hexdigest() != expected:
                    raise RuntimeError('补丁校验失败')
                (staged / name).write_bytes(data)
            staged.rename(folder)
    # Reject extra importable files, links and Windows directory junctions on reuse.
    if (not folder.is_dir() or folder.resolve() != root.resolve() / folder.name or
            {p.name for p in folder.iterdir()} != set(files) or
            any(p.is_symlink() or not p.is_file() or digest(p) != files[p.name] for p in folder.iterdir())):
        raise RuntimeError('同名制作程序目录不一致，未覆盖')
    return folder


def launch(files, root=ROOT):
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('key', 'keys', 'import-pair', 'check', 'once', 'models', 'rules'))
    parser.add_argument('--channels', choices=('primary', 'rh-gpt', 'rh-google', 'rh-both'), default='primary')
    args = parser.parse_args()
    if sys.platform != 'win32' or sys.version_info[:2] != (3, 12) or sys.maxsize < 2**32:
        parser.error('仅用于 Windows 64 位 Python 3.12 开发机')
    python = root / 'venv/Scripts/python.exe'
    if not python.is_file():
        parser.error('未找到原开发试运行环境')
    try:
        folder = install(root, Path(sys.argv[0]), files)
        return subprocess.call([python, '-E', '-s', '-X', 'utf8', '-B', '-u', folder / 'trial_client.py', args.mode],
                               cwd=folder, env=dict(os.environ, DISPATCH_IMAGE_CHANNELS=args.channels))
    except (OSError, BadZipFile, KeyError, RuntimeError) as exc:
        parser.exit(1, f'更新或运行中断：{exc}\n')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('bundle', type=Path)
    parser.add_argument('target', type=Path)
    args = parser.parse_args()
    build(args.bundle, args.target)
    print('Update SHA256:', digest(args.target))
