"""Minimal, local-only attempt history for manual Windows artist threads."""
from collections import Counter
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import stat

import trial_rules as rules


SUMMARY = 'trial-summary.json'
NUMBER = re.compile(r'DP[A-Za-z0-9_-]{1,48}', re.ASCII | re.IGNORECASE)
STAGES = ('download', 'prepare', 'codex', 'layers', 'model', 'photoshop_wait', 'photoshop',
          'verify', 'upload', 'reconnecting', 'capacity_wait')
FAILURES = ('ArtworkQuestion', 'Manual', 'GenerationFailed', 'PhotoshopUnavailable', 'PlateSpaceLow',
            'TimeoutError', 'TimeoutExpired', 'ConnectTimeout', 'ReadTimeout', 'WriteTimeout', 'PoolTimeout',
            'HTTPStatusError', 'ConnectError', 'ReadError', 'WriteError', 'PermissionError', 'FileNotFoundError')

# Diagnostic hints only. Never use these to authorize retries or infer a charge.
EXIT_HINTS = {
    'tool-history': '工具调用记录不完整', 'context': '会话上下文超限', 'payload': '请求内容过大',
    'session': '找不到原会话', 'model': '模型不可用或无权使用', 'login': '登录或授权异常',
    'quota': '额度或用量限制', 'capacity': '并发受限', 'limit': '请求频率受限',
    'request': '请求参数或格式异常', 'server': '服务端错误', 'timeout': '请求超时',
    'transport': '连接或传输中断', 'config': '启动参数或配置异常', 'disk': '磁盘空间不足',
    'path': '文件或路径不可用', 'denied': '系统拒绝访问', 'sandbox': '隔离环境异常',
    'crash': '制作程序异常终止', 'unknown': '未识别出具体退出原因',
    'output-limit': '本轮输出达到上限', 'retry-limit': '达到重试上限，具体原因未明',
    'cancelled': '制作进程报告取消或中止', 'eof': '输入或响应意外结束',
    'empty': '没有可用的事件记录', 'invalid-log': '未读到可识别的事件',
    'large-event': '末条事件超过诊断读取范围', 'partial-event': '末条事件不完整，原因未明',
    'thread-started': '仅见会话启动，未见本轮结果', 'turn-started': '本轮启动后未见结果',
    'command-open': '末条为命令启动，未见该命令结果', 'command-failed': '末条为本机命令失败，未见本轮结果',
    'command-done': '末条为本机命令完成，未见本轮结果', 'item-open': '末条为步骤启动，未见本轮结果',
    'item-done': '末条为步骤结束，未见本轮结果', 'turn-done': '已记录本轮完成，但进程异常退出',
    'error-event': '末条为未分类的错误事件', 'turn-failed': '本轮明确报告失败，具体原因未识别',
    'stdin': '制作指令输入或文字编码异常', 'thread-init': '会话初始化失败',
    'control-exit': 'Windows 报告控制中断，不能确定是谁或什么触发',
    'access-violation': 'Windows 报告进程内存访问异常', 'no-memory': 'Windows 报告内存分配失败',
    'commit-limit': 'Windows 报告系统提交额度不足，请核对内存和分页文件',
    'resource': '系统资源不足或线程创建失败',
    'resume': '原制作会话恢复失败', 'writer': '会话报告已有写入进程',
    'history-invalid': '制作会话记录解析失败', 'turn-init': '启动新一轮制作失败',
    'profile': '制作目录权限配置异常', 'trust': '项目可信目录检查未通过',
    'attachment': '审图附件打开或解码失败', 'output-path': '最终回复文件写入失败',
    'local-db': '本机会话数据库异常或占用', 'locked': '本机文件被占用',
    'review-stderr': '本次已有内部审图对照，后续步骤无事件，错误输出未分类',
    'resume-fresh-only': '续作时传入了仅限新会话的子任务开关，命令行在开始本轮前拒绝执行',
}
_RETRY_CONTEXT = ('server', 'capacity', 'timeout', 'transport', 'limit', 'quota', 'request', 'tool-history', 'login')
for _phase, _label in [('first', '首个制作步骤'), ('next', '后续制作步骤'), ('retry', '同一步骤重连')]:
    for _suffix, _result in [('silent', '事件和错误输出均为空'), ('stderr', '无事件，错误输出未分类')]:
        _key = f'{_phase}-{_suffix}'
        EXIT_HINTS[_key] = f'{_label}启动后无结果：{_result}'
        if _phase == 'retry':
            for _previous in _RETRY_CONTEXT:
                EXIT_HINTS[f'{_key}-{_previous}'] = EXIT_HINTS[_key] + '；上一次调用提示：' + EXIT_HINTS[_previous]


