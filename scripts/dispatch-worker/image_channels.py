"""Station image routing. No credentials in project files or child environments."""
import base64
import getpass
import io
import json
import math
import os
from pathlib import Path
import re
import ssl
import subprocess
import sys
import time
import uuid

import httpx
from PIL import Image, ImageOps

import artwork
from artwork import IMAGE_MODEL, Manual, NotSubmitted


BASE = 'https://yanzu.org'
CATALOG_TIMEOUT = 15
GPT = 'visual-design.yanzu.gpt-image'
GOOGLE = 'visual-design.yanzu.google-image'
RH = 'visual-design.runninghub.api'
FLUX = 'flux-3-image'
FLUX_CHANNEL = 'runninghub-flux'
RH_CHANNEL = 'runninghub-image'
LABELS = {GPT: 'GPT 生图', GOOGLE: '谷歌生图', RH: 'RunningHub'}
PROFILES = ('primary', 'rh-gpt', 'rh-google', 'rh-both')
# Only map recognized aliases for the requested model. Never substitute another generation.
ALIASES = {IMAGE_MODEL: (IMAGE_MODEL, 'gpt-image-2.5-sunburst'), 'nano-banana-3': ('gemini-nano-banana-3', 'nano-banana-3'),
           'nano-banana-pro': ('gemini-3-pro-image', 'gemini-3-pro-image-preview', 'nano-banana-pro'), FLUX: (FLUX,)}
_verified = {}


def production_option(name):
    # Only an operator outside the project and order sandboxes can enable these.
    from windows_service import validate_file
    if os.environ.get('DISPATCH_PRODUCTION_STATION') != '1':
        return False
    path = Path(__file__).resolve().parents[2] / 'production-artwork.json'
    try:
        validate_file(path)
        if path.stat().st_size > 256:
            return False
        options = json.loads(path.read_bytes())
        return (isinstance(options, dict) and set(options) <= {'localRetry', FLUX, 'runninghubImages'} and
                all(type(v) is bool for v in options.values()) and options.get(name) is True)
    except (OSError, RuntimeError, ValueError, RecursionError):
        return False


def flux_available():
    return (production_option(FLUX) or production_option('runninghubImages')) and profile() == 'primary' and present(RH)


def station_models():
    models = [key for key in ('nano-banana-3', IMAGE_MODEL) if key in _verified]
    if flux_available():
        from runninghub_images import TOOLS
        models.extend(TOOLS if production_option('runninghubImages') else (FLUX,))
    return models


def check_production_station():
    base = Path(__file__).resolve().parents[1]
    if (sys.platform != 'win32' or os.environ.get('DISPATCH_PRODUCTION_STATION') != '1' or
            base.name != 'production' or Path(__file__).resolve() != base/'worker/image_channels.py' or
            os.environ.get('DISPATCH_SITE_URL') != 'https://zaomengai.icu' or
            os.environ.get('DISPATCH_WORK_DIR') != str(base/'jobs') or
            os.environ.get('DISPATCH_CODEX_PROJECT') != str(base/'project') or
            any(key in os.environ for key in ('DISPATCH_IMAGE_CHANNELS', 'DISPATCH_DEV_TRIAL',
                'DISPATCH_LAN_CA_FILE', 'DISPATCH_RESIDENT_TEST', 'DISPATCH_WORKER_TOKEN'))):
        raise Manual('正式画师必须使用独立安装、正式站和本机凭据，不能继承开发配置')


def profile():
    selected = os.environ.get('DISPATCH_IMAGE_CHANNELS')
    if 'DISPATCH_PRODUCTION_STATION' in os.environ:
        check_production_station()
        return 'primary'
    if 'DISPATCH_RESIDENT_TEST' in os.environ:
        if (sys.platform != 'win32' or os.environ['DISPATCH_RESIDENT_TEST'] != '1' or selected != 'primary' or
                os.environ.get('DISPATCH_SITE_URL') != 'http://127.0.0.1:5016' or 'DISPATCH_DEV_TRIAL' in os.environ):
            raise Manual('常驻开发验收仅使用 Windows 独立站的双主通道')
        return selected
    if (selected not in PROFILES or os.environ.get('DISPATCH_DEV_TRIAL') != '1' or
            os.environ.get('DISPATCH_SITE_URL') not in ('http://127.0.0.1:5001', 'https://192.168.31.220:5002')):
        raise Manual('生图通道仅可在指定开发画师中启用，请核对启动配置')
    return selected


