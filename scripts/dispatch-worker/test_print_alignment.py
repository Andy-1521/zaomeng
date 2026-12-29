import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

import numpy as np
from PIL import Image, ImageDraw

import print_alignment as align


class Alignment(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.quad = [[20, 10], [120, 10], [120, 210], [20, 210]]
        self.photo = Image.new('RGB', (150, 230), 'white')
        ImageDraw.Draw(self.photo).rectangle((40, 110, 59, 129), fill='black')
        self.photo.save(self.root / 'photo-0.png')
        self.art = Image.new('RGBA', (110, 230))
        ImageDraw.Draw(self.art).rectangle((35, 120, 54, 139), fill='black')
        self.art.save(self.root / 'flat.png')

    def test_offset_survives_normalization_and_matching_crop(self):
        plan = dict(quad=self.quad, box=[5, 20, 105, 220], crop=[10, 90, 60, 140],
                    points={'spot': [50, 120, 45, 130]})
        cfg = self.root / 'align.json'
        cfg.write_text(json.dumps(plan))
        align.run(cfg)
        at = self.root / 'align'
        data = json.loads((at/'offsets.json').read_bytes())
        self.assertEqual(data['spot']['dx_dy_px'], [10, 0])
        self.assertEqual(data['spot']['dx_dy_pct'], [10, 0])
        with Image.open(at/'rectified.png') as original:
            self.assertEqual(original.size, (100, 200))
            self.assertEqual(original.getpixel((22, 110)), (0, 0, 0))
        with Image.open(at/'on-photo.png') as back:
            self.assertEqual(back.getpixel((3, 3)), (255, 255, 255))
            self.assertLess(back.getpixel((65, 120))[0], 200)
        for name in ('board.jpg', 'edges.png', 'overlay.png', 'detail.png'):
            with Image.open(at/name) as im:
                im.verify()

    def test_oblique_round_trip(self):
        quad = [[30, 20], [85, 5], [120, 180], [15, 205]]
        m = align.mapping(quad, (100, 200))
        for a, b in zip(quad, [(0,0), (100,0), (100,200), (0,200)]):
            np.testing.assert_allclose(align.project(m, a), b, atol=1e-6)
            np.testing.assert_allclose(align.project(np.linalg.inv(m), b), a, atol=1e-6)

    def test_invalid_geometry_or_local_files_rejected(self):
        for override in (dict(quad=self.quad[::-1]), dict(quad=[[1, 1]]*4),
                         dict(box=[-1, 0, 110, 230]), dict(draft='../flat.png'),
                         dict(crop=[0, 0, 0, 50]), dict(quad=[[0, 0], [90, 0], [0, 60], [70, 90]])):
            with self.subTest(override), self.assertRaises(ValueError):
                cfg = self.root / 'align.json'
                cfg.write_text(json.dumps({'quad': self.quad, **override}))
                align.run(cfg)
