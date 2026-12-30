"""Local queue journal and separate liveness signal for the Windows desktop worker."""
from contextlib import contextmanager
import hashlib
import json
import os
import re
import threading
import time
import uuid

import httpx

from artwork import Manual
from project_artist import windows_billing_pending


def production_capacity(jobs, maximum):
    # This operator file is outside the package, project and all order sandboxes.
    from windows_service import validate_file
    path = jobs.parent.parent / 'production-capacity.json'
    try:
        try:
            size = path.lstat().st_size
        except FileNotFoundError:
            return 1
        validate_file(path)
        if size <= 256:
            settings = json.loads(path.read_bytes())
            if isinstance(settings, dict) and set(settings) == {'capacity'}:
                value = settings['capacity']
                if type(value) is int and 1 <= value <= maximum <= 20:
                    return value
    except (OSError, RuntimeError, ValueError):
        pass
    return 0


def _journal(path):
    from windows_service import validate_file
    validate_file(path)
    if path.stat().st_size > 16384:
        raise ValueError('核账记录过大')
    return path.read_bytes()


def _failure_evidence(root, label, failed_work=None):
    from image_channels import ALIASES
    if not re.fullmatch('[a-f0-9]{16}', label):
        raise ValueError('任务标记异常')
    claim = _journal(root / f'claim-review-{label}.json')
    billing = _journal(root / f'billing-review-{label}.json')
    intent, record = json.loads(claim), json.loads(billing)
    if (not isinstance(intent, dict) or type(intent.get('at')) is not int or
            not isinstance(record, dict) or type(record.get('at')) is not int or
            not re.fullmatch(label + r'-[a-z0-9_]{8}', record['work']) or
            not re.fullmatch('[a-f0-9]{64}', record['request'])):
        raise ValueError('领取或计费记录不完整')
    guard = _journal(root / f"production-generation-{record['request']}.json")
    work = root / record['work']
    if ((failed_work is not None and failed_work != work) or guard != billing or
            os.path.lexists(work / f"paid-{record['request']}.json")):
        raise ValueError('生图账证不符')
    pending, = work.glob('pending-*.txt')
    if not re.fullmatch(r'pending-[a-f0-9]{64}\.txt', pending.name):
        raise ValueError('待核回执名称异常')
    raw = _journal(pending)
    receipt = json.loads(raw)
    status, code = receipt['httpStatus'], receipt['errorCode']
    aliases = ALIASES.get(record['model'])
    if aliases is None:
        from runninghub_images import TOOLS
        aliases = (record['model'],) if record['model'] in TOOLS else ()
    if ('taskId' in receipt or 'task_id' in receipt or receipt['model'] not in aliases or type(status) is not int):
        raise ValueError('生图回执异常')
    digest = hashlib.sha256(b'\0'.join((label.encode(), claim, billing, pending.name.encode(), raw))).hexdigest()
    if status in (200, 400, 403, 422, 451) and (
            code in ('copyright', 'content-policy') or (status == 451 and code in ('restricted', 'http-error'))):
        return {'failedReceiptSha256': digest}
    # A synchronous HTTP 400 is not a refusal or proof of zero cost.
    from image_channels import IMAGE_MODEL, _receipt_id
    if (record['model'] == IMAGE_MODEL and status == 400 and code == 'http-error' and
            set(receipt) == {'model', 'requestedModel', 'httpStatus', 'requestId', 'errorCode'} and
            receipt['requestedModel'] == receipt['model'] and _receipt_id(receipt['requestId']) and
            not os.path.lexists(pending.with_suffix('.response.json')) and
            not any(work.glob('paid-*.json')) and not any(work.glob('generated-*.png'))):
        return {'heldHttp400Sha256': digest, 'requestId': receipt['requestId']}
    raise ValueError('不能确认单笔失败记录')


def _write_isolation(root, label, evidence):
    with (root / f'isolated-review-{label}.json').open('x', encoding='ascii') as out:
        json.dump(evidence, out)
        out.flush()
        os.fsync(out.fileno())
    print(f'{label} 网站已确认报停，本单待核账，其他订单继续', flush=True)


