"""Bounded, reboot-aware acceptance using the ordinary Windows claim and lease journal."""
from collections import Counter
import hashlib
import json
import os
import re
import time
from uuid import UUID

from PIL import Image

from artwork import IMAGE_MODEL, Manual
from image_channels import ALIASES, google_aspect_ratio
from project_artist import windows_billing_pending
from windows_service import SITES, validate_file
from windows_station import Station, require_clear


MODE = 'resident_test'
FIRST, SECOND = 'resident-1.json', 'resident-2.json'
SPEND = 'resident-generation.json'
CHECKS_LIMIT = 32000


def check_config(origin, jobs, program):
    base = jobs.parent
    if (origin != SITES[MODE] or base.name != MODE or jobs.name != 'jobs' or
            program != base / 'worker/worker.py' or os.environ.get('DISPATCH_RESIDENT_TEST') != '1' or
            os.environ.get('DISPATCH_IMAGE_CHANNELS') != 'primary' or
            os.environ.get('DISPATCH_CONCURRENCY') != '1' or 'DISPATCH_WORKER_TOKEN' in os.environ or
            os.environ.get('DISPATCH_WORK_DIR') != str(jobs) or
            os.environ.get('DISPATCH_CODEX_PROJECT') != str(base / 'project')):
        raise Manual('常驻开发验收必须使用独立安装、专用凭据和单槽隔离站')


def boot_id():
    import win32com.client
    wmi = win32com.client.GetObject(r'winmgmts:root\cimv2')
    system, = wmi.ExecQuery('SELECT LastBootUpTime FROM Win32_OperatingSystem')
    stamp = system.LastBootUpTime
    if not isinstance(stamp, str) or not re.fullmatch(r'\d{14}\.\d{6}[+-]\d{3}', stamp):
        raise RuntimeError('未确认 Windows 本次启动时间')
    return stamp


def save(path, data):
    with path.open('x', encoding='ascii') as out:
        json.dump(data, out)
        out.flush()
        os.fsync(out.fileno())


def read(path):
    validate_file(path)
    data = json.loads(path.read_bytes())
    if not isinstance(data, dict):
        raise ValueError('验收记录不完整，未继续接单')
    return data


def reconciled(jobs, *, active=False):
    """A confirmed paid/no-image failure is evidence, not a reusable image or a fresh order."""
    folder = jobs / 'reconciled'
    if not os.path.lexists(folder):
        return None
    history = folder / 'previous'
    if history.resolve(strict=True) != history or not history.is_dir():
        raise ValueError('原始验收记录目录异常')
    approval = read(folder / 'approval.json')
    fields = {'jobId','orderId','orderNumber','adminId','providerRequestId','failedRequestSha256',
              'paidUsd','failedVersion','mode','until'}
    if (set(approval) != fields or approval['mode'] != 'paid_no_image' or approval['failedVersion'] != 2 or
            type(approval['paidUsd']) not in (int,float) or not 0 < approval['paidUsd'] < 10**12 or
            type(approval['until']) is not int or not isinstance(approval['orderNumber'], str) or
            not approval['orderNumber'].startswith('DP') or not isinstance(approval['failedRequestSha256'], str) or
            not re.fullmatch('[a-f0-9]{64}', approval['failedRequestSha256'])):
        raise ValueError('验收续作核账凭据不完整')
    for value in (approval['jobId'], approval['orderId'], approval['orderNumber'][2:],
                  approval['adminId'], approval['providerRequestId']):
        if not isinstance(value, str) or str(UUID(value)) != value:
            raise ValueError('验收续作标识异常')
    if active and not 0 < approval['until'] - int(time.time()*1000) <= 86400000:
        raise ValueError('验收续作不在授权时间内')
    prefix = hashlib.sha256(approval['jobId'].encode()).hexdigest()[:16]
    spend = read(history / SPEND)
    if (spend.get('request') != approval['failedRequestSha256'] or spend.get('model') != IMAGE_MODEL or
            not re.fullmatch(prefix + '-[a-zA-Z0-9_-]+', spend.get('work') or '') or
            read(history / f'billing-review-{prefix}.json') != spend or
            not read(history / f'claim-review-{prefix}.json').get('at')):
        raise ValueError('核账凭据与原领取或计费记录不一致')
    expected = {SPEND, f'claim-review-{prefix}.json',f'billing-review-{prefix}.json',spend['work']}
    if {p.name for p in history.iterdir() if p.name not in ('.queue.lock','.codex-sessions','stop')} != expected:
        raise ValueError('还有未核对的领取或付费记录')
    work = history / spend['work']
    if work.resolve(strict=True) != work:
        raise ValueError('原任务目录异常')
    pending = [p for p in work.iterdir() if p.name.lower().startswith(('pending-','paid-','rh-task-','generated-'))]
    if len(pending) != 1 or not re.fullmatch(r'pending-[a-f0-9]{64}\.txt',pending[0].name):
        raise ValueError('原任务存在其他回执或可恢复的回包，请先核对')
    provider = read(pending[0])
    if (provider.get('requestId') != approval['providerRequestId'] or provider.get('httpStatus') != 200 or
            provider.get('model') not in ALIASES[IMAGE_MODEL] or not provider.get('usage')):
        raise ValueError('核账凭据与上游回执不一致')
    return approval


