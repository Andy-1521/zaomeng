"""Offline exercise of the single-order Windows acceptance boundary."""
from contextlib import ExitStack
import os
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

import windows_acceptance as acceptance
from windows_station import interrupted


class Acceptance(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.root = Path(self.stack.enter_context(tempfile.TemporaryDirectory())).resolve() / 'acceptance'
        self.jobs = self.root / 'jobs'
        self.jobs.mkdir(parents=True)
        self.site = Mock()
        self.options = dict(slots=1, twoStage=True, singleReview=True)
        self.preview = dict(jobId=str(uuid4()), lease=str(uuid4()), flatStage='preview', attempt=1, version=1,
                            order=dict(id=str(uuid4()), orderNumber='DP' + str(uuid4()), imageOnly=False))
        self.flat = dict(flatVersion=2, flatReferenceKey='effect.png', flatComparisonKey='compare.jpg', flatSha256='a'*64)
        self.approved = dict(self.preview, **self.flat, lease=str(uuid4()), flatStage='approved', attempt=2,
                             version=4, flatReferenceUrl='https://assets.example/effect.png')

    def station(self):
        station = acceptance.AcceptanceStation(self.site, self.jobs, threading.Event())
        station.last_ack = time.monotonic()
        return station

    def claim(self, station, job):
        self.site.action.return_value = {'job': job}
        return station.claim(**self.options)

    def produce(self, site, job, root, *, scoped_trial):
        self.assertTrue(scoped_trial)
        self.site.action.return_value = dict(success=True, status='review', version=2)
        if job['flatStage'] == 'preview':
            site.action('flat', version=1, jobId=job['jobId'], effectKey='effect.png', comparisonKey='compare.jpg',
                        checks={'flatSha256': self.flat['flatSha256']})
        else:
            site.action('submit', jobId=job['jobId'], psdKey='draft.psd', effectKey='effect.png', comparisonKey='compare.jpg')
        return True

    def preview_pass(self):
        station = self.station()
        self.assertEqual(self.claim(station, None), (None, None))
        self.assertEqual(station.snapshot()['state'], 'ready')
        job, marker = self.claim(station, self.preview)
        self.site.action.assert_called_with('claim', station='windows', **self.options)
        self.assertTrue(marker.exists())
        self.assertTrue(station.make(self.produce, job, marker))
        self.assertTrue(station.stopping())
        self.assertFalse(marker.exists())
        self.assertEqual(self.claim(station, self.preview), (None, None))
        self.assertNotIn(job['lease'], (self.jobs / 'acceptance-flat.json').read_text())

    def test_two_separate_launches_and_never_a_second_order(self):
        self.preview_pass()
        station = self.station()
        job, marker = self.claim(station, self.approved)
        self.assertTrue(station.make(self.produce, job, marker))
        self.assertTrue(station.stopping())
        self.assertFalse(interrupted(self.jobs))
        with self.assertRaises(RuntimeError):
            self.station()

    def test_wrong_stage_or_identity_keeps_claim_journal(self):
        self.preview_pass()
        for changes in (dict(attempt=1), dict(version=5), dict(jobId=str(uuid4())), dict(flatStage='preview'),
                        dict(order=dict(self.preview['order'], id=str(uuid4()))), dict(flatVersion=3),
                        dict(flatSha256='b'*64), dict(flatComparisonKey='other'), dict(flatReferenceKey='other')):
            with self.subTest(changes=changes), tempfile.TemporaryDirectory() as tmp:
                jobs = Path(tmp).resolve()
                (jobs/'acceptance-flat.json').write_bytes((self.jobs / 'acceptance-flat.json').read_bytes())
                station = acceptance.AcceptanceStation(self.site, jobs, threading.Event())
                station.last_ack = time.monotonic()
                with self.assertRaises(ValueError):
                    self.claim(station, dict(self.approved, **changes))
                self.assertTrue(station.hold and station.stopping())
                self.assertTrue(interrupted(jobs))

    def test_first_claim_requires_new_two_stage_lease(self):
        station = self.station()
        with self.assertRaises(ValueError):
            self.claim(station, dict(self.preview, singleReview=True))
        self.assertTrue(interrupted(self.jobs))
        self.assertTrue(station.stopping())

    def test_failure_or_ambiguous_receipt_stays_held(self):
        station = self.station()
        job, marker = self.claim(station, self.preview)
        self.assertFalse(station.make(Mock(return_value=True), job, marker))
        self.assertTrue(station.stopping() and interrupted(self.jobs))

    def test_deadline_never_claims(self):
        station = self.station()
        with patch.object(time, 'monotonic', return_value=station.deadline):
            self.assertEqual(self.claim(station, self.preview), (None, None))
            self.assertTrue(station.stopping())
        self.site.action.assert_not_called()

    def test_billing_pending_preserves_claim_even_after_flat_receipt(self):
        station = self.station()
        job, marker = self.claim(station, self.preview)
        with patch('windows_station.windows_billing_pending', return_value=True):
            self.assertFalse(station.make(self.produce, job, marker))
        self.assertTrue(marker.exists() and station.hold and station.stopping())
        with self.assertRaises(acceptance.artwork.Manual):
            acceptance.require_clear(self.jobs)

    def test_nonlocal_launch_refused(self):
        with patch.object(acceptance.windows_service, 'local_owner', return_value=False), self.assertRaises(RuntimeError):
            acceptance.consent(None)

    def test_check_is_isolated_and_never_asks_or_claims(self):
        env = dict(DISPATCH_SITE_URL=acceptance.ORIGIN, DISPATCH_CONCURRENCY='1',
                   DISPATCH_CODEX_PROJECT=str(self.root/'project'), DISPATCH_WORK_DIR=str(self.jobs),
                   DISPATCH_ASSET_HOSTS='cdn.example')
        self.stack.enter_context(patch.dict(os.environ, env, clear=True))
        self.stack.enter_context(patch.object(acceptance.sys, 'platform', 'win32'))
        for obj, name in ((acceptance.artwork, 'check_plate_space'), (acceptance.artwork, 'Models'),
                          (acceptance.worker, 'check_windows_project'), (acceptance.artwork, 'photoshop_lock'),
                          (acceptance.trial_doctor, 'inspect_station')):
            self.stack.enter_context(patch.object(obj, name))
        self.site.action.return_value = {'success': True}
        self.stack.enter_context(patch.object(acceptance.worker, 'Site', return_value=self.site))
        token = self.stack.enter_context(patch.object(acceptance.worker, 'keychain', return_value='fixture'))
        consent = self.stack.enter_context(patch.object(acceptance, 'consent'))
        self.assertEqual(acceptance.run(self.root, check_only=True), 0)
        token.assert_called_once_with('zaomeng.dispatch.worker.acceptance')
        consent.assert_not_called()
        self.site.action.assert_called_once_with('station', platform='windows', state='starting', active=0, capacity=1)
        os.environ['DISPATCH_SITE_URL'] = 'https://zaomengai.icu'
        with self.assertRaises(RuntimeError):
            acceptance.run(self.root, check_only=True)
        token.assert_called_once()


if __name__ == '__main__':
    unittest.main()
