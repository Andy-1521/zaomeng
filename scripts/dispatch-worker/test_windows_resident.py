"""Isolated synthetic queue, reboot and acknowledgement tests. No remote access."""
from contextlib import ExitStack, redirect_stdout
from hashlib import sha256
from io import StringIO
import json
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

import httpx
from PIL import Image

from artwork import IMAGE_MODEL, Manual
import windows_resident as resident
from windows_station import interrupted


OPTIONS = dict(slots=1, twoStage=True, singleReview=True)
HEARTBEAT = dict(success=True, residentTest=True)


def new_job(image_only=False):
    job = dict(jobId=str(uuid4()), lease=str(uuid4()), flatStage='preview', version=1, attempt=1,
               order=dict(id=str(uuid4()), orderNumber='DP'+str(uuid4()), imageOnly=image_only))
    if not image_only:
        job['singleReview'] = True
    return job


class Resident(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.jobs = Path(stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        stack.enter_context(redirect_stdout(StringIO()))
        self.boot = stack.enter_context(patch.object(resident, 'boot_id', return_value='first-boot'))
        self.site = Mock()
        self.site.origin.geturl.return_value = 'http://127.0.0.1:5016'
        self.station = self.start()

    def start(self):
        station = resident.ResidentStation(self.site, self.jobs, 1, threading.Event())
        self.site.action.return_value = HEARTBEAT
        station.pulse()
        self.assertTrue(station.online())
        return station

    def claim(self, job):
        self.site.action.return_value = dict(job=job)
        result = self.station.claim(**OPTIONS)
        self.site.action.assert_called_with('claim', station='windows', **OPTIONS)
        return result

    def generate(self, job, char='a', model='nano-banana-3'):
        key = char * 64
        work = self.jobs / (sha256(job['jobId'].encode()).hexdigest()[:16] + '-fixture')
        work.mkdir(exist_ok=True)
        step = len(job.setdefault('generation', [])) + 1
        name = f'resident-generation-{key}.json' if step > 1 else resident.SPEND
        resident.save(self.jobs / name, dict(work=work.name, request=key, model=model, at=123))
        image = work / f'generated-{step}.png'
        Image.new('RGB', (16, 24), (step, 12, 12)).save(image)
        actual = resident.ALIASES[model][-1]
        resident.save(work / f'paid-{key}.json', dict(step=step, files=[image.name], sha256=sha256(image.read_bytes()).hexdigest(),
            channel='yanzu-gpt' if model == IMAGE_MODEL else 'yanzu-google', model=actual,
            provider=dict(model=actual, httpStatus=200, requestId='request-' + char), requestedSize='1024x1536', actualSizes=[[16,24]]))
        job['generation'].append(dict(model=model, mode='single', requested='1024x1536', actual=[[16,24]], reused=False,
                                      requestSha256=key, imageSha256=sha256(image.read_bytes()).hexdigest()))
        return image

    @staticmethod
    def produce(site, job, root):
        image_only = job['order']['imageOnly']
        site.action('flat' if image_only else 'submit', jobId=job['jobId'], lease=job['lease'], effectKey='effect',
                    comparisonKey='comparison', checks=dict(generation=job.get('generation', [])),
                    **({} if image_only else dict(psdKey='psd')))
        return True

    def complete_first(self):
        job, marker = self.claim(new_job())
        image = self.generate(job)
        self.site.action.return_value = dict(success=True, status='review')
        self.assertTrue(self.station.make(self.produce, job, marker))
        self.assertFalse(marker.exists())
        self.assertFalse(self.station.stop.is_set())
        self.assertEqual(self.station.first['jobId'], job['jobId'])
        self.assertNotIn(job['lease'], (self.jobs / resident.FIRST).read_text())
        return image

    def recovery(self):
        job = dict(new_job(),attempt=2,version=4)
        folder = self.jobs / 'reconciled'
        previous = folder / 'previous'
        prefix = sha256(job['jobId'].encode()).hexdigest()[:16]
        work = previous / (prefix + '-failed')
        work.mkdir(parents=True)
        info = dict(jobId=job['jobId'], orderId=job['order']['id'], orderNumber=job['order']['orderNumber'],
                    adminId=str(uuid4()),providerRequestId=str(uuid4()),failedRequestSha256='b'*64,
                    failedVersion=2,mode='paid_no_image',paidUsd=0.17,until=int(time.time()*1000)+3600000)
        spend = dict(work=work.name, model=IMAGE_MODEL,request=info['failedRequestSha256'],at=42)
        resident.save(folder/'approval.json',info)
        resident.save(previous/resident.SPEND,spend)
        resident.save(previous/f'billing-review-{prefix}.json',spend)
        resident.save(previous/f'claim-review-{prefix}.json',dict(at=12))
        resident.save(work/('pending-'+'c'*64+'.txt'),dict(model=IMAGE_MODEL,requestId=info['providerRequestId'],
                                                          usage=dict(total_tokens=40),httpStatus=200))
        return job, info, work

    def test_reconciled_same_order_once_while_preserving_both_provider_records(self):
        job, info, work = self.recovery()
        self.station = self.start()
        self.assertEqual(self.claim(None),(None,None))
        claimed, marker = self.claim(job)
        self.assertEqual(resident.recovery_for_payment(self.jobs,work.name[:16]),info)
        with self.assertRaises(RuntimeError):
            self.start()
        from project_artist import _WindowsBilling
        current = self.jobs / (work.name[:16]+'-second')
        current.mkdir()
        with patch('project_artist.resident_acceptance',return_value=True):
            for model,key in [(IMAGE_MODEL,'a'*64),('nano-banana-3','b'*64)]:
                with self.assertRaises(Manual):
                    _WindowsBilling(current,work.name[:16],key,model).reserve()
        self.generate(claimed)
        self.site.action.return_value = dict(success=True,status='review')
        self.assertTrue(self.station.make(self.produce,claimed,marker))
        self.assertEqual(resident.prior(self.jobs)['reconciled'],info)
        self.assertEqual(len(list(work.glob('pending-*'))),1)
        self.boot.return_value = 'after-reboot'
        self.station = self.start()
        self.assertTrue(self.claim(new_job(True))[0]['order']['imageOnly'])

    def test_recovery_must_not_consume_an_unrelated_order(self):
        job,_,_ = self.recovery()
        self.station = self.start()
        with self.assertRaises(ValueError):
            self.claim(dict(job, order=new_job()['order']))
        self.assertTrue(interrupted(self.jobs))
        self.assertFalse((self.jobs/'recovery-lease.json').exists())

    def test_recovery_rejects_expiry_wrong_charge_and_recoverable_response(self):
        _, info, work = self.recovery()
        path = self.jobs / 'reconciled/approval.json'
        for change in (dict(until=1), dict(providerRequestId=str(uuid4())),dict(failedRequestSha256='f'*64),
                       dict(jobId=str(uuid4())),dict(paidUsd=0),dict(failedVersion=3)):
            with self.subTest(change=change), self.assertRaises(ValueError):
                path.write_text(json.dumps(dict(info,**change)))
                self.start()
        path.write_text(json.dumps(info))
        (work / ('pending-'+'c'*64+'.response.json')).touch()
        with self.assertRaises(ValueError):
            self.start()
        self.assertFalse((self.jobs/resident.SPEND).exists())

    def test_paid_psd_then_ordinary_idle_poll_reboot_and_image_only(self):
        self.complete_first()
        self.site.action.reset_mock()
        self.assertEqual(self.station.claim(**OPTIONS), (None, None))
        self.site.action.assert_not_called()
        self.assertFalse(interrupted(self.jobs))
        self.boot.return_value = 'second-boot'
        self.station = self.start()
        job, marker = self.claim(new_job(True))
        self.site.action.return_value = dict(success=True, status='review')
        self.assertTrue(self.station.make(self.produce, job, marker))
        self.assertFalse(marker.exists())
        self.assertTrue(self.station.stop.is_set())
        self.assertEqual(self.station.claim(**OPTIONS), (None, None))
        receipt = json.loads((self.jobs / resident.SECOND).read_bytes())
        self.assertEqual(receipt['boot'], 'second-boot')
        self.assertEqual(receipt['jobId'], job['jobId'])
        self.assertIsNone(receipt['psdKey'])
        self.assertNotIn('generation', receipt)
        with self.assertRaises(RuntimeError):
            self.start()

    def test_matching_isolated_heartbeat_required_even_when_connection_recovers(self):
        for invalid in ({'success': True}, {'success': False, 'residentTest': True}, {'success': True, 'residentTest': 1}):
            self.site.action.return_value = invalid
            self.station.pulse()
            self.assertFalse(self.station.online())
            self.assertEqual(self.station.claim(**OPTIONS), (None, None))
            self.assertEqual(self.site.action.call_args.args, ('station',))
        self.site.action.side_effect = httpx.ConnectError('offline')
        self.station.pulse()
        self.assertFalse(self.station.online())
        self.site.action.side_effect = None
        self.site.action.return_value = HEARTBEAT
        self.station.pulse()
        self.assertEqual(self.claim(None), (None, None))
        self.assertFalse(interrupted(self.jobs))

    def test_redraws_reuse_and_restart_revalidate_every_payment_and_image(self):
        job, marker = self.claim(new_job())
        self.generate(job)
        last = self.generate(job, 'f', IMAGE_MODEL)
        self.generate(job, 'b')
        job['generation'].append(dict(job['generation'][0], reused=True))
        self.site.action.return_value = dict(success=True, status='review')
        self.assertTrue(self.station.make(self.produce, job, marker))
        self.boot.return_value = 'second-boot'
        receipt = self.start().first
        self.assertEqual(receipt['generation'], 'a' * 64)
        self.assertEqual(receipt['generations'], [c * 64 for c in 'abf'])
        self.assertNotIn('generationSummary', receipt)
        self.assertEqual(resident.verify_generation(self.jobs, job['jobId']), 'a' * 64)
        last.write_bytes(b'changed')
        with self.assertRaises(ValueError):
            self.start()

    def test_first_record_must_bind_the_full_payment_history(self):
        self.complete_first()
        path = self.jobs / resident.FIRST
        receipt = resident.read(path)
        receipt['generations'].append('b' * 64)
        path.write_text(json.dumps(receipt))
        with self.assertRaises(RuntimeError):
            self.start()

    def test_ambiguous_or_orphaned_records_stop_before_the_first_generation(self):
        work = self.jobs / ('a' * 16 + '-fixture')
        work.mkdir()
        self.assertEqual(resident.verify_generations(self.jobs, 'a' * 16), [])
        for path in (work / 'paid-a.json', work / 'pending-a.txt', work / 'rh-task-b.txt',
                     self.jobs / 'resident-generation-foo.json', self.jobs / 'billing-review-anything.json'):
            with self.subTest(path=path):
                path.touch()
                with self.assertRaises(ValueError):
                    resident.verify_generations(self.jobs, 'a' * 16)
                with self.assertRaises((RuntimeError, ValueError)):
                    self.start()
                path.unlink()

    def test_missing_first_duplicate_key_or_cross_order_never_authorizes_redraw(self):
        job = new_job()
        prefix = self.generate(job).parent.name[:16]
        first = self.jobs / resident.SPEND
        second = self.jobs / ('resident-generation-' + 'a' * 64 + '.json')
        second.write_bytes(first.read_bytes())
        for requested_prefix in ('f' * 16, prefix):
            with self.assertRaises(ValueError):
                resident.verify_generations(self.jobs, requested_prefix)
        first.unlink()
        with self.assertRaises(ValueError):
            resident.verify_generations(self.jobs, prefix)

    def test_second_provider_receipt_cannot_have_wrong_route_model_id_or_dimensions(self):
        job = new_job()
        work = self.generate(job).parent
        self.generate(job, 'b', IMAGE_MODEL)
        path = work / ('paid-' + 'b' * 64 + '.json')
        paid = resident.read(path)
        for delta in (dict(channel='runninghub'), dict(model='nano-banana-3'), dict(actualSizes=[[14, 24]]),
                      dict(provider={}), dict(provider=dict(paid['provider'], requestId='request-a')),
                      dict(provider=dict(paid['provider'], httpStatus=400)), dict(files=['generated-1-layer-1.png'])):
            with self.subTest(delta=delta):
                path.write_text(json.dumps({**paid, **delta}))
                with self.assertRaises(ValueError):
                    resident.verify_generations(self.jobs, work.name[:16])

    def test_generation_report_must_match_all_paid_requests_before_upload_receipt(self):
        job, marker = self.claim(new_job())
        self.generate(job)
        self.generate(job, 'b', IMAGE_MODEL)
        job['generation'][1]['model'] = 'nano-banana-3'
        self.site.action.reset_mock()
        with self.assertRaises(Manual):
            self.station.make(self.produce, job, marker)
        self.site.action.assert_not_called()
        self.assertTrue(interrupted(self.jobs))

    def test_equal_model_and_dimensions_cannot_hide_duplicate_or_swapped_images(self):
        job, marker = self.claim(new_job())
        self.generate(job)
        self.generate(job, 'b')
        first, second = job['generation']
        self.site.action.reset_mock()
        for wrong in [first, dict(second, imageSha256=first['imageSha256']), dict(second, reused=True),
                      dict(second, requestSha256=None), dict(second, imageSha256=None)]:
            job['generation'] = [first, wrong]
            with self.assertRaises(Manual):
                self.produce(resident.Submission(self.site,job,self.jobs,'test',True),job,self.jobs)
            self.site.action.assert_not_called()
        job['generation'] = [first, second, dict(first, reused=True)]
        self.site.action.return_value = dict(success=True, status='review')
        self.assertTrue(self.station.make(self.produce, job, marker))

    def test_second_must_submit_without_any_generation_even_if_reused(self):
        self.complete_first()
        self.boot.return_value = 'second-boot'
        self.station = self.start()
        job, marker = self.claim(new_job(True))
        job['generation'] = [dict(model=IMAGE_MODEL, reused=True)]
        self.site.action.reset_mock()
        with self.assertRaises(Manual):
            self.station.make(self.produce, job, marker)
        self.site.action.assert_not_called()
        self.assertTrue(interrupted(self.jobs))

    def test_rejects_legacy_retry_replacement_or_wrong_order_type(self):
        for override in (dict(attempt=2), dict(version=2), dict(flatStage='approved'),
                         dict(previousEffectUrl='old'), dict(singleReview=False), dict(flatVersion=1),
                         dict(revisionMode='layers'), dict(revisionMode='artwork'), dict(order=new_job(True)['order'])):
            with self.subTest(override=override), self.assertRaises(ValueError):
                self.site.action.return_value = dict(job={**new_job(), **override})
                self.station.request_job(OPTIONS)
        self.assertFalse((self.jobs / resident.SPEND).exists())

    def test_prequeued_second_job_waits_for_os_reboot_without_a_claim_or_pending_marker(self):
        self.complete_first()
        second = new_job(True)
        for station in (self.station, self.start()):  # app restart only
            self.site.action.reset_mock()
            self.site.action.return_value = dict(job=second)
            with patch('windows_station.uuid.uuid4', side_effect=AssertionError('unexpected claim journal')):
                for _ in range(3):
                    self.assertEqual(station.claim(**OPTIONS), (None, None))
                self.assertIsNone(station.request_job(OPTIONS))
            self.site.action.assert_not_called()
            self.assertFalse(station.stop.is_set())
            self.assertFalse(station.hold)
            self.assertFalse(interrupted(self.jobs))
            self.site.action.return_value = HEARTBEAT
            station.pulse()
            self.site.action.assert_called_once_with('station', platform='windows', state='draining', active=0, capacity=1)
            self.assertTrue(station.online())
        self.boot.return_value = 'second-boot'
        self.station = self.start()
        job, marker = self.claim(second)
        self.assertEqual(job, second)
        self.assertTrue(marker.exists())

    def test_duplicate_second_job_cannot_start_production(self):
        self.complete_first()
        self.boot.return_value = 'second-boot'
        self.station = self.start()
        job = new_job(True)
        job['order']['orderNumber'] = self.station.first['orderNumber']
        with self.assertRaises(ValueError):
            self.claim(job)
        self.assertTrue(self.station.hold)
        self.assertTrue(interrupted(self.jobs))

    def test_wait_for_reboot_does_not_hide_a_clean_stop_or_survive_a_new_boot(self):
        self.complete_first()
        self.site.action.return_value = HEARTBEAT
        with self.station.running():
            self.assertEqual(self.station.claim(**OPTIONS), (None, None))
            self.assertEqual(self.station.snapshot()['state'], 'draining')
            self.station.stop.set()
            self.assertTrue(self.station.stopping())
        self.assertTrue(self.station.closed.is_set())
        self.site.action.assert_called_with('station', platform='windows', state='stopped', active=0, capacity=1)
        self.assertFalse(interrupted(self.jobs))
        self.boot.return_value = 'second-boot'
        self.station = self.start()
        self.site.action.assert_called_with('station', platform='windows', state='starting', active=0, capacity=1)
        self.assertEqual(self.claim(None), (None, None))
        self.assertEqual(self.station.snapshot()['state'], 'ready')

    def test_google_equivalent_aspect_reuse_and_gpt_exact_size(self):
        job, marker = self.claim(new_job())
        self.generate(job)
        self.generate(job, 'b', IMAGE_MODEL)
        job['generation'].append(dict(job['generation'][0], requested='1026x1536', reused=True))
        self.site.action.return_value = dict(success=True, status='review')
        self.assertTrue(self.station.make(self.produce, job, marker))
        self.assertEqual(self.site.action.call_args.kwargs['checks']['generation'], job['generation'])
        self.assertNotIn('generationDetails', resident.read(self.jobs / resident.FIRST))
        def signature(model, size):
            return resident.generation_signature(model, size, [[16, 24]])
        self.assertNotEqual(signature(IMAGE_MODEL, '1024x1536'), signature(IMAGE_MODEL, '1026x1536'))
        self.assertNotEqual(signature('nano-banana-3', '1024x1536'), signature('nano-banana-3', '1536x1024'))

    def test_oversize_generation_report_is_verified_then_summarized_only_on_the_wire(self):
        job, marker = self.claim(new_job())
        self.generate(job)
        self.generate(job, 'b', IMAGE_MODEL)
        details = job['generation']
        details.extend(dict(details[0], reused=True) for _ in range(400))
        original = json.dumps(details, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode('utf-8')
        self.assertGreater(len(original), 32000)
        self.site.action.return_value = dict(success=True, status='review')
        self.assertTrue(self.station.make(self.produce, job, marker))
        checks = self.site.action.call_args.kwargs['checks']
        self.assertLess(len(json.dumps(checks)), 32000)
        self.assertEqual(checks['generation'], dict(total=402, paid=2, reused=400,
            byModel={'nano-banana-3':401, IMAGE_MODEL:1}, sha256=sha256(original).hexdigest()))
        self.assertEqual(job['generation'], json.loads(original))
        receipt = resident.read(self.jobs / resident.FIRST)
        self.assertEqual(receipt['generationDetails'], json.loads(original))
        self.assertEqual(receipt['generationSummary'], checks['generation'])
        self.assertEqual(receipt['generations'], ['a' * 64, 'b' * 64])

    def test_oversize_details_do_not_bypass_matching_or_drop_other_checks(self):
        job, marker = self.claim(new_job())
        self.generate(job)
        entries = job['generation']
        entries.extend(dict(entries[0], reused=True) for _ in range(400))
        entries[-1]['reused'] = False
        self.site.action.reset_mock()
        with self.assertRaises(Manual):
            self.station.make(self.produce, job, marker)
        self.site.action.assert_not_called()
        self.assertTrue(interrupted(self.jobs))

    def test_compaction_preserves_other_checks_and_observes_javascript_length_boundary(self):
        detail = dict(model='nano-banana-3', requested='1024x1536', actual=[[16,24]], mode='single', reused=False)
        checks = dict(generation=[detail] + [dict(detail, reused=True)] * 25, visualReview='', visualPassed=True)
        def units():
            return len(json.dumps(checks, ensure_ascii=False, separators=(',', ':')).encode('utf-16-le')) // 2
        checks['visualReview'] = '稿' * (32000 - units() - 2) + '\U00020000'
        self.assertEqual(units(), 32000)
        self.assertIs(resident.submission_checks(checks, 1), checks)
        checks['visualReview'] += '稿'
        self.assertEqual(units(), 32001)
        reduced = resident.submission_checks(checks, 1)
        self.assertEqual(reduced['generation']['total'], 26)
        self.assertEqual(reduced['visualReview'], checks['visualReview'])
        self.assertTrue(reduced['visualPassed'])
        checks['visualReview'] = '稿' * 32000
        with self.assertRaises(Manual):
            resident.submission_checks(checks, 1)

    def test_unconfirmed_submission_or_failure_stops_even_after_restart(self):
        job, marker = self.claim(new_job())
        self.generate(job)
        self.site.action.return_value = dict(success=True, status='queued')
        self.assertFalse(self.station.make(self.produce, job, marker))
        self.assertTrue(marker.exists())
        self.assertTrue(self.station.hold)
        self.assertFalse((self.jobs / resident.FIRST).exists())
        with self.assertRaises(RuntimeError):
            self.start()

    def test_ambiguous_lease_prevents_replay_across_restart(self):
        self.site.action.side_effect = httpx.ReadTimeout('unconfirmed')
        with self.assertRaises(httpx.ReadTimeout):
            self.station.claim(**OPTIONS)
        self.assertTrue(interrupted(self.jobs))
        self.site.action.side_effect = None
        self.station = self.start()
        with self.station.running():
            self.assertEqual(self.station.snapshot()['state'], 'review')
            self.assertEqual(self.station.claim(**OPTIONS), (None, None))

    def test_first_must_not_send_an_intermediate_flat_preview(self):
        job, marker = self.claim(new_job())
        def preview(site, claimed, jobs):
            site.action('flat', jobId=job['jobId'], effectKey='effect', comparisonKey='comparison')
            return True
        self.site.action.reset_mock()
        with self.assertRaises(Manual):
            self.station.make(preview, job, marker)
        self.site.action.assert_not_called()
        self.assertTrue(interrupted(self.jobs))

    def test_tampered_generation_stops_restart(self):
        self.complete_first().write_bytes(b'changed')
        with self.assertRaises(ValueError):
            self.start()

    def test_missing_billing_receipt_cannot_submit(self):
        job, marker = self.claim(new_job())
        self.site.action.reset_mock()
        with self.assertRaises(FileNotFoundError):
            self.station.make(self.produce, job, marker)
        self.site.action.assert_not_called()
        self.assertTrue(interrupted(self.jobs))
