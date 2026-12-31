"""Desktop dispatch queue consumer. Only the site owns claim selection and job state."""
import argparse
import concurrent.futures
from contextlib import nullcontext
import hashlib
import http.client
import ipaddress
import json
import locale
import os
import re
import shutil
import signal
import socket
import subprocess
import ssl
import sys
import tempfile
import time
import threading
from pathlib import Path, PureWindowsPath
from urllib.parse import urljoin, urlsplit

import httpx

from PIL import Image, ImageOps

import artwork
from artist_usage import LeaseUsage
from project_files import submission_checks, sync_archives, write_json
from artwork import ArtworkQuestion, Manual, Models, keychain, produce

MIB = 1024 * 1024
MAX_PRODUCTION_SLOTS = 20
ENDPOINT = "/api/dispatch/automation/worker"
STOP = threading.Event()


def public_address(host, port):
    addresses = [ipaddress.ip_address(item[4][0]) for item in socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)]
    if not addresses or any(not ip.is_global or ip.is_multicast for ip in addresses):
        raise Manual("素材地址在内网，请将附件重新上传到网站对象存储")
    return str(addresses[0])


def private_site(hostname):
    try:
        address = ipaddress.ip_address(hostname)
    except ValueError:
        return False
    networks = (ipaddress.ip_network("10.0.0.0/8"), ipaddress.ip_network("172.16.0.0/12"),
                ipaddress.ip_network("192.168.0.0/16"))
    return address.version == 4 and any(address in network for network in networks)


def default_work_dir(environ=None, home=None, *, windows=None):
    environ = os.environ if environ is None else environ
    if environ.get("DISPATCH_WORK_DIR"):
        return Path(environ["DISPATCH_WORK_DIR"]).expanduser().resolve()
    windows = os.name == "nt" if windows is None else windows
    if windows:
        path_type = Path if os.name == "nt" else PureWindowsPath
        home = path_type(home or str(Path.home()))
        base = environ.get("LOCALAPPDATA") or str(home / "AppData" / "Local")
        return path_type(base) / "ZaomengDispatch" / "jobs"
    home = Path(home or Path.home())
    return home / "Library" / "Application Support" / "ZaomengDispatch" / "jobs"


def download(url, path, site, hosts, limit):
    for _ in range(4):
        parsed = urlsplit(url)
        site_origin = (parsed.scheme, parsed.netloc) == (site.scheme, site.netloc)
        local = site_origin and site.hostname in {"127.0.0.1", "localhost", "::1"}
        if parsed.username or parsed.password or not parsed.hostname or parsed.hostname not in hosts:
            raise Manual("素材域名未经配置，请核对对象存储域名和附件来源")
        if not local and (parsed.scheme != "https" or parsed.port not in (443, None)):
            raise Manual("素材链接须使用可信 HTTPS 地址")
        if local:
            peer = "::1" if parsed.hostname == "::1" else "127.0.0.1"
        else:
            peer = public_address(parsed.hostname, 443)
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        sock = socket.create_connection((peer, port), timeout=45)
        conn = http.client.HTTPConnection(parsed.hostname, port, timeout=45)
        try:
            conn.sock = ssl.create_default_context().wrap_socket(sock, server_hostname=parsed.hostname) if parsed.scheme == "https" else sock
            conn.request("GET", parsed.path + ("?" + parsed.query if parsed.query else ""))
            response = conn.getresponse()
            if response.status in (301, 302, 303, 307, 308) and response.getheader("Location"):
                url = urljoin(url, response.getheader("Location"))
                continue
            if response.status != 200:
                raise Manual(f"下载订单素材失败 (HTTP {response.status})，请检查附件或重新签发链接")
            total = 0
            with path.open("wb") as handle:
                while True:
                    chunk = response.read(MIB)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > limit:
                        raise Manual("附件超过本机处理大小，请提供精简的图片或模板")
                    handle.write(chunk)
            if total == 0:
                raise Manual("订单附件为空，请重新上传")
            return path
        finally:
            conn.close()
            sock.close()
    raise Manual("下载附件发生过多跳转，请重新上传")


def check_review_size(kind, path):
    limit = 120 if kind in ('psd', 'effect') else 15
    size = path.stat().st_size
    if size > limit * MIB:
        raise Manual(f'审稿文件超过网站大小限制：{kind} {size / MIB:.2f} MiB，上限 {limit} MiB。请复用原稿无损精简后再传')


