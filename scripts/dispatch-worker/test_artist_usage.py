"""Offline checks for lease-scoped usage; no provider, Photoshop or website calls."""
import base64
import concurrent.futures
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
            job = {'jobId': action, 'lease': 'lease', 'order': {'deliveryHours': 24, 'sourceImageUrl': 'image',
                   'id': 'id', 'material': 'test', 'title': 'fixture', 'createdAt': '2026-12-27', 'hollow': False}}
            def produce(*args, **kwargs):
                artist_usage.record_turn(kwargs['session_file'], None, 'thread', tokens(5))
                args[6]()
                if action == 'fail':
                    raise worker.Manual('fixture')
                return {'flatPreview': action == 'flat'}
            with self.subTest(action=action), patch.dict('os.environ', {'DISPATCH_CODEX_PROJECT':str(self.root)}), \
                 patch.object(project_artist, 'produce', side_effect=produce):
                self.assertEqual(worker.run_job(site, job, self.root), action != 'fail')
                self.assertEqual(site.action.call_args.args[0], action)
                sent = site.action.call_args.kwargs['usage']
                self.assertEqual(sent['inputTokens'], 500)
                self.assertTrue(any(c.args[0] == 'renew' and c.kwargs.get('usage') == sent for c in site.action.call_args_list))
                self.assertNotIn('usage', site.action.call_args.kwargs.get('checks', {}))
                self.assertTrue(all('usage' not in c.args[2] for c in site.upload.call_args_list))