def provider(model):
    if model == FLUX or model not in ALIASES:
        if model not in station_models():
            raise NotSubmitted('所选图片工具未启用或缺少独立凭据，未提交请求')
        return FLUX_CHANNEL if model == FLUX else RH_CHANNEL
    family = 'gpt' if model == IMAGE_MODEL else 'google'
    if profile() in ('rh-both', 'rh-' + family):
        return 'runninghub'
    return 'yanzu-' + family


def route(model, mode):
    channel = provider(model)
    if channel in (FLUX_CHANNEL, RH_CHANNEL) and mode == 'single':
        return channel, model
    if ('DISPATCH_RESIDENT_TEST' in os.environ or 'DISPATCH_PRODUCTION_STATION' in os.environ) and (
            mode != 'single' or model not in (IMAGE_MODEL, 'nano-banana-3')):
        raise Manual('常驻画师仅使用已启用的图片工具单图绘制，分层由 Photoshop 完成')
    if mode == 'layers' or channel == 'runninghub':
        return 'runninghub', model
    if model not in _verified:
        raise NotSubmitted('所选生图模型尚未通过本次通道核验，未提交生成')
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


def _bounded_object(response, limit):
    body = bytearray()
    for chunk in response.iter_bytes():
        if len(body) + len(chunk) > limit:
            raise Manual('服务回执超出大小限制')
        body.extend(chunk)
    data = json.loads(body)
    if not isinstance(data, dict):
        raise Manual('服务回执无效')
    return data


def response_json(response, limit):
    if response.status_code != 200:
        raise Manual(f'服务返回 HTTP {response.status_code}')
    data = _bounded_object(response, limit)
    if data.get('error'):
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


def check_models(diagnostics=None, *, independent=False, missing_only=False):
    """Read only the two selected model catalogs, never issue a generation or list other accounts."""
    if missing_only:
        if not independent:
            raise ValueError('Only independent production catalogs can be refreshed')
        check_production_station()
    else:
        reset_models()
    ready = True
    for model, service, endpoint in ((IMAGE_MODEL, GPT, '/v1/models'), ('nano-banana-3', GOOGLE, '/v1beta/models')):
        if missing_only and model in _verified:
            continue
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
    if independent:
        check_production_station()
        return bool(station_models())
    if not ready:
        reset_models()
    return ready


def reference_png(image):
    ref = image.copy()
    ref.thumbnail((2048, 2048), Image.Resampling.LANCZOS)
    if 'DISPATCH_RESIDENT_TEST' in os.environ or 'DISPATCH_PRODUCTION_STATION' in os.environ:
        ref.info.pop('exif', None)  # Orientation was applied by raster(); preserve the color profile.
    stream = io.BytesIO()
    ref.save(stream, 'PNG')
    return stream.getvalue()


def google_aspect_ratio(model, size):
    w, h = map(int, size.split('x'))
    ratios = [(1,1),(2,3),(3,2),(3,4),(4,3),(4,5),(5,4),(9,16),(16,9),(21,9)]
    if model in ALIASES['nano-banana-3']:
        ratios.extend([(1,4),(4,1),(1,8),(8,1)])
    a, b = min(ratios, key=lambda pair: abs(math.log((w/h)/(pair[0]/pair[1]))))
    return f'{a}:{b}'


