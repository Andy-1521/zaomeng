"""Per-lease totals from trusted host events, never artwork metadata or design files."""
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import datetime, timezone
from decimal import Decimal, ROUND_HALF_UP
import hashlib
import json
import re
from time import monotonic_ns

from project_files import write_json


_CURRENT = ContextVar('dispatch_artist_usage', default=None)
_FIELDS = ('inputTokens', 'cachedInputTokens', 'outputTokens', 'reasoningOutputTokens', 'turns', 'missingTurns',
           'googleImages', 'gptImages', 'unknownImages', 'reusedImages', 'imageInputTokens', 'imageOutputTokens',
           'imageTokens', 'imageCostMicros', 'unpricedImages', 'artistCostMicros', 'unpricedTurns')
_STAGES = ('initialDraft', 'generation', 'review', 'plating', 'photoshopWait', 'actionRepair', 'upload', 'submit')
# The wire schema also checks that the sum of all counters fits a JS safe integer.
_MAX = (2**53 - 1) // (len(_FIELDS) + 2)  # Optional image counters are omitted on legacy leases.


def _count(value):
    return type(value) is int and 0 <= value <= _MAX


def _usd(data):
    # A gateway quota or unitless cost is not necessarily a dollar amount.
    currencies = [data[k] for k in ('cost_currency','currency') if k in data]
    if any(c != 'USD' for c in currencies):
        return None
    fields = ('total_cost_usd','cost_usd') + (('total_cost','cost') if currencies else ())
    amounts = [data[k] for k in fields if k in data]
    if amounts and all(type(a) in (float,int) and 0 <= a <= _MAX // 10**6 and a == amounts[0] for a in amounts):
        return int((Decimal(str(amounts[0])) * 10**6).to_integral_value(rounding=ROUND_HALF_UP))


class LeaseUsage:
    def __init__(self, work):
        self.path = work / 'artist-usage.json'
        self.report_path = work / 'artist-report.json'
        self.totals = None
        self.order_number = None
        self.started = monotonic_ns()
        self.started_utc = datetime.now(timezone.utc).isoformat()
        self.stage_ns = {}
        self.stage_usage = {}
        self.detail_ns = {}
        self.detail_usage = {}
        self.detail = None
        self.stage = None
        self.model = None

    def identify(self, order_number):
        if isinstance(order_number, str) and re.fullmatch(r'DP[0-9a-f-]{1,62}', order_number, re.I):
            self.order_number = order_number

    @contextmanager
    def measure(self, stage, detail=None):
        if stage not in _STAGES:
            raise ValueError('unknown artist timing stage')
        started = monotonic_ns()
        previous, self.stage = self.stage, stage
        previous_detail, self.detail = self.detail, detail
        try:
            yield
        finally:
            self.stage = previous
            self.detail = previous_detail
            ended = monotonic_ns()
            if detail:
                self.detail_ns[detail] = self.detail_ns.get(detail, 0) + ended - started
            self.stage_ns[stage] = self.stage_ns.get(stage, 0) + ended - started
            self._report('running', ended)

    def finish(self, status):
        self._report(status, monotonic_ns())

    def _report(self, status, ended):
        totals = self.totals
        artist, image = _cost_report(totals)
        try:
            write_json(self.report_path, dict(
                schemaVersion=1, orderNumber=self.order_number, status=status, elapsedMs=(ended-self.started)//1_000_000,
                stageMs={name: value//1_000_000 for name, value in self.stage_ns.items()}, usage=totals,
                startedAt=self.started_utc, recordedAt=datetime.now(timezone.utc).isoformat(),
                artistModel=self.model, stageUsage=self.stage_usage,
                detailMs={name: value//1_000_000 for name, value in self.detail_ns.items()}, detailUsage=self.detail_usage,
                billing=dict(artist=artist, image=image),
            ))
        except OSError:
            # Telemetry must never turn an accepted upload or provider call into a retry.
            print('画师耗时和费用摘要未写入，请核对本机磁盘', flush=True)

    @contextmanager
    def collect(self):
        # A local-only repair is a known zero, distinct from a legacy worker with no telemetry.
        if self.totals is None:
            self.totals = dict.fromkeys(_FIELDS, 0)
        token = _CURRENT.set(self)
        try:
            yield
        finally:
            _CURRENT.reset(token)

    def add(self, **increments):
        values = self.totals.copy()
        counters = self.stage_usage.setdefault(self.stage or 'other', {})
        details = self.detail_usage.setdefault(self.detail, {}) if self.detail else None
        for key, value in increments.items():
            values[key] = min(_MAX, values.get(key, 0) + value)
            counters[key] = min(_MAX, counters.get(key, 0) + value)
            if details is not None:
                details[key] = min(_MAX, details.get(key, 0) + value)
        # Publish one immutable snapshot to the heartbeat thread and final request.
        self.totals = values
        try:
            write_json(self.path, values)
        except OSError:
            # A local statistics failure must never trigger replay of a paid action.
            print('画师用量摘要写入失败，请核对本机磁盘和网站记录', flush=True)

    def payload(self):
        snapshot = self.totals
        return {'usage': snapshot.copy()} if snapshot else {}


def _cost_report(totals):
    def account(known, pending, count):
        return dict(status='pending' if pending else 'reported' if count else 'notUsed',
                    knownUsdMicros=known if known or count > pending or not pending else None,
                    pendingCount=pending)

    if totals is None:
        return ({'status': 'pending', 'knownUsdMicros': None, 'pendingCount': None},) * 2
    artist = account(totals['artistCostMicros'], totals['unpricedTurns'], totals['turns'])
    image = account(totals['imageCostMicros'], totals['unpricedImages'] + totals['unknownImages'],
                    sum(totals.get(k, 0) for k in ('googleImages','gptImages','fluxImages','otherRhImages','unknownImages')))
    return artist, image


@contextmanager
def measure_stage(stage, *, detail=None):
    lease = _CURRENT.get()
    if lease is None:
        yield
    else:
        with lease.measure(stage,detail):
            yield


def record_duration(name, duration_ns):
    # Subtimings are part of plateAssembly, never added to stage totals again.
    lease = _CURRENT.get()
    if lease is not None and lease.detail == 'plateAssembly':
        lease.detail_ns[name] = lease.detail_ns.get(name, 0) + duration_ns


def _valid_totals(data):
    return (isinstance(data, dict) and all(_count(data.get(k)) for k in _FIELDS[:4]) and
            data['cachedInputTokens'] <= data['inputTokens'] and
            data['reasoningOutputTokens'] <= data['outputTokens'])


def _turn_delta(session_file, resumed, started, usage):
    # exec resume returns the *thread* totals, including earlier steps and prior leases.
    # A 413 recovery starts a new thread at the same path, with a fresh zero baseline.
    if not started or (resumed and resumed != started):
        return None
    path = session_file.with_suffix('.usage.json')
    tag = hashlib.sha256(started.encode()).hexdigest()
    before = dict.fromkeys(_FIELDS[:4], 0)
    before['artistCostMicros'] = 0
    if resumed:
        try:
            before = json.loads(path.read_bytes())
            if not _valid_totals(before) or before.get('session') != tag:
                before = None
        except (OSError, ValueError, RecursionError):
            before = None
    if not isinstance(usage, dict):
        if not resumed:
            write_json(path, dict(before, session=tag))
        return None
    now = dict(inputTokens=usage.get('input_tokens'), cachedInputTokens=usage.get('cached_input_tokens', 0),
               outputTokens=usage.get('output_tokens'), reasoningOutputTokens=usage.get('reasoning_output_tokens', 0),
               artistCostMicros=_usd(usage), session=tag)
    if not _valid_totals(now):
        return None
    if before is None:
        # Old versions have no checkpoint. Establish one without charging old turns to this lease.
        write_json(path, now)
        return None
    delta = {key: now[key] - before[key] for key in _FIELDS[:4]}
    if not _valid_totals(delta):
        return None
    previous, current = before.get('artistCostMicros'), now['artistCostMicros']
    # Only tokens are known to be cumulative on resume. An unspecified
    # monetary scope could be per-turn, so never infer it from the amount.
    if _count(current) and usage.get('cost_scope') == 'turn':
        delta['artistCostMicros'] = current
    elif (not resumed or usage.get('cost_scope') == 'thread') and _count(previous) and _count(current) and current >= previous:
        delta['artistCostMicros'] = current - previous
    else:
        delta['unpricedTurns'] = 1
    if resumed and usage.get('cost_scope') != 'thread':
        now['artistCostMicros'] = None
    write_json(path, now)
    return delta


def record_turn(session_file, resumed, started, usage, *, model=None):
    lease = _CURRENT.get()
    if lease is None:
        return
    if model:
        lease.model = model
    try:
        delta = _turn_delta(session_file, resumed, started, usage)
    except OSError:
        delta = None
    lease.add(turns=1, **(delta or {'missingTurns': 1, 'unpricedTurns': 1}))


def record_image(family, receipt, *, reused=False, unknown=False):
    lease = _CURRENT.get()
    if lease is None:
        return
    if reused:
        lease.add(reusedImages=1)
        return
    usage = receipt.get('usage')
    if not isinstance(usage, dict):
        usage = {}

    def count(*names):
        return next((usage[k] for k in names if _count(usage.get(k))), 0)

    incoming = count('input_tokens', 'promptTokenCount')
    outgoing = count('output_tokens') if 'output_tokens' in usage else count('candidatesTokenCount') + count('thoughtsTokenCount')
    total = count('total_tokens', 'totalTokenCount') or incoming + outgoing
    charge = _usd(usage)
    counter = 'unknownImages' if unknown else {'gpt':'gptImages', 'google':'googleImages', 'flux':'fluxImages',
                                                'runninghub':'otherRhImages'}[family]
    lease.add(**{counter: 1}, imageInputTokens=incoming, imageOutputTokens=outgoing, imageTokens=total,
              imageCostMicros=charge or 0, unpricedImages=int(not unknown and charge is None))
