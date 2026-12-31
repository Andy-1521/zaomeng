"""Offline checks using real PSD files and fixtures for Photoshop's reopened exports."""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from PIL import Image, ImageCms
from psd_tools.constants import Tag

import project_artist as artist


class TwoLayerTemplate(unittest.TestCase):
    def test_explicit_specs_and_units(self):
        order = dict(material='通用',singleReview=True,note='文字独立，宽8厘米高16厘米')
        self.assertIsNone(artist.delivery_spec({},order,(1344,2696)))
        for dims in (dict(cm=[8,16]),dict(mm=[80,160]),dict(size=[945,1890])):
            spec = dict(basis=order['note'],layers=['主体','文字'],**dims)
            output = artist.delivery_spec(dict(psdSpec=spec),order,(1344,2696))
            self.assertEqual(output,dict(size=[945,1890],ppi=300,basis=order['note'],layers=['主体','文字']))
            locked = dict(psdSpec=output,width=945,height=1890)
            self.assertEqual(artist.delivery_spec({},order,(1344,2696),locked),output)
            with self.assertRaises(artist.RevisionNeedsWork):
                artist.delivery_spec(dict(psdSpec=dict(spec,layers=['合并'])),order,(1344,2696),locked)

    def test_invalid_or_inapplicable_override_is_not_a_default_pair(self):
        order = dict(material='全屏图',singleReview=True,revision='加一层独立英文')
        for change in (dict(customTemplate=True),dict(imageOnly=True),dict(singleReview=False)):
            with self.assertRaises(artist.RevisionNeedsWork):
                artist.delivery_spec({'psdSpec':dict(basis='分层',layers=['主体','英文'])},order|change,(30,60))
        for bad in (dict(layers=['底色']),dict(layers=['重复','重复']),dict(layers=[]),dict(size=[100,True]),
                    dict(size=[50000,50000]),dict(ppi=0),dict(mm=[80,160],cm=[8,16]),dict(cm=[-1,15])):
            with self.assertRaises(artist.RevisionNeedsWork):
                artist.delivery_spec({'psdSpec':dict(basis='分层',**bad)},order,(30,60))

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


