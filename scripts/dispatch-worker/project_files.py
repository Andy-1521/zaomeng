"""Keep working versions and approved print files in the artwork project's own layout."""
from collections import Counter
import ctypes
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import tempfile

from PIL import Image

STALE_NOTICE = '注意-网站已交付更新版本.txt'
STALE_TEXT = '本目录仅保留历史自动稿，不是最新交付。请到网站订单的交付记录下载最新版本。\n'
WINDOWS = os.name == 'nt'


def write_json(path, value):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as handle:
        json.dump(value, handle, ensure_ascii=False)
    os.replace(handle.name, path)


def submission_checks(checks, paid=None):
    def compact(data):
        return json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False)

    def fits(data):
        # The worker API measures JSON.stringify(...).length in UTF-16 code units.
        return len(compact(data).encode('utf-16-le')) <= 2 * 32_000

    if fits(checks):
        return checks
    from artwork import Manual
    details = checks.get('generation')
    if isinstance(details, list) and details:
        if paid is None:
            paid = sum(item.get('reused') is not True for item in details)
        summary = dict(total=len(details), paid=paid, reused=len(details) - paid,
                       byModel=dict(Counter(item['model'] for item in details)),
                       sha256=hashlib.sha256(compact(details).encode('utf-8')).hexdigest())
        reduced = dict(checks, generation=summary)
        if fits(reduced):
            return reduced
    raise Manual('汇总后自检记录仍超过网站上限，请核对本机记录，未提交')


def style_name(value):
    name = re.sub(r'[\x00-\x1f/:\\\\]', "_", value).strip(" .")[:65]
    if WINDOWS:
        name = re.sub(r'[<>"|?*]', '_', name).rstrip(' .')
        if re.match(r'^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)', name, re.I):
            name = '_' + name
    return name or "派单款式"


def delivery_backup(folder):
    return folder.with_name('.zaomeng-previous-' + folder.name)


def recover_delivery(folder):
    # A previous process may have exited between the two directory renames.
    backup = delivery_backup(folder)
    if not folder.exists() and not folder.is_symlink() and backup.is_dir() and not backup.is_symlink():
        os.rename(backup, folder)


def replace_directory_transactional(staged, target):
    backup = delivery_backup(target)
    if backup.exists() or backup.is_symlink():
        raise FileExistsError('交付目录存在待核对的旧版本，未覆盖')
    os.replace(target, backup)
    try:
        os.replace(staged, target)
    except OSError:
        os.replace(backup, target)
        shutil.rmtree(staged)
        raise
    shutil.rmtree(backup)


def owned_folder(parent, name, owner, *, create=True):
    if create:
        parent.mkdir(parents=True, exist_ok=True)
    suffix = hashlib.sha256(owner.encode()).hexdigest()[:10]
    for candidate in (parent/name, parent/(name+"_"+suffix)):
        if WINDOWS:
            recover_delivery(candidate)
        if candidate.is_symlink():
            continue
        if create:
            try:
                candidate.mkdir()
            except FileExistsError:
                pass
            else:
                (candidate / ".造梦订单").write_text(owner)
                return candidate
        marker = candidate / ".造梦订单"
        if not marker.is_symlink() and marker.is_file() and marker.read_text() == owner:
            return candidate
    if create:
        raise ValueError("款式目录已被其他工程占用")


def existing_layout(visuals, record):
    number = record.get("orderNumber")
    if not number:
        return None, None
    for index in (visuals/"outputs").glob("造梦接单_*/*/订单记录.json"):
        if index.is_symlink() or index.parent.is_symlink():
            continue
        try:
            data = json.loads(index.read_text())
        except (PermissionError, ValueError):
            continue
        if data.get("订单号") == number:
            delivery = Path(data.get("交付目录") or ".")
            if WINDOWS and delivery.parent == visuals/"手机壳交付":
                recover_delivery(delivery)
            if delivery.parent == visuals/"手机壳交付" and delivery.is_dir() and not delivery.is_symlink():
                return index.parent, delivery
            return index.parent, None
    return None, None


def archive_version(project, work, record):
    visuals = project / "视觉设计"
    name = style_name(record["title"])
    style = style_name(name + "_" + record["material"])
    owner = record["owner"]
    date = datetime.date.fromisoformat(record["date"]).strftime("%Y%m%d")
    existing, _ = existing_layout(visuals,record)
    folder = existing or owned_folder(visuals/"outputs"/("造梦接单_"+date), name, owner)
    version = folder / ("审稿_"+work.name)
    if version.exists():
        return version
    temp = Path(tempfile.mkdtemp(dir=folder, prefix=".归档-"))
    try:
        for source, target in (("draft.psd",style+"_审稿分层.psd"),("effect.png","效果预览.png"),
                               ("ink.png","透明印刷图.png"),("comparison.jpg","原照与审稿对比.jpg"),
                               ("checks.json","文件核验.json")):
            if record.get('imageOnly') and source in ('draft.psd', 'ink.png'):
                continue
            shutil.copyfile(work/source, temp/target)
        if record.get("hollow") and not record.get('imageOnly'):
            if (work/"white.png").is_file():
                shutil.copyfile(work/"white.png",temp/"白墨参考_白印黑空.png")
            with Image.open(work/"ink.png") as image:
                image.convert("RGBA").getchannel("A").point(lambda a:255-a).save(temp/"镂空蒙版_白色露壳.png")
        # Keep original inputs and the generation choices alongside this revision.
        for path in (work/"design").iterdir():
            if (re.fullmatch(r"(photo-\d+|attachment-\d+|annotation-\d+|generated-\d+)\.png|annotation-\d+\.psd|template\.(psd|tif)|order\.json", path.name)
                    and path.is_file() and not path.is_symlink()):
                shutil.copyfile(path,temp/path.name)
        os.rename(temp,version)
    finally:
        if temp.exists():
            shutil.rmtree(temp)
    return version


