"""Offline checks for Windows project upgrades and per-order continuity."""
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
from urllib.parse import urlsplit

from PIL import Image
import project_artist as artist
import worker


ORIGIN = 'https://192.168.31.220:5002'


class VersionedWorkflowTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.jobs = self.root / 'jobs'
        self.jobs.mkdir()
        self.photo = self.root / 'photo.png'
        Image.new('RGB', (12, 12), 'red').save(self.photo)

    def run_order(self, version, job_id='one', origin=ORIGIN, *, platform='win32', enabled='1',
                  project=None, module_folder='worker'):
        snapshot = self.root / version
        source = snapshot / module_folder
        source.mkdir(parents=True, exist_ok=True)
        project = project or snapshot / 'project'
        project.mkdir(parents=True, exist_ok=True)
        (project / 'AGENTS.md').write_bytes(b'same rules')
        site = Mock(origin=urlsplit(origin))
        site.fetch.return_value = self.photo
        site.action.return_value = {'success': True, 'status': 'review'}
        job = {'jobId':job_id, 'lease':'test', 'flatStage':'preview',
               'order':{'deliveryHours':24, 'sourceImageUrl':'source'}}
        env = {'DISPATCH_SITE_URL':origin, 'DISPATCH_DEV_TRIAL':enabled, 'DISPATCH_CODEX_PROJECT':str(project)}
        with patch.dict(os.environ, env, clear=True), patch.object(sys, 'platform', platform), \
             patch.object(artist, '__file__', str(source / 'project_artist.py')), \
             patch.object(worker, '__file__', str(source / 'worker.py')), \
             patch.object(artist, 'produce', return_value={'flatPreview':True}) as produce:
            self.assertTrue(worker.run_job(site, job, self.jobs))
            return (produce.call_args.kwargs['session_file'], artist.project_workflow(project)[0],
                    produce.call_args.args[0])

    def test_same_order_reuses_receipt_after_upgrading_and_rolling_back(self):
        with patch.object(artist.Models, '__init__', return_value=None), \
             patch.object(artist.Models, 'edit', return_value=Image.new('RGB', (12, 12))) as edit, \
             patch.dict(os.environ, {}, clear=True):
            for i, digest in enumerate(('a' * 64, 'b' * 64, 'a' * 64)):
                session, _, work = self.run_order('dev-' + digest)
                _, reused = artist.generate_for_order(work, 1, str(session.resolve()), [self.photo], 'test', '1024x1536')
                self.assertEqual(reused, i > 0)
            self.assertEqual(edit.call_count, 1)

    def test_full_version_tracks_more_than_markdown_but_sessions_isolate_site_and_order(self):
        first, second = 'a' * 64, 'b' * 64
        session, stamp, _ = self.run_order('dev-' + first)
        self.assertEqual(stamp, first)
        self.assertEqual(self.run_order('dev-' + second)[:2], (session, second))
        self.assertNotEqual(self.run_order('dev-' + first, job_id='two')[0], session)
        self.assertNotEqual(self.run_order('dev-' + first, origin='http://localhost:5001')[0], session)

    def test_other_projects_preserve_session_key_and_legacy_workflow(self):
        digest = hashlib.sha256(b'AGENTS.md\0' + hashlib.sha256(b'same rules').digest()).hexdigest()
        for options in ({'platform':'darwin'}, {'enabled':'0'}, {'origin':'https://example.test'},
                        {'project':self.root / 'other'}, {'module_folder':'different'},
                        {'version':'dev-' + 'f' * 63}, {'version':'dev-' + 'F' * 64}, {'version':'worker-v5'}):
            with self.subTest(options=options):
                args = {'version':'dev-' + 'b' * 64, **options}
                project = args.get('project', self.root / args['version'] / 'project')
                scope = [args.get('origin', ORIGIN), os.path.realpath(project), 'one']
                key = hashlib.sha256(json.dumps(scope).encode()).hexdigest()
                self.assertEqual(self.run_order(**args)[:2], (self.jobs / '.codex-sessions' / key, digest))
