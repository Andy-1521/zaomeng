"""Artwork review regressions; all model, Photoshop and site calls are mocked."""
import hashlib
import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
from urllib.parse import urlsplit

from PIL import Image, PngImagePlugin

import artwork
import flat_check
from artist_usage import LeaseUsage
import project_artist as artist
import project_files
import worker


def brief_updates(*replies):
    changes = iter(replies)
    return lambda: next(changes, None)


class FlatWorkflow(unittest.TestCase):
    def test_optional_detail_hints_do_not_modify_artwork(self):
        image = Image.new('RGBA',(240,120))
        box = [[0,0,0,20,20,0,0,60,60]]
        image.paste('white',(24,30,50,80))
        self.assertEqual(flat_check.detail_hints(image, []), [])
        image.paste('white',(70,30,100,87))
        original = image.tobytes()
        scale, edge = flat_check.detail_hints(image, box)
        self.assertIn('3.0倍',scale)
        self.assertIn('y=30、x=24至100',edge)
        self.assertEqual(image.tobytes(),original)
        self.assertEqual(flat_check.detail_hints(Image.new('RGBA',image.size,'white'),box),[scale])
        self.assertEqual(flat_check.detail_hints(image.transpose(Image.Transpose.FLIP_TOP_BOTTOM),[]),
                         [edge.replace('y=30','y=90')])

    def test_soft_mask_cut_across_strip_boundary(self):
        image = Image.new('RGBA',(320,380))
        for x in (80,140):
            image.paste((255,255,255,64),(x,256,x+32,257))
            image.paste((255,255,255,182),(x,257,x+32,258))
            image.paste('white',(x,258,x+32,380))
        self.assertIn('y=257、x=80至172',flat_check.detail_hints(image,[])[0])

    def setUp(self):
        catalog = patch.dict('image_channels._verified', {artwork.IMAGE_MODEL:artwork.IMAGE_MODEL,'nano-banana-3':'nano-banana-3'}, clear=True)
        catalog.start()
        self.addCleanup(catalog.stop)
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.photo = self.root / "photo.png"
        Image.new("RGBA", (48, 64), "red").save(self.photo)
        self.work = self.root / "0123456789abcdef-current"
        self.work.mkdir()
        space = patch.object(artist, 'check_plate_space')
        self.space = space.start()
        self.addCleanup(space.stop)
        idle = patch.object(artist, 'check_photoshop_idle')
        self.idle = idle.start()
        self.addCleanup(idle.stop)

    def flat_action(self):
        return {"action":"flat", "file":"flat.png", "passed":True, "summary":"逐区核对完成"}

    def inspected(self, action):
        return dict(action, inspection={'result':'pass','subject':'左上红色主体的朝向与实拍一致',
                    'detail':'右侧红色边线连续，底部没有白缝'})

    def produce(self, actions, stage="preview", updates=lambda: None, render=None, base=None, paint=None, template=None, brief=None, workflow=None, base_psd=None, reused=False, generation=None, **options):
        prompts = []
        self.images = []
        self.sessions = []
        pending = iter(actions)
        def invoke(cli, project, directory, prompt, *unused):
            prompts.append(prompt)
            image = unused[-1]
            self.images.append(image.read_bytes() if isinstance(image,Path) and image.suffix=='.jpg' else None)
            self.sessions.append(unused[-2])
            Image.open(self.photo).save(directory / "flat.png")
            if paint:
                paint(directory)
            action = next(pending)
            (directory / "action.json").write_bytes(action if isinstance(action, bytes) else json.dumps(action).encode())
        with patch.object(artist, "configuration", return_value=(self.root,"codex")), \
             patch.object(artist, "project_workflow", return_value=(workflow,0)), \
             patch.object(artist, "invoke", side_effect=invoke), \
             patch.object(artist, "render", side_effect=render) as renderer, \
             patch.object(artist, "generate_for_order", side_effect=generation, return_value=(self.photo,reused)) as generate:
            previous = {"flatReference":self.photo} if stage == "approved" else {}
            if base:
                previous['previousEffectUrl'] = base
            if base_psd:
                previous['previousPsdUrl'] = base_psd
            result = artist.produce(self.work, [self.photo], [], template, previous,
                                    {"flatStage":stage, **(brief or {})}, lambda: None, updates=updates, **options)
        return result, renderer, generate, prompts

    def test_flat_checks_record_workflow_and_use_the_local_python_without_trial_authorization(self):
        version = hashlib.sha256(b'workflow-v2').hexdigest()
        action = self.inspected(dict(self.flat_action(), observations=['左上红色边界形状与原照一致']))
        def inspect(directory):
            flat_check.prepare(directory, [[0,0,0,20,25,2,2,22,27]])
        with patch.dict('os.environ', {'DISPATCH_SITE_URL':'https://zaomengai.icu', 'DISPATCH_DEV_TRIAL':'1'}):
            checks, _, _, prompts = self.produce([action, action], workflow=version, paint=inspect)
        self.assertEqual(checks['workflowVersion'], version[:16])
        self.assertEqual(json.loads((self.work/'checks.json').read_bytes())['workflowVersion'], version[:16])
        self.assertIn(artist.python_command(self.work/'design'/'flat_check.py'), prompts[0])
        for prompt in prompts:
            self.assertIn(artist.python_command(), prompt)
            self.assertNotIn('开发端', prompt)
            self.assertNotIn('用户已明确授权', prompt)

    def test_development_origin_identifies_trial_without_bypassing_service(self):
        action = dict(self.flat_action(), passed=False, reviewPoints=[{'text':'需要确认右上角'}])
        with patch.dict('os.environ', {'DISPATCH_SITE_URL':'https://192.168.31.220:5002', 'DISPATCH_DEV_TRIAL':'1'}):
            _, _, _, prompts = self.produce([action, self.inspected(action)])
        self.assertIn('开发端', prompts[0])
        self.assertNotIn('用户已明确授权', prompts[0])
        self.assertIn('模型和 Photoshop 通过 action.json 调用', prompts[0])

    def test_revision_checks_each_region_and_ignores_hidden_pixels(self):
        old = Image.new('RGBA',(48,64),(0,0,0,0))
        new = Image.new('RGBA',old.size,(255,255,255,0))
        new.putpixel((8,10),(255,255,255,255))
        action = {'regions':[[4,5,10,15],[20,20,30,30]]}
        with self.assertRaisesRegex(artist.RevisionNeedsWork,'第 2 处'):
            artist.revision_proof(old,new,action)
        for boxes in ([], [[-1,1,4,5]], [[1,2,3]], [[0,0,48,64]]*9):
            with self.assertRaises(artist.RevisionNeedsWork):
                artist.revision_proof(old,new,{'regions':boxes})
        new.putpixel((21,21),(255,255,255,255))
        proof, subtle = artist.revision_proof(old,new,action)
        self.assertEqual(proof.size,(1200,640))
        self.assertEqual(subtle,['1','2'])
        self.assertIsNone(artist.changed_outside(old,new,action['regions']))
        new.putpixel((19,30),(0,0,0,255))
        self.assertEqual(artist.changed_outside(old,new,action['regions']),(19,30,20,31))

    def test_transparent_edge_dust_is_not_a_failed_multi_region_redraw(self):
        before = Image.new('RGBA', (48,64))
        for y, row in enumerate(((10,10,9,6,3,1),(9,9,7,4,1,0),(4,4,3,1,0,0))):
            for x, alpha in enumerate(row):
                before.putpixel((x,y), (55,23,90,alpha))
        edge, artwork = [0,0,6,3], [20,20,30,30]
        after = Image.new('RGBA',before.size)
        self.assertEqual(artist.revision_proof(before,after,dict(regions=[edge]))[1], ['1'])
        after.paste('white',artwork)
        proof, subtle = artist.revision_proof(before,after,dict(regions=[edge,artwork]))
        self.assertEqual(proof.size,(1200,640))
        self.assertEqual(subtle,[])
        self.assertEqual(artist.changed_outside(before,after,[artwork]),(0,0,3,2))
        self.assertEqual(artist.revision_proof(after,before,dict(regions=[artwork,edge]))[1], ['2'])
        before.putpixel((0,0),(255,255,255,255))
        self.assertEqual(artist.revision_proof(before,after,dict(regions=[edge,artwork]))[1], ['1'])

    def test_production_many_edge_repairs_keep_all_regions_and_bound_the_proof(self):
        before = Image.new('RGBA',(80,64),'red')
        after = before.copy()
        regions = [[x,y,x+3,y+3] for x in range(0,80,10) for y in range(0,64,16)]
        for box in regions:
            after.paste('white',box)
        proof, subtle = artist.revision_proof(before,after,dict(regions=regions))
        self.assertEqual(proof.size,(1200,2560))
        self.assertEqual(subtle,[])
        self.assertIsNone(artist.changed_outside(before,after,regions))
        self.assertEqual(artist.changed_outside(before,after,regions[:-1]),tuple(regions[-1]))
        with self.assertRaises(artist.RevisionNeedsWork):
            artist.revision_proof(before,after,dict(regions=regions+[regions[0]]))

    def test_production_scattered_outside_edits_report_locations_without_accepting_them(self):
        before = Image.new('RGBA',(101,151),'red')
        after = before.copy()
        after.putpixel((0,0),(0,0,0,255))
        after.putpixel((100,150),(255,0,0,0))
        after.putpixel((32,34),(255,7,0,255))
        after.putpixel((46,75),(0,0,0,255))
        regions = [[44,74,48,78]]
        locations = []
        self.assertEqual(artist.changed_outside(before,after,regions,locations),(0,0,101,151))
        self.assertEqual(locations,[[0,0,1,1],[100,150,101,151]])
        self.assertEqual(regions,[[44,74,48,78]])

    def test_production_plate_detail_exposes_covered_groups_without_editing_flat_evidence(self):
        doc = artist.PSDImage.new('RGB',(48,64))
        for title,color in [('手机壳','red'),('上支架','blue'),('下支架','green')]:
            layer = doc.create_pixel_layer(Image.new('RGB',doc.size,color),name='art')
            doc.create_group([layer],name='plate').name = title
            layer.visible = True
        doc.save(self.work/'draft.psd')
        checks = dict(layers=[g.name for g in doc])
        sheet = artist.plate_detail(self.work,checks,None,None)
        self.assertEqual([sheet.getpixel((x,356)) for x in (200,600,1000)],[(255,0,0),(0,0,255),(0,128,0)])
        original = self.work/'comparison.jpg'
        Image.new('RGB',(300,120),'white').save(original)
        prior = original.read_bytes()
        self.assertTrue(artist.save_plate_comparison(self.work,sheet))
        self.assertEqual(original.read_bytes(),prior)
        with Image.open(self.work/'plate-comparison.jpg') as full:
            self.assertGreater(full.height,sheet.height)
        layer.opacity = 100
        doc.save(self.work/'draft.psd')
        self.assertIsNone(artist.plate_detail(self.work,checks,None,None))

    def test_production_cmyk_proof_requires_exact_rgb_placement_and_independent_export(self):
        ref = Image.new('RGBA',(48,64))
        ref.paste('red',(10,12,20,22))
        ref.save(self.photo)
        layer = dict(path=str(self.photo),x=10,y=12)
        groups = [dict(layers=[layer])]
        self.assertEqual(artist.cmyk_control(self.work,self.photo,groups,ref.size)['y'],12)
        layer['x'] += 1
        self.assertIsNone(artist.cmyk_control(self.work,self.photo,groups,ref.size))
        control = ref.copy()
        control.paste((202,34,22,255),(10,12,20,22))
        control.save(self.work/'control-proof.png')
        checks = {'cmykProofVerified':True}
        artist.verify_plate(self.photo,control,checks,self.work,True)
        sheet = artist.plate_detail(self.work,checks,self.photo,control)
        self.assertNotEqual(sheet.getpixel((290,340)),sheet.getpixel((890,340)))
        with self.assertRaises(artist.Manual):
            artist.verify_plate(self.photo,control,{},self.work,True)
        control.putpixel((12,14),(202,34,23,255))
        with self.assertRaises(artist.Manual):
            artist.verify_plate(self.photo,control,checks,self.work,True)

    def test_first_draft_requires_visual_turn_with_current_artwork(self):
        def inspect(directory):
            self.assertTrue((directory/'flat_check.py').is_file())
            flat_check.prepare(directory,[[0,0,0,20,25,2,2,22,27]])
        action=self.flat_action() | {'observations':['左上红色边界形状与原照一致']}
        checks,renderer,generate,prompts=self.produce([action,self.inspected(action)],paint=inspect)
        self.assertTrue(checks['visualPassed'])
        self.assertIn('左上红色边界',checks['visualReview'])
        self.assertEqual(len(prompts),2)
        self.assertIsNone(self.images[0])
        self.assertTrue(self.images[1])
        self.assertIn('先找反例',prompts[1])
        self.assertTrue((self.work/'flat-check.jpg').exists())
        generate.assert_not_called()
        renderer.assert_not_called()
        d=self.work/'design'
        receipt=json.loads((d/'flat-check.json').read_text())
        inputs=receipt['order'],receipt['photos']
        for filename in ('order.json','photo-0.png','flat.png','flat-check.jpg'):
            original=(d/filename).read_bytes()
            (d/filename).write_bytes(original+b'changed')
            self.assertIsNone(artist.initial_review(d,d/'flat.png',action,self.work,inputs))
            (d/filename).write_bytes(original)
        Image.new('RGBA',(48,64),'yellow').save(d/'photo-0.png')
        inspect_again=flat_check.prepare(d,receipt['regions'])
        self.assertTrue(inspect_again.is_file())
        self.assertIsNone(artist.initial_review(d,d/'flat.png',action,self.work,inputs))
        with self.assertRaises(ValueError):
            flat_check.prepare(d,[[0,0,0,20,25,2,2,49,27]])

    def test_first_draft_without_evidence_needs_attention_without_extra_generation(self):
        checks,_,generate,prompts=self.produce([self.flat_action(),self.inspected(self.flat_action())])
        self.assertFalse(checks['visualPassed'])
        self.assertEqual(checks['reviewPoints'][0]['text'],'首稿缺少有效的局部对照，请对照原照核对成稿细节。')
        self.assertIn('flat_check.py',prompts[1])
        self.assertNotIn('flat_check.py',checks['visualReview'])
        self.assertEqual(len(prompts),2)
        self.assertTrue(self.images[1])
        generate.assert_not_called()

    def test_identical_first_draft_keeps_only_verified_observations_on_reinspection(self):
        def paint(directory):
            if len(self.images)==1:
                flat_check.prepare(directory,[[0,0,0,20,25,2,2,22,27]])
        first = dict(self.flat_action(),observations=['两道红色弧线末端分开，没有粘连'])
        checks,_,generate,prompts = self.produce([first,self.inspected(self.flat_action())],paint=paint)
        self.assertTrue(checks['visualPassed'])
        self.assertIn('两道红色弧线',checks['visualReview'])
        self.assertIn('右侧红色边线',checks['visualReview'])
        with Image.open(self.work/'comparison.jpg') as joined:
            self.assertGreater(joined.height,1200)
        self.assertEqual(len(prompts),2)
        generate.assert_not_called()

    def test_first_draft_observations_cannot_override_explicit_errors_or_new_files(self):
        for change in ('blank','short','different-region','resaved','changed-photo','changed-board','changed-brief'):
            with self.subTest(change=change):
                self.work = self.root/change
                self.work.mkdir()
                first = dict(self.flat_action(),observations=['两道红色弧线末端分开，没有粘连'])
                last = self.inspected(dict(self.flat_action(),summary='交稿前复审通过'))
                if change in ('blank','short'):
                    last['observations'] = [] if change=='blank' else ['通过']
                def paint(directory):
                    box = [0,0,0,20,25,2,2,22,27]
                    if len(self.images)==1:
                        flat_check.prepare(directory,[box])
                    elif change=='different-region':
                        box[1] = 2
                        flat_check.prepare(directory,[box])
                    elif change=='resaved':
                        info = PngImagePlugin.PngInfo()
                        info.add_text('revision','new')
                        Image.open(self.photo).save(directory/'flat.png',pnginfo=info)
                        flat_check.prepare(directory,[box])
                    elif change=='changed-photo':
                        Image.new('RGBA',(48,64),'blue').save(directory/'photo-0.png')
                    elif change=='changed-board':
                        (directory/'flat-check.jpg').write_bytes(b'corrupt')
                actions = [first,last]
                updates = brief_updates()
                if change=='changed-brief':
                    actions.insert(1,last)
                    last['inspection']['buyer']=['右下角两个小字已去掉']
                    updates = brief_updates(None,None,('去掉小字',[]))
                checks,_,generate,prompts = self.produce(actions,paint=paint,updates=updates)
                self.assertFalse(checks['visualPassed'])
                self.assertTrue(checks['requiresVisualAttention'])
                self.assertNotIn('两道红色弧线',checks['visualReview'])
                self.assertTrue(checks['visualReview'].startswith('首稿缺少有效的局部对照'))
                self.assertNotIn('flat_check.py',checks['reviewPoints'][0]['text'])
                self.assertEqual(len(prompts),len(actions))
                generate.assert_not_called()

    def test_first_draft_never_reuses_the_previous_pass_or_notes_after_generation(self):
        first = self.inspected(dict(self.flat_action(),observations=['两道红色弧线末端分开，没有粘连']))
        def paint(directory):
            flat_check.prepare(directory,[[0,0,0,20,25,2,2,22,27]])
        checks,_,_,_ = self.produce([first,self.flat_action()],paint=paint)
        self.assertFalse(checks['visualPassed'])
        self.assertIn('目审未完成',checks['reviewPoints'][0]['text'])
        self.work = self.root/'regenerated'
        self.work.mkdir()
        request = dict(action='generate',references=['photo-0.png'],size=[48,64],prompt='补缺角')
        last = self.inspected(self.flat_action())
        checks,_,generate,_ = self.produce([first,request,last,last],paint=paint)
        self.assertFalse(checks['visualPassed'])
        self.assertNotIn('两道红色弧线',checks['visualReview'])
        generate.assert_called_once()

    def test_first_draft_missing_proof_keeps_all_eight_questions_and_image_indexes(self):
        def paint(directory):
            Image.open(self.photo).save(directory/'question.png')
        questions = [dict(text=f'核实第{i+1}处小字',file='question.png') for i in range(8)]
        last = self.inspected(dict(self.flat_action(),passed=False,reviewPoints=questions))
        checks,_,_,_ = self.produce([self.flat_action(),last],paint=paint)
        self.assertFalse(checks['visualPassed'])
        self.assertIn(artist.MISSING_LOCAL_PROOF,checks['visualReview'])
        self.assertEqual([p['text'] for p in checks['reviewPoints']],[p['text'] for p in questions])
        self.assertEqual([p['file'] for p in checks['reviewPoints']],[f'review-point-{i}.png' for i in range(8)])

    def test_changed_candidate_gets_fresh_image_even_if_it_claims_pass(self):
        def paint(directory):
            if len(self.images)>1:
                Image.new('RGBA',(48,64),'blue').save(directory/'flat.png')
            flat_check.prepare(directory,[[0,0,0,20,25,2,2,22,27]])
        action=self.inspected(dict(self.flat_action(),observations=['左上红色边界形状与原照一致']))
        checks,_,generate,prompts=self.produce([action,action,action],paint=paint)
        self.assertEqual(len(prompts),3)
        self.assertNotEqual(self.images[1],self.images[2])
        self.assertTrue(checks['visualPassed'])
        generate.assert_not_called()

    def test_review_can_generate_for_a_repair_and_rechecks_the_result(self):
        def paint(directory):
            if (directory/'generated-3.png').exists():
                Image.new('RGBA',(48,64),'blue').save(directory/'flat.png')
            flat_check.prepare(directory,[[0,0,0,20,25,2,2,22,27]])
        action=self.inspected(dict(self.flat_action(),observations=['左上红色边界形状与原照一致']))
        request=dict(action='generate',references=['photo-0.png'],size=[48,64],prompt='按原照修复缺失的花纹')
        checks,renderer,generate,prompts=self.produce([action,request,request,action,action],paint=paint)
        self.assertEqual(generate.call_count,2)
        self.assertIn('按需付费',prompts[1])
        self.assertIn('generated-3.png',prompts[3])
        self.assertIsNone(self.images[2])
        self.assertNotEqual(self.images[1],self.images[4])
        self.assertTrue(self.images[4])
        self.assertTrue(checks['visualPassed'])
        self.assertEqual(len(checks['generation']),2)
        renderer.assert_not_called()

    def test_repair_stays_internal_and_cannot_generate_layers_in_preview(self):
        action=self.flat_action()
        fix=dict(action,inspection={'result':'repair','detail':'左上方红色弧线中间有一条白缝'})
        uncertain=dict(action,passed=False,reviewPoints=[{'text':'右侧字尾遮挡缺少依据'}])
        checks,_,generate,prompts=self.produce([action,fix,{'action':'generate','mode':'layers'},uncertain])
        self.assertIn('红色弧线',prompts[2])
        self.assertFalse(checks['visualPassed'])
        self.assertEqual(checks['reviewPoints'],[*uncertain['reviewPoints'],{'text':artist.MISSING_LOCAL_PROOF}])
        generate.assert_not_called()

    def test_generation_during_review_reattaches_even_an_unmodified_candidate(self):
        def paint(directory):
            flat_check.prepare(directory,[[0,0,0,20,25,2,2,22,27]])
        action=self.inspected(dict(self.flat_action(),observations=['左上红色边界形状与原照一致']))
        request=dict(action='generate',references=['photo-0.png'],size=[48,64],prompt='补缺角')
        checks,_,generate,prompts=self.produce([action,request,action,action],paint=paint)
        self.assertTrue(self.images[3])
        self.assertEqual(len(prompts),4)
        generate.assert_called_once()
        self.assertTrue(checks['visualPassed'])

    def test_review_can_fall_back_to_local_work_after_provider_rejection(self):
        action=self.flat_action()
        request=dict(action='generate',references=['photo-0.png'],size=[48,64],prompt='修复遮挡笔画')
        pending=dict(action,passed=False,reviewPoints=[{'text':'字尾遮挡，按相邻笔画推补待核'}])
        with patch.object(artist, 'Models') as model, patch.object(artist, 'configuration',return_value=(self.root,'codex')):
            model.return_value.nano_banana_3.side_effect=artist.GenerationFailed('服务拒绝创建任务')
            actions=iter([action,request,pending])
            def invoke(cli,project,directory,prompt,*args):
                Image.open(self.photo).save(directory/'flat.png')
                (directory/'action.json').write_text(json.dumps(next(actions)))
            with patch.object(artist,'invoke',side_effect=invoke):
                checks=artist.produce(self.work,[self.photo],[],None,{},{'flatStage':'preview'},lambda:None)
            self.assertFalse(checks['visualPassed'])
            self.assertEqual(checks['reviewPoints'],[*pending['reviewPoints'],{'text':artist.MISSING_LOCAL_PROOF}])
            model.return_value.nano_banana_3.assert_called_once()

    def test_inspection_notes_keep_complete_sentences_in_the_review_limit(self):
        note='已修正字尾。'
        detail='原照与新版都可辨认最后一笔。'
        self.assertEqual(artist.review_text(note,detail),note+detail)
        text=artist.review_text(note,detail*70)
        self.assertLessEqual(len(text),650)
        self.assertTrue(text.startswith(note+detail))
        self.assertTrue(text.endswith(detail))

    def test_long_buyer_notes_do_not_cut_a_sentence_or_hide_estimates(self):
        action = self.inspected(dict(self.flat_action(),summary='纸卡下轮廓为推补。',buyerReview=['旧的备注核对']))
        evidence = [f'第{i}处：原照文字与纹理已逐处对照。' for i in range(24)]
        action['inspection']['buyer'] = evidence
        result, _ = artist.inspection_result(action, {'note':'按标注恢复。'})
        self.assertIn('纸卡下轮廓为推补。',result['summary'])
        self.assertNotIn('第0处', result['summary'])
        self.assertEqual(result['buyerReview'], evidence)
        self.assertNotIn('。；',result['summary'])

    def test_raw_buyer_review_is_not_evidence_or_a_report_field(self):
        action = self.inspected(dict(self.flat_action(),buyerReview=['不应直接进入报告']))
        brief = {'note':'保留红色字尾'}
        for order in ({},brief):
            result,_ = artist.inspection_result(action, order)
            self.assertEqual(result['passed'],not order)
            self.assertFalse(result.get('buyerReview'))
        action['inspection']['buyer'] = ['右上红色字尾已按原照保留']
        result,_ = artist.inspection_result(action,brief)
        self.assertTrue(result['passed'])
        self.assertIn('右上红色字尾',result['summary'])
        self.assertFalse(result.get('buyerReview'))
        self.assertEqual(action['buyerReview'],['不应直接进入报告'])

    def test_invalid_or_oversize_evidence_never_truncates_to_a_pass(self):
        action = self.inspected(dict(self.flat_action(),buyerReview=['伪造的逐项记录']))
        for evidence in (['。'*20], ['已核对'*2], ['文字尾部按要求保留', 12],
                         ['原稿左上角图案已逐处核对'+chr(0xd800)], ['右侧字尾已保留。'*800]):
            action['inspection']['buyer'] = evidence
            result,_ = artist.inspection_result(action,{'customTemplate':True})
            self.assertFalse(result['passed'])
            self.assertFalse(result.get('buyerReview'))
            self.assertTrue(result['reviewPoints'])
        self.assertIn('过长',result['reviewPoints'][0]['text'])

    def test_valid_long_evidence_survives_psd_report_and_is_not_taken_from_finish(self):
        lines = [f'文字组第{i}行的字尾与标注位置吻合。' for i in range(80)]
        final = self.inspected(dict(action='finish',passed=True,summary='重开对照完成。',buyerReview=['未经核验']))
        final['inspection']['buyer'] = lines
        checks,_,_,_ = self.produce([{'action':'render'},final],stage='approved',render=self.mock_render(),brief={'note':'保留文字'})
        self.assertTrue(checks['visualPassed'])
        self.assertEqual(json.loads((self.work/'checks.json').read_bytes())['buyerReview'],lines)

    def test_flat_review_keeps_long_evidence_separate_from_summary(self):
        lines = ['原照右下角的绿色细线沿边缘连续，未抹掉。'*18, '最下面的两排文字保留原字形。']
        action = self.inspected(dict(self.flat_action(),buyerReview='旧记录',observations=['左上红色边界形状与原照一致']))
        action['inspection']['buyer'] = lines
        def paint(directory):
            flat_check.prepare(directory,[[0,0,0,20,25,2,2,22,27]])
        checks,_,_,_ = self.produce([action]*2,brief={'note':'保留字形和细线'},paint=paint)
        self.assertTrue(checks['visualPassed'])
        self.assertEqual(json.loads((self.work/'checks.json').read_bytes())['buyerReview'],lines)
        self.assertNotIn('绿色细线',checks['visualReview'])

    def test_legacy_finish_does_not_import_raw_review(self):
        final = dict(action='finish',passed=True,summary='旧版重开稿。',buyerReview=['未经复看的原始字段'])
        checks,_,_,_ = self.produce([{'action':'render'},final],stage=None,render=self.mock_render())
        self.assertTrue(checks['visualPassed'])
        self.assertFalse(checks.get('buyerReview'))

    def test_comparison_fits_detail_rows_without_a_blank_right_panel(self):
        board = Image.new('RGB',(2850,1200),'red')
        proof = Image.new('RGB',(960,864),'blue')
        joined = artist.review_board(board, proof, revision=False)
        self.assertEqual(joined.width,board.width)
        self.assertEqual(joined.getpixel((2800,10)),(255,0,0))
        self.assertEqual(joined.getpixel((2800,joined.height-10)),(0,0,255))
        self.assertEqual(proof.size,(960,864))
        tall = artist.review_board(board,Image.new('RGB',(1200,2560),'blue'),revision=True)
        self.assertLessEqual(tall.height,3800)
        self.assertEqual(tall.getpixel((1425,5)),(0,0,255))
        self.assertEqual(tall.getpixel((1425,tall.height-5)),(255,0,0))

    def test_rejected_pixels_cannot_be_cleared_by_repeating_pass(self):
        def paint(directory):
            flat_check.prepare(directory,[[0,0,0,20,25,2,2,22,27]])
        action=self.inspected(dict(self.flat_action(),observations=['左上红色边界形状与原照一致']))
        fix=dict(action,inspection={'result':'repair','detail':'左上方红色弧线中间有一条白缝'})
        checks,_,generate,prompts=self.produce([action,fix,action,action],paint=paint)
        self.assertFalse(checks['visualPassed'])
        self.assertIn('白缝',checks['reviewPoints'][0]['text'])
        self.assertEqual(len(prompts),4)
        generate.assert_not_called()

    def test_new_local_crops_alone_do_not_restart_visual_review(self):
        def paint(directory):
            x=len(self.images)
            flat_check.prepare(directory,[[0,x,0,20,25,x,2,22,27]])
        action=self.inspected(dict(self.flat_action(),observations=['左上红色边界形状与原照一致']))
        checks,_,_,prompts=self.produce([action,action],paint=paint)
        self.assertEqual(len(prompts),2)
        self.assertTrue(checks['visualPassed'])

    def test_feedback_invalidates_the_attached_draft(self):
        def paint(directory):
            flat_check.prepare(directory,[[0,0,0,20,25,2,2,22,27]])
        action=self.inspected(dict(self.flat_action(),observations=['左上红色边界形状与原照一致']))
        action['inspection']['buyer'] = ['右上角缺字已按补充图补齐']
        checks,_,_,prompts=self.produce([action]*3,paint=paint,updates=brief_updates(None,('补字',[])))
        self.assertEqual([bool(i) for i in self.images],[False,False,True])
        self.assertIn('补充要求',prompts[1])
        self.assertTrue(checks['visualPassed'])
        self.assertIn('右上角缺字',checks['visualReview'])

    def test_late_request_cancels_stale_generation_before_billing(self):
        action=self.inspected(dict(self.flat_action(),observations=['左上红色边界形状与原照一致']))
        action['inspection']['buyer'] = ['保留右侧原字，不再替换字形']
        def paint(directory):
            flat_check.prepare(directory,[[0,0,0,20,25,2,2,22,27]])
        request={'action':'generate','references':['photo-0.png'],'size':[48,64],'prompt':'替换文字'}
        updates=brief_updates(None,('买家补充：不要改字',[]))
        checks,_,generate,prompts=self.produce([request,action,action],paint=paint,updates=updates)
        generate.assert_not_called()
        self.assertIn('补充要求',prompts[1])
        self.assertTrue(checks['visualPassed'])
        self.assertEqual(json.loads((self.work/'design/order.json').read_text())['brief']['revision'],'买家补充：不要改字')

    def test_answer_during_design_discards_an_obsolete_question(self):
        blocked = {'action':'blocked','reason':'右下小字是否保留','nextStep':'请买家确认'}
        updates = brief_updates(None, ('去掉小字', []))
        checks,_,generate,prompts = self.produce([blocked,self.flat_action(),self.flat_action()], updates=updates)
        self.assertIn('补充要求',prompts[1])
        self.assertTrue(checks['flatPreview'])
        generate.assert_not_called()

    def test_answer_during_generation_keeps_returned_image_in_prompt(self):
        request = {'action':'generate','references':['photo-0.png'],'size':[48,64],'prompt':'补全文字'}
        updates = brief_updates(None,None,('去掉小字', []))
        checks,_,generate,prompts = self.produce([request,self.flat_action(),self.flat_action()], updates=updates)
        self.assertIn('补充要求',prompts[1])
        self.assertIn('generated-1.png',prompts[1])
        generate.assert_called_once()
        self.assertTrue(checks['flatPreview'])

    def test_answer_during_issue_upload_refreshes_only_a_still_owned_preview(self):
        for outcome in ('changed','confirmed','revoked','accepted'):
            with self.subTest(outcome=outcome):
                site = Mock(origin=urlsplit('https://example.test'))
                site.fetch.return_value = self.photo
                answers = []
                events = []
                def invoke(cli,project,directory,prompt,*unused):
                    answers.append(prompt)
                    Image.open(self.photo).save(directory/'flat.png')
                    question = dict(action='blocked',reason='小字保留吗',nextStep='请确认',
                                    images=[dict(name='小字',file='flat.png')])
                    (directory/'action.json').write_text(json.dumps(question if len(answers)==1 else self.flat_action()))
                def action(name,**values):
                    events.append((name,values))
                    if name=='brief':
                        if site.upload.called and outcome=='revoked':
                            raise self.gateway_error(409)
                        if not site.upload.called:
                            return dict(version=1,flatStage='preview')
                        if outcome=='confirmed':
                            note = '买家已确认工艺：要镂空'
                            same = values.get('briefNoteHash') == hashlib.sha256(note.encode()).hexdigest()
                            return dict(version=1,flatStage='preview',**({} if same else {'note':note}))
                        return dict(version=2,note='去掉小字',attachments=[],flatStage='preview')
                    if name=='fail' and outcome!='accepted':
                        raise self.gateway_error(409)
                    return dict(status='review',success=True)
                site.action.side_effect = action
                site.upload.return_value = 'comparison-key'
                job = dict(jobId='job',lease='lease',version=1,flatStage='preview',revisionNote='待确认',
                           order=dict(id='order',deliveryHours=24,sourceImageUrl='source',title='测试',material='透明',createdAt='2026-12-23'))
                with patch.dict('os.environ',{'DISPATCH_CODEX_PROJECT':str(self.root)}), \
                     patch.object(artist,'configuration',return_value=(self.root,'codex')), \
                     patch.object(artist,'project_workflow',return_value=(None,0)), \
                     patch.object(artist,'invoke',side_effect=invoke), \
                     patch.object(artist,'generate_for_order') as generate:
                    accepted = worker.run_job(site,job,self.root,scoped_trial=True)
                failures = [data for name,data in events if name=='fail']
                self.assertEqual(len(failures),1)
                self.assertEqual(failures[0]['briefVersion'],1)
                self.assertEqual(failures[0]['issue']['images'][0]['key'],'comparison-key')
                self.assertEqual(accepted,outcome in ('changed','confirmed'))
                self.assertEqual(failures[0]['briefNoteHash'],hashlib.sha256('待确认'.encode()).hexdigest())
                self.assertEqual([v['version'] for n,v in events if n=='flat'],
                                 [1 if outcome=='confirmed' else 2] if accepted else [])
                if accepted:
                    self.assertIn('补充要求',answers[1])
                else:
                    self.assertEqual(len(answers),1)
                generate.assert_not_called()

    def test_answer_during_final_inspection_requires_fresh_comparison(self):
        action = self.inspected(dict(self.flat_action(), observations=['右侧两道弧线仍清晰']))
        revised = dict(action, inspection=dict(action['inspection'],buyer=['右侧小字已去掉，弧线保留']))
        def paint(directory):
            flat_check.prepare(directory,[[0,0,0,20,25,2,2,22,27]])
        def updates():
            if len(self.images) == 2 and not (self.work/'updated-order.json').exists():
                return '去掉小字', []
        checks,_,generate,prompts = self.produce([action,action,revised,revised],paint=paint,updates=updates)
        self.assertEqual([bool(image) for image in self.images],[False,True,False,True])
        self.assertIn('补充要求',prompts[2])
        self.assertIn('右侧小字已去掉',checks['visualReview'])
        self.assertTrue(checks['visualPassed'])
        generate.assert_not_called()

    def test_answer_does_not_reset_failed_generation_guard(self):
        request = dict(action='generate',references=['photo-0.png'],size=[48,64],prompt='修复遮挡笔画')
        def invoke(cli,project,directory,*args):
            (directory/'action.json').write_text(json.dumps(request))
        with patch.object(artist,'Models') as provider, patch.object(artist,'invoke',side_effect=invoke), \
             patch.object(artist,'configuration',return_value=(self.root,'codex')):
            provider.return_value.nano_banana_3.side_effect = artist.GenerationFailed('生成失败')
            with self.assertRaisesRegex(artist.Manual,'相同的失败生图方案'):
                artist.produce(self.work,[self.photo],[],None,{},{'flatStage':'preview'},lambda:None,
                               updates=brief_updates(None,None,('去掉小字', [])))
            provider.return_value.nano_banana_3.assert_called_once()

    def test_template_swap_previews_current_canvas_instead_of_forcing_irrelevant_diffs(self):
        path = self.root/'custom.psd'
        doc = artist.PSDImage.new('RGB',(60,70))
        doc.create_pixel_layer(Image.new('RGBA',doc.size,'green'),name='Old sample')
        doc.save(path)
        action = self.inspected(dict(self.flat_action(),observations=['左上红色边界形状与原照一致']))
        action['inspection']['buyer'] = ['按新模板 60 × 70 画布对位，旧插画待制版时移除']
        def paint(directory):
            if len(self.images)>1:
                Image.new('RGBA',(60,70),'red').save(directory/'flat.png')
                flat_check.prepare(directory,[[0,0,0,20,25,2,2,22,27]])
        checks,renderer,generate,prompts=self.produce([action]*3,base=self.photo,template=path,paint=paint,
            brief=dict(customTemplate=True,templateChanged=True,revision='买家已更换 PSD 模板'))
        self.assertIn('新模板',prompts[0])
        self.assertIn('60 × 70',prompts[1])
        self.assertEqual([bool(i) for i in self.images],[False,False,True])
        self.assertTrue(checks['visualPassed'])
        self.assertEqual((checks['width'],checks['height']),(60,70))
        self.assertNotIn('revisionRegions',checks)
        self.assertTrue((self.work/'design/previousEffectUrl.png').is_file())
        renderer.assert_not_called()
        generate.assert_not_called()

    def test_template_swap_text_does_not_override_normal_revision_verification(self):
        action = self.flat_action() | {'regions':[[0,0,10,10]]}
        with self.assertRaisesRegex(artist.Manual,'返修对照未通过'):
            self.produce([action]*5,base=self.photo,brief={'revision':'买家已更换 PSD 模板'})

    def test_psd_repeat_renders_are_bounded_and_leave_the_last_proof_pending(self):
        checks,renderer,_,_=self.produce([{'action':'render'}]*4,stage='approved',render=self.mock_render())
        self.assertEqual(renderer.call_count,3)
        self.assertFalse(checks['visualPassed'])
        self.assertIn('分层',checks['reviewPoints'][0]['text'])

    def test_distinct_psd_problems_do_not_share_a_repair_limit(self):
        render = self.mock_render()
        problems = iter(['缺少白墨', '分组缺少独立层', '关底仍有底色', None])
        def repair(*args):
            error = next(problems)
            if error:
                raise artist.Manual(error)
            return render(*args)
        checks,renderer,generate,_ = self.produce([{'action':'render'}]*4+[self.combined_actions()[-1]],
            stage='approved',render=repair)
        self.assertEqual(renderer.call_count,4)
        self.assertTrue(checks['visualPassed'])
        generate.assert_not_called()

    def test_psd_proof_attached_and_unresolved_point_overrides_pass(self):
        final=self.inspected(dict(action='finish',passed=True,summary='核对完成',reviewPoints=[{'text':'白墨边缘有疑点'}]))
        checks,_,_,_=self.produce([{'action':'render'},final],stage='approved',render=self.mock_render())
        self.assertTrue(self.images[1])
        self.assertFalse(checks['visualPassed'])
        self.assertEqual(checks['reviewPoints'],final['reviewPoints'])

    def test_unchanged_revision_never_returns_as_passed(self):
        action = self.flat_action() | {'regions':[[0,0,10,10]]}
        with self.assertRaisesRegex(artist.Manual,'返修对照未通过'):
            self.produce([action]*5,base=self.photo)
        self.assertFalse((self.work/'effect.png').exists())

    def test_layer_only_feedback_needs_explicit_review(self):
        exception = self.flat_action() | {'unchangedReason':'只调整分组，保留原画面','buyerReview':['未复看的原始字段']}
        checks,_,_,_ = self.produce([exception],base=self.photo)
        self.assertFalse(checks['visualPassed'])
        self.assertFalse(checks.get('buyerReview'))
        self.assertIn('只调整分组',checks['reviewPoints'][0]['text'])

    def test_revision_proof_is_generated_before_asking_for_self_review(self):
        base = self.root/'old.png'
        Image.new('RGBA',(48,64),'yellow').save(base)
        action = self.flat_action() | {'regions':[[5,5,20,20]]}
        checks,_,generate,prompts = self.produce([self.flat_action(),action,action],base=base)
        self.assertIn('缺少有效对照区域',prompts[1])
        self.assertIn('立即结束本轮',prompts[0])
        self.assertNotIn('revision-check.jpg',prompts[0])
        self.assertIn('已生成 revision-check.jpg',prompts[2])
        self.assertTrue(self.images[2])
        self.assertIn('标注以外',prompts[2])
        self.assertFalse(checks['visualPassed'])
        self.assertIn('标注外',checks['reviewPoints'][0]['text'])
        self.assertTrue((self.work/'design/revision-check.jpg').exists())
        self.assertEqual(checks['revisionRegions'],1)
        generate.assert_not_called()

    def test_preview_never_calls_photoshop_for_render_proof_or_finish(self):
        for action in ("render", "proof_psd", "finish"):
            with self.subTest(action=action):
                if (self.work / "design").exists():
                    self.work = self.root / ("0123456789abcdef-" + action)
                    self.work.mkdir()
                checks, renderer, generate, _ = self.produce([{"action":action}, self.flat_action(), self.flat_action()])
                self.assertTrue(checks["flatPreview"])
                renderer.assert_not_called()
                generate.assert_not_called()
                self.assertFalse((self.work / "draft.psd").exists())

    def test_occlusion_question_first_receives_reconstruction_instruction(self):
        checks, renderer, generate, prompts = self.produce([
            {"action":"blocked","reason":"手指遮挡图案","nextStep":"让买家补拍清晰照片"},
            self.flat_action(), self.flat_action(),
        ])
        self.assertTrue(checks['flatPreview'])
        self.assertIn('不要仅因遮挡或模糊停止',prompts[1])
        renderer.assert_not_called()

    def test_clipped_edges_do_not_immediately_block_preview(self):
        checks, renderer, _, prompts = self.produce([
            {"action":"blocked","reason":"上沿裁掉一截花纹"}, self.flat_action(), self.flat_action(),
        ])
        self.assertTrue(checks['flatPreview'])
        self.assertIn('常规补绘', prompts[1])
        self.assertIn('优先使用买家上传的模板', prompts[0])
        renderer.assert_not_called()


    def test_preview_blocks_layer_generation_but_allows_single_flat_generation(self):
        actions = [{"action":"generate", "mode":"layers", "references":["photo-0.png"],
                    "size":[48,64], "prompt":"拆层"},
                   {"action":"generate", "mode":"single", "references":["photo-0.png"],
                    "size":[48,64], "prompt":"局部补全"}, self.flat_action(), self.flat_action()]
        checks, renderer, generate, _ = self.produce(actions)
        self.assertTrue(checks["flatPreview"])
        self.assertEqual(generate.call_count, 1)
        self.assertEqual(generate.call_args.args[7], "single")
        renderer.assert_not_called()

    def test_flat_preserves_original_png_bytes_sha_evidence_and_asset_manifest(self):
        directory = self.work / "design"
        directory.mkdir()
        metadata = PngImagePlugin.PngInfo()
        metadata.add_text("source", "approved-original")
        Image.new("RGBA", (48,64), "red").save(directory / "flat.png", pnginfo=metadata)
        Image.new("RGBA", (12,12), "blue").save(directory / "evidence.png")
        (directory / "drawing.json").write_text('{"path":[[1,2],[3,4]]}')
        action = self.flat_action() | {"passed":False, "reviewPoints":[{"text":"遮挡处按重复花纹推测，文字待确认", "file":"evidence.png"}]}
        checks = artist.submit_flat(self.work, directory, action, self.photo, {}, {}, [])
        original = (directory / "flat.png").read_bytes()
        self.assertEqual((self.work / "effect.png").read_bytes(), original)
        self.assertEqual(checks["flatSha256"], hashlib.sha256(original).hexdigest())
        self.assertTrue(checks["requiresVisualAttention"])
        self.assertEqual((self.work / checks["reviewPoints"][0]["file"]).read_bytes(), (directory / "evidence.png").read_bytes())
        manifest = json.loads((self.work / "flat-assets.json").read_text())
        self.assertEqual(manifest["flatSha256"], checks["flatSha256"])
        self.assertIn("drawing.json", manifest["assets"])
        restored = self.root / "0123456789abcdef-approved"
        restored.mkdir()
        (restored / "design").mkdir()
        artist.restore_flat_assets(restored, restored / "design", self.work / "effect.png")
        self.assertEqual((restored / "design/flat-assets/drawing.json").read_bytes(), (directory / "drawing.json").read_bytes())

    def test_revision_reuses_matching_preview_parts_without_rendering(self):
        prior = self.root/'0123456789abcdef-prior'
        directory = prior/'design'
        directory.mkdir(parents=True)
        Image.new('RGBA', (48,64), 'blue').save(directory/'flat.png')
        Image.new('RGBA', (12,12), 'green').save(directory/'flower.png')
        artist.submit_flat(prior,directory,self.flat_action(),self.photo,{}, {},[])
        action = self.flat_action() | {'regions':[[0,0,48,64]]}
        checks, renderer, generate, prompts = self.produce([action,action],base=prior/'effect.png')
        self.assertEqual((self.work/'design/flat-assets/flower.png').read_bytes(), (directory/'flower.png').read_bytes())
        self.assertIn('flat-assets/',prompts[0])
        self.assertEqual(checks['revisionRegions'],1)
        renderer.assert_not_called()
        generate.assert_not_called()

    def test_no_revision_asset_reuse_for_changed_flat_tampering_or_another_order(self):
        prior = self.root/'0123456789abcdef-prior'
        directory = prior/'design'
        directory.mkdir(parents=True)
        Image.new('RGBA',(48,64),'blue').save(directory/'flat.png')
        artist.submit_flat(prior,directory,self.flat_action(),self.photo,{}, {},[])
        dest = self.work/'design'
        dest.mkdir()
        artist.restore_flat_assets(self.work,dest,self.photo)
        self.assertFalse((dest/'flat-assets').exists())
        artist.restore_flat_assets(self.root/'fedcba9876543210-other',dest,prior/'effect.png')
        self.assertFalse((dest/'flat-assets').exists())
        (directory/'flat.png').write_bytes(b'changed')
        artist.restore_flat_assets(self.work,dest,prior/'effect.png')
        self.assertFalse((dest/'flat-assets').exists())

    def test_retry_preserves_interrupted_flat_as_a_reference_only(self):
        prior = self.root/'0123456789abcdef-timeout'
        directory = prior/'design'
        directory.mkdir(parents=True)
        Image.open(self.photo).save(directory/'photo-0.png')
        Image.new('RGBA',(48,64),'yellow').save(directory/'flat.png')
        (directory/'order.json').write_text(json.dumps(dict(brief={'flatStage':'preview'},inputs={
            'photo':['photo-0.png'],'attachment':[],'annotation':[]}),sort_keys=True,indent=2))
        (directory/'action.json').write_text('{"action":"finish"}')
        (directory/'placement.json').write_text('{"size":[48,64],"groups":[{"layers":[]}]}')
        (directory/'layout.json').symlink_to(directory/'action.json')
        (directory/'elements.json').write_text('{"action":"finish"}')
        checks,renderer,generate,prompts = self.produce([self.flat_action(),self.flat_action()])
        self.assertIn('中断前',prompts[0])
        recovered = self.work/'design/recovered'
        self.assertTrue((recovered/'flat.png').exists())
        self.assertEqual((recovered/'placement.json').read_bytes(),(directory/'placement.json').read_bytes())
        self.assertFalse((recovered/'layout.json').exists())
        self.assertFalse((recovered/'elements.json').exists())
        self.assertFalse((recovered/'action.json').exists())
        self.assertNotEqual((recovered/'flat.png').read_bytes(), (self.work/'effect.png').read_bytes())
        renderer.assert_not_called()
        generate.assert_not_called()

    def test_reply_recovers_question_draft_without_reusing_its_decision(self):
        prior = self.root/'0123456789abcdef-question'
        directory = prior/'design'
        directory.mkdir(parents=True)
        Image.open(self.photo).save(directory/'photo-0.png')
        Image.new('RGBA', (48,64), 'yellow').save(directory/'flat.png')
        Image.new('RGBA', (12,12), 'green').save(directory/'part.png')
        (directory/'placement.json').write_text('{"size":[48,64],"groups":[]}')
        (directory/'action.json').write_text('{"action":"flat","passed":false}')
        (directory/'flat-check.json').write_text('{}')
        number = 'DP01234567-0123-4123-8123-012345678901'
        brief = dict(orderNumber=number, flatStage='preview', singleReview=True, hollow=False)
        files = dict(photo=['photo-0.png'], attachment=[], annotation=[])
        (directory/'order.json').write_text(json.dumps(dict(brief=brief, inputs=files)))
        (prior/'trial-summary.json').write_text(json.dumps(dict(orderNumber=number,
            status='question', stage='codex', failureType='ArtworkQuestion')))
        dest = self.work/'design'
        dest.mkdir()
        (dest/'photo-0.png').write_bytes((directory/'photo-0.png').read_bytes())
        for index, changes in enumerate(({'hollow':True}, {'templateChanged':True}, {'orderNumber':'DPother'})):
            with self.subTest(changes=changes):
                revised = dict(brief, revision='Accept the wording', **changes)
                (dest/'order.json').write_text(json.dumps(dict(brief=revised, inputs=files)))
                self.assertIsNone(artist.restore_artwork_inputs(self.work, dest, files))
                self.assertFalse((dest/'recovered').exists())
        revised = dict(brief, revision='Accept the wording')
        (dest/'order.json').write_text(json.dumps(dict(brief=revised, inputs=files)))
        (dest/'photo-0.png').write_bytes(b'changed source')
        self.assertIsNone(artist.restore_artwork_inputs(self.work, dest, files))
        self.assertFalse((dest/'recovered').exists())
        (dest/'photo-0.png').write_bytes((directory/'photo-0.png').read_bytes())
        self.assertIsNone(artist.restore_artwork_inputs(self.work, dest, files))
        recovered = dest/'recovered'
        self.assertEqual({p.name for p in recovered.iterdir()}, {'flat.png','part.png','placement.json'})
        self.assertEqual((recovered/'flat.png').read_bytes(), (directory/'flat.png').read_bytes())

    def test_hollow_preview_requires_actual_transparency(self):
        directory = self.work / "design"
        directory.mkdir()
        Image.new("RGBA", (48,64), "white").save(directory / "flat.png")
        with self.assertRaisesRegex(artist.Manual, "透明"):
            artist.submit_flat(self.work, directory, self.flat_action(), self.photo, {}, {"hollow":True}, [])

    def test_solid_revision_rejects_old_or_partially_transparent_flat_even_with_exception(self):
        directory = self.work/'design'
        directory.mkdir()
        for alpha in (0,254):
            image = Image.new('RGBA',(48,64),'red')
            image.putpixel((0,0),(0,0,0,alpha))
            image.save(directory/'flat.png')
            with self.assertRaisesRegex(artist.RevisionNeedsWork,'实底'):
                artist.submit_flat(self.work,directory,dict(self.flat_action(),unchangedReason='沿用上一版'),
                    self.photo,{'previousEffectUrl':directory/'flat.png'},dict(hollow=False,revisionHollow=False),[],set())
        self.assertFalse((self.work/'effect.png').exists())
        # A normal non-hollow order can still have irregular template edges.
        artist.submit_flat(self.work,directory,self.flat_action(),self.photo,{},dict(hollow=False),[])

    def test_solid_standard_and_image_only_drafts_cannot_lose_background(self):
        directory = self.work/'design'
        directory.mkdir()
        image = Image.new('RGBA',(48,64),(255,0,0,0))
        image.paste('red',(12,12,20,20))
        image.save(directory/'flat.png')
        for brief in [dict(material='通用'),dict(material='全屏图'),dict(imageOnly=True)]:
            with self.assertRaisesRegex(artist.RevisionNeedsWork,'实底'):
                artist.submit_flat(self.work,directory,self.flat_action(),self.photo,{},dict(brief,hollow=False),[])
        artist.submit_flat(self.work,directory,self.flat_action(),self.photo,{},dict(hollow=False,customTemplate=True,material='通用'),[])

    def test_full_canvas_solid_revision_preserves_review_and_requires_evidence(self):
        base = self.root/'hollow.png'
        old = Image.new('RGBA',(48,64),(0,0,0,0))
        old.paste('red',(15,17,30,40))
        old.save(base)
        brief = dict(hollow=False,revisionHollow=False,material='透明壳',revision='不要镂空，补上底色')
        action = self.inspected(dict(self.flat_action(),regions=[[0,0,48,64]]))
        result,_ = artist.inspection_result(action,brief)
        self.assertFalse(result['passed'])
        action['inspection']['buyer'] = ['原图案分件保留，独立红底覆盖四角与图案边缘']
        checks,renderer,generate,prompts = self.produce([dict(action,unchangedReason='未修改'),action,action],base=base,brief=brief)
        self.assertEqual([bool(i) for i in self.images],[False,False,True])
        self.assertIn('实底',prompts[0])
        self.assertIn('全画布',prompts[0])
        self.assertIn('artistChecks',prompts[2])
        self.assertIn('unchangedReason',prompts[1])
        self.assertIn('revisionHollow',prompts[2])
        self.assertTrue(checks['visualPassed'])
        self.assertEqual(checks['revisionRegions'],1)
        self.assertIn('独立红底',checks['visualReview'])
        self.assertNotIn('revisionException',checks)
        self.assertTrue((self.work/'revision-check.jpg').is_file())
        renderer.assert_not_called()
        generate.assert_not_called()

    def test_restored_hollow_rejects_solid_flat_and_unchanged_exception(self):
        directory = self.work/'design'
        directory.mkdir()
        brief = dict(hollow=True,revisionHollow=True)
        action = dict(self.flat_action(),unchangedReason='沿用上一版')
        for color in ('red',(255,0,0,128)):
            Image.new('RGBA',(48,64),color).save(directory/'flat.png')
            with self.assertRaises(artist.RevisionNeedsWork):
                artist.submit_flat(self.work,directory,action,self.photo,{'previousEffectUrl':self.photo},brief,[],set())
        self.assertFalse((self.work/'effect.png').exists())

    def test_solid_revision_refuses_stale_transparent_approval_before_render(self):
        Image.new('RGBA',(48,64),(255,0,0,254)).save(self.photo)
        with self.assertRaisesRegex(artist.Manual,'实底.*预审'):
            self.produce([],stage='approved',brief=dict(hollow=False,revisionHollow=False))
        self.assertEqual(self.images,[])

    def test_solid_revision_requires_an_independently_switchable_base(self):
        brief = dict(hollow=False,revisionHollow=False)
        with self.assertRaisesRegex(artist.Manual, '独立底色'):
            self.produce([{'action':'render'}]*3,stage='approved',brief=brief,render=self.mock_render())
        self.assertFalse((self.work/'draft.psd').exists())

    def test_solid_revision_checks_reopened_effect_and_hidden_base_ink(self):
        brief = dict(hollow=False,revisionHollow=False)
        def render(directory,attempt,action,*unused):
            ink = Image.new('RGBA',(48,64),(255,0,0,128))
            effect = ink.copy() if len(self.images)==1 else artist.raster(self.photo)
            ink.save(attempt/'ink.png')
            effect.save(attempt/'effect.png')
            (attempt/'draft.psd').write_bytes(b'mock PSD')
            return ink,effect,{'reopened':True}
        final = self.inspected(dict(action='finish',passed=True,summary='重开已核对'))
        final['inspection']['buyer'] = ['底色独立可关闭，开启后画布完全不透明']
        checks,renderer,_,prompts = self.produce([{'action':'render'}]*2+[final],stage='approved',brief=brief,render=render)
        self.assertIn('合成图仍有透明像素',prompts[1])
        self.assertEqual(renderer.call_count,2)
        self.assertTrue(checks['visualPassed'])
        self.assertFalse(checks['hollow'])
        self.assertEqual(artist.raster(self.work/'effect.png').getchannel('A').getextrema(),(255,255))
        self.assertEqual(artist.raster(self.work/'ink.png').getchannel('A').getextrema(),(128,128))

    def test_pending_inferred_flat_requires_specific_review_points(self):
        directory = self.work / "design"
        directory.mkdir()
        Image.new("RGBA", (48,64), "red").save(directory / "flat.png")
        with self.assertRaisesRegex(artist.Manual, "核对项"):
            artist.submit_flat(self.work, directory, self.flat_action() | {"passed":False}, self.photo, {}, {}, [])

    def mock_render(self, different=False):
        def render(directory, attempt, action, *unused):
            ink = Image.new("RGBA", (48,64), "blue" if different else "red")
            ink.save(attempt / "ink.png")
            ink.save(attempt / "effect.png")
            (attempt / "draft.psd").write_bytes(b"mock PSD")
            return ink, ink.copy(), {"reopened":True}
        return render

    def test_hollow_plate_explains_unused_template_groups_before_photoshop(self):
        self.assertIn('省略空底色组', artist.flat_instructions('approved'))
        self.assertIn('"substrate":"substrate.png","white":"white.png"',artist.flat_instructions('locked'))
        with self.assertRaisesRegex(artist.Manual,'substrate.*white.*顶层'):
            artist.render(self.work,self.work,dict(action='render'),None,True)
        plan = dict(action='render', size=[100, 200], substrate='base.png', white='white.png',
                    groups=[dict(name='底色', origin=[0, 0], layers=[], base='base.png')])
        with self.assertRaisesRegex(artist.Manual, '底色.*从 groups 省略.*layers.*substrate'):
            artist.render(self.work, self.work, plan, None, True)

    def test_empty_placeholder_fails_before_photoshop(self):
        Image.new('RGBA',(48,64)).save(self.work/'empty.png')
        plan=dict(action='render',size=[48,64],substrate='base.png',white='white.png',
                  groups=[dict(name='底色',layers=[dict(name='占位',file='empty.png',at=[0,0])])])
        with patch.object(artist,'photoshop') as ps, self.assertRaisesRegex(artist.Manual,'占位.*全透明'):
            artist.render(self.work,self.work,plan,None,True)
        ps.assert_not_called()

    def test_native_proof_reads_missing_size_from_psd_and_rejects_mismatches(self):
        source = self.work/'revised.psd'
        doc = artist.PSDImage.new('RGB',(48,64))
        doc.create_pixel_layer(Image.open(self.photo),name='ink')
        doc.save(source)
        plan = dict(action='proof_psd',file=source.name)
        with patch.object(artist,'photoshop') as ps:
            with self.assertRaisesRegex(artist.Manual,'原模板'):
                artist.render(self.work,self.work,plan,source,False)
            artist.render(self.work,self.work,plan,None,False)
            self.assertEqual(ps.call_args.args[1]['size'],[48,64])
            with self.assertRaisesRegex(artist.Manual,'画布或分层'):
                artist.render(self.work,self.work,plan | {'size':[64,48]},source,False)
            with patch.object(artist,'template_format',return_value=('.psd',(48,63))):
                with self.assertRaisesRegex(artist.Manual,'与订单模板'):
                    artist.render(self.work,self.work,plan,source,False)
            ps.assert_called_once()

    def test_buyer_instructions_need_specific_evidence(self):
        action = self.inspected(self.flat_action())
        brief = {'note':'分两行签名，眼白要单独一层'}
        for order,attachments in ((brief,[]),({'title':'附件'},[self.photo]),({'hollowDetails':'边缘留空'},[]),
                                  ({'revision':'买家补充：字尾不要删掉'},[]),({'customTemplate':True},[])):
            result,_ = artist.inspection_result(action,order,attachments)
            self.assertFalse(result['passed'])
        action['inspection']['buyer'] = ['文字组分别放首行签名、次行签名','五官组眼白与瞳仁分开']
        result,_ = artist.inspection_result(action,brief)
        self.assertTrue(result['passed'])
        self.assertIn('首行签名',result['summary'])

    def test_annotation_without_text_still_requires_review(self):
        action = self.inspected(dict(self.flat_action(),observations=['左上红色边界形状与原照一致']))
        def paint(directory):
            flat_check.prepare(directory,[[0,0,0,20,25,2,2,22,27]])
        checks,_,_,_=self.produce([action]*2,revision_images=[self.photo],paint=paint)
        self.assertFalse(checks['visualPassed'])
        self.assertIn('附件',checks['reviewPoints'][0]['text'])

    def test_native_template_rejects_unidentified_old_art_but_accepts_rebuilt_fill(self):
        template = self.work/'custom.psd'
        output = self.work/'output.psd'
        # Some psd-tools versions import RGBA into RGB documents with a user mask.
        sample = Image.new('RGB',(48,64),'red')
        sample.paste('yellow',(4,12,22,26))
        def build(path,art,old=False,group='Label'):
            doc = artist.PSDImage.new('RGB',sample.size)
            doc.create_pixel_layer(Image.new('RGB',sample.size,'white'),name='Base')
            item = doc.create_pixel_layer(art,name='Sample' if path==template else 'Lettering')
            part = doc.create_group([item],name=group)
            doc.create_group([part],name='Print')
            if old:
                doc.create_pixel_layer(sample,name='Hidden copy').visible=False
            doc.save(path)
            return artist.PSDImage.open(path)
        build(template,sample)
        redrawn = sample.copy()
        redrawn.paste('blue',(3,12,26,35))
        artist.check_native_template(build(output,redrawn),template)
        with self.assertRaisesRegex(artist.Manual,'旧模板'):
            artist.check_native_template(build(output,redrawn,old=True),template)
        with self.assertRaisesRegex(artist.Manual,'分组'):
            artist.check_native_template(build(output,redrawn,group='Loose'),template)
        artist.write_template_layers(template,self.work)
        tree = json.loads((self.work/'template-layers.json').read_text())
        leaf = next(entry for entry in tree if entry['name']=='Sample')
        self.assertEqual(leaf['path'],['Print','Label','Sample'])
        self.assertFalse(leaf['mask'])

    def test_native_rejects_hidden_template_art_after_rename_and_translation(self):
        from psd_tools.constants import Tag
        template, output = self.work/'custom.psd', self.work/'proof.psd'
        sample = Image.new('RGBA',(20,16),'red')
        sample.paste('yellow',(3,4,9,12))

        def build(path, image, with_id, hide_group=False):
            doc = artist.PSDImage.new('RGBA',(48,64))
            original = path == template
            item = doc.create_pixel_layer(image,name='Sample' if original else 'Renamed',
                                          left=3 if original else 4,top=6)
            if with_id:
                item.tagged_blocks.set_data(Tag.LAYER_ID,42)
            part = doc.create_group([item],name='Print')
            if not original:
                doc.create_pixel_layer(Image.new('RGBA',(28,19),'blue'),name='New artwork')
                item.visible = hide_group
                part.visible = not hide_group
            doc.save(path)
            return artist.PSDImage.open(path)

        for with_id in (False,True):
            build(template,sample,with_id)
            for hide_group in (False,True):
                draft = build(output,sample,with_id,hide_group)
                with self.subTest(with_id=with_id,hide_group=hide_group), self.assertRaisesRegex(artist.Manual,'旧模板层'):
                    artist.check_native_template(draft,template)
        changed = sample.copy()
        changed.paste('blue',(3,4,9,12))
        draft = build(output,changed,True)
        with patch.object(artist,'native_sample',wraps=artist.native_sample) as decode:
            artist.check_native_template(draft,template)
            self.assertEqual([call.args[0].name for call in decode.call_args_list],['Sample','Renamed'])

    def test_native_flat_overlay_cannot_bury_solid_template_samples(self):
        template, output = self.work/'custom.psd', self.work/'proof.psd'
        size = (48,64)
        doc = artist.PSDImage.new('RGB',size)
        for i,color in enumerate(('red','yellow','green','blue')):
            tile = doc.create_pixel_layer(Image.new('RGB',(9,12),color),name='Sample',left=2+11*i,top=6)
            doc.create_group([tile],name=f'Panel {i}')
            tile.visible = True  # Refresh cached group bounds before saving the preview.
        doc.save(template)
        flat = Image.new('RGB',size,'pink')
        flat.paste('purple',(8,5,28,16))
        for nested in (False,True):
            doc = artist.PSDImage.open(template)
            cover = doc.create_pixel_layer(flat,name='New art')
            if nested:
                doc.create_group([cover],name='Artwork')
                cover.visible = True
            doc.save(output)
            reopened = artist.PSDImage.open(output)
            self.assertEqual(reopened.topil().convert('RGB').tobytes(),flat.convert('RGB').tobytes())
            with self.subTest(nested=nested), patch.object(artist,'photoshop') as ps:
                with self.assertRaisesRegex(artist.Manual,'旧模板层'):
                    artist.render(self.work,self.work,dict(action='proof_psd',file=output.name),template,False)
                ps.assert_not_called()

    def test_native_visible_fill_is_not_buried_by_backing_or_translucent_art(self):
        template = self.work/'base.psd'
        doc = artist.PSDImage.new('RGBA',(48,64))
        item = doc.create_pixel_layer(Image.new('RGBA',doc.size,'pink'),name='Base')
        doc.create_group([item],name='Print')
        doc.save(template)
        for case in ('alpha','below','opacity','hidden','mask','partial','changed'):
            draft = artist.PSDImage.open(template)
            image = Image.new('RGBA',(47,64) if case=='partial' else draft.size,'blue')
            if case=='alpha':
                image.putpixel((0,0),(0,0,255,254))
            cover = draft.create_pixel_layer(image,name='Paint')
            if case=='alpha':
                self.assertEqual(cover.topil().getchannel('A').getextrema(),(254,255))
            if case=='below':
                draft.remove(cover)
                draft.insert(0,cover)
            if case=='opacity':
                cover.opacity = 254
            if case=='hidden':
                cover.visible = False
            if case=='changed':
                draft[0][0].name = 'Other'
            with self.subTest(case=case), patch.object(cover,'has_mask',return_value=case=='mask'):
                artist.check_native_template(draft,template)

    def test_multi_zone_template_rejects_flat_cover_after_all_old_layers_were_removed(self):
        template,output = self.work/'zones.psd',self.work/'draft.psd'
        doc = artist.PSDImage.new('RGB',(48,64))
        for i,title in enumerate(['Art','Text']):
            tile = doc.create_pixel_layer(Image.new('RGB',(10,12),'blue'),name='Tile',left=18*i)
            doc.create_group([tile],name=title)
            tile.visible = True
        doc.save(template)
        plan = dict(action='render',size=[48,64],groups=[dict(templateGroupId=1,name='Art',
                    origin=[0,0],layers=[dict(name='Artwork',file=self.photo.name,at=[0,0])])])
        for backing in (True,False):
            proof = artist.PSDImage.new('RGB',doc.size)
            if backing:
                proof.create_pixel_layer(Image.new('RGB',doc.size,'white'),name='Background')
            flat = proof.create_pixel_layer(Image.new('RGB',doc.size,'red'),name='Artwork')
            proof.create_group([flat],name='Art')
            flat.visible = True
            proof.save(output)
            with self.subTest(backing=backing), self.assertRaisesRegex(artist.Manual,'多分区'):
                artist.check_native_template(artist.PSDImage.open(output),template)
        with patch.object(artist,'photoshop'), self.assertRaisesRegex(artist.Manual,'多分区'):
            artist.render(self.root,self.work,plan,template,False)
        # A hidden reference group is not an active print area.
        doc[1].visible = False
        doc.save(template)
        artist.check_native_template(proof,template)
        with patch.object(artist,'photoshop'):
            artist.render(self.root,self.work,plan,template,False)

    def test_transparent_guide_neither_adds_a_zone_nor_hides_a_flat_cover(self):
        template = self.work/'zones.psd'
        output = self.work/'draft.psd'

        def build(path, guide):
            doc = artist.PSDImage.new('RGBA',(48,64))
            base = doc.create_pixel_layer(Image.new('RGBA',doc.size,'blue' if path==template else 'red'),name='Base')
            doc.create_group([base],name='Artwork')
            color = (255,255,255,0) if guide=='empty' else 'green'
            marker = doc.create_pixel_layer(Image.new('RGBA',(5,5),color),name='Marker')
            group = doc.create_group([marker],name='Guide')
            if guide=='group':
                group.opacity = 0
            if guide=='layer':
                marker.opacity = 0
            marker.visible = True
            doc.save(path)
            return artist.PSDImage.open(path)

        for mode in ('empty','group','layer'):
            with self.subTest(mode=mode,case='single'):
                self.assertFalse(artist.multiple_print_zones(build(template,mode)))
                artist.check_native_template(build(output,mode),template)
            with self.subTest(mode=mode,case='multi'):
                self.assertTrue(artist.multiple_print_zones(build(template,'visible')))
                with self.assertRaisesRegex(artist.Manual,'多分区'):
                    artist.check_native_template(build(output,mode),template)

    def test_native_hidden_solid_sample_requires_same_path_pixels_and_bounds(self):
        template = self.work/'four-groups.psd'
        output = self.work/'proof.psd'

        def build(path, *, visible=True, group_visible=True, name='Sample', left=3, color='red', group='底色'):
            doc = artist.PSDImage.new('RGBA',(48,64))
            for title,fill in [(group,color),('镜头区','yellow'),('背片插画','blue'),('文字','black')]:
                base = title == group
                image = Image.new('RGBA',(20,16),fill)
                item = doc.create_pixel_layer(image, name=name if base else 'Ink', left=left if base else 3, top=6)
                part = doc.create_group([item])
                part.name = title
                if base:
                    item.visible = visible
                    part.visible = group_visible
            doc.save(path)
            return artist.PSDImage.open(path)

        original = build(template)
        self.assertTrue(all(layer.layer_id <= 0 for layer in original.descendants()))
        for hidden in (dict(visible=False),dict(group_visible=False)):
            with self.subTest(hidden=hidden), self.assertRaisesRegex(artist.Manual,'旧模板层'):
                artist.check_native_template(build(output,**hidden),template)
        for changes in (dict(visible=True), dict(name='White ink'), dict(group='白墨'), dict(left=4),
                        dict(color='#fe0000'), dict(color=(255,0,0,128))):
            with self.subTest(changes=changes):
                artist.check_native_template(build(output,**{'visible':False,**changes}),template)
        masked = build(output,visible=False)
        masked[0][0].blend_mode = artist.BlendMode.MULTIPLY
        artist.check_native_template(masked,template)
        masked[0][0].blend_mode = artist.BlendMode.NORMAL
        for item in (masked[0],masked[0][0]):
            for method in ('has_mask','has_vector_mask','has_clip_layers','has_effects'):
                with self.subTest(method=method,kind=item.kind), patch.object(item,method,return_value=True):
                    artist.check_native_template(masked,template)
        build(template,visible=False)
        artist.check_native_template(build(output,visible=False),template)

    def test_missing_template_ids_use_unique_paths_and_verify_reopened_layers(self):
        from psd_tools.constants import Tag
        def create(path, wrong_parent=False, duplicate=False, reverse=False, with_ids=False):
            doc = artist.PSDImage.new('RGBA',(48,64))
            titles = list(enumerate(['背片','镜头区']))
            for index,title in reversed(titles) if reverse else titles:
                leaf = doc.create_pixel_layer(Image.open(self.photo))
                leaf.name = '图案'+str(index)
                group = doc.create_group([leaf])
                group.name = '插画'
                doc.create_group([group]).name = '背片' if duplicate else ('错误' if wrong_parent else title)
            if with_ids:
                for i,layer in enumerate(doc.descendants(),100):
                    layer.tagged_blocks.set_data(Tag.LAYER_ID,i)
            doc.save(path)
            return artist.PSDImage.open(path)

        source, output = self.work/'template.psd', self.work/'proof.psd'
        doc = create(source)
        artist.write_template_layers(source,self.work)
        tree = json.loads((self.work/'template-layers.json').read_text())
        groups = [entry for entry in tree if entry['kind']=='group']
        self.assertEqual(len({g['id'] for g in groups if g['id']>0}),4)
        self.assertEqual([g['parent'] for g in groups if g['name']=='插画'],[groups[0]['id'],groups[2]['id']])
        plan = [dict(templateGroupId=g['id'],name='插画',bg=None,layers=[dict(name='图案'+str(i))])
                for i,g in enumerate(groups[1::2])]
        retained = artist.template_targets(doc,list(reversed(plan)))
        self.assertEqual([g['templateGroupPath'] for g in plan],[('背片','插画'),('镜头区','插画')])
        for with_ids in (True,False):
            create(output,with_ids=with_ids)
            artist.check_replacement(output,dict(groups=plan),retained)
            create(output,with_ids=with_ids,reverse=True)
            with self.assertRaisesRegex(artist.Manual,'顺序'):
                artist.check_replacement(output,dict(groups=plan),retained)
        create(output,wrong_parent=True)
        with self.assertRaisesRegex(artist.Manual,'分组路径'):
            artist.check_replacement(output,dict(groups=plan),retained)
        with self.assertRaisesRegex(artist.Manual,'路径'):
            artist.template_targets(create(output,duplicate=True),plan)
        for _ in range(2):
            doc.create_group().name = '未使用的工艺参考'
        self.assertEqual(artist.template_targets(doc,plan),retained)

    def test_grouped_template_rejects_unmapped_and_duplicate_ids(self):
        doc = artist.PSDImage.new('RGB',(48,64))
        group = doc.create_group(name='文字')
        with patch.object(type(group),'layer_id',new=7):
            for targets in [[None],[8],[7,7]]:
                with self.assertRaisesRegex(artist.Manual,'templateGroupId'):
                    artist.template_targets(doc,[{'templateGroupId':i} for i in targets])
            self.assertEqual(artist.template_targets(doc,[{'templateGroupId':7}])[7][0],'文字')
        with self.assertRaisesRegex(artist.Manual,'禁止带入'):
            artist.render(self.work,self.work,{'templateVisible':[7]},None,False)

    def test_hidden_reference_cannot_pass_reopened_layer_check(self):
        doc = artist.PSDImage.new('RGB',(48,64))
        part = doc.create_pixel_layer(Image.open(self.photo),name='Signature')
        doc.create_group([part],name='Text')
        path = self.work/'proof.psd'
        spec = dict(groups=[dict(name='Text',bg=None,layers=[dict(name='Signature')])])
        doc.save(path)
        artist.check_replacement(path,spec,{})
        doc.create_pixel_layer(Image.open(self.photo),name='Old sample').visible=False
        doc.save(path)
        with self.assertRaisesRegex(artist.Manual,'旧图'):
            artist.check_replacement(path,spec,{})

    def write_tree(self, template, directory):
        tree = [dict(id=i,kind='group',name=n,parent=1) for i,n in enumerate(('本单制作','底色','图案元素'),1)]
        (directory/'template-layers.json').write_text(json.dumps(tree))

    def checkpoint(self, directory):
        self.write_tree(None,directory)
        Image.new('RGBA',(48,64),'blue').save(directory/'base.png')
        Image.new('RGBA',(48,32),'red').save(directory/'part.png')
        Image.new('RGBA',(48,64),'red').save(directory/'flat.png')
        layers = [dict(file='part.png',name='分件',at=[0,y]) for y in (0,32)]
        layout = dict(size=[48,64],groups=[dict(templateGroupId=2,base='base.png'),dict(templateGroupId=3,layers=layers)])
        (directory/'placement.json').write_text(json.dumps(layout))

    def test_timeout_flat_is_flagged_and_retry_reuses_only_matching_inputs(self):
        def interrupt(cli, project, directory, *args):
            self.checkpoint(directory)
            (directory/'action.json').write_text(json.dumps(self.flat_action()))
            raise artist.StepInterrupted('Codex 服务 HTTP 503')
        brief = dict(flatStage='preview',material='通用')
        def run():
            return artist.produce(self.work,[self.photo],[],self.photo,{},brief,Mock())
        with patch.object(artist, 'configuration',return_value=(self.root,'codex')), \
             patch.object(artist,'write_template_layers',side_effect=self.write_tree), \
             patch.object(artist,'template_format',return_value=('.psd',(48,64))), \
             patch.object(artist,'invoke',side_effect=interrupt) as invoke, \
             patch.object(artist,'generate_for_order') as generate:
            checks = run()
            self.assertFalse(checks['visualPassed'])
            self.assertTrue(checks['requiresVisualAttention'])
            self.assertIn('自检未完成',checks['reviewPoints'][0]['text'])
            self.assertIn('逐区核对完成',checks['visualReview'])
            (self.work/'status.txt').write_text('Codex 服务 HTTP 503，本步骤等待恢复已达 60 分钟上限，请稍后续作')
            self.work=self.root/'0123456789abcdef-next'
            self.work.mkdir()
            checks = run()
            self.assertFalse(checks['visualPassed'])
            invoke.assert_called_once()
            generate.assert_not_called()
            self.assertFalse((self.work/'design/action.json').exists())

    def test_checkpoint_refuses_revision_incomplete_or_different_pixels(self):
        self.checkpoint(self.work)
        brief = dict(flatStage='preview',material='通用')
        def review(**changes):
            return artist.interrupted_flat(self.work,self.work,self.photo,brief | changes)
        with patch.object(artist,'template_format',return_value=('.psd',(48,64))):
            self.assertFalse(review()['passed'])
            for changes in (dict(revision='改字'),dict(hollow=True),dict(customTemplate=True),dict(flatStage='approved')):
                self.assertIsNone(review(**changes))
            action=self.work/'action.json'
            for text in ('{"action":"generate"}', '{', '{"action":"blocked"}'):
                action.write_text(text)
                self.assertIsNone(review())
            action.unlink()
            Image.new('RGBA',(48,32),'green').save(self.work/'part.png')
            self.assertIsNone(review())
            (self.work/'part.png').unlink()
            self.assertIsNone(review())

    def test_standard_layout_requires_matching_template_and_exact_approved_composite(self):
        assets = self.work/'flat-assets'
        assets.mkdir()
        tree = json.dumps([dict(id=i,kind='group',name=n,parent=1) for i,n in enumerate(('本单制作','底色','图案元素'),1)])
        for d in (assets,self.work):
            (d/'template-layers.json').write_text(tree)
        brief = dict(flatStage='approved',material='通用')
        Image.new('RGBA',(48,64),'blue').save(assets/'base.png')
        Image.new('RGBA',(48,32),'red').save(assets/'part.png')
        layers = [dict(file='part.png',name='分件',at=[0,y]) for y in (0,32)]
        layout = dict(size=[48,64],groups=[dict(templateGroupId=2,base='base.png'),dict(templateGroupId=3,layers=layers)])
        (assets/'placement.json').write_text(json.dumps(layout))
        def plan(**changes):
            return artist.approved_placement(self.work,self.photo,brief | changes)
        self.assertEqual(plan()['action'],'render')
        # A revision may mix original Pillow paste boxes with new (x, y) positions.
        layers[1]['at'] = [0,32,48,64]
        (assets/'placement.json').write_text(json.dumps(layout))
        self.assertEqual(plan()['groups'][1]['layers'][1]['at'], [0,32])
        for invalid in ([0,32,47,64], [0,32,48,65], [0,32,48.0,64], [0,32,48], [0,31,48,63]):
            layers[1]['at'] = invalid
            (assets/'placement.json').write_text(json.dumps(layout))
            self.assertIsNone(plan(), invalid)
        layers[1]['at'] = [0,32]
        (assets/'placement.json').write_text(json.dumps(layout))
        for changes in (dict(hollow=True),dict(material='全屏图'),dict(customTemplate=True),dict(flatStage='preview'),
                        dict(note='眼白单独分层'),dict(revision='改为四组'),dict(hollowDetails='保留白墨')):
            self.assertIsNone(plan(**changes))
        self.assertIsNone(artist.approved_placement(self.work,self.photo,brief,attachments=[self.photo]))
        (self.work/'template-layers.json').write_text('[]')
        self.assertIsNone(plan())
        (self.work/'template-layers.json').write_text(tree)
        Image.new('RGBA',(48,32),'blue').save(assets/'part.png')
        self.assertIsNone(plan())
        (assets/'part.png').unlink()
        self.assertIsNone(plan())

    def test_standard_layout_accepts_one_complete_artwork_layer(self):
        assets = self.work/'flat-assets'
        assets.mkdir()
        tree = json.dumps([dict(id=i,kind='group',name=n,parent=1) for i,n in enumerate(('本单制作','底色','图案元素'),1)])
        for d in (assets,self.work):
            (d/'template-layers.json').write_text(tree)
        brief = dict(flatStage='approved',material='通用')
        Image.new('RGBA',(48,64),'blue').save(assets/'base.png')
        Image.new('RGBA',(48,64),'red').save(assets/'artwork.png')
        layout = dict(size=[48,64],groups=[dict(templateGroupId=2,base='base.png'),
                          dict(templateGroupId=3,layers=[dict(file='artwork.png',name='完整图案',at=[0,0])])])
        (assets/'placement.json').write_text(json.dumps(layout))
        with patch.object(artist,'template_format',return_value=('.psd',(48,64))):
            result = artist.approved_placement(self.work,self.photo,brief)
        self.assertEqual(result['action'],'render')
        self.assertEqual(len(result['groups'][1]['layers']),1)

    def test_reused_layout_still_needs_visual_review_and_is_cancelled_on_feedback(self):
        with patch.object(artist,'template_format',return_value=('.psd',(48,64))), \
             patch.object(artist,'write_template_layers'), \
             patch.object(artist,'approved_placement',return_value={'action':'render'}):
            checks,renderer,generate,prompts=self.produce([{'action':'finish','passed':True,'summary':'已目审'}],
                stage='approved',render=self.mock_render(),template=self.photo)
            self.assertEqual(len(prompts),1)
            self.assertIn('目审',prompts[0])
            self.assertTrue(checks['reusedPlacement'])
            renderer.assert_called_once()
            generate.assert_not_called()
            self.work=self.root/'0123456789abcdef-change'
            self.work.mkdir()
            with self.assertRaisesRegex(artist.Manual,'当前审核阶段'):
                self.produce([{'action':'render'}]*3,stage='approved',render=Mock(side_effect=AssertionError),
                             updates=Mock(side_effect=[('新的标注',[]),None,None]),template=self.photo)

    def test_approved_reuses_flat_without_generation_before_psd_completion(self):
        checks, renderer, generate, _ = self.produce([
            {"action":"generate", "mode":"single"}, {"action":"render"},
            self.inspected({"action":"finish", "passed":True, "summary":"已批准图逐像素一致"})],
            stage="approved", render=self.mock_render())
        self.assertTrue(checks["visualPassed"])
        renderer.assert_called_once()
        generate.assert_not_called()

    def combined_actions(self):
        flat = self.inspected(dict(self.flat_action(), observations=['左上红色边界形状与原照一致']))
        final = self.inspected(dict(action='finish', passed=True, summary='PSD 重开核对，印花分层正常'))
        return [flat,flat,{'action':'render'},final]

    @patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'})
    def test_direct_review_requires_current_board_and_complete_inspection(self):
        for case in ('current','old','uncertain','buyer'):
            with self.subTest(case=case):
                self.work = self.root/case
                self.work.mkdir()
                first,_,render,finish = self.combined_actions()
                second = self.combined_actions()[0]
                if case=='uncertain':
                    first['inspection']['result']='uncertain'
                if case=='buyer':
                    for action in (second,finish):
                        action['inspection']['buyer']=['买家要求左上红色，已核实一致']
                def paint(d):
                    if len(self.images)==1:
                        board = flat_check.prepare(d, [[0,0,0,20,25,2,2,22,27]])
                        sha = hashlib.sha256(board.read_bytes()).hexdigest()
                        first['inspection']['boardSha256'] = '0'*64 if case=='old' else sha
                steps = [first,render,finish] if case=='current' else [first,second,render,finish]
                checks,renderer,gen,prompts = self.combined_produce(steps,paint=paint,
                    order={'note':'左上红色'} if case=='buyer' else None)
                self.assertEqual(len(prompts),len(steps))
                self.assertTrue(checks['visualPassed'])
                self.assertIn('装饰性小字',prompts[0])
                self.assertIn('指定文案',prompts[0])
                self.assertIn('boardSha256',prompts[0])
                self.assertNotEqual(self.sessions[-1],self.sessions[-2])
                renderer.assert_called_once()
                gen.assert_not_called()

    @patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'})
    def test_finish_missing_summary_uses_existing_evidence_only(self):
        actions = self.combined_actions()
        del actions[-1]['summary']
        checks,renderer,gen,_ = self.combined_produce(actions)
        self.assertIn('右侧红色边线',checks['visualReview'])
        self.assertTrue(checks['photoshopReopened'])
        renderer.assert_called_once()
        gen.assert_not_called()
        for item in ({'passed':False}, {'inspection':{}}, {'reviewPoints':[{'text':'待确认'}]}):
            candidate = artist.with_inspection_summary(dict(actions[-1],**item))
            if 'summary' in candidate:
                self.assertFalse(artist.inspection_result(candidate)[0]['passed'])
            else:
                self.assertFalse(candidate['inspection'])

    def test_absolute_render_parts_and_explicit_solid_color(self):
        folder=self.root/'flat-assets'
        folder.mkdir()
        shutil.copy(self.photo,folder/'red.png')
        group=dict(name='印花',layers=[dict(name='红色',file='flat-assets/red.png',at=[0,0])])
        plan=dict(action='render',size=[48,64],groups=[dict(name='底色',base='#fdf9ef',layers=[]),group])
        with patch.object(artist,'photoshop') as ps:
            artist.render(self.root,self.work,plan,None,False)
        spec=ps.call_args.args[1]
        self.assertEqual(artist.raster(spec['groups'][0]['bg']).getpixel((0,0)),(253,249,239,255))
        self.assertEqual(spec['groups'][1]['left'],0)
        for invalid in (None, {}, dict(group,layers=[{}]), dict(group,base='red.png'),
                        dict(group,layers=[dict(group['layers'][0],file='flat-assets/../photo.png')])):
            with self.subTest(invalid=invalid),self.assertRaises(artist.Manual):
                artist.render(self.root,self.work,dict(plan,groups=[invalid]),None,False)
        folder.rename(self.root/'parts')
        (self.root/'flat-assets').symlink_to(self.root/'parts',target_is_directory=True)
        with self.assertRaises(artist.Manual):
            artist.render(self.root,self.work,plan,None,False)

    def test_base_layer_object_requires_unambiguous_origin(self):
        base = dict(file='base.png',at=[3,4])
        group = dict(name='底色',layers=[],base=base)
        for origin in ({},{'origin':[3,4]}):
            normalized, = artist.render_groups(dict(groups=[dict(group,**origin)]))
            self.assertEqual(normalized,dict(group,base='base.png',origin=[3,4]))
        for bad in (dict(group,origin=[0,0]),dict(group,base=dict(base,opacity=20)),
                    dict(group,base=dict(base,at=[True,0])),dict(group,base=dict(base,file='#ffffff'))):
            with self.assertRaises(artist.Manual):
                artist.render_groups(dict(groups=[bad]))

    def test_p3_empty_canvas_only_for_matching_srgb_revision(self):
        from PIL import ImageCms
        def document(profile, dpi=300):
            doc = Mock(depth=8,size=(48,64),channels=3)
            doc.color_mode.name='RGB'
            doc.__iter__ = Mock(return_value=iter([]))
            doc.image_resources.get_data.side_effect = {artist.Resource.ICC_PROFILE:profile,
                artist.Resource.RESOLUTION_INFO:Mock(horizontal=dpi,vertical=dpi)}.get
            return doc
        def eligible(brief, prior, template=None):
            current = template or document(b'Display P3')
            prior.color_mode = current.color_mode
            with patch.object(artist.PSDImage,'open',return_value=prior), \
                 patch.object(ImageCms,'getOpenProfile',side_effect=lambda f:f.read()), \
                 patch.object(ImageCms,'getProfileDescription',side_effect=lambda b:b.decode()):
                return artist.use_previous_srgb(current,'previous.psd',brief)
        brief = dict(customTemplate=True,orderNumber='DP3731940e')
        self.assertTrue(eligible(brief,document(b'sRGB built-in')))
        for change in [dict(note='保留 Display P3'),dict(revision='不可改 ICC'),dict(hollow=True),dict(templateChanged=True),dict(revisionMode='layers')]:
            self.assertFalse(eligible(dict(brief,**change),document(b'sRGB built-in')))
        self.assertFalse(eligible(brief,document(b'sRGB built-in',72)))
        self.assertFalse(eligible(brief,document(b'Display P3')))
        self.assertFalse(eligible(brief,document(b'sRGB built-in'),document(b'Adobe RGB')))
        masked = document(b'Display P3')
        masked.__iter__ = Mock(return_value=iter([Mock(kind='pixel',has_mask=lambda:True)]))
        self.assertFalse(eligible(brief,document(b'sRGB built-in'),masked))

    @patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'})
    def test_locked_standard_placement_skips_only_layer_planning(self):
        template = self.root/'template.psd'
        doc = artist.PSDImage.new('RGB',(48,64))
        bg, art = doc.create_group(), doc.create_group()
        bg.name, art.name = '底色','图案元素'
        doc.create_group([bg,art]).name='本单制作'
        doc.save(template)
        def prepare(d):
            tree = json.loads((d/'template-layers.json').read_bytes())
            ids = {g['name']:g['id'] for g in tree}
            groups = [dict(name=name,templateGroupId=ids[name],origin=[0,0],layers=[dict(name=name,file=file,at=[0,0])])
                      for name,file in [('底色','base.png'),('图案元素','part.png')]]
            (d/'placement.json').write_text(json.dumps(dict(size=[48,64],groups=groups)))
            Image.new('RGBA',(48,32),'red').save(d/'part.png')
            Image.new('RGBA',(48,64),'red').save(d/'base.png')
            base = Image.open(d/'base.png').convert('RGBA')
            base.putpixel((0,0),(0,0,255,255))
            base.save(d/'base.png')
        flat,_,_,finish = self.combined_actions()
        checks,renderer,generate,prompts = self.combined_produce([flat,flat,finish],pair=True,template=template,
            paint=prepare,order=dict(material='通用'))
        generate.assert_not_called()
        renderer.assert_called_once()
        self.assertEqual(renderer.call_args.args[2]['groups'][0]['base'],'base.png')
        self.assertEqual(len(prompts),3)
        self.assertTrue(checks['photoshopReopened'])
        self.assertEqual(self.sessions[-1],self.work/'thread-proof-4')
        d = self.work/'design'
        tree = json.loads((d/'template-layers.json').read_bytes())
        def verified():
            return artist.verified_placement(d,d,d/'flatReference.png',current_tree=tree)
        self.assertTrue(verified())
        self.work = self.root/'0123456789abcdef-retry'
        self.work.mkdir()
        self.idle.side_effect = [artwork.PhotoshopBusy('busy'),None]
        checks,renderer,generate,prompts = self.combined_produce([finish],pair=True,template=template,
            order=dict(material='通用'),wait=lambda _:False)
        self.assertEqual(renderer.call_args.args[0],self.work/'design/flat-assets')
        self.assertTrue(checks['reusedPlacement'])
        self.assertEqual(len(prompts),1)
        self.assertIn('仅核验已重开的 PSD',prompts[0])
        generate.assert_not_called()
        part = Image.open(d/'part.png').convert('RGBA')
        part.putpixel((1,1),(254,0,0,255))
        part.save(d/'part.png')
        self.assertIsNone(verified())
        Image.new('RGBA',(48,64),'red').save(d/'part.png')
        self.assertIsNone(verified())

    def test_inline_verification_rebuilds_proof_and_surfaces_subtle_ink_cast(self):
        d = self.work
        shutil.copy(self.photo,d/'photo-0.png')
        (d/'order.json').write_text(json.dumps({'inputs':{'photo':['photo-0.png']}}))
        image = Image.new('RGBA',(48,64))
        image.paste('#B48F8D',(6,6,36,40))
        image.save(d/'flat.png')
        flat_check.prepare(d,[[0,0,0,20,25,2,2,22,27]])
        receipt=json.loads((d/'flat-check.json').read_bytes())
        self.assertEqual(receipt['inkColor'],'#B48F8D')
        self.assertTrue(artist.verified_board(d,image,receipt))
        self.assertFalse(artist.verified_board(d,image,dict(receipt,board='0'*64)))
        image.paste('#909090',(6,6,36,40))
        self.assertFalse(artist.verified_board(d,image,receipt))
        self.assertEqual(flat_check.ink_hint(image),'')
        self.assertEqual(flat_check.ink_hint(Image.new('RGBA',(48,64),'#B48F8D')),'')

    @patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'})
    def test_first_repair_targets_the_defect_and_final_review_preserves_ink_hint(self):
        actions=self.combined_actions()
        actions[0]=dict(actions[0],passed=False,inspection=dict(result='repair',detail='左上弧线可能沾染了壳体颜色'))
        actions[1]['summary']='下方装饰小字估写 Lucky，已核对实拍'
        def paint(directory):
            image=Image.new('RGBA',(48,64))
            image.paste('#B48F8D',(6,6,36,40))
            image.save(directory/'flat.png')
        checks,renderer,gen,prompts=self.combined_produce(actions,paint=paint,hollow=True)
        self.assertIn('首检已定位疑点：左上弧线',prompts[1])
        self.assertIn('单色印花实测 #B48F8D',checks['flatVisualReview'])
        self.assertIn('估写 Lucky',checks['flatVisualReview'])
        renderer.assert_called_once()
        gen.assert_not_called()

    def test_oversized_psd_and_gateway_rejection_are_not_network_retries(self):
        site=worker.Site.__new__(worker.Site)
        site.client=Mock()
        path=self.work/'big.psd'
        with path.open('wb') as stream:
            stream.truncate(120*worker.MIB+1)
        with self.assertRaisesRegex(worker.Manual,'psd.*120 MiB'):
            worker.upload_artifact(site,'psd',path,{},Mock())
        site.client.post.assert_not_called()
        path.write_bytes(b'psd')
        site.client.post.return_value=worker.httpx.Response(413)
        with self.assertRaisesRegex(worker.Manual,'HTTP 413.*网关'):
            worker.upload_artifact(site,'psd',path,{},Mock())
        site.client.post.assert_called_once()

    @patch('worker.time.sleep')
    def test_staging_retries_only_transient_file_and_rechecks_lease(self,sleep):
        site,renew=Mock(),Mock()
        site.upload.side_effect=[worker.httpx.WriteError('reset'),'verified']
        self.assertEqual(worker.upload_artifact(site,'psd',self.photo,{},renew),'verified')
        self.assertEqual(renew.call_count,2)
        self.assertEqual(site.upload.call_count,2)
        site.action.assert_not_called()
        for issue,count in [(worker.httpx.ReadTimeout('timeout'),3),
                            (worker.httpx.ConnectError('CERTIFICATE_VERIFY_FAILED'),1),
                            (worker.httpx.HTTPStatusError('rejected',request=Mock(),response=Mock(status_code=409)),1)]:
            site.reset_mock()
            site.upload.side_effect=issue
            with self.assertRaises(type(issue)):
                worker.upload_artifact(site,'effect',self.photo,{},renew)
            self.assertEqual(site.upload.call_count,count)
        site.reset_mock()
        site.upload.side_effect=worker.httpx.WriteError('reset')
        renew.side_effect=[None,artist.Manual('租约已失效')]
        with self.assertRaisesRegex(artist.Manual,'租约'):
            worker.upload_artifact(site,'psd',self.photo,{},renew)
        site.upload.assert_called_once()

    @patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'})
    def test_missing_result_rechecks_only_the_same_proof(self):
        for index in (1,3):
            self.work = self.root/f'proof-{index}'
            self.work.mkdir()
            actions = self.combined_actions()
            actions[index]['inspection'].pop('result')
            def answer(cli, project, folder, prompt, work, step, lease, progress, stage, session, deadline, image):
                self.assertEqual(folder,project)
                self.assertNotEqual(folder,work/'design')
                self.assertEqual(image.read_bytes(),self.images[index])
                self.assertIn('禁止生图',prompt)
                (folder/'action.json').write_text(json.dumps(dict(action='inspect',result='pass',detail='右下红色边线与实拍核对一致')))
            with patch.object(artist,'invoke_once',side_effect=answer) as retry:
                checks,renderer,generate,prompts = self.combined_produce(actions,pair=True)
            self.assertTrue(checks['visualPassed'])
            self.assertNotIn('intake.md',''.join(prompts))
            retry.assert_called_once()
            renderer.assert_called_once()
            generate.assert_not_called()

    @patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'})
    def test_missing_result_cannot_start_another_action(self):
        actions = self.combined_actions()
        actions[-1]['inspection'].pop('result')
        def answer(cli, project, folder, *args):
            (folder/'action.json').write_text('{"action":"generate","result":"pass"}')
        with patch.object(artist,'invoke_once',side_effect=answer) as retry, self.assertRaisesRegex(artwork.ArtworkQuestion,'补核'):
            self.combined_produce(actions,pair=True)
        retry.assert_called_once()
        self.assertTrue((self.work/'effect.png').is_file())

    @patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'})
    def test_supplement_never_overrides_unresolved_inspection(self):
        original = self.combined_actions()[-1]
        original['inspection'].pop('result')
        for change in (dict(passed=False),dict(reviewPoints=[{'text':'仍需确认'}]),
                       dict(inspection=dict(original['inspection'],result='uncertain')),
                       dict(inspection=dict(original['inspection'],result='repair')),
                       dict(inspection={'subject':'尚未核对'}),{}):
            action = dict(original,**change)
            brief = {} if change else {'note':'请检查文字'}
            with patch.object(artist,'invoke_once') as retry:
                result = artist.supplement_verdict(action,brief,[],None,None,self.work,1,None,None,'verify')
            self.assertIs(result,action)
            retry.assert_not_called()

    @patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'})
    def test_supplement_discards_stale_proof_on_new_feedback(self):
        actions = self.combined_actions()
        actions[-1]['inspection'].pop('result')
        feedback = []
        def answer(cli, project, folder, *args):
            feedback.append(('右下红线要加粗',[]))
            (folder/'action.json').write_text(json.dumps(dict(action='inspect',result='pass',detail='右下红色边线与实拍核对一致')))
        with patch.object(artist,'invoke_once',side_effect=answer) as retry, self.assertRaisesRegex(artwork.ArtworkQuestion,'新要求'):
            self.combined_produce([*actions,dict(action='blocked',reason='新要求位置待确认',nextStep='请标明')],pair=True,
                                  updates=lambda:feedback.pop() if feedback else None)
        retry.assert_called_once()
        self.assertEqual(json.loads((self.work/'design/order.json').read_bytes())['brief']['revision'],'右下红线要加粗')

    @patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'})
    def test_finish_conflict_before_artwork_and_explicit_reply(self):
        order = dict(note='财神镂空的 彩色的地方镂空半透明的',material='通用',hollow=False)
        with self.assertRaisesRegex(artwork.ArtworkQuestion,'实底.*镂空'):
            self.combined_produce([],order=order)
        self.assertFalse(self.sessions)
        for note in ('不要镂空','不镂空','只要元素半透明，底色实底','保留镂空字样','背景不要透明','不用做镂空'):
            self.assertIsNone(artist.finish_conflict(dict(order,note=note)))
        self.assertIsNone(artist.finish_conflict(dict(order,revisionHollow=False)))
        self.assertIsNone(artist.finish_conflict(dict(order,revision='整单保持实底，不要镂空')))
        self.assertIsNotNone(artist.finish_conflict(dict(order,hollow=True,note='整单改为实底')))

    def combined_produce(self, actions, *, hollow=False, mismatch=False, reopened=True, order=None, paint=None, pair=False, **options):
        def inspect(directory):
            if paint:
                paint(directory)
            if hollow:
                with Image.open(directory/'flat.png') as image:
                    image.putpixel((5,8),(0,0,0,0))
                    image.save(directory/'flat.png')
            flat_check.prepare(directory, [[0,0,0,20,25,2,2,22,27]])
        def render(directory,attempt,action,*unused,locked_ink=None,delivery=None):
            ink = artist.raster(attempt.parent/'design/flatReference.png')
            if mismatch:
                ink.putpixel((1,1),(255,255,255,255))
            effect = Image.new('RGBA',ink.size,'blue') if hollow else ink.copy()
            ink.save(attempt/'ink.png')
            effect.save(attempt/'effect.png')
            (attempt/'draft.psd').write_bytes(b'mocked PSD')
            if pair:
                effect.save(attempt/'two-effect.png')
                ink.save(attempt/'two-ink.png',compress_level=0)
                if hollow:
                    ink.getchannel('A').save(attempt/'two-white.png')
                return ink,effect,dict(photoshopReopened=reopened,twoLayerVerified=True,
                                       whiteInkVerified=hollow,mergeRoundingPixels=0)
            return ink,effect,{'photoshopReopened':reopened}
        return self.produce(actions,brief={'singleReview':True,'hollow':hollow,**(order or {})},render=render,paint=inspect,**options)

    @patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'})
    def test_order_spec_survives_review_and_restart_without_generation(self):
        template=self.root/'template.psd'
        artist.PSDImage.new('RGB',(64,96)).save(template)
        note='画布 48×64，英文单独一层'
        spec=dict(size=[48,64],ppi=240,layers=['主体','英文'],basis=note)
        first,second,render,finish=self.combined_actions()
        for action in (first,finish):
            action['inspection']['buyer']=[note]
        first=dict(first,psdSpec=spec)
        for steps in ([first,second,render,finish],[render,finish]):
            checks,renderer,generate,prompts=self.combined_produce(steps,template=template,order=dict(material='通用',note=note))
            self.assertEqual(renderer.call_args.kwargs['delivery'],spec)
            self.assertTrue(checks['photoshopReopened'])
            generate.assert_not_called()
            self.assertIn('英文',prompts[-2])
            self.work=self.root/'0123456789abcdef-new'
            self.work.mkdir(exist_ok=True)

    def questioned_preview(self):
        number = 'DP01234567-0123-4123-8123-012345678901'
        flat = self.combined_actions()[0]
        with self.assertRaises(artwork.ArtworkQuestion):
            self.combined_produce([flat,dict(flat,passed=False,reviewPoints=[{'text':'请确认下方估写的文字'}])],
                                  order=dict(orderNumber=number,revision=''))
        prior = self.work
        (prior/'trial-summary.json').write_text(json.dumps(dict(orderNumber=number,
            status='question', stage='codex', failureType='ArtworkQuestion')))
        self.work = self.root/'0123456789abcdef-answer'
        self.work.mkdir()
        actions = self.combined_actions()
        for action in (actions[0],actions[-1]):
            action['inspection']['buyer'] = ['已核对下方文字及未改动的红色底图']
        return prior, actions, dict(orderNumber=number, revision='确认估写，按原图继续')

    def test_answer_rechecks_original_without_regeneration_or_old_approval(self):
        prior, actions, order = self.questioned_preview()
        checks,renderer,generate,prompts = self.combined_produce([{'action':'generate'},*actions],order=order)
        generate.assert_not_called()
        renderer.assert_called_once()
        self.assertIn('提问稿', prompts[0])
        self.assertIn('逐像素', checks['flatVisualReview'])
        self.assertEqual(checks['flatSha256'], hashlib.sha256((prior/'effect.png').read_bytes()).hexdigest())
        self.assertEqual(checks['questionDraftSha256'],checks['flatSha256'])
        self.assertNotIn('flatStage',checks)
        self.assertTrue((self.work/'flat-check.jpg').is_file())
        self.assertTrue(self.images[2])

    def test_revision_answer_restores_latest_failed_draft_not_site_or_approval(self):
        inputs = dict(photo=['photo.png'],previousEffectUrl='previous.png',previousPsdUrl='previous.psd',template='template.psd')
        def setup(work,note,**extra):
            directory = work/'design'
            directory.mkdir(parents=True)
            brief = dict(orderNumber='DP-test',singleReview=True,flatStage='preview',hollow=False,
                         revisionMode='artwork',revision=note,**extra)
            for name in ('photo.png','previous.png','previous.psd','template.psd'):
                (directory/name).write_bytes(name.encode())
            (directory/'order.json').write_text(json.dumps(dict(brief=brief,inputs=inputs)))
            return directory
        for index, note in [(2,'调整位置\n检查月牙'),(1,'调整位置')]:
            prior = self.root/f'0123456789abcdef-attempt{index}'
            design = setup(prior,note,**({'roundRevisionNote':note} if index == 1 else {}))
            Image.new('RGBA',(48,64),'red' if index==2 else 'blue').save(prior/'effect.png')
            digest = hashlib.sha256((prior/'effect.png').read_bytes()).hexdigest()
            (prior/'checks.json').write_text(json.dumps(dict(flatPreview=True,visualPassed=False,
                hollow=False,flatSha256=digest,reviewPoints=[dict(text='需核对')])))
            (prior/'artist-report.json').write_text(json.dumps(dict(schemaVersion=1,status='localQuestion',
                orderNumber='DP-test',recordedAt=f'2026-12-30T13:4{index}:00+00:00')))
            (design/'part.png').write_bytes((prior/'effect.png').read_bytes())
            (prior/'flat-assets.json').write_text(json.dumps(dict(flatSha256=digest,assets={'part.png':digest})))
        def recover(case,note,change=None,**extra):
            work=self.root/('0123456789abcdef-'+case)
            dest=setup(work,note,**extra)
            if change:
                (dest/change).write_bytes(b'changed')
            q={}
            artist.restore_artwork_inputs(work,dest,inputs,question=q,production=True,recover_paid=True)
            return q,dest
        for i,name in enumerate(('previous.psd','photo.png','previous.png','template.psd')):
            self.assertFalse(recover(str(i),'调整位置\n确认',name)[0])
        self.assertFalse(recover('new','调整位置\n确认',roundRevisionNote='确认')[0])
        self.assertFalse(recover('same','调整位置')[0])
        self.assertFalse(recover('same2','调整位置\n检查月牙')[0])
        q,_=recover('first','调整位置\n确认')
        self.assertEqual(q['reply'],'确认')
        q,dest=recover('latest','调整位置\n检查月牙\n继续制版')
        self.assertEqual(q['reply'],'继续制版')
        self.assertNotIn('confirmed',q)
        self.assertEqual(artist.raster(dest/'questionDraft.png').getpixel((1,1)),(255,0,0,255))
        self.assertEqual((dest/'recovered/part.png').read_bytes(),(dest/'questionDraft.png').read_bytes())
        (self.root/'0123456789abcdef-attempt2/effect.png').write_bytes(b'changed')
        with self.assertRaisesRegex(artist.Manual,'禁止重复生图'):
            recover('broken','调整位置\n检查月牙\n继续制版')

    def test_interrupted_revision_checks_site_and_reply_against_separate_baselines(self):
        directory=self.work/'design'
        directory.mkdir()
        base=self.root/'site.png'
        old=artist.raster(self.photo)
        old.paste('blue',(3,3,12,12))
        old.save(base)
        shutil.copyfile(self.photo,self.work/'question-draft.png')
        changed=artist.raster(self.photo)
        changed.paste('yellow',(25,25,34,34))
        changed.save(directory/'flat.png')
        reply='右下改为黄色'
        question=dict(revisionBase=True,reply=reply,digest=hashlib.sha256(self.photo.read_bytes()).hexdigest())
        action=dict(self.flat_action(),regions=[[3,3,12,12],[25,25,34,34]],replyChange=reply,replyRegions=[[25,25,34,34]])
        def submit(**changes):
            return artist.submit_flat(self.work,directory,dict(action,**changes),self.photo,{'previousEffectUrl':base},
                                      dict(revisionMode='artwork',singleReview=True,flatStage='preview'),[],question=question)
        self.assertTrue(submit()['visualPassed'])
        self.assertFalse(submit(regions=[[25,25,34,34]])['visualPassed'])
        with self.assertRaisesRegex(artist.RevisionNeedsWork,'标注外'):
            submit(replyRegions=[[25,25,30,30]])
        self.assertTrue((self.work/'reply-check.jpg').is_file())
        self.assertTrue((self.work/'revision-check.jpg').is_file())

    def test_production_answer_recovers_the_draft_without_a_trial_summary(self):
        prior, actions, order = self.questioned_preview()
        (prior/'trial-summary.json').unlink()
        report = LeaseUsage(prior)
        report.identify(order['orderNumber'])
        report.finish('localQuestion')
        generate_request = dict(action='generate', references=['photo-0.png'], size=[48,64], mode='single',
                                prompt='根据实拍复原版面')
        with patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'}):
            checks, renderer, generate, prompts = self.combined_produce([generate_request,*actions],order=order)
        generate.assert_not_called()
        renderer.assert_called_once()
        self.assertIn('禁止 generate', prompts[0])
        self.assertEqual(checks['questionDraftSha256'], hashlib.sha256((prior/'effect.png').read_bytes()).hexdigest())
        self.assertEqual(checks['questionDraftSha256'], checks['flatSha256'])

    def test_psd_question_reuses_locked_flat_without_generation(self):
        self.check_psd_question_reply(False)

    def test_resumed_psd_question_recovers_missing_checks_from_bound_lock(self):
        self.check_psd_question_reply(True)

    def check_psd_question_reply(self, missing_checks):
        order = dict(orderNumber='DP01234567-0123-4123-8123-012345678901', revision='')
        actions = self.combined_actions()
        prior = self.work
        failed_psd = dict(actions[-1], passed=False, reviewPoints=[{'text':'请确认局部线条是否露底'}])
        with self.assertRaisesRegex(artwork.ArtworkQuestion, 'PSD 分层'):
            self.combined_produce([*actions[:-1], failed_psd], order=order)
        if missing_checks:
            (prior/'checks.json').unlink()
        report = LeaseUsage(prior)
        report.identify(order['orderNumber'])
        report.finish('localQuestion')
        order['revision'] = '沿用原稿，按确认的工艺继续制版'
        for action in (actions[0], actions[-1]):
            action['inspection']['buyer'] = ['已按最新回复核对工艺']
        self.work = self.root/'0123456789abcdef-psd-answer'
        self.work.mkdir()
        with patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'}):
            checks, renderer, generate, prompts = self.combined_produce(actions[-2:], order=order)
        self.assertEqual(len(prompts),2)
        self.assertIn('不复审平面',prompts[0])
        self.assertIn('仅核验已重开的 PSD',prompts[1])
        self.assertEqual(checks['questionDraftSha256'], hashlib.sha256((prior/'effect.png').read_bytes()).hexdigest())
        renderer.assert_called_once()
        generate.assert_not_called()

        (prior/'comparison.jpg').write_bytes(b'changed')
        self.work = self.root/'0123456789abcdef-corrupt-psd-answer'
        self.work.mkdir()
        with patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'}), \
                self.assertRaisesRegex(artist.Manual, '禁止重复生图'):
            self.combined_produce([], order=order)

    def test_only_complete_confirmations_can_extend_a_flat_lock(self):
        for reply in ('不要沿用原稿','沿用原稿，但把字改蓝','沿用原稿和已有分件？','沿用原稿，增加蒙版',
                      '不重新生图','本单镂空，沿用原稿','接待人确认：沿用原稿\n买家回复：否'):
            self.assertIsNone(artist.confirmed_reuse(reply,False),reply)
        self.assertEqual(artist.confirmed_reuse('平面稿不变，只改分层',False),'flat')
        self.assertEqual(artist.confirmed_reuse('沿用原稿和已有分件，重新分层',False),'flat')
        self.assertEqual(artist.confirmed_reuse('沿用原稿，复用现有分层。',False),'parts')

    @patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'})
    def test_retry_uses_reopened_plate_only_for_matching_lock_and_intact_proof(self):
        order = dict(orderNumber='DP01234567-0123-4123-8123-012345678901', revision='')
        prior = self.work
        actions = self.combined_actions()
        def render(directory,attempt,action,*unused):
            if action['action']=='proof_psd' and attempt.parent!=prior:
                self.assertEqual(directory,plate)
                self.assertEqual(action['hideForInk'],[7])
            image = artist.raster(attempt.parent/'effect.png')
            for name in ('ink.png','effect.png'):
                image.save(attempt/name)
            (attempt/'draft.psd').write_bytes(b'layered')
            (attempt/'ps-ok').write_text('300')
            return image,image,dict(photoshopReopened=True)
        def inspect(directory):
            flat_check.prepare(directory, [[0,0,0,20,25,2,2,22,27]])
        opts = dict(render=render,paint=inspect,brief=dict(singleReview=True,hollow=False,**order))
        failed = dict(actions[-1],passed=False,reviewPoints=[dict(text='请确认分层')])
        with self.assertRaises(artwork.ArtworkQuestion):
            self.produce([*actions[:2],dict(action='proof_psd',hideForInk=[7]),failed],**opts)
        plate = next(prior.glob('photoshop-*'))
        report = LeaseUsage(prior)
        report.identify(order['orderNumber'])
        report.finish('localQuestion')
        for case,reply,skip in [('retry','',True),('replan','沿用原稿，只改分层',False),
                                ('confirm','沿用原稿和已有分件',True),('corrupt','原稿不变，复用原分件',False)]:
            with self.subTest(case=case):
                if case=='corrupt':
                    for path in (plate/'draft.psd',prior/'design/proof.psd'):
                        path.write_bytes(b'wrong')
                self.work=self.root/('0123456789abcdef-'+case)
                self.work.mkdir()
                opts['brief']['revision']=reply
                actions[-1]['inspection']['buyer']=['已按最新回复核对工艺和成品图层']
                checks,renderer,generate,prompts = self.produce(actions[-1:] if skip else actions[-2:],**opts)
                self.assertEqual(len(prompts),1 if skip else 2)
                self.assertIn('仅核验已重开的 PSD',prompts[-1])
                self.assertEqual(bool(checks.get('reusedPsd')),skip)
                renderer.assert_called_once()
                generate.assert_not_called()

    def test_explicit_hollow_reply_only_reuses_matching_reopened_ink(self):
        prior = self.work
        flat = self.combined_actions()
        order = dict(orderNumber='DP01234567-0123-4123-8123-012345678901', revision='', material='通用')
        with self.assertRaisesRegex(artwork.ArtworkQuestion, 'PSD 分层'):
            self.combined_produce([*flat[:-1],dict(flat[-1],passed=False,reviewPoints=[{'text':'线位露底？'}])],order=order)
        report = LeaseUsage(prior)
        report.identify(order['orderNumber'])
        report.finish('localQuestion')
        plate = next(prior.glob('photoshop-*'))
        (plate/'ps-ok').write_text('300')
        ink = artist.raster(prior/'effect.png')
        ink.putpixel((2,4),(0,0,0,0))
        ink.save(plate/'two-ink.png')
        current = json.loads((prior/'design/order.json').read_bytes())
        answer = '整单恢复镂空，平面稿、效果图和 PSD 都要镂空。\n沿用原 PSD 元素层透明线位'
        current['brief'].update(hollow=True,revisionHollow=True,revision=answer)
        for case in ('ok','changed','missing'):
            work = self.root/('0123456789abcdef-'+case)
            design = work/'design'
            design.mkdir(parents=True)
            (design/'order.json').write_text(json.dumps(current))
            (design/'template.psd').write_bytes(b'template')
            (design/'photo-0.png').write_bytes((prior/'design/photo-0.png').read_bytes())
            question = {}
            if case == 'changed':
                ink.putpixel((3,3),(0,255,0,255))
                ink.save(plate/'two-ink.png')
            if case == 'missing':
                (prior/'artist-report.json').unlink()
            if case != 'ok':
                with self.assertRaisesRegex(artist.Manual,'禁止重复生图'):
                    artist.restore_artwork_inputs(work,design,current['inputs'],question=question,production=True)
                continue
            artist.restore_artwork_inputs(work,design,current['inputs'],question=question,production=True)
            self.assertEqual(question['reply'],answer)
            artist.verify_approved_flat(design/'questionDraft.png',ink)

    def test_same_lease_answer_during_question_upload_rechecks_the_just_inspected_draft(self):
        flat = self.combined_actions()[0]
        question = dict(flat,passed=False,reviewPoints=[{'text':'请确认左上估写的文字'}])
        revised = self.combined_actions()
        for action in (revised[0],revised[-1]):
            action['inspection']['buyer'] = ['左上估写文字和原有位置均保留不动']
        before = '待确认：文字保留吗？\n'+artist.PENDING_REMINDER
        after = '接待人确认：文字保留吗？\n买家回复：确认估写\n'+artist.REPLY_REMINDER
        blocked = Mock(return_value=(after,[]))
        generate = dict(action='generate',references=['photo-0.png'],size=[48,64],prompt='整图重绘')
        def paint(directory):
            if (self.work/'updated-order.json').exists() and not (directory/'once').exists():
                (directory/'once').touch()
            elif (directory/'once').exists() and not (directory/'redrawn').exists():
                (directory/'redrawn').touch()
                Image.new('RGBA',(48,64),'yellow').save(directory/'flat.png')
        checks,renderer,model,prompts = self.combined_produce(
            [flat,question,generate,revised[0],*revised],order={'revision':before},on_blocked=blocked,paint=paint)
        blocked.assert_called_once()
        model.assert_not_called()
        renderer.assert_called_once()
        self.assertIn('questionDraft.png',prompts[2])
        self.assertIn('提问稿有变化',prompts[4])
        self.assertEqual(checks['questionDraftSha256'],checks['flatSha256'])
        self.assertEqual((self.work/'question-draft.png').read_bytes(),(self.work/'effect.png').read_bytes())
        self.assertTrue(self.images[5])

    def test_same_lease_new_reference_or_replaced_brief_is_not_a_text_confirmation(self):
        for label,note,images in [('image','原要求\n按新图', [self.photo]), ('replace','新要求',[])]:
            with self.subTest(label=label):
                self.work = self.root/f'0123456789abcdef-{label}'
                self.work.mkdir()
                flat = self.combined_actions()[0]
                question = dict(flat,passed=False,reviewPoints=[{'text':'请确认下方文字'}])
                revised = self.combined_actions()
                for action in (revised[0],revised[-1]):
                    action['inspection']['buyer'] = ['已对照新要求核对下方文字及位置']
                checks,_,_,prompts = self.combined_produce([flat,question,*revised],order={'revision':'原要求'},
                    on_blocked=Mock(return_value=(note,images)))
                self.assertNotIn('questionDraftSha256',checks)
                self.assertNotIn('questionDraft.png',prompts[2])
                self.assertFalse((self.work/'question-draft.png').exists())

    def test_answer_does_not_accept_unexplained_redraw_or_mutated_working_reference_on_retry(self):
        prior, actions, order = self.questioned_preview()
        def redraw(directory):
            for path in (directory/'flat.png', directory/'recovered/flat.png'):
                Image.new('RGBA',(48,64),'yellow').save(path)
        for i, extra in enumerate(({}, {'regions':[[0,0,48,64]],'replyChange':order['revision']})):
            with self.subTest(retry=i), self.assertRaisesRegex(artist.Manual,'提问稿'):
                self.combined_produce([dict(actions[0],**extra)]*5,order=order,paint=redraw)
            self.assertFalse(any(self.work.glob('self-check-*.json')))
            self.assertFalse((self.work/'draft.psd').exists())
            self.work = self.root/f'0123456789abcdef-retry{i}'
            self.work.mkdir()
        (prior/'effect.png').write_bytes(b'broken')
        with self.assertRaisesRegex(artist.Manual,'提问稿'):
            self.combined_produce([],order=order)

    def test_answer_local_change_needs_explanation_fresh_comparison_and_exact_outside_pixels(self):
        _, actions, order = self.questioned_preview()
        order['revision'] = '左上字改为蓝色，其他不动'
        edits = {'regions':[[2,2,8,8]],'replyChange':'左上字改为蓝色'}
        def paint(directory):
            flat = artist.raster(directory/'flat.png')
            flat.paste('blue',(2,2,8,8))
            if not next(keep):
                flat.putpixel((47,63),(254,0,0,255))
            flat.save(directory/'flat.png')
        keep = iter([True,False,True,True,True,True])
        changed = dict(actions[0],**edits)
        checks,renderer,generate,prompts = self.combined_produce(
            [actions[0],changed,changed,changed,*actions[2:]],order=order,paint=paint)
        self.assertIn('replyChange',prompts[1])
        self.assertIn('标注外',prompts[2])
        self.assertIn(edits['replyChange'],checks['flatVisualReview'])
        self.assertNotEqual(checks['questionDraftSha256'],checks['flatSha256'])
        self.assertTrue((self.work/'reply-check.jpg').is_file())
        self.assertTrue((self.work/'flat-check.jpg').is_file())
        renderer.assert_called_once()
        generate.assert_not_called()

    def test_answer_edit_cannot_quote_confirmation_question_negation_or_a_previous_reply(self):
        self.photo.replace(self.work/'question-draft.png')
        changed = artist.raster(self.work/'question-draft.png')
        changed.paste('blue',(2,2,8,8))
        instruction = '左上字改为蓝色'
        for reply,quote in [('确认估写，按原图继续','确认'), ('确认估写，按原图继续','确认估写'),
                            ('不用把左上字改为蓝色',instruction), ('不要改为蓝色','不要改为蓝色'),
                            ('请别删除红心','请别删除红心'), ('请勿移除红心','请勿移除红心'),
                            (instruction+'，算了，还是不改了',instruction),
                            (instruction+'。撤回上面的要求，按原稿继续',instruction),
                            ('如果可以，'+instruction+'，可以吗？',instruction),
                            ('左上字改为蓝色吗？',instruction), ('左上字改为黄色',instruction),
                            ('接待人确认：左上字改为蓝色\n买家回复：原样保留',instruction),
                            ('待确认：左上字改为蓝色\n买家尚未回复，先按现有订单资料制作',instruction),
                            (instruction+'\n买家回复：不用改了',instruction)]:
            with self.subTest(reply=reply), self.assertRaisesRegex(artist.RevisionNeedsWork,'replyChange'):
                artist.check_reply_draft(self.work,changed,dict(replyChange=quote,regions=[[2,2,8,8]]),reply)
        reply = '接待人确认：是否要更换文字？\n买家回复：左上字改为蓝色，其他不动\n请对照最新回复核查现有稿件，仅修改不符合的部分；有歧义请标注给审核员。'
        proof,_ = artist.check_reply_draft(self.work,changed,dict(replyChange=instruction,regions=[[2,2,8,8]]),reply)
        self.assertIsNotNone(proof)

    def test_answer_prohibition_or_retraction_never_requires_or_allows_a_change(self):
        self.photo.replace(self.work/'question-draft.png')
        old = artist.raster(self.work/'question-draft.png')
        changed = old.copy()
        changed.paste('blue',(2,2,8,8))
        edit = '左上字改为蓝色'
        for reply in ('不允许删除红心','不可以删除红心','我没有要求删除文字','不想换成蓝色',
                      '不是要删除红心','请不要删除红心',edit+'，还是保持原样',
                      edit+'。收回前面的要求',edit+'\n还是别改了',edit+'，不要了'):
            with self.subTest(reply=reply):
                self.assertIsNone(artist.check_reply_draft(self.work,old,{},reply)[0])
                quote = edit if reply.startswith(edit) else reply
                with self.assertRaises(artist.RevisionNeedsWork):
                    artist.check_reply_draft(self.work,changed,dict(replyChange=quote,regions=[[2,2,8,8]]),reply)

    def test_answer_follow_up_reads_the_whole_latest_buyer_message_only(self):
        self.photo.replace(self.work/'question-draft.png')
        old = artist.raster(self.work/'question-draft.png')
        changed = old.copy()
        changed.paste('blue',(2,2,8,8))
        edit = '左上字改为蓝色'
        previous = '接待人确认：颜色如何？\n买家回复：删除红心\n'+artist.REPLY_REMINDER+'\n'
        for prefix in ('', previous, '买家回复：删除红心\n'):
            with self.subTest(prefix=prefix):
                note = prefix+'买家回复：'+edit+'\n其他保持原样'
                with self.assertRaisesRegex(artist.RevisionNeedsWork,'未修改'):
                    artist.check_reply_draft(self.work,old,{},note)
                proof,_ = artist.check_reply_draft(self.work,changed,dict(replyChange=edit,regions=[[2,2,8,8]]),note)
                self.assertIsNotNone(proof)
                with self.assertRaisesRegex(artist.RevisionNeedsWork,'replyChange'):
                    artist.check_reply_draft(self.work,changed,dict(replyChange='删除红心',regions=[[2,2,8,8]]),note)
                self.assertEqual(artist.reply_edits(note+'\n撤销刚才的要求'),[])
        self.assertEqual(artist.reply_edits(previous+'原样保留'),[])
        self.assertEqual(artist.reply_edits(previous+edit),[edit])
        self.assertEqual(artist.reply_edits('买家回复：'+edit+'\n背景保持原样'),[edit])
        self.assertEqual(artist.reply_edits('买家回复：'+edit+'\n不允许删除红心'),[edit])
        self.assertEqual(artist.reply_edits('接待人确认：'+edit+'\n'+artist.REPLY_REMINDER),[])

    def test_answer_explicit_correction_cannot_pass_unchanged_or_with_a_token_pixel(self):
        self.photo.replace(self.work/'question-draft.png')
        flat = artist.raster(self.work/'question-draft.png')
        edit = '左上字改为蓝色'
        action = dict(replyChange=edit,regions=[[2,2,8,8]])
        for note in (edit+'，其他不动',edit+'，其他不改了',edit+'，其余按原稿继续',
                     '接待人确认：哪一处？\n买家回复：'+edit+'\n其余不动\n请对照最新回复核查现有稿件，仅修改不符合的部分；有歧义请标注给审核员。'):
            with self.subTest(note=note), self.assertRaisesRegex(artist.RevisionNeedsWork,'未修改'):
                artist.check_reply_draft(self.work,flat,{},note)
        for note in ('请别删除红心',edit+'，算了，不改了','接待人确认：'+edit+'\n买家回复：保留原图'):
            self.assertIsNone(artist.check_reply_draft(self.work,flat,{},note)[0])
        flat.putpixel((2,2),(0,0,255,255))
        with self.assertRaisesRegex(artist.RevisionNeedsWork,'人工'):
            artist.check_reply_draft(self.work,flat,action,edit)

    def test_answer_late_replacement_preserves_draft_and_only_matches_the_same_question(self):
        prior, actions, order = self.questioned_preview()
        context = '\n提问附件仅在沟通中可见，无法定位时请标明待核，不要猜测位置。'
        pending = '待确认：要删除红心吗？'+context+'\n买家尚未回复，先按现有订单资料制作，未确定处交由审稿人核对。'
        answered = '接待人确认：要删除红心吗？'+context+'\n买家回复：按原稿继续\n请对照最新回复核查现有稿件，仅修改不符合的部分；有歧义请标注给审核员。'
        before = '保留文字\n'+pending+'\n实底'
        after = '保留文字\n实底\n'+answered
        record = prior/'design/order.json'
        data = json.loads(record.read_bytes())
        data['brief']['revision'] = before
        record.write_text(json.dumps(data))
        checks,_,generate,_ = self.combined_produce(actions,order=dict(order,revision=after))
        self.assertEqual(checks['questionDraftSha256'],checks['flatSha256'])
        generate.assert_not_called()
        self.assertEqual(artist.reply_delta(before.replace(context,''),after),answered)
        for unrelated in (after.replace('红心','文字'),after.replace('实底','镂空'),after.replace('保留文字\n','')):
            self.assertIsNone(artist.reply_delta(before,unrelated))
        self.work = self.root/'0123456789abcdef-late'
        self.work.mkdir()
        checks,_,generate,_ = self.combined_produce(actions,order=dict(order,revision=before+'\n核对位置'),
            updates=brief_updates((after.replace('实底\n','实底\n核对位置\n'),[])))
        self.assertEqual(checks['questionDraftSha256'],checks['flatSha256'])
        generate.assert_not_called()

    def test_answer_newest_question_uses_brief_version_then_attempt_not_directory_time(self):
        prior, actions, order = self.questioned_preview()
        record = json.loads((prior/'trial-summary.json').read_bytes())
        (prior/'trial-summary.json').write_text(json.dumps(dict(record,briefVersion=4,attempt=2)))
        for version,attempt in ((3,3),(4,1)):
            older = self.root/f'0123456789abcdef-old{version}'
            shutil.copytree(prior,older)
            (older/'trial-summary.json').write_text(json.dumps(dict(record,briefVersion=version,attempt=attempt)))
            (older/'effect.png').write_bytes(b'older')
        os.utime(prior,(100,100))
        checks,_,generate,_ = self.combined_produce(actions,order=order)
        self.assertEqual(checks['questionDraftSha256'],checks['flatSha256'])
        generate.assert_not_called()

    def test_answer_ignores_hidden_rgb_but_not_low_alpha_or_one_level_visible_change(self):
        original = Image.new('RGBA',(48,64),(0,0,0,0))
        original.putpixel((0,0),(255,0,0,1))
        original.save(self.work/'question-draft.png')
        candidate = original.copy()
        candidate.putpixel((1,0),(255,255,255,0))
        self.assertIsNone(artist.check_reply_draft(self.work,candidate,{},'确认')[0])
        for pixel in ((254,0,0,1),(255,0,0,0)):
            candidate.putpixel((0,0),pixel)
            with self.assertRaises(artist.RevisionNeedsWork):
                artist.check_reply_draft(self.work,candidate,{},'确认')

    def test_answer_same_note_update_does_not_drop_the_original(self):
        _,actions,order = self.questioned_preview()
        checks,_,generate,_ = self.combined_produce(actions,order=order,updates=brief_updates((order['revision'],[])))
        self.assertEqual(checks['questionDraftSha256'],checks['flatSha256'])
        generate.assert_not_called()

    def test_answer_later_sketch_and_changed_artist_reminders_do_not_hide_the_original(self):
        prior,actions,order = self.questioned_preview()
        middle = self.root/'0123456789abcdef-middle'
        design = middle/'design'
        design.mkdir(parents=True)
        earlier = json.loads((prior/'design/order.json').read_bytes())
        earlier['brief'].update(revision='左上字改为蓝色',artistChecks=['新提醒'])
        (design/'order.json').write_text(json.dumps(earlier))
        (middle/'trial-summary.json').write_bytes((prior/'trial-summary.json').read_bytes())
        (design/'photo-0.png').write_bytes((prior/'design/photo-0.png').read_bytes())
        Image.new('RGBA',(48,64),'blue').save(design/'flat.png')
        order.update(artistChecks=['新提醒'],revision='左上字改为蓝色\n按原稿继续')
        checks,_,generate,_ = self.combined_produce(actions,order=order)
        self.assertEqual(checks['questionDraftSha256'],checks['flatSha256'])
        self.assertEqual((self.work/'design/recovered/flat.png').read_bytes(),(prior/'effect.png').read_bytes())
        generate.assert_not_called()

    def test_answer_pre_guard_lock_requires_new_flat_review(self):
        _,actions,order = self.questioned_preview()
        self.combined_produce(actions,order=order)
        lock, = self.work.glob('self-check-*.json')
        data = json.loads(lock.read_bytes())
        del data['checks']['questionDraftSha256']
        lock.write_text(json.dumps(data))
        self.work = self.root/'0123456789abcdef-retry'
        self.work.mkdir()
        checks,_,generate,prompts = self.combined_produce(actions,order=order)
        self.assertEqual(checks['questionDraftSha256'],checks['flatSha256'])
        self.assertIn('提问稿续作',prompts[0])
        self.assertEqual(len(prompts),4)
        generate.assert_not_called()

    def test_combined_hollow_preserves_inspected_png_and_never_pretends_to_be_approved(self):
        actions = self.combined_actions()
        actions.insert(2,{'action':'generate'})
        stages = []
        checks,renderer,generate,prompts = self.combined_produce(actions,hollow=True,progress=stages.append)
        self.assertIn('平面稿不单独送审',prompts[0])
        self.assertIn('未经过人工审核',prompts[2])
        self.assertIn('不得重新生图',prompts[3])
        self.assertIn('layers',stages)
        self.assertIn('verify',stages)
        renderer.assert_called_once()
        generate.assert_not_called()
        self.assertNotIn('flatPreview',checks)
        self.assertNotIn('flatStage',checks)
        self.assertTrue(checks['singleReview'] and checks['visualPassed'] and checks['photoshopReopened'])
        self.assertIn('左上红色边界',checks['flatVisualReview'])
        self.assertIn('印花分层',checks['visualReview'])
        self.assertEqual(json.loads((self.work/'design/order.json').read_bytes())['brief']['flatStage'],'preview')
        self.assertEqual(artist.raster(self.work/'effect.png').getpixel((5,8))[3],0)
        self.assertEqual(checks['flatSha256'],hashlib.sha256((self.work/'effect.png').read_bytes()).hexdigest())
        self.assertTrue((self.work/'comparison.jpg').is_file() and (self.work/'draft.psd').is_file())

    def test_hollow_review_shows_delivery_alpha_and_reopened_plates_not_substrate(self):
        with patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'}):
            _,renderer,generate,prompts = self.combined_produce(self.combined_actions(),hollow=True,pair=True)
        directory,attempt = renderer.call_args.args[:2]
        self.assertEqual((directory/'proof.png').read_bytes(),(self.work/'effect.png').read_bytes())
        self.assertEqual(artist.raster(directory/'proof.png').getpixel((5,8))[3],0)
        self.assertEqual(artist.raster(attempt/'two-effect.png').getpixel((5,8))[3],255)
        for dest,src in [('ink-proof.png','two-ink.png'),('white-proof.png','two-white.png')]:
            self.assertEqual((directory/dest).read_bytes(),(attempt/src).read_bytes())
        self.assertIn('white-proof.png',prompts[-1])
        self.assertIn('交付效果图',prompts[-1])
        self.assertIn('底色隐藏',prompts[-1])
        self.assertIn('无需再解析 proof.psd',prompts[-1])
        self.assertNotIn('检查分组',prompts[-1])
        self.assertIn('PowerShell 不支持 Bash',prompts[-1])
        self.assertIn('roundRevisionNote',prompts[-1])
        self.assertEqual(self.sessions[-1], self.work/'thread-proof-4')
        renderer.assert_called_once()
        generate.assert_not_called()

    def test_solid_pair_review_keeps_reopened_composite(self):
        _,renderer,_,prompts = self.combined_produce(self.combined_actions(),pair=True)
        directory,attempt = renderer.call_args.args[:2]
        self.assertEqual((directory/'proof.png').read_bytes(),(attempt/'two-effect.png').read_bytes())
        self.assertIn('底色可见',prompts[-1])
        self.assertNotIn('white-proof.png',prompts[-1])
        self.assertEqual(self.sessions[-1], self.sessions[-2])

    def test_production_pair_review_returns_to_artist_for_repair_then_rechecks_fresh(self):
        actions = self.combined_actions()
        repair = dict(actions[-1], passed=False, inspection=dict(result='repair',detail='请修正左侧图层的白边'))
        with patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'}):
            checks,renderer,generate,prompts = self.combined_produce(
                [*actions[:3],repair,*actions[2:]],pair=True)
        self.assertEqual(self.sessions[3:], [self.work/'thread-proof-4', self.sessions[2], self.work/'thread-proof-6'])
        self.assertIn('请修正左侧图层的白边',prompts[4])
        self.assertIn('finish',prompts[5])
        self.assertTrue(checks['visualPassed'])
        self.assertEqual(renderer.call_count,2)
        generate.assert_not_called()

    def test_combined_unresolved_flat_reports_question_instead_of_half_submission(self):
        action = self.combined_actions()[0]
        blocked = Mock(return_value=None)
        with self.assertRaisesRegex(artwork.ArtworkQuestion,'画面自检未通过.*字形'):
            self.combined_produce([action,dict(action,passed=False,reviewPoints=[{'text':'字形仍不明确'}])],on_blocked=blocked)
        blocked.assert_called_once()
        self.assertTrue(blocked.call_args.args[0].images)
        self.assertFalse(any(self.work.glob('self-check-*.json')))
        self.assertFalse((self.work/'draft.psd').exists())

    @patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'})
    def test_production_review_text_becomes_a_question_not_a_format_failure(self):
        flat = self.combined_actions()[0]
        question = dict(flat,passed=False,reviewPoints=[' 请确认下方两行英文 ',{'text':'第二处标注不清楚'}])
        question['inspection'] = dict(flat['inspection'],result='uncertain')
        with self.assertRaisesRegex(artwork.ArtworkQuestion,'请确认下方两行英文；第二处标注不清楚'):
            self.combined_produce([flat,question])
        saved = json.loads((self.work/'checks.json').read_bytes())
        self.assertFalse(saved['visualPassed'])
        self.assertEqual(saved['reviewPoints'][0],{'text':'请确认下方两行英文'})
        self.assertTrue((self.work/'effect.png').is_file())
        self.assertFalse((self.work/'draft.psd').exists())

    @patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'})
    def test_production_background_revision_rechecks_coverage_without_repainting(self):
        old = self.root/'prior.png'
        Image.new('RGBA',(48,64),'yellow').save(old)
        flat, _, render, finish = self.combined_actions()
        for action in (flat,finish):
            action['inspection']['buyer'] = ['已核对全幅底色及左上角的局部图案']
        first = dict(flat,regions=[[0,0,10,10]])
        full = dict(flat,regions=[*first['regions'],[0,0,48,64]])
        checks, _, generate, prompts = self.combined_produce([first,full,full,render,finish],base=old,
            order={'revision':'补左上图案，底色也不对','revisionMode':'artwork'})
        self.assertIn('先核对本轮 brief.revision',prompts[0])
        self.assertIn('[0,0,48,64]',prompts[1])
        self.assertEqual(checks['revisionRegions'],2)
        generate.assert_not_called()

    def test_malformed_artist_action_repairs_only_the_action_then_proceeds(self):
        actions = self.combined_actions()
        malformed = json.dumps(actions[0], ensure_ascii=False).replace('"', '').encode()

        def rewrite(cli, project, repair, prompt, work, step, *unused):
            self.assertEqual(repair.parent, work)
            self.assertNotEqual(repair, work/'design')
            self.assertEqual(project, repair)
            self.assertEqual(unused[-2], repair/'thread-id')
            self.assertFalse(unused[-2].exists())
            self.assertEqual((repair/'action-invalid.txt').read_bytes(), malformed)
            self.assertIn('不要重画、复看、制版或请求生图', prompt)
            self.assertTrue(step.endswith('-action-repair'))
            (repair/'action.json').write_text(json.dumps(actions[0], ensure_ascii=False), encoding='utf-8')

        with patch.object(artist, 'invoke_once', side_effect=rewrite) as repair:
            checks, renderer, generate, prompts = self.combined_produce([malformed, *actions[1:]])
        self.assertTrue(checks['visualPassed'])
        self.assertEqual(len(prompts), 4)
        repair.assert_called_once()
        renderer.assert_called_once()
        generate.assert_not_called()

    def test_action_repair_refuses_another_invalid_action_or_a_paid_request(self):
        invalid = b'{action: flat}'
        directory = self.work/'design'
        directory.mkdir()
        (directory/'action.json').write_bytes(invalid)
        for step, result, message in [(1, invalid, '格式补写未通过'),
                                      (2, b'{"action":"generate"}', '不会触发付费生图')]:
            with self.subTest(step=step):
                def rewrite(cli, project, repair, *unused):
                    (repair/'action.json').write_bytes(result)
                with patch.object(artist, 'invoke_once', side_effect=rewrite) as repair:
                    with self.assertRaisesRegex(artist.Manual, message):
                        artist.read_artist_action('codex', directory, self.work, step,
                                                  lambda: None, lambda _: None, 'codex')
                repair.assert_called_once()
                self.assertEqual((directory/'action.json').read_bytes(), invalid)

    def test_action_repair_must_not_change_failed_self_check(self):
        directory = self.work/'design'
        directory.mkdir()
        invalid = b'{action: finish, passed: false, reviewPoints: [{text: missing element}]}'
        (directory/'action.json').write_bytes(invalid)
        corrected = b'{"action":"finish","passed":false,"reviewPoints":[{"text":"missing element"}]}'
        self.assertTrue(artist.restores_action_quotes(invalid, corrected))
        for result in (corrected.replace(b'false', b'true'), b'{"action":"finish","passed":false}'):
            with self.subTest(result=result):
                with patch.object(artist, 'invoke_once', side_effect=lambda cli, project, repair, *unused:
                                  (repair/'action.json').write_bytes(result)):
                    step = 'wrong-verdict' if b'true' in result else 'missing-point'
                    with self.assertRaisesRegex(artist.Manual, '格式补写未通过'):
                        artist.read_artist_action('codex', directory, self.work, step,
                                                  lambda: None, lambda _: None, 'verify')

    def test_recover_locked_parts_uses_only_matching_original_pixels_and_order(self):
        old = self.work
        design = old/'design'
        design.mkdir()
        image = design/'base.png'
        shutil.copyfile(self.photo,image)
        shutil.copyfile(self.photo,design/'flat.png')
        plan=dict(size=[48,64],groups=[dict(name='背面',layers=[dict(name='印花',file='base.png',at=[0,0])])])
        (design/'placement.json').write_text(json.dumps(plan))
        checks = artist.submit_flat(old,design,self.flat_action(),self.photo,{}, {},[])
        (old/'self-check-a.json').write_text(json.dumps(dict(checks=checks)))
        snapshot = old/'photoshop-3'
        snapshot.mkdir()
        shutil.copyfile(image,snapshot/'layer-0.png')
        Image.new('RGBA',(48,64),'blue').save(image)
        work=self.root/'0123456789abcdef-retry'
        out=work/'design'
        out.mkdir(parents=True)
        def recover(key='self-check-a.json'):
            return artist.locked_revision_parts(work,out,key,checks['flatSha256'])
        shutil.copyfile(image,work/'effect.png')
        self.assertIsNone(recover())
        shutil.copyfile(self.photo,work/'effect.png')
        self.assertIsNone(recover('self-check-b.json'))
        shutil.copyfile(image,snapshot/'layer-0.png')
        self.assertIsNone(recover())
        self.assertFalse((out/'locked-parts').exists())
        shutil.copyfile(self.photo,snapshot/'layer-0.png')
        self.assertEqual(recover(),dict(plan,action='render'))
        self.assertEqual((out/'locked-parts/base.png').read_bytes(),self.photo.read_bytes())
        self.assertNotEqual(image.read_bytes(),self.photo.read_bytes())

    def test_combined_failed_plate_reuses_lock_on_retry_even_after_another_failed_attempt(self):
        actions = self.combined_actions()
        with self.assertRaisesRegex(artist.Manual,'颜色差异'):
            self.combined_produce(actions[:2]+[{'action':'render'}]*3,mismatch=True)
        self.assertFalse((self.work/'draft.psd').exists())
        self.work = self.root/'0123456789abcdef-retry1'
        self.work.mkdir()
        with self.assertRaisesRegex(artist.Manual,'缺少 Photoshop 重开'):
            self.combined_produce(actions[2:],reopened=False)
        marker = json.loads(next(self.work.glob('self-check-*.json')).read_bytes())
        self.assertEqual(json.loads((self.work/'checks.json').read_bytes()),marker['checks'])
        self.work = self.root/'0123456789abcdef-retry2'
        self.work.mkdir()
        checks,renderer,generate,prompts = self.combined_produce([{'action':'generate'},*actions[2:]])
        self.assertTrue(checks['singleReview'])
        self.assertIn('未经过人工审核',prompts[0])
        generate.assert_not_called()
        renderer.assert_called_once()

    def test_combined_failed_visual_plate_and_damaged_reference_cannot_release_or_regenerate(self):
        actions = self.combined_actions()
        actions[-1] = dict(actions[-1],passed=False,reviewPoints=[{'text':'图层需要进一步调整'}])
        with self.assertRaisesRegex(artwork.ArtworkQuestion,'PSD 分层自检未通过'):
            self.combined_produce(actions)
        (self.work/'effect.png').write_bytes(b'broken')
        self.work = self.root/'0123456789abcdef-retry'
        self.work.mkdir()
        with self.assertRaisesRegex(artist.Manual,'禁止重复生图'):
            self.combined_produce([])

    def test_combined_new_requirements_during_final_inspection_force_both_checks_again(self):
        actions = self.combined_actions()
        revised = self.combined_actions()
        for action in (revised[0],revised[-1]):
            action['inspection']['buyer'] = ['右上角红色边框已按要求与原图逐项对照']
        def update():
            if (self.work/'photoshop-3/draft.psd').is_file() and not (self.work/'updated-order.json').exists():
                return '再看右上角边框',[]
        checks,renderer,generate,prompts = self.combined_produce(actions[:3]+revised,updates=update)
        self.assertEqual(renderer.call_count,2)
        generate.assert_not_called()
        self.assertIn('新要求须重新核图',prompts[3])
        self.assertIn('右上角红色边框',checks['flatVisualReview'])
        self.assertIn('右上角红色边框',checks['visualReview'])
        self.assertEqual(len(list(self.work.glob('self-check-*.json'))),1)

    def test_combined_retry_does_not_reuse_a_different_photo(self):
        self.combined_produce(self.combined_actions())
        self.work = self.root/'0123456789abcdef-different'
        self.work.mkdir()
        Image.new('RGBA',(48,64),'blue').save(self.photo)
        _,_,_,prompts = self.combined_produce(self.combined_actions())
        self.assertIn('平面稿不单独送审',prompts[0])

    def test_free_repair_refuses_generation_before_provider_call(self):
        with self.assertRaisesRegex(artist.Manual, '免生图派修'):
            self.combined_produce([dict(action='generate')], order={'noPaidGeneration':True})

    def test_ordinary_flat_review_allows_new_generations_and_local_redraws(self):
        flat, _, render, finish = self.combined_actions()
        request = dict(action='generate',references=['photo-0.png'],size=[48,64],mode='single')
        actions = []
        for n in range(5):
            actions.extend([dict(request,prompt=f'修复不同笔画 {n}'),flat])
        def paint(directory):
            version = min(4,max(0,len(self.images)-10))
            if version:
                with Image.open(directory/'flat.png') as image:
                    image.putpixel((version,2),(0,0,0,255))
                    image.save(directory/'flat.png')
        checks,renderer,generate,prompts = self.combined_produce([*actions,*[flat]*5,render,finish],paint=paint)
        self.assertEqual(generate.call_count,5)
        self.assertIn('非全屏',prompts[0])
        self.assertIn('不限次数',prompts[2])
        self.assertIn('谷歌',prompts[2])
        self.assertIn('GPT',prompts[2])
        self.assertNotIn('不限次数',prompts[-1])
        self.assertTrue(checks['visualPassed'])
        renderer.assert_called_once()

    @patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'})
    def test_first_draft_uses_order_print_area_not_template_margins(self):
        for i,(material,custom,expected) in enumerate([
            ('通用',False,'非全屏图'), ('全屏图',False,'连续延展至四边及转角'),
            ('通用',True,'客户模板的实际印刷区'), ('透明壳',False,'按订单及模板判断印刷范围')]):
            with self.subTest(material=material,custom=custom):
                self.work=self.root/f'area-{i}'
                self.work.mkdir()
                actions=self.combined_actions()
                for action in actions:
                    if 'inspection' in action:
                        action['inspection']['buyer']=['按客户模板左上方红色图案与镂空位置核对完成']
                _,_,_,prompts=self.combined_produce(actions,hollow=True,
                    order={'material':material,'customTemplate':custom})
                self.assertIn(expected,prompts[0])
                self.assertIn('可见像素在目标画布上的左上角',prompts[0])
                self.assertIn('可见像素在目标画布上的左上角',prompts[2])
                if material!='全屏图':
                    self.assertNotIn('连续延展至四边及转角',prompts[0])
                if material=='通用' and not custom:
                    self.assertIn('原有留白和有意出画',prompts[0])

    @patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'})
    def test_local_retry_can_finish_without_advertising_or_calling_an_image_model(self):
        with patch('image_channels.flux_available',return_value=True) as available:
            checks, renderer, generate, prompts = self.combined_produce(self.combined_actions(),local_only=True)
        self.assertTrue(checks['visualPassed'])
        self.assertEqual(checks['generation'],[])
        self.assertIn('轮廓蒙版',prompts[0])
        self.assertIn('多项证据指向唯一合理读法',prompts[0])
        self.assertIn('仅凭熟悉感不够',prompts[0])
        self.assertIn('本轮仅用已有素材在本地修正',prompts[1])
        self.assertNotIn('需用生图时写 generate',prompts[1])
        self.assertNotIn('flux-3-image',''.join(prompts))
        renderer.assert_called_once()
        available.assert_not_called()
        generate.assert_not_called()

    @patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'})
    def test_nonbillable_revision_does_not_suggest_generation_during_inspection(self):
        _, _, generate, prompts = self.combined_produce(self.combined_actions(),order={'noPaidGeneration':True})
        self.assertIn('本轮仅用已有素材在本地修正',prompts[1])
        self.assertNotIn('可优先考虑 nano-banana-3', ''.join(prompts))
        generate.assert_not_called()

    @patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'})
    def test_local_retry_refuses_even_an_explicit_generate_action(self):
        with self.assertRaisesRegex(artist.Manual,'未提交新生图'):
            self.combined_produce([dict(action='generate',model='flux-3-image')],local_only=True)

    @patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'})
    def test_optional_flux_is_a_first_draft_choice_not_a_plating_step(self):
        with patch('image_channels.flux_available',return_value=True):
            _, _, _, prompts = self.combined_produce(self.combined_actions())
        self.assertIn('flux-3-image',prompts[0])
        self.assertNotIn('flux-3-image',''.join(prompts[2:]))

    @patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'})
    def test_production_missing_model_never_spends_on_a_default(self):
        req = dict(action='generate',references=['photo-0.png'],size=[48,64],prompt='临摹')
        actions = [req,dict(req,model=artwork.IMAGE_MODEL),*self.combined_actions()]
        _, _, generate, prompts = self.combined_produce(actions)
        generate.assert_called_once()
        self.assertEqual(generate.call_args.args[6],artwork.IMAGE_MODEL)
        self.assertIn('自主选择图片工具并填写 model',prompts[1])

    @patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'})
    def test_production_artist_can_reselect_before_submission(self):
        request = dict(action='generate',references=['photo-0.png'],size=[48,64],prompt='改字')
        actions = [dict(request,model=model) for model in ('nano-banana-3', artwork.IMAGE_MODEL, 'wan-2.7', 'flux-3-image', 'qwen-3.0')]
        with patch('image_channels.station_models',return_value=['qwen-3.0']):
            checks, renderer, generate, prompts = self.combined_produce([*actions,*self.combined_actions()])
        generate.assert_called_once()
        self.assertEqual(generate.call_args.args[6],'qwen-3.0')
        self.assertNotIn('nano-banana-3',prompts[0])
        self.assertIn('runninghub-images/SKILL.md',prompts[0])
        self.assertIn('未发起计费',prompts[1])
        self.assertTrue(checks['visualPassed'])
        renderer.assert_called_once()

    @patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'})
    def test_production_no_tool_keeps_local_work_possible(self):
        with patch('image_channels.station_models',return_value=[]):
            checks, _, generate, prompts = self.combined_produce(self.combined_actions())
        self.assertIn('本轮无可用图片工具',prompts[0])
        self.assertNotIn('本轮自主选用',prompts[0])
        generate.assert_not_called()
        self.assertTrue(checks['visualPassed'])

    @patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'})
    def test_production_corrected_inputs_can_have_the_same_preflight_error(self):
        def generate(*args,evidence,**kwargs):
            evidence['requestSha256'] = hashlib.sha256(args[4].encode()).hexdigest()
            raise artwork.NotSubmitted('请缩短提示词')
        req = dict(action='generate',references=['photo-0.png'],size=[48,64],model='qwen-2.0')
        with patch('image_channels.station_models',return_value=['qwen-2.0']):
            actions = [dict(req,prompt='x'*length) for length in (1000,900,850,801)]
            checks, _, attempts, _ = self.combined_produce([*actions,*self.combined_actions()],generation=generate)
        self.assertEqual(attempts.call_count,4)
        self.assertTrue(checks['visualPassed'])

    @patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'})
    def test_production_identical_unavailable_tool_cannot_loop(self):
        req = dict(action='generate',references=['photo-0.png'],size=[48,64],model='nano-banana-3',prompt='临摹')
        with patch('image_channels.station_models',return_value=[artwork.IMAGE_MODEL]), self.assertRaises(artwork.NotSubmitted):
            self.combined_produce([req,req])

    @patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'})
    def test_hollow_first_draft_offers_native_alpha_without_requiring_generation(self):
        _, _, generate, prompts = self.combined_produce(self.combined_actions(), hollow=True, pair=True)
        self.assertIn('可优先考虑 nano-banana-3', prompts[0])
        self.assertIn('background=transparent', prompts[0])
        self.assertNotIn('background=transparent', ''.join(prompts[1:]))
        generate.assert_not_called()

    @patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'})
    def test_revision_note_without_prior_files_is_not_a_new_model_recommendation(self):
        actions = self.combined_actions()
        for action in (actions[0], actions[-1]):
            action['inspection']['buyer'] = ['左上红色边界保持原位']
        _, _, generate, prompts = self.combined_produce(actions, order={'revision':'保留左上红色边界'})
        self.assertNotIn('可优先考虑 nano-banana-3', ''.join(prompts))
        generate.assert_not_called()

    @patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'})
    def test_gpt_only_station_does_not_suggest_unavailable_google(self):
        with patch('image_channels.station_models', return_value=[artwork.IMAGE_MODEL]):
            _, _, generate, prompts = self.combined_produce(self.combined_actions(), hollow=True, pair=True)
        self.assertIn('常规需求优选GPT', prompts[0])
        self.assertNotIn('nano-banana-3', ''.join(prompts))
        generate.assert_not_called()

    def test_production_first_draft_leaves_method_to_artist(self):
        with patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'}):
            checks, renderer, generate, prompts = self.combined_produce(self.combined_actions())
        self.assertIn('按还原需求自主选工具，无固定先后', prompts[0])
        self.assertIn('常规需求优选谷歌或GPT', prompts[0])
        self.assertIn('复杂实拍或去透视可优先考虑 nano-banana-3', prompts[0])
        self.assertNotIn('background=transparent', prompts[0])
        self.assertIn('清晰可用的区域可直接提取', prompts[0])
        self.assertIn('模糊或残缺处按印刷尺寸局部重建', prompts[0])
        self.assertNotIn('正式新单首稿', ''.join(prompts[1:]))
        self.assertIn('当前只核对已生成的平面对照图', prompts[1])
        self.assertIn('仅补记录，不改像素', prompts[1])
        self.assertIn('现在直接制版', prompts[2])
        self.assertIn('本轮为 PSD 重开稿', prompts[3])
        self.assertTrue(checks['visualPassed'])
        renderer.assert_called_once()
        generate.assert_not_called()

    @patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'})
    def test_production_missing_size_uses_corrected_single_reference(self):
        def paint(directory):
            Image.new('RGBA', (560,1120), 'red').save(directory/'upright.png')
        request = dict(action='generate', mode='single', model='gpt-image-2.5',
                       references=['upright.png'], prompt='按校正图临摹')
        checks, _, generate, _ = self.combined_produce([request,*self.combined_actions()],paint=paint)
        generate.assert_called_once()
        self.assertEqual(generate.call_args.args[4:7], ('按校正图临摹','1024x2048','gpt-image-2.5'))
        self.assertTrue(checks['visualPassed'])

    @patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'})
    def test_missing_size_does_not_override_bad_or_ambiguous_generation(self):
        request = dict(action='generate',references=['photo-0.png'],prompt='临摹')
        invalid = [{'size':None},{'requestSize':[42]}, {'references':['photo-0.png']*2},
                   {'prompt':' '}, {'references':None}]
        for index, extra in enumerate(invalid):
            self.work = self.root/f'{index:016x}-invalid'
            self.work.mkdir()
            with self.subTest(extra=extra), self.assertRaises(artist.Manual):
                self.combined_produce([dict(request,**extra)])

    def test_production_redraft_reuses_existing_work_before_considering_generation(self):
        flat = self.combined_actions()[0]
        with patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'}):
            self.combined_produce(self.combined_actions())
            self.work = self.root/'0123456789abcdef-retry'
            self.work.mkdir()
            _, _, generate, prompts = self.combined_produce(self.combined_actions())
        self.assertNotIn('正式新单首稿', ''.join(prompts))
        generate.assert_not_called()

    def test_production_revision_starts_fresh_without_changing_paid_receipt_scope(self):
        stable = self.root/'order-session'
        stable.write_text('prior-artwork-session')
        request = dict(action='generate', model=artwork.IMAGE_MODEL, references=['photo-0.png'], size=[48,64], prompt='重新绘制指定局部')
        previous = self.root/'before.png'
        Image.new('RGBA',(48,64),'blue').save(previous)
        actions = self.combined_actions()
        actions[0]['regions'] = [[0,0,48,64]]
        for action in (actions[0],actions[-1]):
            action['inspection']['buyer'] = ['画面已按要求从蓝色改为红色']
        with patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'}):
            _, _, generate, prompts = self.combined_produce([request,*actions],
                order={'roundRevisionNote':'改为红色','revision':'改为红色'},base=previous,session_file=stable)
        self.assertEqual(generate.call_args.args[2], str(stable.resolve()))
        self.assertIn('previousEffectUrl.png',prompts[0])
        self.assertIn('系统按 regions 自动生成上版对照',prompts[0])
        self.assertNotIn('flat_check.py',''.join(prompts))
        self.assertEqual(self.sessions[:2],[self.work/'thread-revision',self.work/'thread-review-1'])
        self.assertEqual(stable.read_text(),'prior-artwork-session')

    def test_production_revision_cached_image_still_gets_a_fresh_review(self):
        request = dict(action='generate', model=artwork.IMAGE_MODEL, references=['photo-0.png'], size=[48,64], prompt='按要求调整比例')
        with patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'}):
            with self.assertRaisesRegex(artist.Manual, '相同生图请求已多次复用，未再次付费'):
                self.combined_produce([request,request],reused=True,base=self.photo,
                                      order={'roundRevisionNote':'调整比例','revision':'调整比例'})
        self.assertEqual(self.sessions,[self.work/'thread-revision',self.work/'thread-review-1'])

    def test_production_generation_returns_into_fresh_review_with_a_bounded_comparison(self):
        actions = self.combined_actions()
        request = dict(action='generate', references=['photo-0.png'], size=[48,64], mode='single',
                       model=artwork.IMAGE_MODEL, prompt='根据实拍复原版面')
        with patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'}):
            checks, renderer, generate, prompts = self.combined_produce([request, *actions])
        self.assertIn('AGENTS.md', prompts[0])
        self.assertNotIn('references/订单制作入口', prompts[0])
        self.assertIn('左为实拍，右为回图 generated-1.png', prompts[1])
        self.assertNotIn('可优先考虑 nano-banana-3', ''.join(prompts[1:]))
        self.assertIn('不重读历史', prompts[1])
        self.assertIn('不限次数', prompts[1])
        self.assertIsNone(self.images[0])
        self.assertTrue(self.images[1])
        self.assertEqual(self.sessions[0], self.work/'thread-id')
        self.assertEqual(self.sessions[1:], [self.work/name for name in ('thread-review-1','thread-flat-3','thread-plate-3','thread-proof-5')])
        self.assertIn('左上红色边界形状与原照一致',prompts[2])
        self.assertIn('不复审平面',prompts[3])
        with Image.open(self.work/'candidate-1.jpg') as pair:
            self.assertLessEqual(pair.width, 1440)
            self.assertLessEqual(pair.height, 1050)
        self.assertTrue(checks['visualPassed'])
        generate.assert_called_once()
        renderer.assert_called_once()

    def test_production_resume_reviews_saved_candidate_without_a_new_paid_call(self):
        actions = self.combined_actions()
        request = dict(action='generate', model=artwork.IMAGE_MODEL, references=['photo-0.png'], size=[48,64], prompt='还原')
        with patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'}):
            # End the simulated first lease after the image was received but before lock.
            with self.assertRaises(StopIteration):
                self.combined_produce([request])
            self.work = self.root/'0123456789abcdef-recovered'
            self.work.mkdir()
            checks, renderer, generate, prompts = self.combined_produce(actions)
        self.assertIn('右为回图 recovered/generated-1.png', prompts[0])
        self.assertIn('不重读历史', prompts[0])
        self.assertTrue(self.images[0])
        self.assertEqual(self.sessions[0], self.work/'thread-review-recovered')
        self.assertTrue(checks['visualPassed'])
        generate.assert_not_called()
        renderer.assert_called_once()

    def test_production_resumes_host_receipt_before_design_copy_with_new_review_hints(self):
        request = dict(action='generate', model=artwork.IMAGE_MODEL, references=['photo-0.png'], size=[48,64], prompt='还原')
        with patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'}):
            with self.assertRaises(StopIteration):
                self.combined_produce([request])
            previous = self.work
            result = previous/'generated-1.png'
            (previous/'design'/result.name).replace(result)
            (previous/f'paid-{"a"*64}.json').write_text(json.dumps(dict(step=1, files=[result.name],
                sha256=hashlib.sha256(result.read_bytes()).hexdigest(), channel='yanzu-gpt', model='gpt-image-2.5',
                provider=dict(model='gpt-image-2.5', httpStatus=200))))
            self.work = self.root/'0123456789abcdef-receipt'
            self.work.mkdir()
            checks, renderer, generate, prompts = self.combined_produce(self.combined_actions(),
                                                                        order=dict(artistChecks=[]))
        self.assertIn('右为回图 recovered/receipt-generation.png', prompts[0])
        self.assertTrue(checks['visualPassed'])
        generate.assert_not_called()
        renderer.assert_called_once()

    def test_production_same_cached_request_cannot_loop_over_the_same_image(self):
        request = dict(action='generate', model=artwork.IMAGE_MODEL, references=['photo-0.png'], size=[48,64], prompt='还原')
        with patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'}):
            with self.assertRaisesRegex(artist.Manual, '相同生图请求已多次复用，未再次付费'):
                self.combined_produce([request, request], reused=True)
        self.assertEqual(self.sessions, [self.work/'thread-id', self.work/'thread-review-1'])

    def test_production_distinct_quality_revisions_do_not_have_a_call_limit(self):
        requests = [dict(action='generate', model=artwork.IMAGE_MODEL, references=['photo-0.png'], size=[48,64], prompt=f'改第{i}处')
                    for i in range(1, 7)]
        with patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'}):
            checks, _, generate, _ = self.combined_produce([*requests, *self.combined_actions()])
        self.assertEqual(generate.call_count, len(requests))
        self.assertEqual(len(checks['generation']), len(requests))
        self.assertTrue(checks['visualPassed'])

    def test_resident_flat_review_can_redraw_each_quality_issue_then_submit_one_psd(self):
        final = self.combined_actions()
        request = dict(action='generate', references=['photo-0.png'], size=[48,64],mode='single')
        actions = []
        for n, issue in enumerate(['按原图绘制','修复左侧断线','补全挡住的文字','保留右侧主体颜色','修复右侧边框']):
            actions.extend([dict(request,prompt=issue,model='nano-banana-3' if n%2==0 else artwork.IMAGE_MODEL),final[0]])
        with patch.object(artist,'resident_acceptance',return_value=True):
            checks, renderer, generate, prompts = self.combined_produce([*actions,*final[1:]])
        self.assertEqual(generate.call_count,5)
        self.assertEqual(len(checks['generation']),5)
        self.assertTrue(checks['singleReview'] and checks['visualPassed'])
        self.assertIn('Yanzu',prompts[0])
        self.assertIn('不限次数',prompts[2])
        self.assertIn('GPT',prompts[2])
        self.assertIn('谷歌',prompts[2])
        self.assertNotIn('禁止第二次生图',''.join(prompts))
        self.assertEqual(sum(bool(i) for i in self.images),6)
        renderer.assert_called_once()

    def test_resident_new_candidates_do_not_share_flat_validation_failures(self):
        final = self.combined_actions()
        request = dict(action='generate', references=['photo-0.png'],size=[48,64],mode='single')
        actions = []
        for n in range(6):
            actions.extend([dict(request,prompt=f'修复实底漏白区域 {n}'),final[0]])
        def paint(directory):
            if len(self.images) <= 10:
                with Image.open(directory/'flat.png') as image:
                    image.putpixel((len(self.images),8),(0,0,0,0))
                    image.save(directory/'flat.png')
        with patch.object(artist,'resident_acceptance',return_value=True):
            checks,renderer,generate,prompts = self.combined_produce(
                [*actions,*final[1:]],order={'material':'通用'},paint=paint)
        self.assertEqual(sum('本单为实底，仍有透明像素' in prompt for prompt in prompts),5)
        self.assertEqual(generate.call_count,6)
        self.assertTrue(checks['singleReview'] and checks['visualPassed'])
        renderer.assert_called_once()

    def test_resident_requires_initial_generation_but_rejects_image_only_generation(self):
        with patch.object(artist,'resident_acceptance',return_value=True):
            with self.assertRaisesRegex(artist.Manual,'真实生图回执'):
                self.combined_produce([self.flat_action()]*3)
            self.work = self.root/'image-only'
            self.work.mkdir()
            with self.assertRaisesRegex(artist.Manual,'禁止付费生图'):
                self.produce([dict(action='generate')], brief={'imageOnly':True})

    def test_combined_layers_only_requires_order_instruction_and_both_inspections(self):
        actions = self.combined_actions()
        actions[0]['unchangedReason'] = '保留上版画面，仅调整 PSD 分组'
        actions[0]['inspection']['buyer'] = ['保留整幅图，红色主体独立分组待制版']
        actions[-1]['inspection']['buyer'] = ['印花组内红色主体分件已能单独编辑']
        def render(*args):
            ink,effect,_ = self.mock_render()(*args)
            ink = ink.copy()
            ink.putpixel((0,0),(0,0,0,0))
            ink.save(args[1]/'ink.png')
            return ink,effect,{'photoshopReopened':True}
        note = '画面保持不动，只调整 PSD 分组。'
        brief = dict(singleReview=True,revisionHollow=False,revision='底色改红色\n'+note,roundRevisionNote=note)
        checks,renderer,generate,prompts = self.produce(actions,brief=brief,base=self.photo,render=render)
        self.assertEqual([bool(i) for i in self.images],[False,True,False,True])
        self.assertIn('逐像素核对上版画面一致',prompts[1])
        self.assertNotIn('不用 unchangedReason',prompts[1])
        self.assertTrue(checks['layersOnlyRevision'] and checks['visualPassed'] and checks['photoshopReopened'])
        self.assertFalse(checks['requiresVisualAttention'])
        self.assertEqual(checks['revisionException'],actions[0]['unchangedReason'])
        self.assertIn('红色主体独立分组待制版',checks['flatVisualReview'])
        self.assertIn('红色主体分件已能单独编辑',checks['visualReview'])
        self.assertNotIn('revisionRegions',checks)
        renderer.assert_called_once()
        generate.assert_not_called()

    def layer_revision_fixture(self):
        base = self.root/'previous.png'
        psd = self.root/'previous.psd'
        metadata = PngImagePlugin.PngInfo()
        metadata.add_text('original', 'preserve original bytes')
        with Image.open(self.photo) as image:
            image.save(base, pnginfo=metadata)
            document = artist.PSDImage.new('RGB', image.size)
            document.create_pixel_layer(image, name='print')
            document.save(psd)
        note = '请把印花组里的文字单独拆一层，保留蒙版。'
        brief = dict(singleReview=True, revisionMode='layers', roundRevisionNote=note,
                     revision='上次要求：底色改红\n'+note, revisionFlatSha256=hashlib.sha256(base.read_bytes()).hexdigest())
        return dict(brief=brief, base=base, base_psd=psd)

    @patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'})
    def test_pinned_layer_revision_starts_at_layers_then_reviews_real_proof(self):
        self.check_pinned_layer_revision()

    def check_pinned_layer_revision(self):
        options = self.layer_revision_fixture()
        actions = self.combined_actions()[-2:]
        actions[-1]['inspection']['buyer'] = ['印花组内文字已单独拆层，保留原蒙版']
        def render(*args):
            ink,effect,_ = self.mock_render()(*args)
            return ink,effect,{'photoshopReopened':True}
        checks,renderer,generate,prompts = self.produce(actions,render=render,**options)
        self.assertEqual(len(prompts),2)
        self.assertIn('只改指定分层',prompts[0])
        self.assertIn('本轮仅核验已重开的 PSD',prompts[1])
        self.assertEqual((self.work/'effect.png').read_bytes(),options['base'].read_bytes())
        self.assertTrue(checks['layersOnlyRevision'] and checks['photoshopReopened'])
        self.assertTrue((self.work/'comparison.jpg').is_file())
        self.assertEqual(checks['generation'],[])
        renderer.assert_called_once()
        generate.assert_not_called()

    @patch.dict(os.environ, {'DISPATCH_SITE_URL':'http://127.0.0.1:5001'})
    def test_development_layer_return_locks_the_pinned_png(self):
        self.check_pinned_layer_revision()

    def test_prior_two_layer_plan_requires_unambiguous_background_and_instruction(self):
        note = '底色与元素分为两层，保持平面稿不变。'
        brief = dict(revisionMode='layers', roundRevisionNote=note)
        def plan():
            return artist.prior_two_layer_plan(brief, self.root)
        path = self.root/'previousPsdUrl.psd'
        doc = artist.PSDImage.new('RGB', (24,24))
        bg = doc.create_pixel_layer(Image.new('RGB',doc.size,'white'), name='base')
        from psd_tools.constants import Tag
        bg.name = '底色'
        bg._record.tagged_blocks.set_data(Tag.LAYER_ID, 5)
        doc.create_pixel_layer(Image.new('RGB',(10,10),'red'), name='art')
        doc.save(path)
        self.assertEqual(plan()[1]['hideForInk'],[5])
        for change in (dict(hollow=True),dict(roundRevisionNote='只改分层'),dict(revisionMode='artwork')):
            self.assertIsNone(artist.prior_two_layer_plan(brief | change,self.root))
        bg.opacity=100
        doc.save(path)
        self.assertIsNone(plan())

    def test_explicit_layer_revision_preserves_original_png_bytes_even_when_reencoded(self):
        options = self.layer_revision_fixture()
        actions = self.combined_actions()
        actions[0]['unchangedReason'] = '复用原画，仅拆出文字分层'
        actions[0]['inspection']['buyer'] = ['红色印花组的文字已核对位置，待制版分层']
        actions[-1]['inspection']['buyer'] = ['印花组内文字已单独拆层，保留原蒙版']
        def render(*args):
            ink,effect,_ = self.mock_render()(*args)
            return ink,effect,{'photoshopReopened':True}
        checks, renderer, generate, prompts = self.produce(actions, render=render, **options)
        self.assertNotEqual((self.work/'design/flat.png').read_bytes(), options['base'].read_bytes())
        self.assertEqual((self.work/'effect.png').read_bytes(), options['base'].read_bytes())
        self.assertEqual(checks['flatSha256'], options['brief']['revisionFlatSha256'])
        self.assertEqual(checks['generation'], [])
        self.assertTrue(checks['layersOnlyRevision'])
        self.assertIn('previousPsdUrl.psd', prompts[0])
        self.assertNotIn('按需付费生图', ''.join(prompts))
        generate.assert_not_called()
        renderer.assert_called_once()

    def test_explicit_layer_revision_refuses_generation_late_edits_or_invalid_sources(self):
        options = self.layer_revision_fixture()
        for i, (changes, message) in enumerate([
                ({}, '不允许重新生图'),
                ({'updates':brief_updates(('改个颜色', []))}, '收到新要求'),
                ({'base':None}, '缺少有效'), ({'base_psd':None}, '缺少有效'),
                ({'revision_images':[self.photo]}, '缺少有效'),
                ({'brief':dict(options['brief'],templateChanged=True)}, '缺少有效'),
                ({'brief':dict(options['brief'],revisionFlatSha256='0'*64)}, '缺少有效')]):
            self.work = self.root/f'0123456789abcdef-layer{i}'
            self.work.mkdir()
            with self.subTest(case=i), self.assertRaisesRegex(artist.Manual,message):
                self.produce([dict(action='generate')], **(options | changes))
        self.assertFalse(artist.layers_only_revision(dict(singleReview=True, revisionMode='artwork',
                                                         revision='画面不变，仅修改 PSD 分层。')))

    def test_combined_layers_only_discarded_on_supplement_or_annotation(self):
        note = '画面保持不动，只调整 PSD 分组。'
        action = dict(self.flat_action(),unchangedReason=note)
        for i,options in enumerate([dict(updates=brief_updates(('更换底色\n'+note+'\n右上角文字去掉',[]))),
                                    dict(revision_images=[self.photo])]):
            self.work = self.root/f'0123456789abcdef-supplement{i}'
            self.work.mkdir()
            brief = dict(singleReview=True,revision='更换底色\n'+note,roundRevisionNote=note)
            with self.subTest(case=i), self.assertRaisesRegex(artwork.ArtworkQuestion,'画面自检未通过'):
                self.produce([action],brief=brief,base=self.photo,**options)
            self.assertFalse(any(self.work.glob('self-check-*.json')))

    def test_combined_layers_only_refuses_changed_pixels_size_alpha_and_missing_inspection(self):
        brief = dict(singleReview=True,revision='只复核 PSD 分层，保留原画面')
        action = dict(self.flat_action(),unchangedReason='上版画面不动，只复核分层')
        directory = self.work/'files'
        directory.mkdir()
        before = self.root/'last.png'
        old = Image.new('RGBA',(48,64),'red')
        old.putpixel((0,0),(255,0,0,1))
        old.save(before)
        for size,pixel in [((48,64),(254,0,0,1)),((48,64),(255,0,0,0)),((47,64),(255,0,0,1))]:
            image = Image.new('RGBA',size,'red')
            image.putpixel((0,0),pixel)
            image.save(directory/'flat.png')
            for patch_action in (action,dict(self.flat_action(),regions=[[0,0,20,20]])):
                with self.assertRaisesRegex(artist.RevisionNeedsWork,'必须与上版完全一致'):
                    artist.submit_flat(self.work,directory,patch_action,self.photo,{'previousEffectUrl':before},brief,[],inspected=set())
        with self.assertRaisesRegex(artwork.ArtworkQuestion,'画面自检未通过'):
            self.produce([action,action],brief=brief,base=self.photo)
        self.assertFalse(any(self.work.glob('self-check-*.json')))

    def test_combined_layers_only_cannot_be_granted_by_artist_text_or_mixed_instructions(self):
        instruction = '画面不变，仅调整 PSD 分组'
        action = dict(self.flat_action(),unchangedReason=instruction)
        for i,note in enumerate(['','仅调整分组','保留画面','修改右上角文字',
                                 instruction+'，同时改掉错别字','去掉红色边线\n'+instruction]):
            self.work = self.root/f'0123456789abcdef-deny{i}'
            self.work.mkdir()
            with self.subTest(note=note), self.assertRaisesRegex(artwork.ArtworkQuestion,'画面自检未通过'):
                self.produce([action],base=self.photo,brief=dict(singleReview=True,revision=note))
            self.assertFalse(any(self.work.glob('self-check-*.json')))

    def test_combined_revision_preserves_changed_regions_and_verified_comparison(self):
        base = self.root/'old.png'
        old = Image.new('RGBA',(48,64),'red')
        old.paste('yellow',(4,4,16,16))
        old.paste('blue',(25,26,42,41))
        old.save(base)
        actions = self.combined_actions()
        actions[0]['regions'] = [[4,4,16,16],[25,26,42,41]]
        for action in (actions[0],actions[-1]):
            action['inspection']['buyer'] = ['左上黄色块和右下蓝色块均已改为红色']
        def render(*args):
            ink,effect,_ = self.mock_render()(*args)
            return ink,effect,{'photoshopReopened':True}
        brief = dict(singleReview=True,revision='将左上和右下色块改成红色')
        checks,_,_,_ = self.produce(actions,base=base,brief=brief,render=render)
        self.assertEqual(checks['revisionRegions'],2)
        self.assertNotIn('revisionException',checks)
        self.assertNotIn('layersOnlyRevision',checks)
        with Image.open(self.work/'comparison.jpg') as comparison, Image.open(self.work/'photoshop-3/comparison.jpg') as psd:
            self.assertGreater(comparison.height,psd.height)

    def test_combined_custom_psd_retry_keeps_buyer_note_and_one_final_review_in_local_history(self):
        from thread_history import history
        jobs = self.root/'jobs'
        jobs.mkdir()
        sample = Image.new('RGBA',(48,64),'red')
        sample.paste('blue',(30,4,42,12))
        sample.save(self.photo)
        template = self.root/'buyer.psd'
        doc = artist.PSDImage.new('RGB',sample.size)
        old = doc.create_pixel_layer(Image.new('RGBA',sample.size,'yellow'),name='Old sample')
        doc.create_group([old],name='Print')
        doc.save(template)
        order = dict(id='order',orderNumber='DP12345678',title='实底自定义模板',material='通用',deliveryHours=3,
                     sourceImageUrl='source',createdAt='2026-12-24',hollow=False,note='右上蓝色方块单独一层，不要镂空',
                     customTemplate=True,templateRequired=True,templateName='分组.psd')
        job = dict(jobId='job',order=order,flatStage='preview',singleReview=True,templateUrl='template',revisionNote='按我的模板分组。 ')
        site = Mock(origin=urlsplit('https://example.test'))
        site.fetch.side_effect = lambda url,*args: template if url=='template' else self.photo
        site.upload.side_effect = lambda kind,*args: 'submitted-'+kind
        site.action.side_effect = lambda name,**kw: (dict(version=kw['version'],flatStage='preview',singleReview=True)
                                                     if name=='brief' else dict(status='review',success=True))
        flat,_,_,finish = self.combined_actions()
        flat['inspection']['buyer'] = ['实底填满无镂空，右上方块按模板待拆层']
        finish['inspection']['buyer'] = ['实底填满无镂空，右上蓝色方块已在 Print/Blue 独立可编辑']
        proof = dict(action='proof_psd',file='native.psd')
        actions = iter([flat,flat,proof,proof,finish])
        prompts = []
        def invoke(cli,project,directory,prompt,*args):
            prompts.append(prompt)
            action = next(actions)
            if action is flat:
                sample.save(directory/'flat.png')
                flat_check.prepare(directory,[[0,0,0,20,25,0,0,20,25]])
            if action is proof:
                draft = artist.PSDImage.new('RGB',sample.size)
                base = draft.create_pixel_layer(Image.new('RGBA',sample.size,'red'),name='Base')
                spot = draft.create_pixel_layer(Image.new('RGBA',(12,8),'blue'),name='Blue',left=30,top=4)
                draft.create_group([base,spot],name='Print')
                draft.save(directory/'native.psd')
            (directory/'action.json').write_text(json.dumps(action))
        def reopen(folder,*args,**kwargs):
            if len(prompts)==3:
                raise artwork.PhotoshopUnavailable('测试中断：制版暂不可用')
            reopened = artist.PSDImage.open(folder/'draft.psd')
            effect = reopened.composite(ignore_preview=True).convert('RGBA')
            effect.save(folder/'effect.png')
            effect.save(folder/'ink.png')
            return effect,effect,dict(photoshopReopened=True,layers=[layer.name for layer in reopened[0]])
        with patch.dict('os.environ',{'DISPATCH_CODEX_PROJECT':str(self.root)}), \
             patch.object(artist,'trial_snapshot',return_value=self.root/'snapshot'), \
             patch.object(artist,'configuration',return_value=(self.root,'codex')), \
             patch.object(artist,'project_workflow',return_value=(None,0)), \
             patch.object(artist,'invoke',side_effect=invoke), patch.object(artist,'photoshop',side_effect=reopen), \
             patch.object(artist,'generate_for_order') as generate:
            for attempt,version in ((1,3),(2,5)):
                task = dict(job,attempt=attempt,version=version,lease='lease-'+str(attempt))
                ok = worker.run_job(site,task,jobs,record_trial=True,scoped_trial=True)
                self.assertEqual(ok,attempt==2,prompts[-1][-490:])
        generate.assert_not_called()
        self.assertTrue(all('本单为合并送审' in prompt and '当前只做平面预审' not in prompt for prompt in prompts))
        self.assertIn('恢复本单同一要求下的自检锁定稿',prompts[3])
        self.assertEqual([call.args[0] for call in site.action.call_args_list if call.args[0] in ('fail','flat','submit')],['fail','submit'])
        self.assertEqual([call.args[0] for call in site.upload.call_args_list],['effect','psd','comparison'])
        payload = site.action.call_args.kwargs
        self.assertEqual(payload['briefVersion'],5)
        self.assertEqual(payload['briefNoteHash'],hashlib.sha256(job['revisionNote'].encode()).hexdigest())
        self.assertEqual(payload['checks']['layers'],['Base','Blue'])
        self.assertTrue(payload['checks']['templateApplied'])
        self.assertEqual(payload['checks']['templateSha256'],hashlib.sha256(template.read_bytes()).hexdigest())
        self.assertIn('实底填满无镂空',payload['checks']['flatVisualReview'])
        self.assertIn('Print/Blue',payload['checks']['visualReview'])
        rows = history(jobs,number=order['orderNumber'])
        self.assertEqual([(r['attempt'],r['status'],r['flatStage']) for r in rows],[(2,'review',None),(1,'failed',None)])
        self.assertNotIn(order['note'],json.dumps(rows,ensure_ascii=False))

    def staged_revision(self):
        old = self.root/'0123456789abcdef-previous'
        design = old/'design'
        design.mkdir(parents=True)
        (old/'status.txt').write_text('Codex 本步骤累计达到 60 分钟上限')
        stage = old/'verified-revision'
        stage.mkdir()
        files = dict(photo=['photo-0.png'],attachment=[],annotation=[],previousEffectUrl='previousEffectUrl.png')
        for name in ('photo-0.png','previousEffectUrl.png'):
            Image.open(self.photo).save(design/name)
        order = design/'order.json'
        order.write_text(json.dumps(dict(brief={'revision':'改色'},inputs=files)))
        image = Image.new('RGBA',(48,64),'blue')
        image.save(stage/'flat.png')
        regions = [[0,0,20,20]]
        proof,_ = artist.revision_proof(artist.raster(self.photo),image,dict(regions=regions))
        proof.save(stage/'revision-check.jpg',quality=95,subsampling=0)
        digest = lambda path: hashlib.sha256(path.read_bytes()).hexdigest()
        record = dict(order=digest(order),assets={'flat.png':digest(stage/'flat.png')},passed=True,
                      proof=digest(stage/'revision-check.jpg'),regions=regions,summary='改色',reviewPoints=[dict(text='复核蓝色')])
        (stage/'verified-revision.json').write_text(json.dumps(record))
        return stage,record

    def resume_revision(self, note='改色', updates=lambda:None):
        with patch.object(artist,'configuration',return_value=(self.root,'codex')), \
             patch.object(artist,'invoke',side_effect=AssertionError), \
             patch.object(artist,'generate_for_order',side_effect=AssertionError):
            return artist.produce(self.work,[self.photo],[],None,{'previousEffectUrl':self.photo},
                                  dict(flatStage='preview',revision=note),Mock(),updates=updates)

    def test_checked_revision_recomputes_proof_and_never_self_approves(self):
        stage,record = self.staged_revision()
        checks = self.resume_revision()
        self.assertTrue(checks['resumedRevision'])
        self.assertFalse(checks['visualPassed'])
        self.assertEqual(checks['revisionRegions'],1)
        self.assertEqual(checks['generation'],[])
        self.assertEqual((self.work/'effect.png').read_bytes(),(stage/'flat.png').read_bytes())
        self.assertEqual((self.work/'revision-check.jpg').read_bytes(),(stage/'revision-check.jpg').read_bytes())

    def test_checked_revision_stops_on_changed_inputs_assets_or_proof(self):
        import shutil
        for case in ('note','update','photo','flat','regions','same','action','link','proof'):
            with self.subTest(case=case):
                stage,record = self.staged_revision()
                if case=='photo':
                    (stage.parent/'design/photo-0.png').write_bytes(b'changed')
                if case=='flat':
                    (stage/'flat.png').write_bytes(b'changed')
                if case=='regions':
                    record['regions']=[[3,3,40,9]]
                if case=='same':
                    shutil.copyfile(self.photo,stage/'flat.png')
                    record['assets']['flat.png']=hashlib.sha256(self.photo.read_bytes()).hexdigest()
                if case=='action':
                    (stage/'action.json').write_bytes(b'{}')
                    record['assets']['action.json']=hashlib.sha256(b'{}').hexdigest()
                if case=='link':
                    (stage/'extra.png').symlink_to(self.photo)
                    record['assets']['extra.png']=hashlib.sha256(self.photo.read_bytes()).hexdigest()
                if case=='proof':
                    (stage/'revision-check.jpg').write_bytes(b'changed')
                (stage/'verified-revision.json').write_text(json.dumps(record))
                with self.assertRaises(artist.Manual):
                    self.resume_revision('补字' if case=='note' else '改色',lambda: ('更新',[]) if case=='update' else None)
                self.assertFalse((self.work/'effect.png').exists())
                shutil.rmtree(self.work/'design')
                shutil.rmtree(stage.parent)

    def test_checked_psd_recovery_is_bound_to_inputs_and_never_self_approves(self):
        old = self.root/'0123456789abcdef-previous'
        design = old/'design'
        design.mkdir(parents=True)
        files = dict(photo=['photo-0.png'],attachment=[],annotation=[],flatReference='flatReference.png')
        for name in ('photo-0.png','flatReference.png'):
            Image.open(self.photo).save(design/name)
        (design/'order.json').write_text(json.dumps(dict(brief={'flatStage':'approved'},inputs=files)))
        (old/'status.txt').write_text('Codex 本步骤累计达到 60 分钟上限')
        psd = old/'verified.psd'
        psd.write_bytes(b'mock PSD')
        record = dict(sha256=hashlib.sha256(psd.read_bytes()).hexdigest(),hideForInk=[50],summary='核对独立文字图层')
        (old/'verified-proof.json').write_text(json.dumps(record))
        checks, renderer, generate, prompts = self.produce([],stage='approved',render=self.mock_render())
        self.assertFalse(checks['visualPassed'])
        self.assertTrue(checks['resumedRender'])
        self.assertIn('核对独立文字图层',checks['visualReview'])
        self.assertEqual(renderer.call_args.args[2]['hideForInk'],[50])
        self.assertEqual(prompts,[])
        generate.assert_not_called()
        self.work.rename(self.root/'completed-recovery')
        psd.write_bytes(b'changed')
        self.work=self.root/'0123456789abcdef-changed'
        self.work.mkdir()
        with self.assertRaisesRegex(artist.Manual,'核验稿'):
            self.produce([],stage='approved',render=self.mock_render())
        self.work.rename(self.root/'hash-rejected')
        Image.new('RGBA',(48,64),'blue').save(design/'photo-0.png')
        self.work=self.root/'0123456789abcdef-new'
        self.work.mkdir()
        checks,renderer,_,_=self.produce([{'action':'render'},{'action':'finish','passed':True,'summary':'新稿'}],stage='approved',render=self.mock_render())
        self.assertNotIn('resumedRender',checks)

    def test_low_space_waits_without_regeneration_and_keeps_placement(self):
        self.space.side_effect = [artwork.PlateSpaceLow('空间不足'),None]
        wait = Mock(return_value=False)
        progress = []
        with patch.object(artist,'template_format',return_value=('.psd',(48,64))), \
             patch.object(artist,'write_template_layers'), \
             patch.object(artist,'approved_placement',return_value={'action':'render'}):
            checks,renderer,generate,prompts = self.produce([{'action':'finish','passed':True,'summary':'完成'}],
                stage='approved',render=self.mock_render(),template=self.photo,wait=wait,progress=progress.append)
        wait.assert_called_once_with(30)
        self.assertIn('photoshop_wait',progress)
        self.assertEqual(renderer.call_args.args[0],self.work/'design/flat-assets')
        self.assertTrue(checks['reusedPlacement'])
        self.assertEqual(len(prompts),1)
        renderer.assert_called_once()
        generate.assert_not_called()

    def test_personal_documents_pause_before_copy_and_resume_same_plate_without_generation(self):
        wait, progress = Mock(return_value=False), []
        self.idle.side_effect = [artwork.PhotoshopBusy(), artwork.PhotoshopBusy(), None]
        _, renderer, generate, prompts = self.produce([{'action':'render'}, {'action':'finish', 'passed':True,'summary':'完成'}],
            stage='approved', render=self.mock_render(), wait=wait, progress=progress.append)
        self.assertEqual(len(list(self.work.glob('photoshop-*'))), 1)
        self.assertIn('photoshop_wait', progress)
        self.assertEqual(wait.call_count, 2)
        self.assertEqual([call.kwargs for call in self.idle.call_args_list], [{'active_only': True}] * 3)
        self.assertEqual(len(prompts), 2)
        renderer.assert_called_once()
        generate.assert_not_called()

    def test_user_quitting_photoshop_during_plate_wait_does_not_restart_it(self):
        def probe(*, active_only):
            self.assertTrue(active_only)
            if self.idle.call_count == 1:
                raise artwork.PhotoshopBusy()
            raise artwork.PhotoshopUnavailable('已退出')
        self.idle.side_effect = probe
        wait = Mock(return_value=False)
        with self.assertRaisesRegex(artwork.PhotoshopUnavailable, '已退出'):
            self.produce([{'action':'render'}], stage='approved', wait=wait, render=AssertionError())
        wait.assert_called_once_with(30)
        self.assertFalse(list(self.work.glob('photoshop-*')))

    def test_mid_probe_race_discards_only_unstarted_temporary_copies(self):
        prior = self.work/'photoshop-0'
        prior.mkdir()
        (prior/'draft.psd').write_bytes(b'previous')
        def prepare(directory, attempt, *args):
            if attempt.name == 'photoshop-1':
                (attempt/'order-template.psd').write_bytes(b'copy')
                raise artwork.PhotoshopBusy()
            return self.mock_render()(directory, attempt, *args)
        def wait(seconds):
            self.assertEqual(seconds, 30)
            self.assertFalse((self.work/'photoshop-1').exists())
            self.assertEqual((prior/'draft.psd').read_bytes(), b'previous')
            return False
        _, renderer, generate, prompts = self.produce([{'action':'render'}, {'action':'finish', 'passed':True,'summary':'完成'}],
            stage='approved', render=prepare, wait=wait)
        self.assertEqual(renderer.call_count, 2)
        self.assertEqual(len(prompts), 2)
        generate.assert_not_called()

    def test_user_opens_photoshop_after_probe_and_buyer_updates_before_resume(self):
        progress = []
        updates = brief_updates(None, ('新要求', []))
        with self.assertRaisesRegex(artist.Manual, '新稿待核对'):
            self.produce([{'action':'render'}, {'action':'blocked','reason':'新稿待核对'}], stage='approved',
                         progress=progress.append, updates=updates, wait=lambda _: False,
                         render=artwork.PhotoshopBusy())
        self.assertIn('photoshop_wait', progress)
        self.assertFalse((self.work/'draft.psd').exists())
        self.assertEqual(json.loads((self.work/'design/order.json').read_bytes())['brief']['revision'], '新要求')

    def test_busy_is_bounded_but_an_ambiguous_automation_exit_is_not_replayed(self):
        with patch.object(artist, 'PLATE_WAIT_SECONDS', 0), self.assertRaisesRegex(artwork.PhotoshopUnavailable,'等待超时'):
            self.produce([{'action':'render'}],stage='approved',render=artwork.PhotoshopBusy(),wait=Mock(side_effect=AssertionError))
        self.work = self.root/'0123456789abcdef-error'
        self.work.mkdir()
        with self.assertRaisesRegex(artwork.PhotoshopUnavailable, '自动化超时'):
            self.produce([{'action':'render'}], stage='approved', render=artwork.PhotoshopUnavailable('自动化超时'),
                         wait=Mock(side_effect=AssertionError))

    def test_new_feedback_cancels_waiting_plate(self):
        self.space.side_effect = artwork.PlateSpaceLow('空间不足')
        updates = brief_updates(None,('新要求',[]))
        with self.assertRaisesRegex(artist.Manual,'新稿待核对'):
            self.produce([{'action':'render'},{'action':'blocked','reason':'新稿待核对'}],stage='approved',
                         updates=updates,wait=lambda _:False,render=AssertionError())
        brief = json.loads((self.work/'design/order.json').read_text())['brief']
        self.assertEqual((brief['flatStage'],brief['revision']),('preview','新要求'))
        self.assertFalse((self.work/'draft.psd').exists())

    def test_low_space_wait_is_bounded_and_interruptible(self):
        self.space.side_effect = artwork.PlateSpaceLow('空间不足')
        with patch.object(artist,'PLATE_WAIT_SECONDS',0), self.assertRaisesRegex(artwork.PhotoshopUnavailable,'等待超时'):
            self.produce([{'action':'render'}],stage='approved',wait=Mock(side_effect=AssertionError))
        self.work = self.root/'0123456789abcdef-stop'
        self.work.mkdir()
        with self.assertRaisesRegex(artwork.PhotoshopUnavailable,'制作端停止'):
            self.produce([{'action':'render'}],stage='approved',wait=lambda _:True)

    def test_check_again_under_lock_before_starting_photoshop(self):
        with patch('artwork.Path.home',return_value=self.root), patch('artwork.subprocess.run') as ps, \
             patch('artwork.shutil.disk_usage',return_value=Mock(free=6*1024**3)):
            with self.assertRaisesRegex(artwork.PlateSpaceLow,'6.0 GiB'):
                artwork.photoshop(self.work,{},project_review=True)
            ps.assert_not_called()

    def test_photoshop_storage_errors_do_not_trigger_artwork_repairs(self):
        for message in ('不能完成命令，因为暂存盘已满。', 'The scratch disks are full.',
                        '无法打开文件，因为打开选项不正确 (line 11)'):
            with self.subTest(message=message), patch('artwork.shutil.disk_usage',return_value=Mock(free=6*1024**3)):
                (self.work/'ps-error.txt').write_text(message+' /private/test-path')
                error=artwork.photoshop_failure(self.work)
                self.assertIsInstance(error,artwork.PhotoshopUnavailable)
                self.assertIn('暂存盘',str(error))
                self.assertNotIn('/private',str(error))
        with self.assertRaises(artwork.PhotoshopUnavailable):
            self.produce([{'action':'render'}],stage='approved',render=error)

    def test_open_error_alone_does_not_imply_full_disk(self):
        (self.work/'ps-error.txt').write_text('无法打开文件，因为打开选项不正确 (line 11)')
        with patch('artwork.shutil.disk_usage',return_value=Mock(free=80*1024**3)):
            self.assertNotIsInstance(artwork.photoshop_failure(self.work),artwork.PhotoshopUnavailable)

    def test_approved_render_pixel_difference_cannot_finish(self):
        with self.assertRaisesRegex(artist.Manual,"已确认平面稿不一致.*颜色差异范围"):
            self.produce([{"action":"render"}]*3,
                         stage="approved",render=self.mock_render(different=True))
        self.assertFalse((self.work / "draft.psd").exists())

    @patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'})
    def test_same_reopened_mismatch_stops_before_third_render(self):
        flat,_,render,_ = self.combined_actions()
        with self.assertRaisesRegex(artist.Manual,'停止重复制版'):
            self.combined_produce([flat,flat,render,render],mismatch=True)
        self.assertEqual(len(list(self.work.glob('photoshop-*'))),2)
        self.assertTrue((self.work/'effect.png').is_file())
        self.assertFalse((self.work/'draft.psd').exists())

    @patch.dict(os.environ, {'DISPATCH_PRODUCTION_STATION':'1'})
    def test_export_mismatch_is_not_a_buyer_question(self):
        flat,_,render,_ = self.combined_actions()
        issue = dict(action='blocked',reason='重开有像素不同，RGB 值变化',nextStep='请决定图像配置文件')
        callback = Mock(return_value=None)
        with self.assertRaisesRegex(artist.Manual,'请制作端核对色域'):
            self.combined_produce([flat,flat,render,issue],mismatch=True,on_blocked=callback)
        callback.assert_called_once()
        self.assertNotIsInstance(callback.call_args.args[0],artwork.ArtworkQuestion)

    def test_difference_goes_to_repair_before_finish_and_requires_new_proof(self):
        attempts = iter([self.mock_render(True),self.mock_render()])
        checks,renderer,generate,prompts = self.produce([
            {'action':'render'}, {'action':'proof_psd'},
            self.inspected({'action':'finish','passed':True,'summary':'已复查独立分层'})],
            stage='approved',render=lambda *args:next(attempts)(*args))
        self.assertIn('可见颜色差异范围 (0, 0, 48, 64)',prompts[1])
        self.assertIn('目审',prompts[2])
        self.assertTrue(checks['visualPassed'])
        self.assertEqual(renderer.call_count,2)
        generate.assert_not_called()

    def test_white_plate_checks_reopened_channel_not_just_input(self):
        reference = self.work/'white.png'
        output = self.work/'white-reopened.png'
        mask = Image.linear_gradient('L')
        mask.save(reference)
        with self.assertRaisesRegex(artist.Manual,'白墨'):
            artwork.check_white_plate(reference,output)
        for bad in [mask.crop((0,0,128,128)),mask.transpose(Image.Transpose.FLIP_TOP_BOTTOM)]:
            bad.save(output)
            with self.assertRaisesRegex(artist.Manual,'白墨'):
                artwork.check_white_plate(reference,output)
        mask.save(output)
        artwork.check_white_plate(reference,output)
        mask.putpixel((45,64),63)
        mask.save(output)
        with self.assertRaisesRegex(artist.Manual,'白墨'):
            artwork.check_white_plate(reference,output)

    def test_white_mask_gray_values_survive_without_converting_print_layers(self):
        directory = self.work/'design'
        directory.mkdir()
        mask = Image.linear_gradient('L').convert('RGBA')
        mask.save(directory/'mask.png')
        plan = dict(action='render',size=[256,256],white='mask.png',substrate='mask.png',
                    groups=[dict(origin=[0,0],name='印刷',layers=[dict(at=[0,0],name='印花',file='mask.png')])])
        with patch.object(artist,'photoshop') as ps:
            artist.render(directory,self.work,plan,None,True)
            spec=ps.call_args.args[1]
            with Image.open(spec['white']) as out, Image.open(spec['preview']) as preview:
                self.assertEqual(out.mode,'L')
                self.assertEqual(out.tobytes(),mask.getchannel('R').tobytes())
                self.assertEqual(preview.mode,'RGBA')
            plan['size']=[256,255]
            with self.assertRaisesRegex(artist.Manual,'白墨参考图'):
                artist.render(directory,self.work,plan,None,True)
            ps.assert_called_once()

    def test_rgb_change_with_equal_alpha_and_canvas_size_change_are_rejected(self):
        for image in (Image.new("RGBA",(48,64),"blue"), Image.new("RGBA",(47,64),"red")):
            with self.assertRaises(artist.Manual):
                artist.verify_approved_flat(self.photo,image)
        artist.verify_approved_flat(self.photo,Image.new("RGBA",(48,64),"red"))

    def test_only_fully_transparent_rgb_can_change_during_psd_export(self):
        art = Image.new('RGBA', (4, 4), (0, 0, 0, 0))
        art.putpixel((1, 1), (42, 44, 46, 1))
        art.save(self.photo)
        art.putpixel((0, 0), (255, 255, 255, 0))
        artist.verify_approved_flat(self.photo, art)
        for pixel in ((43, 44, 46, 1), (42, 44, 46, 0), (42, 44, 46, 2)):
            art.putpixel((1, 1), pixel)
            with self.assertRaises(artist.Manual):
                artist.verify_approved_flat(self.photo, art)

    def test_plate_review_reports_exact_small_rgb_deltas_without_allowing_them(self):
        image = Image.new('RGBA', (8, 6), (35, 15, 11, 255))
        image.putpixel((0, 0), (1, 2, 3, 0))
        image.save(self.photo)
        image.putpixel((0, 0), (4, 5, 6, 0))
        image.putpixel((4, 3), (34, 15, 11, 255))
        with self.assertRaises(artist.Manual) as err:
            artist.verify_approved_flat(self.photo, image)
        self.assertIn('1 个像素',str(err.exception))
        self.assertIn('(4, 3) RGB (35, 15, 11) → (34, 15, 11)',str(err.exception))
        self.assertIn('叠色',str(err.exception))
        image.putpixel((6, 4), (0, 0, 0, 255))
        with self.assertRaises(artist.Manual) as err:
            artist.verify_approved_flat(self.photo, image)
        self.assertIn('2 个像素',str(err.exception))
        self.assertNotIn('叠色',str(err.exception))
        image.putpixel((1, 1), (35, 15, 11, 254))
        with self.assertRaisesRegex(artist.Manual, '透明度差异范围'):
            artist.verify_approved_flat(self.photo, image)

    def test_large_effect_upload_keeps_original_png_bytes(self):
        large = self.root / "large.png"
        Image.new("RGBA",(2100,2100),"red").save(large,compress_level=0)
        self.assertGreater(large.stat().st_size,15*worker.MIB)
        expected = hashlib.sha256(large.read_bytes()).hexdigest()
        site = worker.Site.__new__(worker.Site)
        site.client = Mock()
        captured = {}
        def post(endpoint, data, files):
            filename, stream, mime = files["file"]
            captured.update(filename=filename,mime=mime,digest=hashlib.sha256(stream.read()).hexdigest())
            response = Mock()
            response.json.return_value = {"key":"original-effect"}
            return response
        site.client.post.side_effect = post
        self.assertEqual(site.upload("effect",large,{"jobId":"job","lease":"lease"}),"original-effect")
        self.assertEqual(captured,{"filename":"large.png","mime":"image/png","digest":expected})

    def test_new_brief_during_psd_work_discards_verification_and_returns_flat(self):
        updates = brief_updates(None,("修改镜头遮挡处",[]))
        revised = self.flat_action() | {'regions':[[1,1,12,12]]}
        def paint(workdir):
            with Image.open(workdir/'flat.png') as image:
                image.putpixel((5,5),(255,255,255,255))
                image.save(workdir/'flat.png')
        checks, renderer, generate, prompts = self.produce([
            {"action":"render"}, {"action":"finish","passed":True,"summary":"过期核验"}, revised, revised],
            stage="approved",updates=updates,render=self.mock_render(),paint=paint)
        self.assertTrue(checks["flatPreview"])
        renderer.assert_called_once()
        self.assertFalse(checks['visualPassed'])
        self.assertIn('变化很小',checks['reviewPoints'][0]['text'])
        generate.assert_not_called()
        self.assertFalse((self.work / "draft.psd").exists())
        self.assertIn("当前只做平面预审",prompts[-1])

    def test_renew_survives_short_disconnect_but_stops_on_revocation(self):
        renew = Mock(side_effect=[worker.httpx.ReadTimeout('timeout')]*4+[None])
        with patch.object(worker.time,'sleep') as sleep:
            worker.retry_renewal(renew)
        self.assertEqual(renew.call_count,5)
        self.assertEqual(sleep.call_count,4)
        for status in (403,409,410):
            response=worker.httpx.Response(status,request=worker.httpx.Request('POST','https://example.test'))
            renew = Mock(side_effect=response.raise_for_status)
            with self.assertRaises(worker.httpx.HTTPStatusError):
                worker.retry_renewal(renew)
            renew.assert_called_once()

    def test_renew_transient_gateway_errors_are_bounded(self):
        response=worker.httpx.Response(503,request=worker.httpx.Request('POST','https://example.test'))
        renew=Mock(side_effect=response.raise_for_status)
        with patch.object(worker.time,'sleep') as sleep, self.assertRaises(worker.httpx.HTTPStatusError):
            worker.retry_renewal(renew)
        self.assertGreater(renew.call_count,3)
        self.assertLess(sum(c.args[0] for c in sleep.call_args_list)+8*renew.call_count,180)

    def test_missing_project_in_scoped_psd_never_falls_back_to_an_image_workflow(self):
        site = Mock()
        job = {'jobId': 'job', 'lease': 'lease', 'flatStage': 'approved', 'order': {}}
        with patch.dict('os.environ', {'DISPATCH_CODEX_PROJECT': ''}), patch.object(worker, 'produce') as fallback:
            self.assertFalse(worker.run_job(site, job, self.root, scoped_trial=True))
        fallback.assert_not_called()
        site.fetch.assert_not_called()
        site.upload.assert_not_called()
        self.assertEqual(site.action.call_args.args, ('fail',))
        self.assertIn('缺少画师项目配置', site.action.call_args.kwargs['reason'])

    def transport(self, stage, change_brief=False, previous_url=None, corrupt=False, custom=False, revision_hollow=None, stale=False, template_changed=False,
                  *, scoped_trial=False, brief_response=None, submit_status='review', expect_failure=False,
                  brief_errors=(), revoke_after_read=False, combined=False, checks_override=None, revision=None):
        site = Mock()
        site.origin = urlsplit("https://example.test")
        events = []
        errors = iter(brief_errors)
        def action(name, **values):
            events.append((name,values))
            if name == 'renew' and revoke_after_read and any(action == 'brief' for action, _ in events):
                raise self.gateway_error(409)
            if name == "brief":
                if error := next(errors, None):
                    raise error
                if brief_response is not None:
                    return brief_response
                return {"version":2, "note":"补全镜头区", "attachments":[], "flatStage":"preview"}
            if name in ('submit', 'flat'):
                return {'success':True, 'status':submit_status, 'version':values.get('version', 0) + 1}
            return {"status":"review"}
        site.action.side_effect = action
        def fetch(url, path, limit):
            path.write_bytes(b'corrupt' if corrupt and url=='flat' else self.photo.read_bytes())
            return path
        site.fetch.side_effect = fetch
        site.upload.side_effect = lambda kind,path,ownership: "uploaded-" + kind
        job = {"jobId":"job", "lease":"lease", "version":1, "flatStage":stage,
               "order":{"id":"order", "deliveryHours":24, "sourceImageUrl":"source",
                        "title":"测试", "material":"透明", "createdAt":"2026-12-14"}}
        if combined:
            job.update(singleReview=True,revisionNote='本单不镂空。  ')
        if revision:
            job.update(revision)
        if revision_hollow is not None:
            job['order'].update(hollow=not revision_hollow if stale else revision_hollow,revisionHollow=revision_hollow)
        if template_changed:
            job['templateChanged'] = True
        if custom:
            job['templateUrl']='buyer-psd'
            job['order'].update(customTemplate=True,templateName='四区定制.psd',note='眼白单独一层',hollowDetails='原底留空',
                                hollowAttachments=[dict(url='mask')],noteAttachments=[dict(url='note')])
        if stage == "approved":
            job.update(flatReferenceUrl="flat", previousEffectUrl=previous_url, flatReferenceKey="original-effect",
                       flatComparisonKey="original-comparison",
                       flatSha256=hashlib.sha256(self.photo.read_bytes()).hexdigest())
        seen = {}
        def produce(work, sources, attachments, template, previous, brief, lease, **options):
            seen.update(brief=brief,work=work,template=template.name if template else None,attachments=[p.name for p in attachments])
            if previous_url:
                seen['distinct'] = not previous['flatReference'].samefile(previous['previousEffectUrl'])
            if change_brief:
                seen["update"] = options["updates"]()
                seen["stage"] = brief["flatStage"]
            for name in ("effect.png","comparison.jpg","draft.psd"):
                (work / name).write_bytes(b"mocked artifact")
            if job.get('revisionMode') == 'layers':
                shutil.copyfile(previous['previousEffectUrl'],work/'effect.png')
            if combined:
                return dict(singleReview=True,visualPassed=True,photoshopReopened=True,templateApplied=bool(template),
                            flatSha256=hashlib.sha256(b'mocked artifact').hexdigest()) | (checks_override or {})
            return {"flatPreview":brief["flatStage"] == "preview"}
        with patch.dict("os.environ", {"DISPATCH_CODEX_PROJECT":str(self.root)}), \
             patch.object(artist,"produce",side_effect=produce):
            options = {'on_flat_review':lambda version: seen.update(reviewed=version),
                       'on_requeued':lambda: seen.update(requeued=seen.get('requeued',0)+1)} if scoped_trial else {}
            accepted = worker.run_job(site,job,self.root,scoped_trial=scoped_trial,**options)
        failed = corrupt or stale or stage is None or expect_failure
        self.assertEqual(any(name == "fail" for name, _ in events), failed, events)
        self.assertIs(accepted, not failed and submit_status == 'review')
        return site, events, seen

    def test_combined_transport_uploads_three_files_for_one_review_and_pins_the_exact_note(self):
        site,events,seen = self.transport('preview',combined=True,scoped_trial=True)
        self.assertTrue(seen['brief']['singleReview'])
        self.assertNotIn('reviewed',seen)
        self.assertEqual([event for event,_ in events if event in ('submit','flat')],['submit'])
        payload = next(value for event,value in events if event=='submit')
        self.assertEqual(payload['briefVersion'],1)
        self.assertEqual(payload['briefNoteHash'],hashlib.sha256('本单不镂空。  '.encode()).hexdigest())
        self.assertEqual(site.upload.call_count,3)
        for name in ('effect','comparison','psd'):
            self.assertEqual(payload[name+'Key'],'uploaded-'+name)

    def test_combined_transport_preflights_psd_before_effect(self):
        with patch.object(worker,'check_review_size',side_effect=worker.Manual('PSD 过大')) as guard:
            site,events,seen = self.transport('preview',combined=True,expect_failure=True)
        guard.assert_called_once_with('psd',seen['work']/'draft.psd')
        site.upload.assert_not_called()
        self.assertNotIn('submit',[name for name,_ in events])

    def test_combined_transport_uses_only_valid_current_round_and_hashes_entire_note(self):
        current = '不改画面，仅复核 PSD 分组。'
        history = '底色改成红色\n'+current
        for note,attachments,expected in [(history,[],True),(history+'\n加描边',[],False),(history,[{'url':'annotation'}],False)]:
            revision = dict(roundRevisionNote=current,revisionNote=note,revisionAttachments=attachments)
            _,events,seen = self.transport('preview',combined=True,revision=revision)
            self.assertEqual(seen['brief']['revision'],note)
            self.assertEqual(artist.layers_only_revision(seen['brief']),expected)
            payload = next(value for event,value in events if event=='submit')
            self.assertEqual(payload['briefNoteHash'],hashlib.sha256(note.encode()).hexdigest())

    def test_layer_capability_only_sent_on_supported_claims(self):
        site = worker.Site.__new__(worker.Site)
        site.client = Mock()
        for action, single, expected in [('claim',True,True),('claimOrder',True,True),('claim',False,None),
                                         ('claimOrder',False,None),('brief',True,None)]:
            site.action(action,singleReview=single)
            self.assertIs(site.client.post.call_args.kwargs['json'].get('layerRevision'),expected)

    def test_layer_revision_transport_rechecks_original_and_version_before_upload(self):
        note = '请将右下角文字独立成层。'
        digest = hashlib.sha256(self.photo.read_bytes()).hexdigest()
        revision = dict(revisionMode='layers',roundRevisionNote=note,revisionNote='之前改了颜色\n'+note,
                        previousEffectUrl='last',previousPsdUrl='last-psd',flatSha256=digest)
        checks = dict(layersOnlyRevision=True, generation=[], flatSha256=digest)
        receipt = dict(singleReview=True,flatStage='preview',version=1)
        site, events, seen = self.transport('preview',combined=True,revision=revision,
                                            checks_override=checks,brief_response=receipt)
        self.assertEqual(seen['brief']['revisionMode'],'layers')
        self.assertEqual(seen['brief']['roundRevisionNote'],note)
        self.assertEqual([name for name,_ in events if name in ('brief','submit')],['brief','submit'])
        self.assertEqual(site.upload.call_count,3)
        for job, result, brief in [({'revisionMode':'bad'},{},{}), ({'previousPsdUrl':None},{},{}),
                ({'flatSha256':'0'*64},{},{}), ({'roundRevisionNote':'另一个要求'},{},{}),
                ({'revisionAttachments':[{'url':'annotation'}]},{},{}), ({'templateChanged':True},{},{}),
                ({},{'generation':[{'model':'unexpected'}]},{}), ({},{'layersOnlyRevision':False},{}),
                ({},{'flatSha256':'0'*64},{}), ({},{},{'version':2}), ({},{},{'note':'改画面'})]:
            with self.subTest(job=job,result=result,brief=brief):
                site, _, _ = self.transport('preview',combined=True,revision=revision|job,checks_override=checks|result,
                                             brief_response=receipt|brief,expect_failure=True)
                site.upload.assert_not_called()

    def test_combined_transport_rejects_stage_drift_flat_only_missing_or_invalid_checks(self):
        for changes in ({'flatPreview':True},{'photoshopReopened':False},{'visualPassed':False},{'requiresVisualAttention':True},
                        {'flatSha256':'0'*64},{'singleReview':False}):
            with self.subTest(changes=changes):
                site,_,_ = self.transport('preview',combined=True,checks_override=changes,expect_failure=True)
                site.upload.assert_not_called()
        site,_,_ = self.transport('preview',combined=True,custom=True,checks_override={'templateApplied':False},expect_failure=True)
        site.upload.assert_not_called()
        for response in ({'flatStage':'preview','version':1},
                         {'flatStage':'approved','version':1,'singleReview':True}):
            site,_,_ = self.transport('preview',combined=True,brief_response=response,change_brief=True,expect_failure=True)
            site.upload.assert_not_called()
        site,_,seen = self.transport('approved',combined=True,expect_failure=True)
        self.assertFalse(seen)
        site.fetch.assert_not_called()

    def test_combined_stale_receipt_is_not_a_review_or_a_flat_watch(self):
        _,_,seen = self.transport('preview',combined=True,scoped_trial=True,submit_status='queued')
        self.assertEqual(seen['requeued'],1)
        self.assertNotIn('reviewed',seen)

    @staticmethod
    def gateway_error(status):
        request = worker.httpx.Request('POST', 'https://example.test' + worker.ENDPOINT)
        return worker.httpx.HTTPStatusError('gateway', request=request, response=worker.httpx.Response(status, request=request))

    def test_brief_gateway_retry_renews_and_keeps_latest_buyer_reply(self):
        errors = [self.gateway_error(status) for status in (502, 503, 504)]
        with patch.object(worker.time, 'sleep') as sleep:
            site, events, seen = self.transport('preview', change_brief=True, scoped_trial=True, brief_errors=errors)
        self.assertEqual([c.args[0] for c in sleep.call_args_list], [1, 2, 4])
        names = [n for n, _ in events]
        start = names.index('brief')
        self.assertEqual(names[start:start+7], ['brief', 'renew']*3 + ['brief'])
        self.assertEqual(seen['update'], ('补全镜头区', []))
        self.assertEqual([v['version'] for n,v in events if n == 'flat'], [2])
        self.assertEqual(site.upload.call_count, 2)

    def test_scoped_plate_read_recovers_without_accepting_a_changed_approval(self):
        for changed in (False, True):
            with self.subTest(changed=changed), patch.object(worker.time, 'sleep'):
                site, events, _ = self.transport('approved', scoped_trial=True, expect_failure=changed,
                    brief_response={'flatStage':'approved', 'version':2 if changed else 1},
                    brief_errors=[self.gateway_error(502)])
                self.assertEqual([n for n, _ in events if n in ('brief', 'submit', 'fail')],
                                 ['brief', 'brief', 'fail' if changed else 'submit'])
                self.assertEqual(site.upload.call_count, int(not changed))

    def test_brief_retry_is_bounded_and_requires_current_lease(self):
        for errors, revoked, reads in [([self.gateway_error(502)]*4, False, 4),
                                      ([worker.httpx.ReadError('offline')], True, 1),
                                      ([worker.httpx.ConnectError('CERTIFICATE_VERIFY_FAILED')], False, 1),
                                      *[([self.gateway_error(code)], False, 1) for code in (401, 403, 409)]]:
            with self.subTest(error=errors[0], revoked=revoked), patch.object(worker.time, 'sleep'):
                site, events, _ = self.transport('preview', change_brief=True, scoped_trial=True,
                    expect_failure=True, brief_errors=errors, revoke_after_read=revoked)
                self.assertEqual([n for n, _ in events if n in ('brief', 'fail')], ['brief']*reads + ['fail'])
                site.upload.assert_not_called()

    def test_image_only_keeps_flat_checks_and_archives_exactly_the_png(self):
        site = Mock(origin=urlsplit('https://example.test'))
        site.action.return_value = {'success':True, 'version':1, 'status':'review'}
        site.fetch.return_value = self.photo
        site.upload.side_effect = lambda kind,path,owner: 'uploaded-' + kind
        job = {'jobId':'job','lease':'lease','version':1,'flatStage':'preview',
               'order':{'id':'order','imageOnly':True,'title':'成稿单','material':'通用','createdAt':'2026-12-14',
                        'deliveryHours':24,'sourceImageUrl':'source','hollow':True}}
        sample = Image.new('RGBA',(48,64),'red')
        sample.putpixel((0,0),(0,0,0,0))
        sample.save(self.photo)
        action = dict(self.flat_action(), observations=['左上红色边界形状与原照一致'])
        actions = iter([action,self.inspected(action)])
        def invoke(cli,project,directory,prompt,*args):
            self.assertTrue(json.loads((directory/'order.json').read_text())['brief']['imageOnly'])
            sample.save(directory/'flat.png')
            flat_check.prepare(directory,[[0,0,0,20,25,0,0,20,25]])
            (directory/'action.json').write_text(json.dumps(next(actions)))
        with patch.dict('os.environ',{'DISPATCH_CODEX_PROJECT':str(self.root)}), \
             patch.object(artist,'configuration',return_value=(self.root,'codex')), \
             patch.object(artist,'project_workflow',return_value=(None,0)), \
             patch.object(artist,'invoke',side_effect=invoke) as model, patch.object(artist,'render') as renderer:
            worker.run_job(site,job,self.root)
        renderer.assert_not_called()
        self.assertEqual(model.call_count,2)
        self.assertIn('买家只要高清成稿',model.call_args_list[0].args[3])
        self.assertNotIn('先读 template-layers.json',model.call_args_list[0].args[3])
        self.assertEqual([call.args[0] for call in site.upload.call_args_list],['effect','comparison'])
        self.assertEqual(site.action.call_args.args[0],'flat')
        self.assertTrue(site.action.call_args.kwargs['checks']['visualPassed'])
        work = site.upload.call_args_list[0].args[1].parent
        record = json.loads((work/'project-archive.json').read_text())
        self.assertIsNone(record['psdKey'])
        version = project_files.archive_version(self.root,work,record)
        self.assertFalse(list(version.glob('*.psd')))
        self.assertEqual(self.photo.read_bytes(),(version/'效果预览.png').read_bytes())

    def test_archive_never_treats_an_older_automatic_draft_as_the_latest_manual_delivery(self):
        site = Mock(origin=urlsplit('https://example.test'))
        record = dict(site=site.origin.geturl(),project=str(self.root),job='job',owner='order',
                      title='订单',material='通用',date='2026-12-20',imageOnly=True,effectKey='flat',psdKey=None)
        (self.work/'design').mkdir()
        for name in ('effect.png','comparison.jpg','checks.json'):
            (self.work/name).write_bytes(b'old')
        project_files.write_json(self.work/'project-archive.json',record)
        old = dict(jobId='job',deliveryVersion=0,effectKey='flat',psdKey=None)
        manual = dict(old,deliveryVersion=1,effectKey='manual')
        folder = self.root/'视觉设计'/'手机壳交付'/'订单_通用'
        def sync(*rows):
            site.action.return_value = {'deliveries':rows}
            project_files.sync_archives(site,self.root,self.root)
        sync(old,manual)
        self.assertFalse(folder.exists())
        sync(old)
        self.assertEqual((folder/'效果预览.png').read_bytes(),b'old')
        (folder/'保留文件').write_text('保留')
        sync(manual,old)
        warning = folder/'注意-网站已交付更新版本.txt'
        self.assertTrue(warning.is_file())
        self.assertEqual((folder/'效果预览.png').read_bytes(),b'old')
        self.assertEqual((folder/'.交付版本').read_text(),'0')
        sync(manual,dict(old,deliveryVersion=2),old)
        self.assertFalse(warning.exists())
        self.assertEqual((folder/'.交付版本').read_text(),'2')
        self.assertEqual((folder/'保留文件').read_text(),'保留')

    def test_windows_directory_replacement_restores_previous_delivery_if_publish_fails(self):
        target = self.root / "delivery"
        staged = self.root / "delivery-staged"
        target.mkdir()
        staged.mkdir()
        (target / "old.txt").write_text("old")
        (staged / "new.txt").write_text("new")
        replace = project_files.os.replace
        calls = 0

        def fail_publish_once(source, destination):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise OSError("simulated publish interruption")
            return replace(source, destination)

        with patch.object(project_files.os, "replace", side_effect=fail_publish_once):
            with self.assertRaisesRegex(OSError, "simulated publish interruption"):
                project_files.replace_directory_transactional(staged, target)
        self.assertEqual((target / "old.txt").read_text(), "old")
        self.assertFalse((target / "new.txt").exists())
        self.assertFalse(staged.exists())

    def test_windows_directory_replacement_reuses_existing_target_on_next_run(self):
        target = self.root / "delivery"
        staged = self.root / "delivery-staged"
        target.mkdir()
        staged.mkdir()
        (target / "old.txt").write_text("old")
        (staged / "new.txt").write_text("new")
        project_files.replace_directory_transactional(staged, target)
        self.assertFalse((target / "old.txt").exists())
        self.assertEqual((target / "new.txt").read_text(), "new")
        self.assertFalse(staged.exists())

    def test_windows_delivery_recovers_owner_folder_after_interrupt(self):
        target = project_files.owned_folder(self.root, 'style', 'first')
        (target/'user.png').write_bytes(b'keep')
        target.rename(project_files.delivery_backup(target))
        with patch.object(project_files, 'WINDOWS', True):
            self.assertNotEqual(project_files.owned_folder(self.root, 'style', 'second'), target)
            self.assertEqual(project_files.owned_folder(self.root, 'style', 'first'), target)
        self.assertEqual((target/'user.png').read_bytes(), b'keep')

    def test_revision_mode_reaches_both_stages_and_archive_without_changing_ordinary_brief(self):
        for mode in (False,True,None):
            for stage in ('preview','approved'):
                _,_,seen = self.transport(stage,revision_hollow=mode)
                if mode is None:
                    self.assertNotIn('revisionHollow',seen['brief'])
                    continue
                self.assertIs(seen['brief']['revisionHollow'],mode)
                self.assertIs(seen['brief']['hollow'],mode)
                if stage=='approved':
                    record = json.loads((seen['work']/'project-archive.json').read_text())
                    self.assertIs(record['hollow'],mode)
                    self.assertIs(record['revisionHollow'],mode)

    def test_solid_revision_removes_only_obsolete_hollow_requirements(self):
        site,_,seen = self.transport('preview',custom=True,revision_hollow=False)
        self.assertFalse(seen['brief']['hollowDetails'])
        self.assertEqual(seen['brief']['note'],'眼白单独一层')
        self.assertNotIn('mask',[call.args[0] for call in site.fetch.call_args_list])
        self.assertEqual(seen['attachments'],['noteAttachments-0'])
        _,_,restored = self.transport('preview',custom=True,revision_hollow=True)
        self.assertEqual(restored['brief']['hollowDetails'],'原底留空')
        self.assertEqual(restored['attachments'],['hollowAttachments-0','noteAttachments-0'])

    def test_old_or_conflicting_revision_mode_never_starts_production(self):
        for stage,stale in ((None,False),('preview',True)):
            site,events,seen = self.transport(stage,revision_hollow=False,stale=stale)
            self.assertIn('返修工艺',next(v['reason'] for n,v in events if n=='fail'))
            site.fetch.assert_not_called()
            site.upload.assert_not_called()
            self.assertFalse(seen)

    def test_buyer_note_template_and_attachments_reach_both_stages(self):
        for stage in ('preview','approved'):
            site,_,seen = self.transport(stage,custom=True)
            self.assertIn('buyer-psd',[call.args[0] for call in site.fetch.call_args_list])
            self.assertEqual(seen['brief']['note'],'眼白单独一层')
            self.assertTrue(seen['brief']['customTemplate'])
            self.assertEqual(seen['brief']['templateName'],'四区定制.psd')
            self.assertEqual(seen['attachments'],['hollowAttachments-0','noteAttachments-0'])
            self.assertNotIn('templateChanged',seen['brief'])
        _,_,seen = self.transport('preview',custom=True,template_changed=True)
        self.assertTrue(seen['brief']['templateChanged'])
        site,events,seen = self.transport('preview',template_changed=True,stale=True)
        self.assertIn('模板',next(v['reason'] for n,v in events if n=='fail'))
        site.upload.assert_not_called()

    def test_identical_signed_effect_downloads_once_and_keeps_both_files(self):
        for url, urls in [('flat',['source','flat']), ('old',['source','old','flat'])]:
            site, _, seen = self.transport('approved', previous_url=url)
            self.assertEqual([call.args[0] for call in site.fetch.call_args_list], urls)
            self.assertTrue(seen['distinct'])
        site, events, _ = self.transport('approved', previous_url='flat', corrupt=True)
        self.assertIn('校验不一致', next(v['reason'] for n,v in events if n=='fail'))
        site.upload.assert_not_called()

    def test_preview_transport_uploads_only_effect_and_comparison_with_version(self):
        site, events, _ = self.transport("preview")
        self.assertEqual([call.args[0] for call in site.upload.call_args_list], ["effect","comparison"])
        values = next(values for name, values in events if name == "flat")
        self.assertEqual(values["version"],1)
        self.assertNotIn("psdKey",values)

    def test_approved_transport_uploads_only_psd_and_reuses_approved_keys(self):
        site, events, _ = self.transport("approved")
        self.assertEqual([call.args[0] for call in site.upload.call_args_list], ["psd"])
        values = next(values for name, values in events if name == "submit")
        self.assertEqual(values["effectKey"],"original-effect")
        self.assertEqual(values["comparisonKey"],"original-comparison")
        self.assertEqual(values["briefVersion"],1)

    def test_changed_approved_brief_returns_to_preview_before_transport(self):
        site, events, seen = self.transport("approved",change_brief=True)
        self.assertEqual(seen["stage"],"preview")
        self.assertEqual(seen["update"],("补全镜头区",[]))
        self.assertEqual([call.args[0] for call in site.upload.call_args_list],["effect","comparison"])
        values = next(values for name, values in events if name == "flat")
        self.assertEqual(values["version"],2)
        self.assertFalse(any(name == "submit" for name,_ in events))

    def test_scoped_plate_stops_before_new_work_or_upload_when_approval_changes(self):
        for response in ({'version':2, 'flatStage':'approved', 'note':'补全镜头区', 'attachments':[]},
                         {'version':1, 'flatStage':'preview'}, {'version':1}):
            for during_work in (True, False):
                with self.subTest(response=response, during_work=during_work):
                    site,events,seen = self.transport('approved', change_brief=during_work, scoped_trial=True,
                                                      brief_response=response, expect_failure=True)
                    self.assertNotIn('update',seen)
                    self.assertEqual(seen['brief']['flatStage'],'approved')
                    self.assertIn('人工画面预审',next(values['reason'] for name,values in events if name=='fail'))
                    site.upload.assert_not_called()
                    self.assertFalse(any(name in ('flat','submit') for name,_ in events))

    def test_scoped_plate_only_reports_success_for_review_receipt(self):
        for status in ('review','queued','unknown'):
            with self.subTest(status=status):
                site,events,seen = self.transport('approved', scoped_trial=True, submit_status=status,
                                               brief_response={'version':1, 'flatStage':'approved'})
                self.assertEqual(seen.get('requeued',0),int(status=='queued'))
                self.assertEqual([call.args[0] for call in site.upload.call_args_list],['psd'])
                self.assertEqual([name for name,_ in events if name in ('flat','submit','fail')],['submit'])

    def test_scoped_preview_still_accepts_updated_requirements(self):
        _,events,seen = self.transport('preview', change_brief=True, scoped_trial=True)
        self.assertEqual(seen['update'],('补全镜头区',[]))
        self.assertEqual(next(values['version'] for name,values in events if name=='flat'),2)
        self.assertEqual(seen['reviewed'],3)

    def test_scoped_late_flat_does_not_claim_it_entered_review(self):
        for status in ('queued','unknown'):
            with self.subTest(status=status):
                _,events,seen = self.transport('preview', scoped_trial=True, submit_status=status)
                self.assertNotIn('reviewed',seen)
                self.assertEqual(seen.get('requeued',0),int(status=='queued'))
                self.assertEqual([name for name,_ in events if name in ('flat','submit','fail')],['flat'])


if __name__ == "__main__":
    unittest.main()