def delivery_folder(project, record, *, create):
    style = style_name(style_name(record["title"])+"_"+record["material"])
    _, existing = existing_layout(project/"视觉设计",record)
    folder = existing or owned_folder(project/"视觉设计"/"手机壳交付",style,record["owner"],create=create)
    return folder, style, existing


def mark_superseded(project, record, delivery):
    folder, _, _ = delivery_folder(project, record, create=False)
    if not folder:
        return
    marker = folder/'.交付版本'
    if marker.is_symlink() or not marker.is_file() or int(marker.read_text()) >= delivery:
        return
    try:
        with (folder/STALE_NOTICE).open('x', encoding='utf-8', newline='\n') as notice:
            notice.write(STALE_TEXT)
    except FileExistsError:
        pass


def publish_approved(project, work, record, delivery):
    version = archive_version(project,work,record)
    folder, style, existing = delivery_folder(project,record,create=True)
    marker = folder/".交付版本"
    if marker.exists() and int(marker.read_text()) >= delivery:
        return
    # Stage the whole selected set, preserving other files in this style.
    temp = Path(tempfile.mkdtemp(dir=folder.parent,prefix=".交付-"))
    try:
        shutil.copytree(folder,temp,dirs_exist_ok=True,symlinks=True)
        warning = temp/STALE_NOTICE
        if not warning.is_symlink() and warning.is_file() and warning.read_bytes() == STALE_TEXT.encode():
            warning.unlink()
        for name in (style+"_审稿分层.psd","效果预览.png","透明印刷图.png","白墨参考_白印黑空.png","镂空蒙版_白色露壳.png"):
            (temp/name).unlink(missing_ok=True)
            if (version/name).is_file():
                target = name
                if existing and name.endswith(".psd"):
                    prior = list(folder.glob("*.psd"))
                    if len(prior) == 1:
                        target = prior[0].name
                (temp/target).unlink(missing_ok=True)
                shutil.copyfile(version/name,temp/target)
        (temp/".交付版本").unlink(missing_ok=True)
        (temp/".交付版本").write_text(str(delivery))
        if WINDOWS:
            replace_directory_transactional(temp, folder)
            return
        # macOS supports an atomic directory exchange.
        swap = ctypes.CDLL(None,use_errno=True).renamex_np
        if swap(os.fsencode(temp),os.fsencode(folder),2) != 0:
            number = ctypes.get_errno()
            raise OSError(number,os.strerror(number))
    finally:
        if temp.exists():
            shutil.rmtree(temp)


def sync_archives(site, root, project):
    if WINDOWS:
        from artwork import photoshop_lock
        with photoshop_lock(project/'视觉设计'/'.archive.lock'):
            return _sync_archives(site, root, project)
    return _sync_archives(site, root, project)


def _sync_archives(site, root, project):
    pending = {}
    history = vars(site).get('history')
    approved = []
    for path in root.glob("*/project-archive.json"):
        record = json.loads(path.read_text())
        if record["site"] != site.origin.geturl() or record["project"] != str(project):
            continue
        if not record.get("archived"):
            try:
                archive_version(project,path.parent,record)
            except (OSError, ValueError) as exc:
                print(f"工程归档待重试 {path.parent.name} {type(exc).__name__}",flush=True)
                continue
            record["archived"] = True
            write_json(path,record)
        pending.setdefault(record["job"],[]).append((path,record))
    ids = list(pending)
    for offset in range(0,len(ids),100):
        rows = site.action("archivedDeliveries", jobIds=ids[offset:offset+100])["deliveries"]
        # A later staff upload can supersede every automatic draft on this machine.
        latest = {}
        for row in rows:
            if row['deliveryVersion'] > latest.get(row['jobId'], {}).get('deliveryVersion', -1):
                latest[row['jobId']] = row
        for row in latest.values():
            for path,record in pending[row["jobId"]]:
                if record["psdKey"] == row["psdKey"] and record["effectKey"] == row["effectKey"]:
                    if record.get("published",-1) < row["deliveryVersion"]:
                        publish_approved(project,path.parent,record,row["deliveryVersion"])
                        record["published"] = row["deliveryVersion"]
                        write_json(path,record)
                    if (history is not None and record.get('published') == row['deliveryVersion']
                            and 'supersededBy' not in record):
                        approved.append((path.parent, record, row))
                    break
            else:
                for path,record in pending[row['jobId']]:
                    if 'published' in record and record.get('supersededBy', -1) < row['deliveryVersion']:
                        mark_superseded(project,record,row['deliveryVersion'])
                        record['supersededBy'] = row['deliveryVersion']
                        write_json(path,record)
    if history is not None:
        history.refresh(approved)
