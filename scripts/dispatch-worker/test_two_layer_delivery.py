"""Offline checks using real PSD files and fixtures for Photoshop's reopened exports."""
import tempfile
import unittest
from pathlib import Path

from PIL import Image

import project_artist as artist


class TwoLayerTemplate(unittest.TestCase):
    def test_only_standard_templates_use_two_layers(self):
        template = Path('standard.psd')
        for material in ('通用', '全屏图'):
            for hollow in (False, True):
                brief = dict(material=material, hollow=hollow)
                with self.subTest(**brief):
                    self.assertTrue(artist.two_layer_template(brief, template))
                    self.assertFalse(artist.two_layer_template(brief, None))
                    self.assertFalse(artist.two_layer_template(dict(brief, customTemplate=True), template))
                    self.assertFalse(artist.two_layer_template(dict(brief, imageOnly=True), template))
        self.assertFalse(artist.two_layer_template({'material': '透明壳'}, template))
        self.assertFalse(artist.two_layer_template({}, template))


class MergeRounding(unittest.TestCase):
    def setUp(self):
        self.effect = Image.new('RGBA', (100, 100), (30, 40, 50, 255))
        self.ink = Image.new('RGBA', self.effect.size)
        self.ink.putpixel((25, 25), (10, 20, 30, 128))

    def test_exact_match_and_fully_transparent_rgb_are_unchanged(self):
        for hollow in (True, False):
            self.assertEqual(artist.merge_rounding(self.effect, self.effect.copy(), self.ink, hollow), 0)
        changed = self.ink.copy()
        changed.putpixel((2, 2), (255, 0, 0, 0))
        self.assertEqual(artist.merge_rounding(self.ink, changed, self.ink, True), 0)

    def test_only_one_rgb_level_near_a_translucent_edge_on_solid_is_allowed(self):
        merged = self.effect.copy()
        merged.putpixel((26, 25), (29, 41, 49, 255))
        self.assertEqual(artist.merge_rounding(self.effect, merged, self.ink, False), 1)
        with self.assertRaises(artist.Manual):
            artist.merge_rounding(self.effect, merged, self.ink, True)
        merged.putpixel((25, 25), (31, 40, 50, 255))
        with self.assertRaises(artist.Manual):  # Two changes exceed 1/10,000 of this canvas.
            artist.merge_rounding(self.effect, merged, self.ink, False)

    def test_larger_rgb_error_alpha_change_non_edge_and_wrong_size_are_rejected(self):
        for position, color in [((25, 25), (30, 42, 50, 255)), ((25, 25), (30, 40, 50, 254)),
                                ((27, 25), (30, 40, 51, 255))]:
            merged = self.effect.copy()
            merged.putpixel(position, color)
            with self.subTest(position=position, color=color), self.assertRaises(artist.Manual):
                artist.merge_rounding(self.effect, merged, self.ink, False)
        with self.assertRaises(artist.Manual):
            artist.merge_rounding(self.effect, self.effect.crop((0, 0, 99, 100)), self.ink, False)

    def test_large_canvas_still_caps_rounding_at_500_pixels(self):
        effect = Image.new('RGBA', (2500, 2004), 'white')  # 1/10,000 would allow 501 pixels.
        ink = Image.new('RGBA', effect.size)
        ink.paste((255, 255, 255, 128), (0, 10, 501, 11))
        merged = effect.copy()
        merged.paste((254, 255, 255, 255), (0, 10, 500, 11))
        self.assertEqual(artist.merge_rounding(effect, merged, ink, False), 500)
        merged.putpixel((500, 10), (254, 255, 255, 255))
        with self.assertRaises(artist.Manual):
            artist.merge_rounding(effect, merged, ink, False)