def edit_payload(model, refs, prompt, size, background, thinking):
    if background not in ('auto', 'opaque', 'transparent') or thinking not in ('minimal', 'medium', 'high'):
        raise Manual('临摹背景或思考档位不正确')
    if model in ALIASES[IMAGE_MODEL]:
        files = [('image' if len(refs) == 1 else 'image[]', (f'input-{i}.png', reference_png(ref), 'image/png'))
                 for i, ref in enumerate(refs)]
        data = dict(model=model, prompt=prompt, size=size, n='1', quality='high', output_format='png',
                    response_format='b64_json')
        if background != 'auto':
            data['background'] = background
        return GPT, '/v1/images/edits', dict(data=data, files=files)
    config = {'responseModalities': ['IMAGE'], 'imageConfig': {'aspectRatio': google_aspect_ratio(model, size), 'imageSize': '2K'}}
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


def _reject_image(receipt, code):
    if receipt is not None:
        receipt['errorCode'] = code
    raise Manual(f'生图回执未通过核验（{code}），请核对回图和账单，未自动重试')


def _encoded_image(data, service, receipt):
    if service == GPT:
        items = data.get('data')
        if not isinstance(items, list) or not items:
            _reject_image(receipt, 'missing-image')
        if len(items) != 1:
            _reject_image(receipt, 'image-count')
        item = items[0]
        if not isinstance(item, dict):
            _reject_image(receipt, 'invalid-item')
        encoded = item.get('b64_json')
        if not encoded and item.get('url'):
            encoded = item['url']
            if not isinstance(encoded, str) or not encoded.lstrip().lower().startswith('data:'):
                _reject_image(receipt, 'url-only')
    else:
        items = data.get('candidates')
        if not isinstance(items, list) or len(items) != 1 or not isinstance(items[0], dict):
            _reject_image(receipt, 'candidate-count')
        candidate = items[0]
        if candidate.get('finishReason', 'STOP') != 'STOP':
            _reject_image(receipt, 'incomplete-image')
        content = candidate.get('content')
        parts = content.get('parts') if isinstance(content, dict) else None
        if not isinstance(parts, list) or not all(isinstance(p, dict) for p in parts):
            _reject_image(receipt, 'missing-image')
        images = [p['inlineData'] for p in parts if 'inlineData' in p and not p.get('thought')]
        if len(images) != 1 or not isinstance(images[0], dict):
            _reject_image(receipt, 'image-count' if images else 'missing-image')
        encoded = images[0].get('data')
    if not isinstance(encoded, str) or not encoded.strip():
        _reject_image(receipt, 'missing-image')
    encoded = encoded.strip()
    if encoded[:5].lower() == 'data:':
        prefix, comma, encoded = encoded.partition(',')
        if not comma or not re.fullmatch(r'data:image/(?:png|jpe?g|webp);base64', prefix, re.I):
            _reject_image(receipt, 'unsupported-format')
    try:
        return base64.b64decode(encoded.encode('ascii').translate(None, b' \t\r\n'), validate=True)
    except ValueError:
        _reject_image(receipt, 'invalid-base64')


def parse_image(data, service, background, *, receipt=None):
    raw = _encoded_image(data, service, receipt)
    try:
        with Image.open(io.BytesIO(raw), formats=('PNG', 'JPEG', 'WEBP')) as source:
            if min(source.size) < 8 or source.width * source.height > artwork.MAX_PIXELS or getattr(source, 'n_frames', 1) != 1:
                _reject_image(receipt, 'invalid-size-or-frames')
            image = ImageOps.exif_transpose(source).convert('RGBA')
    except (ValueError, SyntaxError, OSError, Image.DecompressionBombError):
        _reject_image(receipt, 'invalid-image')
    validate_alpha(image, background, receipt=receipt)
    return image


def validate_alpha(image, background, *, receipt=None):
    low, high = image.getchannel('A').getextrema() if 'A' in image.getbands() else (255, 255)
    if high == 0 and receipt is not None:
        _reject_image(receipt, 'empty-image')
    if high == 0 or (background == 'transparent' and low == 255) or (background == 'opaque' and low != 255):
        if receipt is None:
            raise Manual('回图透明度与要求不符，请人工核对，未自动重试')
        # Only a visible drawing qualifies for a paid quality revision.
        receipt['alphaMismatch'] = True