def failed_process(state):
    # The single watch slot belongs to the most recent order. Older attempts still have
    # their own local record; exit_diagnostic verifies job, order, attempt and stage.
    historical = state['state'] == 'none' and state['run'] is None
    return (not state['running'] and not state['stopping'] and (state['state'] == 'failed' or historical)
            and state['last'] == 'failed'
            and state['stage'] in ('codex', 'layers', 'verify', 'reconnecting', 'capacity_wait')
            and type(state['attempt']) is int and state['attempt'] > 0)


def _exit_code(message):
    text = message.lower()
    for code, pattern in (
        ('resume-fresh-only', r'--subagents and --no-subagents require a fresh local exec prompt'),
        ('tool-history', r'function_call_output|no tool (?:call|output) found|missing (?:a )?call_id'),
        ('context', r'context_length_exceeded|context window|maximum context length|context limit'),
        ('output-limit', r'max_output_tokens|output (?:token )?limit exceeded'),
        ('payload', r'(?:payload|request entity|content) too large'),
        ('writer', r'already has an active writer|another writer|thread is already running'),
        ('history-invalid', r'failed to (?:parse|deserialize).{0,64}rollout|invalid rollout|corrupt(?:ed)? rollout'),
        ('session', r'(?:thread|session|rollout) (?:not found|does not exist)|no (?:saved session|rollout found|conversation found)|failed to (?:load|read) rollout'),
        ('attachment', r'(?:failed to|could not|unable to|error) (?:load|read|decode|open|attach|loading|opening) (?:the |local )?image|image (?:path|file) (?:does not exist|not found)|error decoding image'),
        ('output-path', r'(?:failed to|could not|unable to) (?:open|write|create).{0,40}last.message'),
        ('trust', r'not inside a trusted directory|project (?:is )?not trusted'),
        ('commit-limit', r'\b(?:os error|winerror) 1455\b|paging file is too small|页面文件太小|\b0x800705af\b'),
        ('no-memory', r'\b(?:os error|winerror) (?:8|14)\b|out of memory|memory allocation of \d+ bytes failed'),
        ('resource', r'\b(?:os error|winerror) 1450\b|insufficient system resources|failed to spawn thread|系统资源不足'),
        ('local-db', r'database is (?:locked|busy)|sqlite_busy|database disk image is malformed|(?:unable|failed) to open (?:the )?database'),
        ('locked', r'os error (?:32|33)\b|being used by another process|另一个程序正在使用'),
        ('stdin', r'failed to read (?:prompt|stdin)|invalid (?:utf-?8|unicode)|did not contain valid utf-?8|no prompt provided'),
        ('model', r'model_not_found|model (?:is not supported|is not available)|access to (?:this|the) model'),
        ('quota', r'insufficient_quota|quota (?:exceeded|exhausted)|usage limit|exceeded your current quota'),
        ('capacity', r'concurrency limit|too many concurrent'),
        ('login', r'not logged in|token (?:expired|has expired|could not be refreshed)|authentication failed|unauthorized'),
        ('limit', r'rate_limit_exceeded|rate limit exceeded|too many requests'),
        ('disk', r'no space left|not enough space on the disk|os error 112\b|磁盘空间不足'),
        ('config', r'unexpected argument|invalid transport|error loading config|failed to load configuration|a value is required for|required arguments were not provided|unrecognized subcommand|invalid value .* for '),
        ('sandbox', r'windows sandbox|sandbox setup failed|\bmxc\b|appcontainer|hypervisor|0x80370102'),
        ('profile', r'permission profile|filesystem policy|allow_local_binding|requires effective .{0,5}:root'),
        ('denied', r'access is denied|permission denied|os error 5\b|拒绝访问'),
        ('path', r'(?:file|path) not found|os error [23]\b|系统找不到指定的(?:文件|路径)|cannot find the (?:file|path) specified'),
        ('crash', r'panicked at|stack overflow|fatal runtime error'),
        ('cancelled', r'(?:operation|turn|request|task) (?:was )?(?:cancell?ed|aborted)|interrupted by user'),
        ('server', r'internal server error|server_error|bad gateway|service unavailable'),
        ('request', r'invalid_request_error|bad request|invalid image|unsupported image'),
    ):
        if re.search(pattern, text):
            return code
    status = re.search(r'\b(?:http(?:/\d(?:\.\d)?)?|status(?: code)?)\s*[:=]?\s*([45]\d\d)\b', text)
    if status:
        value = int(status[1])
        return {401:'login', 403:'login', 408:'timeout', 413:'payload', 429:'limit'}.get(
            value, 'server' if value >= 500 else 'request')
    if re.search(r'timed out|timeout', text):
        return 'timeout'
    if re.search(r'connection (?:reset|refused|closed)|stream (?:disconnected|closed)|error sending request|failed to connect', text):
        return 'transport'
    if 'retry limit exceeded' in text:
        return 'retry-limit'
    if 'unexpected eof' in text:
        return 'eof'
    if re.search(r'thread/start failed|failed to (?:start|initialize) (?:a )?(?:thread|session)', text):
        return 'thread-init'
    if re.search(r'failed to resume|error resuming|thread/resume (?:failed|error)|cannot resume|unable to resume', text):
        return 'resume'
    if re.search(r'turn/start (?:failed|error)|failed to start (?:a )?turn', text):
        return 'turn-init'


