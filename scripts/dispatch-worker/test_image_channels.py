"""No network, local keychain access, or billable requests."""
import base64
import io
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import httpx
from PIL import Image

import artist_usage
import artwork
import image_channels as routes
import project_artist


class ImageReceiptTests(unittest.TestCase):
    def test_conflicting_or_unpriced_receipts_keep_tokens_without_reporting_usd(self):
        cases = (
            ({'cost_usd': 0.17, 'currency': 'CNY'}, {}),
            ({'cost_usd': 0.17, 'currency': 'USD', 'cost_currency': 'EUR'}, {}),
            ({'cost_usd': 0.17}, {'cost_usd': 0.20}),
            ({'cost_usd': 0.17}, {'total_cost_usd': 0.20}),
            ({'cost_usd': 0.17}, {'cost': 0.17, 'currency': 'CNY'}),
            ({'cost': 0.17}, {'currency': 'USD'}),
        )
        for usage, metadata in cases:
            with self.subTest(usage=usage, metadata=metadata):
                receipt = {}
                routes._usage_receipt(receipt, {'usage': {'input_tokens': 21, **usage},
                                               'usageMetadata': {'candidatesTokenCount': 34, **metadata}})
                self.assertEqual(receipt['usage']['input_tokens'], 21)
                self.assertEqual(receipt['usage']['candidatesTokenCount'], 34)
                self.assertIsNone(artist_usage._usd(receipt['usage']))

    def test_consistent_usd_amount_in_either_receipt_format(self):
        cases = (
            ({'cost_usd': 0.17}, {}, 170_000),
            ({}, {'total_cost': 0.17, 'currency': 'usd'}, 170_000),
            ({'cost_usd': 0.17}, {'total_cost': 0.17, 'cost_currency': 'USD'}, 170_000),
            ({'total_cost_usd': 0}, {}, 0),
        )
        for usage, metadata, micros in cases:
            with self.subTest(usage=usage, metadata=metadata):
                receipt = {}
                routes._usage_receipt(receipt, {'usage': usage, 'usageMetadata': metadata})
                self.assertEqual(artist_usage._usd(receipt['usage']), micros)


