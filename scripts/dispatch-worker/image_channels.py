"""Development station image routing. No credentials in project files or child environments."""
import base64
import getpass
import io
import json
import math
import os
import re
import ssl
import subprocess
import sys
import time
import uuid

import httpx
from PIL import Image, ImageOps

import artwork
from artwork import IMAGE_MODEL, Manual


BASE = 'https://yanzu.org'
CATALOG_TIMEOUT = 15
GPT = 'visual-design.yanzu.gpt-image'
GOOGLE = 'visual-design.yanzu.google-image'
RH = 'visual-design.runninghub.api'
LABELS = {GPT: 'GPT 生图', GOOGLE: '谷歌生图', RH: 'RunningHub'}
PROFILES = ('primary', 'rh-gpt', 'rh-google', 'rh-both')
# Only map recognized aliases for the requested model. Never substitute another generation.
ALIASES = {IMAGE_MODEL: (IMAGE_MODEL, 'gpt-image-2.5-sunburst'), 'nano-banana-3': ('gemini-nano-banana-3', 'nano-banana-3'),
           'nano-banana-pro': ('gemini-3-pro-image', 'gemini-3-pro-image-preview', 'nano-banana-pro')}
_verified = {}


def profile():
    selected = os.environ.get('DISPATCH_IMAGE_CHANNELS')
    if (selected not in PROFILES or os.environ.get('DISPATCH_DEV_TRIAL') != '1' or
            os.environ.get('DISPATCH_SITE_URL') not in ('http://127.0.0.1:5001', 'https://192.168.31.220:5002')):
        raise Manual('生图通道仅可在指定开发画师中启用，请核对启动配置')
    return selected


def provider(model):
    family = 'gpt' if model == IMAGE_MODEL else 'google'
    if profile() in ('rh-both', 'rh-' + family):
        return 'runninghub'
    return 'yanzu-' + family


def route(model, mode):
    channel = provider(model)
    if mode == 'layers' or channel == 'runninghub':
        return 'runninghub', model
    if model not in _verified:
        raise Manual('所选生图模型尚未通过本次通道核验，未提交生成')
    return channel, _verified[model]


def account():
    return os.environ.get('DISPATCH_KEYCHAIN_ACCOUNT', getpass.getuser())


def present(service):
    if sys.platform == 'darwin':
        # Metadata only. No password prompt or secret returned during a local status check.
        return subprocess.run(['/usr/bin/security', 'find-generic-password', '-a', account(), '-s', service],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10).returncode == 0
    try:
        return bool(artwork.keychain(service))
    except Manual:
        return False


def validate_pair(data):
    return (isinstance(data, dict) and set(data) == {'gpt', 'google'} and
            all(isinstance(value, str) and re.fullmatch(r'sk-[A-Za-z0-9_-]{16,192}', value)
                for value in data.values()) and data['gpt'] != data['google'])


def _existing_windows_key(service):
    import win32cred
    import pywintypes
    # A failed read must not be mistaken for permission to replace an existing entry.
    try:
        win32cred.CredRead(service, win32cred.CRED_TYPE_GENERIC)
    except pywintypes.error as error:
        if getattr(error, 'winerror', None) == 1168 or error.args[:1] == (1168,):  # ERROR_NOT_FOUND
            return None
        raise Manual('无法核对 Windows 凭据管理器，已停止导入') from None
    return artwork.keychain(service)


def _write_windows_text(service, value, persist):
    import win32cred
    # pywin32 311 takes Unicode on write but returns bytes on read.
    win32cred.CredWrite(dict(Type=win32cred.CRED_TYPE_GENERIC, TargetName=service,
                             CredentialBlob=value, UserName='Zaomeng', Persist=persist), 0)