def matches_recovery(approval, job_id, order):
    return (approval['jobId'] == job_id and approval['orderId'] == order.get('id') and
            approval['orderNumber'] == order.get('orderNumber'))


def recovery_for_payment(jobs, prefix):
    lease = jobs / 'recovery-lease.json'
    recovery = reconciled(jobs, active=True)
    if recovery is None:
        if os.path.lexists(lease):
            raise ValueError('续作核账凭据缺失')
        return None
    if read(lease) != recovery or hashlib.sha256(recovery['jobId'].encode()).hexdigest()[:16] != prefix:
        raise ValueError('付费操作与原单续作凭据不一致')
    return recovery


def billing_files(jobs):
    if windows_billing_pending(jobs):
        raise ValueError('首单生图费用或回执待核对')
    reservations, receipts = [], set()
    for entry in jobs.iterdir():
        if entry.name.lower().startswith('resident-generation'):
            reservations.append(entry)
        elif entry.name.lower().startswith(('pending-', 'rh-task-', 'paid-')):
            raise ValueError('发现孤立的生图记录，请核对')
        elif entry.is_dir():
            if entry.resolve(strict=True) != entry:
                raise ValueError('验收工作目录异常')
            for child in entry.iterdir():
                if child.name.lower().startswith(('pending-', 'rh-task-')):
                    raise ValueError('有未核对的生图记录，未继续验收')
                if child.name.lower().startswith('paid-'):
                    receipts.add(child)
    return sorted(reservations, key=lambda path: (path.name != SPEND, path.name)), receipts


def generation_signature(model, requested, actual):
    if (model not in (IMAGE_MODEL, 'nano-banana-3') or not isinstance(requested, str) or
            not re.fullmatch('[1-9][0-9]{0,4}x[1-9][0-9]{0,4}', requested) or
            not isinstance(actual, list) or len(actual) != 1 or not isinstance(actual[0], list) or
            len(actual[0]) != 2 or not all(type(n) is int and n > 0 for n in actual[0])):
        raise ValueError('生图型号或尺寸回执异常')
    if model == 'nano-banana-3':
        requested = google_aspect_ratio(model, requested)
    return model, requested, tuple(actual[0])


def generation_receipts(jobs, prefix):
    jobs = jobs.resolve(strict=True)
    if not re.fullmatch('[a-f0-9]{16}', prefix):
        raise ValueError('无法确认首单工作目录')
    entries, receipts = billing_files(jobs)
    verified, images, identifiers = {}, set(), set()
    recovery = reconciled(jobs)
    if recovery:
        identifiers.add(recovery['providerRequestId'])
    for index, path in enumerate(entries):
        record = read(path)
        key, folder, model = record.get('request'), record.get('work'), record.get('model')
        if (not isinstance(key, str) or not re.fullmatch('[a-f0-9]{64}', key) or key in verified or
                (recovery and key == recovery['failedRequestSha256']) or
                path.name != (f'resident-generation-{key}.json' if index else SPEND) or
                not isinstance(folder, str) or not re.fullmatch(prefix + '-[a-zA-Z0-9_-]+', folder) or
                type(record.get('at')) is not int or record['at'] <= 0):
            raise ValueError('首单生图记录缺失、重复或跨单')
        work = jobs / folder
        receipt = work / f'paid-{key}.json'
        if receipt not in receipts:
            raise ValueError('首单缺少对应的付费回执')
        receipts.remove(receipt)
        paid = read(receipt)
        signature = generation_signature(model, paid.get('requestedSize'), paid.get('actualSizes'))
        step, provider = paid.get('step'), paid.get('provider')
        if (type(step) is not int or step < 1 or paid.get('files') != [f'generated-{step}.png'] or
                paid.get('channel') != ('yanzu-gpt' if model == IMAGE_MODEL else 'yanzu-google') or
                paid.get('model') not in ALIASES[model] or not isinstance(provider, dict) or
                provider.get('model') != paid['model'] or provider.get('httpStatus') != 200):
            raise ValueError('首单付费通道或回图记录不符')
        if 'requestId' in provider:
            identifier = provider['requestId']
            if not isinstance(identifier, str) or not identifier or identifier in identifiers:
                raise ValueError('上游生图请求回执无效或重复')
            identifiers.add(identifier)
        image = work / paid['files'][0]
        validate_file(image)
        if image in images or hashlib.sha256(image.read_bytes()).hexdigest() != paid.get('sha256'):
            raise ValueError('首单生图回执与文件不符，未继续验收')
        with Image.open(image, formats=('PNG',)) as result:
            if result.size != signature[2]:
                raise ValueError('首单回图尺寸与文件不符')
        images.add(image)
        verified[key] = (signature, paid['sha256'])
    if receipts:
        raise ValueError('发现未登记的付费回执，未继续验收')
    return verified


