"""Windows workstation and pre-claim primary model catalog checks."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

from PIL import Image, ImageChops, ImageCms

import artwork
import project_artist


_LAUNCH_ERRORS = {
    '画师启动配置无效：Windows 沙箱与文件权限不兼容，请核对制作端隔离配置': 'sandbox',
    '画师启动配置无效：Codex 线程启动自检失败': 'thread',
    '画师启动配置无效：Codex 线程启动自检超时': 'timeout',
    '画师启动配置无效：Windows 受限命令自检失败': 'command',
}

STATION_ERRORS = {
    'guard': '未能确认未保存文档避让',
    'template': '四组模板自检未通过',
    'template-source': '自检模板合成图无法读回',
    'template-open': 'Photoshop 未能打开自检模板',
    'template-map': 'Photoshop 未能定位模板分组',
    'template-prune': 'Photoshop 未能清除模板样板层',
    'template-place': 'Photoshop 未能放入新分件',
    'template-save': 'Photoshop 未能另存替换稿',
    'template-reopen': '模板替换稿重开或导出失败',
    'template-layers': '重开稿的模板组、层序或分件不符',
    'template-effect': '模板替换稿合成像素不符',
    'template-ink': '模板替换稿关底像素不符',
}


class StationCheckFailure(Exception):
    pass


def inspect_resident_models():
    if (sys.platform != 'win32' or os.environ.get('DISPATCH_SITE_URL') != 'http://127.0.0.1:5016' or
            os.environ.get('DISPATCH_RESIDENT_TEST') != '1' or os.environ.get('DISPATCH_IMAGE_CHANNELS') != 'primary' or
            'DISPATCH_DEV_TRIAL' in os.environ):
        raise artwork.Manual('常驻验收必须绑定隔离开发站和两个主通道')
    _inspect_primary_models()


def inspect_production_models():
    import image_channels
    image_channels.check_production_station()
    if not image_channels.check_models(independent=True):
        raise artwork.Manual('模型目录未核实且无可用图片工具，暂停接单')
    for model in image_channels.station_models():
        if model in (artwork.IMAGE_MODEL, 'nano-banana-3'):
            expected = 'yanzu-gpt' if model == artwork.IMAGE_MODEL else 'yanzu-google'
            channel, actual = image_channels.route(model, 'single')
            if channel != expected or actual not in image_channels.ALIASES[model]:
                raise artwork.Manual('主通道或模型不符，暂停接单')


def _inspect_primary_models():
    import image_channels
    if not image_channels.check_models():
        raise artwork.Manual('Yanzu 谷歌或 GPT 模型目录未核实，暂停接单')
    for model, expected in ((artwork.IMAGE_MODEL, 'yanzu-gpt'), ('nano-banana-3', 'yanzu-google')):
        channel, actual = image_channels.route(model, 'single')
        if channel != expected or actual not in image_channels.ALIASES[model]:
            raise artwork.Manual('Yanzu 主通道或模型不符，暂停接单')


def _inspect_guard(root):
    here = Path(__file__).resolve().parent
    with tempfile.TemporaryDirectory(prefix='避让-', dir=root) as tmp:
        work = Path(tmp)
        spec = dict(work=str(work), protectOpenDocuments=True, existing=True)
        script = work / 'guard.jsx'
        script.write_text('var spec = ' + json.dumps(spec) + ';\n' +
                          (here/'guard_check.jsx').read_text(encoding='utf-8') +
                          '\nverifyDocumentGuard(spec, function () {\n' +
                          (here/'assemble.jsx').read_text(encoding='utf-8') + '\n});\n', encoding='utf-8-sig')
        with artwork.photoshop_lock(artwork.photoshop_lock_path()):
            if not artwork.execute_photoshop_jsx(script, timeout=30):
                return False
        return (not (work/'ps-ok').exists() and not (work/'ps-error.txt').exists() and
                all((work/name).is_file() and (work/name).read_text(encoding='utf-8-sig') == text
                    for name, text in (('ps-busy', 'busy'), ('guard-ok', 'ok'))))


def _matches(actual, target):
    # Allow profile-conversion rounding but never accept a different cutout.
    if actual.size != target.size or actual.getchannel('A').tobytes() != target.getchannel('A').tobytes():
        return False
    diff = ImageChops.difference(actual.convert('RGB'), target.convert('RGB'))
    diff.paste((0, 0, 0), mask=ImageChops.invert(target.getchannel('A')))
    return max(upper for _, upper in diff.getextrema()) <= 3


def _inspect_template(root):
    """Use a private four-group PSD without layer IDs, including hidden sample art."""
    with tempfile.TemporaryDirectory(prefix='模板替换-', dir=root) as tmp:
        folder = Path(tmp)
        output = folder / 'output'
        output.mkdir()
        size = (96, 128)
        template = folder / 'source.psd'
        # psd-tools 1.11 saves an RGB composite even for a new four-channel document.
        doc = project_artist.PSDImage.new('RGB', size)
        parts = [('底色', 'white', 0, 0), ('镜头区', 'black', 5, 6),
                 ('背片插画', 'red', 21, 44), ('文字', 'blue', 66, 97)]
        for title, _, _, _ in parts:
            samples = [doc.create_pixel_layer(Image.new('RGBA', (16, 16), c), name='Sample')
                       for c in ('magenta', 'lime')]
            doc.create_group(samples).name = title
            samples[1].visible = False
        doc.save(template)
        try:
            preview = project_artist.PSDImage.open(template).topil()
            if preview is None or preview.convert('RGB').getpixel((4, 4)) != (255, 0, 255):
                raise StationCheckFailure('template-source')
        except (AssertionError, ValueError, OSError) as exc:
            raise StationCheckFailure('template-source') from exc
        original = template.read_bytes()
        project_artist.write_template_layers(template, folder)
        tree = json.loads((folder/'template-layers.json').read_bytes())
        ids = {entry['name']: entry['id'] for entry in tree if entry['kind'] == 'group'}
        groups = []
        expected = Image.new('RGBA', size)
        for index, (name, color, x, y) in enumerate(parts):
            group = dict(templateGroupId=ids[name], name=name, origin=[0, 0], layers=[])
            file = f'part-{index}.png'
            if not index:
                base = Image.new('RGBA', size, color)
                base.save(folder/file)
                group['base'] = file
            else:
                tile = Image.new('RGBA', (18, 19), color)
                tile.save(folder/file)
                expected.paste(tile, (x, y))
                group['layers'].append(dict(name='新稿' + name, file=file, at=[x, y]))
            groups.append(group)
        plan = dict(action='render', size=list(size), groups=groups)
        try:
            ink, effect, checks = project_artist.render(folder, output, plan, template, False)
        except artwork.PhotoshopUnavailable:
            raise
        except artwork.Manual as exc:
            error = output/'ps-error.txt'
            if error.is_file():
                code = error.read_text(encoding='utf-8-sig', errors='replace').partition('\n')[0]
                if code.startswith('template-') and code in STATION_ERRORS:
                    raise StationCheckFailure(code) from exc
            if (output/'ps-ok').exists():
                raise StationCheckFailure('template-layers') from exc
            raise
        if not checks['photoshopReopened'] or template.read_bytes() != original:
            return False
        if not _matches(effect, Image.alpha_composite(base, expected)):
            raise StationCheckFailure('template-effect')
        if not _matches(ink, expected):
            raise StationCheckFailure('template-ink')
        return True


def _inspect_photoshop(root, *, active_only=False, extended=False):
    if not active_only and not artwork.photoshop_version():
        return False
    artwork.check_photoshop_idle(active_only=True)
    root.mkdir(parents=True, exist_ok=True)
    if extended and not _inspect_guard(root):
        raise StationCheckFailure('guard')
    with tempfile.TemporaryDirectory(prefix='画师自检-', dir=root) as tmp:
        work = Path(tmp)
        size = (96, 128)
        profile = ImageCms.ImageCmsProfile(ImageCms.createProfile('sRGB')).tobytes()
        ground = Image.new('RGB', size, (223, 233, 245))
        ground.save(work/'base.png', icc_profile=profile)
        expected = Image.new('RGBA', size)
        layers = []
        for name, color, x, y in (('红色', (213, 58, 45), 12, 17), ('绿色', (32, 171, 104), 53, 75)):
            tile = Image.new('RGB', (25, 34), color)
            path = work / f'{name}.png'
            tile.save(path, icc_profile=profile)
            expected.paste(tile, (x, y))
            layers.append(dict(name=name, path=str(path), x=x, y=y))
        original = Image.alpha_composite(ground.convert('RGBA'), expected)
        group = dict(name='印刷区', bg=str(work/'base.png'), left=0, top=0, layers=layers)
        expected.getchannel('A').save(work/'white.png')
        ink, effect, checks = artwork.photoshop(work, dict(work=str(work), size=size, groups=[group],white=str(work/'white.png')))
        if not checks['photoshopReopened'] or not checks.get('whiteInkVerified') or not {'红色', '绿色', '底色'}.issubset(checks['layers']):
            return False
        if not _matches(effect, original) or not _matches(ink, expected):
            return False
        board = artwork.compare(work, original, effect, ink, True)
        with Image.open(work/'comparison.jpg') as proof:
            proof.load()
            if proof.format != 'JPEG' or proof.size != board.size:
                return False
    if extended:
        try:
            if not _inspect_template(root):
                raise StationCheckFailure('template')
        except artwork.PhotoshopUnavailable:
            raise
        except (artwork.Manual, ValueError, KeyError, OSError) as exc:
            raise StationCheckFailure('template') from exc
    return True


def _cli_candidates():
    configured = os.environ.get('DISPATCH_CODEX_BIN')
    if configured:
        yield Path(configured.strip('"'))
    for folder in os.environ.get('PATH', '').split(os.pathsep):
        if folder:
            yield Path(folder.strip('"')) / 'codex.exe'
    if os.environ.get('USERPROFILE'):
        yield Path(os.environ['USERPROFILE']) / '.local/bin/codex.exe'
    for variable, subdir in (('LOCALAPPDATA', 'Programs/Codex'), ('ProgramFiles', 'Codex')):
        if os.environ.get(variable):
            yield Path(os.environ[variable]) / subdir / 'resources/codex.exe'
    powershell = Path(os.environ.get('SYSTEMROOT', r'C:\Windows')) / 'System32/WindowsPowerShell/v1.0/powershell.exe'
    command = ('[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; '
               'Get-AppxPackage -Name OpenAI.Codex | Select-Object -ExpandProperty InstallLocation')
    package = subprocess.run([str(powershell), '-NoProfile', '-NonInteractive', '-Command', command],
                             stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=15)
    if package.returncode == 0:
        for line in package.stdout.decode('utf-8-sig').splitlines():
            if line.strip():
                yield Path(line.strip()) / 'app/resources/codex.exe'


def _inspect_codex(work_root):
    seen = set()
    found = False
    try:
        for path in _cli_candidates():
            if not path.is_absolute() or path.name.lower() != 'codex.exe':
                continue
            try:
                # The desktop application and the bundled CLI have the same basename.
                bundled = path.parent / 'resources/codex.exe'
                path = (bundled if bundled.is_file() else path).resolve(strict=True)
                if path in seen or not path.is_file():
                    continue
                seen.add(path)
                def succeeds(*args):
                    return subprocess.run([str(path), *args], timeout=15, stdin=subprocess.DEVNULL,
                                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0
                if not succeeds('--version'):
                    continue
                found = True
                if succeeds('login', 'status'):
                    project = Path(os.environ['DISPATCH_CODEX_PROJECT']).resolve(strict=True)
                    try:
                        project_artist.check_codex_launch(str(path), project, work_root)
                    except project_artist.ThreadProbeError as error:
                        return False, str(error), error.code
                    except artwork.Manual as error:
                        message = str(error)
                        if message in _LAUNCH_ERRORS:
                            return False, message, _LAUNCH_ERRORS[message]
                        return False, '画师启动配置无效，请核对制作端配置和命令行版本', 'config'
                    os.environ['DISPATCH_CODEX_BIN'] = str(path)
                    return True, '命令行、登录状态和画师启动配置检查通过', 'ok'
            except (OSError, subprocess.SubprocessError, RuntimeError):
                continue
    except (OSError, subprocess.SubprocessError, UnicodeError):
        pass
    if found:
        return False, '请核对命令行登录状态', 'login'
    return False, '未找到可运行的 codex.exe，请核对安装位置', 'missing'


def inspect_station(work_root, diagnostics=None, *, defer_busy=False, active_only=False):
    """Test the local Photoshop round trip and login independently, without claiming work."""
    if sys.platform != 'win32':
        print('Photoshop：仅在 Windows 工作站自检')
        print('Codex：仅在 Windows 工作站自检')
        return False
    try:
        ps_ok = _inspect_photoshop(Path(work_root).resolve(), active_only=active_only, extended=diagnostics is not None)
        ps_code = 'ok' if ps_ok else 'failed'
        message = 'PSD 保存、重开、关底、白墨及对照图通过' if ps_ok else '文档避让、分层、像素、白墨或对照图不符'
        if ps_ok and diagnostics is not None:
            message = '未保存文档避让、四组模板替换、' + message
    except StationCheckFailure as exc:
        ps_ok, ps_code = False, str(exc)
        message = STATION_ERRORS[ps_code]
    except artwork.PhotoshopBusy:
        if defer_busy:
            raise
        ps_ok, ps_code, message = False, 'busy', '有打开的文档，未执行制版自检'
    except Exception:
        ps_ok, ps_code, message = False, 'failed', '制版自检失败，请核对桌面会话、弹窗、暂存盘及工作目录权限'
    print('Photoshop：' + message, flush=True)
    try:
        cli_ok, message, code = _inspect_codex(Path(work_root).resolve())
    except Exception:
        cli_ok, message, code = False, '命令行自检失败，请核对安装位置及登录状态', 'failed'
    print('Codex：' + message, flush=True)
    if diagnostics is not None:
        diagnostics.update(photoshop=ps_code, codex=code)
    return ps_ok and cli_ok
