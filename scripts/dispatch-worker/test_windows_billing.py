"""Windows project queue: ambiguous charges must survive restarts and changed prompts."""
import base64
import hashlib
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

import httpx
from PIL import Image

import artwork
import project_artist as artist


class WindowsBilling(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.jobs = Path(root.name)
        self.job = 'test-job'
        self.prefix = hashlib.sha256(self.job.encode()).hexdigest()[:16]
        self.marker = self.jobs / f'billing-review-{self.prefix}.json'
        self.photo = self.jobs / 'photo.png'
        Image.new('RGB', (16, 24), 'red').save(self.photo)
        self.gpt = {'data': [{'b64_json': base64.b64encode(self.photo.read_bytes()).decode()}]}
        self.calls, self.replies = [], []
        self.attempt = 0
        client = httpx.Client

        def respond(request):
            self.calls.append(request.url.path)
            if request.url.path.endswith('/edits') or request.url.path.endswith('/edit'):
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

    def generate(self, model=artwork.IMAGE_MODEL, prompt='private prompt'):
        self.attempt += 1
        work = self.jobs / f'{self.prefix}-{self.attempt:08d}'
        work.mkdir()
        return artist.generate_for_order(work, 1, 'same-order', [self.photo], prompt, '1024x1536', model)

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