def _receipt_id(*values):
    for value in values:
        if (isinstance(value, str) and re.fullmatch(r'[a-zA-Z0-9_:.\-]{6,128}', value)
                and not value.lower().startswith('sk-')):
            return value


def _usage_receipt(record, data):
    identifier = _receipt_id(data.get('request_id'), data.get('responseId'), data.get('id'))
    if identifier and record.setdefault('requestId', identifier) != identifier:
        record['bodyRequestId'] = identifier
    # An upstream version string may differ from the advertised gateway alias.
    for key, name in (('model','returnedModel'), ('modelVersion','returnedModelVersion')):
        value = data.get(key)
        if (isinstance(value, str) and re.fullmatch(r'(?:models/)?[a-zA-Z0-9_:.\-]{1,128}', value)
                and not value.lower().split('/')[-1].startswith('sk-')):
            record[name] = value
    usage, price, amounts = {}, {}, []
    price_fields = ('cost_usd', 'total_cost_usd', 'cost', 'total_cost')
    price_unconfirmed = False
    for source in (data.get('usage'), data.get('usageMetadata')):
        if not isinstance(source, dict):
            continue
        # Keep unitless cost or quota as local evidence, but do not report it as USD.
        for name in ('input_tokens', 'output_tokens', 'total_tokens', 'promptTokenCount', 'candidatesTokenCount',
                     'totalTokenCount', 'thoughtsTokenCount', 'quota', 'cost', 'total_cost'):
            value = source.get(name)
            if type(value) in (float, int) and 0 <= value <= 10**12:
                usage[name] = value
        units = {name: source[name] for name in ('currency', 'cost_currency') if name in source}
        if any(unit not in ('USD', 'usd') for unit in units.values()):
            price_unconfirmed = True
        declared = {name: source[name] for name in price_fields if name in source}
        if declared:
            if (not units and not any(name in declared for name in price_fields[:2])) or any(
                    type(amount) not in (float, int) or not 0 <= amount <= 10**12 for amount in declared.values()):
                price_unconfirmed = True
            amounts.extend(declared.values())
            price.update(declared)
            price.update(dict.fromkeys(units, 'USD'))
    # Resolve each source's currency before merging; never let one amount overwrite a conflicting one.
    if amounts and not price_unconfirmed and all(amount == amounts[0] for amount in amounts):
        usage.update(price)
    if usage:
        record['usage'] = usage


REFUSALS = {'copyright': '版权限制', 'content-policy': '内容限制', 'restricted': '请求受限，原因未明'}


def _refusal(data, status):
    # Only classify structured codes, never echoed prompts or provider error text.
    if status not in (200, 400, 403, 422, 451):
        return None
    error = data.get('error')
    if isinstance(error, dict):
        for field in ('code', 'type', 'status'):
            reason = str(error.get(field, '')).lower()
            if reason in ('copyright', 'copyright_violation', 'copyright_infringement'):
                return 'copyright'
            if reason in ('content_policy_violation', 'content_filter', 'image_moderation_blocked'):
                return 'content-policy'
    feedback, items = data.get('promptFeedback'), data.get('candidates')
    if isinstance(feedback, dict) and feedback.get('blockReason') in ('SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST'):
        return 'content-policy'
    if (isinstance(items, list) and len(items) == 1 and isinstance(items[0], dict) and
            items[0].get('finishReason') in ('SAFETY', 'IMAGE_SAFETY', 'PROHIBITED_CONTENT',
                                             'IMAGE_PROHIBITED_CONTENT', 'RECITATION', 'IMAGE_RECITATION')):
        return 'content-policy'
    return 'restricted' if status == 451 else None


def _small_error(response):
    body = bytearray()
    try:
        for chunk in response.iter_bytes(chunk_size=4096):
            if len(body) + len(chunk) > 16384:
                return None
            body.extend(chunk)
        data = json.loads(body)
        return data if isinstance(data, dict) else None
    except (httpx.HTTPError, ValueError, RecursionError):
        return None


