"""Windows project queue: ambiguous charges must survive restarts and changed prompts."""
import base64
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch
from urllib.parse import urlsplit

import httpx
from PIL import Image

import artwork
import artist_usage
import image_channels
import project_artist as artist
from runninghub_images import TOOLS
import trial_doctor
import windows_station
import worker


class WindowsBilling(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.jobs = Path(root.name).resolve()
        self.job = 'test-job'
        self.prefix = hashlib.sha256(self.job.encode()).hexdigest()[:16]
        self.marker = self.jobs / f'billing-review-{self.prefix}.json'
        self.photo = self.jobs / 'photo.png'
        Image.new('RGB', (16, 24), 'red').save(self.photo)
        self.gpt = {'data': [{'b64_json': base64.b64encode(self.photo.read_bytes()).decode()}]}
        self.google = {'candidates': [{'content': {'parts': [{'inlineData': {'data':self.gpt['data'][0]['b64_json']}}]}}]}
        self.calls, self.replies = [], []
        self.requests = []
        self.attempt = 0
        client = httpx.Client

        def respond(request):
            self.calls.append(request.url.path)
            self.requests.append(request)
            if (request.url.path.endswith(('/edits', '/edit', ':generateContent', '/image-to-image')) or
                    request.url.path in {'/openapi/v2/'+tool.endpoint for tool in TOOLS.values()}):
                if sys.platform == 'win32' and 'DISPATCH_DEV_TRIAL' not in os.environ:
                    self.assertTrue(artist.windows_billing_pending(self.jobs, self.job))
                    self.assertNotIn('private', self.marker.read_text())
            reply = self.replies.pop(0)
            if isinstance(reply, Exception):
                raise reply
            if isinstance(reply, httpx.Response):
                return reply
            if isinstance(reply, bytes):
                return httpx.Response(200, content=reply)
            return httpx.Response(200, json=reply)

        for context in (patch.dict(os.environ, DISPATCH_CODEX_PROJECT=str(self.jobs / 'project')),
                        patch.object(sys, 'platform', 'win32'),
                        patch.object(artwork, 'keychain', return_value='private-key'),
                        patch.object(httpx, 'Client', side_effect=lambda **kw: client(transport=httpx.MockTransport(respond), **kw))):
            context.start()
            self.addCleanup(context.stop)
        for name in ('DISPATCH_DEV_TRIAL', 'DISPATCH_IMAGE_CHANNELS'):
            os.environ.pop(name, None)

    def generate(self, model=artwork.IMAGE_MODEL, prompt='private prompt', size='1024x1536', **options):
        self.attempt += 1
        work = self.jobs / f'{self.prefix}-{self.attempt:08d}'
        work.mkdir()
        return artist.generate_for_order(work, 1, 'same-order', [self.photo], prompt, size, model, **options)

    def start_resident(self):
        os.environ.update(DISPATCH_SITE_URL='http://127.0.0.1:5016', DISPATCH_WORK_DIR=str(self.jobs),
                          DISPATCH_RESIDENT_TEST='1', DISPATCH_IMAGE_CHANNELS='primary')
        models = patch.dict(image_channels._verified, {artwork.IMAGE_MODEL:artwork.IMAGE_MODEL,
                                                      'nano-banana-3':'gemini-nano-banana-3'}, clear=True)
        models.start()
        self.addCleanup(models.stop)
        (self.jobs / f'claim-review-{self.prefix}.json').touch()

    def start_production(self):
        base = self.jobs / 'production'
        self.jobs = base / 'jobs'
        self.jobs.mkdir(parents=True)
        self.marker = self.jobs / self.marker.name
        os.environ.update(DISPATCH_SITE_URL='https://zaomengai.icu', DISPATCH_WORK_DIR=str(self.jobs),
                          DISPATCH_CODEX_PROJECT=str(base/'project'), DISPATCH_PRODUCTION_STATION='1')
        for key in ('DISPATCH_RESIDENT_TEST', 'DISPATCH_WORKER_TOKEN', 'DISPATCH_LAN_CA_FILE'):
            os.environ.pop(key, None)
        for context in (patch.object(image_channels, '__file__', str(base/'worker/image_channels.py')),
                        patch.dict(image_channels._verified, {artwork.IMAGE_MODEL:artwork.IMAGE_MODEL,
                                                              'nano-banana-3':'gemini-nano-banana-3'}, clear=True)):
            context.start()
            self.addCleanup(context.stop)
        (self.jobs / f'claim-review-{self.prefix}.json').touch()

    def options(self, **values):
        (self.jobs.parent.parent/'production-artwork.json').write_text(json.dumps(values))

    def test_independent_catalogs_keep_only_available_choices(self):
        self.start_production()
        self.replies.extend([{'data':[{'id':artwork.IMAGE_MODEL}]},httpx.Response(503,json={}),
                             httpx.Response(503,json={}),{'models':[{'name':'models/nano-banana-3'}]},
                             {},{},{},{}])
        trial_doctor.inspect_production_models()
        self.assertEqual(image_channels.station_models(),[artwork.IMAGE_MODEL])
        trial_doctor.inspect_production_models()
        self.assertEqual(image_channels.station_models(),['nano-banana-3'])
        with self.assertRaisesRegex(artist.Manual,'无可用图片工具'):
            trial_doctor.inspect_production_models()
        self.options(runninghubImages=True)
        trial_doctor.inspect_production_models()
        self.assertEqual(image_channels.station_models(),list(TOOLS))
        self.assertTrue(all(r.method=='GET' for r in self.requests))

    def test_idle_catalog_recovery_only_reads_missing_primary(self):
        self.start_production()
        self.replies.extend([{'data':[{'id':artwork.IMAGE_MODEL}]},httpx.Response(503,json={}),
                             httpx.Response(503,json={}),{'models':[{'name':'models/nano-banana-3'}]}])
        trial_doctor.inspect_production_models()
        for expected in ([artwork.IMAGE_MODEL],['nano-banana-3',artwork.IMAGE_MODEL],['nano-banana-3',artwork.IMAGE_MODEL]):
            self.assertTrue(image_channels.check_models(independent=True, missing_only=True))
            self.assertEqual(image_channels.station_models(),expected)
        self.assertEqual(self.calls,['/v1/models']+['/v1beta/models']*3)
        self.assertTrue(all(r.method=='GET' for r in self.requests))

    def test_all_runninghub_contracts_submit_once_and_recover(self):
        self.start_production()
        self.options(runninghubImages=True)
        usage = artist_usage.LeaseUsage(self.jobs)
        source = 'https://fixture.example/input'
        with usage.collect():
            for i,(model,tool) in enumerate(TOOLS.items()):
                with self.subTest(model=model):
                    self.replies.extend([{'data':{'download_url':source}},
                                         dict(taskId=str(123456789+i),status='SUCCESS',results=[{'url':'https://fixture.example/out'}]),
                                         self.photo.read_bytes()])
                    image,reused = self.generate(model)
                    self.assertFalse(reused)
                    self.assertEqual(artist.recover_paid_generation(image.parent),image)
                    self.assertEqual(self.generate(model,prompt='private prompt' if tool.prompt_limit else 'changed note'),(image,True))
                    create = self.requests[-2]
                    self.assertEqual(create.url.path,'/openapi/v2/'+tool.endpoint)
                    expected = dict(prompt='private prompt',imageUrls=[source]) if tool.prompt_limit else dict(imageUrl=source)
                    self.assertEqual(json.loads(create.content),dict(tool.options,**expected))
                    self.assertFalse(self.marker.exists())
        self.assertEqual(len(self.calls),3*len(TOOLS))
        self.assertEqual(usage.totals['fluxImages'],2)
        self.assertEqual(usage.totals['otherRhImages'],19)
        self.assertEqual(usage.totals['reusedImages'],21)

    def test_bad_runninghub_input_never_uploads_or_reserves(self):
        self.start_production()
        self.options(runninghubImages=True)
        with self.assertRaises(artwork.NotSubmitted):
            self.generate('qwen-2.0',prompt='x'*801)
        with self.assertRaises(artwork.NotSubmitted):
            image_channels.station_rh_edit('topaz-art',[None,None],'note',None,{},None)
        with self.assertRaises(artist.Manual):
            self.generate('https://fixture.example/path')
        self.assertFalse(self.calls)
        self.assertFalse(self.marker.exists())

    @patch('image_channels.time.sleep')
    def test_invalid_query_never_switches_models(self,sleep):
        self.start_production()
        self.options(runninghubImages=True)
        self.replies.extend([{'data':{'download_url':'https://fixture.example/input'}},
                             {'taskId':'123456789'},{'taskId':'123456789'}])
        with self.assertRaisesRegex(artist.Manual,'状态'):
            self.generate('qwen-3.0')
        for model in (*TOOLS,artwork.IMAGE_MODEL,'nano-banana-3'):
            with self.assertRaisesRegex(artist.Manual,'未确认的生图费用'):
                self.generate(model)
        self.assertEqual(len(self.calls),3)
        sleep.assert_called_once()

    def test_flux_requires_explicit_switch_production_and_separate_credential(self):
        self.start_production()
        for config in (None, {image_channels.FLUX:1}, {'unknown':True, image_channels.FLUX:True}, {'localRetry':True}):
            if config:
                self.options(**config)
            with self.assertRaises(artist.Manual):
                self.generate(image_channels.FLUX)
        self.options(**{image_channels.FLUX:True})
        with patch.object(artwork,'keychain',side_effect=artist.Manual('missing')):
            with self.assertRaises(artist.Manual):
                self.generate(image_channels.FLUX)
        with patch.dict(os.environ, DISPATCH_SITE_URL='http://127.0.0.1:5001'):
            with self.assertRaises(artist.Manual):
                self.generate(image_channels.FLUX)
        with self.assertRaises(artist.Manual):
            self.generate(image_channels.FLUX,mode='layers')
        self.assertFalse(self.calls)
        self.assertFalse(self.marker.exists())

    def enable_flux(self):
        self.options(**{image_channels.FLUX:True})
        self.replies.append({'data':{'download_url':'https://fixture.example/input'}})

    @patch('image_channels.time.sleep')
    def test_flux_single_submission_binds_task_and_image_and_reuses_export_variants(self, sleep):
        self.start_production()
        self.enable_flux()
        self.replies.extend([{'taskId':'123456789','status':'RUNNING'},
                             {'taskId':'123456789','status':'SUCCESS','results':[{'url':'https://fixture.example/out'}]},
                             self.photo.read_bytes()])
        usage = artist_usage.LeaseUsage(self.jobs)
        with usage.collect():
            image, reused = self.generate(image_channels.FLUX)
            self.assertFalse(reused)
            self.assertEqual(self.generate(image_channels.FLUX,size='1536x1024',background='transparent'),(image,True))
        self.assertEqual(usage.totals['fluxImages'],1)
        self.assertEqual(usage.totals['googleImages'],0)
        self.assertEqual(usage.totals['reusedImages'],1)
        self.assertEqual(usage.totals['unpricedImages'],1)
        self.assertEqual(artist.recover_paid_generation(image.parent),image)
        upload, create, query, download = self.requests
        self.assertEqual(create.url.path,'/openapi/v2/rhart-image-flux3/image-to-image')
        self.assertEqual(json.loads(create.content),dict(imageUrls=['https://fixture.example/input'],prompt='private prompt',aspectRatio='auto',resolution='2k'))
        self.assertEqual(json.loads(query.content),{'taskId':'123456789'})
        for req in (upload,create,query):
            self.assertEqual(req.url.host,'www.runninghub.ai')
            self.assertEqual(req.headers['Authorization'],'Bearer private-key')
        self.assertNotIn('Authorization',download.headers)
        self.assertTrue(all(call.args == (image_channels.RH,) for call in artwork.keychain.call_args_list))
        paid, = self.jobs.glob('*/paid-*.json')
        record = json.loads(paid.read_bytes())
        self.assertEqual(record['provider']['taskId'],'123456789')
        self.assertEqual(record['channel'],'runninghub-flux')
        self.assertNotIn('private',paid.read_text())
        self.assertFalse(self.marker.exists())
        record['provider']['taskId'] = 'invalid'
        paid.write_text(json.dumps(record))
        with self.assertRaises(artist.Manual):
            artist.recover_paid_generation(image.parent)
        with self.assertRaises(artist.Manual):
            self.generate(image_channels.FLUX)
        self.assertEqual(len(self.calls),4)

    def test_flux_failure_before_charge_is_sanitized_and_timeout_after_charge_blocks_all_models(self):
        self.start_production()
        self.enable_flux()
        self.replies.insert(0,httpx.ReadTimeout('private detail'))
        with self.assertRaisesRegex(artist.Manual,'未提交生成'):
            self.generate(image_channels.FLUX)
        self.assertFalse(self.marker.exists())
        self.replies.append(httpx.ReadTimeout('private detail'))
        with self.assertRaisesRegex(artist.Manual,'核对'):
            self.generate(image_channels.FLUX)
        self.assertTrue(self.marker.is_file())
        for model in (image_channels.FLUX,artwork.IMAGE_MODEL,'nano-banana-3'):
            with self.assertRaisesRegex(artist.Manual,'核对'):
                self.generate(model, 'changed')
        self.assertEqual(len(self.calls),3)

    @patch('image_channels.time.sleep')
    def test_flux_mismatched_poll_does_not_lose_original_id_or_resubmit(self, sleep):
        self.start_production()
        self.enable_flux()
        self.replies.extend([{'taskId':'123456789','status':'RUNNING'}, {'taskId':'123456780','status':'SUCCESS'}])
        with self.assertRaises(artist.Manual):
            self.generate(image_channels.FLUX)
        pending, = self.jobs.glob('*/pending-*.txt')
        self.assertEqual(json.loads(pending.read_bytes())['taskId'],'123456789')
        self.assertTrue(self.marker.is_file())
        self.assertEqual(len(self.calls),3)

    def test_production_paid_quality_revisions_use_both_primaries_and_only_charge_distinct_requests(self):
        self.start_production()
        self.replies.extend([{**self.google, 'usageMetadata': {'promptTokenCount': 3, 'total_cost_usd': 0.12}},
                             {**self.gpt, 'usage': {'cost': 0.03, 'cost_currency': 'USD', 'private': 1}}, self.gpt])
        google, _ = self.generate('nano-banana-3')
        gpt, _ = self.generate()
        self.assertEqual(self.generate('nano-banana-3', size='1026x1536'), (google, True))
        self.assertEqual(self.generate(), (gpt, True))
        self.assertFalse(self.generate(prompt='adjust an element')[1])
        self.assertEqual(len(self.calls), 3)
        self.assertEqual(self.calls[1:], ['/v1/images/edits']*2)
        self.assertTrue(self.calls[0].endswith('gemini-nano-banana-3:generateContent'))
        for image, channel, usage in ((google, 'yanzu-google', {'promptTokenCount': 3, 'total_cost_usd': 0.12}),
                                      (gpt, 'yanzu-gpt', {'cost': 0.03, 'cost_currency': 'USD'})):
            receipt, = image.parent.glob('paid-*.json')
            data = json.loads(receipt.read_bytes())
            self.assertEqual(data['channel'], channel)
            self.assertEqual(data['provider']['usage'], usage)
            self.assertFalse(list(image.parent.glob('pending-*')))
        self.assertFalse(artist.windows_billing_pending(self.jobs))
        self.assertFalse(list(self.jobs.glob('resident*')))
        self.assertEqual(len(list(self.jobs.glob('production-generation-*.json'))), 3)

    def test_production_missing_paid_receipt_across_attempts_cannot_rebill(self):
        self.start_production()
        self.replies.extend([self.google, self.google])
        image, _ = self.generate('nano-banana-3')
        next(image.parent.glob('paid-*.json')).unlink()
        with self.assertRaisesRegex(artist.Manual, '核对'):
            self.generate('nano-banana-3')
        self.assertTrue(artist.windows_billing_pending(self.jobs, self.job))
        self.assertEqual(len(self.calls), 1)

    def rejected_job(self, status=451, body=None, *, settled=True, model=artwork.IMAGE_MODEL, first_review=False):
        self.start_production()
        (self.jobs / f'claim-review-{self.prefix}.json').unlink()
        (self.jobs.parent.parent / 'production-capacity.json').write_text('{"capacity":10}')
        self.site = Mock(origin=urlsplit('https://example.test'))
        self.station = windows_station.Station(self.site, self.jobs, 10, threading.Event())
        self.site.action.return_value = {'success': True}
        self.station.pulse()
        self.job_data = {'jobId': self.job, 'lease': 'original-lease-12345',
                         'order': {'deliveryHours':24, 'sourceImageUrl':'image', 'id':'id', 'material':'test',
                                   'title':'fixture', 'createdAt':'2026-12-27', 'hollow':False}}
        if first_review:
            self.job_data.update(attempt=1,version=1,singleReview=True,flatStage='preview')
            self.job_data['order']['orderNumber']='DPabcd1234'
        self.site.action.return_value = {'job': self.job_data}
        first = self.station.claim()
        if model == image_channels.FLUX:
            self.enable_flux()
        self.site.action.return_value = {'job': dict(self.job_data, jobId='revision')}
        revision = self.station.claim()
        self.replies.append(httpx.Response(status, json=body or {}, headers={'x-request-id':'gateway-1234'}))

        def produce(work, *args, **kwargs):
            return artist.generate_for_order(work, 1, 'same-order', [self.photo], 'private prompt', '1024x1536', model)

        self.site.action.return_value = {'success':settled}
        with patch.object(artist, 'produce', side_effect=produce), patch.object(worker, 'download'):
            self.assertFalse(self.station.make(worker.run_job, *first))
        self.assertEqual(self.site.action.call_args.args, ('fail',))
        self.reason = self.site.action.call_args.kwargs['reason']
        self.assertTrue(self.station.make(Mock(return_value=True), *revision))
        self.pending, = self.jobs.glob('*/pending-*.txt')
        self.assertEqual(len(self.calls), 2 if model == image_channels.FLUX else 1)

    def test_flux_confirmed_refusal_only_isolates_its_own_job(self):
        self.rejected_job(model=image_channels.FLUX)
        self.assertFalse(self.station.hold)
        windows_station.require_clear(self.jobs,production=True)
        self.assertTrue(self.marker.exists())

    def test_flux_refusal_with_task_id_still_requires_reconciliation(self):
        self.rejected_job(451, {'taskId':'123456789'}, model=image_channels.FLUX)
        self.assertTrue(self.station.hold)
        self.assertTrue(windows_station.interrupted(self.jobs, production=True))

    def test_flux_malformed_refusal_does_not_prove_no_task_was_created(self):
        self.start_production()
        self.enable_flux()
        self.replies.append(httpx.Response(451, content=b'{"taskId":'))
        with self.assertRaises(artist.Manual):
            self.generate(image_channels.FLUX)
        pending, = self.jobs.glob('*/pending-*.txt')
        self.assertNotIn('errorCode',json.loads(pending.read_bytes()))
        self.assertTrue(self.marker.exists())

    def test_flux_rejects_multiple_outputs_without_fetching_or_rebilling(self):
        self.start_production()
        self.enable_flux()
        self.replies.append(dict(taskId='123456789',status='SUCCESS',results=[{'url':'https://fixture.example/out'}]*2))
        with self.assertRaisesRegex(artist.Manual,'数量异常'):
            self.generate(image_channels.FLUX)
        self.assertTrue(self.marker.exists())
        self.assertEqual(len(self.calls),2)

    def local_retry(self):
        self.rejected_job()
        self.options(localRetry=True)
        self.site.action.return_value = {'job':dict(self.job_data,lease='new-lease-123456789')}
        self.original = {f:f.read_bytes() for f in self.jobs.rglob('*') if f.is_file()}
        job, marker = self.station.claim()
        self.assertTrue(windows_station.interrupted(self.jobs,production=True))
        return job, marker

    def test_local_retry_keeps_original_evidence_after_submission_and_allows_next_job(self):
        job, marker = self.local_retry()
        make = Mock(return_value=True)
        self.assertTrue(self.station.make(make,job,marker))
        self.assertTrue(make.call_args.kwargs['local_only'])
        self.assertEqual(self.original,{f:f.read_bytes() for f in self.jobs.rglob('*') if f.is_file()})
        windows_station.require_clear(self.jobs,production=True)
        self.assertFalse(self.station.hold)
        self.site.action.return_value = {'job':dict(job,jobId='unrelated')}
        self.assertTrue(self.station.make(make,*self.station.claim()))
        self.assertNotIn('local_only',make.call_args.kwargs)
        self.assertEqual(len(self.calls),1)

    def test_local_retry_forwards_restriction_to_artist_and_keeps_confirmed_failure_isolated(self):
        job, marker = self.local_retry()
        self.site.action.return_value = {'success':True}
        with patch.object(artist,'produce',side_effect=artist.Manual('未完成')) as make, patch.object(worker,'download'):
            self.assertFalse(self.station.make(worker.run_job,job,marker))
        self.assertTrue(make.call_args.kwargs['local_only'])
        self.assertFalse(self.station.hold)
        windows_station.require_clear(self.jobs,production=True)
        self.assertTrue(self.marker.exists())

    def test_local_retry_unsettled_lease_blocks_restart(self):
        job, marker = self.local_retry()
        self.station.make(Mock(return_value=None),job,marker)
        self.assertTrue(self.station.hold)
        self.assertTrue(marker.exists())
        self.assertTrue(windows_station.interrupted(self.jobs,production=True))

    def test_local_retry_requires_unchanged_evidence_before_starting(self):
        job, marker = self.local_retry()
        self.pending.write_bytes(b'{}')
        make = Mock()
        with self.assertRaises(artist.Manual):
            self.station.make(make,job,marker)
        make.assert_not_called()
        self.assertTrue(self.station.hold)

    def test_confirmed_451_blocks_only_this_job_across_restart_and_admin_retry(self):
        self.rejected_job()
        self.assertFalse(self.station.hold)
        self.assertIn('451', self.reason)
        self.assertNotIn('版权', self.reason)
        self.assertTrue(artist.windows_billing_pending(self.jobs, self.job))
        before = {f:f.read_bytes() for f in self.jobs.rglob('*') if f.is_file()}
        retry = dict(self.job_data, lease='different-lease-12345')
        queue = iter([retry, dict(retry, jobId='new-order')])
        failures = []

        def respond(action, **fields):
            if action == 'claim':
                return {'job': next(queue)}
            if action == 'fail':
                failures.append(fields)
            return {'success': True}

        self.site.action.side_effect = respond
        after = windows_station.Station(self.site, self.jobs, 10, threading.Event())
        with after.running():
            self.assertFalse(after.hold)
            self.assertEqual(after.claim(), (None, None))
            failure, = failures
            self.assertEqual(failure['lease'], retry['lease'])
            job, marker = after.claim()
            self.assertEqual(job['jobId'], 'new-order')
            self.assertTrue(after.make(Mock(return_value=True), job, marker))
        self.assertEqual(before, {f:f.read_bytes() for f in self.jobs.rglob('*') if f.is_file()})
        with self.assertRaisesRegex(artist.Manual, '核对'):
            self.generate('nano-banana-3', 'new prompt')
        self.assertEqual(len(self.calls), 1)

    def test_legacy_451_needs_explicit_reconciliation_before_isolation(self):
        self.rejected_job(settled=False)
        data = json.loads(self.pending.read_bytes())
        data['errorCode'] = 'http-error'
        self.pending.write_text(json.dumps(data))
        self.assertTrue(windows_station.interrupted(self.jobs, production=True))
        with self.assertRaises(ValueError):
            windows_station.isolate_refusal(self.jobs, self.prefix, self.jobs/'unrelated')
        windows_station.isolate_refusal(self.jobs, self.prefix, self.pending.parent)
        windows_station.require_clear(self.jobs, production=True)
        self.assertTrue(artist.windows_billing_pending(self.jobs, self.job))
        (self.jobs / ('claim-review-' + 'a'*32 + '.json')).touch()
        self.assertTrue(windows_station.interrupted(self.jobs, production=True))

    def test_explicit_policy_reason_is_sanitized_and_missing_evidence_stops_restart(self):
        self.rejected_job(400, {'error':{'code':'copyright_violation','message':'private detail'}})
        self.assertIn('版权', self.reason)
        self.assertNotIn('private', self.reason + self.pending.read_text())
        self.assertFalse(self.station.hold)
        self.assertFalse(windows_station.interrupted(self.jobs, production=True))
        self.assertTrue(windows_station.interrupted(self.jobs))
        for path in (self.marker, self.pending, next(self.jobs.glob('production-generation-*')),
                     next(self.jobs.glob('claim-review-*')), next(self.jobs.glob('isolated-review-*'))):
            original = path.read_bytes()
            path.unlink()
            self.assertTrue(windows_station.interrupted(self.jobs, production=True))
            path.write_bytes(original + b' ')
            self.assertTrue(windows_station.interrupted(self.jobs, production=True))
            path.write_bytes(original)

    def test_ambiguous_stop_of_isolated_retry_keeps_new_claim_intent(self):
        self.rejected_job(200, {'candidates':[{'finishReason':'IMAGE_SAFETY'}]}, model='nano-banana-3')
        self.assertFalse(self.station.hold)
        self.site.action.side_effect = [{'job':self.job_data}, httpx.ReadTimeout('lost')]
        self.assertEqual(self.station.claim(), (None, None))
        self.assertTrue(self.station.hold)
        self.assertTrue(windows_station.interrupted(self.jobs, production=True))
        self.assertEqual(len(self.calls), 1)

    def test_unconfirmed_451_still_stops_station(self):
        self.rejected_job(settled=False)
        self.assertTrue(self.station.hold)
        self.assertTrue(windows_station.interrupted(self.jobs, production=True))

    def test_shared_gateway_error_is_not_a_single_order_refusal(self):
        self.rejected_job(503, {'error':{'message':'copyright private'}})
        self.assertTrue(self.station.hold)
        self.assertNotIn('版权', self.reason)
        self.assertTrue(windows_station.interrupted(self.jobs, production=True))

    def hold_http400(self, **changes):
        site = dict(label=self.prefix, status='failed', attempt=1, stage='model',
                    leaseCleared=True, noAssets=True, unknownImages=1)
        site.update(changes)
        stop = self.jobs / 'stop'
        stop.touch(exist_ok=False)
        try:
            windows_station.isolate_failed_http400(self.jobs, self.pending.parent, site, 'gateway-1234')
        finally:
            stop.unlink()

    def test_reviewed_http400_blocks_even_local_retry_but_next_job_runs(self):
        self.rejected_job(400)
        self.assertTrue(self.station.hold)
        self.assertTrue(windows_station.interrupted(self.jobs, production=True))
        self.options(localRetry=True)
        originals = {f:f.read_bytes() for f in self.jobs.rglob('*') if f.is_file()}
        self.hold_http400()
        self.assertFalse(windows_station._isolated(self.jobs, self.prefix))
        self.assertTrue(windows_station.interrupted(self.jobs))
        failures = []
        queue = iter([self.job_data, dict(self.job_data, jobId='next')])

        def reply(action, **fields):
            if action == 'claim':
                return {'job':next(queue)}
            if action == 'fail':
                failures.append(fields['reason'])
            return {'success':True}

        self.site.action.side_effect = reply
        after = windows_station.Station(self.site, self.jobs, 10, threading.Event())
        with after.running():
            self.assertFalse(after.hold)
            self.assertEqual(after.claim(), (None,None))
            reason, = failures
            self.assertIn('待核', reason)
            self.assertNotIn('被拒', reason)
            self.assertTrue(after.make(Mock(return_value=True), *after.claim()))
        self.assertEqual(originals, {f:f.read_bytes() for f in originals})
        with self.assertRaisesRegex(artist.Manual,'核对'):
            self.generate('nano-banana-3', 'different prompt')
        self.assertEqual(len(self.calls), 1)
        for f in (self.pending,self.marker,next(self.jobs.glob('isolated-review-*'))):
            data = f.read_bytes()
            f.write_bytes(data+b' ')
            self.assertTrue(windows_station.interrupted(self.jobs, production=True))
            f.write_bytes(data)

    def test_first_http400_keeps_payment_hold_without_stopping_station(self):
        self.rejected_job(400, first_review=True)
        self.assertFalse(self.station.hold)
        self.assertEqual(windows_station._isolation_kind(self.jobs,self.prefix),'billing')
        windows_station.require_clear(self.jobs,production=True)
        self.assertTrue(artist.windows_billing_pending(self.jobs,self.job))
        self.site.action.return_value = {'job':dict(self.job_data,jobId='next')}
        self.assertTrue(self.station.make(Mock(return_value=True), *self.station.claim()))
        self.assertEqual(len(self.calls),1)

    def test_first_http400_without_site_confirmation_still_stops_station(self):
        self.rejected_job(400, first_review=True, settled=False)
        self.assertTrue(self.station.hold)
        self.assertTrue(windows_station.interrupted(self.jobs,production=True))

    def test_nested_task_id_or_malformed_receipt_prevents_isolation(self):
        self.rejected_job(400, {'error':{'details':[{'task_id':'possible'}]}}, first_review=True)
        self.assertTrue(self.station.hold)
        self.assertEqual(json.loads(self.pending.read_bytes())['errorCode'],'possible-task')
        for body in (b'{"taskId":', b'[]', b' '*16385):
            receipt={}
            with self.assertRaises(artist.Manual):
                image_channels._resident_response(httpx.Response(400,content=body),self.jobs/'error',receipt,artwork.IMAGE_MODEL)
            self.assertEqual(receipt['errorCode'],'invalid-error')

    def held_local_job(self, status=400):
        self.rejected_job(status)
        if status == 400:
            self.hold_http400()
        work=self.pending.parent
        self.station=windows_station.Station(self.site,self.jobs,10,threading.Event())
        self.site.action.return_value={'success':True}
        self.station.pulse()
        order=dict(self.job_data['order'],orderNumber='DP-test',customTemplate=False)
        self.retry=dict(self.job_data,order=order,lease='next-lease-123456789',attempt=2,version=4,
                        singleReview=True,flatStage='preview',templateUrl='template')
        self.brief={k:order.get(k) for k in ('orderNumber','title','material','customMaterial','customTemplate',
                                             'templateName','hollow','hollowDetails','note')}
        self.brief.update(singleReview=True,flatStage='preview',revision='')
        inputs=dict(photo=['photo-0.png'],attachment=[],annotation=[],template='template.psd')
        (work/'design').mkdir(exist_ok=True)
        (work/'design/order.json').write_text(json.dumps(dict(brief=self.brief,inputs=inputs)))
        (work/'photo-0').write_bytes(self.photo.read_bytes())
        (work/'template').write_bytes(b'original template')
        report=json.loads((work/'artist-report.json').read_bytes())
        report['orderNumber']=order['orderNumber']
        (work/'artist-report.json').write_text(json.dumps(report))
        self.original={f:f.read_bytes() for f in self.jobs.rglob('*') if f.is_file()}
        self.failed=dict(label=self.prefix,status='failed',orderNumber=order['orderNumber'],version=2,attempt=1,
                         stage='model',leaseCleared=True,noAssets=True,unknownImages=1)
        self.until=int(time.time())+240
        self.site.action.return_value={'job':self.retry}

    def approve_once(self):
        stop=self.jobs/'stop'
        stop.touch(exist_ok=False)
        try:
            windows_station.authorize_local_http400(self.jobs,self.failed,'gateway-1234',self.until)
        finally:
            stop.unlink()

    def test_one_shot_refusal_permit_requires_exact_receipt_and_does_not_enable_global_retry(self):
        self.held_local_job(451)
        stop=self.jobs/'stop'
        stop.touch()
        with self.assertRaises(ValueError):
            windows_station.authorize_local_retry(self.jobs,self.failed,'wrong-id',self.until)
        windows_station.authorize_local_retry(self.jobs,self.failed,'gateway-1234',self.until)
        stop.unlink()
        job,marker=self.station.claim()
        def make(*args,**kwargs):
            self.assertTrue(kwargs['local_only'])
            self.assertIn('failedReceiptSha256',kwargs['local_binding'])
            kwargs['on_settled']()
            return True
        self.assertTrue(self.station.make(make,job,marker))
        self.assertFalse(self.station.hold)
        self.assertIsNone(windows_station._permit(self.jobs,self.prefix,job,consume=True))
        self.assertTrue(artist.windows_billing_pending(self.jobs,self.job))
        self.assertEqual(len(self.calls),1)

    def test_http400_one_lease_only_preserves_original_billing_and_requires_receipt(self):
        self.held_local_job()
        self.approve_once()
        job,marker=self.station.claim()
        self.assertEqual(job,self.retry)
        def make(site,claimed,root,**kwargs):
            self.assertIs(kwargs['local_only'],True)
            windows_station.verify_local_inputs(root,self.prefix,kwargs['local_binding'],[self.photo],
                                                self.pending.parent/'template',self.brief)
            kwargs['on_settled']()
            return True
        self.assertTrue(self.station.make(make,job,marker))
        self.assertFalse(self.station.hold)
        self.assertFalse(marker.exists())
        self.assertTrue(artist.windows_billing_pending(self.jobs,self.job))
        self.assertEqual(self.original,{f:f.read_bytes() for f in self.original})
        self.site.action.side_effect=[{'job':dict(self.retry,lease='a-different-lease-1234')},{'success':True},
                                      {'job':dict(self.retry,jobId='unrelated')}]
        self.assertEqual(self.station.claim(),(None,None))
        normal=Mock(return_value=True)
        self.assertTrue(self.station.make(normal,*self.station.claim()))
        self.assertNotIn('local_only',normal.call_args.kwargs)
        self.assertEqual(len(self.calls),1)

    def test_local_answer_is_only_for_the_verified_question_and_one_new_lease(self):
        self.check_followup('Keep the visible text.')

    def test_local_recheck_passes_no_answer_and_cannot_accept_changed_requirements(self):
        self.check_followup(None)

    def check_followup(self,answer):
        self.held_local_job(451 if answer is None else 400)
        if answer is None:
            stop=self.jobs/'stop';stop.touch()
            windows_station.authorize_local_retry(self.jobs,self.failed,'gateway-1234',self.until)
            stop.unlink()
        else:
            self.approve_once()
        job,marker=self.station.claim()
        def ask(*args,**kwargs):
            kwargs['on_settled']()
            return False
        self.station.make(ask,job,marker)
        work=self.jobs/(self.prefix+'-question')
        work.mkdir()
        for name in ['photo-0','template']:
            (work/name).write_bytes((self.pending.parent/name).read_bytes())
        report=work/'artist-report.json'
        report.write_text(json.dumps(dict(status='localQuestion',orderNumber='DP-test',usage={'unknownImages':0})))
        (work/'status.txt').write_text('Which text?')
        failed=dict(self.failed,version=5,attempt=2,stage='codex',unknownImages=0,question='Which text?')
        def allow(**changes):
            if answer is None:
                return windows_station.authorize_local_recheck(self.jobs,dict(failed,**changes),work.name,self.until)
            windows_station.authorize_local_reply(self.jobs,dict(failed,**changes),work.name,answer,self.until)
        with self.assertRaises(ValueError):allow()
        stop=self.jobs/'stop'
        stop.touch()
        for field in (dict(leaseCleared=False),dict(noAssets=False),dict(question='other'),dict(unknownImages=1)):
            with self.assertRaises(ValueError):allow(**field)
        allow()
        stop.unlink()
        current=dict(self.retry,version=7,attempt=3,revisionNote=answer or '',lease='answer-lease-123456789')
        def permit(**changes):
            return windows_station._permit(self.jobs,self.prefix,dict(current,**changes),consume=True)
        for field in (dict(revisionNote='different'),dict(roundRevisionNote='other'),dict(version=6),
                      dict(attempt=2),dict(templateChanged=True),dict(revisionAttachments=['new'])):
            self.assertIsNone(permit(**field))
        raw=report.read_bytes()
        report.write_bytes(raw+b' ')
        self.assertIsNone(permit())
        report.write_bytes(raw)
        self.site.action.return_value={'job':current}
        def finish(*args,**kwargs):
            self.assertIs(kwargs['local_only'],True)
            def verify(note):
                windows_station.verify_local_inputs(self.jobs,self.prefix,kwargs['local_binding'],[self.photo],
                    work/'template',dict(self.brief,revision=note))
            with self.assertRaises(artist.Manual):verify('changed')
            if answer is None:
                self.assertNotIn('reply',kwargs['local_binding'])
            verify(answer or '')
            kwargs['on_settled']()
            return True
        self.assertTrue(self.station.make(finish,*self.station.claim()))
        self.assertIsNone(permit())
        self.assertFalse(self.station.hold)
        self.assertEqual(self.original,{f:f.read_bytes() for f in self.original})

    def test_http400_changed_photo_stops_before_production(self):
        self.held_local_job()
        self.approve_once()
        job,marker=self.station.claim()
        def fetch(url,path,limit):
            path.write_bytes(b'new photo' if url=='image' else b'original template')
            return path
        self.site.fetch.side_effect=fetch
        self.site.action.return_value={'success':True}
        with patch.object(artist,'produce') as make:
            self.assertFalse(self.station.make(worker.run_job,job,marker))
        make.assert_not_called()
        self.assertIn('原照',self.site.action.call_args.kwargs['reason'])
        self.assertFalse(self.station.hold)

    def test_http400_ambiguous_local_submission_blocks_restart(self):
        self.held_local_job()
        self.approve_once()
        job,marker=self.station.claim()
        self.station.make(Mock(return_value=True),job,marker)
        self.assertTrue(self.station.hold)
        self.assertTrue(windows_station.interrupted(self.jobs,production=True))
        self.assertTrue(marker.exists())

    def test_http400_permit_is_bound_to_site_version_and_pending_receipt(self):
        self.held_local_job()
        authorize=windows_station.authorize_local_http400
        with self.assertRaises(ValueError):
            authorize(self.jobs,self.failed,'gateway-1234',self.until)
        stop=self.jobs/'stop'
        stop.touch()
        for fields in (dict(orderNumber='other'),dict(leaseCleared=False),dict(version=3),dict(unknownImages=0)):
            with self.assertRaises(ValueError):
                authorize(self.jobs,dict(self.failed,**fields),'gateway-1234',self.until)
        with self.assertRaises(ValueError):
            authorize(self.jobs,self.failed,'wrong-id',self.until)
        stop.unlink()
        self.approve_once()
        def permit(**changes):
            return windows_station._permit(self.jobs,self.prefix,dict(self.retry,**changes),consume=True)
        for fields in (dict(attempt=3),dict(version=5),dict(order={'orderNumber':'other'}),dict(revisionNote='new'),
                       dict(previousEffectUrl='old'),dict(revisionAttachments=['new'])):
            self.assertIsNone(permit(**fields))
        with patch.object(windows_station.time,'time',return_value=self.until+1):
            self.assertIsNone(permit())
        self.pending.write_bytes(self.pending.read_bytes()+b' ')
        self.assertIsNone(permit())

    def test_reviewed_http400_requires_matching_site_and_receipt(self):
        self.rejected_job(400)
        for change in (dict(leaseCleared=False),dict(noAssets=False),dict(label='f'*16),
                       dict(attempt=2),dict(unknownImages=0),dict(status='processing'),dict(stage='psd')):
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.hold_http400(**change)
        receipt = json.loads(self.pending.read_bytes())
        for change in (dict(requestId='wrong-request'),dict(taskId='1234567'),dict(usage={}),
                       dict(httpStatus=401),dict(httpStatus=403),dict(httpStatus=429),dict(httpStatus=503)):
            self.pending.write_text(json.dumps(dict(receipt, **change)))
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.hold_http400()
        self.assertTrue(windows_station.interrupted(self.jobs, production=True))

    def test_primary_http400_task_is_not_a_confirmed_refusal(self):
        self.rejected_job(400, {'task_id':'12345678','error':{'code':'copyright_violation'}})
        self.assertTrue(self.station.hold)
        with self.assertRaises(ValueError):
            self.hold_http400()

    def test_receipt_currency_must_match_the_amount_source(self):
        for first, second in [({'cost': 5}, {'currency': 'USD'}),
                              ({'currency': 'USD'}, {'cost': 5}),
                              ({'cost': 5, 'currency': 'USD', 'cost_currency': 'CNY'}, {}),
                              ({'cost': 1, 'currency': 'USD'}, {'cost': 5, 'currency': 'CNY'})]:
            with self.subTest(first=first, second=second):
                receipt = {}
                image_channels._usage_receipt(receipt, {'usage': first, 'usageMetadata': second})
                self.assertEqual(receipt['usage'], {'cost': 5})

    def test_production_missing_claim_or_mixed_config_never_submits_and_timeout_blocks_other_model(self):
        self.start_production()
        self.replies.extend([httpx.ReadTimeout('private'), self.google])
        for env in ({'DISPATCH_IMAGE_CHANNELS':'primary'}, {'DISPATCH_DEV_TRIAL':'1'},
                    {'DISPATCH_SITE_URL':'http://127.0.0.1:5001'}, {'DISPATCH_WORKER_TOKEN':'fixture'}):
            with patch.dict(os.environ, env), self.assertRaises(artist.Manual):
                self.generate()
        with self.assertRaises(artist.Manual):
            self.generate('nano-banana-3', mode='layers')
        with self.assertRaises(artist.Manual):
            self.generate('nano-banana-pro')
        marker = self.jobs / f'claim-review-{self.prefix}.json'
        marker.unlink()
        with self.assertRaisesRegex(artist.Manual, '领取记录'):
            self.generate()
        self.assertEqual(self.calls, [])
        marker.touch()
        with self.assertRaisesRegex(artist.Manual, '核对'):
            self.generate()
        self.assertTrue(artist.windows_billing_pending(self.jobs, self.job))
        with self.assertRaisesRegex(artist.Manual, '核对'):
            self.generate('nano-banana-3', 'different prompt')
        self.assertEqual(len(self.calls), 1)

    def test_timeout_blocks_any_new_request_for_the_job_even_after_a_restart(self):
        self.replies.append(httpx.ReadTimeout('private detail'))
        with self.assertRaises((httpx.HTTPError, artist.Manual)):
            self.generate()
        self.assertTrue(artist.windows_billing_pending(self.jobs))
        self.assertFalse(artist.windows_billing_pending(self.jobs, 'another-job'))
        for model in (artwork.IMAGE_MODEL, 'nano-banana-pro', 'nano-banana-3'):
            with self.assertRaisesRegex(artist.Manual, '核对'):
                self.generate(model, 'different prompt')
        self.assertEqual(len(self.calls), 1)
        # Only an operator who confirmed the request was never accepted can clear this hold.
        self.marker.rename(self.marker.with_name('billing-reviewed-old.json'))
        self.replies.append(self.gpt)
        self.assertFalse(self.generate()[1])
        self.assertFalse(artist.windows_billing_pending(self.jobs))
        self.assertTrue(self.generate()[1])
        self.assertEqual(len(self.calls), 2)

    def test_resident_allows_quality_redraws_but_only_for_first_claim_and_distinct_requests(self):
        self.start_resident()
        requests = [('nano-banana-3', 'private initial'), (artwork.IMAGE_MODEL, 'private fix text'),
                    ('nano-banana-3', 'private detail'), (artwork.IMAGE_MODEL, 'private left edge')]
        for n, (model, prompt) in enumerate(requests):
            reply = self.gpt if model == artwork.IMAGE_MODEL else self.google
            self.replies.append(httpx.Response(200, headers={'x-request-id':f'fixture-{n}'},
                                               json={**reply, 'usage':{'total_tokens':100+n}}))
            image, reused = self.generate(model, prompt)
            self.assertFalse(reused)
            self.assertFalse(artist.windows_billing_pending(self.jobs))
            receipt, = image.parent.glob('paid-*.json')
            paid = json.loads(receipt.read_bytes())
            self.assertEqual(paid['channel'], 'yanzu-gpt' if model == artwork.IMAGE_MODEL else 'yanzu-google')
            self.assertEqual(paid['provider']['requestId'],f'fixture-{n}')
            self.assertEqual(paid['provider']['usage'],{'total_tokens':100+n})
            self.assertEqual(paid['sha256'],hashlib.sha256(image.read_bytes()).hexdigest())
            key = receipt.stem.removeprefix('paid-')
            spend = self.jobs / (f'resident-generation-{key}.json' if n else 'resident-generation.json')
            self.assertEqual(json.loads(spend.read_bytes())['request'],key)
            self.assertNotIn('private',receipt.read_text()+spend.read_text())
            self.assertFalse(list(image.parent.glob('pending-*')))
        for options in requests:
            self.assertTrue(self.generate(*options)[1])
        self.assertEqual(len(self.calls),4)
        self.assertEqual(len(list(self.jobs.glob('resident-generation*.json'))),4)
        self.prefix = 'a' * 16
        (self.jobs / f'claim-review-{self.prefix}.json').touch()
        with self.assertRaisesRegex(artist.Manual,'核对'):
            self.generate('nano-banana-3','other job')
        self.assertEqual(len(self.calls),4)

    def test_resident_binds_new_and_reused_images_to_the_exact_paid_request(self):
        self.start_resident()
        self.replies.extend([self.gpt, self.gpt])
        first, reused, adjusted = {}, {}, {}
        image, _ = self.generate(evidence=first)
        receipt, = image.parent.glob('paid-*.json')
        self.assertEqual(first, dict(requestSha256=receipt.stem[5:], imageSha256=hashlib.sha256(image.read_bytes()).hexdigest()))
        self.assertTrue(self.generate(evidence=reused)[1])
        self.assertEqual(reused, first)
        self.assertFalse(self.generate(prompt='new lettering',evidence=adjusted)[1])
        self.assertNotEqual(first['requestSha256'],adjusted['requestSha256'])
        self.assertEqual(len(self.calls),2)

    def test_resident_deduplicates_effective_payload_not_file_or_nominal_google_size(self):
        self.start_resident()
        self.replies.extend([self.google, self.gpt, self.google, self.gpt])
        self.assertFalse(self.generate('nano-banana-3')[1])
        self.assertFalse(self.generate()[1])
        original = self.photo.read_bytes()
        Image.new('RGB', (16, 24), 'red').save(self.photo, dpi=(300,300), compress_level=0)
        self.assertNotEqual(original, self.photo.read_bytes())
        self.assertTrue(self.generate('nano-banana-3', size='1026x1536')[1])
        self.assertTrue(self.generate()[1])
        self.assertEqual(len(self.calls), 2)
        self.assertFalse(self.generate('nano-banana-3', size='1536x1024')[1])
        self.assertFalse(self.generate(size='1088x1536')[1])
        self.assertEqual(len(self.calls), 4)

    def test_resident_preserves_delivered_alpha_mismatch_as_paid_before_adjusting(self):
        self.start_resident()
        self.replies.extend([self.google,self.gpt])
        image, reused = self.generate('nano-banana-3',background='transparent')
        self.assertFalse(reused)
        receipt, = image.parent.glob('paid-*.json')
        self.assertTrue(json.loads(receipt.read_bytes())['provider']['alphaMismatch'])
        self.assertTrue(self.generate('nano-banana-3',background='transparent')[1])
        self.assertFalse(self.generate(artwork.IMAGE_MODEL,'correct the mask')[1])
        self.assertEqual(len(self.calls),2)

    def test_resident_empty_drawing_keeps_evidence_and_blocks_cross_channel_rebilling(self):
        self.start_resident()
        blank = self.jobs / 'blank.png'
        Image.new('RGBA', (16, 24), (255, 30, 10, 0)).save(blank)
        response = {'data': [{'b64_json': base64.b64encode(blank.read_bytes()).decode()}]}
        self.replies.extend([response, self.google])
        with self.assertRaisesRegex(artist.Manual, 'empty-image'):
            self.generate()
        pending, = self.jobs.glob('*/pending-*.txt')
        self.assertEqual(json.loads(pending.read_bytes())['errorCode'], 'empty-image')
        self.assertEqual(json.loads(pending.with_suffix('.response.json').read_bytes()), response)
        self.assertTrue(artist.windows_billing_pending(self.jobs))
        self.assertFalse(list(self.jobs.glob('*/paid-*.json')))
        with self.assertRaisesRegex(artist.Manual, '核对'):
            self.generate('nano-banana-3', 'adjusted prompt')
        self.assertEqual(len(self.calls), 1)

    def test_resident_timeout_or_incomplete_paid_history_blocks_changed_model_and_prompt(self):
        self.start_resident()
        self.replies.extend([self.google,httpx.ReadTimeout('private detail')])
        self.generate('nano-banana-3')
        with self.assertRaisesRegex(artist.Manual,'核对'):
            self.generate(prompt='another lettering')
        self.assertTrue(artist.windows_billing_pending(self.jobs))
        with self.assertRaisesRegex(artist.Manual,'核对'):
            self.generate('nano-banana-3','change details')
        self.marker.rename(self.jobs/'billing-reviewed-old.json')
        with self.assertRaisesRegex(artist.Manual,'核对'):
            self.generate(prompt='another drawing')
        self.assertEqual(len(self.calls),2)

    def test_resident_missing_first_receipt_cannot_be_rebilled_or_bypassed(self):
        self.start_resident()
        self.replies.append(self.google)
        image,_ = self.generate('nano-banana-3')
        receipt, = image.parent.glob('paid-*.json')
        receipt.unlink()
        for model in ('nano-banana-3',artwork.IMAGE_MODEL):
            with self.assertRaisesRegex(artist.Manual,'核对'):
                self.generate(model)
        self.assertEqual(len(self.calls),1)

    def test_resident_corrupt_image_keeps_provider_id_for_billing_review(self):
        self.start_resident()
        self.replies.append(httpx.Response(200,headers={'x-request-id':'fixture-broken'},
                                           json={'data':[{'b64_json':'invalid'}], 'usage':{'cost':0.27}}))
        with self.assertRaisesRegex(artist.Manual,'核对'):
            self.generate()
        pending, = self.jobs.glob('*/pending-*.txt')
        details = json.loads(pending.read_bytes())
        self.assertEqual(details['requestId'],'fixture-broken')
        self.assertEqual(details['usage'],{'cost':0.27})
        self.assertTrue(artist.windows_billing_pending(self.jobs))
        self.assertFalse(list(self.jobs.glob('*/paid-*.json')))
        with self.assertRaisesRegex(artist.Manual,'核对'):
            self.generate('nano-banana-3','retry with google')
        self.assertEqual(len(self.calls),1)

    def test_resident_technical_rejection_stops_before_model_or_prompt_change(self):
        self.start_resident()
        self.replies.append(httpx.Response(429))
        with self.assertRaisesRegex(artist.Manual,'429'):
            self.generate()
        self.assertTrue(artist.windows_billing_pending(self.jobs))
        with self.assertRaisesRegex(artist.Manual,'核对'):
            self.generate('nano-banana-3','different model')
        self.assertEqual(len(self.calls),1)

    def test_resident_never_uses_nonprimary_or_paid_layer_generation(self):
        self.start_resident()
        with self.assertRaisesRegex(artist.Manual,'单图请求'):
            self.generate('nano-banana-3',mode='layers')
        for profile in ('', 'rh-google', 'rh-gpt', 'rh-both'):
            os.environ['DISPATCH_IMAGE_CHANNELS'] = profile
            with self.assertRaisesRegex(artist.Manual,'单图请求'):
                self.generate()
        self.assertFalse((self.jobs/'resident-generation.json').exists())
        self.assertEqual(self.calls,[])

    def test_resident_cannot_spend_without_claim_or_after_first_receipt(self):
        with patch.dict(os.environ, DISPATCH_SITE_URL='http://127.0.0.1:5016'):
            with self.assertRaisesRegex(artist.Manual, '配置'):
                self.generate('nano-banana-3')
            os.environ['DISPATCH_RESIDENT_TEST'] = '1'
            billing = artist._WindowsBilling(self.jobs / (self.prefix + '-abc'), self.prefix, 'a' * 64, 'nano-banana-3')
            with self.assertRaisesRegex(artist.Manual, '租约'):
                billing.reserve()
            (self.jobs / f'claim-review-{self.prefix}.json').touch()
            (self.jobs / 'resident-1.json').touch()
            with self.assertRaisesRegex(artist.Manual, '租约'):
                billing.reserve()
            self.assertFalse((self.jobs / 'resident-generation.json').exists())
            self.assertEqual(self.calls, [])

    def test_crash_before_receipt_replace_blocks_replay(self):
        self.replies.append(self.gpt)
        with patch.object(os, 'replace', side_effect=OSError('disk full')), self.assertRaises(OSError):
            self.generate()
        self.assertTrue(artist.windows_billing_pending(self.jobs))
        with self.assertRaisesRegex(artist.Manual, '核对'):
            self.generate()
        self.assertEqual(len(self.calls), 1)

    def test_gpt_rejected_request_is_distinct_from_unconfirmed_gateway_failure(self):
        self.replies.extend([httpx.Response(401), httpx.Response(502)])
        with self.assertRaises(artist.Manual):
            self.generate()
        self.assertFalse(artist.windows_billing_pending(self.jobs))
        with self.assertRaisesRegex(artist.Manual, '核对'):
            self.generate()
        self.assertTrue(artist.windows_billing_pending(self.jobs))
        self.assertEqual(len(self.calls), 2)

    def test_damaged_cached_image_cannot_trigger_another_edit(self):
        self.replies.append(self.gpt)
        image, _ = self.generate()
        image.write_bytes(b'corrupt')
        with self.assertRaisesRegex(artist.Manual, '核对'):
            self.generate()
        self.assertTrue(artist.windows_billing_pending(self.jobs))
        self.assertEqual(len(self.calls), 1)

    def test_malformed_payment_receipt_blocks_changed_requests_as_well(self):
        self.replies.append(self.gpt)
        image, _ = self.generate()
        receipt, = image.parent.glob('paid-*.json')
        receipt.write_bytes(b'{')
        with self.assertRaisesRegex(artist.Manual, '核对'):
            self.generate()
        self.assertTrue(artist.windows_billing_pending(self.jobs))
        with self.assertRaisesRegex(artist.Manual, '核对'):
            self.generate('nano-banana-3')
        self.assertEqual(len(self.calls), 1)

    def test_hold_creation_failure_is_not_a_charge(self):
        with patch.object(os, 'fsync', side_effect=OSError('disk full')), self.assertRaises(OSError):
            self.generate()
        self.assertEqual(self.calls, [])
        self.assertTrue(artist.windows_billing_pending(self.jobs))

    def test_truncated_marker_and_unreadable_directory_fail_closed(self):
        self.marker.touch()
        self.assertTrue(artist.windows_billing_pending(self.jobs, self.job))
        self.assertTrue(artist.windows_billing_pending(self.photo))

    def test_runninghub_submit_timeout_blocks_changed_request(self):
        self.replies.extend([{'data': {'download_url': 'https://fixture.example/input'}}, httpx.ReadTimeout('private')])
        with self.assertRaises(artist.Manual):
            self.generate('nano-banana-3')
        self.assertTrue(artist.windows_billing_pending(self.jobs))
        with self.assertRaisesRegex(artist.Manual, '核对'):
            self.generate('nano-banana-3', 'different prompt')
        self.assertEqual(len(self.calls), 2)

    def test_runninghub_existing_task_is_queried_not_resubmitted_after_review(self):
        self.replies.extend([{'data': {'download_url': 'https://fixture.example/input'}}, {'taskId': 'existing'},
                             httpx.ReadTimeout('private detail')])
        with self.assertRaises(artist.Manual):
            self.generate('nano-banana-pro')
        self.assertTrue(artist.windows_billing_pending(self.jobs))
        self.marker.rename(self.marker.with_name('billing-reviewed-old.json'))
        self.replies.extend([{'status': 'SUCCESS', 'results': [{'url': 'https://fixture.example/result'}]},
                             self.photo.read_bytes()])
        self.generate('nano-banana-pro')
        self.assertFalse(artist.windows_billing_pending(self.jobs))
        self.assertEqual(sum(path.endswith('/edit') for path in self.calls), 1)
        self.assertEqual(sum(path.endswith('/query') for path in self.calls), 2)

    def test_runninghub_rejections_and_terminal_failure_do_not_hold_the_station(self):
        for model in ('nano-banana-3', 'nano-banana-pro'):
            for replies in ([{'errorCode': 605}], [{'taskId': 'known'}, {'status': 'FAILED'}]):
                with self.subTest(model=model, replies=replies):
                    self.replies.extend([{'data': {'download_url': 'https://fixture.example/input'}}, *replies])
                    with self.assertRaises(artist.Manual):
                        self.generate(model)
                    self.assertFalse(artist.windows_billing_pending(self.jobs))

    def test_runninghub_success_but_wrong_alpha_is_not_a_confirmed_rejection(self):
        self.replies.extend([{'data': {'download_url': 'https://fixture.example/input'}}, {'taskId': 'existing'},
                             {'status': 'SUCCESS', 'results': [{'url': 'https://fixture.example/result'}]},
                             self.photo.read_bytes()])
        work = self.jobs / f'{self.prefix}-original'
        work.mkdir()
        with self.assertRaisesRegex(artist.Manual, '核对'):
            artist.generate_for_order(work, 1, 'same-order', [self.photo], 'private prompt', '1024x1536',
                                      'nano-banana-3', background='transparent')
        self.assertTrue(artist.windows_billing_pending(self.jobs))
        with self.assertRaisesRegex(artist.Manual, '核对'):
            self.generate()
        self.assertEqual(len(self.calls), 4)

    def test_runninghub_upload_failure_is_not_a_billable_submission(self):
        self.replies.append(httpx.ReadTimeout('private'))
        with self.assertRaises((artist.Manual, httpx.HTTPError)):
            self.generate('nano-banana-3')
        self.assertFalse(artist.windows_billing_pending(self.jobs))

    def test_mac_and_development_trial_do_not_acquire_a_station_hold(self):
        for platform, env in (('darwin', {}), ('win32', {'DISPATCH_DEV_TRIAL': '1', 'DISPATCH_SITE_URL': 'http://127.0.0.1:5001'})):
            with patch.object(sys, 'platform', platform), patch.dict(os.environ, env):
                self.replies.append(httpx.ReadTimeout('private'))
                with self.assertRaises(httpx.ReadTimeout):
                    self.generate()
                self.assertFalse(artist.windows_billing_pending(self.jobs))
