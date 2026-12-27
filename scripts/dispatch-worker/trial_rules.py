"""One data-only handoff for Windows trial instructions. Never share the live project."""
import hashlib
import json
import os
from pathlib import Path
import stat
import tempfile


SKILL = '.agents/skills/phone-case-print-extraction'
FILES = ('SKILL.md', 'scripts/compare_pair.py', 'scripts/compare_revision_region.py',
         'references/订单制作入口.md', 'references/退稿诊断与复验.md', 'references/透明印花与对象拆层.md',
         'references/other-case-workflows.md', 'references/generate-compare-repair.md')
DOCS = ('AGENTS.md', '交接/项目交接.md') + tuple(f'{SKILL}/{name}' for name in FILES if name.endswith('.md'))
# Executable helpers come exclusively from the original local 989f05c515a7 release.
HELPERS = {
    f'{SKILL}/scripts/compare_pair.py': '86673828547f65ebe5732300a1f26cc94500942cc047c7e63ae700dc082e918a',
    f'{SKILL}/scripts/compare_revision_region.py': '9f0640998d3634377be88c8bd75a8d69e832a14b07510cec87b838ec5102ced5',
}
LIMIT = 2 * 1024 * 1024


def _validate_path(path, directory, *, min_size=1):
    info = path.lstat()
    valid = (stat.S_ISDIR(info.st_mode) if directory else
             stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and min_size <= info.st_size <= LIMIT)
    if not valid or getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        raise RuntimeError('规范文件或目录异常，不使用链接、重解析点或非普通文件')


def _read(folder, name, *, min_size=1):
    # The caller supplies an allowlisted path, never an unchecked archive key.
    _validate_path(folder, True)
    for part in Path(name).parts[:-1]:
        folder /= part
        _validate_path(folder, True)
    target = folder / Path(name).name
    _validate_path(target, False, min_size=min_size)
    with target.open('rb') as source:
        data = source.read(LIMIT + 1)
    if not min_size <= len(data) <= LIMIT:
        raise RuntimeError('规范文件大小异常')
    return data


def version(docs):
    if not isinstance(docs, dict) or set(docs) != set(DOCS):
        raise RuntimeError('画师规范清单不符，仅支持指定的八份文档')
    # Match project_artist.project_workflow, including paths and exact UTF-8 line endings.
    digest = hashlib.sha256()
    for name in sorted(DOCS):
        text = docs[name]
        if not isinstance(text, str) or not text.strip() or '\0' in text:
            raise RuntimeError('规范必须是非空 UTF-8 文档')
        digest.update(name.encode() + b'\0' + hashlib.sha256(text.encode()).digest())
    return digest.hexdigest()


def read_docs(folder):
    docs = {name: _read(folder, name).decode('utf-8') for name in DOCS}
    version(docs)
    return docs


def encode(docs):
    payload = {'format': 'zaomeng-trial-rules/1', 'version': version(docs), 'docs': docs}
    data = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()
    if len(data) > LIMIT:
        raise RuntimeError('规范包超过 2 MiB')
    return data


def decode(data):
    try:
        if len(data) <= LIMIT:
            docs = json.loads(data.decode('utf-8'))['docs']
            # A canonical round trip also rejects duplicate keys and extra fields.
            if encode(docs) == data:
                return docs
    except (KeyError, ValueError, TypeError, RecursionError):
        pass
    raise RuntimeError('规范包损坏或版本校验失败')


def read_current(folder):
    return decode(_read(folder, 'current.json'))


def _replace(folder, name, data, expected=None):
    _validate_path(folder, True)
    fd, tmp = tempfile.mkstemp(dir=folder)
    staged = Path(tmp)
    try:
        with os.fdopen(fd, 'wb') as dest:
            dest.write(data)
            dest.flush()
            os.fsync(dest.fileno())
        if expected is not None and version(read_current(folder)) != expected:
            raise RuntimeError('Windows 规范版本已变化，请先重新核对')
        os.replace(staged, folder / name)
        if _read(folder, name) != data:
            raise RuntimeError('规范写入后读回不一致，请重新核对')
    finally:
        staged.unlink(missing_ok=True)


def replace_current(folder, docs, expected):
    if not expected:
        raise RuntimeError('需先核对当前 Windows 规范版本')
    _replace(folder, 'current.json', encode(docs), expected)


def _verify_snapshot(path, files):
    _validate_path(path, True)
    allowed = set(files)
    for name in files:
        allowed.update(p.as_posix() for p in Path(name).parents)
    for entry in path.rglob('*'):
        relative = entry.relative_to(path).as_posix()
        if relative not in allowed:
            raise RuntimeError('本地规范快照中有额外文件，请检查')
        _validate_path(entry, relative not in files)
    if any(_read(path, name) != data for name, data in files.items()):
        raise RuntimeError('本地规范快照已变化，未覆盖')


def snapshot(root, *, initialize=False):
    """Pin a complete project before a claim; later publications cannot change this task."""
    _validate_path(root, True)
    folder = root / 'rules'
    original = root / 'project'
    helpers = {name: _read(original, name) for name in HELPERS}
    if any(hashlib.sha256(data).hexdigest() != HELPERS[name] for name, data in helpers.items()):
        raise RuntimeError('原安装包的比对脚本不一致，请核对本地版本')
    if initialize and not os.path.lexists(folder):
        data = encode(read_docs(original))
        with tempfile.TemporaryDirectory(dir=root) as tmp:
            staged = Path(tmp) / 'rules'
            staged.mkdir()
            (staged / 'current.json').write_bytes(data)
            staged.rename(folder)
    if not os.path.lexists(folder):
        raise RuntimeError('尚未初始化画师规范，请先运行 rules')
    docs = read_current(folder)
    fingerprint = version(docs)
    project = root / ('project-' + fingerprint[:16])
    files = {**helpers, **{name: docs[name].encode() for name in DOCS}}
    if not os.path.lexists(project):
        with tempfile.TemporaryDirectory(dir=root) as tmp:
            staged = Path(tmp) / 'project'
            for name, data in files.items():
                target = staged / name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(data)
            staged.rename(project)
    _verify_snapshot(project, files)
    _replace(folder, 'loaded.txt', fingerprint.encode('ascii'))
    return project