class Site:
    def __init__(self, origin, token, hosts, *, trial_cert=None):
        self.origin = urlsplit(origin.rstrip("/"))
        loopback_http = self.origin.scheme == "http" and self.origin.hostname in {"127.0.0.1", "localhost", "::1"}
        if not self.origin.hostname or (self.origin.scheme != "https" and not loopback_http) or self.origin.path or self.origin.username is not None or self.origin.query or self.origin.fragment:
            raise ValueError("DISPATCH_SITE_URL 必须为 HTTPS 站点或本机测试站点")
        self.hosts = set(hosts) | {self.origin.hostname}
        ca = os.environ.get('DISPATCH_LAN_CA_FILE') if private_site(self.origin.hostname) else None
        verify = ssl.create_default_context(cafile=ca) if ca else True
        if trial_cert is not None:
            if token or not ca or origin != 'https://192.168.31.220:5002':
                raise ValueError('开发设备证书只能用于指定的局域网开发站')
            verify.load_cert_chain(*trial_cert)
            headers = {}
        else:
            if not token:
                raise ValueError('缺少制作端授权')
            headers = {"Authorization": "Bearer " + token}
        self.client = httpx.Client(base_url=origin, headers=headers, verify=verify, trust_env=False, timeout=120)

    def action(self, action, **values):
        # Only the project workflow enforces the server's no-generation revision lock.
        if action in ('claim', 'claimOrder') and values.get('singleReview') is True:
            values['layerRevision'] = True
            values['localRepair'] = True
        timeout = 8 if action in ('renew', 'station') else self.client.timeout
        response = self.client.post(ENDPOINT, json={"action": action, **values},
                                    timeout=.6 if action == 'artworkReferences' else timeout)
        response.raise_for_status()
        return response.json()

    def upload(self, kind, path, ownership):
        mime = {"effect":"image/png","comparison":"image/jpeg","psd":"image/vnd.adobe.photoshop"}[kind]
        if kind == "comparison" and path.stat().st_size > 15*MIB:
            with Image.open(path) as image:
                preview = ImageOps.contain(image, (2560,2560), Image.Resampling.LANCZOS)
                path = path.with_name(kind + "-preview.webp")
                preview.save(path, "WEBP", quality=93, method=5)
            mime = "image/webp"
        check_review_size(kind, path)
        with path.open("rb") as handle:
            response = self.client.post(ENDPOINT, data={"kind": kind, **ownership}, files={"file": (path.name, handle, mime)})
        if response.status_code == 413:
            raise Manual(f'审稿文件上传 HTTP 413：{kind} {path.stat().st_size / MIB:.2f} MiB，核对网关及网站上传上限，保留原稿')
        response.raise_for_status()
        return response.json()["key"]

    def fetch(self, url, path, limit):
        for attempt in range(3):
            try:
                return download(url, path, self.origin, self.hosts, limit)
            except (socket.timeout, TimeoutError, ConnectionResetError, http.client.IncompleteRead):
                if attempt == 2:
                    raise
                time.sleep(2 ** attempt)


def failure_reason(exc, stage):
    service = {"download":"订单素材下载", "model":"生图服务", "upload":"审稿文件上传"}.get(stage, "制作服务")
    if isinstance(exc, Manual):
        return str(exc)[:350]
    if isinstance(exc, httpx.HTTPError) and getattr(exc, "_request", None) is not None and exc.request.url.path == ENDPOINT and stage != "upload":
        service = "画师与网站通信"
    if isinstance(exc, httpx.HTTPStatusError):
        return f"{service}返回 HTTP {exc.response.status_code}"
    if isinstance(exc, (httpx.TimeoutException, socket.timeout, TimeoutError)):
        return service + "超时，请核对网络并重试"
    if isinstance(exc, (httpx.TransportError, ConnectionError, socket.gaierror)):
        return service + "网络连接中断，请核对网络并重试"
    if isinstance(exc, subprocess.TimeoutExpired):
        return "本机程序执行超时，请核对制作日志后重试"
    return "制作步骤异常（" + type(exc).__name__ + "），请检查本机工作目录或重新排队"


def transient_site_error(exc):
    if isinstance(exc, httpx.HTTPStatusError):
        return exc.response.status_code in (502, 503, 504)
    return (isinstance(exc, httpx.TransportError) and not isinstance(exc.__cause__, ssl.SSLError)
            and 'CERTIFICATE' not in str(exc).upper())


def retry_renewal(renew):
    # Stay well inside the ten-minute lease. Never replay a claim or paid step.
    for delay in (1, 2, 4, 8, 12, 15, 20, 20, None):
        try:
            renew()
            return
        except httpx.HTTPError as exc:
            if delay is None or not transient_site_error(exc):
                raise
        time.sleep(delay)


def upload_artifact(site, kind, path, ownership, check_lease):
    # Multipart staging stores a private object only. Never retry the separate submit action.
    for delay in (2, 6, None):
        check_lease()
        try:
            return site.upload(kind, path, ownership)
        except httpx.HTTPError as error:
            if delay is None or not transient_site_error(error):
                raise
        time.sleep(delay)


def stop_before_production(site, job, reason):
    """Report a confirmed claim once. A missing receipt must never trigger a new claim."""
    try:
        receipt = site.action('fail', jobId=job['jobId'], lease=job['lease'], reason=reason)
    except (httpx.HTTPError, ValueError, OSError):
        return False
    return isinstance(receipt, dict) and receipt.get('success') is True


