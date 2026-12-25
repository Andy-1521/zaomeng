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
