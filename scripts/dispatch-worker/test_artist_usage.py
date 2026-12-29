"""Offline checks for lease-scoped usage; no provider, Photoshop or website calls."""
import base64
import concurrent.futures
import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
from urllib.parse import urlsplit

import artist_usage
import httpx
import image_channels
import project_artist
import worker
from PIL import Image


def tokens(n, **more):
    return dict(input_tokens=n * 100, cached_input_tokens=n * 70, output_tokens=n * 10,
                reasoning_output_tokens=n * 2, **more)


class Usage(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = Path(root.name)
        self.session = self.root / 'session'

    def lease(self, name='one'):
        work = self.root / name
        work.mkdir()
        return artist_usage.LeaseUsage(work)

    def test_local_repair_distinguishes_zero_calls_from_no_measurement(self):
        lease = self.lease()
        self.assertEqual(lease.payload(), {})
        with lease.collect():
            pass
        self.assertEqual(len(lease.payload()['usage']), 17)
        self.assertEqual(sum(lease.payload()['usage'].values()), 0)

    def test_report_accumulates_monotonic_stage_durations_and_separate_sessions(self):
        def clock(ms):
            return [item * 1_000_000 for item in ms]

        with patch.object(artist_usage, 'monotonic_ns', side_effect=clock([0, 4, 64, 70, 171, 172, 200, 260])):
            lease = self.lease()
            lease.identify('DPabc-123')
            with lease.collect():
                with artist_usage.measure_stage('review',detail='candidateReview'):
                    artist_usage.record_turn(self.session, None, 'main', tokens(3, cost_usd=0.01), model='gpt-6.3-astra')
                    artist_usage.record_turn(self.root/'review-thread', None, 'review', tokens(2))
                with artist_usage.measure_stage('generation'):
                    artist_usage.record_image('gpt', {'usage': {'cost_usd': 0.05}})
                    artist_usage.record_image('google', {}, unknown=True)
                    artist_usage.record_image('google', {}, reused=True)
                with self.assertRaises(RuntimeError), artist_usage.measure_stage('review',detail='proofReview'):
                    artist_usage.record_turn(self.root/'repair-thread', None, 'repair', tokens(1))
                    raise RuntimeError('fixture')
            lease.finish('localFailure')

        report = json.loads(lease.report_path.read_bytes())
        self.assertEqual(report['orderNumber'], 'DPabc-123')
        self.assertEqual(report['elapsedMs'], 260)
        self.assertEqual(report['stageMs'], {'review': 88, 'generation': 101})
        self.assertEqual(report['detailMs'], {'candidateReview':60, 'proofReview':28})
        self.assertEqual(report['detailUsage']['candidateReview']['inputTokens'],500)
        self.assertEqual(report['detailUsage']['proofReview']['inputTokens'],100)
        self.assertEqual(report['status'], 'localFailure')
        self.assertEqual(report['usage'], lease.payload()['usage'])
        self.assertEqual(report['usage']['inputTokens'], 600)
        self.assertEqual(report['artistModel'],'gpt-6.3-astra')
        self.assertLessEqual(report['startedAt'],report['recordedAt'])
        self.assertEqual(report['stageUsage']['review']['cachedInputTokens'],420)
        self.assertEqual(report['stageUsage']['generation']['reusedImages'],1)
        for field,total in report['usage'].items():
            self.assertEqual(sum(data.get(field,0) for data in report['stageUsage'].values()),total)
        self.assertEqual(report['billing'], {
            'artist': {'status': 'pending', 'knownUsdMicros': 10_000, 'pendingCount': 2},
            'image': {'status': 'pending', 'knownUsdMicros': 50_000, 'pendingCount': 1},
        })
        self.assertNotIn('main', lease.report_path.read_text())

    def test_photoshop_queue_and_runtime_do_not_double_count_plating(self):
        with patch.object(artist_usage,'monotonic_ns',side_effect=[0,1_000_000,14_000_000]):
            lease = self.lease()
            with lease.collect(), artist_usage.measure_stage('plating',detail='plateAssembly'):
                artist_usage.record_duration('photoshopQueue',3_000_000)
                artist_usage.record_duration('photoshopRun',7_000_000)
        report = json.loads(lease.report_path.read_bytes())
        self.assertEqual(report['detailMs'],dict(plateAssembly=13,photoshopQueue=3,photoshopRun=7))
        self.assertEqual(report['stageMs'],dict(plating=13))

    def test_report_keeps_missing_price_distinct_from_explicit_zero_and_no_use(self):
        lease = self.lease()
        lease.identify('not-an-order-number')
        lease.finish('localFailure')
        report = json.loads(lease.report_path.read_bytes())
        self.assertIsNone(report['orderNumber'])
        self.assertIsNone(report['usage'])
        self.assertEqual(report['billing']['artist'], {'status': 'pending', 'knownUsdMicros': None, 'pendingCount': None})
        with lease.collect():
            artist_usage.record_image('google', {}, reused=True)
        lease.finish('review')
        report = json.loads(lease.report_path.read_bytes())
        self.assertEqual(report['billing']['image'], {'status': 'notUsed', 'knownUsdMicros': 0, 'pendingCount': 0})
        with lease.collect():
            artist_usage.record_image('google', {'usage': {'cost': 0}})
        lease.finish('review')
        report = json.loads(lease.report_path.read_bytes())
        self.assertEqual(report['billing']['image'], {'status': 'pending', 'knownUsdMicros': None, 'pendingCount': 1})
        with lease.collect():
            artist_usage.record_image('gpt', {'usage': {'cost_usd': 0}})
        lease.finish('review')
        report = json.loads(lease.report_path.read_bytes())
        self.assertEqual(report['billing']['image'], {'status': 'pending', 'knownUsdMicros': 0, 'pendingCount': 1})

    def test_timing_report_write_failure_does_not_interrupt_a_job(self):
        lease = self.lease()
        with patch.object(artist_usage, 'write_json', side_effect=OSError('fixture')), patch('builtins.print') as warn:
            with lease.collect(), artist_usage.measure_stage('plating'):
                pass
            lease.finish('review')
        self.assertEqual(warn.call_count, 2)

    def test_resume_retries_and_fresh_thread_only_charge_new_usage(self):
        first = self.lease()
        with first.collect():
            artist_usage.record_turn(self.session, None, 'thread', tokens(3))
            artist_usage.record_turn(self.session, 'thread', 'thread', None)
            artist_usage.record_turn(self.session, 'thread', 'thread', tokens(7))
        report = first.payload()['usage']
        self.assertEqual((report['turns'], report['missingTurns'], report['unpricedTurns']), (3, 1, 3))
        self.assertEqual((report['inputTokens'], report['cachedInputTokens'], report['outputTokens'],
                          report['reasoningOutputTokens']), (700, 490, 70, 14))
        self.assertEqual(first.payload()['usage'], json.loads((self.root/'one/artist-usage.json').read_bytes()))
        second = self.lease('two')
        with second.collect():
            artist_usage.record_turn(self.session, 'thread', 'thread', tokens(9))
            artist_usage.record_turn(self.session, None, 'new', tokens(1))
        self.assertEqual(second.payload()['usage']['inputTokens'], 300)
        self.assertEqual(first.payload()['usage']['inputTokens'], 700)

    def test_resumed_legacy_thread_and_invalid_usage_never_bill_previous_attempt(self):
        lease = self.lease()
        with lease.collect():
            artist_usage.record_turn(self.session, 'old', 'old', tokens(30))
            artist_usage.record_turn(self.session, 'old', 'old', tokens(32))
            artist_usage.record_turn(self.session, 'old', 'old', dict(tokens(33), input_tokens=-1))
            artist_usage.record_turn(self.session, 'old', 'old', dict(tokens(33), cached_input_tokens=99999))
            artist_usage.record_turn(self.session, 'old', 'other', tokens(100))
            artist_usage.record_turn(self.session, 'old', 'old', tokens(15))
            artist_usage.record_turn(self.session, 'old', 'old', tokens(34))
        report = lease.payload()['usage']
        self.assertEqual(report['missingTurns'], 5)
        self.assertEqual(report['inputTokens'], 400)

    def test_concurrent_leases_never_mix_or_reuse_receipts(self):
        def produce(n):
            usage = self.lease(str(n))
            with usage.collect():
                artist_usage.record_turn(self.root / f'key-{n}', None, 'thread', tokens(n))
                artist_usage.record_image('gpt', {'usage': {'cost_usd': n / 100}})
            artist_usage.record_image('google', {})
            return usage.payload()['usage']
        with concurrent.futures.ThreadPoolExecutor(20) as pool:
            for n, result in enumerate(pool.map(produce, range(1, 21)), 1):
                self.assertEqual((result['inputTokens'], result['imageCostMicros'], result['googleImages']),
                                 (n * 100, n * 10000, 0))

    def test_image_receipts_are_numeric_only_reuse_is_free_unknown_is_not_zero_cost(self):
        lease = self.lease()
        with lease.collect():
            artist_usage.record_image('google', {'usage': {'promptTokenCount': 11, 'candidatesTokenCount': 20,
                                      'thoughtsTokenCount': 7, 'totalTokenCount': 38, 'quota': 77, 'cost': 5}})
            artist_usage.record_image('gpt', {'requestId': 'private', 'usage': {'input_tokens': 10, 'output_tokens': 2,
                                      'cost': 0.123456, 'currency': 'USD', 'total_cost': 0.123456}})
            artist_usage.record_image('gpt', {'usage': {'cost_usd': 20}}, reused=True)
            artist_usage.record_image('google', {'usage': {'cost_usd': 0.01}}, unknown=True)
            artist_usage.record_image('gpt', {}, unknown=True)
            artist_usage.record_turn(self.session, None, 'thread', tokens(1, cost_usd=0.25, raw='private'))
        report = lease.payload()['usage']
        self.assertEqual((report['googleImages'], report['gptImages'], report['unpricedImages'],
                          report['reusedImages'], report['unknownImages']), (1, 1, 1, 1, 2))
        self.assertEqual((report['imageInputTokens'], report['imageOutputTokens'], report['imageTokens']), (21, 29, 50))
        self.assertEqual((report['imageCostMicros'], report['artistCostMicros']), (133456, 250000))
        self.assertEqual(len(report), 17)
        self.assertTrue(all(type(v) is int and v >= 0 for v in report.values()))
        self.assertNotIn('private', (self.root/'one/artist-usage.json').read_text())
        self.assertNotIn('private', self.session.with_suffix('.usage.json').read_text())

    def test_resume_requires_explicit_billing_scope_and_consistent_usd(self):
        lease = self.lease()
        with lease.collect():
            artist_usage.record_turn(self.session,None,'t',tokens(1,cost_usd=0.1))
            artist_usage.record_turn(self.session,'t','t',tokens(2,cost_usd=0.12))
            artist_usage.record_turn(self.session,'t','t',tokens(3,cost_usd=0.08,cost_scope='turn'))
            artist_usage.record_turn(self.session,None,'u',tokens(1,cost_usd=0.1))
            artist_usage.record_turn(self.session,'u','u',tokens(2,cost_usd=0.15,cost_scope='thread'))
            artist_usage.record_image('google',{'usage':{'cost_usd':0.17,'currency':'CNY'}})
            artist_usage.record_image('gpt',{'usage':{'cost_usd':0.1,'total_cost_usd':0.2}})
        report = lease.payload()['usage']
        self.assertEqual((report['artistCostMicros'],report['unpricedTurns']), (330000,1))
        self.assertEqual((report['imageCostMicros'],report['unpricedImages']), (0,2))

    def test_real_event_parser_counts_terminal_snapshot_once_without_starting_codex(self):
        thread = '6215d27b-081e-4e31-b46c-88a51ac69267'
        def launch(args, stdout, **options):
            for event in [{'type':'thread.started', 'thread_id':thread}, {'type':'turn.started'},
                          {'type':'item.completed', 'usage':tokens(100)}, {'type':'turn.completed','usage':tokens(2)},
                          {'type':'turn.completed','usage':tokens(2)}]:
                stdout.write(json.dumps(event).encode()+b'\n')
            stdout.flush()
            return Mock(returncode=0)
        lease = self.lease()
        with lease.collect(), patch.object(project_artist, 'codex_launch_config', return_value=({}, [])), \
             patch.object(project_artist.subprocess, 'Popen', side_effect=launch):
            project_artist.invoke_once('unused', self.root, self.root, 'test', self.root, 1, lambda:None,
                                       lambda _:None, 'codex', self.session, 100)
        self.assertEqual(lease.payload()['usage']['inputTokens'], 200)
        self.assertEqual(lease.payload()['usage']['turns'], 1)

    def test_primary_image_accounting_reports_only_real_calls_and_preserves_pending_billing(self):
        prefix = '1234567890abcdef'
        lease = self.lease(prefix + '-attempt')
        work = lease.path.parent
        (self.root / f'claim-review-{prefix}.json').touch()
        photo = work/'source.png'
        Image.new('RGB', (16, 24), 'red').save(photo)
        blob = base64.b64encode(photo.read_bytes()).decode()
        replies = [{'data': [{'b64_json': blob}], 'usage': {'input_tokens': 10, 'output_tokens': 15,
                                                           'cost': 0.19, 'currency': 'USD'}},
                   {'candidates': [{'content': {'parts': [{'inlineData': {'data': blob}}]}}],
                    'usageMetadata': {'promptTokenCount': 23, 'candidatesTokenCount': 50, 'quota': 50}}]
        client = httpx.Client
        calls = []

        def respond(request):
            calls.append(request.url.path)
            if replies:
                return httpx.Response(200, json=replies.pop(0))
            raise httpx.ReadTimeout('unconfirmed')

        def generate(step, prompt, model=project_artist.IMAGE_MODEL):
            return project_artist.generate_for_order(work, step, 'fixture', [photo], prompt, '1024x1536', model)

        settings = {'DISPATCH_CODEX_PROJECT':str(self.root/'project'), 'DISPATCH_WORK_DIR':str(self.root),
                    'DISPATCH_RESIDENT_TEST':'1', 'DISPATCH_IMAGE_CHANNELS':'primary',
                    'DISPATCH_SITE_URL':'http://127.0.0.1:5016'}
        with lease.collect(), patch.dict('os.environ', settings, clear=True), patch('sys.platform', 'win32'), \
             patch.dict(image_channels._verified, {project_artist.IMAGE_MODEL:project_artist.IMAGE_MODEL,
                                                   'nano-banana-3':'gemini-nano-banana-3'}), \
             patch.object(httpx, 'Client', side_effect=lambda **kw:client(transport=httpx.MockTransport(respond), **kw)), \
             patch('artwork.keychain', return_value='fixture'):
            self.assertFalse(generate(1, 'draft')[1])
            self.assertTrue(generate(2, 'draft')[1])
            self.assertFalse(generate(3, 'redraw', 'nano-banana-3')[1])
            with self.assertRaises(worker.Manual):
                generate(4, 'fix text')
            with self.assertRaises(worker.Manual):
                generate(5, 'blocked', 'nano-banana-3')
        report = lease.payload()['usage']
        self.assertEqual(len(calls), 3)
        self.assertTrue((self.root / f'billing-review-{prefix}.json').exists())
        self.assertEqual((report['googleImages'], report['gptImages'], report['unpricedImages'],
                          report['reusedImages'], report['unknownImages']), (1, 1, 1, 1, 1))
        self.assertEqual((report['imageCostMicros'], report['imageTokens']), (190000, 98))

    def test_renew_and_terminal_payloads_include_the_same_snapshot_but_not_uploads(self):
        for action in ('flat', 'submit', 'fail'):
            site = Mock(origin=urlsplit('https://example.test'))
            site.action.return_value = {'success': True, 'status': 'review'}
            site.upload.return_value = 'key'
            job = {'jobId': action, 'lease': 'lease', 'order': {'orderNumber': 'DPabc', 'deliveryHours': 24, 'sourceImageUrl': 'image',
                   'id': 'id', 'material': 'test', 'title': 'fixture', 'createdAt': '2026-12-27', 'hollow': False}}
            def produce(*args, **kwargs):
                with artist_usage.measure_stage('review'):
                    artist_usage.record_turn(kwargs['session_file'], None, 'thread', tokens(5))
                args[6]()
                if action == 'fail':
                    raise worker.Manual('fixture')
                return {'flatPreview': action == 'flat'}
            with self.subTest(action=action), patch.dict('os.environ', {'DISPATCH_CODEX_PROJECT':str(self.root)}), \
                 patch.object(project_artist, 'produce', side_effect=produce) as artist:
                self.assertEqual(worker.run_job(site, job, self.root), action != 'fail')
                self.assertEqual(site.action.call_args.args[0], action)
                sent = site.action.call_args.kwargs['usage']
                self.assertEqual(sent['inputTokens'], 500)
                self.assertTrue(any(c.args[0] == 'renew' and c.kwargs.get('usage') == sent for c in site.action.call_args_list))
                self.assertNotIn('usage', site.action.call_args.kwargs.get('checks', {}))
                self.assertTrue(all('usage' not in c.args[2] for c in site.upload.call_args_list))
                report = json.loads((artist.call_args.args[0]/'artist-report.json').read_bytes())
                self.assertEqual(report['status'], 'localFailure' if action == 'fail' else 'review')
                self.assertEqual(report['orderNumber'], 'DPabc')
                self.assertEqual(report['usage'], sent)
                self.assertEqual(set(report['stageMs']), {'review'} if action == 'fail' else {'review', 'upload', 'submit'})

    def test_large_generation_history_keeps_billing_evidence_and_fits_terminal_requests(self):
        details = []
        for i in range(320):
            identity = str(i % 160).encode()
            details.append(dict(model='nano-banana-3', mode='single', requested='1024x1536', actual=[[16,24]],
                                reused=i >= 160, requestSha256=hashlib.sha256(identity).hexdigest(),
                                imageSha256=hashlib.sha256(b'img' + identity).hexdigest()))

        def api_size(checks):
            return len(json.dumps(checks, ensure_ascii=False, separators=(',', ':')).encode('utf-16-le')) // 2

        for terminal in ('flat', 'submit'):
            site = Mock(origin=urlsplit('https://example.test'))
            site.upload.return_value = 'key'
            job = {'jobId': terminal, 'lease': 'lease', 'flatStage': 'preview', 'version': 1,
                   'singleReview': terminal == 'submit',
                   'order': {'deliveryHours': 24, 'sourceImageUrl': 'image', 'imageOnly': terminal == 'flat',
                             'id': 'id', 'material': 'test', 'title': 'fixture', 'createdAt': '2026-12-27', 'hollow': False}}
            calls = []

            def api(action, **kwargs):
                if action == terminal:
                    calls.append(kwargs)
                    if api_size(kwargs['checks']) > 32_000:
                        return {'success': False, 'status': 'rejected'}
                return {'success': True, 'status': 'review'}

            def produce(work, *args, **kwargs):
                effect = b'checked effect'
                (work / 'effect.png').write_bytes(effect)
                (work / 'draft.psd').write_bytes(b'draft')
                (work / 'comparison.jpg').write_bytes(b'comparison')
                artist_usage.record_turn(kwargs['session_file'], None, 'thread', tokens(5))
                for detail in details:
                    artist_usage.record_image('google', {'usage':{'cost_usd': 0.01}}, reused=detail['reused'])
                checks = dict(generation=details, flatPreview=terminal == 'flat', singleReview=terminal == 'submit',
                              visualPassed=True, photoshopReopened=True, flatSha256=hashlib.sha256(effect).hexdigest(),
                              reviewPoints=[dict(text='核对图案', file='point.jpg')])
                (work / 'checks.json').write_text(json.dumps(checks), encoding='utf-8')
                return checks

            site.action.side_effect = api
            settled = Mock()
            with self.subTest(action=terminal), patch.dict('os.environ', {'DISPATCH_CODEX_PROJECT':str(self.root)}), \
                 patch.object(project_artist, 'produce', side_effect=produce) as artist:
                self.assertTrue(worker.run_job(site, job, self.root, on_settled=settled))
                artist.assert_called_once()
                work = artist.call_args.args[0]
                self.assertEqual(len(calls), 1)
                sent = calls[0]
                self.assertLessEqual(api_size(sent['checks']), 32_000)
                self.assertEqual(sent['checks']['generation']['total'], len(details))
                self.assertEqual(sent['checks']['generation']['paid'], 160)
                self.assertEqual(sent['checks']['generation']['reused'], 160)
                self.assertEqual(sent['checks']['reviewPoints'], [dict(text='核对图案', key='key')])
                self.assertEqual(sent['usage']['imageCostMicros'], 1_600_000)
                self.assertEqual(sent['usage']['inputTokens'], 500)
                local = json.loads((work / 'checks.json').read_bytes())
                self.assertGreater(api_size(local), 32_000)
                self.assertEqual(local['generation'], details)
                self.assertEqual(local['reviewPoints'], [dict(text='核对图案', file='point.jpg')])

    def test_checks_too_large_even_without_generation_fail_before_upload(self):
        site = Mock(origin=urlsplit('https://example.test'))
        site.action.return_value = {'success': True}
        job = {'jobId':'oversize', 'lease':'lease', 'order': {'deliveryHours':24, 'sourceImageUrl':'image',
               'id':'id', 'material':'test', 'title':'fixture', 'createdAt':'2026-12-27', 'hollow':False}}
        checks = {'generation': [], 'visualReview': '\U00020000' * 16_000}
        with patch.dict('os.environ', {'DISPATCH_CODEX_PROJECT':str(self.root)}), \
             patch.object(project_artist, 'produce', return_value=checks) as artist:
            self.assertFalse(worker.run_job(site, job, self.root))
        artist.assert_called_once()
        site.upload.assert_not_called()
        self.assertEqual(site.action.call_args.args[0], 'fail')
        self.assertIn('网站上限', site.action.call_args.kwargs['reason'])
        self.assertFalse(any(c.args[0] in ('flat', 'submit') for c in site.action.call_args_list))

    def test_unconfirmed_submission_does_not_settle_or_replay(self):
        for terminal in ('flat', 'submit'):
            site = Mock(origin=urlsplit('https://example.test'))
            site.upload.return_value = 'key'
            site.action.side_effect = lambda action, **_: ({'status':'review', 'success':action != terminal})
            job = {'jobId':terminal, 'lease':'lease', 'flatStage':'preview',
                   'order':{'deliveryHours':24, 'sourceImageUrl':'image', 'imageOnly':terminal == 'flat',
                            'id':'id', 'material':'test', 'title':'fixture', 'createdAt':'2026-12-27', 'hollow':False}}
            settled = Mock()
            with self.subTest(action=terminal), patch.dict('os.environ', {'DISPATCH_CODEX_PROJECT':str(self.root)}), \
                 patch.object(project_artist, 'produce', return_value={'flatPreview':terminal == 'flat'}) as artist:
                self.assertFalse(worker.run_job(site, job, self.root, on_settled=settled))
            artist.assert_called_once()
            settled.assert_not_called()
            report = json.loads((artist.call_args.args[0]/'artist-report.json').read_bytes())
            self.assertEqual(report['status'], 'receiptUnconfirmed')
            self.assertEqual([c.args[0] for c in site.action.call_args_list
                              if c.args[0] in ('flat', 'submit', 'fail')], [terminal])