def run_job(site, job, root, *, record_trial=False, scoped_trial=False, on_flat_review=None, on_requeued=None,
            on_settled=None, on_failed_lease=None, local_only=False, local_binding=None):
    """None distinguishes an unconfirmed pre-production stop from a known failure."""
    ownership = {"jobId": job["jobId"], "lease": job["lease"]}
    label = hashlib.sha256(str(job["jobId"]).encode()).hexdigest()[:16]
    try:
        work = Path(tempfile.mkdtemp(prefix=label + "-", dir=root))
    except OSError:
        reason = '制作端无法创建工作目录，本轮未开始制作，请检查本机磁盘空间和目录权限'
        confirmed = stop_before_production(site, job, reason)
        if confirmed and on_settled:
            on_settled()
        print(f'{label} {reason}' + ('' if confirmed else '；报停结果未确认，请核对网站'), flush=True)
        return False if confirmed else None
    done = threading.Event()
    lost = threading.Event()
    usage = LeaseUsage(work)
    lookup = None
    report_status = 'localFailure'

    stage = None
    pending = None
    brief = {}
    brief_version = job.get('version')
    failure_sent = False
    # A scoped PSD run must never turn into a new paid preview inside produce().
    plate_only = scoped_trial and job.get('flatStage') == 'approved'
    single_review = job.get('singleReview') is True
    revision_mode = job.get('revisionMode')
    layer_revision = revision_mode == 'layers'

    def remember(status='unknown', failure=None):
        if not record_trial:
            return
        try:
            from project_artist import trial_snapshot
            snapshot = trial_snapshot(os.environ.get('DISPATCH_CODEX_PROJECT', ''), __file__)
            if snapshot and root == snapshot.parent / 'jobs':
                from thread_history import record
                # A single-review task never enters a separate human flat review.
                flat_stage = None if single_review else brief.get('flatStage', job.get('flatStage'))
                record(work, job, status, stage, flat_stage, brief_version, failure)
        except Exception:
            # A local history failure cannot turn an accepted submission into a retry.
            print(f'{label} 本机任务摘要未记录', flush=True)

    # Only the job thread writes stage updates. Background renewals carry no progress.
    def progress(value):
        nonlocal stage, pending
        changed = value != stage
        stage = pending = value
        if changed:
            remember()
        try:
            renew()
        except httpx.HTTPStatusError as exc:
            if exc.response.status_code not in (502, 503, 504):
                raise
        except httpx.TransportError:
            pass

    def heartbeat():
        while not done.wait(35):
            try:
                site.action("renew", **ownership, **usage.payload())
            except httpx.HTTPStatusError as exc:
                if exc.response.status_code in (401, 403, 404, 409, 410):
                    lost.set()
                    return
            except httpx.TransportError:
                continue

    def renew():
        nonlocal pending
        if lost.is_set():
            raise Manual("制作租约已失效，请检查网站任务状态")
        site.action("renew", **ownership, **usage.payload(), **({"stage": pending} if pending else {}))
        pending = None

    def check_lease():
        retry_renewal(renew)

    def preview_note_identity():
        if brief.get('flatStage') != 'preview':
            return {}
        return {'briefNoteHash': hashlib.sha256(brief['revision'].encode('utf-8')).hexdigest()}

    def report_failure(exc, on_stale=None):
        nonlocal failure_sent
        if lost.is_set() or failure_sent:
            return
        details = {}
        if isinstance(exc, ArtworkQuestion):
            images = []
            for name, path in exc.images:
                try:
                    images.append({"name":name, "key":site.upload("comparison", path, ownership)})
                except (httpx.HTTPError, Manual, OSError, ValueError):
                    print(f"{label} 问题截图上传失败，保留文字反馈", flush=True)
            details["issue"] = {"nextStep":exc.next_step, "images":images}
        if on_stale and brief_version is not None:
            details['briefVersion'] = brief_version
            details.update(preview_note_identity())
        # Never follow a versioned question with an unversioned failure, even
        # when the receipt or the subsequent brief read is lost.
        failure_sent = True
        for attempt in range(3):
            if lost.is_set():
                return
            try:
                receipt = site.action('fail', **ownership, **usage.payload(), reason=failure_reason(exc, stage), **details)
                if isinstance(receipt, dict) and receipt.get('success') is True:
                    if on_settled:
                        on_settled()
                    if on_failed_lease:
                        on_failed_lease(work)
                return
            except httpx.TransportError:
                if attempt < 2:
                    time.sleep(5)
                    continue
            except httpx.HTTPStatusError as error:
                if error.response.status_code == 409 and 'briefVersion' in details:
                    update = on_stale()  # This read must still own the same lease.
                    if update:
                        failure_sent = False
                        return update
            except (httpx.HTTPError, ValueError):
                pass
            print(f"{label} 无法写回失败状态，请核对网络及租约", flush=True)
            return

    threading.Thread(target=heartbeat, daemon=True).start()
    try:
        order = job["order"]
        usage.identify(order.get('orderNumber'))
        remember()
        if plate_only and not os.environ.get('DISPATCH_CODEX_PROJECT'):
            raise Manual('只制版任务缺少画师项目配置，已停止，未调用生图')
        image_only = order.get('imageOnly') is True
        if single_review and (image_only or job.get('flatStage') != 'preview' or type(brief_version) is not int
                              or brief_version < 0 or not os.environ.get('DISPATCH_CODEX_PROJECT')):
            raise Manual('合并送审需由项目画师领取有效的 PSD 画面任务，已停止')
        template_changed = job.get('templateChanged') is True
        if 'revisionMode' in job and revision_mode not in ('layers', 'artwork'):
            raise Manual('返修类型不明确，已停止，请核对本轮修改要求')
        if layer_revision and (not single_review or job.get('revisionAttachments') or job.get('templateChanged') or
                               job.get('flatReferenceUrl') or not job.get('previousEffectUrl') or not job.get('previousPsdUrl') or
                               not re.fullmatch('[0-9a-f]{64}', str(job.get('flatSha256')))):
            raise Manual('仅修改分层需要同一版原画、PSD 和校验记录，不可同时更换模板或增加标注，已停止')
        if template_changed and (image_only or job.get('flatStage') != 'preview' or not job.get('templateUrl')):
            raise Manual('更换模板后须附新模板并重新预审画面，请重新领取最新要求')
        if image_only and (job.get('flatStage') != 'preview' or job.get('templateUrl') or job.get('previousPsdUrl')):
            raise Manual('本单只交成稿，请核对制作阶段及所附文件')
        if order.get("deliveryHours") not in (3,9,24):
            raise Manual("订单交期超出网站支持的 3、9、24 小时选项，请检查接单范围")
        revision_hollow = order.get('revisionHollow')
        if revision_hollow is not None:
            if type(revision_hollow) is not bool or revision_hollow is not order.get('hollow'):
                raise Manual('返修工艺与当前任务不一致，请重新领取最新要求')
            if job.get('flatStage') not in ('preview','approved'):
                raise Manual('返修工艺已变更，请先进行画面预审，不能直接制版')
            if not revision_hollow:
                order = {**order, 'hollowDetails': None, 'hollowAttachments': []}
        check_lease()
        progress("download")
        urls = list(dict.fromkeys(order.get("sourceImageUrls") or [order.get("sourceImageUrl")]))
        if not urls or not all(isinstance(u, str) and u for u in urls) or len(urls) > 10:
            raise Manual("请核对原图数量和链接，最多支持 10 张同款原图")
        sources = [site.fetch(url, work / f"photo-{i}", 35*MIB) for i,url in enumerate(urls)]
        history = vars(site).get('history')
        if history is not None and not (local_only or record_trial or scoped_trial):
            lookup = history.start(site, job, sources)
        attachments = []
        for category in ("hollowAttachments", "noteAttachments"):
            for i, item in enumerate((order.get(category) or [])[:3]):
                attachments.append(site.fetch(item["url"], work / f"{category}-{i}", 35*MIB))
        def fetch_revision(item, index):
            psd = urlsplit(item["url"]).path.lower().endswith(".psd")
            filename = f"revision-{index}.psd" if psd else f"revision-{index}"
            return site.fetch(item["url"], work / filename, (120 if psd else 35) * MIB)

        revision_images = [fetch_revision(item, i) for i, item in enumerate(job.get("revisionAttachments") or [])]
        template_limit = (120 if order.get("customTemplate") else 256) * MIB
        template = site.fetch(job["templateUrl"], work / "template", template_limit) if job.get("templateUrl") else None
        if (order.get("templateRequired") or order.get("customTemplate") or order.get("materialTemplate")) and not template:
            raise Manual("订单模板链接缺失，请重新关联模板")
        previous = {}
        for field in ("previousEffectUrl", "previousPsdUrl"):
            if job.get(field):
                previous[field] = site.fetch(job[field], work / field, 120*MIB)
        if previous and len(previous) != 2 and not job.get('flatStage'):
            raise Manual("返修缺少上一版效果图或分层 PSD，请补全原稿再继续")
        brief = {k: order.get(k) for k in ("orderNumber","title","material","customMaterial","customTemplate","templateName","hollow","hollowDetails","note")}
        if image_only:
            brief['imageOnly'] = True
        if single_review:
            brief['singleReview'] = True
        if template_changed:
            brief['templateChanged'] = True
        if revision_hollow is not None:
            brief['revisionHollow'] = revision_hollow
        if job.get("artistChecks"):
            brief["artistChecks"] = job["artistChecks"]
        brief["revision"] = job.get("revisionNote") or ""
        if job.get('noPaidGeneration') is True:
            if not single_review:
                raise Manual('当前制作模式不支持免生图派修')
            brief['noPaidGeneration'] = True
        if job.get('requirements'):
            brief['requirements'] = job['requirements']
        if single_review and not revision_images and not template_changed:
            current = job.get('roundRevisionNote')
            if isinstance(current,str) and current and (brief['revision'] == current or brief['revision'].endswith('\n'+current)):
                brief['roundRevisionNote'] = current
        if revision_mode:
            brief['revisionMode'] = revision_mode
        if layer_revision:
            if (not brief.get('roundRevisionNote', '').strip() or
                    hashlib.sha256(previous['previousEffectUrl'].read_bytes()).hexdigest() != job['flatSha256']):
                raise Manual('本轮分层要求或原画与上版校验记录不一致，已停止')
            brief['revisionFlatSha256'] = job['flatSha256']
        if job.get('flatStage') in ('preview','approved'):
            if not os.environ.get('DISPATCH_CODEX_PROJECT'):
                raise Manual('当前制作端不支持画面预审，请更新制作端配置')
            brief['flatStage'] = job['flatStage']
            if job.get('flatReferenceUrl'):
                reference = work/'flat-reference.png'
                if job['flatReferenceUrl'] == job.get('previousEffectUrl'):
                    previous['flatReference'] = shutil.copyfile(previous['previousEffectUrl'], reference)
                else:
                    previous['flatReference'] = site.fetch(job['flatReferenceUrl'],reference,120*MIB)
                if job.get('flatSha256') and hashlib.sha256(previous['flatReference'].read_bytes()).hexdigest() != job['flatSha256']:
                    raise Manual('已确认平面稿校验不一致，请刷新任务')
            if job['flatStage'] == 'approved' and ('flatReference' not in previous or not job.get('flatReferenceKey') or not job.get('flatComparisonKey')):
                raise Manual('已确认画面文件缺失，请核对预审记录')
        progress("prepare")
        def updates():
            nonlocal brief_version
            # The development bridge reports a lost upstream connection as HTTP 502.
            for attempt in range(4):
                try:
                    result = site.action("brief", **ownership, version=brief_version, **preview_note_identity())
                    break
                except httpx.HTTPError as exc:
                    if attempt == 3 or not transient_site_error(exc):
                        raise
                    time.sleep(2 ** attempt)
                    check_lease()
            if bool(result.get('noPaidGeneration')) != bool(brief.get('noPaidGeneration')):
                raise Manual('派修权限已变更，请人工核对')
            if result.get('requirements'):
                brief['requirements'] = result['requirements']
            if plate_only and (brief_version is None or result.get('version') != brief_version or result.get('flatStage') != 'approved'):
                raise Manual('制作要求已更新或画面确认已失效，本次仅制版，已停止。请重新进行人工画面预审')
            if single_review and (result.get('singleReview') is not True or result.get('flatStage') != 'preview'
                                  or type(result.get('version')) is not int or result['version'] < brief_version):
                raise Manual('合并送审任务阶段或版本已变化，已停止，请核对最新任务')
            if layer_revision and (result['version'] != brief_version or result.get('note', brief['revision']) != brief['revision']
                                   or result.get('attachments') or result.get('revisionMode', 'layers') != 'layers'):
                raise Manual('仅修改分层期间要求已变化，已停止，请核对最新要求和原稿')
            if result["version"] == brief_version:
                if brief.get('flatStage') == 'preview' and 'note' in result and result['note'] != brief['revision']:
                    return result['note'], []
                return None
            if brief.get('flatStage') and result.get('flatStage'):
                brief['flatStage'] = result['flatStage']
            new_images = []
            for i, image in enumerate(result["attachments"][len(revision_images):], start=len(revision_images)):
                new_images.append(fetch_revision(image, i))
            revision_images.extend(new_images)
            brief_version = result["version"]
            remember()
            return result["note"], new_images

        options = {}
        make_art = produce
        if local_binding is not None:
            from windows_station import verify_local_inputs
            if not local_only or attachments or revision_images or previous:
                raise Manual('待核续作不允许新增素材或生图')
            verify_local_inputs(root,label,local_binding,sources,template,brief)
        if local_only:
            if not os.environ.get('DISPATCH_CODEX_PROJECT') or os.environ.get('DISPATCH_PRODUCTION_STATION') != '1':
                raise Manual('本地续作需要独立正式画师，未启动生成')
            options['local_only'] = True
        if os.environ.get("DISPATCH_CODEX_PROJECT"):
            from project_artist import produce as make_art, trial_snapshot
            sessions = root / ".codex-sessions"
            sessions.mkdir(mode=0o700, exist_ok=True)
            project = os.path.realpath(os.environ["DISPATCH_CODEX_PROJECT"])
            snapshot = trial_snapshot(project, __file__)
            # Session paths also scope paid receipts. Keep both stable across v6 releases.
            scope = [site.origin.geturl(), str(snapshot.parent) if snapshot else project, str(job["jobId"])]
            session_key = hashlib.sha256(json.dumps(scope).encode()).hexdigest()
            if lookup is not None:
                options['history_lookup'] = lookup
            options.update(progress=progress, updates=updates, session_file=sessions / session_key, wait=STOP.wait,
                           on_blocked=lambda exc: report_failure(exc, updates))
        with usage.collect() if options else nullcontext():
            checks = make_art(work, sources, attachments, template, previous, brief, check_lease,
                              revision_images=revision_images, **options)
        # A restored flat lock may contain prior generations. Only this lease must be local.
        if local_only and any(usage.totals.get(k) for k in ('googleImages','gptImages','fluxImages','otherRhImages','unknownImages')):
            raise Manual('本地续作出现新的生图记录，已停止送审')
        if local_binding is not None and checks.get('generation') != []:
            raise Manual('待核续作出现生图记录，已停止送审')
        if layer_revision:
            if (checks.get('layersOnlyRevision') is not True or checks.get('generation') != [] or
                    checks.get('flatSha256') != job['flatSha256']):
                raise Manual('分层返修未复用原画或含生图记录，已停止送审')
            updates()
        if plate_only:
            if checks.get('flatPreview') or brief.get('flatStage') != 'approved':
                raise Manual('本次仅制版，不能提交新画面。请重新进行人工画面预审')
            updates()  # Cover changes received during the final Photoshop export or inspection.
        if single_review and (checks.get('flatPreview') or checks.get('singleReview') is not True
                              or checks.get('visualPassed') is not True or checks.get('photoshopReopened') is not True
                              or checks.get('requiresVisualAttention') is True
                              or (template is not None and checks.get('templateApplied') is not True)
                              or checks.get('flatSha256') != hashlib.sha256((work/'effect.png').read_bytes()).hexdigest()
                              or not all((work/name).is_file() and (work/name).stat().st_size for name in ('draft.psd','comparison.jpg'))):
            raise Manual('合并送审缺少通过自检的原稿、对照图或重开核验的 PSD，未提交')
        keys = {}
        flat = checks.get('flatPreview') is True
        if image_only and not flat:
            raise Manual('本单只交成稿，请提交核对后的平面 PNG')
        if flat:
            outputs = (("effect","effect.png"),("comparison","comparison.jpg"))
        elif job.get('flatStage') == 'approved':
            if brief.get('flatStage') != 'approved':
                raise Manual('画面确认已失效，请按新要求重新预审')
            keys.update(effectKey=job['flatReferenceKey'],comparisonKey=job['flatComparisonKey'])
            outputs = (("psd","draft.psd"),)
        else:
            comparison = 'plate-comparison.jpg' if single_review and checks.get('plateComparison') is True else 'comparison.jpg'
            outputs = (("effect","effect.png"), ("psd","draft.psd"), ("comparison",comparison))
        points = checks.get('reviewPoints', [])
        wire_checks = (dict(checks, reviewPoints=[{k:v for k,v in point.items() if k != 'file'} for point in points])
                       if points else checks)
        # Resident acceptance must verify each original generation against its paid receipts first.
        resident_test = os.environ.get('DISPATCH_RESIDENT_TEST') == '1'
        if not resident_test:
            wire_checks = submission_checks(wire_checks)
        with usage.measure('upload'):
            progress("upload")
            # A combined submission stages the effect first; reject an oversized PSD before that upload.
            if single_review and not flat:
                check_review_size('psd', work / 'draft.psd')
            for kind, name in outputs:
                keys[kind+"Key"] = upload_artifact(site, kind, work / name, ownership, check_lease)
            if os.environ.get("DISPATCH_CODEX_PROJECT") and (not flat or image_only):
                project_path = str(Path(os.environ["DISPATCH_CODEX_PROJECT"]).expanduser().resolve())
                origin = site.origin.geturl()
                record = dict(job=job["jobId"], orderNumber=order.get("orderNumber"), owner=origin+"/"+str(order["id"]), site=origin,
                              project=project_path, title=order["title"], material=order.get("customMaterial") or order["material"],
                              hollow=brief['hollow'], date=str(order["createdAt"])[:10],
                              effectKey=keys["effectKey"], psdKey=keys.get("psdKey"), imageOnly=image_only)
                if order.get('customTemplate'):
                    record['customTemplate'] = True
                if 'revisionHollow' in brief:
                    record['revisionHollow'] = brief['revisionHollow']
                write_json(work/"project-archive.json",record)
            for point, original in zip(wire_checks.get('reviewPoints', []), points):
                filename = original.get('file')
                if filename:
                    check_lease()
                    try:
                        point["key"] = site.upload("comparison", work / filename, ownership)
                    except (httpx.HTTPError, Manual, OSError, ValueError):
                        print(f"{label} 局部图上传失败，保留待核对项", flush=True)
        if not resident_test:
            wire_checks = submission_checks(wire_checks)
        packet = {**ownership, **keys, **usage.payload(), 'checks': wire_checks}
        report_status = 'receiptUnconfirmed'
        with usage.measure('submit'):
            result = (site.action('flat', **packet, version=brief_version) if flat else
                      site.action('submit', **packet, **({'briefVersion':brief_version} if brief_version is not None else {}),
                                  **(preview_note_identity() if single_review else {})))
        status = result.get('status') if isinstance(result, dict) and result.get('success') is True else None
        if status not in ('review', 'queued'):
            remember()
            print(f'{label} 送审回执未确认，保留稿件与费用记录，请核对网站后再处理', flush=True)
            return False
        report_status = status
        remember(status)
        if flat:
            if scoped_trial and status == 'queued':
                if on_requeued:
                    on_requeued()
                print(f'{label} 平面稿未进入审稿，请先核对最新要求和网站回执', flush=True)
                return False
            if scoped_trial and not image_only and on_flat_review is not None:
                on_flat_review(result.get('version'))
            print(f'{label} 平面稿已提交：{status}', flush=True)
            return True
        if on_settled:
            on_settled()
        if (plate_only or single_review) and status == 'queued':
            # A late supplement can atomically requeue this job and release its lease.
            if on_requeued:
                on_requeued()
            detail = '请核对最新要求及合并送审回执' if single_review else '请核对最新要求并重新进行人工画面预审'
            print(f"{label} 未确认 PSD 已进入审稿，{detail}", flush=True)
            return False
        message = "有新要求，已转入续作" if status == 'queued' else "已提交审稿"
        print(f"{label} {message}", flush=True)
        return True
    except Exception as exc:
        if isinstance(exc, ArtworkQuestion) and report_status == 'localFailure':
            report_status = 'localQuestion'
        remember('question' if isinstance(exc, ArtworkQuestion) else 'failed', type(exc).__name__)
        reason = failure_reason(exc, stage)
        report_failure(exc)
        try:
            (work / "status.txt").write_text(reason, encoding='utf-8')
        except OSError:
            print(f'{label} 本机错误记录未写入', flush=True)
        print(f"{label} {reason} {work.name}", flush=True)
        return False
    finally:
        done.set()
        if lookup is not None:
            lookup.close()
        usage.finish(report_status)