def verify_generations(jobs, prefix):
    try:
        return list(generation_receipts(jobs, prefix))
    except RuntimeError as error:
        raise ValueError('首单回执不是独立的本地文件') from error


def verified_for_job(jobs, job_id):
    records = generation_receipts(jobs, hashlib.sha256(job_id.encode()).hexdigest()[:16])
    if not records:
        raise FileNotFoundError('首单至少需要一笔已核实的生图回执')
    return records


def verify_generation(jobs, job_id):
    return next(iter(verified_for_job(jobs, job_id)))


def prior(jobs):
    if os.path.lexists(jobs / SECOND):
        raise RuntimeError('两笔常驻开发验收已完成，未重复启动')
    if not os.path.lexists(jobs / FIRST):
        if any(billing_files(jobs)) or os.path.lexists(jobs / 'recovery-lease.json'):
            raise RuntimeError('已存在生图记录但首单未确认送审，停领待核对')
        return None
    receipt = read(jobs / FIRST)
    recovery = reconciled(jobs)
    if receipt.get('reconciled') != recovery or (recovery and read(jobs / 'recovery-lease.json') != recovery):
        raise RuntimeError('续作送审记录与核账凭据不一致')
    if not all(isinstance(receipt.get(k), str) and receipt[k] for k in
               ('jobId', 'orderId', 'orderNumber', 'boot', 'generation', 'psdKey', 'effectKey', 'comparisonKey')):
        raise RuntimeError('首单回执不符，停领待核对')
    keys = list(verified_for_job(jobs, receipt['jobId']))
    if receipt['generation'] != keys[0] or receipt.get('generations', [receipt['generation']]) != keys:
        raise RuntimeError('首单回执不符，停领待核对')
    return receipt


def paired(response):
    if not isinstance(response, dict) or response.get('success') is not True or response.get('residentTest') is not True:
        raise ValueError('未确认隔离开发站身份，暂停接单')
    return response


def check_connection(site, jobs):
    require_clear(jobs)
    if not prior(jobs):
        reconciled(jobs, active=True)
    boot_id()
    paired(site.action('station', platform='windows', state='starting', active=0, capacity=1))


def submission_checks(checks, paid):
    def compact(data):
        return json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False)

    def fits(data):
        # The worker API measures JSON.stringify(...).length in UTF-16 code units.
        return len(compact(data).encode('utf-16-le')) <= 2 * CHECKS_LIMIT

    if fits(checks):
        return checks
    details = checks['generation']
    summary = dict(total=len(details), paid=paid, reused=len(details) - paid,
                   byModel=dict(Counter(item['model'] for item in details)),
                   sha256=hashlib.sha256(compact(details).encode('utf-8')).hexdigest())
    reduced = dict(checks, generation=summary)
    if not fits(reduced):
        raise Manual('汇总后自检记录仍超过网站上限，请核对本机记录，未提交')
    return reduced