def _tail(path, limit=256 * 1024):
    # Logs may contain large tool results. Read only the end of a regular private file.
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or
            getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
        raise ValueError('制作日志不是独立文件')
    with path.open('rb') as source:
        if not os.path.samestat(info, os.fstat(source.fileno())):
            raise ValueError('制作日志已更换')
        source.seek(max(0, info.st_size-limit))
        data = source.read(limit)
    if info.st_size > limit:
        return data.partition(b'\n')[2] or None
    return data


def _boundary(event):
    kind = event.get('type')
    item = event.get('item')
    if isinstance(item, dict) and item.get('type') == 'command_execution':
        if kind == 'item.started':
            return 'command-open'
        if kind == 'item.completed':
            if item.get('status') == 'failed' or (type(item.get('exit_code')) is int and item['exit_code'] != 0):
                return 'command-failed'
            if item.get('exit_code') == 0 or item.get('status') == 'completed':
                return 'command-done'
    return {'thread.started':'thread-started', 'turn.started':'turn-started', 'turn.completed':'turn-done',
            'item.started':'item-open', 'item.completed':'item-done', 'error':'error-event',
            'turn.failed':'turn-failed'}.get(kind, 'unknown') if isinstance(kind, str) else 'invalid-log'


def _terminal_error(work):
    steps = [m for file in work.iterdir() if (m := re.fullmatch(
        r'(codex-([1-9]\d*)(?:-retry-([1-9]\d*))?)\.(?:log|stderr)', file.name, re.ASCII))]
    if not steps:
        return None
    current = max(steps, key=lambda m: (int(m[2]), int(m[3] or 0)))
    base, step, retry = current.groups()
    events, errors = _tail(work/(base+'.log')), _tail(work/(base+'.stderr'))
    code = _classify_output(events, errors)
    if code != 'empty':
        return code
    phase = 'retry' if retry else ('first' if step == '1' else 'next')
    hint = phase + ('-silent' if errors == b'' else '-stderr')
    if hint == 'next-stderr':
        # Presence only: the worker builds this board before review; it is not a submission.
        try:
            rules._validate_path(work/'inspection.jpg', False)
        except FileNotFoundError:
            pass
        else:
            return 'review-stderr'
    if retry:
        # Only the immediately preceding invocation of this same step may explain a reconnect.
        prior = f'codex-{step}' + (f'-retry-{int(retry)-1}' if int(retry) > 1 else '')
        if any(m[1] == prior for m in steps):
            previous = _classify_output(_tail(work/(prior+'.log')), _tail(work/(prior+'.stderr')))
            if previous in _RETRY_CONTEXT:
                return f'{hint}-{previous}'
    return hint


