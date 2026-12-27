"""Offline checks of the resident worker's heartbeat and persistent claim journal."""
from contextlib import ExitStack, redirect_stdout
import hashlib
from io import StringIO
import json
import os
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch
import uuid

import httpx

import windows_station as station


class WindowsStation(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.log = stack.enter_context(redirect_stdout(StringIO()))
        self.site = Mock()
        self.job = {'jobId': str(uuid.uuid4()), 'lease': str(uuid.uuid4())}
        self.options = dict(slots=2, twoStage=True, singleReview=True)
        self.station = self.new_station()
        self.site.action.return_value = {'success': True}

    def new_station(self):
        return station.Station(self.site, self.root, 2, threading.Event())

    def production(self):
        self.root = self.root.resolve() / 'production/jobs'
        self.root.mkdir(parents=True)
        self.options.update(slots=20)
        with patch.dict(os.environ, DISPATCH_PRODUCTION_STATION='1'):
            self.station = station.Station(self.site, self.root, 20, threading.Event())
        self.station.pulse()
        return self.root.parent.parent / 'production-capacity.json'

    def test_production_ramps_from_one_to_twenty_and_drains_without_interrupting_work(self):
        config = self.production()
        (self.root / config.name).write_text('{"capacity":20}')
        self.assertEqual(self.station.snapshot()['capacity'], 1)
        claimed = [self.claim(self.job)]
        self.assertEqual(self.site.action.call_args.kwargs['slots'], 1)
        self.assertEqual(self.claim(self.job), (None, None))
        for slots in (3, 10, 20):
            config.write_text(json.dumps({'capacity':slots}))
            for _ in range(slots - len(claimed)):
                claimed.append(self.claim(dict(self.job, jobId=str(uuid.uuid4()))))
                self.assertEqual(self.site.action.call_args.kwargs['slots'], slots)
            self.assertEqual(self.station.snapshot(), dict(platform='windows', state='busy', active=slots, capacity=slots))
            self.assertEqual(self.claim(self.job), (None, None))
        self.assertEqual(len(set(marker for _, marker in claimed)), 20)
        config.write_text('{"capacity":1}')
        for job, marker in claimed:
            self.assertEqual(self.claim(self.job), (None, None))
            self.assertEqual(self.station.snapshot()['capacity'], self.station.active)
            self.assertTrue(self.station.make(Mock(return_value=True), job, marker))
        self.assertFalse(station.interrupted(self.root))
        self.assertEqual(self.station.snapshot()['capacity'], 1)

    def test_invalid_load_or_link_stops_new_leases_and_recovers_on_a_valid_setting(self):
        config = self.production()
        self.site.action.reset_mock()
        for bad in ('', 'null', '[]', '{"capacity":21}', '{"capacity":true}', '{"capacity":0}',
                    '{"capacity":2,"other":1}', '{"capacity":1.0}', '{"capacity":1}'+' '*300):
            config.write_text(bad)
            self.assertEqual(self.claim(None), (None, None))
            self.assertEqual(self.station.snapshot()['state'], 'check')
        config.write_text('{"capacity":10}')
        os.link(config, self.root/'tampered.json')
        self.assertEqual(self.claim(None), (None, None))
        self.site.action.assert_not_called()
        (self.root/'tampered.json').unlink()
        self.assertEqual(self.claim(None), (None, None))
        self.assertEqual(self.site.action.call_args.kwargs['slots'], 10)
        self.assertEqual(self.station.snapshot()['state'], 'ready')
        self.assertEqual(station.production_capacity(self.root, 5), 0)

    def claim(self, job):
        self.site.action.return_value = {'job': job}
        return self.station.claim(**self.options)

    def restart_held(self):
        self.assertTrue(station.interrupted(self.root))
        with self.assertRaises(station.Manual):
            station.require_clear(self.root)
        after = self.new_station()
        self.site.action.reset_mock(side_effect=True)
        self.site.action.return_value = {'success': True}
        with after.running():
            self.assertTrue(after.online())
            self.assertEqual(after.snapshot()['state'], 'review')
            self.assertEqual(after.claim(**self.options), (None, None))
            after.stop.set()
        for pulse in self.site.action.call_args_list:
            self.assertEqual(pulse.args, ('station',))
            self.assertEqual(pulse.kwargs['state'], 'review')

    def test_startup_monitor_and_clean_exit_publish_only_bounded_status(self):
        ready = threading.Event()

        def ack(action, **data):
            if data['state'] == 'ready':
                ready.set()
            return {'success': True}

        self.site.action.side_effect = ack
        with self.station.running():
            self.assertTrue(self.station.online())
            self.station.report('ready')
            self.assertTrue(ready.wait(2))
        calls = self.site.action.call_args_list
        self.assertEqual(calls[0].kwargs['state'], 'starting')
        self.assertEqual(calls[-1].kwargs['state'], 'stopped')
        for pulse in calls:
            self.assertEqual(pulse.args, ('station',))
            self.assertEqual(pulse.kwargs, dict(platform='windows', state=pulse.kwargs['state'], active=0, capacity=2))
        self.assertFalse(self.station.online())
        self.assertEqual(self.station.claim(**self.options), (None, None))

    def test_heartbeat_requires_fresh_explicit_ack_and_can_recover(self):
        self.assertEqual(self.station.claim(**self.options), (None, None))
        self.site.action.assert_not_called()
        with patch.object(station.time, 'monotonic', side_effect=[100, 159.9, 160, 160]):
            self.station.pulse()
            self.assertTrue(self.station.online())
            self.assertFalse(self.station.online())
            self.assertEqual(self.station.claim(**self.options), (None, None))
        for failure in (httpx.ReadTimeout('private'), ValueError('private'), {}, None, {'success': 1}):
            self.site.action.side_effect = [failure, {'success': True}]
            self.station.pulse()
            self.assertFalse(self.station.online())
            self.assertEqual(self.station.claim(**self.options), (None, None))
            self.station.pulse()
            self.assertTrue(self.station.online())
        self.assertNotIn('private', self.log.getvalue())
        self.assertFalse(station.interrupted(self.root))

    def test_unreadable_journal_is_not_a_clear_restart(self):
        with patch.object(station.os, 'scandir', side_effect=PermissionError('private')):
            self.restart_held()

    def test_stop_before_request_preserves_no_spurious_claim(self):
        self.station.pulse()
        self.site.action.reset_mock()
        with patch.object(station.os, 'fsync', side_effect=lambda _: (self.root / 'stop').touch()):
            self.assertEqual(self.station.claim(**self.options), (None, None))
        self.site.action.assert_not_called()
        self.assertEqual(self.station.snapshot()['state'], 'stopped')
        self.assertFalse(station.interrupted(self.root))

    def test_stop_during_claim_drains_the_inflight_request_then_finishes_accepted_work(self):
        self.station.pulse()

        def receive(action, **data):
            self.assertEqual((action, data), ('claim', dict(station='windows', **self.options)))
            marker, = self.root.glob('claim-review-*')
            self.assertEqual(list(json.loads(marker.read_text())), ['at'])
            (self.root / 'stop').touch()
            self.assertEqual(self.station.snapshot()['state'], 'draining')
            return {'job': self.job}

        self.site.action.side_effect = receive
        job, marker = self.station.claim(**self.options)
        self.assertEqual(job, self.job)
        self.assertNotIn(job['lease'], marker.read_text())
        self.assertEqual(self.station.snapshot()['state'], 'draining')
        self.assertEqual(self.station.snapshot()['active'], 1)
        self.assertEqual(self.station.claim(**self.options), (None, None))
        self.assertTrue(self.station.make(Mock(return_value=True), job, marker))
        self.assertEqual(self.station.snapshot()['state'], 'stopped')
        self.assertFalse(station.interrupted(self.root))

    def test_preconnect_failures_clear_only_their_own_marker_and_recover(self):
        self.station.pulse()
        job, marker = self.claim(self.job)
        self.assertEqual(self.station.snapshot()['state'], 'busy')
        for failure in (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout):
            self.site.action.side_effect = failure('offline')
            with self.assertRaises(failure):
                self.station.claim(**self.options)
            self.assertEqual(self.station.snapshot()['state'], 'network')
            self.assertEqual(list(self.root.glob('claim-review-*')), [marker])
            self.assertFalse(self.station.hold)
        self.site.action.side_effect = None
        self.assertEqual(self.claim(None), (None, None))
        self.assertEqual(self.station.snapshot()['state'], 'busy')
        self.assertTrue(self.station.make(Mock(return_value=True), job, marker))
        self.assertEqual(self.station.snapshot()['state'], 'ready')

    def test_ambiguous_claim_is_never_repeated_after_restart(self):
        for response in (httpx.ReadTimeout('lost'), httpx.WriteError('lost'), ValueError('bad JSON'), {},
                         {'job': []}, {'job': {'jobId': self.job['jobId']}}, {'job': None, 'trial': True}):
            with self.subTest(response=response):
                self.station = self.new_station()
                self.station.pulse()
                self.site.action.side_effect = [response]
                with self.assertRaises((httpx.HTTPError, ValueError)):
                    self.station.claim(**self.options)
                self.assertEqual(self.station.snapshot()['state'], 'review')
                self.assertEqual(self.station.claim(**self.options), (None, None))
                self.restart_held()
                marker, = self.root.glob('claim-review-*')
                marker.unlink()

    def test_duplicate_lease_does_not_replace_an_active_journal(self):
        self.station.pulse()
        job, marker = self.claim(self.job)
        prior = marker.read_bytes()
        with self.assertRaises(ValueError):
            self.claim(self.job)
        self.assertEqual(prior, marker.read_bytes())
        self.assertTrue(self.station.make(Mock(return_value=True), job, marker))
        self.restart_held()

    def test_full_station_waits_for_capacity_and_a_late_success_never_clears_another_hold(self):
        self.station.pulse()
        first = self.claim(self.job)
        second = self.claim(dict(self.job, jobId=str(uuid.uuid4())))
        self.site.action.reset_mock()
        self.assertEqual(self.station.claim(**self.options), (None, None))
        self.site.action.assert_not_called()
        self.assertEqual(self.station.snapshot()['active'], 2)
        self.assertIsNone(self.station.make(Mock(return_value=None), *first))
        self.assertTrue(self.station.make(Mock(return_value=True), *second))
        self.assertEqual(self.station.snapshot()['state'], 'review')
        self.assertEqual(list(self.root.glob('claim-review-*')), [first[1]])
        self.restart_held()

    def test_fee_already_pending_for_the_returned_job_blocks_production(self):
        self.station.pulse()
        label = hashlib.sha256(self.job['jobId'].encode()).hexdigest()[:16]
        billing = self.root / f'billing-review-{label}.json'
        billing.touch()
        with self.assertRaisesRegex(ValueError, '待核对'):
            self.claim(self.job)
        self.assertEqual(self.station.active, 0)
        self.assertTrue(billing.exists())
        self.assertEqual(self.station.snapshot()['state'], 'review')
        self.restart_held()

    def test_confirmed_failure_does_not_block_next_order(self):
        self.station.pulse()
        job, marker = self.claim(self.job)

        def confirmed_failure(*_, on_settled):
            on_settled()
            return False

        self.assertFalse(self.station.make(confirmed_failure, job, marker))
        self.assertFalse(self.station.hold)
        self.assertFalse(station.interrupted(self.root))
        self.assertEqual(self.claim(None), (None, None))
        self.assertEqual(self.station.snapshot()['state'], 'ready')

    def test_unconfirmed_or_exceptional_completion_keeps_its_journal(self):
        for result in (None, False, RuntimeError('private')):
            with self.subTest(result=result):
                self.station = self.new_station()
                self.station.pulse()
                job, marker = self.claim(self.job)
                produce = Mock(side_effect=[result])
                if isinstance(result, Exception):
                    with self.assertRaises(RuntimeError):
                        self.station.make(produce, job, marker)
                else:
                    self.assertIs(self.station.make(produce, job, marker), result)
                self.assertEqual(self.station.active, 0)
                self.assertEqual(self.station.snapshot()['state'], 'review')
                self.restart_held()
                marker.unlink()

    def test_unresolved_fee_holds_even_if_the_order_reported_success(self):
        self.station.pulse()
        job, marker = self.claim(self.job)
        label = hashlib.sha256(job['jobId'].encode()).hexdigest()[:16]
        billing = self.root / f'billing-review-{label}.json'
        billing.touch()
        self.station.make(Mock(return_value=True), job, marker)
        self.assertTrue(marker.exists() and billing.exists())
        self.assertEqual(self.station.snapshot()['state'], 'review')
        self.restart_held()
        marker.unlink()
        self.restart_held()

    def test_worker_error_reports_check_and_cannot_claim_after_shutdown(self):
        with self.assertRaisesRegex(RuntimeError, 'fixture'):
            with self.station.running():
                raise RuntimeError('fixture')
        self.assertEqual(self.site.action.call_args.kwargs['state'], 'check')
        self.assertFalse(self.station.online())
        self.assertEqual(self.station.claim(**self.options), (None, None))