class Submission:
    def __init__(self, site, job, jobs, boot, first):
        self.site, self.job, self.jobs = site, job, jobs
        self.boot, self.first, self.receipt = boot, first, None

    def __getattr__(self, name):
        return getattr(self.site, name)

    def action(self, action, **values):
        if action not in ('flat', 'submit'):
            return self.site.action(action, **values)
        job_id, order = self.job['jobId'], self.job['order']
        image_only = order['imageOnly']
        if ((action == 'flat') != image_only or values.get('jobId') != job_id or self.receipt or
                not values.get('effectKey') or not values.get('comparisonKey') or
                (not image_only and not values.get('psdKey')) or windows_billing_pending(self.jobs)):
            raise Manual('验收稿件、费用或提交阶段不符，请核对')
        receipt = dict(jobId=job_id, orderId=order['id'], orderNumber=order['orderNumber'], boot=self.boot,
                       effectKey=values['effectKey'], comparisonKey=values['comparisonKey'], psdKey=values.get('psdKey'))
        checks = values.get('checks')
        generations = checks.get('generation') if isinstance(checks, dict) else None
        if self.first:
            recovery = reconciled(self.jobs)
            if recovery:
                if not matches_recovery(recovery,job_id,order):
                    raise Manual('送审记录与原始订单不一致')
                receipt['reconciled'] = recovery
            records = verified_for_job(self.jobs, job_id)
            if not isinstance(generations, list):
                raise Manual('缺少首单生图自检记录')
            reported = set()
            for item in generations:
                if not isinstance(item, dict) or item.get('mode') != 'single' or type(item.get('reused')) is not bool:
                    raise Manual('首单生图自检记录不符')
                signature = generation_signature(item.get('model'), item.get('requested'), item.get('actual'))
                key = item.get('requestSha256')
                if not isinstance(key, str) or records.get(key) != (signature, item.get('imageSha256')):
                    raise Manual('首单生图请求、回图与付费记录不符')
                if not item['reused']:
                    if key in reported:
                        raise Manual('首单付费请求重复登记')
                    reported.add(key)
                elif key not in reported:
                    raise Manual('首单复用回图无对应付费记录')
            if reported != records.keys():
                raise Manual('首单生图自检与付费记录不符')
            receipt.update(generation=next(iter(records)), generations=list(records))
            values['checks'] = submission_checks(checks, len(records))
            if values['checks'] is not checks:
                receipt.update(generationDetails=generations, generationSummary=values['checks']['generation'])
        elif generations != [] or not prior(self.jobs):
            raise Manual('第二单不得付费生图，请先核对首单账单')
        result = self.site.action(action, **values)
        if result.get('success') is True and result.get('status') == 'review':
            self.receipt = dict(receipt, submittedAt=int(time.time()))
        return result


class ResidentStation(Station):
    def __init__(self, site, root, capacity, stop):
        if capacity != 1 or site.origin.geturl() != SITES[MODE]:
            raise RuntimeError('验收站点或并发不符')
        super().__init__(site, root, capacity, stop)
        self.boot = boot_id()
        self.first = prior(root)
        self.recovery = None if self.first else reconciled(root, active=True)
        print('常驻开发验收，Windows 启动时间：', self.boot, flush=True)

    def heartbeat(self, data):
        if self.waiting_for_reboot() and data['state'] in ('starting', 'ready'):
            data = dict(data, state='draining')
        return paired(super().heartbeat(data))

    def waiting_for_reboot(self):
        return self.first is not None and self.boot == self.first['boot']

    def _claim(self, options):
        # A queued second job must stay untouched, even if this process restarts before Windows does.
        if self.waiting_for_reboot():
            self.report('draining')
            return None, None
        return super()._claim(options)

    def request_job(self, options):
        if self.waiting_for_reboot():
            return None
        if not self.first and reconciled(self.root, active=True) != self.recovery:
            raise ValueError('续作核账凭据变化，暂停接单')
        job = super().request_job(options)
        if job is None:
            return None
        order = job.get('order') if isinstance(job, dict) else None
        resume = not self.first and self.recovery is not None
        if (not isinstance(order, dict) or not order.get('id') or not job.get('jobId') or
                not re.fullmatch(r'DP[A-Za-z0-9_-]{1,48}', order.get('orderNumber') or '') or
                type(job.get('attempt')) is not int or type(job.get('version')) is not int or
                (job['attempt'],job['version']) != ((2,4) if resume else (1,1)) or job.get('flatStage') != 'preview' or
                (resume and not matches_recovery(self.recovery,job['jobId'],order)) or
                any(job.get(k) for k in ('flatVersion', 'flatReferenceUrl', 'previousEffectUrl', 'previousPsdUrl', 'revisionMode')) or
                order.get('imageOnly') is not bool(self.first) or job.get('singleReview', False) is not (not self.first)):
            raise ValueError('仅接受隔离开发站新单，首单整套送审，第二笔仅图')
        if self.first and (self.first['jobId'] == job['jobId'] or
                           self.first['orderId'] == order['id'] or self.first['orderNumber'] == order['orderNumber']):
            raise ValueError('第二笔须在 Windows 重启后自动领取不同新单')
        if resume:
            save(self.root / 'recovery-lease.json', self.recovery)
        return job

    def make(self, produce, job, marker):
        def make_once(site, claimed, root, *, on_settled):
            # Even a confirmed failure must not authorize another paid acceptance attempt.
            observed = Submission(site, claimed, root, self.boot, not self.first)
            if produce(observed, claimed, root) is not True or not observed.receipt:
                return False
            save(root / (SECOND if self.first else FIRST), observed.receipt)
            if self.first:
                self.stop.set()
            else:
                self.first = observed.receipt
                self.report('draining')
            return True

        return super().make(make_once, job, marker)