def _has_task_field(data):
    parts = [data]
    while parts:
        part = parts.pop()
        if isinstance(part, dict):
            if any(key.lower().replace('_', '') == 'taskid' for key in part):
                return True
            parts.extend(part.values())
        elif isinstance(part, list):
            parts.extend(part)
    return False


def _check_refusal(data, receipt):
    reason = _refusal(data, receipt['httpStatus'])
    if (reason or receipt['httpStatus'] != 200) and _has_task_field(data):
        receipt['errorCode'] = 'possible-task'
        raise Manual('生图回执含任务字段，请核对任务和费用')
    if reason:
        receipt['errorCode'] = reason
        raise Manual(f"生图服务返回 HTTP {receipt['httpStatus']}（{REFUSALS[reason]}），本单待核账")


def _resident_response(response, pending, receipt, actual):
    # Keep `model` for old receipt readers. Neither requested field asserts what the provider ran.
    receipt.update(model=actual, requestedModel=actual, httpStatus=response.status_code)
    identifier = _receipt_id(response.headers.get('x-oneapi-request-id'), response.headers.get('x-request-id'))
    if identifier:
        receipt['requestId'] = identifier
    with pending.open('w', encoding='ascii') as out:
        json.dump(receipt, out)
        out.flush()
        os.fsync(out.fileno())
    if response.status_code != 200:
        receipt['errorCode'] = 'http-error'
        if response.status_code in (400, 403, 422, 451):
            data = _small_error(response)
            if data is None:
                receipt['errorCode'] = 'invalid-error'
                raise Manual(f'生图服务返回 HTTP {response.status_code}，错误回执不完整，请核对任务和费用')
            _usage_receipt(receipt, data)
            _check_refusal(data, receipt)
        raise Manual(f'生图服务返回 HTTP {response.status_code}，请核对回执和账单')
    # A paid payload belongs only in this job's private directory, never the design or logs.
    # The caller removes it only after both the PNG and paid receipt are durable.
    path = pending.with_suffix('.response.json')
    flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, 'O_BINARY', 0)
    try:
        with os.fdopen(os.open(path, flags, 0o600), 'wb') as out:
            for chunk in response.iter_bytes():
                if out.tell() + len(chunk) > 112 << 20:
                    _reject_image(receipt, 'oversized-response')
                out.write(chunk)
            out.flush()
            os.fsync(out.fileno())
        data = json.loads(path.read_bytes())
    except (ValueError, RecursionError):
        _reject_image(receipt, 'invalid-json')
    except httpx.HTTPError:
        _reject_image(receipt, 'incomplete-response')
    except OSError:
        _reject_image(receipt, 'response-storage')
    if not isinstance(data, dict):
        _reject_image(receipt, 'invalid-envelope')
    _usage_receipt(receipt, data)
    _check_refusal(data, receipt)
    if data.get('error'):
        _reject_image(receipt, 'provider-error')
    return data


def valid_rh_task(task):
    return isinstance(task, str) and re.fullmatch(r'[1-9][0-9]{5,31}', task) is not None


