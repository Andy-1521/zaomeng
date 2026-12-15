"""Mac dispatch queue consumer. Only the site owns claim selection and job state."""
import argparse
import concurrent.futures
import hashlib
import http.client
import ipaddress
import json
import os
import shutil
import signal
import socket
import subprocess
import ssl
import tempfile
import time
import threading
from pathlib import Path
from urllib.parse import urljoin, urlsplit

import httpx

from PIL import Image, ImageOps

from project_files import sync_archives, write_json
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


def download(url, path, site, hosts, limit):
    for _ in range(4):
        parsed = urlsplit(url)
        local = (parsed.scheme, parsed.netloc) == (site.scheme, site.netloc) and site.hostname in {"127.0.0.1", "localhost", "::1"}
        if parsed.username or parsed.password or not parsed.hostname or parsed.hostname not in hosts:
            raise Manual("素材域名未经配置，请核对对象存储域名和附件来源")
        if not local and (parsed.scheme != "https" or parsed.port not in (443, None)):
            raise Manual("素材链接须使用可信 HTTPS 地址")
        peer = ("::1" if parsed.hostname == "::1" else "127.0.0.1") if local else public_address(parsed.hostname, 443)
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


class Site:
    def __init__(self, origin, token, hosts):
        self.origin = urlsplit(origin.rstrip("/"))
        if (self.origin.scheme != "https" and not (self.origin.scheme == "http" and self.origin.hostname in {"127.0.0.1", "localhost", "::1"})) or self.origin.path or self.origin.username or self.origin.password or self.origin.query or self.origin.fragment:
            raise ValueError("DISPATCH_SITE_URL 必须为 HTTPS 站点或本机测试站点")
        self.hosts = set(hosts) | {self.origin.hostname}
        self.client = httpx.Client(base_url=origin, headers={"Authorization": "Bearer " + token}, trust_env=False, timeout=120)

    def action(self, action, **values):
        response = self.client.post(ENDPOINT, json={"action": action, **values},
                                    timeout=8 if action == "renew" else self.client.timeout)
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
        if path.stat().st_size > (120 if kind in ("psd","effect") else 15)*MIB:
            raise Manual("审稿文件超过网站大小限制，请精简图层或效果图后重交")
        with path.open("rb") as handle:
            response = self.client.post(ENDPOINT, data={"kind": kind, **ownership}, files={"file": (path.name, handle, mime)})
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


def retry_renewal(renew):
    # Stay well inside the ten-minute lease. Never replay a claim, upload or paid step.
    for delay in (1, 2, 4, 8, 12, 15, 20, 20, None):
        try:
            renew()
            return
        except httpx.HTTPStatusError as exc:
            if delay is None or exc.response.status_code not in (502, 503, 504):
                raise
        except httpx.TransportError:
            if delay is None:
                raise
        time.sleep(delay)


