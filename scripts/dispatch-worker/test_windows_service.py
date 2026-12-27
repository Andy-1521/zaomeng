"""Offline tests for the standalone station. Never register or run a real login task."""
from contextlib import ExitStack, redirect_stdout
from hashlib import sha256
from io import StringIO
import json
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace as NS
import unittest
from unittest.mock import Mock, patch

import desktop_maintenance as desktop
from windows_task_fixtures import Collection, Task
import windows_service as station
from artwork import Manual


class WindowsService(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        folder = stack.enter_context(tempfile.TemporaryDirectory(prefix='独立 画师'))
        self.mode = 'production'
        self.root = Path(folder).resolve() / self.mode
        self.jobs = self.root / 'jobs'
        self.jobs.mkdir(parents=True)
        self.stop = self.jobs / 'stop'
        self.name = 'Zaomeng Artist - 独立画师 正式'
        self.user = ('S-1-5-21-1234-1001', 'WORKSTATION\\test')
        self.worker = Mock()
        self.worker.main.return_value = 0
        self.service = Mock()
        self.service.NewTask.side_effect = lambda _: NS(RegistrationInfo=NS(), Principal=NS(), Settings=NS(),
                                                       Actions=Collection(), Triggers=Collection())
        self.scheduler = self.service.GetFolder.return_value
        self.scheduler.GetTask.side_effect = self.get_task
        self.scheduler.RegisterTaskDefinition.side_effect = self.register
        self.task = None
        self.out = stack.enter_context(redirect_stdout(StringIO()))
        self.local = stack.enter_context(patch.object(station, 'local_owner', return_value=True))
        self.answer = stack.enter_context(patch('builtins.input', return_value='YES'))

    def get_task(self, name):
        self.assertEqual(name, self.name)
        if self.task is None:
            raise FileNotFoundError
        return self.task

    def register(self, name, job, flags, sid, password, logon):
        self.assertEqual((name, sid, password, logon), (self.name, self.user[0], None, desktop.INTERACTIVE))
        self.assertFalse(job.Settings.Enabled)
        if flags == desktop.VALIDATE_ONLY:
            return
        self.assertEqual(flags, desktop.CREATE | desktop.DISABLED)
        self.assertIsNone(self.task)
        self.task = Task(job)
        self.task.Run, self.task.Stop = Mock(), Mock()
        return self.task

    def manage(self, action='enable'):
        return station.manage(action, self.root, self.mode, desktop, self.service, self.user, self.worker)

    def test_enable_validates_before_registering_current_interactive_user_and_starts_once(self):
        self.assertEqual(self.manage(), 0)
        self.worker.main.assert_called_once_with(['--doctor'])
        self.assertIn('付费', self.out.getvalue())
        self.assertIn('仅送审', self.out.getvalue())
        self.assertIn(station.SITES['production'], self.out.getvalue())
        self.assertEqual([c.args[2] for c in self.scheduler.RegisterTaskDefinition.call_args_list], [1, 10])
        self.assertTrue(self.task.Enabled)
        job = self.task.Definition
        self.assertEqual((job.Principal.UserId, job.Principal.RunLevel, job.Principal.LogonType), (self.user[0], 0, 3))
        self.assertEqual((job.Settings.Hidden, job.Settings.WakeToRun, job.Settings.AllowDemandStart), (False, False, True))
        self.assertEqual((job.Settings.RestartCount, job.Settings.RestartInterval, job.Settings.MultipleInstances), (3, 'PT1M', 2))
        self.assertEqual(job.Settings.ExecutionTimeLimit, 'PT0S')
        trigger, = job.Triggers.items
        self.assertEqual((trigger.Type, trigger.UserId, trigger.Enabled), (9, self.user[0], True))
        action, = job.Actions.items
        self.assertEqual((action.Type, action.Path, action.WorkingDirectory),
                         (0, str(self.root / 'venv/Scripts/python.exe'), str(self.root)))
        self.assertEqual(action.Arguments, f'-I -B -X utf8 "{self.root / "worker/windows_service.py"}" run')
        with self.assertRaises(RuntimeError):
            self.manage()
        self.task.Run.assert_called_once_with(None)

    def test_no_task_without_site_owner_consent_and_successful_local_check(self):
        self.local.return_value = False
        with self.assertRaises(RuntimeError):
            self.manage()
        self.worker.main.assert_not_called()
        self.local.return_value = True
        self.worker.main.return_value = 1
        with self.assertRaises(RuntimeError):
            self.manage()
        self.answer.assert_not_called()
        self.worker.main.return_value = 0
        for reply in ('', '1', '同意付费试单', 'NO'):
            self.answer.return_value = reply
            self.assertEqual(self.manage(), 0)
        self.scheduler.RegisterTaskDefinition.assert_not_called()

    def test_resident_login_has_its_own_station_config_consent_and_task(self):
        self.mode = 'resident_test'
        self.root = self.root.parent / self.mode
        self.jobs = self.root / 'jobs'
        self.jobs.mkdir(parents=True)
        self.name = 'Zaomeng Artist - 独立画师 常驻开发验收'
        config = dict(mode=self.mode, slots=1, hosts=['assets.example'])
        with patch.dict(os.environ, DISPATCH_WORKER_TOKEN='wrong', DISPATCH_DEV_TRIAL='1', DISPATCH_IMAGE_CHANNELS='rh-both'):
            (self.root / 'station.json').write_text(json.dumps({**config, 'slots': 2}))
            with self.assertRaises(RuntimeError):
                station.configure(self.root)
            (self.root / 'station.json').write_text(json.dumps(config))
            self.assertEqual(station.configure(self.root), self.mode)
            self.assertEqual(os.environ['DISPATCH_SITE_URL'], 'http://127.0.0.1:5016')
            self.assertEqual(os.environ['DISPATCH_RESIDENT_TEST'], '1')
            self.assertEqual(os.environ['DISPATCH_IMAGE_CHANNELS'], 'primary')
            self.assertNotIn('DISPATCH_WORKER_TOKEN', os.environ)
            self.assertNotIn('DISPATCH_DEV_TRIAL', os.environ)
            self.answer.return_value = ''
            self.assertEqual(self.manage(), 0)
            self.scheduler.RegisterTaskDefinition.assert_not_called()
            self.answer.return_value = 'YES'
            self.assertEqual(self.manage(), 0)
            self.assertIn('至少一次付费生图', self.out.getvalue())
            self.assertIn('按需付费重画，不限次数', self.out.getvalue())
            self.assertIn('第二单及仅修改分层均禁止付费生图', self.out.getvalue())
            self.assertTrue(self.task.Enabled)
            self.task.Run.assert_called_once_with(None)
            self.assertEqual(self.task.Definition.Triggers.Item(1).UserId, self.user[0])
            self.assertEqual(self.task.Definition.Actions.Item(1).WorkingDirectory, str(self.root))
            with self.assertRaises(RuntimeError):
                self.manage()
            self.task.State = desktop.RUNNING
            instance = NS(EnginePID=os.getpid(), Path='\\' + self.name, State=desktop.RUNNING)
            self.task.GetInstances.return_value = NS(Count=1, Item=Mock(return_value=instance))
            self.worker.main.reset_mock()
            self.assertEqual(self.manage('run'), 0)
            self.assertTrue(self.task.Enabled)
            self.worker.main.side_effect = lambda *a, **kw: (self.jobs / 'resident-2.json').touch() or 0
            self.assertEqual(self.manage('run'), 0)
            self.assertFalse(self.task.Enabled)
            self.task.Enabled = True
            self.worker.main.reset_mock()
            self.assertEqual(self.manage('run'), 0)
            self.worker.main.assert_not_called()
            self.assertFalse(self.task.Enabled)

    def test_stale_claim_or_charge_keeps_disabled_task_stopped(self):
        self.manage()
        self.manage('stop')
        for name in ('claim-review-', 'billing-review-'):
            record = self.jobs / (name + 'f' * 16 + '.json')
            record.touch()
            with self.assertRaisesRegex(Manual, '待核对'):
                self.manage()
            self.assertFalse(self.task.Enabled)
            self.assertTrue(self.stop.exists())
            self.assertTrue(record.exists())
            record.rename(self.jobs / ('reviewed-' + record.name))
        self.manage()
        self.assertFalse(self.stop.exists())
        self.assertTrue(self.task.Enabled)
        self.assertEqual(self.task.Run.call_count, 2)
        self.assertEqual(self.scheduler.RegisterTaskDefinition.call_count, 2)

    def test_uninstall_waits_for_active_work_and_preserves_the_job_files(self):
        self.manage()
        draft = self.jobs / 'draft.psd'
        draft.write_bytes(b'fixture')
        for state, count in ((desktop.RUNNING, 0), (desktop.QUEUED, 0), (1, 1)):
            self.task.State = state
            self.task.GetInstances.return_value.Count = count
            self.manage('uninstall')
            self.assertFalse(self.task.Enabled)
            self.assertTrue(self.stop.is_file())
            self.scheduler.DeleteTask.assert_not_called()
            self.task.Stop.assert_not_called()
            with self.assertRaises(RuntimeError):
                self.manage()
        self.task.GetInstances.return_value.Count = 0
        self.manage('uninstall')
        self.scheduler.DeleteTask.assert_called_once_with(self.name, 0)
        self.assertEqual(draft.read_bytes(), b'fixture')

    def test_status_never_runs_or_changes_a_task(self):
        self.manage('status')
        self.assertIn('未安装', self.out.getvalue())
        self.scheduler.RegisterTaskDefinition.assert_not_called()
        self.manage()
        self.task.State = desktop.RUNNING
        self.manage('status')
        self.assertTrue(self.task.Enabled)
        self.task.Run.assert_called_once_with(None)
        self.task.Stop.assert_not_called()
        self.assertFalse(self.stop.exists())

    def test_check_reads_only_local_readiness_and_never_prints_credentials(self):
        client = Mock()
        inspector = Mock(return_value=True)
        self.worker.Manual = Manual
        self.worker.keychain.side_effect = ['private', 'private', Manual('private')]
        modules = {'worker': self.worker, 'win32com': NS(client=client), 'win32com.client': client,
                   'trial_doctor': NS(inspect_station=inspector)}
        with patch.dict(sys.modules, modules), patch.object(sys, 'argv', ['station', 'check']), \
                patch.object(sys, 'path', list(sys.path)), patch.object(desktop, 'current_user', return_value=self.user), \
                patch.object(station, '__file__', str(self.root / 'worker/windows_service.py')), \
                patch.object(station, 'check_install'), patch.object(station, 'configure', return_value=self.mode):
            self.assertEqual(station.main(), 1)
        inspector.assert_called_once_with(self.jobs, {})
        self.assertEqual([c.args[0] for c in self.worker.keychain.call_args_list],
                         ['visual-design.yanzu.gpt-image', 'visual-design.yanzu.google-image', 'zaomeng.dispatch.worker'])
        self.assertNotIn('private', self.out.getvalue())
        self.worker.main.assert_not_called()
        self.worker.Site.assert_not_called()
        client.Dispatch.assert_not_called()

    def test_replaced_program_is_rejected_during_registration_before_task_is_enabled(self):
        def changed(*args):
            task = self.register(*args)
            if task:
                task.Definition.Actions.Item(1).Arguments = 'wrong'
            return task
        self.scheduler.RegisterTaskDefinition.side_effect = changed
        with self.assertRaises(RuntimeError):
            self.manage()
        self.assertFalse(self.task.Enabled)
        self.task.Run.assert_not_called()

    def test_unconfirmed_start_disables_the_task_and_requests_a_cooperative_stop(self):
        self.manage()
        self.manage('stop')
        self.task.Run.side_effect = RuntimeError('lost receipt')
        with self.assertRaises(RuntimeError):
            self.manage()
        self.assertFalse(self.task.Enabled)
        self.assertTrue(self.stop.exists())
        self.task.Stop.assert_not_called()

    def test_foreign_task_is_never_run_disabled_or_removed(self):
        self.manage()
        job = self.task.Definition
        for obj, field, value in ((job.Principal, 'UserId', 'S-1-5-18'), (job.Principal, 'RunLevel', 1),
                                  (job.Settings, 'Hidden', True), (job.Settings, 'AllowDemandStart', False),
                                  (job.Settings, 'MultipleInstances', 0), (job.Settings, 'ExecutionTimeLimit', 'PT1M'),
                                  (job.RegistrationInfo, 'Source', desktop.SOURCE),
                                  (job.Triggers.Item(1), 'UserId', 'S-1-5-18'),
                                  (job.Actions.Item(1), 'Path', 'python.exe'),
                                  (job.Actions.Item(1), 'Arguments', 'wrong'),
                                  (job.Actions.Item(1), 'WorkingDirectory', 'other')):
            with self.subTest(field=field), patch.object(obj, field, value):
                for action in ('run', 'stop', 'uninstall', 'enable'):
                    with self.assertRaises(RuntimeError):
                        self.manage(action)
                self.assertTrue(self.task.Enabled)
                self.assertFalse(self.stop.exists())
        self.scheduler.DeleteTask.assert_not_called()
        self.task.Run.assert_called_once_with(None)

    def test_run_requires_the_enabled_task_and_single_owned_instance(self):
        with self.assertRaises(RuntimeError):
            self.manage('run')
        self.manage()
        instance = NS(EnginePID=123, Path='\\' + self.name, State=desktop.RUNNING)
        instances = NS(Count=1, Item=Mock(return_value=instance))
        self.task.GetInstances.return_value = instances
        self.task.State = desktop.RUNNING
        self.worker.main.reset_mock()
        with patch.object(os, 'getpid', return_value=123), patch.object(os, 'getppid', return_value=456):
            for obj, field, value in ((self.task.Definition.Settings, 'Enabled', False), (self.task, 'State', desktop.QUEUED),
                                      (instances, 'Count', 2), (instance, 'EnginePID', 999)):
                with self.subTest(field=field), patch.object(obj, field, value), self.assertRaises(RuntimeError):
                    self.manage('run')
            self.stop.touch()
            with self.assertRaises(RuntimeError):
                self.manage('run')
            self.stop.unlink()
            self.worker.main.assert_not_called()
            for pid in (123, 456):
                instance.EnginePID = pid
                self.worker.main.reset_mock()
                self.assertEqual(self.manage('run'), 0)
                self.worker.main.assert_called_once_with([], managed=True)

    def test_station_configuration_drops_inherited_secrets_and_cannot_switch_environment(self):
        inherited = dict(DISPATCH_DEV_TRIAL='1', DISPATCH_WORKER_TOKEN='fixture', DISPATCH_IMAGE_CHANNELS='primary',
                         DISPATCH_LAN_CA_FILE='fixture', PYTHONPATH='other', DISPATCH_WORK_DIR='other')
        for mode, url in [('development', 'http://127.0.0.1:5001'), ('production', 'https://zaomengai.icu')]:
            root = self.root.parent / mode
            root.mkdir(exist_ok=True)
            config = dict(mode=mode, hosts=['assets.example'], slots=2)
            with patch.dict(os.environ, inherited):
                (root / 'station.json').write_text(json.dumps(config))
                self.assertEqual(station.configure(root), mode)
                self.assertEqual(os.environ['DISPATCH_SITE_URL'], url)
                self.assertEqual(os.environ.get('DISPATCH_PRODUCTION_STATION'), '1' if mode == 'production' else None)
                self.assertEqual(os.environ['DISPATCH_WORK_DIR'], str(root / 'jobs'))
                self.assertEqual(os.environ['DISPATCH_CODEX_PROJECT'], str(root / 'project'))
                for key in set(inherited) - {'DISPATCH_WORK_DIR'}:
                    self.assertNotIn(key, os.environ)
                for bad in (dict(mode='other'), dict(slots=True), dict(slots=21), dict(hosts=[]),
                            dict(hosts=['https://other']), dict(token='wrong'), dict(mode='production' if mode == 'development' else 'development')):
                    (root / 'station.json').write_text(json.dumps({**config, **bad}))
                    with self.assertRaises(RuntimeError):
                        station.configure(root)

    def test_acceptance_does_not_allow_a_login_task_or_production_credentials(self):
        self.check_limited_mode('acceptance', 'guided')

    def test_guided_does_not_allow_a_login_task_or_other_credentials(self):
        self.check_limited_mode('guided', 'acceptance')

    def check_limited_mode(self, mode, other):
        root = self.root.parent / mode
        root.mkdir()
        client, run = Mock(), Mock(return_value=0)
        modules = {'win32com': NS(client=client), 'win32com.client': client, 'windows_' + mode: NS(run=run)}
        config = dict(mode=mode, slots=1, hosts=['assets.example'])
        with patch.dict(os.environ, DISPATCH_WORKER_TOKEN='wrong'), patch.dict(sys.modules, modules), \
                patch.object(sys, 'path', list(sys.path)), patch.object(desktop, 'current_user', return_value=self.user), \
                patch.object(station, '__file__', str(root / 'worker/windows_service.py')), patch.object(station,'check_install'):
            (root / 'station.json').write_text(json.dumps(config))
            for action in ('enable', 'run', 'pilot', 'status', 'stop', 'uninstall', other):
                with patch.object(sys, 'argv', ['station', action]), self.assertRaises(RuntimeError):
                    station.main()
            run.assert_not_called()
            for action in ('check', mode):
                with patch.object(sys, 'argv', ['station', action]):
                    self.assertEqual(station.main(), 0)
                    run.assert_called_with(root, check_only=action == 'check')
            with patch.object(sys, 'argv', ['station', 'menu']), patch('builtins.input', return_value='2'):
                self.assertEqual(station.main(), 0)
                run.assert_called_with(root, check_only=False)
            self.assertEqual(os.environ['DISPATCH_SITE_URL'], 'http://127.0.0.1:5001')
            self.assertNotIn('DISPATCH_WORKER_TOKEN', os.environ)
            client.Dispatch.assert_not_called()
            (root / 'station.json').write_text(json.dumps({**config,'slots':2}))
            with self.assertRaises(RuntimeError):
                station.configure(root)

    def test_manifest_requires_matching_worker_files_and_config(self):
        for folder in ('project', 'worker', 'venv/Scripts'):
            (self.root / folder).mkdir(parents=True)
        executable = self.root / 'venv/Scripts/python.exe'
        executable.write_bytes(b'fixture')
        manifest = {}
        for name in ('station.json', 'worker/windows_service.py', 'worker/worker.py'):
            (self.root / name).write_bytes(b'original')
            manifest[name] = sha256(b'original').hexdigest()
        (self.root / 'manifest.json').write_text(json.dumps(manifest))
        flags = NS(isolated=True, utf8_mode=True)
        fake = NS(platform='win32', version_info=(3, 12), maxsize=sys.maxsize, executable=str(executable),
                  dont_write_bytecode=True, flags=flags)
        def path(value):
            return self.root.parent if value == r'D:\临摹画师\独立画师' else Path(value)
        with patch.object(station, 'sys', fake), patch.object(station, 'Path', side_effect=path):
            station.check_install(self.root)
            extra = self.root / 'worker/extra.py'
            extra.touch()
            with self.assertRaises(RuntimeError):
                station.check_install(self.root)
            extra.unlink()
            (self.root / 'station.json').write_bytes(b'changed')
            with self.assertRaises(RuntimeError):
                station.check_install(self.root)
