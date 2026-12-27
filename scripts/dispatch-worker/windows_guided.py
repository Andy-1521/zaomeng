"""One buyer-scoped, two-stage trial on the daily development site."""
from datetime import datetime
import os
import re
import time

import windows_service
from windows_acceptance import AcceptanceStation, run_single_order


def window_end(reply):
    if (not isinstance(reply, dict) or set(reply) != {'success', 'trial', 'guided', 'until'} or
            any(reply[k] is not True for k in ('success', 'trial', 'guided')) or
            not isinstance(reply['until'], str) or not re.fullmatch(
                r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)', reply['until'])):
        raise ValueError('未确认日常开发站的单笔授权')
    return datetime.fromisoformat(reply['until'].replace('Z', '+00:00')).timestamp()


class GuidedStation(AcceptanceStation):
    mode = 'guided'
    label = '日常单笔开发站'
    flat_name, psd_name = 'guided-flat.json', 'guided-psd.json'

    def running(self):
        # This context starts only after local desktop consent.
        self.deadline = time.monotonic() + self.wait_seconds
        return super().running()

    @classmethod
    def check_connection(cls, site, jobs):
        reply = site.action('station', scope='trial', platform='windows', state='starting', active=0, capacity=1)
        try:
            until = window_end(reply)
        except ValueError:
            raise RuntimeError('未确认日常开发站的单笔授权') from None
        if not os.path.lexists(jobs / cls.flat_name) and until <= time.time():
            raise RuntimeError('新单授权已过期，未领取订单')

    def heartbeat(self, data):
        reply = self.site.action('station', scope='trial', **data)
        try:
            until = window_end(reply)
        except ValueError:
            self.deadline = time.monotonic()
            raise
        # The gateway window restricts new leases, not work in progress or the approved plate.
        if not self.flat:
            self.deadline = min(self.deadline, time.monotonic() + (until - time.time()))
        return reply

    def request_job(self, options):
        # Never forward the ordinary queue's capability flags or fall back to its claim.
        if self.flat:
            result = self.site.action('claimOrder', orderNumber=self.flat['orderNumber'], jobId=self.flat['jobId'],
                                      expectedFlatVersion=self.flat['flatVersion'], approvedOnly=True)
            if not isinstance(result, dict) or set(result) != {'job'}:
                raise ValueError('同单制版领取回执不符')
        else:
            result = self.site.action('claimTrial')
            if not isinstance(result, dict) or set(result) != {'trial', 'job'} or result['trial'] is not True:
                raise ValueError('单笔新单领取回执不符')
        return self.validate_claim(result['job'])


def consent(flat):
    import ctypes
    if not windows_service.local_owner():
        raise RuntimeError('请在 Windows 本机普通账号确认单笔制作')
    message = (f'仅按已人工确认的 {flat["orderNumber"]} 平面稿制作 PSD，送审后停止。' if flat else
               '仅自动领取日常开发站当前买家一笔未制作的 PSD 订单，不再扣下单钻石。最多等待两小时，生图可能多次付费，平面送审后停止。')
    return ctypes.windll.user32.MessageBoxW(None, message + '\n不接生产单，不交付。确认开始？',
                                          '造梦画师 · 日常开发单笔制作', 0x124) == 6


def run(root, *, check_only=False):
    return run_single_order(root, GuidedStation, consent, check_only=check_only)