def station_rh_edit(model, refs, prompt, pending, receipt, billing):
    """One operator-enabled RunningHub task; never substitute a Yanzu key or retry a POST."""
    from project_files import write_json
    from runninghub_images import TOOLS
    if model not in TOOLS or route(model, 'single')[0] not in (FLUX_CHANNEL, RH_CHANNEL):
        raise NotSubmitted('图片工具未启用，未提交生成')
    tool = TOOLS[model]
    try:
        tool.payload(prompt, refs)
    except ValueError as exc:
        raise NotSubmitted(str(exc)) from None
    api = 'https://www.runninghub.ai/openapi/v2'
    auth = {'Authorization': 'Bearer ' + artwork.keychain(RH)}
    urls = []
    with httpx.Client(trust_env=False, timeout=90, follow_redirects=False) as client:
        for ref in refs:
            content = reference_png(ref)
            if len(content) > tool.max_mb * (1 << 20):
                raise NotSubmitted(f'单张参考图超过 {tool.max_mb} MB，请裁剪后再选，未提交生成')
            try:
                with client.stream('POST', api + '/media/upload/binary', headers=auth,
                                   files={'file': ('reference.png', content, 'image/png')}) as response:
                    upload = response_json(response, 64 << 10)
                url = upload['data']['download_url']
                if not isinstance(url, str) or not url.startswith('https://'):
                    raise ValueError('invalid url')
            except (httpx.HTTPError, Manual, ValueError, KeyError, TypeError, RecursionError):
                raise NotSubmitted('参考图上传失败，未提交生成') from None
            urls.append(url)
        payload = tool.payload(prompt, urls)
        billing.reserve()
        pending.touch(exist_ok=False)
        with client.stream('POST', api + '/' + tool.endpoint, headers=auth, json=payload) as response:
            receipt.update(model=model, requestedModel=model, httpStatus=response.status_code)
            # A malformed body may hide a task ID. Never classify it as a confirmed rejection.
            data = _bounded_object(response, 128 << 10)
        task = data.get('taskId', data.get('task_id'))
        if task in (None, '') and data.get('task_id') in (None, ''):
            _check_refusal(data, receipt)
        if not valid_rh_task(task) or data.get('task_id', task) != task:
            raise Manual('RunningHub 未返回可核对的任务号')
        receipt['taskId'] = task
        write_json(pending, receipt)
        if receipt['httpStatus'] != 200 or data.get('error'):
            raise Manual('RunningHub 已有任务号，提交状态异常')
        deadline = time.monotonic() + 600
        while True:
            if (data.get('taskId', data.get('task_id')) != task or data.get('task_id', task) != task or
                    data.get('errorCode') not in (None, '', 0, '0')):
                raise Manual('RunningHub 任务回执不一致或报错')
            if data.get('status') == 'SUCCESS':
                results = data.get('results')
                if not isinstance(results, list) or len(results) != 1:
                    raise Manual('RunningHub 回图数量异常')
                _usage_receipt(receipt, data)
                return artwork.Models._runninghub_result(results[0]['url'], png_only=False, redirects=False)
            if data.get('status') not in ('QUEUED', 'RUNNING', 'PENDING', None) or time.monotonic() >= deadline:
                raise Manual('RunningHub 未取得可用回图，保留任务号待核')
            time.sleep(4)
            with client.stream('POST', api + '/query', headers=auth, json={'taskId': task}) as response:
                data = response_json(response, 128 << 10)
                if not data.get('status') or data.get('error'):
                    raise Manual('RunningHub 查询状态异常，保留原任务号待核')


def edit(model, refs, prompt, size, background, thinking, pending, *, receipt=None):
    channel, actual = route(model, 'single')
    if channel in (FLUX_CHANNEL, RH_CHANNEL):
        raise Manual('RunningHub 必须通过独立的计费任务提交')
    if channel == 'runninghub':
        raise Manual('选定的备用通道不能使用主通道凭据')
    journaled = 'DISPATCH_RESIDENT_TEST' in os.environ or 'DISPATCH_PRODUCTION_STATION' in os.environ
    if journaled and (not isinstance(receipt, dict) or receipt):
        raise Manual('常驻画师缺少独立计费记录，未提交生成')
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
                if journaled:
                    data = _resident_response(response, pending, receipt, actual)
                elif response.status_code in (400, 401, 403, 404, 413, 415, 422, 429):
                    pending.unlink()
                    raise Manual(f'生图请求被拒绝（HTTP {response.status_code}），请核对通道或参数')
                else:
                    data = response_json(response, 112 << 20)
        return parse_image(data, service, background, receipt=receipt if journaled else None)
    except (httpx.HTTPError, ValueError, KeyError, IndexError, TypeError, AttributeError, OSError, Image.DecompressionBombError):
        raise Manual('未获得可验证的生图回执，请核对上游任务及扣费，已阻止自动重试') from None
