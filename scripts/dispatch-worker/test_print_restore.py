import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
from PIL import Image, ImageDraw

import print_restore as pr


class PrintRestoreTests(unittest.TestCase):
    def test_mask_protection_order_and_lazy_models(self):
        photo = Image.new('RGB', (60,40), 'blue')
        region = Image.new('L',photo.size)
        ImageDraw.Draw(region).rectangle((7,4,50,30),fill=255)
        protect = Image.new('L',photo.size)
        ImageDraw.Draw(protect).rectangle((10,10,20,18),fill=255)
        with patch.object(pr,'_tiles',return_value=np.full((160,240,3),255,'uint8')) as run:
            result = pr.restore(photo,'direct',zones=[('art',region),('art',region),
                                ('fidelity',Image.new('L',photo.size))],protect=protect,scale=1)
            self.assertEqual(run.call_count,1)
        self.assertEqual(result.getpixel((8,10)),(255,255,255))
        self.assertEqual(result.getpixel((10,12)),(0,0,255))
        self.assertEqual(result.getpixel((51,18)),(0,0,255))
        self.assertEqual(photo.getpixel((8,10)),(0,0,255))

    def test_hidden_matte_and_alpha(self):
        src = Image.new('RGBA',(17,9),(255,0,0,0))
        ImageDraw.Draw(src).rectangle((3,3,11,6),fill=(15,150,25,130))
        for mode in ('direct','sharp'):
            result = pr.restore(src, mode, scale=3)
            self.assertEqual(result.size,(51,27))
            self.assertEqual(result.getchannel('A').tobytes(),src.getchannel('A').resize(
                result.size,Image.Resampling.BILINEAR).tobytes())
            self.assertLess(np.asarray(result)[:,:,0].max(),18)
        self.assertIsNone(pr.restore(Image.new('RGBA',(1,1))).getbbox())

    def test_odd_size_tile_joins_and_hybrid(self):
        photo = np.random.default_rng(3).integers(0,256,(155,307,3),dtype='uint8')
        def nearest(pixels):
            return np.repeat(np.repeat(pixels,4,0),4,1)
        with patch.object(pr,'_network',return_value=nearest) as model:
            np.testing.assert_array_equal(pr._tiles(photo,'art'),nearest(photo))
            result = pr.restore(Image.fromarray(photo),'hybrid',scale=2)
            self.assertEqual(result.size,(614,310))
            self.assertEqual(model.call_count,3)

    def test_invalid_options_and_unverified_models(self):
        src = Image.new('RGB',(12,10))
        for opts in [{'mode':'unknown'},{'scale':0},{'scale':True},{'protect':src},
                     {'zones':[('art',Image.new('L',(1,2)))]}]:
            with self.assertRaises(ValueError):
                pr.restore(src,**opts)
        with self.assertRaises(ValueError):
            pr.restore(Image.new('RGB',(800,501)))
        with tempfile.TemporaryDirectory() as folder,patch.object(pr,'RUNTIME',Path(folder)):
            with self.assertRaises(RuntimeError):
                pr.restore(src)
            (Path(folder)/'art.param').write_bytes(b'incomplete')
            with self.assertRaises(RuntimeError):
                pr.restore(src,'art')
            self.assertEqual(pr.restore(src,'sharp').size,(48,40))