def run_job(site, job, root):
    ownership = {"jobId": job["jobId"], "lease": job["lease"]}
    label = hashlib.sha256(str(job["jobId"]).encode()).hexdigest()[:16]
    work = Path(tempfile.mkdtemp(prefix=label + "-", dir=root))
    done = threading.Event()
    lost = threading.Event()

    stage = None
    pending = None
    # Only the job thread writes stage updates. Background renewals carry no progress.
    def progress(value):
        nonlocal stage, pending
        stage = pending = value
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
                site.action("renew", **ownership)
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
        site.action("renew", **ownership, **({"stage": pending} if pending else {}))
        pending = None

    def check_lease():
        retry_renewal(renew)

    threading.Thread(target=heartbeat, daemon=True).start()
    try:
        order = job["order"]
        if order.get("deliveryHours") not in (3,9,24):
            raise Manual("订单交期超出网站支持的 3、9、24 小时选项，请检查接单范围")
        check_lease()
        progress("download")
        urls = list(dict.fromkeys(order.get("sourceImageUrls") or [order.get("sourceImageUrl")]))
        if not urls or not all(isinstance(u, str) and u for u in urls) or len(urls) > 10:
            raise Manual("请核对原图数量和链接，最多支持 10 张同款原图")
        sources = [site.fetch(url, work / f"photo-{i}", 35*MIB) for i,url in enumerate(urls)]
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
        if job.get("artistChecks"):
            brief["artistChecks"] = job["artistChecks"]
        brief["revision"] = job.get("revisionNote") or ""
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
        brief_version = job.get("version")
        def updates():
            nonlocal brief_version
            for attempt in range(4):
                try:
                    result = site.action("brief", **ownership, version=brief_version)
                    break
                except httpx.TransportError:
                    if attempt == 3:
                        raise
                    time.sleep(2 ** attempt)
                    check_lease()
            if result["version"] == brief_version:
                return None
            if brief.get('flatStage') and result.get('flatStage'):
                brief['flatStage'] = result['flatStage']
            new_images = []
            for i, image in enumerate(result["attachments"][len(revision_images):], start=len(revision_images)):
                new_images.append(fetch_revision(image, i))
            revision_images.extend(new_images)
            brief_version = result["version"]
            return result["note"], new_images

        options = {}
        make_art = produce
        if os.environ.get("DISPATCH_CODEX_PROJECT"):
            from project_artist import produce as make_art
            sessions = root / ".codex-sessions"
            sessions.mkdir(mode=0o700, exist_ok=True)
            scope = [site.origin.geturl(), os.path.realpath(os.environ["DISPATCH_CODEX_PROJECT"]), str(job["jobId"])]
            session_key = hashlib.sha256(json.dumps(scope).encode()).hexdigest()
            options.update(progress=progress, updates=updates, session_file=sessions / session_key, wait=STOP.wait)
        checks = make_art(work, sources, attachments, template, previous, brief, check_lease, revision_images=revision_images, **options)
        progress("upload")
        keys = {}
        flat = checks.get('flatPreview') is True
        if flat:
            outputs = (("effect","effect.png"),("comparison","comparison.jpg"))
        elif job.get('flatStage') == 'approved':
            if brief.get('flatStage') != 'approved':
                raise Manual('画面确认已失效，请按新要求重新预审')
            keys.update(effectKey=job['flatReferenceKey'],comparisonKey=job['flatComparisonKey'])
            outputs = (("psd","draft.psd"),)
        else:
            outputs = (("effect","effect.png"), ("psd","draft.psd"), ("comparison","comparison.jpg"))
        for kind, name in outputs:
            check_lease()
            keys[kind+"Key"] = site.upload(kind, work / name, ownership)
        if os.environ.get("DISPATCH_CODEX_PROJECT") and not flat:
            project_path = str(Path(os.environ["DISPATCH_CODEX_PROJECT"]).expanduser().resolve())
            origin = site.origin.geturl()
            record = dict(job=job["jobId"], orderNumber=order.get("orderNumber"), owner=origin+"/"+str(order["id"]), site=origin,
                          project=project_path, title=order["title"], material=order.get("customMaterial") or order["material"],
                          hollow=order.get("hollow"), date=str(order["createdAt"])[:10],
                          effectKey=keys["effectKey"], psdKey=keys["psdKey"])
            write_json(work/"project-archive.json",record)
        for point in checks.get("reviewPoints", []):
            filename = point.pop("file", None)
            if filename:
                check_lease()
                try:
                    point["key"] = site.upload("comparison", work / filename, ownership)
                except (httpx.HTTPError, Manual, OSError, ValueError):
                    print(f"{label} 局部图上传失败，保留待核对项", flush=True)
        if flat:
            result = site.action('flat', **ownership, **keys, checks=checks, version=brief_version)
            print(f"{label} 平面稿已提交：{result['status']}",flush=True)
            return
        result = site.action("submit", **ownership, **keys, checks=checks, **({"briefVersion":brief_version} if brief_version is not None else {}))
        message = "有新要求，已转入续作" if result.get("status") == "queued" else "已提交审稿"
        print(f"{label} {message}", flush=True)
    except Exception as exc:
        reason = failure_reason(exc, stage)
        (work / "status.txt").write_text(reason)
        print(f"{label} {reason} {work.name}", flush=True)
        details = {}
        if isinstance(exc, ArtworkQuestion) and not lost.is_set():
            images = []
            for name, path in exc.images:
                try:
                    images.append({"name":name, "key":site.upload("comparison", path, ownership)})
                except (httpx.HTTPError, Manual, OSError, ValueError):
                    print(f"{label} 问题截图上传失败，保留文字反馈", flush=True)
            details["issue"] = {"nextStep":exc.next_step, "images":images}
        if not lost.is_set():
            for attempt in range(3):
                try:
                    site.action("fail", **ownership, reason=reason, **details)
                    break
                except httpx.TransportError:
                    if attempt < 2:
                        time.sleep(5)
                        continue
                except (httpx.HTTPError, ValueError):
                    pass
                print(f"{label} 无法写回失败状态，请核对网络及租约", flush=True)
                break
    finally:
        done.set()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--once", action="store_true", help="最多领取一个任务并在完成后退出")
    parser.add_argument("--doctor", action="store_true", help="核对本机凭据及 Photoshop，不领取订单")
    args = parser.parse_args()
    os.umask(0o077)
    capacity = int(os.environ.get("DISPATCH_CONCURRENCY", "1"))
    if not 1 <= capacity <= MAX_PRODUCTION_SLOTS:
        raise ValueError(f"并发数须为 1 到 {MAX_PRODUCTION_SLOTS}")
    root = Path(os.environ.get("DISPATCH_WORK_DIR", "~/Library/Application Support/ZaomengDispatch/jobs")).expanduser().resolve()
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    token = os.environ.get("DISPATCH_WORKER_TOKEN") or keychain("zaomeng.dispatch.worker")
    site = Site(os.environ["DISPATCH_SITE_URL"], token, filter(None, os.environ.get("DISPATCH_ASSET_HOSTS","").split(",")))
    if os.environ.get("DISPATCH_CODEX_PROJECT"):
        from project_artist import configuration
        project, _ = configuration()
        print(f"制作方式：Codex 项目 · {project.name} · 同时制作 {capacity} 单", flush=True)
    else:
        Models()
    ps = subprocess.run(["/usr/bin/osascript","-e",'tell application id "com.adobe.Photoshop" to get version'],capture_output=True,timeout=30)
    if ps.returncode:
        raise Manual("无法访问 Photoshop，请核对安装及 macOS 自动化授权")
    if args.doctor:
        print("本机制作依赖、凭据及 Photoshop 连接正常")
        return 0
    signal.signal(signal.SIGTERM, lambda *_: STOP.set())
    signal.signal(signal.SIGINT, lambda *_: STOP.set())
    with concurrent.futures.ThreadPoolExecutor(max_workers=capacity) as pool:
        active = set()
        next_archive = 0
        while not STOP.is_set():
            if os.environ.get("DISPATCH_CODEX_PROJECT") and time.monotonic() >= next_archive:
                try:
                    sync_archives(site,root,project)
                except Exception as exc:
                    print(f"项目文件归档待重试：{type(exc).__name__} {getattr(exc,'errno','')}",flush=True)
                next_archive = time.monotonic() + 45
            active = {f for f in active if not f.done()}
            if len(active) < capacity:
                try:
                    job = site.action("claim", slots=capacity, twoStage=bool(os.environ.get('DISPATCH_CODEX_PROJECT'))).get("job")
                    if job:
                        active.add(pool.submit(run_job, site, job, root))
                        if not args.once:
                            continue
                except (httpx.HTTPError, ValueError) as exc:
                    print(f"领取失败 {type(exc).__name__}，请检查站点、令牌或网络", flush=True)
                    if args.once:
                        return 1
            if args.once:
                break
            STOP.wait(20)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