def _classify_output(events, errors):
    code = None
    boundary = 'large-event' if events is None else 'empty'
    for line in (events or b'').split(b'\n'):
        if not line.strip():
            continue
        try:
            event = json.loads(line)
        except (ValueError, RecursionError):
            boundary = 'partial-event' if line.lstrip().startswith(b'{') else 'invalid-log'
            code = None
            continue
        if not isinstance(event, dict):
            boundary, code = 'invalid-log', None
            continue
        boundary = _boundary(event)
        kind = event.get('type')
        if kind not in ('error', 'turn.failed'):
            code = None
            continue
        detail = event.get('error')
        issue = detail if isinstance(detail, dict) else event
        fields = (issue.get('code'), issue.get('type'), issue.get('message'), detail, event.get('message'))
        code = _exit_code(' '.join(value for value in fields if isinstance(value, str))) or code
    if code:
        return code
    # Commands and model output are not errors. Never include their text in a report.
    for line in reversed((errors or b'').decode('utf-8', 'replace').splitlines()):
        if line.strip() and (code := _exit_code(line)):
            return code
    return boundary


def exit_diagnostic(jobs, number, job_id, stage, attempt):
    """Only diagnose the unique failed invocation from the just-observed task."""
    if type(attempt) is not int or attempt < 1:
        return None
    prefix = hashlib.sha256(job_id.encode()).hexdigest()[:16] + '-'
    try:
        rules._validate_path(jobs, True)
        matched = None
        for work in jobs.iterdir():
            if not re.fullmatch(prefix + '[a-z0-9_]{8}', work.name):
                continue
            _, row = _attempt(work, number)
            if row['attempt'] != attempt:
                continue
            if (matched is not None or row['orderNumber'] != number or not row.get('hasOrder') or
                    row['stage'] != stage or row['status'] != 'failed' or row['failureType'] != 'Manual'):
                return None
            matched = work
        if matched:
            status = rules._read(matched, 'status.txt').decode('utf-8-sig')
            native = {'画师制作进程未完成，Windows 报告控制中断':'control-exit',
                      '画师制作进程未完成，Windows 报告进程内存访问异常':'access-violation',
                      '画师制作进程未完成，Windows 报告内存分配失败':'no-memory',
                      '画师制作进程未完成，Windows 报告系统提交额度不足':'commit-limit',
                      '画师制作进程未完成，Windows 报告系统资源不足':'resource',
                      '画师制作进程未完成，Windows 报告本机会话数据库异常或占用':'local-db'}
            if status in native:
                return native[status]
            if status.startswith('画师制作进程未完成'):
                return _terminal_error(matched)
    except (OSError, RuntimeError, ValueError, KeyError, TypeError, AttributeError, OverflowError):
        return None