def check_windows_store():
    import win32cred
    import pywintypes
    # Check the native conversion before consuming a one-time Mac approval.
    target = 'Zaomeng.Trial.Check.' + uuid.uuid4().hex
    sample = 'zaomeng-local-check'
    try:
        _write_windows_text(target, sample, win32cred.CRED_PERSIST_SESSION)
        try:
            if artwork.keychain(target) != sample:
                raise Manual('读取不符')
        finally:
            win32cred.CredDelete(target, win32cred.CRED_TYPE_GENERIC)
    except (pywintypes.error, TypeError, ValueError, Manual):
        raise Manual('Windows 凭据读写自检未通过，未请求 Mac 授权。请检查当前 Windows 用户的凭据管理器。') from None
    print('Windows 凭据读写自检通过，临时测试项已清除。', flush=True)


def _save_windows_key(service, value):
    import win32cred
    import pywintypes
    try:
        _write_windows_text(service, value, win32cred.CRED_PERSIST_LOCAL_MACHINE)
    except (pywintypes.error, TypeError, ValueError):
        raise Manual(LABELS[service] + ' 未保存，请检查 Windows 凭据管理器') from None
    if artwork.keychain(service) != value:
        raise Manual(LABELS[service] + ' 读取校验失败')


def import_pair(fetch):
    if sys.platform != 'win32':
        raise Manual('仅可在已配对的 Windows 开发机导入')
    slots = {'gpt': GPT, 'google': GOOGLE}
    try:
        current = {name: _existing_windows_key(service) for name, service in slots.items()}
    except ImportError:
        raise Manual('Windows 凭据读取需要 pywin32，请先核对试运行环境') from None
    if None not in current.values():
        if not validate_pair(current):
            raise Manual('请核对 Windows 已有的两项凭据，未覆盖')
        print('GPT 和谷歌生图凭据已就绪，沿用本机配置，未连接 Mac。')
        return 0

    raw = fetch()
    try:
        # Preserve duplicate object keys until the two-field check is complete.
        fields = json.loads(raw.decode('utf-8'), object_pairs_hook=tuple)
        pair = dict(fields) if isinstance(fields, tuple) and len(fields) == 2 else None
    except (ValueError, RecursionError):
        pair = None
    if not validate_pair(pair):
        raise Manual('生图凭据格式不正确，请重新启动配置。')

    def needs_write(name):
        value = _existing_windows_key(slots[name])
        if value is not None and value != pair[name]:
            raise Manual('Windows 已有不同的生图凭据，未覆盖，请先核对凭据管理器。')
        return value is None

    # Reject conflicts in either slot before writing, then recheck each destination.
    for name in slots:
        needs_write(name)
    for name, service in slots.items():
        if needs_write(name):
            _save_windows_key(service, pair[name])
    print('GPT 和谷歌生图凭据已保存并读回核对，未接单或生图。')
    return 0


def configure_keys():
    if not sys.stdin.isatty() or sys.platform not in ('darwin', 'win32'):
        raise Manual('请在本机交互终端中配置凭据')
    print('只保存到本机系统凭据库。输入不显示，不要把密钥粘贴到命令行或聊天。', flush=True)
    for service, label in LABELS.items():
        if present(service):
            if service == RH:
                print('沿用本机已有的 RunningHub 凭据。')
                continue
            if input(f'{label} 已存在。替换？[y/N] ').lower() != 'y':
                continue
        if sys.platform == 'darwin':
            print(f'{label}：请按系统提示输入并确认密钥。', flush=True)
            # -w must be the last argument so security prompts without exposing the value in argv.
            command = ['/usr/bin/security', 'add-generic-password', '-U', '-a', account(), '-s', service, '-w']
            if subprocess.run(command).returncode or not present(service):
                raise Manual(label + ' 未保存，请检查登录钥匙串')
        else:
            value = getpass.getpass(label + '（留空跳过）：').strip()
            if not value:
                continue
            if not value.isascii() or not value.isprintable() or ' ' in value or len(value) > 1024:
                raise Manual(label + ' 格式不正确')
            _save_windows_key(service, value)
    print('配置结束，未发送密钥或领取订单。')
    return 0