def check_windows_project(origin, root):
    if 'DISPATCH_PRODUCTION_STATION' in os.environ:
        from image_channels import check_production_station
        check_production_station()
        if origin != 'https://zaomengai.icu' or Path(__file__).resolve() != root.parent/'worker/worker.py':
            raise Manual('正式画师必须通过独立安装目录启动')
    elif 'DISPATCH_RESIDENT_TEST' in os.environ:
        from windows_resident import check_config
        check_config(origin, root, Path(__file__).resolve())
    elif origin.rstrip('/') not in ('https://zaomengai.icu', 'http://localhost:5001', 'http://127.0.0.1:5001'):
        raise Manual('Windows 常驻画师只支持正式站或本机开发站，不能使用试单桥')
    if ('DISPATCH_DEV_TRIAL' in os.environ or 'DISPATCH_LAN_CA_FILE' in os.environ or
            ('DISPATCH_IMAGE_CHANNELS' in os.environ and 'DISPATCH_RESIDENT_TEST' not in os.environ)):
        raise Manual('普通队列不能继承开发试单配置')
    if not all(re.fullmatch(r'[a-z0-9.-]+', host) for host in os.environ.get('DISPATCH_ASSET_HOSTS', '').split(',')):
        raise Manual('请配置当前站点的素材下载域名')
    project = Path(os.environ['DISPATCH_CODEX_PROJECT']).expanduser().resolve()
    # Archive sync writes into the project. It must never mutate a verified trial snapshot.
    for path in (project, root, Path(__file__).resolve()):
        if any(re.fullmatch(r'dev-[a-f0-9]{64}', part, re.I) for part in path.parts):
            raise Manual('普通队列需要独立项目、程序和工作目录，不能使用开发快照')
    if root == project or project in root.parents or root in project.parents:
        raise Manual('制作工作目录与项目目录不能互相包含')
    if locale.getpreferredencoding(False).lower() != 'utf-8':
        raise Manual('请用 -X utf8 启动 Windows 画师')


