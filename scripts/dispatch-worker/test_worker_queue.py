"""Regular desktop queue. No workstation, provider, credential or order access."""
from contextlib import ExitStack, redirect_stdout
from io import StringIO
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

import artwork
import image_channels
import project_artist
import trial_doctor
import worker


class DesktopQueue(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        base = Path(stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        self.project, self.jobs = base / 'project', base / 'jobs'
        self.project.mkdir()
        stack.enter_context(patch.dict(os.environ, {
            'DISPATCH_SITE_URL': 'https://zaomengai.icu', 'DISPATCH_WORKER_TOKEN': 'fixture',
            'DISPATCH_WORK_DIR': str(self.jobs), 'DISPATCH_CODEX_PROJECT': str(self.project),
            'DISPATCH_ASSET_HOSTS': 'assets.invalid',
        }, clear=True))
        self.output = stack.enter_context(redirect_stdout(StringIO()))
        stack.enter_context(patch.object(sys, 'argv', ['worker.py', '--once']))
        stack.enter_context(patch.object(sys, 'platform', 'win32'))
        stack.enter_context(patch.object(worker.os, 'umask'))
        stack.enter_context(patch.object(worker.signal, 'signal'))
        stack.enter_context(patch.object(worker, 'STOP', threading.Event()))
        stack.enter_context(patch.object(worker, 'keychain', side_effect=AssertionError('no credentials')))
        stack.enter_context(patch.object(artwork, 'photoshop_version', return_value='test'))
        stack.enter_context(patch.object(project_artist, 'configuration', return_value=(self.project, 'codex.exe')))
        self.models = stack.enter_context(patch.object(worker, 'Models'))
        self.channels = stack.enter_context(patch.object(trial_doctor, 'inspect_resident_models'))
        self.station = stack.enter_context(patch.object(trial_doctor, 'inspect_station', return_value=True))
        self.space = stack.enter_context(patch.object(artwork, 'check_plate_space'))
        self.idle = stack.enter_context(patch.object(artwork, 'check_photoshop_idle'))
        self.lock = stack.enter_context(patch.object(artwork, 'photoshop_lock'))
        self.archive = stack.enter_context(patch.object(worker, 'sync_archives'))
        self.site = stack.enter_context(patch.object(worker, 'Site')).return_value
        self.site.action.return_value = {'job': {'jobId': 'fixture'}}
        self.make = stack.enter_context(patch.object(worker, 'run_job', return_value=True))

    def test_doctor_checks_local_windows_project_and_never_polls(self):
        sys.argv[1] = '--doctor'
        self.assertEqual(worker.main(), 0)
        self.station.assert_called_once()
        self.models.assert_called_once()
        self.channels.assert_not_called()
        self.space.assert_called_with(self.jobs)
        self.site.action.assert_not_called()
        self.archive.assert_not_called()
        self.make.assert_not_called()
        self.site.client.close.assert_called_once()

    def test_no_claim_or_archive_with_incomplete_station_or_credentials(self):
        self.station.return_value = False
        with self.assertRaises(artwork.Manual):
            worker.main()
        self.station.return_value = True
        self.models.side_effect = artwork.Manual('未配置')
        with self.assertRaises(artwork.Manual):
            worker.main()
        self.archive.assert_not_called()
        self.site.action.assert_not_called()

    def test_second_station_never_starts_checks_or_takes_a_job(self):
        def busy(path, on_wait):
            self.assertEqual(path.parent, self.jobs)
            on_wait()
        self.lock.side_effect = busy
        with self.assertRaisesRegex(artwork.Manual, '已在运行'):
            worker.main()
        self.station.assert_not_called()
        self.site.action.assert_not_called()
        self.make.assert_not_called()
        self.site.client.close.assert_called_once()

    def test_local_queue_uses_its_own_identity(self):
        del os.environ['DISPATCH_WORKER_TOKEN']
        os.environ['DISPATCH_SITE_URL'] = 'http://127.0.0.1:5001'
        with patch.object(worker, 'keychain', return_value='fixture') as credential:
            self.assertEqual(worker.main(), 0)
        credential.assert_called_once_with('zaomeng.dispatch.worker.dev')

    def test_production_requires_clean_installed_queue_and_both_primary_models(self):
        base = self.project.parent / 'production'
        os.environ.update(DISPATCH_PRODUCTION_STATION='1', DISPATCH_CONCURRENCY='20',
                          DISPATCH_WORK_DIR=str(base/'jobs'), DISPATCH_CODEX_PROJECT=str(base/'project'))
        with patch.object(worker, '__file__', str(base/'worker/worker.py')), \
                patch.object(image_channels, '__file__', str(base/'worker/image_channels.py')), \
                patch.object(worker, 'keychain', return_value='fixture') as key, \
                patch.object(image_channels, 'check_models', return_value=False) as models, \
                patch.dict(image_channels._verified, {artwork.IMAGE_MODEL: artwork.IMAGE_MODEL,
                                                   'nano-banana-3':'gemini-nano-banana-3'}, clear=True):
            with self.assertRaises(artwork.Manual):
                worker.main(['--doctor'])
            del os.environ['DISPATCH_WORKER_TOKEN']
            for args in ([], ['--once'], ['--once', '--doctor']):
                with self.assertRaises(artwork.Manual):
                    worker.main(args)
            for bad in (dict(DISPATCH_SITE_URL='http://127.0.0.1:5001'), dict(DISPATCH_IMAGE_CHANNELS='primary'),
                        dict(DISPATCH_DEV_TRIAL='1'), dict(DISPATCH_RESIDENT_TEST='1'),
                        dict(DISPATCH_CODEX_PROJECT=str(self.project)), dict(DISPATCH_WORK_DIR=str(self.jobs))):
                with patch.dict(os.environ, bad), self.assertRaises(artwork.Manual):
                    worker.main(['--doctor'])
            key.assert_not_called()
            models.assert_not_called()
            with self.assertRaisesRegex(artwork.Manual, '模型目录'):
                worker.main(['--doctor'])
            self.station.assert_not_called()
            key.assert_called_once_with('zaomeng.dispatch.worker')
            models.return_value = True
            self.assertEqual(worker.main(['--doctor']), 0)
            self.station.assert_called_once_with(base/'jobs', {}, defer_busy=False)
            self.models.assert_not_called()
            self.channels.assert_not_called()
            self.site.action.assert_not_called()
            self.make.assert_not_called()

    def test_managed_production_polls_twenty_distinct_leases_and_never_issues_the_twenty_first(self):
        base = self.project.parent / 'production'
        (base.parent / 'production-capacity.json').write_text('{"capacity":20}')
        del os.environ['DISPATCH_WORKER_TOKEN']
        os.environ.update(DISPATCH_PRODUCTION_STATION='1', DISPATCH_CONCURRENCY='20',
                          DISPATCH_WORK_DIR=str(base/'jobs'), DISPATCH_CODEX_PROJECT=str(base/'project'))
        running = set()
        claims = []
        gate = threading.Barrier(21, timeout=10)

        def action(operation, **data):
            if operation == 'station':
                self.assertEqual(data['capacity'], 20)
                return {'success': True}
            self.assertEqual(operation, 'claim')
            self.assertEqual(data, dict(slots=20, station='windows', twoStage=True, singleReview=True))
            claims.append(len(claims))
            return {'job': dict(jobId=str(claims[-1]), lease='synthetic-lease-test')}

        def produce(site, job, root, *, on_settled, on_failed_lease):
            self.assertTrue(callable(on_failed_lease))
            running.add(threading.get_ident())
            gate.wait()
            on_settled()
            return True

        def at_capacity(seconds):
            worker.STOP.set()
            gate.wait()

        self.make.side_effect = produce
        self.site.action.side_effect = action
        with patch.object(worker, '__file__', str(base/'worker/worker.py')), \
                patch.object(image_channels, '__file__', str(base/'worker/image_channels.py')), \
                patch.object(worker, 'keychain', return_value='fixture'), \
                patch.object(trial_doctor, 'inspect_production_models') as catalog, \
                patch.object(worker.STOP, 'wait', side_effect=at_capacity):
            self.assertEqual(worker.main([], managed=True), 0)
            catalog.assert_called_once_with()
        self.assertEqual(len(claims), 20)
        self.assertEqual(len(running), 20)
        self.assertFalse(list((base/'jobs').glob('claim-review-*')))
        self.assertEqual(self.site.action.call_args.kwargs['state'], 'stopped')

    def test_resident_requires_a_private_installation_and_dedicated_credential(self):
        base = self.project.parent / 'resident_test'
        os.environ.update(DISPATCH_RESIDENT_TEST='1', DISPATCH_SITE_URL='http://127.0.0.1:5016', DISPATCH_IMAGE_CHANNELS='primary',
                          DISPATCH_CONCURRENCY='1', DISPATCH_WORK_DIR=str(base / 'jobs'),
                          DISPATCH_CODEX_PROJECT=str(base / 'project'))
        with patch.object(worker, '__file__', str(base / 'worker/worker.py')), \
                patch.object(worker, 'keychain', return_value='fixture') as key, \
                patch('windows_resident.boot_id', return_value='fixture'):
            with self.assertRaises(artwork.Manual):
                worker.main(['--doctor'])
            del os.environ['DISPATCH_WORKER_TOKEN']
            for args in ([], ['--once'], ['--once', '--doctor']):
                with self.assertRaises(artwork.Manual):
                    worker.main(args)
            for bad in (dict(DISPATCH_SITE_URL='https://zaomengai.icu'), dict(DISPATCH_CONCURRENCY='2'),
                        dict(DISPATCH_IMAGE_CHANNELS='rh-both'), dict(DISPATCH_DEV_TRIAL='1'),
                        dict(DISPATCH_LAN_CA_FILE='test'), dict(DISPATCH_IMAGE_CHANNELS=''),
                        dict(DISPATCH_WORK_DIR=str(self.jobs)), dict(DISPATCH_CODEX_PROJECT=str(self.project))):
                with patch.dict(os.environ, bad), self.assertRaises(artwork.Manual):
                    worker.main(['--doctor'])
            key.assert_not_called()
            self.site.action.return_value = {'success': True, 'residentTest': True}
            self.assertEqual(worker.main(['--doctor']), 0)
            self.channels.assert_called_once_with()
            self.models.assert_not_called()
            key.assert_called_once_with('zaomeng.dispatch.worker.resident_test')
            self.site.action.assert_called_once_with('station', platform='windows', state='starting', active=0, capacity=1)
            self.make.assert_not_called()

    def test_resident_login_waits_for_both_channels_then_checks_photoshop_and_polls(self):
        base = self.project.parent / 'resident_test'
        del os.environ['DISPATCH_WORKER_TOKEN']
        os.environ.update(DISPATCH_RESIDENT_TEST='1', DISPATCH_SITE_URL='http://127.0.0.1:5016', DISPATCH_IMAGE_CHANNELS='primary',
                          DISPATCH_CONCURRENCY='1', DISPATCH_WORK_DIR=str(base / 'jobs'), DISPATCH_CODEX_PROJECT=str(base / 'project'))
        self.channels.side_effect = [artwork.Manual('catalog missing'), None]
        with patch.object(worker, '__file__', str(base / 'worker/worker.py')), \
                patch.object(worker, 'keychain', return_value='fixture'), \
                patch('windows_resident.ResidentStation') as cls, patch.object(worker.STOP, 'wait') as wait:
            station = cls.return_value
            station.hold = False
            station.stopping.return_value = False
            station.online.return_value = True
            station.claim.return_value = (None, None)
            def poll(delay):
                if delay == 60:
                    station.claim.assert_not_called()
                    self.station.assert_not_called()
                else:
                    worker.STOP.set()
            wait.side_effect = poll
            self.assertEqual(worker.main([], managed=True), 0)
            station.report.assert_called_once_with('check')
            station.claim.assert_called_once_with(slots=1, twoStage=True, singleReview=True)
        self.assertEqual(self.channels.call_count, 2)
        self.station.assert_called_once_with(base / 'jobs', {}, defer_busy=True)
        self.models.assert_not_called()
        self.make.assert_not_called()

    def test_never_use_a_trial_snapshot_for_ordinary_queue_or_archive(self):
        for key, value in [('DISPATCH_CODEX_PROJECT', str(self.project.parent / ('dev-' + 'a'*64) / 'project')),
                           ('DISPATCH_WORK_DIR', str(self.project / 'jobs')), ('DISPATCH_ASSET_HOSTS', ''),
                           ('DISPATCH_DEV_TRIAL', '1'), ('DISPATCH_IMAGE_CHANNELS', 'primary'),
                           ('DISPATCH_SITE_URL', 'https://192.168.31.220:5002')]:
            with self.subTest(key=key), patch.dict(os.environ, {key:value}), self.assertRaises(artwork.Manual):
                worker.main()
        self.archive.assert_not_called()
        self.site.action.assert_not_called()
        self.make.assert_not_called()

    def test_closed_or_busy_photoshop_and_low_disk_do_not_consume_orders(self):
        for failure in (artwork.PhotoshopBusy, artwork.PhotoshopUnavailable, artwork.PlateSpaceLow):
            self.space.side_effect = [None, failure('测试')] if failure is artwork.PlateSpaceLow else None
            self.idle.side_effect = None if failure is artwork.PlateSpaceLow else failure('测试')
            with self.subTest(failure=failure):
                self.assertEqual(worker.main(), 1)
        self.site.action.assert_not_called()
        self.make.assert_not_called()

    def test_regular_poll_resumes_after_photoshop_is_idle(self):
        sys.argv.pop()
        self.idle.side_effect = [artwork.PhotoshopBusy('busy'), None]
        self.site.action.return_value = {'job': None}
        with patch.object(worker.STOP, 'wait', side_effect=lambda _: worker.STOP.set() if self.site.action.called else None):
            self.assertEqual(worker.main(), 0)
        self.assertEqual(self.idle.call_count, 2)
        self.site.action.assert_called_once_with('claim', slots=1, twoStage=True, singleReview=True)
        self.make.assert_not_called()

    def test_once_reports_real_result_without_replaying_or_printing_raw_exceptions(self):
        for result, code in [(True, 0), (False, 1), (None, 1), (RuntimeError('private-detail'), 1)]:
            with self.subTest(result=result):
                self.site.reset_mock()
                self.make.reset_mock()
                self.make.side_effect = [result]
                self.assertEqual(worker.main(), code)
                self.site.action.assert_called_once_with('claim', slots=1, twoStage=True, singleReview=True)
                self.make.assert_called_once()
                self.site.client.close.assert_called_once()
        self.assertNotIn('private-detail', self.output.getvalue())

    def test_stop_during_preclaim_probe_does_not_claim(self):
        self.idle.side_effect = lambda **_: worker.STOP.set()
        self.assertEqual(worker.main(), 0)
        self.site.action.assert_not_called()


class WindowsStorage(unittest.TestCase):
    def test_windows_runtime_space_is_checked_outside_the_trial(self):
        with patch.object(sys, 'platform', 'win32'), patch.dict(os.environ, {}, clear=True), \
                patch.object(artwork, 'check_windows_runtime_space', side_effect=artwork.PlateSpaceLow('盘满')), \
                self.assertRaisesRegex(artwork.PlateSpaceLow, '盘满'):
            artwork.check_plate_space('.')
