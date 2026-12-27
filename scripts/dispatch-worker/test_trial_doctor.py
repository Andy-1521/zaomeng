"""Windows workstation checks, without starting Photoshop or Codex."""
import io
import os
import subprocess
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import AsyncMock, call, patch

from PIL import Image

import trial_doctor as doctor
import image_channels


class TrialDoctor(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.work = self.root / '自检 工作区'
        self.work.mkdir()
        self.existing = self.work / 'existing.txt'
        self.existing.write_bytes(b'untouched')
        self.cli = self.root / 'bin' / 'codex.exe'
        self.cli.parent.mkdir()
        self.cli.touch()
        for mock in (patch.dict(os.environ, {'PATH': str(self.cli.parent), 'DISPATCH_CODEX_PROJECT': str(self.root)}, clear=True),
                     patch.object(doctor.sys, 'platform', 'win32'),
                     patch.object(doctor.project_artist, 'probe_codex_thread', new_callable=AsyncMock),
                     patch.object(doctor.artwork, 'photoshop_version', return_value='24.1'),
                     patch.object(doctor.artwork, 'check_photoshop_idle')):
            mock.start()
            self.addCleanup(mock.stop)

    def cli_success(self, args, **kwargs):
        if args[1] == 'sandbox':
            marker = Path(args[-1])
            self.assertEqual(marker.parent.parent, self.work.resolve())
            marker.write_bytes(b'ready')
        return subprocess.CompletedProcess(args, 0, b'[]')

    def test_resident_catalog_checks_both_primary_models_and_rejects_other_routes(self):
        gpt = doctor.artwork.IMAGE_MODEL
        choices = [('yanzu-gpt', gpt), ('yanzu-google', 'gemini-nano-banana-3')]
        with patch.object(image_channels, 'check_models', return_value=True) as catalogs, \
                patch.object(image_channels, 'route', side_effect=choices) as route:
            with self.assertRaises(doctor.artwork.Manual):
                doctor.inspect_resident_models()
            catalogs.assert_not_called()
            os.environ.update(DISPATCH_RESIDENT_TEST='1', DISPATCH_SITE_URL='http://127.0.0.1:5016', DISPATCH_IMAGE_CHANNELS='primary')
            doctor.inspect_resident_models()
            self.assertEqual(route.call_args_list, [call(gpt, 'single'), call('nano-banana-3', 'single')])
            for routes in ([('runninghub', gpt)], [choices[0], ('yanzu-google', 'nano-banana-pro')]):
                route.side_effect = routes
                with self.assertRaises(doctor.artwork.Manual):
                    doctor.inspect_resident_models()
            catalogs.return_value = False
            route.reset_mock()
            with self.assertRaises(doctor.artwork.Manual):
                doctor.inspect_resident_models()
            route.assert_not_called()

    def mock_ps(self, work, spec):
        self.assertEqual(work.parent, self.work.resolve())
        self.assertEqual(spec['work'], str(work))
        group, = spec['groups']
        self.assertEqual(len(group['layers']), 2)
        ink = Image.new('RGBA', spec['size'])
        for layer in group['layers']:
            with Image.open(layer['path']) as img:
                ink.alpha_composite(img.convert('RGBA'), (layer['x'], layer['y']))
        with Image.open(group['bg']) as background:
            effect = Image.alpha_composite(background.convert('RGBA'), ink)
        with Image.open(spec['white']) as mask:
            self.assertEqual(mask.convert('L').tobytes(),ink.getchannel('A').tobytes())
        return ink, effect, {'photoshopReopened':True, 'whiteInkVerified':True, 'layers':['底色'] + [layer['name'] for layer in group['layers']]}

    def inspect(self, diagnostics=None):
        output = io.StringIO()
        with redirect_stdout(output):
            result = doctor.inspect_station(self.work, diagnostics)
        lines = output.getvalue()
        self.assertIn('Photoshop', lines)
        self.assertIn('Codex', lines)
        self.assertNotIn('sensitive', lines)
        self.assertEqual(list(self.work.iterdir()), [self.existing])
        self.assertEqual(self.existing.read_bytes(), b'untouched')
        return result

    def test_checks_ps_and_private_cli_status_without_retrieving_output(self):
        with patch.object(doctor.artwork, 'photoshop', side_effect=self.mock_ps), \
                patch.object(doctor.artwork, 'compare', wraps=doctor.artwork.compare) as compare, \
                patch.object(doctor.subprocess, 'run', side_effect=self.cli_success) as run:
            self.assertTrue(self.inspect())
        self.assertEqual(os.environ['DISPATCH_CODEX_BIN'], str(self.cli.resolve()))
        commands = [call.args[0][1:] for call in run.call_args_list]
        self.assertEqual(commands[:2], [['--version'], ['login', 'status']])
        self.assertEqual(commands[2][:3], ['mcp','list','--json'])
        self.assertIn('permissions.dispatch.network.enabled=false', commands[2])
        self.assertEqual(commands[3], ['exec','--no-subagents','--help'])
        self.assertEqual(commands[4][0], 'sandbox')
        doctor.project_artist.probe_codex_thread.assert_awaited_once()
        for call in run.call_args_list:
            self.assertEqual(call.kwargs['stdout'], subprocess.PIPE if 'mcp' in call.args[0] else subprocess.DEVNULL)
            self.assertEqual(call.kwargs['stderr'], subprocess.PIPE if 'sandbox' in call.args[0] else subprocess.DEVNULL)
        compare.assert_called_once()

    def test_busy_documents_prevent_psd_check_and_defer_watch_preflight(self):
        diagnostics = {}
        with patch.object(doctor.artwork, 'photoshop_version', side_effect=doctor.artwork.PhotoshopBusy('sensitive')), \
                patch.object(doctor.artwork, 'photoshop') as render, \
                patch.object(doctor, '_inspect_codex', return_value=(True, 'ok', 'ok')) as inspect:
            self.assertFalse(self.inspect(diagnostics))
            self.assertEqual(diagnostics, {'photoshop':'busy', 'codex':'ok'})
            with self.assertRaises(doctor.artwork.PhotoshopBusy):
                doctor.inspect_station(self.work, defer_busy=True)
            inspect.assert_called_once()
            render.assert_not_called()

    def test_resuming_preflight_cannot_reopen_photoshop(self):
        with patch.object(doctor.artwork, 'photoshop_version', side_effect=AssertionError('relaunched')), \
                patch.object(doctor.artwork, 'check_photoshop_idle', side_effect=doctor.artwork.PhotoshopBusy()) as idle, \
                self.assertRaises(doctor.artwork.PhotoshopBusy):
            doctor.inspect_station(self.work, defer_busy=True, active_only=True)
        idle.assert_called_once_with(active_only=True)

    def test_guard_check_needs_both_fresh_refusal_and_clean_close_before_real_assembly(self):
        for refusal, closed in ((True, False), (False, True), (True, True)):
            def check(script, timeout):
                text = script.read_text(encoding='utf-8-sig')
                self.assertIn((Path(doctor.__file__).parent/'assemble.jsx').read_text(), text)
                self.assertIn('"protectOpenDocuments": true', text)
                if refusal:
                    (script.parent/'ps-busy').write_text('busy', encoding='utf-8-sig')
                if closed:
                    (script.parent/'guard-ok').write_text('ok', encoding='utf-8-sig')
                return True
            with self.subTest(refusal=refusal, closed=closed), \
                    patch.object(doctor.artwork, 'execute_photoshop_jsx', side_effect=check) as execute, \
                    patch.object(doctor.artwork, 'photoshop_lock') as lock, \
                    patch.object(doctor, '_inspect_template', return_value=True) as template, \
                    patch.object(doctor.artwork, 'photoshop', side_effect=self.mock_ps) as render, \
                    patch.object(doctor, '_inspect_codex', return_value=(True, 'ok', 'ok')):
                self.assertEqual(self.inspect({}), refusal and closed)
                self.assertEqual(render.call_count, int(refusal and closed))
                self.assertEqual(template.call_count, render.call_count)
                execute.assert_called_once()
                lock.assert_called_once()

    @patch.object(doctor.sys, 'platform', doctor.sys.platform)  # Load native PSD dependencies on the test host.
    def test_four_group_template_round_trip_rejects_hidden_samples_and_wrong_preview(self):
        artist = doctor.project_artist

        def assemble(work, spec, progress, *, project_review):
            self.assertTrue(project_review)
            source = artist.PSDImage.open(spec['template'])
            self.assertEqual(len(source), 4)
            self.assertEqual([len(group) for group in source], [2] * 4)
            self.assertEqual(source.topil().convert('RGB').getpixel((4, 4)), (255, 0, 255))
            doc = artist.PSDImage.new('RGB', source.size)
            ink = Image.new('RGBA', source.size)
            for group in spec['groups']:
                name, = group['templateGroupPath']
                if group['bg']:
                    with Image.open(group['bg']) as image:
                        base = image.convert('RGBA')
                    item = doc.create_pixel_layer(base)
                    item.name = '底色'
                else:
                    part, = group['layers']
                    with Image.open(part['path']) as image:
                        tile = image.convert('RGBA')
                    ink.alpha_composite(tile, (part['x'], part['y']))
                    item = doc.create_pixel_layer(tile, left=part['x'], top=part['y'])
                    item.name = part['name']
                doc.create_group([item]).name = name
            if case == 'old':
                doc.create_pixel_layer(source[0][0].topil()).visible = False
            doc.save(work/'draft.psd')
            effect = Image.alpha_composite(base, ink)
            if case == 'moved':
                effect.putpixel((0, 0), (255, 0, 0, 255))
            if case == 'no-cutout':
                ink = effect.copy()
            return ink, effect, {'photoshopReopened': True}

        for case in ('correct', 'old', 'moved', 'no-cutout'):
            with self.subTest(case=case), patch.object(artist, 'photoshop', side_effect=assemble):
                if case == 'old':
                    with self.assertRaisesRegex(artist.Manual, '旧图'):
                        doctor._inspect_template(self.work)
                elif case == 'correct':
                    self.assertTrue(doctor._inspect_template(self.work))
                else:
                    code = 'template-effect' if case == 'moved' else 'template-ink'
                    with self.assertRaisesRegex(doctor.StationCheckFailure, code):
                        doctor._inspect_template(self.work)
                self.assertEqual(list(self.work.iterdir()), [self.existing])

    @patch.object(doctor.sys, 'platform', doctor.sys.platform)
    def test_template_failure_sends_only_known_stages_and_preserves_busy(self):
        def fail(folder, output, *args):
            (output/'ps-error.txt').write_text(stage+'\r\nsensitive', encoding='utf-8-sig')
            raise error
        for stage, error, code in [('template-map', doctor.artwork.Manual(), 'template-map'),
                                   ('template-sensitive', doctor.artwork.Manual(), 'template'),
                                   ('template-open', doctor.artwork.PhotoshopBusy(), 'busy')]:
            with self.subTest(stage=stage), patch.object(doctor, '_inspect_guard', return_value=True), \
                    patch.object(doctor.artwork, 'photoshop', side_effect=self.mock_ps), \
                    patch.object(doctor.project_artist, 'render', side_effect=fail):
                if code == 'busy':
                    with self.assertRaises(doctor.artwork.PhotoshopBusy):
                        doctor._inspect_photoshop(self.work.resolve(), extended=True)
                else:
                    with self.assertRaisesRegex(doctor.StationCheckFailure, '^'+code+'$'):
                        doctor._inspect_photoshop(self.work.resolve(), extended=True)

    def test_invalid_artist_config_or_unsupported_flag_stops_after_login(self):
        for failure in ('mcp', 'exec'):
            def command(args, **kwargs):
                return subprocess.CompletedProcess(args, int(failure in args), b'[]', b'sensitive')
            with patch.object(doctor.artwork, 'photoshop', side_effect=self.mock_ps), \
                    patch.object(doctor.subprocess, 'run', side_effect=command):
                self.assertFalse(self.inspect())
                self.assertNotIn('DISPATCH_CODEX_BIN', os.environ)

    def test_check_distinguishes_sandbox_thread_and_command_failures_without_details(self):
        for message, code in [('Windows 沙箱与文件权限不兼容，请核对制作端隔离配置', 'sandbox'),
                              ('Codex 线程启动自检失败', 'thread'), ('Codex 线程启动自检超时', 'timeout'),
                              ('Windows 受限命令自检失败', 'command'), ('sensitive', 'config')]:
            diagnostics = {}
            with self.subTest(code=code), patch.object(doctor, '_inspect_photoshop', return_value=True), \
                    patch.object(doctor.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0)), \
                    patch.object(doctor.project_artist, 'check_codex_launch',
                                 side_effect=doctor.artwork.Manual('画师启动配置无效：' + message)):
                self.assertFalse(self.inspect(diagnostics))
                self.assertEqual(diagnostics, {'photoshop': 'ok', 'codex': code})

    def test_trial_verifies_thread_and_actual_sandbox_output_before_reporting_success(self):
        for create_marker in (False, True):
            commands = []
            def command(args, **kwargs):
                commands.append(args[1])
                if args[1] == 'sandbox':
                    marker = Path(args[-1])
                    self.assertEqual(marker.parent.parent, self.work.resolve())
                    if create_marker:
                        marker.write_bytes(b'ready')
                return subprocess.CompletedProcess(args, 0, b'[]')

            diagnostics = {}
            with self.subTest(marker=create_marker), patch.dict(os.environ, DISPATCH_DEV_TRIAL='1',
                    DISPATCH_SITE_URL='https://192.168.31.220:5002'), \
                    patch.object(doctor, '_inspect_photoshop', return_value=True), \
                    patch.object(doctor.subprocess, 'run', side_effect=command), \
                    patch.object(doctor.project_artist, 'probe_codex_thread', new_callable=AsyncMock) as probe:
                self.assertEqual(self.inspect(diagnostics), create_marker)
                probe.assert_awaited_once()
                self.assertIn('permissions.dispatch.network.enabled=false', probe.await_args.args[3])
                self.assertEqual(commands[-1], 'sandbox')
                self.assertEqual(diagnostics['codex'], 'ok' if create_marker else 'command')

    def test_wrong_pixels_or_missing_layer_fail_even_when_cli_passes(self):
        for problem in ('effect', 'ink', 'layer', 'reopen', 'white'):
            def broken(work, spec):
                ink, effect, checks = self.mock_ps(work, spec)
                if problem == 'effect':
                    effect.putpixel((0, 0), (0, 0, 0, 255))
                elif problem == 'ink':
                    ink.putpixel((0, 0), (0, 0, 0, 255))
                elif problem == 'layer':
                    checks['layers'].pop()
                elif problem == 'white':
                    checks.pop('whiteInkVerified')
                else:
                    checks['photoshopReopened'] = False
                return ink, effect, checks
            with self.subTest(problem=problem), patch.object(doctor.artwork, 'photoshop', side_effect=broken), \
                    patch.object(doctor.subprocess, 'run', side_effect=self.cli_success):
                self.assertFalse(self.inspect())
                self.assertIn('DISPATCH_CODEX_BIN', os.environ)

    def test_missing_or_unreadable_comparison_fails(self):
        with patch.object(doctor.artwork, 'photoshop', side_effect=self.mock_ps), \
                patch.object(doctor.artwork, 'compare'), \
                patch.object(doctor.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0)):
            self.assertFalse(self.inspect())

    def test_appx_fallback_after_broken_path_and_private_photoshop_failure(self):
        package = self.root / 'Codex_package'
        bundled = package / 'app/resources/codex.exe'
        bundled.parent.mkdir(parents=True)
        bundled.touch()
        def command(args, **kwargs):
            if args[0] == str(self.cli.resolve()):
                raise subprocess.TimeoutExpired(args, 5)
            if args[0].endswith('powershell.exe'):
                self.assertIn('Get-AppxPackage -Name OpenAI.Codex', args[-1])
                return subprocess.CompletedProcess(args, 0, str(package).encode('utf-8'))
            self.assertEqual(args[0], str(bundled.resolve()))
            return self.cli_success(args)
        with patch.object(doctor, '_inspect_guard', return_value=True), \
                patch.object(doctor.artwork, 'photoshop', side_effect=OSError('sensitive')), \
                patch.object(doctor.subprocess, 'run', side_effect=command):
            diagnostics = {}
            self.assertFalse(self.inspect(diagnostics))
            self.assertEqual(diagnostics, {'photoshop': 'failed', 'codex': 'ok'})
        self.assertEqual(os.environ['DISPATCH_CODEX_BIN'], str(bundled.resolve()))

    def test_login_failure_does_not_hide_successful_photoshop(self):
        def command(args, **kwargs):
            if args[0].endswith('powershell.exe'):
                return subprocess.CompletedProcess(args, 1)
            return subprocess.CompletedProcess(args, int('login' in args), b'sensitive', b'sensitive')
        with patch.object(doctor, '_inspect_guard', return_value=True), \
                patch.object(doctor, '_inspect_template', return_value=True), \
                patch.object(doctor.artwork, 'photoshop', side_effect=self.mock_ps) as ps, \
                patch.object(doctor.subprocess, 'run', side_effect=command):
            diagnostics = {}
            self.assertFalse(self.inspect(diagnostics))
            self.assertEqual(diagnostics, {'photoshop': 'ok', 'codex': 'login'})
        ps.assert_called_once()
        self.assertNotIn('DISPATCH_CODEX_BIN', os.environ)

    def test_explicit_exe_precedes_path_and_missing_version_skips_login(self):
        exe = self.root / 'explicit' / 'codex.exe'
        exe.parent.mkdir()
        exe.touch()
        os.environ['DISPATCH_CODEX_BIN'] = str(exe)
        def command(args, **kwargs):
            if args[0] == str(exe.resolve()):
                return subprocess.CompletedProcess(args, 1)
            return self.cli_success(args)
        with patch.object(doctor.artwork, 'photoshop', side_effect=self.mock_ps), \
                patch.object(doctor.subprocess, 'run', side_effect=command) as run:
            self.assertTrue(self.inspect())
        self.assertEqual(run.call_args_list[0].args[0], [str(exe.resolve()), '--version'])
        self.assertEqual(run.call_count, 6)
        self.assertEqual(os.environ['DISPATCH_CODEX_BIN'], str(self.cli.resolve()))