class BaseRepair(unittest.TestCase):
    def setUp(self):
        note = '底色改为#0aB9ff，其他不变。'
        self.req = dict(template='通用',finish='实底',pending=False,
                        changes=[dict(scope='artwork',field='底色',note=note)])
        self.brief = dict(material='通用',singleReview=True,flatStage='preview',hollow=False,
                          revisionMode='artwork',noPaidGeneration=True,revision=note,
                          roundRevisionNote=note,requirements=self.req)
        self.color = (10,185,255)

    def test_requires_one_unambiguous_current_change(self):
        self.assertEqual(artist.requested_edit(self.brief),dict(kind='base',name='底色',rgb=list(self.color)))
        for change in [dict(revision='追加要求'),dict(hollow=True),dict(revisionAnnotated=True),
                       dict(templateChanged=True),dict(noPaidGeneration=False),dict(revisionMode='layers'),
                       dict(requirements=dict(self.req,changes=self.req['changes']*2)),
                       dict(requirements=dict(self.req,pending=True))]:
            self.assertIsNone(artist.requested_edit(dict(self.brief,**change)))
        for note in ('底色改成蓝色','底色改成#FF0000，文字改成白色','底色改为#00000000','底色改为#123456或#456789'):
            req = dict(self.req,changes=[dict(scope='artwork',field='底色',note=note)])
            self.assertIsNone(artist.requested_edit(dict(self.brief,revision=note,roundRevisionNote=note,requirements=req)))

    def change(self,field,note):
        self.req['changes']=[dict(scope='artwork',field=field,note=note)]
        self.brief.update(revision=note,roundRevisionNote=note)
        return artist.requested_edit(self.brief)

    def test_exact_target_and_units(self):
        self.assertEqual(self.change('元素','全部元素向上移动60像素，其他不变。'),dict(kind='move',name='元素',dx=0,dy=-60))
        self.assertEqual(self.change('标题','图层「标题」以中心为准缩放到120%，其他不变。'),dict(kind='scale',name='标题',percent=120))
        self.assertEqual(self.change('装饰','隐藏图层「装饰」，其他不变。'),dict(kind='hide',name='装饰'))
        for note in ['隐藏全部元素。','隐藏图层「标题」，其他不变。','全部元素向上移动0像素，其他不变。','全部元素以中心为准缩放到100%，其他不变。']:
            self.assertIsNone(self.change('元素',note))

    def test_out_of_bounds_or_missing_name_never_edits_whole_layer(self):
        for field,note in [('元素','全部元素向上移动60像素，其他不变。'),('标题','隐藏图层「标题」，其他不变。')]:
            self.change(field,note)
            self.assertIsNone(self.repair())

    def test_only_named_layer_changes(self):
        def doc(left=4,size=8,hidden=False,duplicate=False):
            psd=artist.PSDImage.new('RGB',(32,32))
            for i,(name,im,x,y) in enumerate([('底色',Image.new('RGB',psd.size,'white'),0,0),
                    ('标题',Image.new('RGB',(size,size),'red'),left,left),
                    ('标题' if duplicate else '文字',Image.new('RGB',(4,4),'blue'),22,22)]):
                layer=psd.create_pixel_layer(im,name='Layer',left=x,top=y)
                layer.name=name
                layer.tagged_blocks.set_data(Tag.LAYER_ID,i+1)
                layer.visible=not (i==1 and hidden)
            return psd
        prior=doc()
        self.assertFalse(artist.simple_layers(doc(duplicate=True),False))
        self.assertTrue(artist.simple_layers(prior,False))
        for edit,result in [(dict(kind='move',dx=2,dy=2),doc(left=6)),(dict(kind='scale',percent=150),doc(left=2,size=12)),(dict(kind='hide'),doc(hidden=True))]:
            box=artist.layer_box(prior[1],edit)
            artist.verify_layer_edit(prior,result,edit,prior[1],box)
            with self.assertRaises(artist.Manual):
                artist.verify_layer_edit(prior,doc(),edit,prior[1],box)

    def repair(self, *, damaged=False, updated=False, busy=False):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        work = Path(folder.name)
        self.work = work
        prior,source = work/'old.psd',work/'old.png'
        art = Image.new('RGBA',(20,20))
        art.paste('red',(2,3,7,9))
        def save(path,rgb,layer):
            doc = artist.PSDImage.new('RGB',art.size)
            for i,(name,image) in enumerate([('底色',Image.new('RGBA',art.size,rgb)),('元素',layer)]):
                left,top,right,bottom = image.getbbox()
                node = doc.create_pixel_layer(image.crop((left,top,right,bottom)),left=left,top=top,name='Layer')
                node.name = name
                node.tagged_blocks.set_data(Tag.LAYER_ID,i+1)
            doc.save(path)
        save(prior,'white',art)
        Image.alpha_composite(Image.new('RGBA',art.size,'white'),art).save(source)
        original = prior.read_bytes()
        def export(path,spec,*args,**kwargs):
            nonlocal busy
            if busy:
                busy = False
                raise artist.PhotoshopBusy('busy')
            self.assertEqual((path/'prior.psd').read_bytes(),original)
            self.assertEqual(spec['replaceBaseRGB'],list(self.color))
            rendered = art.copy()
            if damaged:
                rendered.putpixel((2,3),(254,0,0,255))
            save(path/'draft.psd',self.color,rendered)
            rendered.save(path/'ink.png')
            effect = Image.alpha_composite(Image.new('RGBA',art.size,self.color),rendered)
            effect.info['dpi'] = (300,300)
            return rendered,effect,dict(photoshopReopened=True)
        icc = ImageCms.ImageCmsProfile(ImageCms.createProfile('sRGB')).tobytes()
        updates = Mock(side_effect=[None,('new',[]) if updated else None,None])
        with patch.object(artist,'plate_metadata',return_value=(art.size,8,'RGB',icc,300)), \
                patch.object(artist,'check_native_template'),patch.object(artist,'photoshop',side_effect=export):
            result = artist.edit_prior_psd(work,source,prior,dict(previousEffectUrl=source,previousPsdUrl=prior),
                                         self.brief,artist.requested_edit(self.brief),None,Mock(),updates,Mock(),lambda _: False)
        self.assertEqual(prior.read_bytes(),original)
        return result

    def test_busy_then_reuse_prior_pixels(self):
        checks = self.repair(busy=True)
        self.assertTrue(checks['reusedPsd'] and checks['twoLayerVerified'])
        self.assertEqual(checks['generation'],[])

    def test_one_changed_pixel_or_late_request_blocks_submission(self):
        for option in [dict(damaged=True),dict(updated=True)]:
            with self.assertRaisesRegex(artist.Manual,'像素|元素|要求已变化'):
                self.repair(**option)
            self.assertFalse((self.work/'checks.json').exists())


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

    def test_opaque_merge_requires_two_translucent_sources_and_exact_ink(self):
        source = artist.PSDImage.new('RGBA', self.effect.size)
        merged = self.effect.copy()
        pixel = (12, 37)
        self.ink.putpixel(pixel, (29,40,50,255))
        merged.putpixel(pixel, self.ink.getpixel(pixel))
        for alpha in (254,128):
            source.create_pixel_layer(Image.new('RGBA',(3,3),(30,40,50,alpha)),left=11,top=36,name='edge')
            if alpha == 254:
                with self.assertRaises(artist.Manual):
                    artist.merge_rounding(self.effect,merged,self.ink,False,source)
        self.assertEqual(artist.merge_rounding(self.effect,merged,self.ink,False,source),1)
        merged.putpixel(pixel,(31,40,50,255))
        with self.assertRaises(artist.Manual):
            artist.merge_rounding(self.effect,merged,self.ink,False,source)


class TwoLayerDelivery(unittest.TestCase):
    def test_only_exact_layer_reconstruction_allows_rounding_at_overlap(self):
        doc = artist.PSDImage.new('RGBA',(24,24))
        doc.create_pixel_layer(Image.new('RGBA',doc.size,'white'),name='background').visible=False
        doc.create_pixel_layer(Image.new('RGBA',doc.size,'red'),name='art')
        doc.create_pixel_layer(Image.new('RGBA',(10,10),(100,70,20,120)),name='frame')
        flat = artist.layer_art(doc)
        ref=self.work/'lock.png'
        flat.save(ref)
        for x,delta,alpha,expected in [(1,1,255,1),(1,2,255,1),(1,3,255,0),(1,1,254,0),(15,1,255,0)]:
            pixels=flat.copy()
            r,g,b,_=flat.getpixel((x,1))
            pixels.putpixel((x,1),(r-delta,g,b,alpha))
            self.assertEqual(artist.verified_layer_rounding(ref,pixels,doc),expected)
        flat.putpixel((1,1),(2,3,4,255))
        flat.save(ref)
        self.assertEqual(artist.verified_layer_rounding(ref,artist.layer_art(doc),doc),0)

    def test_named_layers_reject_merged_result_even_when_ink_matches(self):
        self.write_delivery(hollow=True)
        with self.assertRaisesRegex(artist.Manual,'独立图层'):
            artist.finish_two_layers(self.work,(self.ink,self.effect,{}),True,['主体','镜头框'])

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