def _fields(number, status, stage, flat_stage, attempt, version, failure=None):
    if not isinstance(number, str) or not NUMBER.fullmatch(number):
        raise ValueError('请输入完整的 DP 订单号')
    return dict(orderNumber=number, status=status if status in ('review', 'queued', 'failed', 'question') else 'unknown',
                stage=stage if stage in STAGES else None,
                flatStage=flat_stage if flat_stage in ('preview', 'approved') else None,
                attempt=attempt if type(attempt) is int and 0 <= attempt < 2**31 else None,
                briefVersion=version if type(version) is int and 0 <= version < 2**31 else None,
                failureType=failure if failure in FAILURES and status in ('question', 'failed') else None)


def record(work, job, status, stage, flat_stage, version, failure=None):
    rules._validate_path(work.parent, True)
    summary = _fields(job['order'].get('orderNumber'), status, stage, flat_stage, job.get('attempt'), version, failure)
    rules._replace(work, SUMMARY, json.dumps(summary).encode('ascii'))


def _attempt(work, number):
    rules._validate_path(work, True)
    try:
        stamp = (work / SUMMARY).lstat().st_mtime_ns
    except FileNotFoundError:
        # Older attempts have no site receipt. A rendered draft is not evidence of submission.
        brief = json.loads(rules._read(work, 'design/order.json'))['brief']
        stamp = (work / 'design/order.json').lstat().st_mtime_ns
        row = _fields(brief.get('orderNumber'), None, None, brief.get('flatStage'), None, None)
        row['hasOrder'] = True
    else:
        data = json.loads(rules._read(work, SUMMARY))
        row = _fields(data['orderNumber'], data['status'], data['stage'], data['flatStage'], data['attempt'],
                      data['briefVersion'], data.get('failureType'))
        if number and row['orderNumber'].casefold() == number.casefold():
            try:
                brief = json.loads(rules._read(work, 'design/order.json'))['brief']
            except FileNotFoundError:
                row['hasOrder'] = False
            else:
                if brief['orderNumber'].casefold() != number.casefold():
                    raise ValueError('单号与材料不一致')
                row['hasOrder'] = True
    if row['status'] == 'unknown':
        try:
            rules._validate_path(work / 'status.txt', False)
        except FileNotFoundError:
            pass
        else:
            row['status'] = 'failed'
            stamp = (work / 'status.txt').lstat().st_mtime_ns
    row.update(folder=work.name, updatedAt=datetime.fromtimestamp(stamp / 1e9, timezone.utc).isoformat())
    return stamp, row


def _check_receipt(work, name):
    record = json.loads(rules._read(work, name))
    step, hashes = record['step'], record['sha256']
    hashes = hashes if isinstance(hashes, list) else [hashes]
    if type(step) is not int or step < 1 or not 1 <= len(hashes) <= 6:
        raise ValueError('生图回执不完整')
    # Derive filenames locally, including old single-image receipts without a files field.
    files = ([f'generated-{step}.png'] if len(hashes) == 1 else
             [f'generated-{step}-layer-{index}.png' for index in range(len(hashes))])
    if record.get('files', [f'generated-{step}.png']) != files:
        raise ValueError('生图回执文件不一致')
    for filename, expected in zip(files, hashes):
        path = work / filename
        info = path.lstat()
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or not 0 < info.st_size <= 120 * 1024**2
                or getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
            raise ValueError('回图文件异常')
        digest = hashlib.sha256()
        with path.open('rb') as source:
            for chunk in iter(lambda: source.read(1024**2), b''):
                digest.update(chunk)
        if digest.hexdigest() != expected:
            raise ValueError('回图校验不一致')
    return hashes, record.get('channel')