def job_succeeded(future):
    try:
        result = future.result()
    except Exception as exc:
        print(f'制作线程异常：{type(exc).__name__}，请核对网站及本机记录，不要重复启动', flush=True)
        return False
    if result is None:
        print('制作结果未确认，请核对网站及本机记录', flush=True)
    return result is True


def main(argv=None, *, managed=False):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--once", action="store_true", help="最多领取一个任务并在完成后退出")
    parser.add_argument("--doctor", action="store_true", help="核对本机凭据及 Photoshop，不领取订单")
    args = parser.parse_args(argv)
    os.umask(0o077)
    capacity = int(os.environ.get("DISPATCH_CONCURRENCY", "1"))
    if not 1 <= capacity <= MAX_PRODUCTION_SLOTS:
        raise ValueError(f"并发数须为 1 到 {MAX_PRODUCTION_SLOTS}")
    root = default_work_dir()
    origin = os.environ["DISPATCH_SITE_URL"]
    windows_project = sys.platform == 'win32' and bool(os.environ.get('DISPATCH_CODEX_PROJECT'))
    if managed and (not windows_project or args.once or args.doctor):
        raise Manual('常驻运行仅支持 Windows 项目画师')
    resident_test = 'DISPATCH_RESIDENT_TEST' in os.environ
    if 'DISPATCH_PRODUCTION_STATION' in os.environ and (not windows_project or not (managed or args.doctor) or args.once):
        raise Manual('正式画师须使用独立的 Windows 登录任务')
    if managed and origin.rstrip('/') == 'https://zaomengai.icu' and 'DISPATCH_PRODUCTION_STATION' not in os.environ:
        raise Manual('正式画师缺少双主通道配置')
    if resident_test and (not windows_project or not (managed or args.doctor) or args.once):
        raise Manual('常驻开发验收须使用独立的 Windows 登录任务')
    if windows_project:
        check_windows_project(origin, root)
        if not managed and not args.doctor and origin.rstrip('/') == 'https://zaomengai.icu' and os.name == 'nt':
            raise Manual('Windows 正式画师须使用已启用的独立常驻入口，不能冒用原画师取单')
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    host = urlsplit(origin).hostname
    local = private_site(host) or host in ('localhost', '127.0.0.1', '::1')
    credential = 'zaomeng.dispatch.worker.dev' if local else 'zaomeng.dispatch.worker'
    if resident_test:
        credential = 'zaomeng.dispatch.worker.resident_test'
    token = os.environ.get("DISPATCH_WORKER_TOKEN") or keychain(credential)
    site = Site(origin, token, filter(None, os.environ.get("DISPATCH_ASSET_HOSTS","").split(",")))

    def already_running():
        raise Manual('此工作目录的 Windows 画师已在运行，未启动第二个实例')

    try:
        guard = artwork.photoshop_lock(root / '.queue.lock', on_wait=already_running) if windows_project else nullcontext()
        with guard:
            if managed:
                if resident_test:
                    from windows_resident import ResidentStation as Station
                else:
                    from windows_station import Station
                station = Station(site, root, capacity, STOP)
                with station.running():
                    return run_queue(site, root, capacity, args, windows_project, station)
            if windows_project and not args.doctor:
                from windows_station import require_clear
                require_clear(root)
                if (root / 'stop').exists():
                    raise Manual('此画师已停用，未领取订单')
            return run_queue(site, root, capacity, args, windows_project)
    finally:
        site.client.close()


