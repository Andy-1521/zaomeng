"""Windows station preflight should exercise real launch paths without a model turn."""
import asyncio
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import AsyncMock, Mock, patch

import project_artist as artist


class ArtistPreflight(unittest.TestCase):
    def setUp(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        self.project = Path(workspace.name).resolve()
        self.jobs = self.project / 'jobs'
        self.jobs.mkdir()
        self.options = ['-c', 'default_permissions="dispatch"']

    def test_windows_uses_the_same_restricted_profile_for_both_queues(self):
        with patch.object(artist.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, b'[]')):
            for platform, trial, expected in [('win32', True, True), ('darwin', True, False), ('win32', False, True)]:
                with self.subTest(platform=platform, trial=trial), patch.object(artist.sys, 'platform', platform), \
                        patch.object(artist, 'development_trial', return_value=trial):
                    _, options = artist.codex_launch_config('codex', self.project, self.jobs)
                    self.assertEqual('windows.sandbox="mxc"' in options, expected)
                    if platform == 'win32':
                        self.assertFalse(any(option.startswith('model_reasoning_effort=') for option in options))
                    else:
                        self.assertIn('model_reasoning_effort="high"', options)
                    self.assertNotIn(':root', str(options))
                    self.assertIn('permissions.dispatch.network.enabled=false', options)

    def test_windows_runtime_keeps_system_drive_but_not_provider_values(self):
        with patch.dict(os.environ, {'SYSTEMDRIVE': 'C:', 'LOCALAPPDATA': 'C:/Local', 'DISPATCH_WORKER_TOKEN': 'private'}, clear=True):
            env, _ = artist.codex_environment(self.project, self.jobs, windows=True)
        self.assertEqual(env['SYSTEMDRIVE'], 'C:')
        self.assertEqual(env['LOCALAPPDATA'], 'C:/Local')
        self.assertNotIn('DISPATCH_WORKER_TOKEN', env)

    def test_windows_production_sets_medium_for_preflight_and_order_launch(self):
        with patch.object(artist.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, b'[]')), \
             patch.object(artist.sys, 'platform', 'win32'), \
             patch.dict(os.environ, DISPATCH_PRODUCTION_STATION='1'):
            for probe in (True, False):
                _, options = artist.codex_launch_config('codex', self.project, self.jobs, probe=probe)
                self.assertEqual([option for option in options if option.startswith('model_reasoning_effort=')],
                                 ['model_reasoning_effort="medium"'])
                self.assertIn('windows.sandbox="mxc"', options)

    def run_probe(self, reply):
        server = Mock()
        server.stdin.drain = AsyncMock()
        server.stdout.readline = AsyncMock(side_effect=[json.dumps(msg).encode() + b'\n' for msg in (
            {'id': 1, 'result': {}}, {'method': 'thread/started'}, dict(id=2, **reply))])
        server.wait = AsyncMock(return_value=0)
        with patch.object(asyncio, 'create_subprocess_exec', return_value=server) as launch:
            asyncio.run(artist.probe_codex_thread('codex', self.project, {}, self.options))
        self.assertIn('stdio://', launch.call_args.args)
        self.assertIn(self.options[-1], launch.call_args.args)
        server.stdin.close.assert_called_once()
        return [json.loads(call.args[0]) for call in server.stdin.write.call_args_list]

    def test_thread_start_is_ephemeral_and_never_starts_an_inference_turn(self):
        requests = self.run_probe({'result': {'thread': {'id': 'checked', 'ephemeral': True},
                                               'activePermissionProfile': {'id': 'dispatch'}}})
        self.assertEqual([msg['method'] for msg in requests], ['initialize', 'initialized', 'thread/start'])
        params = requests[-1]['params']
        self.assertIs(params['ephemeral'], True)
        self.assertEqual(params['cwd'], str(self.project))
        self.assertEqual(params['model'], 'gpt-6.3-astra')

    def test_rejects_bad_thread_or_profile_and_redacts_error(self):
        for reply, message in [({'error': {'message': 'elevated Windows sandbox requires effective `:root` read access PRIVATE'}}, 'Windows 沙箱'),
                               ({'error': {'message': 'PRIVATE'}}, '线程启动自检失败'),
                               ({'result': {'thread': {'id': 'wrong', 'ephemeral': True},
                                            'activePermissionProfile': {'id': 'other'}}}, '线程启动自检失败'),
                               ({'result': {}}, '线程启动自检失败')]:
            with self.subTest(reply=reply), self.assertRaisesRegex(artist.Manual, message) as caught:
                self.run_probe(reply)
            self.assertNotIn('PRIVATE', str(caught.exception))

    def test_specific_startup_diagnostics_never_include_error_text(self):
        for reason, code in [('MXC failed', 'mxc'), ('Hypervisor unavailable', 'virtualization'),
                             ('MXC requires SystemDrive', 'environment'), ('MXC unavailable on this host', 'capability'),
                             ('windows.allow_mxc = false', 'policy'), ('MXC requires allow_local_binding', 'binding'),
                             ('Windows sandbox: access is denied', 'denied'), ('permission profile', 'permissions')]:
            with self.subTest(code=code), self.assertRaises(artist.ThreadProbeError) as caught:
                self.run_probe({'error': {'message': reason + ' PRIVATE'}})
            self.assertEqual(caught.exception.code, code)
            self.assertNotIn('PRIVATE', str(caught.exception))

    def test_no_claim_on_command_failure_and_no_leftover_files(self):
        calls = []
        def run(args, **kwargs):
            calls.append(args)
            return subprocess.CompletedProcess(args, int('sandbox' in args), b'', b'PRIVATE')

        with patch.object(artist.sys, 'platform', 'win32'), patch.object(artist, 'development_trial', return_value=True), \
                patch.object(artist, 'codex_launch_config', return_value=({}, self.options)), \
                patch.object(artist, 'probe_codex_thread', new_callable=AsyncMock) as probe, \
                patch.object(artist.subprocess, 'run', side_effect=run), \
                self.assertRaisesRegex(artist.Manual, '受限命令自检失败') as caught:
            artist.check_codex_launch('codex', self.project, self.jobs)
        probe.assert_awaited_once_with('codex', self.project, {}, self.options)
        self.assertIn('--include-managed-config', calls[-1])
        self.assertIn('dispatch', calls[-1])
        self.assertNotIn('PRIVATE', str(caught.exception))
        self.assertEqual(list(self.jobs.iterdir()), [])

    def test_early_exit_uses_native_status_or_last_diagnostic_without_sharing_output(self):
        for status, text, expected in [
            (1, b'MXC ' + b' ' * 20000 + b'os error 1455', 'memory'),
            (1, b'MXC: os error 1450', 'resource'),
            (1, b'unable to open database file', 'database'),
            (1, b'os error 14550', 'early-error'),
            (1, b'MXC: No space left on device (os error 112)', 'space'),
            (1, b'database is locked', 'database'),
            (101, b'thread main panicked at', 'panic'),
            (0xc0000005, b'MXC', 'fault'),
            (0xc0000017, b'', 'memory'),
            (0xc000012d, b'MXC', 'memory'),
            (1, b'unknown startup problem', 'early-error'),
            (0, b'', 'early-clean'),
        ]:
            server = Mock(returncode=status)
            server.wait = AsyncMock(return_value=status)
            server.stdin.drain = AsyncMock()
            server.stdout.readline = AsyncMock(return_value=b'')
            async def launch(*args, **kwargs):
                kwargs['stderr'].write(text + (b' PRIVATE' if text else b''))
                return server
            with self.subTest(expected=expected), patch.object(asyncio, 'create_subprocess_exec', side_effect=launch), \
                    self.assertRaises(artist.ThreadProbeError) as caught:
                asyncio.run(artist.probe_codex_thread('codex', self.project, {}, self.options))
            self.assertEqual(caught.exception.code, expected)
            self.assertNotIn('PRIVATE', str(caught.exception))

    def test_process_launch_errors_use_only_fixed_windows_diagnostics(self):
        for code, message in [(1455, '系统提交额度不足'), (1450, '系统资源不足'),
                              (8, '内存分配失败'), (14, '内存分配失败'), (2, '可执行文件路径')]:
            error = OSError('PRIVATE')
            error.winerror = code
            with self.subTest(code=code), patch.object(artist, 'codex_launch_config', return_value=({}, self.options)), \
                    patch.object(artist.subprocess, 'Popen', side_effect=error) as launch, \
                    self.assertRaisesRegex(artist.Manual, message) as caught:
                artist.invoke('codex', self.project, self.jobs, 'PRIVATE', self.jobs, 2, Mock(), Mock(),
                              'codex', self.jobs/'thread-id')
            launch.assert_called_once()
            self.assertNotIn('PRIVATE', str(caught.exception))

    def test_resource_exhaustion_is_identified_even_before_the_first_event(self):
        error = OSError('PRIVATE')
        error.winerror = 1455
        ok = subprocess.CompletedProcess([], 0, b'[]')
        for step, failures in [('mcp', [error]), ('help', [ok, error]), ('sandbox', [ok, ok, error])]:
            with self.subTest(step=step), patch.object(artist.sys, 'platform', 'win32'), \
                    patch.object(artist, 'development_trial', return_value=True), \
                    patch.object(artist, 'probe_codex_thread', new_callable=AsyncMock), \
                    patch.object(artist.subprocess, 'run', side_effect=failures), \
                    self.assertRaises(artist.ThreadProbeError) as caught:
                artist.check_codex_launch('codex', self.project, self.jobs)
            self.assertEqual(caught.exception.code, 'memory')
            self.assertNotIn('PRIVATE', str(caught.exception))

    def test_startup_stderr_is_only_used_without_events_and_cannot_trigger_a_retry(self):
        for output, stderr, expected in [
            (b'', b'[WinError 1455]', '系统提交额度不足'),
            (b'', b'os error 1450', '系统资源不足'),
            (b'', b'unable to open database file', '本机会话数据库异常或占用'),
            (b'{"type":"turn.failed"}\n', b'os error 1455', '核对本机制作日志'),
        ]:
            def launch(*args, **kwargs):
                kwargs['stdout'].write(output)
                kwargs['stderr'].write(b'PRIVATE\n' * 3000 + stderr + b' PRIVATE')
                return Mock(returncode=1, poll=Mock(return_value=1))

            with self.subTest(expected=expected), patch.object(artist.sys, 'platform', 'win32'), \
                    patch.object(artist, 'codex_launch_config', return_value=({}, self.options)), \
                    patch.object(artist.subprocess, 'Popen', side_effect=launch) as start, \
                    self.assertRaisesRegex(artist.Manual, expected) as caught:
                artist.invoke('codex', self.project, self.jobs, 'PRIVATE', self.jobs, 2, Mock(), Mock(),
                              'codex', self.jobs/'thread-id')
            start.assert_called_once()
            self.assertNotIn('PRIVATE', str(caught.exception))

    def test_command_success_never_overrides_rejected_thread(self):
        def run(args, **kwargs):
            if args[1] == 'sandbox':
                Path(args[-1]).write_bytes(b'ready')
            return subprocess.CompletedProcess(args, 0)
        with patch.object(artist.sys, 'platform', 'win32'), patch.object(artist, 'development_trial', return_value=False), \
                patch.object(artist, 'codex_launch_config', return_value=({}, self.options)), \
                patch.object(artist, 'probe_codex_thread', side_effect=artist.ThreadProbeError('mxc')), \
                patch.object(artist.subprocess, 'run', side_effect=run), self.assertRaises(artist.ThreadProbeError) as caught:
            artist.check_codex_launch('codex', self.project, self.jobs)
        self.assertEqual(caught.exception.code, 'mxc-command')
        self.assertEqual(list(self.jobs.iterdir()), [])