def _receipt_counts(work, later_rh):
    images, tasks, rh_results = [], set(), set()
    primary = empty_tasks = failed = receipts = 0
    for path in work.iterdir():
        name = path.name
        if re.fullmatch(r'pending-[a-f0-9]{64}\.txt', name):
            rules._validate_path(path, False, min_size=0)
            primary += 1
        elif marker := re.fullmatch(r'rh-task-([a-f0-9]{64})\.txt', name):
            if rules._read(work, name, min_size=0).strip():
                tasks.add(marker[1])
            else:
                empty_tasks += 1
        elif re.fullmatch(r'rh-task-[a-f0-9]{64}\.failed-[0-9]+\.txt', name):
            rules._validate_path(path, False)
            failed += 1
        elif marker := re.fullmatch(r'paid-([a-f0-9]{64})\.json', name):
            hashes, channel = _check_receipt(work, name)
            receipts += 1
            images.extend(hashes)
            if channel in (None, 'runninghub'):  # Legacy RH receipts predate the channel field.
                rh_results.add(marker[1])
        elif name.lower().startswith(('pending-', 'rh-task-', 'paid-')):
            raise ValueError('生图记录名称不完整')
    # Match each result once, in the same attempt or the nearest earlier one.
    later_rh.update(rh_results)
    matched = tasks & later_rh
    later_rh.difference_update(matched)
    pending = empty_tasks + len(tasks) - len(matched)
    return dict(evidence='pending' if primary or pending else 'verified' if receipts else 'no-receipt',
                verifiedReceipts=receipts, imageFiles=len(images), distinctImages=len(set(images)),
                primaryPending=primary, runningHubPending=pending, runningHubMatched=len(matched),
                runningHubFailed=failed)


def local_receipts(jobs: Path, number: str, job_id: str) -> dict:
    """Local evidence only. Do not fall back to the private order, logs or design files."""
    # The original manual launcher may predate the matching maintenance constants.
    uuid = r'[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}'
    if (not isinstance(number, str) or not re.fullmatch(r'DP(?:' + uuid + r'|B[a-f0-9]{32}-(?!00)[0-9]{2}[a-f0-9]{12})', number)
            or not isinstance(job_id, str) or not re.fullmatch(uuid, job_id)):
        raise ValueError('请指定完整 DP 单号和制作任务 UUID')
    report = dict(upstreamBilling='unverified', attempts=[],
                  notice='仅核对本机回执与回图文件。未见回执不排除复用或已扣费，回图张数、回执份数都不是扣费次数。')
    try:
        rules._validate_path(jobs, True)
    except FileNotFoundError:
        return report
    prefix = hashlib.sha256(job_id.encode()).hexdigest()[:16] + '-'
    attempts = []
    for work in jobs.iterdir():
        if not work.name.lower().startswith(prefix):
            continue
        try:
            if not re.fullmatch(prefix + '[a-z0-9_]{8}', work.name):
                raise ValueError('任务目录异常')
            row = json.loads(rules._read(work, SUMMARY))
            attempt = row['attempt']
            if type(attempt) is not int or not 1 <= attempt < 2**31 or not NUMBER.fullmatch(row['orderNumber']):
                raise ValueError('尝试摘要异常')
        except (OSError, RuntimeError, ValueError, TypeError, KeyError):
            attempts.append((None, work))
            continue
        if row['orderNumber'] != number:
            raise ValueError('订单号与任务不一致')
        attempts.append((attempt, work))
    counts = Counter(attempt for attempt, _ in attempts)
    later_rh = set()
    for attempt, work in sorted(attempts, key=lambda item: item[0] or 0, reverse=True):
        row = dict(attempt=attempt, evidence='unknown')
        if attempt and counts[attempt] == 1:
            try:
                row.update(_receipt_counts(work, later_rh))
            except (OSError, RuntimeError, ValueError, TypeError, KeyError):
                pass  # Damage is local to this attempt; never infer a zero count.
        report['attempts'].append(row)
    return report


