import unittest

import numpy as np
from PIL import Image, ImageDraw

import print_tools as tools


class PrintTools(unittest.TestCase):
    def test_redraw_keeps_anchor_stroke_and_negative_space(self):
        paths = [('M5 5 L35 5 L35 35 L5 35 Z', '#ff83b4', '#140e20', 2),
                 ('M12 20 C15 16 25 16 28 20', None, '#140e20', 2)]
        result = tools.redraw((40,40), paths, scale=3)
        self.assertEqual(result.size,(120,120))
        self.assertEqual(result.getpixel((60,80)), (255,131,180,255))
        self.assertEqual(result.getpixel((60,51)), (20,14,32,255))
        self.assertEqual(result.getpixel((60,0))[3], 0)
        self.assertEqual(result.getpixel((60,13)), (20,14,32,255))
        with self.assertRaises(ValueError):
            tools.redraw((40,40), paths, scale=0)

    def test_extract_gradient_and_protected_light_detail(self):
        y, x = np.indices((60, 80))
        paper = np.stack((150+x, 150+y, 200+x//2), axis=-1).astype('uint8')
        photo = Image.fromarray(paper)
        draw = ImageDraw.Draw(photo)
        draw.ellipse((20, 10, 60, 50), fill='black')
        draw.rectangle((35, 25, 45, 35), fill=tuple(paper[30, 40]))
        protected = Image.new('L', photo.size)
        ImageDraw.Draw(protected).rectangle((36, 26, 39, 34), fill=255)
        layer = tools.extract(photo, samples=[(0,0,5,5),(75,0,80,5),(0,55,5,60)], keep=protected)
        self.assertEqual(layer.getbbox(), (20,10,61,51))
        self.assertEqual(layer.getpixel((37,30)), (*photo.getpixel((37,30)),255))
        self.assertEqual(layer.getpixel((42,30))[3], 0)
        self.assertEqual(photo.getpixel((0,0)), (150,150,200))

    def test_fractional_coverage_unmix_and_limits(self):
        src = Image.new('RGBA', (4,1), (150,150,150,255))
        src.putpixel((2,0), (0,0,0,0))
        keep = Image.new('L', src.size, 255); keep.putpixel((0,0),0)
        area = Image.new('L', src.size, 255); area.putpixel((3,0),0)
        got = tools.extract(src, paper=(200,200,200), low=0, high=100, area=area, keep=keep)
        self.assertEqual(list(got.getdata()), [(100,100,100,128),(150,150,150,255),(0,0,0,0),(0,0,0,0)])

    def test_local_repair_does_not_change_surroundings(self):
        photo = Image.new('RGB',(60,60),'white'); photo.putpixel((30,30),(0,0,0))
        mask = Image.new('L',photo.size); mask.putpixel((30,30),255)
        for result in (tools.repair(photo,mask), tools.repair(photo,mask,Image.new('RGB',photo.size,'red'))):
            self.assertGreater(result.getpixel((30,30))[0],240)
            arr = np.asarray(mask)==0
            np.testing.assert_array_equal(np.asarray(photo)[arr],np.asarray(result)[arr])
        self.assertEqual(photo.getpixel((30,30)),(0,0,0))

    def test_rectify_trace_and_enhance_preserve_geometry(self):
        photo = Image.new('RGB',(100,100),'white')
        ImageDraw.Draw(photo).rectangle((30,30,69,69),outline='black',width=6)
        rect = tools.rectify(photo, [(20,20),(80,20),(80,80),(20,80)], (60,60))
        layer = tools.extract(rect, paper=(255,255,255))
        self.assertEqual(layer.getbbox(),(10,10,50,50))
        self.assertEqual(tools.trace(layer.getchannel('A')).count('Z'),2)
        self.assertEqual(tools.enhance(layer).getchannel('A').tobytes(),layer.getchannel('A').tobytes())

    def test_bad_fit_empty_masks_and_invalid_parameters(self):
        im=Image.new('RGB',(20,20))
        for args in ({}, {'samples':[(1,1,3,3),(4,4,6,6),(7,7,9,9)]},
                     {'samples':[(-1,0,2,2)]}, {'paper':[255]*3,'high':1},
                     {'paper':[255]*3,'area':Image.new('L',(3,4))}):
            with self.subTest(args=args), self.assertRaises(ValueError):
                tools.extract(im, **args)
        with self.assertRaises(ValueError):
            tools.repair(im,Image.new('L',im.size,255))