def preflight():
    required = {RH if provider(IMAGE_MODEL) == 'runninghub' else GPT,
                RH if provider('nano-banana-3') == 'runninghub' else GOOGLE}
    ready = True
    for service, label in LABELS.items():
        exists = present(service)
        print(label + ('（本轮必需）' if service in required else '（未选用或辅助）') +
              ('：已配置，未验证授权' if exists else '：未配置'))
        if service in required and not exists:
            ready = False
    return ready


def headers(service):
    if service not in (GPT, GOOGLE):
        raise Manual('不允许将其他服务的凭据发送至生图主通道')
    value = artwork.keychain(service)
    if not value or not value.isascii() or not value.isprintable() or ' ' in value:
        raise Manual(LABELS[service] + ' 凭据格式错误')
    return {'Authorization': 'Bearer ' + value} if service == GPT else {'x-goog-api-key': value}


def response_json(response, limit):
    if response.status_code != 200:
        raise Manual(f'服务返回 HTTP {response.status_code}')
    body = bytearray()
    for chunk in response.iter_bytes():
        if len(body) + len(chunk) > limit:
            raise Manual('服务回执超出大小限制')
        body.extend(chunk)
    data = json.loads(body)
    if not isinstance(data, dict) or data.get('error'):
        raise Manual('服务回执无效')
    return data


def reset_models():
    _verified.clear()


class CatalogError(Manual):
    def __init__(self, issue, message):
        super().__init__(message)
        self.issue = issue


def _catalog_page(client, endpoint, auth, token):
    params = {'pageToken': token} if token else None
    with client.stream('GET', BASE + endpoint, headers=auth, params=params) as response:
        if response.status_code != 200:
            raise CatalogError(f'http-{response.status_code}', f'服务返回 HTTP {response.status_code}')
        try:
            return response_json(response, 2 << 20)
        except Manual as exc:
            raise CatalogError('bad-catalog', str(exc)) from None
        except json.JSONDecodeError:
            if response.headers.get('content-type', '').lower().startswith('text/html'):
                raise CatalogError('html', '模型列表接口返回了网页') from None
            raise


def _catalog_names(client, endpoint, service, model):
    auth = headers(service)
    names, unreported, rejected, seen = set(), set(), set(), set()
    token, unknown, unsupported = None, False, False
    deadline = time.monotonic() + 45
    retried = False
    while True:
        try:
            catalog = _catalog_page(client, endpoint, auth, token)
        except (httpx.ConnectTimeout, httpx.ReadTimeout):
            # One extra GET per catalog, on the same page and within the original pagination budget.
            if retried or deadline - time.monotonic() < CATALOG_TIMEOUT:
                raise
            retried = True
            continue
        items = catalog.get('data' if service == GPT else 'models')
        if not isinstance(items, list):
            raise CatalogError('bad-catalog', '模型列表格式不符')
        for entry in items:
            if not isinstance(entry, dict):
                continue
            name = entry.get('id' if service == GPT else 'name')
            if not isinstance(name, str):
                continue
            name = name.removeprefix('models/')
            if service == GOOGLE:
                # This gateway uses both an absent field and JSON null for an unreported
                # capability. Exact catalog membership is not a successful generation.
                methods = entry.get('supportedGenerationMethods')
                if methods is None:
                    unreported.add(name)
                    continue
                if not isinstance(methods, list) or not all(isinstance(m, str) for m in methods):
                    unknown |= name in ALIASES[model]
                    rejected.add(name)
                    continue
                if 'generateContent' not in methods:
                    unsupported |= name in ALIASES[model]
                    rejected.add(name)
                    continue
            names.add(name)
        token = catalog.get('nextPageToken') if service == GOOGLE else None
        if token is None or token == '':
            break
        # Finish the catalog before resolving aliases; page order must not affect billing identifiers.
        if (not isinstance(token, str) or not token.isprintable() or len(token) > 2048 or
                token in seen or len(seen) >= 7 or time.monotonic() >= deadline):
            raise CatalogError('catalog-incomplete', '模型列表分页异常或超限，未完成检查')
        seen.add(token)
    # A partial duplicate must not undo an explicit restriction on the same model.
    names -= rejected
    unreported -= rejected | names
    names.update(unreported)
    if names.isdisjoint(ALIASES[model]):
        if unsupported:
            raise CatalogError('method-unsupported', '目标型号已列出，但能力列表不含 generateContent')
        if unknown:
            raise CatalogError('methods-unknown', '目标型号已列出，但能力字段格式异常')
    return names, unreported


