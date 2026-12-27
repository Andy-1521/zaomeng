"""One real two-stage order on an isolated development site, never a resident task."""
import argparse
from contextlib import closing
import json
import os
import re
import sys
import time

import artwork
import trial_doctor
import windows_service
from windows_station import Station, require_clear
import worker


ORIGIN = 'http://127.0.0.1:5001'
FLAT = 'acceptance-flat.json'
PSD = 'acceptance-psd.json'


def identity(job):
    order = job['order']
    return dict(jobId=job['jobId'], orderId=order['id'], orderNumber=order['orderNumber'])


def valid_flat(record):
    return (isinstance(record, dict) and record.get('flatVersion') == 2 and
            all(isinstance(record.get(k), str) and record[k] for k in
                ('jobId', 'orderId', 'orderNumber', 'flatReferenceKey', 'flatComparisonKey', 'flatSha256')) and
            re.fullmatch('[a-f0-9]{64}', record['flatSha256']))


def matches(job, flat):
    if (not isinstance(job, dict) or not isinstance(job.get('order'), dict) or
            job['order'].get('imageOnly') is not False or job.get('singleReview', False) is not False or
            type(job.get('attempt')) is not int or type(job.get('version')) is not int or
            not job.get('jobId') or not job['order'].get('id') or
            not re.fullmatch('DP[A-Za-z0-9_-]{1,48}', job['order'].get('orderNumber') or '')):
        return False
    if flat is None:
        return (job['attempt'] == job['version'] == 1 and job.get('flatStage') == 'preview' and
                not any(job.get(k) for k in ('flatVersion', 'flatReferenceUrl', 'previousEffectUrl', 'previousPsdUrl')))
    return (job['attempt'] == 2 and job['version'] == flat['flatVersion'] + 2 and
            job.get('flatStage') == 'approved' and bool(job.get('flatReferenceUrl')) and
            all(flat[k] == v for k, v in identity(job).items()) and
            all(flat[k] == job.get(k) for k in ('flatVersion', 'flatSha256', 'flatReferenceKey', 'flatComparisonKey')))


class Submission:
    """Observe the real submit acknowledgement without retaining URLs or leases."""
    def __init__(self, site, job):
        self.site, self.job = site, job
        self.receipt = None

    def __getattr__(self, name):
        return getattr(self.site, name)

    def action(self, action, **values):
        if action not in ('flat', 'submit'):
            return self.site.action(action, **values)
        preview = self.job['flatStage'] == 'preview'
        if preview != (action == 'flat') or values.get('jobId') != self.job['jobId']:
            raise ValueError('验收阶段与提交内容不符')
        response = self.site.action(action, **values)
        if response.get('success') is True and response.get('status') == 'review':
            if preview:
                record = dict(**identity(self.job), flatVersion=response.get('version'),
                              flatReferenceKey=values['effectKey'], flatComparisonKey=values['comparisonKey'],
                              flatSha256=values['checks'].get('flatSha256'))
                if valid_flat(record):
                    self.receipt = record
            elif values.get('psdKey'):
                self.receipt = dict(**identity(self.job), psdKey=values['psdKey'])
        return response


