"""Foreground development pilot on a paired Windows workstation; no general claims."""
from contextlib import ExitStack
import os
from pathlib import Path
import signal
import sys
import time

import httpx

import artwork
import image_channels
import project_artist
import trial_auto
import trial_doctor
import windows_service
from windows_station import Station, require_clear
import worker


ORIGIN = 'https://192.168.31.220:5002'
PAIRED = Path(r'D:\临摹画师\开发试运行\989f05c515a7')
PILOT_SCOPE = 'development_pilot'
SCOPED_ACTIONS = {'brief', 'renew', 'fail', 'submit', 'flat'}


class PilotSite:
    """Add a server-checked scope to every post-claim worker operation."""
    def __init__(self, site):
        self.site = site

    def __getattr__(self, name):
        return getattr(self.site, name)

    def action(self, action, **values):
        if action in SCOPED_ACTIONS:
            values['scope'] = PILOT_SCOPE
        return self.site.action(action, **values)

    def upload(self, kind, path, ownership):
        return self.site.upload(kind, path, {**ownership, 'scope': PILOT_SCOPE})


class Pilot(Station):
    def __init__(self, site, root, capacity, stop):
        super().__init__(site, root, capacity, stop)
        self.allowed = False

    def heartbeat(self, data):
        reply = self.site.action('station', scope=PILOT_SCOPE, **data)
        if not isinstance(reply, dict) or set(reply) != {'success', 'pilot'} or reply.get('success') is not True or type(reply.get('pilot')) is not bool:
            raise ValueError('未确认开发试点范围')
        self.allowed = reply['pilot']
        if not self.allowed and not self.active:
            self.report('starting')
        return reply

    def request_job(self, options):
        if options:
            raise ValueError('开发试点不接受普通领取参数')
        if not self.allowed:
            return None
        result = self.site.action('claimDevelopmentPilot')
        if (not isinstance(result, dict) or set(result) != {'pilot', 'job'} or
                type(result.get('pilot')) is not bool or (not result['pilot'] and result.get('job') is not None)):
            raise ValueError('开发试点领取回执不符')
        self.allowed = result['pilot']
        job = result['job']
        if job is not None and not trial_auto.fresh(job):
            if trial_auto.owned(job):
                worker.stop_before_production(self.site, job, '仅支持新单首轮，未开始制作')
            raise ValueError('开发试点只支持新单首轮')
        return job

    def run_forever(self):
        print('开发画师已启动，等待开发站允许测试接单。', flush=True)
        while not self.stopping():
            if self.hold:
                raise RuntimeError('订单或费用待核对，已暂停新领取')
            if self.online():
                if self.allowed:
                    try:
                        artwork.check_plate_space(self.root)
                        artwork.check_photoshop_idle(active_only=True)
                        if not self.allowed or self.stopping():
                            continue
                        self.report('ready')
                        job, marker = self.claim()
                    except artwork.PhotoshopBusy:
                        self.report('photoshop')
                    except artwork.PhotoshopUnavailable:
                        self.report('photoshop')
                    except (OSError, artwork.PlateSpaceLow):
                        self.report('disk')
                    except (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout):
                        self.report('network')
                    else:
                        if job:
                            print('已自动领取：', job['order']['orderNumber'], flush=True)
                            result = self.make(make_trial, job, marker)
                            if self.hold or result is None:
                                raise RuntimeError('制作结果或费用未确认，已暂停新领取')
                            if result is not True:
                                print('本单已确认失败并收尾，继续等待下一笔开发新单。', flush=True)
                            continue
                        if not self.allowed:
                            self.report('starting')
            self.stop.wait(20)
        print('开发画师已停止领取。')
        return True


def make_trial(site, job, root, *, on_settled):
    return worker.run_job(site, job, root, scoped_trial=True)


def configure(root):
    if root.name != 'development' or sys.platform != 'win32':
        raise RuntimeError('仅支持 Windows 独立开发版')
    identity = Path(os.environ['LOCALAPPDATA']) / 'ZaomengDispatch/trial' / PAIRED.name
    cert, key, server = identity / 'client.crt', identity / 'client.key', PAIRED / 'server.crt'
    for path in (cert, key, server):
        windows_service.validate_file(path)
    os.environ.pop('DISPATCH_WORKER_TOKEN', None)
    os.environ.update(DISPATCH_SITE_URL=ORIGIN, DISPATCH_LAN_CA_FILE=str(server), DISPATCH_CONCURRENCY='1',
                      DISPATCH_DEV_TRIAL='1', DISPATCH_IMAGE_CHANNELS='primary')
    return PilotSite(worker.Site(ORIGIN, None, os.environ['DISPATCH_ASSET_HOSTS'].split(','),
                                 trial_cert=(cert, key)))


def consent():
    import ctypes
    if not windows_service.local_owner():
        raise RuntimeError('请在 Windows 登录桌面启动开发试单')
    message = ('仅连接造梦本机开发站的隔离测试订单队列。运行期间可连续领取新测试订单，生图可能多次扣费，完成后只送审。\n'
               '不接正式订单，不领取旧单，不注册登录自启。费用或领取回执不明时会暂停并保留现场。\n'
               '确认由本机启动持续测试？')
    return ctypes.windll.user32.MessageBoxW(None, message, '造梦画师 · 开发持续测试', 0x124) == 6


def busy():
    raise RuntimeError('已有开发任务在运行，请核对状态，不要重复启动')


def run(root, *, check_only=False):
    jobs = root / 'jobs'
    with ExitStack() as stack:
        site = configure(root)
        stack.callback(site.client.close)
        if not check_only and not windows_service.local_owner():
            raise RuntimeError('付费试单只能从本机登录桌面确认')
        for folder in (jobs, PAIRED, PAIRED / 'auto', PAIRED / 'watch'):
            if folder not in (jobs, PAIRED) and not os.path.lexists(folder):
                continue
            if folder.resolve(strict=True) != folder or not folder.is_dir():
                raise RuntimeError('开发画师目录异常')
            lock = folder / ('.queue.lock' if folder == jobs else '.dev-task.lock')
            if os.path.lexists(lock):
                windows_service.validate_file(lock)
            stack.enter_context(artwork.photoshop_lock(lock, on_wait=busy))
        require_clear(jobs)
        artwork.check_plate_space(jobs)
        if not image_channels.preflight():
            raise RuntimeError('请核对已配对开发机的生图设置')
        if check_only:
            return 0 if trial_doctor.inspect_station(jobs, {}) else 1
        if not trial_doctor.inspect_station(jobs, {}) or not image_channels.check_models():
            raise RuntimeError('工作站自检未通过，未领取')
        project_artist.configuration()
        signal.signal(signal.SIGINT, lambda *_: worker.STOP.set())
        pilot = Pilot(site, jobs, 1, worker.STOP)
        if not consent():
            print('已取消开发画师启动，未连接或领取订单。')
            return 1
        with pilot.running():
            print('正在核对 Photoshop、制作环境和开发通道，尚未接单。', flush=True)
            return 0 if pilot.run_forever() else 1
