"""Local queue journal and separate liveness signal for the Windows desktop worker."""
from contextlib import contextmanager
import hashlib
import json
import os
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


def interrupted(root):
    try:
        with os.scandir(root) as files:
            if any(entry.name.lower().startswith('claim-review-') for entry in files):
                return True
    except OSError:
        return True
    return windows_billing_pending(root)


def require_clear(root):
    if interrupted(root):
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
        self.hold = interrupted(self.root)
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
            self.hold = self.hold or interrupted(self.root)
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
            if named.exists() or windows_billing_pending(self.root, job['jobId']):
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
        clear = False
        try:
            ok = produce(self.site, job, self.root, on_settled=settled.set)
            if (ok is True or settled.is_set()) and not windows_billing_pending(self.root, job['jobId']):
                marker.unlink()
                clear = True
            return ok
        finally:
            with self.lock:
                self.active -= 1
                if not clear:
                    self.hold = True
                self.changed.set()
