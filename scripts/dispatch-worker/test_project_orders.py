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

    def run_codex_steps(self, work, statuses, lease=None, write_action=False, emit_thread=True):
        directory = work / "design"
        directory.mkdir()
        session = work / "thread-id"
        thread_id = "a7a1e831-693b-4616-9ce2-348e749fc20a"
        calls = []
        def launch(args, stdin, stdout, **kwargs):
            calls.append(list(args))
            if len(calls) > 1:
                self.assertEqual(args[-3:], ["resume", thread_id, "-"])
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
                artist.invoke("codex", work, directory, "核对本轮", work, 2, lease or Mock(), Mock(), "verify", session)
        return run, calls

    def test_codex_resumes_current_step_after_gateway_errors(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            run, calls = self.run_codex_steps(root, [502, 503, 504, None], write_action=True)
            run()
            self.assertEqual(len(calls), 4)
            self.assertEqual(len(list(root.glob("codex-2*.log"))), 4)
            self.assertIn("502", (root / "codex-2.log").read_text())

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
            run, calls = self.run_codex_steps(Path(tmp), [503] * 4)
            with self.assertRaisesRegex(artist.Manual, r"503.*3 次"):
                run()
            self.assertEqual(len(calls), 4)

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
            with patch.object(artist, "configuration", return_value=(root, "codex")), patch.object(artist, "invoke", choose), patch.object(artist.Models, "__init__", return_value=None), patch.object(artist.Models, "edit", return_value=Image.open(image).copy()):
                with self.assertRaisesRegex(artist.Manual, "项目请求补充孔位"):
                    artist.produce(root, [image], [], None, {}, {}, lambda: None)

if __name__ == "__main__":
    unittest.main()