class WindowsPairTests(unittest.TestCase):
    def setUp(self):
        self.gpt = 'sk-' + 'a' * 16
        self.google = 'sk-' + '_B-' * 64
        self.pair = {'gpt': self.gpt, 'google': self.google}
        self.fetch = Mock(return_value=json.dumps(self.pair).encode())
        self.slots = {}
        self.cred = SimpleNamespace(CRED_TYPE_GENERIC=1, CRED_PERSIST_LOCAL_MACHINE=2, CRED_PERSIST_SESSION=1,
                                    CredRead=Mock(side_effect=self.read), CredWrite=Mock(side_effect=self.write),
                                    CredDelete=Mock(side_effect=lambda name, kind: self.slots.pop(name)))
        for mock in (patch.object(routes.sys, 'platform', 'win32'),
                     patch.dict(routes.sys.modules, win32cred=self.cred, pywintypes=SimpleNamespace(error=OSError))):
            mock.start()
            self.addCleanup(mock.stop)

    def read(self, name, kind):
        self.assertTrue(name in (routes.GPT, routes.GOOGLE) or name.startswith('Zaomeng.Trial.Check.'))
        if name not in self.slots:
            raise OSError(1168, 'missing')
        return {'CredentialBlob': self.slots[name]}

    def write(self, item, flags):
        probe = item['TargetName'].startswith('Zaomeng.Trial.Check.')
        self.assertEqual((flags, item['Type'], item['Persist']), (0, 1, 1 if probe else 2))
        self.assertNotIn(item['TargetName'], self.slots)
        if not isinstance(item['CredentialBlob'], str):
            raise TypeError("Objects of type 'bytes' can not be converted to Unicode.")
        self.slots[item['TargetName']] = item['CredentialBlob'].encode('utf-16-le')

    def test_native_type_error_is_redacted_and_not_retried(self):
        self.cred.CredWrite.side_effect = TypeError('private-detail')
        with self.assertRaisesRegex(artwork.Manual, '未保存') as caught:
            routes.import_pair(self.fetch)
        self.assertNotIn('private-detail', str(caught.exception))
        self.assertEqual(self.cred.CredWrite.call_count, 1)
        self.assertEqual(self.slots, {})

    def test_probe_checks_session_only_and_removes_its_own_entry(self):
        self.slots[routes.GPT] = self.gpt
        routes.check_windows_store()
        target = self.cred.CredWrite.call_args.args[0]['TargetName']
        self.assertTrue(target.startswith('Zaomeng.Trial.Check.'))
        self.cred.CredDelete.assert_called_once_with(target, 1)
        self.assertEqual(self.slots, {routes.GPT: self.gpt})

    def test_probe_cleanup_on_readback_failure_but_not_failed_write(self):
        self.cred.CredWrite.side_effect = TypeError('private-detail')
        with self.assertRaisesRegex(artwork.Manual, '自检'):
            routes.check_windows_store()
        self.cred.CredDelete.assert_not_called()
        self.cred.CredWrite.side_effect = self.write
        with patch.object(artwork, 'keychain', return_value='mismatch'), self.assertRaisesRegex(artwork.Manual, '自检'):
            routes.check_windows_store()
        self.cred.CredDelete.assert_called_once()
        self.assertFalse(self.slots)

    def test_stores_both_once_then_skips_request(self):
        with patch('builtins.print') as log:
            self.assertEqual(routes.import_pair(self.fetch), 0)
            self.assertEqual(routes.import_pair(self.fetch), 0)
            self.assertNotIn('sk-', str(log.call_args_list))
        self.fetch.assert_called_once_with()
        self.assertEqual(self.slots, {routes.GPT: self.gpt.encode('utf-16-le'),
                                      routes.GOOGLE: self.google.encode('utf-16-le')})

    def test_prechecks_both_after_confirmation_and_reuses_matching_slot(self):
        self.fetch.side_effect = lambda: self.slots.update({routes.GOOGLE: self.gpt}) or self.fetch.return_value
        with self.assertRaisesRegex(artwork.Manual, '未覆盖'):
            routes.import_pair(self.fetch)
        self.cred.CredWrite.assert_not_called()
        self.slots[routes.GOOGLE] = self.google
        self.fetch.side_effect = None
        self.assertEqual(routes.import_pair(self.fetch), 0)
        self.assertEqual(self.cred.CredWrite.call_count, 1)

    def test_unreadable_slot_is_not_an_empty_slot_and_write_must_round_trip(self):
        self.cred.CredRead.side_effect = OSError(5, 'private-detail')
        with self.assertRaises(artwork.Manual) as caught:
            routes.import_pair(self.fetch)
        self.assertNotIn('private-detail', str(caught.exception))
        self.fetch.assert_not_called()
        self.cred.CredWrite.assert_not_called()
        self.cred.CredRead.side_effect = self.read
        self.cred.CredWrite.side_effect = lambda item, flags: self.slots.update({item['TargetName']: self.google})
        with self.assertRaisesRegex(artwork.Manual, '校验'):
            routes.import_pair(self.fetch)
        self.assertEqual(self.cred.CredWrite.call_count, 1)

    def test_second_slot_changed_during_first_write_is_preserved(self):
        def change_during_write(item, flags):
            self.write(item, flags)
            self.slots[routes.GOOGLE] = 'existing'

        self.cred.CredWrite.side_effect = change_during_write
        with self.assertRaisesRegex(artwork.Manual, '未覆盖'):
            routes.import_pair(self.fetch)
        self.assertEqual(self.slots[routes.GOOGLE], 'existing')
        self.assertEqual(self.cred.CredWrite.call_count, 1)

    def test_second_write_failure_can_resume_using_the_first(self):
        def fail_second(item, flags):
            if item['TargetName'] == routes.GOOGLE:
                raise OSError(5, 'private-detail')
            self.write(item, flags)

        self.cred.CredWrite.side_effect = fail_second
        with self.assertRaises(artwork.Manual) as caught:
            routes.import_pair(self.fetch)
        self.assertNotRegex(str(caught.exception), 'sk-|private-detail')
        self.assertEqual(set(self.slots), {routes.GPT})
        self.cred.CredWrite.side_effect = self.write
        self.assertEqual(routes.import_pair(self.fetch), 0)
        self.assertEqual(self.cred.CredWrite.call_count, 3)

    def test_invalid_responses_are_rejected_before_any_write(self):
        bodies = [b'private-detail', b'[]', b'\xff', b'{"gpt":"private-detail",' + self.fetch.return_value[1:]]
        for values in ({'gpt': self.gpt}, dict(self.pair, extra='private-detail'), dict(self.pair, google=self.gpt),
                       *(dict(self.pair, gpt=value) for value in (3, self.gpt[:-1], self.google + 'a', self.gpt + '\n'))):
            bodies.append(json.dumps(values).encode())
        with patch('builtins.print') as log:
            for body in bodies:
                self.fetch.return_value = body
                with self.assertRaises(artwork.Manual) as caught:
                    routes.import_pair(self.fetch)
                self.assertNotRegex(str(caught.exception), 'sk-|private-detail')
            self.assertNotRegex(str(log.call_args_list), 'sk-|private-detail')
        self.cred.CredWrite.assert_not_called()