def inspect_attempts(jobs: Path, number: str, job_id: str) -> dict:
    """Check local billing evidence for a single job; clear is not provider confirmation."""
    if (not isinstance(number, str) or not re.fullmatch(r'DP[A-Za-z0-9_-]{1,48}', number)
            or not isinstance(job_id, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,64}', job_id)):
        raise ValueError('请指定完整 DP 单号和任务编号')
    prefix = hashlib.sha256(job_id.encode()).hexdigest()[:16] + '-'
    return _inspect_prefix(jobs, number, prefix)


def known_billing_clear(jobs: Path, number: str) -> bool:
    """Preflight a local start by order number. Unreadable attempts still need the claimed job id."""
    prefixes = {row['folder'].partition('-')[0] + '-' for row in history(jobs, number=number)}
    return all(_inspect_prefix(jobs, number, prefix)['billing'] == 'clear' for prefix in prefixes)


def _inspect_prefix(jobs, number, prefix):
    result = dict(billing='clear', stage=None, attempt=None, last='none')
    latest = None
    tasks, paid = set(), set()
    try:
        rules._validate_path(jobs, True)
        for work in jobs.iterdir():
            if not work.name.lower().startswith(prefix):
                continue
            if not re.fullmatch(prefix + '[a-z0-9_]{8}', work.name):
                raise ValueError('任务目录异常')
            stamp, row = _attempt(work, number)
            if row['orderNumber'] != number:
                raise ValueError('订单号与任务不一致')
            rank = stamp, row['attempt'] or 0
            if latest is None or rank > latest:
                latest = rank
                result.update(stage=row['stage'], attempt=row['attempt'], last=row['status'])
            for path in work.iterdir():
                name = path.name
                if re.fullmatch(r'pending-[a-f0-9]{64}\.txt', name):
                    # Synchronous channel keys differ from paid receipt keys, even on success.
                    rules._validate_path(path, False, min_size=0)
                    result['billing'] = 'pending'
                elif task := re.fullmatch(r'rh-task-([a-f0-9]{64})\.txt', name):
                    if not rules._read(work, name, min_size=0).strip():
                        result['billing'] = 'pending'
                    tasks.add(task[1])
                elif receipt := re.fullmatch(r'paid-([a-f0-9]{64})\.json', name):
                    _check_receipt(work, name)
                    paid.add(receipt[1])
                elif re.fullmatch(r'rh-task-[a-f0-9]{64}\.failed-[0-9]+\.txt', name):
                    rules._validate_path(path, False)
                elif name.lower().startswith(('pending-', 'rh-task-', 'paid-')):
                    raise ValueError('生图记录名称不完整')
        # A resumed RunningHub task may save its receipt in a later attempt.
        if tasks - paid:
            result['billing'] = 'pending'
    except (OSError, RuntimeError, ValueError, KeyError, TypeError, AttributeError, OverflowError):
        return dict(billing='unknown', stage=None, attempt=None, last='unknown')
    return result


def history(jobs: Path, *, number=None, failures=False, limit=None):
    """Return all attempts for one order or only orders whose latest local attempt failed."""
    if limit is not None and (type(limit) is not int or not 1 <= limit <= 50):
        raise ValueError('仅支持 1 至 50 条记录')
    if type(failures) is not bool or (number is None) != failures or (
            not failures and (not isinstance(number, str) or not NUMBER.fullmatch(number))):
        raise ValueError('请指定完整 DP 订单号或查询最近失败')
    try:
        rules._validate_path(jobs, True)
    except FileNotFoundError:
        return []
    attempts = []
    for work in jobs.iterdir():
        if not re.fullmatch(r'[a-f0-9]{16}-[a-z0-9_]{8}', work.name):
            continue
        try:
            stamp, row = _attempt(work, number)
        except (OSError, RuntimeError, ValueError, KeyError, TypeError, AttributeError, OverflowError):
            continue
        if failures or row['orderNumber'].casefold() == number.casefold():
            attempts.append((stamp, row))
    attempts.sort(key=lambda entry: (entry[0], entry[1]['attempt'] or 0), reverse=True)
    if not failures:
        return [row for _, row in attempts[:limit]]
    latest = {}
    for _, row in attempts:
        latest.setdefault(row['orderNumber'].casefold(), row)
    return [row for row in latest.values() if row['status'] in ('failed', 'question')][:(limit or 10)]