def run_queue(site, root, capacity, args, windows_project, station=None):
    if station:
        signal.signal(signal.SIGTERM, lambda *_: STOP.set())
        signal.signal(signal.SIGINT, lambda *_: STOP.set())
    if windows_project:
        from trial_doctor import inspect_station
        while True:
            if station and station.stopping():
                return 0
            if station and (station.hold or not station.online()):
                STOP.wait(10)
                continue
            try:
                artwork.check_plate_space(root)
                resident = os.environ.get('DISPATCH_RESIDENT_TEST') == '1'
                if resident:
                    from trial_doctor import inspect_resident_models
                    inspect_resident_models()
                elif 'DISPATCH_PRODUCTION_STATION' in os.environ:
                    from trial_doctor import inspect_production_models
                    inspect_production_models()
                else:
                    Models()
                # Validate the restricted CLI and an actual Photoshop round trip before polling.
                if not inspect_station(root, {} if args.doctor or resident else None, defer_busy=bool(station)):
                    raise Manual('Windows 制作环境自检未通过，未领取订单')
                break
            except (Manual, OSError) as exc:
                if not station:
                    raise
                station.report('disk' if isinstance(exc, (artwork.PlateSpaceLow, OSError)) else
                               'photoshop' if isinstance(exc, artwork.PhotoshopUnavailable) else 'check')
                print('启动检查未通过，稍后重查：' + type(exc).__name__, flush=True)
                STOP.wait(60)
    if os.environ.get("DISPATCH_CODEX_PROJECT"):
        from project_artist import configuration
        project, _ = configuration()
        print(f"制作方式：Codex 项目 · {project.name} · 同时制作 {capacity} 单", flush=True)
    else:
        Models()
    version = '' if windows_project else ' ' + artwork.photoshop_version()
    if args.doctor:
        if os.environ.get('DISPATCH_RESIDENT_TEST') == '1':
            from windows_resident import check_connection
            check_connection(site, root)
            print('本机、隔离开发站配对和 Yanzu 谷歌、GPT 模型目录检查通过。未接单、未付费、未实测生图。')
            return 0
        if os.environ.get('DISPATCH_CODEX_PROJECT') and not windows_project:
            Models()
        print(f'本机凭据可读取，Photoshop{version} 可连接；未验证远端授权或领取订单')
        return 0
    if not station:
        signal.signal(signal.SIGTERM, lambda *_: STOP.set())
        signal.signal(signal.SIGINT, lambda *_: STOP.set())
    if windows_project and os.environ.get('DISPATCH_PRODUCTION_STATION') == '1':
        from artwork_history import ArtworkHistory
        site.history = ArtworkHistory()
    with concurrent.futures.ThreadPoolExecutor(max_workers=capacity) as pool:
        active = set()
        next_archive = 0
        next_catalog_check = time.monotonic() + 300
        connected = False
        paused = None
        while not STOP.is_set():
            if station:
                if station.stopping():
                    break
                if station.hold or not station.online():
                    STOP.wait(10)
                    continue
            if os.environ.get("DISPATCH_CODEX_PROJECT") and time.monotonic() >= next_archive:
                try:
                    sync_archives(site,root,project)
                except Exception as exc:
                    print(f"项目文件归档待重试：{type(exc).__name__} {getattr(exc,'errno','')}",flush=True)
                next_archive = time.monotonic() + 45
            active = {f for f in active if not f.done()}
            if len(active) < capacity:
                if windows_project:
                    try:
                        artwork.check_plate_space(root)
                        artwork.check_photoshop_idle(active_only=True)
                    except (artwork.PhotoshopUnavailable, OSError) as exc:
                        if station:
                            station.report('disk' if isinstance(exc, (artwork.PlateSpaceLow, OSError)) else 'photoshop')
                        reason = str(exc) if isinstance(exc, artwork.PhotoshopUnavailable) else '无法检查制作盘'
                        if paused != reason:
                            print(f'暂不接单：{reason}', flush=True)
                            paused = reason
                        if args.once:
                            return 1
                        STOP.wait(20)
                        continue
                    if paused:
                        connected, paused = False, None
                if STOP.is_set():
                    break
                try:
                    project_worker = bool(os.environ.get('DISPATCH_CODEX_PROJECT'))
                    options = dict(slots=capacity, twoStage=project_worker)
                    if project_worker:
                        options['singleReview'] = True
                    if station:
                        job, marker = station.claim(**options)
                    else:
                        job = site.action('claim', **options).get('job')
                    if not connected:
                        print("制作队列已连接：" + ("已领取" if job else "暂无待领任务"), flush=True)
                        connected = True
                    if job:
                        future = (pool.submit(station.make, run_job, job, marker) if station else
                                  pool.submit(run_job, site, job, root))
                        if args.once:
                            return 0 if job_succeeded(future) else 1
                        future.add_done_callback(job_succeeded)
                        active.add(future)
                        continue
                    # Only after an empty poll: preserve live orders and already verified routes.
                    if (not active and station and not args.once and windows_project and
                            os.environ.get('DISPATCH_PRODUCTION_STATION') == '1' and time.monotonic() >= next_catalog_check):
                        from image_channels import check_models
                        next_catalog_check = time.monotonic() + 300
                        check_models(independent=True, missing_only=True)
                except (httpx.HTTPError, ValueError) as exc:
                    connected = False
                    status = exc.response.status_code if isinstance(exc, httpx.HTTPStatusError) else None
                    reason = f"HTTP {status}" if status else type(exc).__name__
                    hint = "核对站点与制作端的授权配置" if status in (401, 403) else "检查站点或网络"
                    print(f"领取失败 {reason}，请{hint}", flush=True)
                    if args.once:
                        return 1
            if args.once:
                break
            STOP.wait(20)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