def _catalog_issue(error):
    if isinstance(error, CatalogError):
        return error.issue
    if isinstance(error, httpx.TimeoutException):
        return 'timeout'
    if isinstance(error, httpx.ConnectError):
        if isinstance(error.__cause__, ssl.SSLError) or 'CERTIFICATE' in str(error).upper():
            return 'transport'
        return 'connect'
    if isinstance(error, httpx.HTTPError):
        return 'transport'
    if isinstance(error, (json.JSONDecodeError, UnicodeDecodeError)):
        return 'not-json'
    if isinstance(error, (Manual, subprocess.SubprocessError)):
        return 'local-config'
    return 'invalid'


def check_models(diagnostics=None):
    """Read only the two selected model catalogs, never issue a generation or list other accounts."""
    reset_models()
    ready = True
    for model, service, endpoint in ((IMAGE_MODEL, GPT, '/v1/models'), ('nano-banana-3', GOOGLE, '/v1beta/models')):
        family = 'gpt' if service == GPT else 'google'
        if provider(model) == 'runninghub':
            try:
                if not artwork.keychain(RH):
                    raise Manual('凭据为空')
                print(LABELS[service] + '：选用 RunningHub，未验证远端授权。')
            except Manual:
                print('RunningHub 凭据不可读。')
                ready = False
            continue
        try:
            with httpx.Client(trust_env=False, timeout=CATALOG_TIMEOUT, follow_redirects=False) as client:
                names, unreported = _catalog_names(client, endpoint, service, model)
            for key in ([model] if service == GPT else [model, 'nano-banana-pro']):
                actual = next((n for n in ALIASES[key] if n in names), None)
                if actual:
                    _verified[key] = actual
                    note = '（目录未标注生成能力，未实测生成）' if actual in unreported else ''
                    print(LABELS[service] + '：列表包含 ' + actual + note)
            if model not in _verified:
                raise CatalogError('missing-model', '列表未确认 ' + model + '，请核对套餐及模型名')
            if diagnostics is not None:
                diagnostics[family] = 'listed-only' if _verified[model] in unreported else 'ok'
        except (Manual, httpx.HTTPError, ValueError, TypeError, subprocess.SubprocessError) as error:
            issue = _catalog_issue(error)
            if diagnostics is not None:
                diagnostics[family] = issue
            reason = str(error) if isinstance(error, Manual) else {
                'timeout': '请求模型列表超时', 'connect': '连接模型服务失败', 'transport': '网络传输异常',
                'not-json': '模型列表不是有效 JSON', 'invalid': '模型列表解析失败'}.get(issue, '检查失败')
            print(LABELS[service] + '：' + reason)
            ready = False
    if not ready:
        reset_models()
    return ready


def reference_png(image):
    ref = image.copy()
    ref.thumbnail((2048, 2048), Image.Resampling.LANCZOS)
    stream = io.BytesIO()
    ref.save(stream, 'PNG')
    return stream.getvalue()


