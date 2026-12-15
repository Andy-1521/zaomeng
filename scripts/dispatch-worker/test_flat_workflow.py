"""Two-stage artwork regressions; all model, Photoshop and site calls are mocked."""
import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
from urllib.parse import urlsplit

from PIL import Image, PngImagePlugin

import artwork
import flat_check
import project_artist as artist
import worker


class FlatWorkflow(unittest.TestCase):
    def setUp(self):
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

    def flat_action(self):
        return {"action":"flat", "file":"flat.png", "passed":True, "summary":"逐区核对完成"}

    def inspected(self, action):
        return dict(action, inspection={'result':'pass','subject':'左上红色主体的朝向与实拍一致',
                    'detail':'右侧红色边线连续，底部没有白缝'})

    def produce(self, actions, stage="preview", updates=lambda: None, render=None, base=None, paint=None, template=None, **options):
        prompts = []
        self.images = []
        pending = iter(actions)
        def invoke(cli, project, directory, prompt, *unused):
            prompts.append(prompt)
            image = unused[-1]
            self.images.append(image.read_bytes() if isinstance(image,Path) and image.suffix=='.jpg' else None)
            Image.open(self.photo).save(directory / "flat.png")
            if paint:
                paint(directory)
            (directory / "action.json").write_text(json.dumps(next(pending)))
        with patch.object(artist, "configuration", return_value=(self.root,"codex")), \
             patch.object(artist, "project_workflow", return_value=(None,0)), \
             patch.object(artist, "invoke", side_effect=invoke), \
             patch.object(artist, "render", side_effect=render) as renderer, \
             patch.object(artist, "generate_for_order", return_value=(self.photo,False)) as generate:
            previous = {"flatReference":self.photo} if stage == "approved" else {}
            if base:
                previous['previousEffectUrl'] = base
            result = artist.produce(self.work, [self.photo], [], template, previous,
                                    {"flatStage":stage}, lambda: None, updates=updates, **options)
        return result, renderer, generate, prompts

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
        for filename in ('order.json','flat.png','flat-check.jpg'):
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
        self.assertIn('首稿局部',checks['reviewPoints'][0]['text'])
        self.assertEqual(len(prompts),2)
        self.assertTrue(self.images[1])
        generate.assert_not_called()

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
        self.assertEqual(checks['reviewPoints'],uncertain['reviewPoints'])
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
            self.assertEqual(checks['reviewPoints'],pending['reviewPoints'])
            model.return_value.nano_banana_3.assert_called_once()

    def test_inspection_notes_keep_complete_sentences_in_the_review_limit(self):
        note='已修正字尾。'
        detail='原照与新版都可辨认最后一笔。'
        self.assertEqual(artist.review_text(note,detail),note+detail)
        text=artist.review_text(note,detail*70)
        self.assertLessEqual(len(text),650)
        self.assertTrue(text.startswith(note+detail))
        self.assertTrue(text.endswith(detail))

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
        checks,_,_,prompts=self.produce([action]*3,paint=paint,updates=Mock(side_effect=[None,('补字',[]),None]))
        self.assertEqual([bool(i) for i in self.images],[False,False,True])
        self.assertIn('补充要求',prompts[1])
        self.assertTrue(checks['visualPassed'])

    def test_psd_repeat_renders_are_bounded_and_leave_the_last_proof_pending(self):
        checks,renderer,_,_=self.produce([{'action':'render'}]*4,stage='approved',render=self.mock_render())
        self.assertEqual(renderer.call_count,3)
        self.assertFalse(checks['visualPassed'])
        self.assertIn('分层',checks['reviewPoints'][0]['text'])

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
        exception = self.flat_action() | {'unchangedReason':'只调整分组，保留原画面'}
        checks,_,_,_ = self.produce([exception],base=self.photo)
        self.assertFalse(checks['visualPassed'])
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

    def test_hollow_preview_requires_actual_transparency(self):
        directory = self.work / "design"
        directory.mkdir()
        Image.new("RGBA", (48,64), "white").save(directory / "flat.png")
        with self.assertRaisesRegex(artist.Manual, "透明"):
            artist.submit_flat(self.work, directory, self.flat_action(), self.photo, {}, {"hollow":True}, [])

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
        plan = dict(action='render', size=[100, 200], substrate='base.png', white='white.png',
                    groups=[dict(name='底色', origin=[0, 0], layers=[], base='base.png')])
        with self.assertRaisesRegex(artist.Manual, '底色.*从 groups 省略.*layers.*substrate'):
            artist.render(self.work, self.work, plan, None, True)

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
        for order,attachments in ((brief,[]),({'title':'附件'},[self.photo]),({'hollowDetails':'边缘留空'},[])):
            result,_ = artist.inspection_result(action,order,attachments)
            self.assertFalse(result['passed'])
        action['inspection']['buyer'] = ['文字组分别放首行签名、次行签名','五官组眼白与瞳仁分开']
        result,_ = artist.inspection_result(action,brief)
        self.assertTrue(result['passed'])
        self.assertIn('首行签名',result['summary'])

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

    def test_new_feedback_cancels_waiting_plate(self):
        self.space.side_effect = artwork.PlateSpaceLow('空间不足')
        updates = Mock(side_effect=[None,('新要求',[])])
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
        updates = Mock(side_effect=[None,("修改镜头遮挡处",[]),None,None])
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

    def transport(self, stage, change_brief=False, previous_url=None, corrupt=False, custom=False):
        site = Mock()
        site.origin = urlsplit("https://example.test")
        events = []
        def action(name, **values):
            events.append((name,values))
            if name == "brief":
                return {"version":2, "note":"补全镜头区", "attachments":[], "flatStage":"preview"}
            return {"status":"flat_review" if name == "flat" else "review"}
        site.action.side_effect = action
        def fetch(url, path, limit):
            path.write_bytes(b'corrupt' if corrupt and url=='flat' else self.photo.read_bytes())
            return path
        site.fetch.side_effect = fetch
        site.upload.side_effect = lambda kind,path,ownership: "uploaded-" + kind
        job = {"jobId":"job", "lease":"lease", "version":1, "flatStage":stage,
               "order":{"id":"order", "deliveryHours":24, "sourceImageUrl":"source",
                        "title":"测试", "material":"透明", "createdAt":"2026-12-14"}}
        if custom:
            job['templateUrl']='buyer-psd'
            job['order'].update(customTemplate=True,templateName='四区定制.psd',note='眼白单独一层',
                                hollowAttachments=[dict(url='mask')],noteAttachments=[dict(url='note')])
        if stage == "approved":
            job.update(flatReferenceUrl="flat", previousEffectUrl=previous_url, flatReferenceKey="original-effect",
                       flatComparisonKey="original-comparison",
                       flatSha256=hashlib.sha256(self.photo.read_bytes()).hexdigest())
        seen = {}
        def produce(work, sources, attachments, template, previous, brief, lease, **options):
            if custom:
                seen.update(brief=brief,template=template.name,attachments=[p.name for p in attachments])
            if previous_url:
                seen['distinct'] = not previous['flatReference'].samefile(previous['previousEffectUrl'])
            if change_brief:
                seen["update"] = options["updates"]()
                seen["stage"] = brief["flatStage"]
            for name in ("effect.png","comparison.jpg","draft.psd"):
                (work / name).write_bytes(b"mocked artifact")
            return {"flatPreview":brief["flatStage"] == "preview"}
        with patch.dict("os.environ", {"DISPATCH_CODEX_PROJECT":str(self.root)}), \
             patch.object(artist,"produce",side_effect=produce):
            worker.run_job(site,job,self.root)
        self.assertEqual(any(name == "fail" for name, _ in events), corrupt, events)
        return site, events, seen

    def test_buyer_note_template_and_attachments_reach_both_stages(self):
        for stage in ('preview','approved'):
            site,_,seen = self.transport(stage,custom=True)
            self.assertIn('buyer-psd',[call.args[0] for call in site.fetch.call_args_list])
            self.assertEqual(seen['brief']['note'],'眼白单独一层')
            self.assertTrue(seen['brief']['customTemplate'])
            self.assertEqual(seen['brief']['templateName'],'四区定制.psd')
            self.assertEqual(seen['attachments'],['hollowAttachments-0','noteAttachments-0'])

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


if __name__ == "__main__":
    unittest.main()
