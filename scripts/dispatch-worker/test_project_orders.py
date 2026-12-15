"""Regression checks for resumable artwork production without paid provider calls."""
import json
import tempfile
import httpx
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from PIL import Image
import project_artist as artist
import worker


class ProjectOrders(unittest.TestCase):
    def test_nano_banana_3_reports_pre_task_rejection_without_claiming_wallet_is_empty(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            uploaded = Mock()
            uploaded.json.return_value = {"data": {"download_url": "https://fixture/reference.png"}}
            rejected = Mock()
            rejected.json.return_value = {
                "taskId": "",
                "errorCode": "605",
                "errorMessage": "NOT_ENOUGH_BALANCE",
            }
            client = Mock()
            client.__enter__ = Mock(return_value=client)
            client.__exit__ = Mock(return_value=False)
            client.post.side_effect = [uploaded, rejected]

            with patch("artwork.httpx.Client", return_value=client), \
                 patch("artwork.keychain", return_value="fixture-key"):
                with self.assertRaises(artist.GenerationFailed) as raised:
                    artist.Models().nano_banana_3(
                        [Image.new("RGB", (90, 160), "white")],
                        "保留图案",
                        "1530x2720",
                        root,
                        root / "task.txt",
                    )

            self.assertIn("605", str(raised.exception))
            self.assertIn("NOT_ENOUGH_BALANCE", str(raised.exception))
            self.assertIn("未创建任务", str(raised.exception))
            self.assertNotIn("账户余额不足", str(raised.exception))

            self.assertFalse((root / "task.txt").exists())

    def test_error_with_task_id_preserves_resume_instead_of_authorizing_another_call(self):
        with tempfile.TemporaryDirectory() as tmp, patch('artwork.httpx.Client') as http, patch('artwork.keychain',return_value='fixture-key'):
            task=Path(tmp)/'task.txt'
            client=http.return_value.__enter__.return_value
            client.post.return_value.json.return_value={'taskId':'started','errorCode':'605'}
            with self.assertRaises(artist.Manual) as error:
                artist.Models().nano_banana_3([], '复原帽檐', '80x60', Path(tmp), task)
            self.assertNotIsInstance(error.exception,artist.GenerationFailed)
            self.assertEqual(task.read_text(),'started')
            client.post.assert_called_once()

    def test_nano_banana_3_uses_verified_runninghub_request_and_resumes_saved_task(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ref = Image.new("RGB", (90, 160), "white")
            uploaded = Mock()
            uploaded.json.return_value = {"data": {"download_url": "https://fixture/reference.png"}}
            submitted = Mock()
            submitted.json.return_value = {"taskId": "nb3-task"}
            pending = Mock()
            pending.json.return_value = {"status": "PROCESSING"}
            complete = Mock()
            complete.json.return_value = {"status": "SUCCESS", "results": [{"url": "https://fixture/result.png"}]}
            output = Image.new("RGBA", (1530, 2720), (255, 0, 0, 0))
            encoded = __import__("io").BytesIO()
            output.save(encoded, "PNG")
            stream = Mock()
            stream.__enter__ = Mock(return_value=stream)
            stream.__exit__ = Mock(return_value=False)
            stream.iter_bytes.return_value = [encoded.getvalue()]
            stream.raise_for_status.return_value = None
            client = Mock()
            client.__enter__ = Mock(return_value=client)
            client.__exit__ = Mock(return_value=False)
            client.post.side_effect = [uploaded, submitted, pending, complete]
            client.stream.return_value = stream
            with patch("artwork.httpx.Client", return_value=client), patch("artwork.keychain", return_value="fixture-key"), patch("artwork.time.sleep"):
                model = artist.Models()
                result = model.nano_banana_3([ref], "仅保留实印图案", "1530x2720", root, root / "task.txt",
                                               mode="single", background="transparent", thinking_level="medium")
                client.post.assert_any_call(
                    "https://www.runninghub.ai/openapi/v2/google/nano-banana-3/edit",
                    headers={"Authorization": "Bearer fixture-key"},
                    json={"prompt": "仅保留实印图案", "imageUrls": ["https://fixture/reference.png"],
                          "aspectRatio": "9:16", "resolution": "2K", "background": "transparent",
                          "outputFormat": "png", "thinkingLevel": "medium", "enableWebSearch": False,
                          "enableImageSearch": False},
                )
                self.assertEqual(len(result), 1)
                self.assertEqual(result[0].size, (1530, 2720))
                self.assertEqual(result[0].getchannel("A").getextrema(), (0, 0))
                self.assertEqual((root / "task.txt").read_text(), "nb3-task")

            resumed = Mock()
            resumed.json.return_value = {"status": "SUCCESS", "results": [{"url": "https://fixture/result.png"}]}
            client.post.side_effect = [resumed]
            with patch("artwork.httpx.Client", return_value=client), patch("artwork.keychain", return_value="fixture-key"):
                result = artist.Models().nano_banana_3([ref], "同一请求", "1530x2720", root, root / "task.txt")
            self.assertEqual(len(result), 1)
            self.assertEqual(client.post.call_args.args[0], "https://www.runninghub.ai/openapi/v2/query")
            self.assertEqual(client.post.call_args.kwargs["json"], {"taskId": "nb3-task"})

    def test_saved_nb3_task_accepts_jpeg_only_for_ordinary_flat_images(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            task=root/'task.txt'
            task.write_text('existing')
            output=__import__('io').BytesIO()
            Image.new('RGB',(80,60),'green').save(output,'JPEG')
            with patch('artwork.httpx.Client') as http, patch('artwork.keychain',return_value='fixture-key'):
                client=http.return_value.__enter__.return_value
                response=client.post.return_value
                client.stream.return_value.__enter__.return_value.iter_bytes.return_value=[output.getvalue()]
                for mode,bg in [('single','auto'),('single','opaque'),('single','transparent'),('layers','auto')]:
                    response.json.return_value={'status':'SUCCESS','results':[{'url':'https://fixture/result.png'}]*(3 if mode=='layers' else 1)}
                    args=([], '恢复原图','80x60',root,task,mode,bg)
                    if mode=='layers' or bg=='transparent':
                        with self.assertRaises(artist.GenerationFailed):
                            artist.Models().nano_banana_3(*args)
                    else:
                        image=artist.Models().nano_banana_3(*args)[0]
                        self.assertEqual((image.size,image.mode),((80,60),'RGBA'))
                    self.assertTrue(client.post.call_args.args[0].endswith('/query'))
                self.assertEqual(client.post.call_count,4)

    def test_nano_banana_3_layer_adapter_requests_auto_png_and_high_thinking(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ref = Image.new("RGB", (90, 160), "white")
            uploaded = Mock()
            uploaded.json.return_value = {"data": {"download_url": "https://fixture/reference.png"}}
            submitted = Mock()
            submitted.json.return_value = {"taskId": "nb3-layers"}
            complete = Mock()
            complete.json.return_value = {"status": "SUCCESS", "results": [
                {"url": "https://fixture/layer-0.png"}, {"url": "https://fixture/layer-1.png"},
                {"url": "https://fixture/layer-2.png"},
            ]}
            streams = []
            for color in ((0, 0, 0, 0), (255, 20, 30, 255), (20, 40, 255, 128)):
                output = Image.new("RGBA", (1530, 2720), color)
                encoded = __import__("io").BytesIO()
                output.save(encoded, "PNG")
                stream = Mock()
                stream.__enter__ = Mock(return_value=stream)
                stream.__exit__ = Mock(return_value=False)
                stream.iter_bytes.return_value = [encoded.getvalue()]
                stream.raise_for_status.return_value = None
                streams.append(stream)
            client = Mock()
            client.__enter__ = Mock(return_value=client)
            client.__exit__ = Mock(return_value=False)
            client.post.side_effect = [uploaded, submitted, complete]
            client.stream.side_effect = streams
            with patch("artwork.httpx.Client", return_value=client), \
                 patch("artwork.keychain", return_value="fixture-key"):
                result = artist.Models().nano_banana_3([ref], "拆为三层", "1530x2720", root, root / "task.txt",
                    mode="layers", background="transparent", thinking_level="minimal")
            self.assertEqual(len(result), 3)
            self.assertEqual([image.size for image in result], [(1530, 2720)] * 3)
            self.assertEqual([image.getchannel("A").getextrema() for image in result], [(0, 0), (255, 255), (128, 128)])
            self.assertEqual(client.post.call_args_list[1].kwargs["json"], {
                "prompt": "拆为三层", "imageUrls": ["https://fixture/reference.png"], "aspectRatio": "9:16",
                "resolution": "2K", "background": "auto", "outputFormat": "png", "thinkingLevel": "high",
                "enableWebSearch": False, "enableImageSearch": False,
            })

    def test_nano_banana_3_layer_adapter_rejects_different_canvas_sizes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            uploaded = Mock()
            uploaded.json.return_value = {"data": {"download_url": "https://fixture/reference.png"}}
            submitted = Mock()
            submitted.json.return_value = {"taskId": "nb3-misaligned"}
            complete = Mock()
            complete.json.return_value = {"status": "SUCCESS", "results": [
                {"url": "https://fixture/layer-0.png"}, {"url": "https://fixture/layer-1.png"},
                {"url": "https://fixture/layer-2.png"},
            ]}
            streams = []
            for size in ((10, 20), (11, 20), (10, 20)):
                encoded = __import__("io").BytesIO()
                Image.new("RGBA", size, (255, 0, 0, 128)).save(encoded, "PNG")
                stream = Mock()
                stream.__enter__ = Mock(return_value=stream)
                stream.__exit__ = Mock(return_value=False)
                stream.iter_bytes.return_value = [encoded.getvalue()]
                stream.raise_for_status.return_value = None
                streams.append(stream)
            client = Mock()
            client.__enter__ = Mock(return_value=client)
            client.__exit__ = Mock(return_value=False)
            client.post.side_effect = [submitted, complete]
            client.stream.side_effect = streams
            with patch("artwork.httpx.Client", return_value=client), \
                 patch("artwork.keychain", return_value="fixture-key"):
                with self.assertRaisesRegex(artist.Manual, "画布尺寸不一致"):
                    artist.Models().nano_banana_3([], "拆为三层", "1530x2720", root, root / "task.txt", mode="layers")

    def test_nano_banana_3_layer_generation_is_cached_as_ordered_full_canvas_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            photo = root / "reference.png"
            Image.new("RGB", (120, 200), "white").save(photo)
            provider = patch.object(artist.Models, "nano_banana_3", return_value=[
                Image.new("RGBA", (1530, 2720), (0, 0, 0, 255)),
                Image.new("RGBA", (1530, 2720), (255, 0, 0, 128)),
                Image.new("RGBA", (1530, 2720), (0, 255, 0, 128)),
            ])
            generation = provider.start()
            self.addCleanup(provider.stop)
            with patch.object(artist.Models, "__init__", return_value=None):
                paths, reused = artist.generate_for_order(root, 1, "order", [photo], "拆为三层", "1024x1536",
                    "nano-banana-3", mode="layers", background="transparent", thinking_level="minimal")
                self.assertFalse(reused)
                self.assertEqual([path.name for path in paths], [
                    "generated-1-layer-0.png", "generated-1-layer-1.png", "generated-1-layer-2.png",
                ])
                dimensions = []
                for path in paths:
                    with Image.open(path) as image:
                        dimensions.append(image.size)
                self.assertEqual(dimensions, [(1530,2720)] * 3)
                cached, reused = artist.generate_for_order(root, 1, "order", [photo], "拆为三层", "1024x1536",
                    "nano-banana-3", mode="layers", background="auto", thinking_level="high")
            self.assertTrue(reused)
            self.assertEqual(paths, cached)
            self.assertEqual(generation.call_count, 1)

    def test_generate_action_defaults_to_nano_banana_3(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            project = root / "project"
            project.mkdir()
            (project / "AGENTS.md").write_text("project")
            (project / ".agents/skills/phone-case-print-extraction/references").mkdir(parents=True)
            (project / ".agents/skills/phone-case-print-extraction/references/订单制作入口.md").write_text("workflow")
            (project / ".agents/skills/phone-case-print-extraction/SKILL.md").write_text("skill")
            (project / "交接").mkdir()
            (project / "交接/项目交接.md").write_text("handoff")
            photo = root / "photo.png"
            Image.new("RGB", (16, 24), "white").save(photo)
            work = root / "job"
            work.mkdir()
            calls = []
            def invoke(cli, configured_project, directory, prompt, *unused):
                calls.append(prompt)
                if len(calls) == 1:
                    (directory / "action.json").write_text(json.dumps({
                        "action": "generate", "references": ["photo-0.png"], "prompt": "保留原图细节", "size": [16, 24]
                    }))
                else:
                    (directory / "action.json").write_text(json.dumps({"action": "blocked", "reason": "测试完成"}))
            generated = root / "generated.png"
            Image.new("RGBA", (16, 24), (255, 0, 0, 255)).save(generated)
            with patch.object(artist, "configuration", return_value=(project, "codex")), \
                 patch.object(artist, "invoke", side_effect=invoke), \
                 patch.object(artist, "generate_for_order", return_value=(generated, False)) as generate:
                with self.assertRaisesRegex(artist.Manual, "测试完成"):
                    artist.produce(work, [photo], [], None, {}, {}, lambda: None)
            self.assertEqual(generate.call_args.args[6], "nano-banana-3")

    def test_failed_model_allows_local_continuation_without_repeating_paid_request(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            photo = root / "ref.png"
            Image.new("RGBA", (12,12), "red").save(photo)
            failed = set()
            with patch.object(artist, "Models") as provider:
                provider.return_value.nano_banana_3.side_effect = artist.GenerationFailed("测试任务失败")
                args = (root, 1, "order", [photo], "保留原图", "12x12", "nano-banana-3")
                with self.assertRaises(artist.GenerationFailed):
                    artist.generate_for_order(*args, failed_requests=failed)
                with self.assertRaisesRegex(artist.Manual, "相同"):
                    artist.generate_for_order(*args, failed_requests=failed)
                self.assertEqual(provider.return_value.nano_banana_3.call_count, 1)

    def test_hollow_render_reports_missing_white_before_photoshop(self):
        with tempfile.TemporaryDirectory() as root:
            with self.assertRaisesRegex(artist.Manual, "白墨"):
                artist.render(Path(root), Path(root), {"action":"render", "substrate":"base.png"}, None, True)

    def test_claimed_artist_checks_reach_the_production_brief(self):
        site = Mock()
        site.action.return_value = {}
        order = {"deliveryHours": 24, "sourceImageUrl": "fixture", "note": "本单内容"}
        job = {"jobId": "fixture", "lease": "fixture", "order": order}
        with tempfile.TemporaryDirectory() as root, patch.dict("os.environ", {"DISPATCH_CODEX_PROJECT": ""}), patch.object(worker, "produce") as produce:
            worker.run_job(site, job, root)
            self.assertNotIn("artistChecks", produce.call_args.args[5])
            job["artistChecks"] = ["逐字对照原照，核对文字内容、方向和相对位置。"]
            worker.run_job(site, job, root)
            brief = produce.call_args.args[5]
            self.assertEqual(brief["artistChecks"], job["artistChecks"])
            self.assertEqual(brief["note"], "本单内容")
            self.assertEqual(brief["revision"], "")

    def run_codex_steps(self, work, statuses, lease=None, write_action=False, emit_thread=True, progress=None, image=None):
        directory = work / "design"
        directory.mkdir()
        session = work / "thread-id"
        thread_id = "a7a1e831-693b-4616-9ce2-348e749fc20a"
        calls = []
        def launch(args, stdin, stdout, **kwargs):
            calls.append(list(args))
            if len(calls) > 1:
                self.assertEqual(args[args.index('resume'):], ["resume", thread_id] + (['--image',str(image)] if image else []) + ['-'])
                self.assertEqual((directory / "existing.png").read_bytes(), b"existing")
                if write_action:
                    self.assertEqual(json.loads((directory / "action.json").read_text()), {"action": "blocked", "reason": "复核中"})
            else:
                (directory / "existing.png").write_bytes(b"existing")
                if write_action:
                    (directory / "action.json").write_text('{"action":"blocked","reason":"复核中"}')
            events = [{"type": "thread.started", "thread_id": thread_id}] if emit_thread else []
            status = statuses[len(calls)-1]
            if status:
                reason = status if isinstance(status, str) else f"unexpected status {status} from provider"
                events.extend([{"type":"error", "message": "Reconnecting... 1/5 (" + reason + ")"},
                               {"type":"turn.failed", "error":{"message": reason}}])
            else:
                events.append({"type":"turn.completed"})
            for event in events:
                stdout.write((json.dumps(event) + "\n").encode())
            stdout.flush()
            return Mock(returncode=int(bool(status)), poll=Mock(return_value=int(bool(status))))
        def run():
            with patch.object(artist.subprocess, "Popen", side_effect=launch), patch.object(artist.time, "sleep"):
                artist.invoke("codex", work, directory, "核对本轮", work, 2, lease or Mock(), progress or Mock(), "verify", session, image)
        return run, calls

    def test_visual_review_includes_the_same_attachment_after_reconnect(self):
        with tempfile.TemporaryDirectory() as tmp:
            image=Path(tmp)/'inspection.jpg'
            run,calls=self.run_codex_steps(Path(tmp),[502,None],image=image)
            run()
            self.assertEqual(len(calls),2)
            for command in calls:
                self.assertEqual(command[-3:],['--image',str(image),'-'])

    def test_capacity_wait_resumes_same_thread_and_restores_stage(self):
        reason = 'Concurrency limit exceeded for user, please retry later'
        event = {'type':'error','message':f'Reconnecting... 1/5 (stream disconnected before completion: {reason})'}
        self.assertEqual(artist.codex_event(json.dumps(event)), 'capacity_wait')
        self.assertEqual(artist.codex_event(json.dumps({'type':'item.completed','message':reason})), 'active')
        self.assertIsNone(artist.codex_event(json.dumps({'type':'error','message':'HTTP 429 quota exhausted'})))
        with tempfile.TemporaryDirectory() as tmp:
            stages=[]
            run, calls = self.run_codex_steps(Path(tmp), [reason, None], write_action=True, progress=stages.append)
            run()
            self.assertEqual(len(calls), 2)
            self.assertIn('capacity_wait', stages)
            self.assertNotIn('reconnecting', stages)
            self.assertEqual(stages[-1], 'verify')

    def test_codex_resumes_current_step_after_gateway_errors(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            run, calls = self.run_codex_steps(root, [502, 503, 504, None], write_action=True)
            run()
            self.assertEqual(len(calls), 4)
            self.assertEqual(len(list(root.glob("codex-2*.log"))), 4)
            self.assertIn("502", (root / "codex-2.log").read_text())

    def test_hung_gateway_resumes_after_stopping_child(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            design = root / "design"
            design.mkdir()
            session = root / "session"
            tid = "a7a1e831-693b-4616-9ce2-348e749fc20a"
            commands = []
            clock = [0]
            def launch(args, stdin, stdout, **kwargs):
                commands.append(args)
                stdout.write((json.dumps({"type":"thread.started", "thread_id":tid})+"\n").encode())
                child = Mock(pid=123)
                if len(commands) == 1:
                    stdout.write(b'{"type":"error","message":"Reconnecting... 1/5 (unexpected status 503)"}\n')
                    child.poll.return_value = None
                    def wait(timeout):
                        if timeout == 5:
                            return 0
                        clock[0] += 60
                        raise artist.subprocess.TimeoutExpired(args, timeout)
                    child.wait.side_effect = wait
                else:
                    child.poll.return_value = child.returncode = 0
                stdout.flush()
                return child
            with patch.object(artist.subprocess, "Popen", side_effect=launch), patch.object(artist.os, "killpg") as stop, \
                 patch.object(artist.time, "monotonic", side_effect=lambda:clock[0]), patch.object(artist.time,"sleep"):
                artist.invoke("codex",root,design,"continue",root,1,Mock(),Mock(),"verify",session)
            self.assertEqual(commands[1][-3:], ["resume",tid,"-"])
            self.assertEqual(len(commands),2)
            stop.assert_called_once()
            self.assertLess(clock[0],1800)

    def test_oversized_review_stops_repeating_rejected_payload(self):
        for stage in ('codex', 'layers', 'verify'):
            with self.subTest(stage=stage):
                self.check_oversized_review(stage)

    def check_oversized_review(self, stage):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            session = root / 'session'
            tid = 'a7a1e831-693b-4616-9ce2-348e749fc20a'
            session.write_text(tid)
            child = Mock(pid=123)
            child.poll.return_value = None
            child.wait.side_effect = [artist.subprocess.TimeoutExpired('codex', 10), 0]

            def launch(args, stdout, **kwargs):
                stdout.write((json.dumps({'type':'thread.started','thread_id':tid})+'\n').encode())
                stdout.write(b'{"type":"error","message":"Reconnecting... 1/5 (unexpected status 413 Payload Too Large)"}\n')
                stdout.flush()
                return child

            with patch.object(artist.subprocess, 'Popen', side_effect=launch), patch.object(artist.os, 'killpg') as stop:
                with self.assertRaisesRegex(artist.ContextTooLarge, '413'):
                    artist.invoke('codex', root, root, 'review', root, 2, Mock(), Mock(), stage, session)
            stop.assert_called_once_with(child.pid, artist.signal.SIGTERM)
            self.assertEqual(session.read_text(), tid)
            self.assertIsNone(artist.codex_event(b'{"type":"error","message":"image 413 is too large"}'))

    def test_verified_thread_resumes_after_terminal_disconnect(self):
        with tempfile.TemporaryDirectory() as tmp:
            run, calls = self.run_codex_steps(Path(tmp), ["stream disconnected before completion", None])
            run()
            self.assertEqual(len(calls), 2)

    def test_first_connection_failure_without_thread_stops(self):
        with tempfile.TemporaryDirectory() as tmp:
            run, calls = self.run_codex_steps(Path(tmp), ["stream disconnected before completion"], emit_thread=False)
            with self.assertRaisesRegex(artist.Manual, "无法确认本单会话"):
                run()
            self.assertEqual(len(calls), 1)

    def test_http_status_is_visible_without_url_or_response_body(self):
        for status in (409, 429, 503):
            req = httpx.Request("POST", "https://example.test/edits?private=secret")
            response = httpx.Response(status, request=req, text="private data")
            with self.assertRaises(httpx.HTTPStatusError) as problem:
                response.raise_for_status()
            self.assertEqual(worker.failure_reason(problem.exception, "model"), f"生图服务返回 HTTP {status}")

    def test_persistent_gateway_error_is_bounded_and_specific(self):
        with tempfile.TemporaryDirectory() as tmp:
            run, calls = self.run_codex_steps(Path(tmp), [503] * 10)
            times = iter([0, *([0] * 24), 3600])
            with patch.object(artist.time, "monotonic", side_effect=lambda:next(times, 3600)):
                with self.assertRaisesRegex(artist.Manual, r"503.*60 分钟"):
                    run()
            self.assertGreater(len(calls), 1)
            self.assertLess(len(calls), 10)

    def test_retry_checks_lease_during_backoff(self):
        with tempfile.TemporaryDirectory() as tmp:
            lease = Mock(side_effect=[None, artist.Manual("租约失效")])
            run, calls = self.run_codex_steps(Path(tmp), [503], lease=lease)
            with self.assertRaisesRegex(artist.Manual, "租约失效"):
                run()
            self.assertEqual(len(calls), 1)

    def test_auth_failure_is_not_a_gateway_retry(self):
        with tempfile.TemporaryDirectory() as tmp:
            run, calls = self.run_codex_steps(Path(tmp), [401])
            with self.assertRaisesRegex(artist.Manual, "登录"):
                run()
            self.assertEqual(len(calls), 1)

    def test_paid_reply_reused_only_for_matching_order_inputs(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            photo = root / "photo.png"
            Image.new("RGB", (12, 12), "red").save(photo)
            provider = patch.object(artist.Models, "edit", return_value=Image.new("RGB",(12,12),"red"))
            edit = provider.start()
            self.addCleanup(provider.stop)
            for n, (scope, prompt, expected_calls) in enumerate([
                ("order-one", "提取", 1), ("order-one", "提取", 1),
                ("order-one", "镂空", 2), ("order-two", "提取", 3),
                ("order-one", "提取", 4),
            ]):
                if n == 4:
                    Image.new("RGB", (12, 12), "blue").save(photo)
                work = root / ("1234567890abcdef-" + str(n))
                work.mkdir()
                with patch.object(artist.Models, "__init__", return_value=None):
                    path, reused = artist.generate_for_order(work, 1, scope, [photo], prompt, "1024x1536")
                self.assertTrue(path.is_file())
                self.assertEqual(reused, n == 1)
                self.assertEqual(edit.call_count, expected_calls)

    def test_revision_psd_keeps_layers_for_initial_and_supplemental_inputs(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            initial, extra = root / "revision-0.psd", root / "revision-1.psd"
            initial.write_bytes(b"layered initial content")
            extra.write_bytes(b"layered supplemental content")
            def inspect(cli, project, directory, *unused):
                files = json.loads((directory / "order.json").read_text())["inputs"]["annotation"]
                self.assertEqual([initial.read_bytes(), extra.read_bytes()], [(directory / name).read_bytes() for name in files])
                self.assertTrue(all(name.endswith(".psd") for name in files))
                (directory / "action.json").write_text(json.dumps({"action": "blocked", "reason": "附件核验完成"}))
            with patch.object(artist, "configuration", return_value=(root, "codex")), patch.object(artist, "invoke", inspect):
                with self.assertRaisesRegex(artist.Manual, "附件核验完成"):
                    artist.produce(root, [], [], None, {}, {}, lambda: None,
                                   revision_images=[initial], updates=lambda: ("补充稿", [extra]))

    def test_thirteenth_turn_reaches_project_decision(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            image = root / "photo.png"
            Image.new("RGB", (16, 16), "red").save(image)
            def choose(cli, project, directory, prompt, work, step, *unused):
                action = ({"action": "blocked", "reason": "项目请求补充孔位"}
                          if step == 13 else {"action": "generate", "references": ["photo-0.png"],
                          "prompt": "保留模板", "size": [16, 16]})
                (directory / "action.json").write_text(json.dumps(action))
            with patch.object(artist, "configuration", return_value=(root, "codex")), \
                 patch.object(artist, "invoke", choose), \
                 patch.object(artist.Models, "__init__", return_value=None), \
                 patch.object(artist.Models, "nano_banana_3", return_value=[Image.open(image).copy()]):
                with self.assertRaisesRegex(artist.Manual, "项目请求补充孔位"):
                    artist.produce(root, [image], [], None, {}, {}, lambda: None)

if __name__ == "__main__":
    unittest.main()
