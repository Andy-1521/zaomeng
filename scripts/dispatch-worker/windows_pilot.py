"""One foreground trial on a paired development workstation; no login task or general claims."""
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


class Pilot(Station):
    allowed = False
    deadline = None

    def heartbeat(self, data):
        reply = self.site.action('station', scope='trial', **data)
        if not isinstance(reply, dict) or type(reply.get('trial')) is not bool:
            raise ValueError('未确认试单范围')
        self.allowed = reply['trial']
        return reply

    def request_job(self, options):
        if options:
            raise ValueError('仅允许开发试单')
        if not self.allowed or (self.deadline is not None and time.monotonic() >= self.deadline):
            self.stop.set()
            return None
        result = self.site.action('claimTrial')
        if (not isinstance(result, dict) or result.get('trial') is not True or 'job' not in result or
                set(result) - {'trial', 'job', 'exhausted'}):
            raise ValueError('试单回执不符')
        job = result['job']
        if 'exhausted' in result:
            if job is not None or result['exhausted'] is not True:
                raise ValueError('试单名额回执不符')
            self.stop.set()
        if job is not None and not trial_auto.fresh(job):
            if trial_auto.owned(job):
                worker.stop_before_production(self.site, job, '仅支持新单首轮，未开始制作')
            raise ValueError('试单不是新单首轮')
        return job

    def wait_one(self, until):
        self.deadline = until
        print('已连接开发站，正在等待测试买家的新单。', flush=True)
        while not self.stopping() and time.monotonic() < until:
            if self.hold:
                raise RuntimeError('上次领取或费用待核对，不再接单')
            if self.online():
                if not self.allowed:
                    break
                try:
                    artwork.check_plate_space(self.root)
                    artwork.check_photoshop_idle(active_only=True)
                    if not self.allowed or time.monotonic() >= until:
                        break
                    self.report('ready')
                    job, marker = self.claim()
                except artwork.PhotoshopBusy:
                    self.report('photoshop')
                except (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout):
                    self.report('network')
                else:
                    if job:
                        print('已自动领取：', job['order']['orderNumber'], flush=True)
                        # Any failed pilot, even a confirmed stop, requires billing review.
                        return self.make(make_trial, job, marker) is True and not self.hold
            self.stop.wait(20)
        print('试单窗口结束、名额已满或已取消。未领取。')
        return False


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
    return worker.Site(ORIGIN, None, os.environ['DISPATCH_ASSET_HOSTS'].split(','), trial_cert=(cert, key))


def consent():
    import ctypes
    if not windows_service.local_owner():
        raise RuntimeError('请在 Windows 登录桌面启动开发试单')
    message = ('只在造梦开发站自动领取测试买家的 1 笔新单。可能多次付费生图，制作后仅送审。\n'
               '不接正式订单，不开启登录自启。请保持 Photoshop 空闲。\n\n同意本次付费试单？')
    return ctypes.windll.user32.MessageBoxW(None, message, '造梦画师 · 开发试单', 0x124) == 6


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
        signal.signal(signal.SIGINT, lambda *_: worker.STOP.set())
        pilot = Pilot(site, jobs, 1, worker.STOP)
        with pilot.running():
            if not pilot.online():
                raise RuntimeError('开发站未连通，请核对开发站连接，未领取')
            if not pilot.allowed:
                print('开发站未开放试单或已过期，未领取。')
                return 1
            print('正在核对 Photoshop、制作环境和开发通道，尚未接单。', flush=True)
            if not trial_doctor.inspect_station(jobs, {}) or not image_channels.check_models():
                raise RuntimeError('工作站自检未通过，未领取')
            project_artist.configuration()
            if pilot.stopping() or not pilot.allowed or not pilot.online() or not consent():
                print('已取消或试单窗口已关闭，未领取。')
                return 1
            return 0 if pilot.wait_one(time.monotonic() + 7200) else 1