class AcceptanceStation(Station):
    mode = 'acceptance'
    label = '隔离开发站'
    wait_seconds = 2 * 60 * 60
    flat_name, psd_name = FLAT, PSD

    @staticmethod
    def check_connection(site, jobs):
        if site.action('station', platform='windows', state='starting', active=0, capacity=1) != {'success': True}:
            raise RuntimeError('未确认隔离开发站连接')

    def __init__(self, site, root, stop):
        super().__init__(site, root, 1, stop)
        self.deadline = time.monotonic() + self.wait_seconds
        self.submitted = False
        if os.path.lexists(root / self.psd_name):
            raise RuntimeError('本次验收制版已送审，不再取单')
        self.flat = None
        if os.path.lexists(root / self.flat_name):
            windows_service.validate_file(root / self.flat_name)
            self.flat = json.loads((root / self.flat_name).read_bytes())
            if not valid_flat(self.flat):
                raise RuntimeError('平面稿回执不完整，未继续取单')

    def stopping(self):
        if not self.active and (self.hold or time.monotonic() >= self.deadline):
            self.stop.set()
        return super().stopping()

    def request_job(self, options):
        return self.validate_claim(super().request_job(options))

    def validate_claim(self, job):
        if job is not None and (time.monotonic() >= self.deadline or not matches(job, self.flat)):
            raise ValueError('验收任务或阶段不符，已保留领取记录')
        return job

    def make(self, produce, job, marker):
        def one_stage(site, claimed, root, *, on_settled):
            # A settled failure is not permission to retry a paid acceptance attempt.
            observed = Submission(site, claimed)
            if produce(observed, claimed, root, scoped_trial=True) is not True or not observed.receipt:
                return False
            with (root / (self.psd_name if self.flat else self.flat_name)).open('x', encoding='ascii') as stream:
                json.dump(observed.receipt, stream)
                stream.flush()
                os.fsync(stream.fileno())
            return True

        try:
            self.submitted = super().make(one_stage, job, marker) is True and not self.hold
            return self.submitted
        finally:
            self.stop.set()


def consent(flat):
    import ctypes
    if not windows_service.local_owner():
        raise RuntimeError('请在 Windows 本机普通账号确认开发验收')
    message = (f'只继续制作已人工确认的 {flat["orderNumber"]} 的 PSD，完成后送审并停止。' if flat else
               '两小时内自动领取隔离开发站一笔新单。可能多次付费生图，送交平面审核后停止。')
    return ctypes.windll.user32.MessageBoxW(None, message + '\n不接生产订单，不交付。确认开始？',
                                          '造梦画师 · 单笔开发验收', 0x124) == 6


def busy():
    raise RuntimeError('开发验收已在运行，请勿重复打开')


def run(root, *, check_only=False):
    return run_single_order(root, AcceptanceStation, consent, check_only=check_only)


def run_single_order(root, station_type, confirm, *, check_only):
    jobs = root / 'jobs'
    if (sys.platform != 'win32' or root.name != station_type.mode or os.environ.get('DISPATCH_SITE_URL') != ORIGIN or
            os.environ.get('DISPATCH_CONCURRENCY') != '1' or os.environ.get('DISPATCH_WORK_DIR') != str(jobs) or
            os.environ.get('DISPATCH_CODEX_PROJECT') != str(root / 'project') or 'DISPATCH_WORKER_TOKEN' in os.environ):
        raise RuntimeError('请核对单笔制作的站点、安装目录和并发设置')
    worker.check_windows_project(ORIGIN, jobs)
    with artwork.photoshop_lock(jobs / '.queue.lock', on_wait=busy):
        require_clear(jobs)
        artwork.check_plate_space(jobs)
        artwork.Models()
        token = worker.keychain('zaomeng.dispatch.worker.' + station_type.mode)
        site = worker.Site(ORIGIN, token, os.environ['DISPATCH_ASSET_HOSTS'].split(','))
        with closing(site.client):
            if check_only:
                if not trial_doctor.inspect_station(jobs, {}):
                    return 1
                station_type.check_connection(site, jobs)
                print(station_type.label + '连接通过，未取单、未付费。', flush=True)
                return 0
            station = station_type(site, jobs, worker.STOP)
            if not confirm(station.flat):
                return 1
            print('仅等待本笔开发任务，最多两小时。', flush=True)
            with station.running():
                worker.run_queue(site, jobs, 1, argparse.Namespace(once=False, doctor=False),
                                 windows_project=True, station=station)
            if not station.submitted or station.hold:
                print('未确认本轮送审，核对任务、费用及回执后再处理。', flush=True)
                return 1
            print('PSD 已送审。' if station.flat else '平面稿已送审。请先人工确认，之后再启动同单制版。', flush=True)
            return 0