class TwoLayerDelivery(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.work = Path(folder.name)
        self.original = self.work / 'draft.psd'
        self.delivery = self.work / 'two-layer.psd'
        self.base = Image.new('RGBA', (100, 100), 'white')
        self.ink = Image.new('RGBA', self.base.size)
        first, second = self.ink.copy(), self.ink.copy()
        first.paste('red', (10, 15, 40, 45))
        second.paste('blue', (60, 50, 85, 75))
        self.ink = Image.alpha_composite(first, second)
        self.effect = Image.alpha_composite(self.base, self.ink)
        doc = artist.PSDImage.new('RGBA', self.base.size)
        for name, image in [('Base', self.base), ('Left', first), ('Right', second)]:
            doc.create_pixel_layer(image, name=name)
        doc.save(self.original)
        self.ink.save(self.work / 'two-ink.png')
        self.effect.save(self.work / 'two-effect.png')
        for name in ('white.png', 'two-white.png'):
            self.ink.getchannel('A').save(self.work / name)

    def write_delivery(self, *, hollow=False, names=('底色', '元素'), base=None, art=None, hide_art=False):
        doc = artist.PSDImage.new('RGBA', self.base.size)
        for i, name in enumerate(names):
            image = (base or self.base) if i == 0 else (art or self.ink)
            layer = doc.create_pixel_layer(image, name='Layer')
            layer.name = name  # Write the Unicode layer name separately from PSD's MacRoman fallback.
            layer.visible = not (hollow if i == 0 else hide_art)
        doc.save(self.delivery)

    def finish(self, hollow=False, ink=None):
        checks = dict(photoshopReopened=True, layers=['Base', 'Left', 'Right'])
        return artist.finish_two_layers(self.work, (ink or self.ink, self.effect, checks), hollow)

    def assert_rejected(self, reason, **options):
        original = self.original.read_bytes()
        with self.assertRaisesRegex(artist.Manual, reason):
            self.finish(**options)
        self.assertEqual(self.original.read_bytes(), original)
        self.assertFalse((self.work / 'working-layers.psd').exists())

    def check_delivery(self, hollow):
        self.write_delivery(hollow=hollow)
        working = self.original.read_bytes()
        ink, effect, checks = self.finish(hollow)
        self.assertTrue(checks['twoLayerVerified'])
        self.assertEqual(checks['layers'], ['底色', '元素'])
        self.assertEqual(checks['mergeRoundingPixels'], 0)
        self.assertEqual(checks.get('whiteInkVerified', False), hollow)
        self.assertEqual((self.work / 'working-layers.psd').read_bytes(), working)
        self.assertFalse(self.delivery.exists())
        doc = artist.PSDImage.open(self.original)
        self.assertEqual([(layer.name, layer.visible) for layer in doc], [('底色', not hollow), ('元素', True)])
        for visible, expected in [(True, effect), (False, ink)]:
            doc[0].visible = visible
            composite = doc.composite(ignore_preview=True, force=True).convert('RGBA')
            self.assertIsNone(artist.visible_difference(expected, composite).getbbox(alpha_only=False))

    def test_solid_background_and_combined_elements(self):
        self.check_delivery(False)

    def test_hollow_defaults_to_hidden_background_and_preserves_white_mask(self):
        self.check_delivery(True)

    def test_bad_layer_order_count_visibility_or_coverage_keeps_working_file(self):
        for changes in (dict(names=('元素', '底色')), dict(names=('底色',)), dict(names=('底色', '元素', 'extra')),
                        dict(hide_art=True), dict(hollow=True), dict(base=self.ink), dict(art=Image.new('RGBA', self.base.size))):
            with self.subTest(changes=changes):
                self.write_delivery(**changes)
                self.assert_rejected('两个可编辑图层')
        self.write_delivery()
        self.assert_rejected('两个可编辑图层', hollow=True)

    def test_canvas_change_is_rejected(self):
        doc = artist.PSDImage.new('RGB', (99, 100))
        doc.create_pixel_layer(self.base.crop((0, 0, 99, 100)), name='Base')
        doc.save(self.delivery)
        self.assert_rejected('画布')

    def test_hidden_background_must_reveal_both_ink_and_transparency(self):
        self.write_delivery()
        for ink in (self.effect, Image.new('RGBA', self.base.size)):
            self.assert_rejected('关底后应露出透明区域', ink=ink)

    def test_visible_ink_and_its_alpha_must_match_even_for_one_level(self):
        self.write_delivery()
        for color in ((254, 0, 0, 255), (255, 0, 0, 254)):
            changed = self.ink.copy()
            changed.putpixel((10, 15), color)
            changed.save(self.work / 'two-ink.png')
            self.assert_rejected('关底后与原分件不一致')

    def test_changed_composite_is_rejected_before_file_replacement(self):
        self.write_delivery()
        changed = self.effect.copy()
        changed.putpixel((2, 2), (252, 255, 255, 255))
        changed.save(self.work / 'two-effect.png')
        self.assert_rejected('完整画面发生变化')

    def test_missing_or_changed_hollow_white_plate_is_rejected(self):
        self.write_delivery(hollow=True)
        path = self.work / 'two-white.png'
        changed = self.ink.getchannel('A')
        changed.putpixel((10, 15), 254)
        changed.save(path)
        self.assert_rejected('白墨', hollow=True)
        path.unlink()
        self.assert_rejected('白墨', hollow=True)
