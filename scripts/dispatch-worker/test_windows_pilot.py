"""Foreground trial against a fake site and disposable local journals only."""
from contextlib import ExitStack, redirect_stdout
import ctypes
from hashlib import sha256
from io import StringIO
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
import uuid

import httpx

import windows_pilot as pilot
import windows_station


class PilotTests(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        enter = stack.enter_context
        self.output = enter(redirect_stdout(StringIO()))
        base = Path(enter(tempfile.TemporaryDirectory())).resolve()
        self.root = base / 'development'
        self.jobs = self.root / 'jobs'
        self.jobs.mkdir(parents=True)
        self.paired = base / 'paired'
        for folder in ('auto', 'watch'):
            (self.paired / folder).mkdir(parents=True)
        self.identity = base / 'ZaomengDispatch/trial/paired'
        self.identity.mkdir(parents=True)
        for path in (self.identity / 'client.crt', self.identity / 'client.key', self.paired / 'server.crt'):
            path.touch()
        enter(patch.dict(os.environ, {'LOCALAPPDATA': str(base), 'DISPATCH_ASSET_HOSTS': 'test.invalid',
                                      'DISPATCH_WORKER_TOKEN': 'unused'}, clear=True))
        enter(patch.object(pilot, 'PAIRED', self.paired))
        enter(patch.object(pilot, 'sys', SimpleNamespace(platform='win32')))
        enter(patch.object(pilot.signal, 'signal'))
        self.stop = threading.Event()
        enter(patch.object(pilot.worker, 'STOP', self.stop))
        self.now = time.monotonic()
        enter(patch.object(pilot, 'time', SimpleNamespace(monotonic=lambda: self.now)))
        self.wait = enter(patch.object(self.stop, 'wait', side_effect=self.tick))
        # Keep the real initial and final heartbeats. Tests drive changes between polls explicitly.
        enter(patch.object(pilot.Pilot, 'monitor', return_value=None))
        self.owner = enter(patch.object(pilot.windows_service, 'local_owner', return_value=True))
        self.popup = enter(patch.object(ctypes, 'windll', create=True)).user32.MessageBoxW
        self.popup.return_value = 6
        self.space = enter(patch.object(pilot.artwork, 'check_plate_space'))
        self.idle = enter(patch.object(pilot.artwork, 'check_photoshop_idle'))
        self.preflight = enter(patch.object(pilot.image_channels, 'preflight', return_value=True))
        self.models = enter(patch.object(pilot.image_channels, 'check_models', return_value=True))
        self.inspect = enter(patch.object(pilot.trial_doctor, 'inspect_station', return_value=True))
        self.config = enter(patch.object(pilot.project_artist, 'configuration'))
        self.produce = enter(patch.object(pilot.worker, 'run_job', return_value=True))
        self.abort = enter(patch.object(pilot.worker, 'stop_before_production', return_value=True))
        self.client = enter(patch.object(pilot.worker, 'Site'))
        self.site = self.client.return_value
        self.site.action.side_effect = self.action
        self.heartbeat = Mock(return_value={'success': True, 'trial': True})
        self.job = dict(jobId=str(uuid.uuid4()), lease='L' * 24, attempt=1, version=1, flatStage='preview',
                        singleReview=True, order=dict(orderNumber='DPtest', imageOnly=False))
        self.reply = {'trial': True, 'job': self.job}
        self.claim = Mock(return_value=self.reply)

    def tick(self, seconds):
        self.assertLess(self.wait.call_count, 8, 'unexpected endless polling')
        self.now += seconds

    def action(self, action, **data):
        if action == 'station':
            self.assertEqual(data, dict(scope='trial', platform='windows', capacity=1,
                                        active=data['active'], state=data['state']))
            return self.heartbeat(**data)
        self.assertEqual((action, data), ('claimTrial', {}))
        self.assertEqual(len(list(self.jobs.glob('claim-review-*'))), 1)
        return self.claim()

    def assert_held(self):
        self.assertTrue(windows_station.interrupted(self.jobs))
        self.assertEqual(self.heartbeat.call_args.kwargs['state'], 'review')
        self.stop.clear()
        claims = self.claim.call_count
        prompts = self.popup.call_count
        with self.assertRaises(pilot.artwork.Manual):
            pilot.run(self.root)
        self.assertEqual(self.claim.call_count, claims)
        self.assertEqual(self.popup.call_count, prompts)

    def test_development_identity_only_no_general_token(self):
        self.assertIs(pilot.configure(self.root), self.site)
        self.client.assert_called_once_with('https://192.168.31.220:5002', None, ['test.invalid'],
                                            trial_cert=(self.identity / 'client.crt', self.identity / 'client.key'))
        self.assertNotIn('DISPATCH_WORKER_TOKEN', os.environ)
        self.assertEqual(os.environ['DISPATCH_CONCURRENCY'], '1')
        self.assertEqual(os.environ['DISPATCH_LAN_CA_FILE'], str(self.paired / 'server.crt'))
        self.assertEqual(os.environ['DISPATCH_DEV_TRIAL'], '1')
        self.assertEqual(os.environ['DISPATCH_IMAGE_CHANNELS'], 'primary')

    def test_rejects_production_other_os_or_missing_pair_before_client_creation(self):
        with self.assertRaises(RuntimeError):
            pilot.run(self.root.parent / 'production')
        with patch.object(pilot.sys, 'platform', 'darwin'), self.assertRaises(RuntimeError):
            pilot.run(self.root)
        (self.identity / 'client.crt').unlink()
        with self.assertRaises((OSError, RuntimeError)):
            pilot.run(self.root)
        self.client.assert_not_called()
        self.popup.assert_not_called()

    def test_service_allows_pilot_and_local_check_but_no_task_or_production_pilot(self):
        service = pilot.windows_service
        client = Mock()
        modules = {'win32com': SimpleNamespace(client=client), 'win32com.client': client,
                   'desktop_maintenance': Mock()}
        def invoke(mode, action, selection=''):
            path = self.root.parent / mode / 'worker/windows_service.py'
            with patch.dict(sys.modules, modules), patch.object(sys, 'argv', ['service', action]), \
                    patch.object(sys, 'path', list(sys.path)), patch.object(service, '__file__', str(path)), \
                    patch.object(service, 'check_install'), patch.object(service, 'configure', return_value=mode), \
                    patch('builtins.input', return_value=selection):
                return service.main()
        with patch.object(pilot, 'run', return_value=0) as run:
            for action, selection, check in (('pilot', '', False), ('menu', '2', False), ('check', '', True)):
                self.assertEqual(invoke('development', action, selection), 0)
                run.assert_called_once_with(self.root, check_only=check)
                run.reset_mock()
            for mode, action in (('production', 'pilot'), ('development', 'run'), ('development', 'enable')):
                with self.assertRaises(RuntimeError):
                    invoke(mode, action)
            run.assert_not_called()
        client.Dispatch.assert_not_called()

    def test_unattended_or_not_local_owner_never_polls(self):
        self.owner.return_value = False
        with self.assertRaises(RuntimeError):
            pilot.run(self.root)
        self.site.client.close.assert_called_once()
        self.site.action.assert_not_called()
        self.popup.assert_not_called()

    def test_local_owner_must_still_be_present_at_consent(self):
        self.owner.side_effect = [True, False]
        with self.assertRaises(RuntimeError):
            pilot.run(self.root)
        self.popup.assert_not_called()
        self.claim.assert_not_called()

    def test_no_window_and_bad_or_missing_heartbeat_do_not_claim(self):
        self.heartbeat.return_value = {'success': True, 'trial': False}
        self.assertEqual(pilot.run(self.root), 1)
        for reply in (None, {}, {'trial': True}, {'success': True}, {'success': 1, 'trial': True},
                      {'success': True, 'trial': 1}, httpx.ReadTimeout('private')):
            with self.subTest(reply=reply):
                self.stop.clear()
                self.heartbeat.side_effect = [reply, reply]
                with self.assertRaises(RuntimeError):
                    pilot.run(self.root)
        self.assertNotIn('private', self.output.getvalue())
        self.inspect.assert_not_called()
        self.popup.assert_not_called()
        self.claim.assert_not_called()
        self.assertFalse(windows_station.interrupted(self.jobs))

    def test_check_only_and_failed_preflight_do_not_enter_paid_flow(self):
        self.assertEqual(pilot.run(self.root, check_only=True), 0)
        self.site.action.assert_not_called()
        self.models.assert_not_called()
        for check in self.preflight, self.inspect, self.models:
            with self.subTest(check=check), self.assertRaises(RuntimeError):
                self.stop.clear()
                check.return_value = False
                try:
                    pilot.run(self.root)
                finally:
                    check.return_value = True
        self.popup.assert_not_called()
        self.claim.assert_not_called()

    def test_declined_or_failed_prompt_never_claims(self):
        for result in (7, 0, 2):
            self.stop.clear()
            self.popup.return_value = result
            self.assertEqual(pilot.run(self.root), 1)
        self.assertIn('付费', self.popup.call_args.args[1])
        self.assertIn('仅送审', self.popup.call_args.args[1])
        self.assertTrue(self.popup.call_args.args[3] & 0x100, 'No must be the default choice')
        self.claim.assert_not_called()
        self.produce.assert_not_called()
        self.assertFalse(windows_station.interrupted(self.jobs))

    def test_never_uses_general_or_named_claim_options(self):
        station = pilot.Pilot(self.site, self.jobs, 1, self.stop)
        station.pulse()
        for options in ({'slots': 1}, {'number': 'DPtest'}, {'station': 'windows'}):
            with self.assertRaises(ValueError):
                station.request_job(options)
        self.claim.assert_not_called()

    def test_running_queue_or_old_paired_worker_blocks_simultaneous_trial(self):
        for path in (self.jobs / '.queue.lock', self.paired / '.dev-task.lock',
                     self.paired / 'auto/.dev-task.lock', self.paired / 'watch/.dev-task.lock'):
            with self.subTest(folder=path.parent.name), pilot.artwork.photoshop_lock(path), \
                    self.assertRaisesRegex(RuntimeError, '已有开发任务'):
                pilot.run(self.root)
        self.site.action.assert_not_called()
        self.popup.assert_not_called()

    def test_lost_heartbeat_pauses_until_fresh_trial_ack(self):
        station = pilot.Pilot(self.site, self.jobs, 1, self.stop)
        ok = {'success': True, 'trial': True}
        self.heartbeat.side_effect = [ok, httpx.ReadTimeout('offline'), ok]
        self.claim.side_effect = [{'trial': True, 'job': None}, self.reply]
        station.pulse()
        def refresh(seconds):
            self.tick(seconds)
            station.pulse()
        self.wait.side_effect = refresh
        self.assertTrue(station.wait_one(self.now + 60))
        self.assertEqual(self.wait.call_count, 2)
        self.assertEqual(self.claim.call_count, 2)
        self.produce.assert_called_once()

    def test_revocation_while_journaling_cannot_claim_or_leave_false_hold(self):
        station = pilot.Pilot(self.site, self.jobs, 1, self.stop)
        station.pulse()
        self.heartbeat.return_value = {'success': True, 'trial': False}
        with patch.object(windows_station.os, 'fsync', side_effect=lambda _: station.pulse()):
            self.assertEqual(station.claim(), (None, None))
        self.claim.assert_not_called()
        self.assertFalse(windows_station.interrupted(self.jobs))

    def test_deadline_while_journaling_cannot_trigger_late_claim(self):
        station = pilot.Pilot(self.site, self.jobs, 1, self.stop)
        station.pulse()
        with patch.object(windows_station.os, 'fsync', side_effect=lambda _: self.tick(2)):
            self.assertFalse(station.wait_one(self.now + 1))
        self.claim.assert_not_called()
        self.assertFalse(windows_station.interrupted(self.jobs))

    def test_empty_then_one_new_order_and_only_one_scoped_review(self):
        self.claim.side_effect = [{'trial': True, 'job': None}, self.reply, self.reply]
        self.assertEqual(pilot.run(self.root), 0)
        self.popup.assert_called_once()
        self.assertEqual(self.claim.call_count, 2)
        self.produce.assert_called_once_with(self.site, self.job, self.jobs, scoped_trial=True)
        self.assertEqual(self.heartbeat.call_args.kwargs['state'], 'stopped')
        self.site.client.close.assert_called_once()
        self.assertFalse(windows_station.interrupted(self.jobs))

    def test_exhausted_or_stop_ends_without_production(self):
        self.claim.return_value = {'trial': True, 'job': None, 'exhausted': True}
        self.assertEqual(pilot.run(self.root), 1)
        self.stop.clear()
        (self.jobs / 'stop').touch()
        self.assertEqual(pilot.run(self.root), 1)
        self.claim.assert_called_once()
        self.produce.assert_not_called()
        self.assertFalse(windows_station.interrupted(self.jobs))

    def test_busy_photoshop_and_preconnect_failures_only_retry_before_claim(self):
        self.idle.side_effect = [pilot.artwork.PhotoshopBusy('busy'), None, None]
        self.claim.side_effect = [httpx.ConnectError('offline'), self.reply]
        self.assertEqual(pilot.run(self.root), 0)
        self.assertEqual(self.idle.call_count, 3)
        self.assertEqual(self.claim.call_count, 2)
        self.produce.assert_called_once()
        self.assertFalse(windows_station.interrupted(self.jobs))

    def test_lost_or_malformed_claim_never_replays_even_after_restart(self):
        for reply in (httpx.ReadTimeout('lost'), httpx.WriteError('uncertain'), None, {}, {'trial': True},
                      {'job': self.job}, {'trial': 1, 'job': self.job}, {'trial': False, 'job': self.job},
                      dict(self.reply, extra=True), dict(self.reply, exhausted=True),
                      {'trial': True, 'job': None, 'exhausted': 1}, {'trial': True, 'job': []}):
            with self.subTest(reply=reply):
                self.stop.clear()
                self.claim.reset_mock()
                self.claim.side_effect = [reply, self.reply]
                with self.assertRaises((httpx.HTTPError, ValueError)):
                    pilot.run(self.root)
                self.assert_held()
                self.claim.assert_called_once()
                self.produce.assert_not_called()
                marker, = self.jobs.glob('claim-review-*')
                self.assertNotIn(self.job['lease'], marker.read_text())
                marker.unlink()

    def test_owned_retry_is_reported_but_never_made(self):
        self.job['attempt'] = 2
        with self.assertRaises(ValueError):
            pilot.run(self.root)
        self.abort.assert_called_once()
        self.produce.assert_not_called()
        self.assert_held()

    def test_failed_or_uncertain_production_holds_journal_on_restart(self):
        for result in (False, None, RuntimeError('interrupted'), httpx.ReadTimeout('submission receipt lost')):
            with self.subTest(result=result):
                self.stop.clear()
                self.produce.reset_mock()
                self.produce.side_effect = [result]
                if isinstance(result, Exception):
                    with self.assertRaises(type(result)):
                        pilot.run(self.root)
                else:
                    self.assertEqual(pilot.run(self.root), 1)
                self.assert_held()
                self.produce.assert_called_once()
                marker, = self.jobs.glob('claim-review-*')
                marker.unlink()

    def test_unconfirmed_fee_blocks_new_pilot_before_request(self):
        (self.jobs / 'billing-review-unresolved.json').touch()
        with self.assertRaises(pilot.artwork.Manual):
            pilot.run(self.root)
        self.site.action.assert_not_called()
        self.popup.assert_not_called()

    def test_expiry_or_revocation_during_photoshop_check_does_not_send_or_journal(self):
        for event in ('expired', 'revoked'):
            with self.subTest(event=event):
                station = pilot.Pilot(self.site, self.jobs, 1, self.stop)
                station.pulse()
                def change(**_):
                    if event == 'expired':
                        self.now += 2
                    else:
                        station.allowed = False
                self.idle.side_effect = change
                self.assertFalse(station.wait_one(self.now + 1))
                self.claim.assert_not_called()
                self.assertFalse(windows_station.interrupted(self.jobs))

    def test_success_with_unresolved_fee_still_requires_review(self):
        def pending(*_, **kwargs):
            label = sha256(self.job['jobId'].encode()).hexdigest()[:16]
            (self.jobs / f'billing-review-{label}.json').touch()
            return True
        self.produce.side_effect = pending
        self.assertEqual(pilot.run(self.root), 1)
        self.assert_held()


if __name__ == '__main__':
    unittest.main()
