"""Regression checks for resumable artwork production without paid provider calls."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from PIL import Image
import project_artist as artist
import worker


class ProjectOrders(unittest.TestCase):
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