def edit_payload(model, refs, prompt, size, background, thinking):
    if background not in ('auto', 'opaque', 'transparent') or thinking not in ('minimal', 'medium', 'high'):
        raise Manual('临摹背景或思考档位不正确')
    if model in ALIASES[IMAGE_MODEL]:
        files = [('image' if len(refs) == 1 else 'image[]', (f'input-{i}.png', reference_png(ref), 'image/png'))
                 for i, ref in enumerate(refs)]
        data = dict(model=model, prompt=prompt, size=size, n='1', quality='high', output_format='png')
        if background != 'auto':
            data['background'] = background
        return GPT, '/v1/images/edits', dict(data=data, files=files)
    w, h = map(int, size.split('x'))
    ratios = [(1,1),(2,3),(3,2),(3,4),(4,3),(4,5),(5,4),(9,16),(16,9),(21,9)]
    if model in ALIASES['nano-banana-3']:
        ratios.extend([(1,4),(4,1),(1,8),(8,1)])
    a, b = min(ratios, key=lambda pair: abs(math.log((w/h)/(pair[0]/pair[1]))))
    config = {'responseModalities': ['IMAGE'], 'imageConfig': {'aspectRatio': f'{a}:{b}', 'imageSize': '2K'}}
    if model in ALIASES['nano-banana-3']:
        config['thinkingConfig'] = {'thinkingLevel': thinking.upper()}
        config['imageConfig']['background'] = background.upper()
    elif background == 'transparent':
        raise Manual('请改用支持透明输出的临摹模型')
    elif background == 'opaque':
        prompt += '\n保留完整实色底，不要透明或镂空。'
    parts = [{'inlineData': {'mimeType':'image/png', 'data':base64.b64encode(reference_png(ref)).decode('ascii')}}
             for ref in refs]
    parts.append({'text': prompt})
    body = {'contents': [{'role': 'user', 'parts': parts}], 'generationConfig': config}
    return GOOGLE, f'/v1beta/models/{model}:generateContent', dict(json=body)


def parse_image(data, service, background):
    if service == GPT:
        item, = data['data']
        encoded = item['b64_json']
    else:
        candidate, = data['candidates']
        if candidate.get('finishReason', 'STOP') != 'STOP':
            raise Manual('服务未正常完成出图')
        part, = [p['inlineData'] for p in candidate['content']['parts'] if 'inlineData' in p and not p.get('thought')]
        encoded = part['data']
    with Image.open(io.BytesIO(base64.b64decode(encoded, validate=True)), formats=('PNG', 'JPEG', 'WEBP')) as source:
        if min(source.size) < 8 or source.width * source.height > artwork.MAX_PIXELS or getattr(source, 'n_frames', 1) != 1:
            raise Manual('临摹回图尺寸或帧数异常')
        image = ImageOps.exif_transpose(source).convert('RGBA')
    validate_alpha(image, background)
    return image


def validate_alpha(image, background):
    low, high = image.getchannel('A').getextrema() if 'A' in image.getbands() else (255, 255)
    if high == 0 or (background == 'transparent' and low == 255) or (background == 'opaque' and low != 255):
        raise Manual('回图透明度与要求不符，请人工核对，未自动重试')


def edit(model, refs, prompt, size, background, thinking, pending):
    channel, actual = route(model, 'single')
    if channel == 'runninghub':
        raise Manual('选定的备用通道不能使用主通道凭据')
    service, path, options = edit_payload(actual, refs, prompt, size, background, thinking)
    auth = headers(service)
    # Synchronous edits have no pollable task id. Keep the marker until the paid receipt is durable.
    try:
        pending.touch(exist_ok=False)
    except FileExistsError:
        raise Manual('请先核对上次任务状态，已阻止重复提交') from None
    try:
        with httpx.Client(trust_env=False, timeout=600, follow_redirects=False) as client:
            with client.stream('POST', BASE + path, headers=auth, **options) as response:
                if response.status_code in (400, 401, 403, 404, 413, 415, 422, 429):
                    pending.unlink()
                    raise Manual(f'生图请求被拒绝（HTTP {response.status_code}），请核对通道或参数')
                data = response_json(response, 112 << 20)
        return parse_image(data, service, background)
    except (httpx.HTTPError, ValueError, KeyError, IndexError, TypeError, AttributeError, OSError, Image.DecompressionBombError):
        raise Manual('未获得可验证的生图回执，请核对上游任务及扣费，已阻止自动重试') from None