class TrialChannels(unittest.TestCase):
    def setUp(self):
        env = patch.dict(os.environ, DISPATCH_SITE_URL='http://127.0.0.1:5001',
                         DISPATCH_DEV_TRIAL='1', DISPATCH_IMAGE_CHANNELS='primary')
        env.start()
        self.addCleanup(env.stop)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.source = self.root / 'ref.png'
        Image.new('RGB', (32, 48), 'red').save(self.source)
        self.keychain = patch.object(artwork, 'keychain', side_effect={
            routes.GPT: 'test-gpt', routes.GOOGLE: 'test-google', routes.RH: 'test-rh'}.__getitem__)
        self.keys = self.keychain.start()
        self.addCleanup(self.keychain.stop)
        self.requests = []
        self.response = None
        self.google_catalog = None
        self.out = base64.b64encode(self.source.read_bytes()).decode('ascii')
        client = httpx.Client
        http = patch.object(httpx, 'Client', side_effect=lambda **kw: client(transport=httpx.MockTransport(self.handle), **kw))
        http.start()
        self.addCleanup(http.stop)
        routes.reset_models()
        self.addCleanup(routes.reset_models)

    def handle(self, request):
        self.assertEqual(request.url.host, 'yanzu.org')
        self.assertEqual(request.url.scheme, 'https')
        if request.url.query:
            self.assertEqual((request.method, request.url.path), ('GET', '/v1beta/models'))
            self.assertEqual(list(request.url.params), ['pageToken'])
        self.requests.append(request)
        if request.method == 'GET':
            if request.url.path == '/v1/models':
                self.assertEqual(request.headers['Authorization'], 'Bearer test-gpt')
                return httpx.Response(200, json={'data': [{'id': artwork.IMAGE_MODEL}]})
            self.assertEqual(request.url.path, '/v1beta/models')
            self.assertEqual(request.headers['x-goog-api-key'], 'test-google')
            if isinstance(self.google_catalog, Exception):
                raise self.google_catalog
            if isinstance(self.google_catalog, list):
                page = self.google_catalog.pop(0)
                if isinstance(page, Exception):
                    raise page
                return httpx.Response(200, json=page)
            if self.google_catalog is not None:
                return self.google_catalog
            return httpx.Response(200, json={'models': [{'name': 'models/gemini-nano-banana-3'}]})
        if isinstance(self.response, Exception):
            raise self.response
        return self.response

    def generate(self, model=artwork.IMAGE_MODEL, *, work=None, prompt='test', **options):
        return project_artist.generate_for_order(work or self.root, 1, 'same-order', [self.source],
                                                 prompt, '1024x1536', model, **options)

    def resident_edit(self, jobs, model=artwork.IMAGE_MODEL):
        jobs = jobs.resolve()
        work = jobs / '0123456789abcdef-order'
        work.mkdir(parents=True)
        (jobs / 'claim-review-0123456789abcdef.json').touch()
        with patch.object(routes.sys, 'platform', 'win32'), patch.dict(os.environ,
                DISPATCH_SITE_URL='http://127.0.0.1:5016', DISPATCH_RESIDENT_TEST='1',
                DISPATCH_CODEX_PROJECT=str(jobs.parent / 'project'), DISPATCH_WORK_DIR=str(jobs)):
            del os.environ['DISPATCH_DEV_TRIAL']
            return project_artist.generate_for_order(work, 1, 'one-order', [self.source],
                                                     'test', '1024x1536', model)

    def test_model_list_is_read_only_and_uses_separate_credentials(self):
        self.assertTrue(routes.check_models())
        self.assertEqual([req.method for req in self.requests], ['GET', 'GET'])
        self.assertNotIn(routes.RH, [call.args[0] for call in self.keys.call_args_list])

    def test_timeout_retries_only_current_catalog_page_and_keeps_alias_priority(self):
        self.google_catalog = [
            {'models': [{'name': 'models/nano-banana-3'}], 'nextPageToken': 'second'},
            httpx.ReadTimeout('temporary'),
            {'models': [{'name': 'models/gemini-nano-banana-3'}]},
        ]
        results = {}
        self.assertTrue(routes.check_models(results))
        self.assertEqual(results, {'gpt': 'ok', 'google': 'listed-only'})
        self.assertEqual(routes.route('nano-banana-3', 'single')[1], 'gemini-nano-banana-3')
        self.assertEqual([r.url.params.get('pageToken') for r in self.requests], [None, None, 'second', 'second'])
        self.assertTrue(all(r.method == 'GET' for r in self.requests))
        self.assertEqual(self.keys.call_count, 2)

    def test_timeout_retry_is_shared_by_all_pages_and_never_accepts_partial_catalog(self):
        self.google_catalog = [
            httpx.ConnectTimeout('temporary'),
            {'models': [{'name': 'models/nano-banana-3'}], 'nextPageToken': 'second'},
            httpx.ReadTimeout('temporary'),
        ]
        results = {}
        self.assertFalse(routes.check_models(results))
        self.assertEqual(results['google'], 'timeout')
        self.assertEqual([r.url.params.get('pageToken') for r in self.requests], [None, None, None, 'second'])
        self.assertFalse(routes._verified)

    def test_catalog_timeout_does_not_retry_without_a_full_request_budget(self):
        self.google_catalog = httpx.ReadTimeout('temporary')
        clock = SimpleNamespace(monotonic=Mock(side_effect=[0, 0, 31]))
        with patch.object(routes, 'time', clock):
            self.assertFalse(routes.check_models())
        self.assertEqual(len(self.requests), 2)
        self.assertFalse(routes._verified)

    def test_google_ignores_malformed_unrelated_entries_but_requires_exact_capability(self):
        catalog = {'models': [{'name': 'models/other', 'supportedGenerationMethods': None},
                              {'name': 'models/gemini-nano-banana-3', 'supportedGenerationMethods': ['generateContent']}]}
        gpt = {'data': [{'id': artwork.IMAGE_MODEL}]}
        results = {}
        with patch.object(routes, 'response_json', side_effect=[gpt, catalog]):
            self.assertTrue(routes.check_models(results))
        self.assertEqual(results, {'gpt': 'ok', 'google': 'ok'})
        for methods in ([], 'generateContent', ['embedContent']):
            catalog['models'][1]['supportedGenerationMethods'] = methods
            with patch.object(routes, 'response_json', side_effect=[gpt, catalog]):
                self.assertFalse(routes.check_models(results))
            self.assertEqual(results['google'], 'method-unsupported' if isinstance(methods, list) else 'methods-unknown')
            self.assertFalse(routes._verified)

    def test_google_null_or_omitted_capability_verifies_only_the_exact_catalog_name(self):
        for metadata in ({}, {'supportedGenerationMethods': None}):
            entry = dict(name='models/gemini-nano-banana-3', **metadata)
            self.google_catalog = [{'models': [entry]}]
            results = {}
            self.assertTrue(routes.check_models(results))
            self.assertEqual(results, {'gpt': 'ok', 'google': 'listed-only'})
            self.assertEqual(routes.route('nano-banana-3', 'single')[1], 'gemini-nano-banana-3')
            self.google_catalog = [{'models': [dict(entry, name='models/other-model')]}]
            self.assertFalse(routes.check_models(results))
            self.assertEqual(results['google'], 'missing-model')
            self.assertFalse(routes._verified)
        self.assertTrue(all(req.method == 'GET' for req in self.requests))

    def test_google_duplicate_missing_metadata_cannot_override_explicit_exclusion(self):
        entry = {'name': 'models/gemini-nano-banana-3'}
        self.google_catalog = [{'models': [entry], 'nextPageToken': 'next'},
                               {'models': [dict(entry, supportedGenerationMethods=['embedContent'])]}]
        results = {}
        self.assertFalse(routes.check_models(results))
        self.assertEqual(results['google'], 'method-unsupported')
        self.assertFalse(routes._verified)

    def test_paging_keeps_alias_priority_and_the_original_google_endpoint(self):
        token = 'a+b?foo=bar&x=4'
        self.google_catalog = [
            {'models': [{'name': 'models/nano-banana-3'}], 'nextPageToken': token},
            {'models': [{'name': 'models/gemini-nano-banana-3', 'supportedGenerationMethods': ['generateContent']}]},
        ]
        self.assertTrue(routes.check_models())
        self.assertEqual(routes.route('nano-banana-3', 'single')[1], 'gemini-nano-banana-3')
        self.assertEqual(self.requests[-1].url.params['pageToken'], token)
        self.assertNotIn('authorization', self.requests[-1].headers)
        self.assertEqual([r.method for r in self.requests], ['GET'] * 3)

    def test_incomplete_catalog_rejects_ambiguous_route_even_when_first_page_matched(self):
        for tokens in (['loop', 'loop'], [False], ['x'*2049], list('12345678')):
            self.google_catalog = [{'models': [{'name': 'models/nano-banana-3'}], 'nextPageToken': token}
                                   for token in tokens]
            results = {}
            self.assertFalse(routes.check_models(results))
            self.assertEqual(results['google'], 'catalog-incomplete')
            self.assertFalse(routes._verified)
        self.assertTrue(all(r.method == 'GET' for r in self.requests))

    def test_diagnostic_classification_never_returns_upstream_data(self):
        for code, response in [('html', httpx.Response(200, text='not-for-display', headers={'Content-Type':'text/html'})),
                               ('not-json', httpx.Response(200, text='not-for-display')),
                               ('bad-catalog', httpx.Response(200, json={'error':'not-for-display'})),
                               ('http-401', httpx.Response(401)), ('http-403', httpx.Response(403)),
                               ('timeout', httpx.ReadTimeout('not-for-display')),
                               ('connect', httpx.ConnectError('not-for-display')),
                               ('transport', httpx.ConnectError('CERTIFICATE_VERIFY_FAILED'))]:
            results = {}
            self.requests.clear()
            self.google_catalog = response
            with patch('builtins.print') as log:
                self.assertFalse(routes.check_models(results))
            self.assertEqual(results, {'gpt': 'ok', 'google': code})
            self.assertEqual(len(self.requests), 3 if code == 'timeout' else 2)
            self.assertNotIn('not-for-display', str(log.call_args_list))
            self.assertFalse(routes._verified)

    def test_gateway_cannot_use_tools_key(self):
        with self.assertRaises(artwork.Manual):
            routes.headers(routes.RH)
        self.keys.assert_not_called()

    def test_opaque_print_rejects_transparent_holes_even_on_standby(self):
        os.environ['DISPATCH_IMAGE_CHANNELS'] = 'rh-both'
        image = Image.new('RGBA', (32,48), 'red')
        image.putpixel((0,0), (0,0,0,0))
        with patch.object(artwork.Models, 'runninghub_gpt', return_value=image), self.assertRaisesRegex(artwork.Manual, '透明度'):
            self.generate(background='opaque')
        self.assertFalse(list(self.root.glob('paid-*.json')))

    def test_no_paid_calls_on_unverified_models_or_unknown_profiles(self):
        with self.assertRaises(artwork.Manual):
            self.generate()
        for name in ('bad', ''):
            os.environ['DISPATCH_IMAGE_CHANNELS'] = name
            with self.assertRaises(artwork.Manual):
                self.generate()
        self.assertFalse(self.requests)

    def test_never_enabled_on_live_site_or_outside_trial(self):
        for env in ({'DISPATCH_SITE_URL': 'https://zaomengai.icu'}, {'DISPATCH_DEV_TRIAL':'0'}):
            with patch.dict(os.environ, env), self.assertRaises(artwork.Manual):
                self.generate()
        self.assertFalse(self.requests)
        self.keys.assert_not_called()

    def test_gpt_edit_reuse_and_receipt_do_not_leak_response(self):
        self.assertTrue(routes.check_models())
        self.response = httpx.Response(200, json={'data':[{'b64_json':self.out}], 'extra':'test-gpt'})
        path, reused = self.generate()
        self.assertFalse(reused)
        self.assertEqual(self.generate(), (path, True))
        self.assertEqual(len(self.requests), 3)
        request = self.requests[-1]
        self.assertEqual(request.url.path, '/v1/images/edits')
        self.assertEqual(request.headers['authorization'], 'Bearer test-gpt')
        self.assertNotIn('x-goog-api-key', request.headers)
        self.assertIn(b'filename="input-0.png"', request.content)
        self.assertIn(b'name="response_format"\r\n\r\nb64_json\r\n', request.content)
        with Image.open(path) as im:
            self.assertEqual(im.size, (32,48))
        receipt, = self.root.glob('paid-*.json')
        self.assertNotIn('test-gpt', receipt.read_text())
        self.assertEqual(json.loads(receipt.read_text())['channel'], 'yanzu-gpt')

    def test_resident_distinguishes_requested_model_from_reported_model_and_version(self):
        self.assertTrue(routes.check_models())
        part = {'inlineData': {'data': self.out, 'mimeType': 'image/png'}}
        fixtures = [
            (artwork.IMAGE_MODEL, {'data':[{'b64_json':self.out}], 'model':'gpt-image-2.5-sunburst',
                                   'request_id':'body-gpt'}, {'returnedModel':'gpt-image-2.5-sunburst'}),
            ('nano-banana-3', {'candidates':[{'content':{'parts':[part]}}], 'modelVersion':'models/gemini-nano-banana-3-v2',
                               'responseId':'body-google'}, {'returnedModelVersion':'models/gemini-nano-banana-3-v2'}),
        ]
        for model, body, reported in fixtures:
            self.response = httpx.Response(200, json=body, headers={'x-oneapi-request-id':'gateway-id'})
            image, _ = self.resident_edit(self.root / model, model)
            path, = image.parent.glob('paid-*.json')
            record = json.loads(path.read_bytes())['provider']
            self.assertEqual(record['model'], routes._verified[model])
            self.assertEqual(record['requestedModel'], routes._verified[model])
            self.assertEqual(record['requestId'], 'gateway-id')
            self.assertEqual(record['bodyRequestId'], body.get('request_id') or body.get('responseId'))
            self.assertEqual({k:v for k,v in record.items() if k.startswith('returned')}, reported)

    def test_resident_rejected_or_malformed_http_response_keeps_only_safe_evidence(self):
        self.assertTrue(routes.check_models())
        for code in (200, 307, 400, 429, 502):
            with self.subTest(code=code):
                jobs = self.root / str(code)
                self.response = httpx.Response(code, content=b'<html>private-detail</html>', headers={
                    'x-oneapi-request-id':'sk-sensitive', 'x-request-id':f'gateway-{code}', 'x-other':'private-detail'})
                with self.assertRaisesRegex(artwork.Manual, '核对'):
                    self.resident_edit(jobs)
                pending, = jobs.glob('*/pending-*.txt')
                record = json.loads(pending.read_bytes())
                self.assertEqual(record['httpStatus'], code)
                self.assertEqual(record['requestId'], f'gateway-{code}')
                self.assertNotRegex(pending.read_text(), 'sk-|private-detail|returnedModel|b64_json')
                self.assertTrue(project_artist.windows_billing_pending(jobs))
                self.assertFalse(list(jobs.glob('*/paid-*.json')))
        self.assertEqual(sum(r.method == 'POST' for r in self.requests), 5)

    def test_resident_saves_header_receipt_before_reading_interrupted_body(self):
        self.assertTrue(routes.check_models())
        jobs = self.root / 'interrupted'
        observed = []
        class BrokenBody(httpx.SyncByteStream):
            def __iter__(self):
                path, = jobs.glob('*/pending-*.txt')
                observed.append(path.read_bytes())
                yield b'{'
                raise httpx.ReadTimeout('private-detail')
        self.response = httpx.Response(200, stream=BrokenBody(), headers={'x-request-id':'interrupted-id'})
        with self.assertRaisesRegex(artwork.Manual, '核对'):
            self.resident_edit(jobs)
        self.assertEqual(json.loads(observed[0])['requestId'], 'interrupted-id')
        self.assertTrue(project_artist.windows_billing_pending(jobs))

    def test_resident_invalid_image_retains_json_identity_without_secret_fields(self):
        self.assertTrue(routes.check_models())
        jobs = self.root / 'invalid'
        self.response = httpx.Response(200, json={'model':'sk-sensitive', 'modelVersion':'bad model info',
            'responseId':'body-request-id', 'data':[{'b64_json':'not-an-image'}], 'extra':'private-detail'})
        with self.assertRaisesRegex(artwork.Manual, '核对'):
            self.resident_edit(jobs)
        pending, = jobs.glob('*/pending-*.txt')
        record = json.loads(pending.read_bytes())
        self.assertEqual(record['requestId'], 'body-request-id')
        self.assertNotRegex(pending.read_text(), 'sk-|private-detail|returnedModel|b64_json')

    def test_resident_data_uri_or_wrapped_base64_saves_real_image_before_cleanup(self):
        self.assertTrue(routes.check_models())
        for index, (fmt, field, uri) in enumerate([('PNG','b64_json',False), ('JPEG','b64_json',True), ('WEBP','url',True)]):
            with self.subTest(fmt=fmt, field=field):
                stream = io.BytesIO()
                Image.new('RGB', (16,24), 'red').save(stream, fmt)
                encoded = base64.encodebytes(stream.getvalue()).decode('ascii').replace('\n', '\r\n')
                if uri:
                    encoded = f'data:image/{fmt.lower()};base64,' + encoded
                body = {'data':[{field:encoded}], 'usage':{'total_tokens':1752}}
                jobs = self.root / f'uri-{index}'
                self.response = httpx.Response(200, json=body)
                parse = routes.parse_image
                def verify_before_decode(*args, **kwargs):
                    raw, = jobs.glob('*/pending-*.response.json')
                    self.assertEqual(json.loads(raw.read_bytes()), body)
                    return parse(*args, **kwargs)
                with patch.object(routes, 'parse_image', side_effect=verify_before_decode):
                    path, reused = self.resident_edit(jobs)
                self.assertFalse(reused)
                with Image.open(path) as image:
                    self.assertEqual((image.format, image.size), ('PNG',(16,24)))
                paid, = jobs.glob('*/paid-*.json')
                self.assertEqual(json.loads(paid.read_bytes())['provider']['usage'], {'total_tokens':1752})
                self.assertNotIn(encoded[:30], paid.read_text())
                self.assertFalse(list(jobs.glob('*/pending-*')))

    def test_resident_retain_unusable_image_locally_with_non_sensitive_reason_and_no_download(self):
        self.assertTrue(routes.check_models())
        for index, (item, reason) in enumerate([
                ({'url':'https://example.invalid/private-detail'}, 'url-only'),
                ({'url':'file:///private-detail'}, 'url-only'),
                ({'b64_json':'data:image/svg+xml;base64,AAAA'}, 'unsupported-format'),
                ({'b64_json':'private-detail'}, 'invalid-base64'),
                ({'b64_json':base64.b64encode(b'not an image').decode()}, 'invalid-image'),
                ({'revised_prompt':'private-detail'}, 'missing-image')]):
            with self.subTest(reason=reason):
                jobs = self.root / f'bad-{index}'
                body = {'data':[item], 'usage':{'total_tokens':1752}, 'request_id':'safe-request'}
                self.response = httpx.Response(200,json=body)
                with self.assertRaises(artwork.Manual) as problem:
                    self.resident_edit(jobs)
                pending, = jobs.glob('*/pending-*.txt')
                raw, = jobs.glob('*/pending-*.response.json')
                self.assertEqual(json.loads(raw.read_bytes()), body)
                record = json.loads(pending.read_bytes())
                self.assertEqual(record['errorCode'], reason)
                self.assertEqual(record['requestId'], 'safe-request')
                self.assertNotRegex(str(problem.exception)+pending.read_text(), 'private-detail|https://|file:///|b64_json')
                self.assertTrue(project_artist.windows_billing_pending(jobs))
                self.assertFalse(list(jobs.glob('*/paid-*.json')))
        self.assertEqual([req.method for req in self.requests], ['GET','GET'] + ['POST'] * 6)

    def test_google_native_reference_and_real_alpha(self):
        self.assertTrue(routes.check_models())
        transparent = Image.new('RGBA', (18, 24))
        transparent.putpixel((2, 2), (0, 0, 0, 255))
        stream = io.BytesIO()
        transparent.save(stream, 'PNG')
        for data, bg in [(base64.b64encode(stream.getvalue()).decode(), 'transparent'), (self.out, 'auto')]:
            part = {'inlineData': {'data': data, 'mimeType': 'image/png'}}
            self.response = httpx.Response(200, json={'candidates':[{'content':{'parts':[{'thought':True, **part}, part]}}]})
            path, _ = self.generate('nano-banana-3', background=bg)
            request = self.requests[-1]
            self.assertEqual(request.url.path, '/v1beta/models/gemini-nano-banana-3:generateContent')
            self.assertEqual(request.headers['x-goog-api-key'], 'test-google')
            self.assertNotIn('authorization', request.headers)
            body = json.loads(request.content)
            self.assertIn('inlineData', body['contents'][0]['parts'][0])
            self.assertEqual(body['generationConfig']['imageConfig']['imageSize'], '2K')
            self.assertEqual(body['generationConfig']['imageConfig']['background'], bg.upper())
            with Image.open(path) as image:
                self.assertEqual(image.size, (18, 24) if bg == 'transparent' else (32,48))

    def test_opaque_response_does_not_pass_transparent_job(self):
        self.assertTrue(routes.check_models())
        part = {'inlineData': {'data': self.out, 'mimeType':'image/png'}}
        self.response = httpx.Response(200, json={'candidates':[{'content':{'parts':[part]}}]})
        with self.assertRaisesRegex(artwork.Manual, '透明'):
            self.generate('nano-banana-3', background='transparent')
        self.assertFalse(list(self.root.glob('paid-*.json')))

    def test_timeout_is_not_a_second_paid_request_even_with_standby(self):
        self.assertTrue(routes.check_models())
        self.response = httpx.ReadTimeout('test-gpt')
        with self.assertRaisesRegex(artwork.Manual, '核对') as error:
            self.generate()
        self.assertNotIn('test-gpt', str(error.exception))
        for mode in ('primary','rh-gpt'):
            os.environ['DISPATCH_IMAGE_CHANNELS'] = mode
            with self.assertRaisesRegex(artwork.Manual, '核对'):
                self.generate()
        self.assertEqual(len(self.requests), 3)

    def test_pending_payment_blocks_only_new_spending_across_attempts_and_models(self):
        self.assertTrue(routes.check_models())
        first = self.root / '0123456789abcdef-first'
        retry = self.root / '0123456789abcdef-retry'
        other = self.root / 'fedcba9876543210-other'
        for folder in (first, retry, other):
            folder.mkdir()
        self.response = httpx.Response(200, json={'data':[{'b64_json':self.out}]})
        image, reused = self.generate(work=first)
        self.assertFalse(reused)
        self.response = httpx.ReadTimeout('unconfirmed')
        with self.assertRaisesRegex(artwork.Manual, '核对'):
            self.generate(work=first, prompt='repair left')
        self.assertEqual(self.generate(work=retry), (image, True))
        for model, prompt in ((artwork.IMAGE_MODEL, 'repair right'), ('nano-banana-3', 'repair left')):
            with self.assertRaisesRegex(artwork.Manual, '核对'):
                self.generate(model, work=retry, prompt=prompt)
        self.assertEqual(sum(req.method == 'POST' for req in self.requests), 2)
        self.response = httpx.Response(200, json={'data':[{'b64_json':self.out}]})
        self.assertFalse(self.generate(work=other, prompt='repair right')[1])
        self.assertEqual(sum(req.method == 'POST' for req in self.requests), 3)

    def test_queried_task_receipt_in_later_attempt_allows_quality_redraw(self):
        self.assertTrue(routes.check_models())
        first = self.root / '0123456789abcdef-first'
        retry = self.root / '0123456789abcdef-retry'
        first.mkdir()
        retry.mkdir()

        def query_or_submit(refs, prompt, size, work, task):
            if work == first:
                task.write_text('accepted-task')
                raise artwork.Manual('query interrupted')
            self.assertEqual(task.parent, first)
            self.assertEqual(task.read_text(), 'accepted-task')
            return Image.new('RGB', (32,48), 'red')

        with patch.dict(os.environ, DISPATCH_IMAGE_CHANNELS='rh-gpt'), \
             patch.object(artwork.Models, 'runninghub_gpt', side_effect=query_or_submit) as submit:
            with self.assertRaisesRegex(artwork.Manual, 'interrupted'):
                self.generate(work=first)
            self.assertFalse(self.generate(work=retry)[1])
            self.assertTrue(self.generate(work=first)[1])
            self.assertEqual(submit.call_count, 2)
        self.response = httpx.Response(200, json={'data':[{'b64_json':self.out}]})
        self.assertFalse(self.generate(work=first, prompt='repair left')[1])
        self.assertEqual(sum(req.method == 'POST' for req in self.requests), 1)

    def test_standby_timeout_blocks_reposting_primary_and_standby(self):
        self.assertTrue(routes.check_models())
        for model in ('nano-banana-3', artwork.IMAGE_MODEL):
            work = self.root / model
            work.mkdir()
            os.environ['DISPATCH_IMAGE_CHANNELS'] = 'rh-both'
            with patch.object(httpx, 'Client') as connect:
                client = connect.return_value.__enter__.return_value
                upload = httpx.Response(200, json={'data':{'download_url':'https://example.org/image'}},
                                        request=httpx.Request('POST','https://www.runninghub.ai'))
                client.post.side_effect = [upload, httpx.ReadTimeout('timeout')]
                for name in ('rh-both','rh-both','primary'):
                    os.environ['DISPATCH_IMAGE_CHANNELS'] = name
                    with self.assertRaisesRegex(artwork.Manual, '核对'):
                        self.generate(model, work=work)
                    with self.assertRaisesRegex(artwork.Manual, '核对'):
                        self.generate(model, work=work, prompt='changed')
                self.assertEqual(client.post.call_count, 2)
        self.assertEqual(len(self.requests), 2)

    def test_reject_redirect_and_remote_download(self):
        self.assertTrue(routes.check_models())
        self.response = httpx.Response(307, headers={'Location':'https://example.org'})
        with self.assertRaises(artwork.Manual):
            self.generate()
        self.response = httpx.Response(200, json={'data':[{'url':'https://example.org'}]})
        other = self.root / 'other-order'
        other.mkdir()
        with self.assertRaises(artwork.Manual):
            self.generate('nano-banana-3', work=other)
        self.assertEqual(len(self.requests), 4)

    def test_explicit_standby_by_family(self):
        with patch.object(artwork.Models,'runninghub_gpt', return_value=Image.new('RGB',(12,12))) as gpt, \
             patch.object(artwork.Models,'nano_banana_3',return_value=[Image.new('RGB',(12,12))]) as google:
            os.environ['DISPATCH_IMAGE_CHANNELS'] = 'rh-gpt'
            self.generate()
            with self.assertRaises(artwork.Manual):
                self.generate('nano-banana-3')
            os.environ['DISPATCH_IMAGE_CHANNELS'] = 'rh-google'
            self.generate('nano-banana-3')
            self.assertEqual([gpt.call_count,google.call_count],[1,1])
            self.assertEqual({call.args[0] for call in self.keys.call_args_list},{routes.RH})
        self.assertFalse(self.requests)

    def test_mac_config_preserves_existing_runninghub_without_passing_keys_in_arguments(self):
        with patch.object(routes.sys, 'platform', 'darwin'), patch.object(routes.sys.stdin, 'isatty', return_value=True), \
             patch.object(routes, 'present', side_effect=[False, True, False, True, True]), \
             patch.object(routes.subprocess, 'run') as run:
            run.return_value.returncode = 0
            self.assertEqual(routes.configure_keys(), 0)
            calls = [call.args[0] for call in run.call_args_list]
            self.assertEqual([call[-2:] for call in calls], [[routes.GPT,'-w'], [routes.GOOGLE,'-w']])
            self.keys.assert_not_called()

    def test_windows_separate_slots_keep_existing_rh(self):
        cred = SimpleNamespace(CRED_TYPE_GENERIC=1, CRED_PERSIST_LOCAL_MACHINE=2, CredWrite=Mock())
        with patch.object(routes.sys, 'platform', 'win32'), patch.object(routes.sys.stdin, 'isatty', return_value=True), \
             patch.dict(routes.sys.modules, win32cred=cred, pywintypes=SimpleNamespace(error=OSError)), \
             patch.object(routes, 'present', side_effect=[False, False, True]), \
             patch.object(routes.getpass,'getpass', side_effect=['test-gpt','test-google']):
            self.assertEqual(routes.configure_keys(), 0)
            saved = [c.args[0] for c in cred.CredWrite.call_args_list]
            self.assertEqual([c['TargetName'] for c in saved], [routes.GPT,routes.GOOGLE])
            self.assertEqual([c['CredentialBlob'] for c in saved], ['test-gpt','test-google'])

    def test_missing_model_does_not_select_another_version(self):
        with patch.object(routes,'response_json',side_effect=[{'data':[{'id':'gpt-image-2.5-sunburst'}]},
                                                             {'models':[{'name':'models/gemini-3.1-flash-image'}]}]):
            self.assertFalse(routes.check_models())
        with self.assertRaises(artwork.Manual):
            self.generate()
        self.assertEqual(len(self.requests), 2)

    def test_sunburst_uses_gpt_credential_and_multipart(self):
        data = routes.edit_payload('gpt-image-2.5-sunburst', [Image.new('RGB',(9,16))],
                                   'test', '1024x1536', 'transparent', 'high')
        self.assertEqual(data[:2], (routes.GPT, '/v1/images/edits'))
        self.assertEqual(data[2]['data']['background'], 'transparent')