def isolate_refusal(root, label, failed_work):
    evidence = _failure_evidence(root, label, failed_work)
    if 'failedReceiptSha256' not in evidence:
        raise ValueError('不能确认为单笔拒绝')
    _write_isolation(root, label, evidence)


def _isolate_settled_failure(root, label, work, job):
    evidence = _failure_evidence(root, label, work)
    if 'heldHttp400Sha256' in evidence:
        # Only the current lease's confirmed fail callback can take this path.
        report = json.loads(_journal(work / 'artist-report.json'))
        usage = report['usage']
        if (type(job.get('attempt')) is not int or job['attempt'] != 1 or
                type(job.get('version')) is not int or job['version'] != 1 or
                job.get('singleReview') is not True or job.get('flatStage') != 'preview' or
                not report['orderNumber'] or report['orderNumber'] != job['order']['orderNumber'] or
                report['status'] != 'localFailure' or type(usage['unknownImages']) is not int or
                usage['unknownImages'] != 1 or any(usage.get(k) for k in (
                    'googleImages','gptImages','reusedImages','imageCostMicros','fluxImages','otherRhImages','imageTokens')) or
                any(os.path.lexists(work/name) for name in ('effect.png','draft.psd','comparison.jpg'))):
            raise ValueError('无法匹配首次失败租约与待核账证')
    _write_isolation(root, label, evidence)


def isolate_failed_http400(root, failed_work, site, request_id):
    """Offline operator action after matching the site row and provider request. Never called by claim/make."""
    label = failed_work.name.partition('-')[0]
    if (failed_work.parent != root or root.name != 'jobs' or root.parent.name != 'production' or
            not (root / 'stop').is_file() or
            site != dict(label=label, status='failed', attempt=1, stage='model',
                         leaseCleared=True, noAssets=True, unknownImages=1) or
            site['leaseCleared'] is not True or site['noAssets'] is not True or
            type(site['attempt']) is not int or type(site['unknownImages']) is not int):
        raise ValueError('网站失败记录不符')
    evidence = _failure_evidence(root, label, failed_work)
    if 'heldHttp400Sha256' not in evidence or evidence['requestId'] != request_id:
        raise ValueError('待核请求号不符')
    _write_isolation(root, label, evidence)


def _isolation_kind(root, label):
    try:
        expected = _failure_evidence(root, label)
        if _journal(root / f'isolated-review-{label}.json') == json.dumps(expected).encode():
            return 'refusal' if 'failedReceiptSha256' in expected else 'billing'
    except (OSError, RuntimeError, ValueError, KeyError, TypeError, RecursionError):
        pass
    return None


def _isolated(root, label):
    return _isolation_kind(root, label) == 'refusal'


