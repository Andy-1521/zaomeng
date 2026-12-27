"""Offline contract tests for the RunningHub GPT image editor."""
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import httpx
from PIL import Image

import artwork


API = 'https://www.runninghub.ai/openapi/v2'
EDIT = API + '/rhart-image-g-2.5-official-token/sunburst/edit'
IMAGE = 'https://storage.example/result.png'


class RunningHubGpt(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.task = self.root / 'rh-task-test.txt'
        self.ref = Image.new('RGBA', (90, 160), (12, 34, 56, 70))
        buffer = io.BytesIO()
        self.ref.save(buffer, 'PNG')
        self.png = buffer.getvalue()
        self.calls = []
        self.replies = []

        def handler(request):
            self.calls.append(request)
            reply = self.replies.pop(0)
            if isinstance(reply, Exception):
                raise reply
            if isinstance(reply, bytes):
                return httpx.Response(200, content=reply)
            if isinstance(reply, httpx.Response):
                return reply
            return httpx.Response(200, json=reply)

        client = httpx.Client
        for context in (patch.dict(os.environ, {'DISPATCH_DEV_TRIAL': '0'}),
                        patch('artwork.httpx.Client', side_effect=lambda **kw: client(transport=httpx.MockTransport(handler), **kw)),
                        patch('artwork.time.sleep')):
            context.start()
            self.addCleanup(context.stop)
        credential = patch('artwork.keychain', return_value='fixture-key')
        self.keychain = credential.start()
        self.addCleanup(credential.stop)

    def edit(self):
        return artwork.Models(runninghub_only=True).runninghub_gpt(
            [self.ref], 'restore print', '1530x2720', self.root, self.task)

    def upload(self):
        self.replies.append({'data': {'download_url': 'https://storage.example/input.png'}})

    def complete(self):
        self.replies.extend([{'status': 'SUCCESS', 'results': [{'url': IMAGE}]}, self.png])

    def test_high_quality_png_and_clean_download(self):
        self.upload()
        self.replies.extend([{'taskId': 'gpt-123'}, {'status': 'PROCESSING'}])
        self.complete()
        result = self.edit()
        self.keychain.assert_called_once_with('visual-design.runninghub.api')
        self.assertEqual((result.mode, result.size, result.getpixel((0, 0))), ('RGBA', self.ref.size, self.ref.getpixel((0, 0))))
        self.assertEqual(self.task.read_text(), 'gpt-123')
        self.assertEqual([str(r.url) for r in self.calls], [API + '/media/upload/binary', EDIT, API + '/query', API + '/query', IMAGE])
        self.assertEqual(json.loads(self.calls[1].content), {
            'imageUrls': ['https://storage.example/input.png'], 'prompt': 'restore print', 'aspectRatio': '9:16',
            'resolution': '2k', 'quality': 'high', 'outputFormat': 'PNG',
        })
        for request in self.calls[:-1]:
            self.assertEqual(request.headers['authorization'], 'Bearer fixture-key')
        self.assertNotIn('authorization', self.calls[-1].headers)
        self.assertEqual(self.calls[-1].method, 'GET')

    def test_query_timeout_resumes_without_upload_or_second_edit(self):
        self.upload()
        self.replies.extend([{'taskId': 'gpt-123'}, httpx.ReadTimeout('private upstream detail')])
        with self.assertRaises(artwork.Manual) as raised:
            self.edit()
        self.assertNotIn('private upstream detail', str(raised.exception))
        self.assertNotIsInstance(raised.exception, artwork.GenerationFailed)
        self.complete()
        self.edit()
        self.assertEqual([str(r.url) for r in self.calls[2:]], [API + '/query', API + '/query', IMAGE])
        self.assertEqual(json.loads(self.calls[3].content), {'taskId': 'gpt-123'})

    def test_poll_deadline_preserves_task_for_resume(self):
        self.task.write_text('pending')
        self.replies.append({'status': 'PROCESSING'})
        with patch('artwork.time') as clock:
            clock.monotonic.side_effect = [0, 1, 601]
            with self.assertRaisesRegex(artwork.Manual, '继续查询原任务'):
                self.edit()
        self.assertEqual(self.task.read_text(), 'pending')
        self.assertEqual([str(r.url) for r in self.calls], [API + '/query'])

    def test_failed_task_stays_identifiable_without_exposing_provider_reason(self):
        self.task.write_text('failed-task')
        self.replies.append({'status': 'FAILED', 'failedReason': 'private upstream detail'})
        with self.assertRaises(artwork.GenerationFailed) as raised:
            self.edit()
        self.assertNotIn('private upstream detail', str(raised.exception))
        self.assertEqual(self.task.read_text(), 'failed-task')

    def test_runninghub_only_cannot_read_the_other_provider_even_lazily(self):
        model = artwork.Models(runninghub_only=True)
        with self.assertRaises(artwork.Manual):
            _ = model.image_key
        self.keychain.assert_called_once_with('visual-design.runninghub.api')

    def test_uncertain_submission_does_not_submit_again(self):
        self.upload()
        self.replies.append(httpx.ReadTimeout('private upstream detail'))
        for _ in range(2):
            with self.assertRaises(artwork.Manual) as raised:
                self.edit()
            self.assertNotIsInstance(raised.exception, artwork.GenerationFailed)
            self.assertNotIn('private upstream detail', str(raised.exception))
        self.assertEqual(len(self.calls), 2)

    def test_task_id_wins_over_error_including_http_error(self):
        self.upload()
        self.replies.append(httpx.Response(503, json={'taskId': 'created', 'errorCode': '605', 'errorMessage': 'fixture-key'}))
        with self.assertRaises(artwork.Manual) as raised:
            self.edit()
        self.assertNotIsInstance(raised.exception, artwork.GenerationFailed)
        self.assertNotIn('fixture-key', str(raised.exception))
        self.assertEqual(self.task.read_text(), 'created')
        self.complete()
        self.edit()
        self.assertEqual(len(self.calls), 4)

    def test_definitive_rejection_is_sanitized(self):
        self.upload()
        self.replies.append({'taskId': '', 'errorCode': '605', 'errorMessage': 'fixture-key'})
        with self.assertRaises(artwork.GenerationFailed) as raised:
            self.edit()
        self.assertNotIn('fixture-key', str(raised.exception))
        self.assertFalse(self.task.exists())

    def test_invalid_result_never_reissues_paid_edit(self):
        self.task.write_text('existing')
        for reply in ([{'status': 'SUCCESS', 'results': []}],
                      [{'status': 'SUCCESS', 'results': [{'url': IMAGE}]}, b'private upstream detail']):
            self.replies.extend(reply)
            with self.assertRaises(artwork.Manual) as raised:
                self.edit()
            self.assertNotIn('private upstream detail', str(raised.exception))
            self.assertEqual(self.task.read_text(), 'existing')
        self.assertNotIn(EDIT, [str(r.url) for r in self.calls])

    def test_nano_pro_preserves_its_own_route_and_payload(self):
        self.upload()
        self.replies.append({'taskId': 'pro-123'})
        self.complete()
        artwork.Models().nano_pro([self.ref], 'restore print', '1200x1800', self.root, self.task)
        self.assertEqual(str(self.calls[1].url), API + '/rhart-image-n-pro-official/edit')
        self.assertEqual(json.loads(self.calls[1].content), {
            'imageUrls': ['https://storage.example/input.png'], 'prompt': 'restore print',
            'aspectRatio': '2:3', 'resolution': '2k',
        })
        self.assertEqual([c.args[0] for c in self.keychain.call_args_list],
                         ['visual-design.runninghub.api', 'visual-design.niuyoude.image-api'])
