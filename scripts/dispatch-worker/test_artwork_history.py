import hashlib
import json
import os
import shutil
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
from urllib.parse import urlsplit
from uuid import uuid4

from PIL import Image, ImageDraw

import artwork_history as history
from project_files import _sync_archives


class HistoryTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.design = self.root/'new'/'design'
        self.design.mkdir(parents=True)
        self.photo = self.design.parent/'photo-0'
        self.job = dict(jobId=str(uuid4()), lease=str(uuid4()), flatStage='preview', attempt=1, order=dict(hollow=False))
        job = str(uuid4())
        self.old = self.root/(hashlib.sha256(job.encode()).hexdigest()[:16]+'-archived')
        self.old.mkdir()
        self.receipt = dict(jobId=job, deliveryVersion=1, effectKey='effect', psdKey='psd')
        self.site = Mock(origin=urlsplit('https://site.invalid'))
        self.site.action.return_value = dict(references=[self.receipt], deliveries=[self.receipt])
        self.store = self.site.history = history.ArtworkHistory()
        record = dict(job=job, site=self.site.origin.geturl(), project=str(self.root), hollow=False,
                      psdKey='psd', effectKey='effect', published=1, archived=True)
        (self.old/'project-archive.json').write_text(json.dumps(record))
        self.image = Image.new('RGB', (600,800), 'white')
        draw = ImageDraw.Draw(self.image)
        draw.ellipse((45,90,555,600), fill='darkred')
        draw.rectangle((150,200,340,500), fill='gold')
        draw.text((90,690), 'NAME', fill='black')
        self.image.save(self.old/'photo-0', 'PNG')
        self.image.save(self.old/'effect.png')
        self.image.save(self.photo, 'PNG')
        (self.old/'draft.psd').write_bytes(b'original')
        self.refresh()

    def refresh(self):
        _sync_archives(self.site, self.root, self.root)
        self.assertTrue(self.store.indexing.acquire(timeout=3))
        self.store.indexing.release()
        self.site.action.reset_mock()

    def lookup(self):
        lookup = self.store.start(self.site, self.job, [self.photo])
        self.assertIsNotNone(lookup)
        self.addCleanup(lookup.close)
        self.assertTrue(lookup.done.wait(3))
        return lookup.take(self.design)

    def test_reencoded_photo_offers_only_separate_copy(self):
        self.image.resize((450,600)).save(self.photo, 'JPEG', quality=88)
        self.assertTrue(self.lookup())
        self.site.action.assert_called_once_with('artworkReferences',jobId=self.job['jobId'],lease=self.job['lease'],
                                                 jobIds=[self.receipt['jobId']])
        folder = self.design/'similar'
        self.assertEqual({p.name for p in folder.iterdir()}, {'draft.psd','effect.png'})
        (folder/'draft.psd').write_bytes(b'edited')
        self.assertEqual((self.old/'draft.psd').read_bytes(), b'original')

    def test_changed_text_or_colour_blank_and_other_finish_never_call_site(self):
        other = self.image.copy()
        ImageDraw.Draw(other).text((130,690),'TEST',fill='black')
        for image in (other, self.image.convert('L'), Image.new('RGB',(600,800),'white')):
            image.save(self.photo,'PNG')
            self.assertFalse(self.lookup())
        self.image.save(self.photo,'PNG')
        self.job['order']['hollow'] = True
        self.assertFalse(self.lookup())
        self.site.action.assert_not_called()

    def test_skip_revisions_custom_templates_and_overload(self):
        for update in [dict(attempt=2),dict(flatStage='approved'),dict(noPaidGeneration=True),dict(revisionNote='x'),
                       dict(order=dict(hollow=False,customTemplate=True)),dict(previousEffectUrl='x')]:
            self.assertIsNone(self.store.start(self.site, {**self.job, **update}, [self.photo]))
        self.assertIsNone(self.store.start(self.site, self.job, [self.photo,self.photo]))
        with self.store.slots, self.store.slots:
            self.assertIsNone(self.store.start(self.site,self.job,[self.photo]))
        self.site.action.assert_not_called()

    def test_recheck_permission_version_assets_and_network(self):
        for rows in ([],[dict(self.receipt,deliveryVersion=2)],[dict(self.receipt,psdKey='other')]):
            self.site.action.return_value = dict(references=rows)
            self.assertFalse(self.lookup())
        self.site.action.side_effect = TimeoutError()
        self.assertFalse(self.lookup())
        self.assertFalse(list(self.design.iterdir()))

    def test_late_reply_cannot_publish_files(self):
        release = threading.Event()
        self.site.action.side_effect = lambda *a, **kw: release.wait(3) and dict(references=[self.receipt])
        lookup = self.store.start(self.site,self.job,[self.photo])
        self.assertTrue(lookup.hit.wait(3))
        self.assertFalse(lookup.take(self.design))
        release.set()
        self.assertTrue(lookup.done.wait(3))
        self.assertFalse(list(self.design.iterdir()))
        self.assertFalse(list(self.design.parent.glob('.reference-*')))

    def test_incremental_removal_and_changed_files(self):
        with patch.object(history, 'signature') as signature:
            self.refresh()
            signature.assert_not_called()
        (self.old/'draft.psd').write_bytes(b'changed after indexing')
        self.assertFalse(self.lookup())
        self.site.action.return_value = dict(deliveries=[])
        self.refresh()
        self.assertFalse(self.store.entries)

    def test_image_only_never_stages_psd(self):
        self.job['order']['imageOnly'] = True
        self.assertTrue(self.lookup())
        self.assertEqual([p.name for p in (self.design/'similar').iterdir()], ['effect.png'])

    def test_worker_passes_reference_but_submits_only_current_work(self):
        import worker
        self.job.update(singleReview=True, version=1)
        self.job['order'].update(id='new', title='new', deliveryHours=24, material='test',
                                 sourceImageUrl='photo', createdAt='2026-12-31')
        self.site.fetch.side_effect = lambda url, path, limit: shutil.copyfile(self.photo, path)
        self.site.action.side_effect = lambda name, **kw: (dict(references=[self.receipt]) if name=='artworkReferences'
                                                          else dict(success=True, status='review'))
        uploaded = {}
        def upload(kind, path, ownership):
            uploaded[kind] = path.read_bytes()
            return 'new-' + kind
        self.site.upload.side_effect = upload
        def produce(work, *args, history_lookup, **kw):
            folder = work/'design'
            folder.mkdir()
            self.assertTrue(history_lookup.done.wait(3))
            self.assertTrue(history_lookup.take(folder))
            self.assertEqual((folder/'similar/draft.psd').read_bytes(), b'original')
            for name in ('effect.png','comparison.jpg','draft.psd'):
                (work/name).write_bytes(b'new')
            return dict(photoshopReopened=True, singleReview=True, visualPassed=True,
                        flatSha256=hashlib.sha256(b'new').hexdigest())
        with patch.dict(os.environ, DISPATCH_CODEX_PROJECT=str(self.root)), patch('project_artist.produce',side_effect=produce):
            self.assertTrue(worker.run_job(self.site, self.job, self.root))
        self.assertEqual(uploaded, dict(effect=b'new',comparison=b'new',psd=b'new'))
        self.assertFalse(list(self.root.glob('*/design/similar')))
        self.assertEqual((self.old/'draft.psd').read_bytes(), b'original')