def _source_hash(path):
    from windows_service import validate_file
    validate_file(path)
    digest = hashlib.sha256()
    with path.open('rb') as source:
        for chunk in iter(lambda: source.read(1024*1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def _local_binding(root, label):
    # This is deliberately narrower than localRetry: one failed first attempt,
    # a single photograph, a standard template and no prior deliverable.
    kind = _isolation_kind(root,label)
    if not kind:
        raise ValueError('原始待核记录不符')
    evidence = json.loads(_journal(root/f'isolated-review-{label}.json'))
    work = root/json.loads(_journal(root/f'billing-review-{label}.json'))['work']
    if kind == 'refusal':
        from image_channels import _receipt_id
        pending, = work.glob('pending-*.txt')
        receipt = json.loads(_journal(pending))
        if receipt['httpStatus'] != 451 or not _receipt_id(receipt.get('requestId')):
            raise ValueError('缺少明确的单笔 451 请求号')
        evidence['requestId'] = receipt['requestId']
    report = json.loads(_journal(work/'artist-report.json'))
    order = json.loads(_journal(work/'design/order.json'))
    brief, usage = order['brief'], report['usage']
    if (report['status'] != 'localFailure' or not report['orderNumber'] or report['orderNumber'] != brief['orderNumber']
            or brief['singleReview'] is not True or brief['flatStage'] != 'preview' or brief['customTemplate'] is not False
            or brief['revision'] != '' or type(usage['unknownImages']) is not int or usage['unknownImages'] != 1
            or any(usage[k] != 0 for k in ('googleImages','gptImages','reusedImages','imageCostMicros'))
            or usage.get('fluxImages') or usage.get('otherRhImages')
            or order['inputs'] != dict(photo=['photo-0.png'],attachment=[],annotation=[],template='template.psd')
            or any(os.path.lexists(work/name) for name in ('effect.png','draft.psd','comparison.jpg'))):
        raise ValueError('原单不符合免生图续作条件')
    return dict(evidence, label=label, orderNumber=report['orderNumber'], photo=_source_hash(work/'photo-0'),
                template=_source_hash(work/'template'), orderHash=_source_hash(work/'design/order.json'))


def authorize_local_http400(root, site, request_id, until):
    """Offline operator only, after checking the failed site row and original request."""
    if _isolation_kind(root,site['label']) != 'billing':
        raise ValueError('非普通 400 待核记录')
    authorize_local_retry(root, site, request_id, until)


def authorize_local_retry(root, site, request_id, until):
    # Reuse the existing on-disk permit format and one-shot guard for both kinds.
    label = site['label']
    if (root.name != 'jobs' or root.parent.name != 'production' or not (root/'stop').is_file()
            or not re.fullmatch('[a-f0-9]{16}',label) or type(until) is not int or not 0 < until-time.time() <= 3600
            or os.path.lexists(root/f'local-400-used-{label}.json')):
        raise ValueError('授权环境或时限不符')
    binding = _local_binding(root,label)
    if (site != dict(label=label,orderNumber=binding['orderNumber'],status='failed',version=2,attempt=1,
                     stage='model',leaseCleared=True,noAssets=True,unknownImages=1)
            or site['leaseCleared'] is not True or site['noAssets'] is not True
            or any(type(site[k]) is not int for k in ('version','attempt','unknownImages'))
            or binding['requestId'] != request_id):
        raise ValueError('网站版本或原请求不符')
    with (root.parent.parent/f'local-400-{label}.json').open('x',encoding='ascii') as out:
        json.dump(dict(binding,until=until),out)
        out.flush()
        os.fsync(out.fileno())


def _reply_binding(root, label, work_name, reply):
    # A question is not a reusable lease. Bind the operator's exact answer to
    # the already consumed local attempt, without touching the provider hold.
    if (not re.fullmatch(label+r'-[a-z0-9_]{8}',work_name) or (reply is not None and (
            not isinstance(reply,str) or not reply.strip() or reply != reply.strip() or len(reply)>1000))):
        raise ValueError('本地续作答复或目录不符')
    binding = _local_binding(root,label)
    used = _journal(root/f'local-400-used-{label}.json')
    receipt = json.loads(used)
    if not re.fullmatch('[a-f0-9]{64}',receipt.pop('leaseHash')) or receipt != json.loads(
            _journal(root.parent.parent/f'local-400-{label}.json')) or type(receipt.pop('until')) is not int or receipt != binding:
        raise ValueError('原本地领取记录不符')
    work = root/work_name
    raw = _journal(work/'artist-report.json')
    report = json.loads(raw)
    usage = report['usage']
    if (report['status'] != 'localQuestion' or report['orderNumber'] != binding['orderNumber']
            or usage['unknownImages'] != 0 or any(usage.get(k) for k in ('googleImages','gptImages','fluxImages',
                'otherRhImages','imageCostMicros','unpricedImages','imageTokens','reusedImages'))
            or any(work.glob('pending-*')) or any(work.glob('paid-*')) or any(work.glob('generated-*'))
            or _source_hash(work/'photo-0') != binding['photo'] or _source_hash(work/'template') != binding['template']):
        raise ValueError('原本地提问或计费记录不符')
    return dict(binding,workName=work_name,**({'reply':reply} if reply is not None else {'unchanged':True}),
                priorClaim=hashlib.sha256(used).hexdigest(),
                priorReport=hashlib.sha256(raw).hexdigest(),question=_journal(work/'status.txt').decode('utf8').strip())


def authorize_local_reply(root, site, work_name, reply, until):
    if reply is None:
        raise ValueError('缺少答复')
    _authorize_followup(root, site, work_name, reply, until)


def authorize_local_recheck(root, site, work_name, until):
    """Operator-approved blind retry after a question, never an implied buyer answer."""
    _authorize_followup(root, site, work_name, None, until)


def _authorize_followup(root, site, work_name, reply, until):
    label = site['label']
    if (root.name != 'jobs' or root.parent.name != 'production' or not (root/'stop').is_file()
            or not re.fullmatch('[a-f0-9]{16}',label) or type(until) is not int or not 0 < until-time.time() <= 3600
            or os.path.lexists(root/f'local-400-reply-used-{label}.json')
            or os.path.lexists(root/f'claim-review-local-{label}.json')
            or os.path.lexists(root/f'claim-review-local-bound-{label}.json')):
        raise ValueError('授权环境或时限不符')
    binding = _reply_binding(root,label,work_name,reply)
    if (not binding['question'] or site != dict(label=label,orderNumber=binding['orderNumber'],status='failed',
            version=5,attempt=2,stage='codex',leaseCleared=True,noAssets=True,unknownImages=0,question=binding['question'])
            or site['leaseCleared'] is not True or site['noAssets'] is not True
            or any(type(site[k]) is not int for k in ('version','attempt','unknownImages'))):
        raise ValueError('网站提问或本地记录不符')
    with (root.parent.parent/f'local-400-reply-{label}.json').open('x',encoding='ascii') as out:
        json.dump(dict(binding,until=until),out)
        out.flush()
        os.fsync(out.fileno())


def _permit(root,label,job,*,consume=False):
    followup = job.get('attempt') == 3
    prefix = 'local-400-reply' if followup else 'local-400'
    used = root/f'{prefix}-used-{label}.json'
    try:
        if (type(job.get('attempt')) is not int or job['attempt'] not in (2,3) or type(job.get('version')) is not int
                or job['version'] != (7 if followup else 4) or job.get('singleReview') is not True or job.get('flatStage') != 'preview'
                or any(job.get(k) for k in ('revisionMode','revisionAttachments','templateChanged',
                                             'previousPsdUrl','previousEffectUrl','flatReferenceUrl','flatSha256'))):
            return None
        if consume and os.path.lexists(used):
            return None
        path = root.parent.parent/f'{prefix}-{label}.json'
        permit = json.loads(_journal(path if consume else used))
        until = permit.pop('until')
        lease = hashlib.sha256(job['lease'].encode()).hexdigest()
        if (type(until) is not int or (consume and not 0 < until-time.time() <= 3600)
                or (not consume and permit.pop('leaseHash') != lease)
                or permit['orderNumber'] != job['order']['orderNumber']):
            return None
        if followup:
            reply = permit.get('reply')
            if (job.get('revisionNote','') != (reply or '') or job.get('roundRevisionNote') not in (None,'',reply)
                    or permit != _reply_binding(root,label,permit['workName'],reply)):
                return None
        elif job.get('revisionNote') or job.get('roundRevisionNote') or permit != _local_binding(root,label):
            return None
    except (OSError,RuntimeError,KeyError,TypeError,ValueError,AttributeError,RecursionError):
        return None
    if consume:
        with used.open('x',encoding='ascii') as out:
            json.dump(dict(permit,until=until,leaseHash=lease),out)
            out.flush()
            os.fsync(out.fileno())
    return permit


def verify_local_inputs(root, label, binding, sources, template, brief):
    record = json.loads(_journal(root/f'billing-review-{label}.json'))
    old = json.loads(_journal(root/record['work']/'design/order.json'))['brief']
    if 'reply' in binding:
        old['revision'] = binding['reply']
        if 'roundRevisionNote' in brief:
            old['roundRevisionNote'] = binding['reply']
    if (len(sources) != 1 or not template or _source_hash(sources[0]) != binding['photo']
            or _source_hash(template) != binding['template'] or dict(old,artistChecks=None) != dict(brief,artistChecks=None)):
        raise Manual('本地续作原照、模板或要求变化，已停止，未发起生图')


def interrupted(root, *, production=False):
    try:
        with os.scandir(root) as files:
            labels = set()
            for entry in files:
                if not entry.name.lower().startswith(('claim-review-', 'billing-review-', 'isolated-review-')):
                    continue
                match = re.fullmatch(r'(?:claim|billing|isolated)-review-([a-f0-9]{16})\.json', entry.name)
                if not production or not match:
                    return True
                labels.add(match[1])
    except OSError:
        return True
    return any(not _isolation_kind(root, label) for label in labels)


def require_clear(root, *, production=False):
    if interrupted(root, production=production):
        raise Manual('上次领取或费用待核对，未继续接单')


class Station:
    def __init__(self, site, root, capacity, stop):
        self.site, self.root, self.capacity, self.stop = site, root, capacity, stop
        self.lock = threading.Lock()
        self.changed = threading.Event()
        self.closed = threading.Event()
        self.active = 0
        self.claiming = False
        self.state = 'starting'
        self.hold = False
        self.last_ack = None
        self.production = os.environ.get('DISPATCH_PRODUCTION_STATION') == '1'
        self.last_limit = None

    def limit(self):
        if not self.production:
            return self.capacity
        value = production_capacity(self.root, self.capacity)
        if self.last_limit != value:
            print(f'正式画师并发：{value} 单' if value else '正式画师并发配置无效，暂停新领取', flush=True)
            self.last_limit = value
        return value

    def stopping(self):
        if (self.root / 'stop').exists():
            self.stop.set()
        return self.stop.is_set()

    def report(self, state):
        with self.lock:
            if self.state != state:
                self.state = state
                self.changed.set()

    def snapshot(self):
        with self.lock:
            state = self.state
            limit = self.limit()
            if self.hold:
                state = 'review'
            elif self.stopping():
                state = 'draining' if self.active or self.claiming else 'stopped'
            elif not limit:
                state = 'check'
            elif self.active and state == 'ready':
                state = 'busy'
            # A reduction drains existing jobs without cancelling them or reporting an impossible load.
            return dict(platform='windows', state=state, active=self.active, capacity=max(1, limit, self.active))

    def pulse(self):
        data = self.snapshot()
        try:
            reply = self.heartbeat(data)
            if not isinstance(reply, dict) or reply.get('success') is not True:
                raise ValueError('心跳未确认')
            self.last_ack = time.monotonic()
        except (httpx.HTTPError, ValueError):
            self.last_ack = None
            print('画师心跳未确认，暂停新领取，等待网站恢复', flush=True)

    def heartbeat(self, data):
        return self.site.action('station', **data)

    def online(self):
        ack = self.last_ack
        return not self.closed.is_set() and ack is not None and time.monotonic() - ack < 60

    def monitor(self):
        while not self.closed.is_set():
            self.changed.wait(20)
            self.changed.clear()
            if not self.closed.is_set():
                try:
                    self.pulse()
                except Exception as exc:
                    self.last_ack = None
                    print('画师状态检查异常，等待重查：' + type(exc).__name__, flush=True)

    @contextmanager
    def running(self):
        self.hold = interrupted(self.root, production=self.production)
        self.pulse()
        thread = threading.Thread(target=self.monitor, name='station-heartbeat')
        thread.start()
        try:
            yield
        except BaseException:
            self.report('check')
            raise
        else:
            self.stop.set()
        finally:
            self.closed.set()
            self.changed.set()
            thread.join()
            self.hold = self.hold or interrupted(self.root, production=self.production)
            self.pulse()

    def claim(self, **options):
        # Until the response is journaled, a stop must not advertise a clean handoff.
        with self.lock:
            limit = self.limit()
            if self.claiming or self.active >= limit or self.hold or self.stopping() or not self.online():
                return None, None
            if self.production:
                options['slots'] = limit
            self.claiming = True
        try:
            return self._claim(options)
        finally:
            with self.lock:
                self.claiming = False
                if self.stop.is_set():
                    self.changed.set()

    def request_job(self, options):
        result = self.site.action('claim', station='windows', **options)
        if not isinstance(result, dict) or set(result) != {'job'}:
            raise ValueError('领取回执缺失')
        return result['job']

    def _claim(self, options):
        # Persist intent before the request: a lost response could already own a lease.
        marker = self.root / ('claim-review-' + uuid.uuid4().hex + '.json')
        with marker.open('x', encoding='ascii') as handle:
            json.dump({'at': int(time.time())}, handle)
            handle.flush()
            os.fsync(handle.fileno())
        try:
            if self.hold or self.stopping() or not self.online():
                marker.unlink()
                return None, None
            job = self.request_job(options)
            if job is None:
                marker.unlink()
                self.report('ready')
                return None, None
            if (not isinstance(job, dict) or not isinstance(job.get('jobId'), str) or not job['jobId'] or
                    not isinstance(job.get('lease'), str) or not 16 <= len(job['lease']) <= 256):
                raise ValueError('领取回执异常')
            label = hashlib.sha256(job['jobId'].encode()).hexdigest()[:16]
            named = self.root / ('claim-review-' + label + '.json')
            if self.production and os.path.lexists(self.root / f'isolated-review-{label}.json'):
                from image_channels import production_option
                from worker import stop_before_production
                kind = _isolation_kind(self.root, label)
                if not kind:
                    raise ValueError('隔离记录与原账证不符')
                # Keep the original claim and money guard immutable. A second, unacknowledged
                # lease must still block restart even when the first one was isolated.
                unbound = self.root / f'claim-review-local-{label}.json'
                bound = self.root / f'claim-review-local-bound-{label}.json'
                if os.path.lexists(unbound) or os.path.lexists(bound):
                    raise ValueError('本单已有未确认的本地续作')
                if _permit(self.root,label,job,consume=True):
                    named = bound
                elif kind == 'refusal' and production_option('localRetry'):
                    named = unbound
                else:
                    reason = '上次生图被拒' if kind == 'refusal' else '上次生图返回 HTTP 400'
                    if stop_before_production(self.site, job, f'本单{reason}，费用待核，未重复生图。请核对原回执和账单'):
                        marker.unlink()
                        self.report('ready')
                    else:
                        self.hold = True
                        self.changed.set()
                    return None, None
            elif named.exists() or windows_billing_pending(self.root, job['jobId']):
                raise ValueError('已有待核对的制作记录')
            marker.rename(named)
        except (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout):
            marker.unlink()  # No HTTP request was sent.
            self.report('network')
            raise
        except Exception:
            self.hold = True
            self.changed.set()
            raise
        with self.lock:
            self.active += 1
            self.state = 'ready'
            self.changed.set()
        return job, named

    def make(self, produce, job, marker):
        settled = threading.Event()
        failed = []
        clear = False
        try:
            callbacks = {'on_failed_lease': failed.append} if self.production else {}
            local_only = self.production and marker.name.startswith('claim-review-local-')
            if local_only:
                label = hashlib.sha256(job['jobId'].encode()).hexdigest()[:16]
                bound = marker.name == f'claim-review-local-bound-{label}.json'
                binding = _permit(self.root,label,job) if bound else None
                if not binding and (marker.name != f'claim-review-local-{label}.json' or not _isolated(self.root,label)):
                    raise Manual('本地续作凭据与原账证不符')
                callbacks['local_only'] = True
                if binding:
                    callbacks['local_binding'] = binding
            ok = produce(self.site, job, self.root, on_settled=settled.set, **callbacks)
            if local_only:
                confirmed = settled.is_set() if binding else ok is True or settled.is_set()
                if confirmed and (_permit(self.root,label,job) == binding if binding else _isolated(self.root,label)):
                    marker.unlink()
                    clear = True
            elif (ok is True or settled.is_set()) and not windows_billing_pending(self.root, job['jobId']):
                marker.unlink()
                clear = True
            elif self.production and ok is False and settled.is_set() and len(failed) == 1:
                label = hashlib.sha256(job['jobId'].encode()).hexdigest()[:16]
                try:
                    _isolate_settled_failure(self.root, label, failed[0], job)
                    clear = True
                except (OSError, RuntimeError, ValueError, KeyError, TypeError):
                    print(f'{label} 未确认单笔失败或账证不完整，暂停新领取', flush=True)
            return ok
        finally:
            with self.lock:
                self.active -= 1
                if not clear:
                    self.hold = True
                self.changed.set()
