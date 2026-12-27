"""Offline guided trial with synthetic orders, no scheduler, real site or credentials."""
from contextlib import ExitStack
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch
from urllib.parse import urlsplit
from uuid import uuid4

import windows_guided as guided
from windows_station import interrupted


def utc(seconds):
    return (datetime.now(timezone.utc) + timedelta(seconds=seconds)).isoformat().replace('+00:00', 'Z')


class Guided(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.root = Path(self.stack.enter_context(tempfile.TemporaryDirectory())).resolve() / 'guided'
        self.jobs = self.root / 'jobs'
        self.jobs.mkdir(parents=True)
        self.site = Mock()
        self.options = dict(slots=1, twoStage=True, singleReview=True)
        self.auth = dict(success=True, trial=True, guided=True, until=utc(600))
        self.job = dict(jobId=str(uuid4()), lease=str(uuid4()), flatStage='preview', attempt=1, version=1,
                        order=dict(id=str(uuid4()), orderNumber='DP' + str(uuid4()), imageOnly=False))
        self.keys = dict(flatVersion=2, flatSha256='b' * 64, flatReferenceKey='flat.png', flatComparisonKey='proof.jpg')
        self.approved = dict(self.job, **self.keys, lease=str(uuid4()), flatStage='approved', attempt=2,
                             version=4, flatReferenceUrl='https://assets.example/flat.png')

    def station(self):
        return guided.GuidedStation(self.site, self.jobs, threading.Event())

    def online(self, auth=None):
        station = self.station()
        self.site.action.return_value = self.auth if auth is None else auth
        station.pulse()
        self.site.action.assert_called_with('station', platform='windows', scope='trial', state='starting',
                                            active=0, capacity=1)
        return station

    def produce(self, site, job, root, *, scoped_trial):
        self.assertTrue(scoped_trial)
        self.site.action.return_value = dict(success=True, status='review', version=2)
        if job['flatStage'] == 'preview':
            site.action('flat', jobId=job['jobId'], effectKey='flat.png', comparisonKey='proof.jpg',
                        checks={'flatSha256': self.keys['flatSha256']})
        else:
            site.action('submit', jobId=job['jobId'], psdKey='result.psd')
        return True

    def preview(self):
        station = self.online()
        self.assertLessEqual(station.deadline, time.monotonic() + 601)
        self.site.action.return_value = {'trial': True, 'job': None}
        self.assertEqual(station.claim(**self.options), (None, None))
        self.site.action.assert_called_with('claimTrial')
        self.site.action.return_value = {'trial': True, 'job': self.job}
        job, marker = station.claim(**self.options)
        self.site.action.assert_called_with('claimTrial')
        self.assertTrue(station.make(self.produce, job, marker))
        self.assertTrue(station.stopping())
        record = json.loads((self.jobs / 'guided-flat.json').read_bytes())
        self.assertEqual(record['jobId'], self.job['jobId'])
        self.assertNotIn('lease', record)
        self.assertFalse((self.jobs / 'acceptance-flat.json').exists())

    def test_two_launches_after_expiry_bound_to_same_job_and_never_generic_claim(self):
        self.preview()
        station = self.online(dict(self.auth, until=utc(-120)))
        self.site.action.return_value = {'job': self.approved}
        job, marker = station.claim(**self.options)
        self.site.action.assert_called_with('claimOrder', orderNumber=self.job['order']['orderNumber'],
                                            jobId=self.job['jobId'], expectedFlatVersion=2, approvedOnly=True)
        self.assertTrue(station.make(self.produce, job, marker))
        self.assertTrue(station.stopping())
        self.assertTrue((self.jobs / 'guided-psd.json').is_file())
        self.assertFalse(interrupted(self.jobs))
        with self.assertRaises(RuntimeError):
            self.station()
        self.assertNotIn('claim', [c.args[0] for c in self.site.action.call_args_list])

    def test_unauthorized_or_expired_station_never_claims(self):
        for reply in ({'success': True}, dict(self.auth, trial=False), dict(self.auth, guided=1),
                      dict(self.auth, until='tomorrow'), dict(self.auth, until=utc(-10)),
                      dict(self.auth, until='2099-01-01T00:00:00')):
            with self.subTest(reply=reply):
                station = self.online(reply)
                self.assertEqual(station.claim(**self.options), (None, None))
                self.assertTrue(station.stopping())
        self.assertTrue(all(c.args == ('station',) for c in self.site.action.call_args_list))

    def test_lost_first_receipt_has_no_fallback(self):
        station = self.online()
        self.site.action.return_value = {'job': self.job}
        with self.assertRaises(ValueError):
            station.claim(**self.options)
        self.assertTrue(station.hold and station.stopping() and interrupted(self.jobs))
        self.site.action.assert_called_with('claimTrial')

    def test_floating_until_never_extends_local_limit_or_cancels_valid_trial(self):
        station = self.online(dict(self.auth, until=utc(7300)))
        local_limit = station.deadline
        self.assertLessEqual(local_limit, time.monotonic() + 7200)
        for delta in (7500, 7290, 7205):
            self.site.action.return_value = dict(self.auth, until=utc(delta))
            station.pulse()
            self.assertTrue(station.online() and not station.stopping())
            self.assertEqual(station.deadline, local_limit)
        self.site.action.return_value = dict(self.auth, until=utc(-1))
        station.pulse()
        self.assertEqual(station.claim(**self.options), (None, None))
        self.assertTrue(station.stopping())

    def test_owner_prompt_does_not_consume_the_two_hour_wait(self):
        station = self.station()
        station.deadline = time.monotonic() - 1
        self.site.action.return_value = dict(self.auth, until=utc(7300))
        with station.running():
            self.assertFalse(station.stopping())
            self.assertGreater(station.deadline, time.monotonic() + 7190)

    def test_rejects_mismatched_approved_flat_and_preserves_journal(self):
        self.preview()
        station = self.online()
        self.site.action.return_value = {'job': dict(self.approved, flatSha256='a' * 64)}
        with self.assertRaises(ValueError):
            station.claim(**self.options)
        self.assertTrue(station.hold and interrupted(self.jobs))

    def test_single_review_never_produced(self):
        station = self.online()
        self.site.action.return_value = {'trial': True, 'job': dict(self.job, singleReview=True)}
        with self.assertRaises(ValueError):
            station.claim(**self.options)
        self.assertTrue(interrupted(self.jobs))

    def mock_desktop(self):
        enter = self.stack.enter_context
        enter(patch.dict(os.environ, dict(DISPATCH_SITE_URL='http://127.0.0.1:5001', DISPATCH_CONCURRENCY='1',
                         DISPATCH_WORK_DIR=str(self.jobs), DISPATCH_CODEX_PROJECT=str(self.root/'project'),
                         DISPATCH_ASSET_HOSTS='assets.example'), clear=True))
        enter(patch('sys.platform', 'win32'))
        for name in ('artwork.check_plate_space', 'artwork.Models', 'artwork.photoshop_lock',
                     'worker.check_windows_project', 'trial_doctor.inspect_station'):
            enter(patch(name, autospec=True))
        token = enter(patch('worker.keychain', return_value='fixture'))
        enter(patch('worker.Site', return_value=self.site))
        return token

    def test_check_only_and_owner_decline_never_claim(self):
        enter = self.stack.enter_context
        token = self.mock_desktop()
        owner = enter(patch('windows_service.local_owner', return_value=False))
        queue = enter(patch('worker.run_queue'))
        self.site.action.return_value = self.auth
        self.assertEqual(guided.run(self.root, check_only=True), 0)
        token.assert_called_once_with('zaomeng.dispatch.worker.guided')
        owner.assert_not_called()
        self.site.action.assert_called_once_with('station', platform='windows', scope='trial', state='starting',
                                                 active=0, capacity=1)
        with self.assertRaises(RuntimeError):
            guided.run(self.root)
        with patch('windows_guided.consent', return_value=False):
            self.assertNotEqual(guided.run(self.root), 0)
        queue.assert_not_called()
        os.environ['DISPATCH_WORKER_TOKEN'] = 'wrong'
        with self.assertRaises(RuntimeError):
            guided.run(self.root, check_only=True)
        os.environ.pop('DISPATCH_WORKER_TOKEN')
        os.environ['DISPATCH_SITE_URL'] = 'https://zaomengai.icu'
        with self.assertRaises(RuntimeError):
            guided.run(self.root, check_only=True)

    def test_real_queue_two_stages_with_attachments_and_restricted_transport(self):
        token = self.mock_desktop()
        enter = self.stack.enter_context
        for name in ('signal.signal', 'worker.Models', 'artwork.check_photoshop_idle', 'worker.sync_archives'):
            enter(patch(name))
        enter(patch('project_artist.configuration', return_value=(self.root / 'project', 'cli')))
        confirm = enter(patch('windows_guided.consent', return_value=True))
        self.site.origin = urlsplit('http://127.0.0.1:5001')
        self.job['order'].update(deliveryHours=3, title='fixture', material='test', hollow=True,
                                 createdAt=utc(-300), sourceImageUrls=['photo'], noteAttachments=[{'url': 'note'}],
                                 hollowAttachments=[{'url': 'cutout'}], templateRequired=True)
        self.job['templateUrl'] = self.approved['templateUrl'] = 'template'
        self.approved['flatSha256'] = sha256(b'flat').hexdigest()
        self.site.upload.side_effect = lambda kind, *args: dict(effect='flat.png', comparison='proof.jpg', psd='result.psd')[kind]

        def fetch(url, dest, limit):
            dest.write_bytes(b'flat' if url == self.approved['flatReferenceUrl'] else url.encode())
            return dest

        def action(name, **data):
            if name == 'station':
                self.assertEqual(data['scope'], 'trial')
                return dict(self.auth, until=utc(7200 if phase == 'preview' else -5))
            if name == 'claimTrial' and phase == 'preview':
                self.assertEqual(data, {})
                return {'trial': True, 'job': self.job}
            if name == 'claimOrder' and phase == 'approved':
                self.assertTrue(data['approvedOnly'])
                return {'job': self.approved}
            if name == 'brief':
                return dict(version=4, flatStage='approved')
            if name == 'renew':
                return {'success': True}
            if name == ('flat' if phase == 'preview' else 'submit'):
                return dict(success=True, status='review', version=2 if phase == 'preview' else 5)
            self.fail('Unexpected worker action: ' + name)

        def produce(work, sources, attachments, template, previous, brief, lease, **kwargs):
            self.assertEqual([path.read_bytes() for path in attachments], [b'cutout', b'note'])
            self.assertEqual(template.read_bytes(), b'template')
            self.assertEqual(brief['flatStage'], phase)
            if phase == 'approved':
                self.assertEqual(previous['flatReference'].read_bytes(), b'flat')
            return dict(flatPreview=phase == 'preview', flatSha256=self.approved['flatSha256'])

        self.site.fetch.side_effect = fetch
        self.site.action.side_effect = action
        enter(patch('project_artist.produce', side_effect=produce))
        for phase in ('preview', 'approved'):
            stop = threading.Event()
            timer = threading.Timer(5, stop.set)
            timer.start()
            self.addCleanup(timer.cancel)
            with patch('worker.STOP', stop):
                self.assertEqual(guided.run(self.root), 0)
                self.assertTrue(stop.is_set())
            timer.cancel()
            self.assertFalse(interrupted(self.jobs))
            self.assertEqual(self.site.action.call_args.kwargs['state'], 'stopped')
        self.assertEqual(confirm.call_count, 2)
        self.assertIsNone(confirm.call_args_list[0].args[0])
        self.assertEqual(confirm.call_args.args[0]['jobId'], self.job['jobId'])
        self.assertEqual([c.args for c in token.call_args_list], [('zaomeng.dispatch.worker.guided',)] * 2)
        self.assertEqual([c.args[0] for c in self.site.upload.call_args_list], ['effect', 'comparison', 'psd'])
        self.assertEqual([c.args[0] for c in self.site.action.call_args_list if c.args[0].startswith('claim')],
                         ['claimTrial', 'claimOrder'])


if __name__ == '__main__':
    unittest.main()
