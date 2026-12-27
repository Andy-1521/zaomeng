"""Platform adapter regressions; Windows APIs are isolated behind mocks."""
import errno
import importlib
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch
from contextlib import nullcontext

import artwork


class WindowsCredentialTests(unittest.TestCase):
    def test_windows_generic_password_and_binary_api_token(self):
        for data in (b"abc123", "abc123".encode("utf-16-le")):
            win32cred = SimpleNamespace(
                CRED_TYPE_GENERIC=1, CredRead=Mock(return_value={"CredentialBlob": data})
            )
            with self.subTest(data=data), patch.object(sys, "platform", "win32"), patch.object(
                importlib, "import_module", return_value=win32cred
            ):
                self.assertEqual(artwork.keychain("visual-design.runninghub.api"), "abc123")

    def test_reads_generic_credential_manager_entry(self):
        credential = {"CredentialBlob": "local-secret"}
        win32cred = SimpleNamespace(
            CRED_TYPE_GENERIC=1,
            CredRead=Mock(return_value=credential),
        )
        with patch.object(sys, "platform", "win32"), patch.object(
            importlib, "import_module", return_value=win32cred
        ):
            self.assertEqual(artwork.keychain("visual-design.runninghub.api"), "local-secret")

        win32cred.CredRead.assert_called_once_with("visual-design.runninghub.api", 1)

    def test_missing_pywin32_has_actionable_error(self):
        with patch.object(sys, "platform", "win32"), patch.object(
            importlib, "import_module", side_effect=ImportError("missing")
        ), self.assertRaisesRegex(artwork.Manual, "pywin32"):
            artwork.keychain("visual-design.runninghub.api")

    def test_missing_credential_does_not_leak_failure_details(self):
        api = SimpleNamespace(CRED_TYPE_GENERIC=1, CredRead=Mock(side_effect=OSError("private detail")))
        modules = {"win32cred": api, "pywintypes": SimpleNamespace(error=OSError)}
        with patch.object(sys, "platform", "win32"), patch.object(
            importlib, "import_module", side_effect=modules.__getitem__
        ), self.assertRaisesRegex(artwork.Manual, "通用凭据") as error:
            artwork.keychain("visual-design.runninghub.api")
        self.assertNotIn("private detail", str(error.exception))

    def test_rejects_corrupt_or_empty_windows_credential(self):
        for data in (b"\xff", b"", b"\0\0", b"x\ny", None):
            api = SimpleNamespace(CRED_TYPE_GENERIC=1, CredRead=Mock(return_value={"CredentialBlob": data}))
            with self.subTest(data=data), patch.object(sys, "platform", "win32"), patch.object(
                importlib, "import_module", return_value=api
            ), self.assertRaisesRegex(artwork.Manual, "凭据"):
                artwork.keychain("visual-design.runninghub.api")


class WindowsPhotoshopTests(unittest.TestCase):
    def test_waiting_probe_never_launches_photoshop_or_executes_jsx(self):
        app = SimpleNamespace(Version='24.0', Documents=SimpleNamespace(Count=0), DoJavaScriptFile=Mock())
        client = SimpleNamespace(GetActiveObject=Mock(return_value=app), Dispatch=Mock())
        with patch.object(importlib, 'import_module', return_value=client):
            self.assertEqual(artwork._photoshop_com(None, active_only=True), '24.0')
            app.Documents.Count = 1
            with self.assertRaises(artwork.PhotoshopBusy):
                artwork._photoshop_com(None, active_only=True)
            client.GetActiveObject.side_effect = OSError('not running')
            with self.assertRaises(OSError):
                artwork._photoshop_com(None, active_only=True)
        client.Dispatch.assert_not_called()
        app.DoJavaScriptFile.assert_not_called()
        with patch.object(sys, 'platform', 'win32'), patch.object(artwork.subprocess, 'run',
                return_value=SimpleNamespace(returncode=0, stdout=b'24.0\n')) as run:
            artwork.check_photoshop_idle(active_only=True)
            self.assertEqual(run.call_args.args[0][-2:], ['--photoshop-com', '--active-only'])

    def test_documents_block_probe_and_assembly_without_reading_user_files(self):
        for jsx in (None, 'assemble.jsx'):
            app = SimpleNamespace(Documents=SimpleNamespace(Count=1), DoJavaScriptFile=Mock(), Version='24.0')
            client = SimpleNamespace(Dispatch=Mock(return_value=app), GetActiveObject=Mock(return_value=app))
            with self.subTest(jsx=jsx), patch.object(importlib, 'import_module', return_value=client), \
                    self.assertRaises(artwork.PhotoshopBusy):
                artwork._photoshop_com(jsx)
            app.DoJavaScriptFile.assert_not_called()

    def test_busy_probe_has_a_distinct_result_and_never_retries_ambiguous_failure(self):
        for code, out, busy in [(3, b'ps-busy\r\n', True), (3, b'', False), (1, b'ps-busy', False)]:
            with self.subTest(code=code, out=out), patch.object(artwork.subprocess, 'run',
                    return_value=SimpleNamespace(returncode=code, stdout=out)) as run, \
                    self.assertRaises(artwork.PhotoshopUnavailable) as caught:
                artwork._windows_photoshop('assemble.jsx')
            self.assertEqual(isinstance(caught.exception, artwork.PhotoshopBusy), busy)
            run.assert_called_once()

    def test_unavailable_document_count_never_runs_jsx_or_reports_an_idle_station(self):
        for invalid in (-1, None, False, '0'):
            app = SimpleNamespace(Documents=SimpleNamespace(Count=invalid), DoJavaScriptFile=Mock())
            with self.subTest(count=invalid), patch.object(importlib, 'import_module', return_value=Mock(GetActiveObject=lambda _: app)), \
                    self.assertRaises(artwork.PhotoshopUnavailable) as caught:
                artwork._photoshop_com('assemble.jsx')
            self.assertNotIsInstance(caught.exception, artwork.PhotoshopBusy)
            app.DoJavaScriptFile.assert_not_called()
        with patch.object(artwork, '_windows_photoshop', return_value='') as probe:
            with patch.object(sys, 'platform', 'darwin'):
                artwork.check_photoshop_idle()
            probe.assert_not_called()
            with patch.object(sys, 'platform', 'win32'), self.assertRaises(artwork.PhotoshopUnavailable):
                artwork.check_photoshop_idle()

    def test_contradictory_markers_do_not_retry(self):
        with tempfile.TemporaryDirectory() as temporary, patch.object(sys, 'platform', 'win32'), \
                patch.object(artwork, 'photoshop_lock', return_value=nullcontext()):
            work = Path(temporary)
            def conflict(jsx, timeout):
                (work/'ps-busy').write_text('busy')
                (work/'ps-ok').write_text('300')
                return True
            with patch.object(artwork, 'execute_photoshop_jsx', side_effect=conflict), \
                    self.assertRaises(artwork.PhotoshopUnavailable) as caught:
                artwork.photoshop(work, dict(work=str(work)))
            self.assertNotIsInstance(caught.exception, artwork.PhotoshopBusy)

    def test_jsx_rechecks_before_touching_preferences_and_rejects_stale_busy_markers(self):
        with tempfile.TemporaryDirectory() as temporary, patch.object(sys, 'platform', 'win32'), \
                patch.object(artwork, 'photoshop_lock', return_value=nullcontext()):
            work = Path(temporary)
            marker = work / 'ps-busy'
            def race(jsx, timeout):
                source = jsx.read_text(encoding='utf-8-sig')
                self.assertIn('"protectOpenDocuments": true', source)
                self.assertLess(source.index('spec.protectOpenDocuments && app.documents.length'),
                                source.index('app.preferences.rulerUnits'))
                marker.write_text('busy')
                return True
            with patch.object(artwork, 'execute_photoshop_jsx', side_effect=race), \
                    self.assertRaises(artwork.PhotoshopBusy):
                artwork.photoshop(work, dict(work=str(work)))
            with patch.object(artwork, 'execute_photoshop_jsx', return_value=False), self.assertRaises(artwork.Manual) as exc:
                artwork.photoshop(work, dict(work=str(work)))
            self.assertNotIsInstance(exc.exception, artwork.PhotoshopBusy)
            self.assertFalse(marker.exists())

    def test_photoshop_detects_current_failure_even_if_previous_attempt_succeeded(self):
        def fail(jsx, timeout):
            (jsx.parent/"ps-error.txt").write_text("暂存盘已满", encoding="utf-8-sig")
            return True

        with tempfile.TemporaryDirectory() as temporary, patch.object(sys, "platform", "win32"), \
                patch.dict(os.environ, LOCALAPPDATA=temporary), \
                patch.object(artwork, "photoshop_lock", return_value=nullcontext()), \
                patch.object(artwork, "execute_photoshop_jsx", side_effect=fail):
            work = Path(temporary)
            (work/"ps-ok").write_text("300", encoding="ascii")
            with self.assertRaisesRegex(artwork.PhotoshopUnavailable, "暂存盘"):
                artwork.photoshop(work, {})

    def test_photoshop_reopen_handles_bom_and_non_ascii_path(self):
        def assemble(jsx, timeout):
            self.assertTrue(jsx.read_bytes().startswith(b"\xef\xbb\xbf"))
            (jsx.parent/"ps-ok").write_text("300", encoding="utf-8-sig")
            return True

        psd = SimpleNamespace(width=2, height=2, size=(2, 2), depth=8, color_mode=SimpleNamespace(name="RGB"),
                              descendants=lambda: [])
        with tempfile.TemporaryDirectory() as temporary, patch.object(sys, "platform", "win32"), \
                patch.dict(os.environ, LOCALAPPDATA=temporary), \
                patch.object(artwork, "photoshop_lock", return_value=nullcontext()), \
                patch.object(artwork, "check_plate_space"), \
                patch.object(artwork, "execute_photoshop_jsx", side_effect=assemble), \
                patch.object(artwork.PSDImage, "open", return_value=psd), \
                patch.object(artwork, "raster", return_value=SimpleNamespace(size=psd.size)):
            work = Path(temporary)/"制版 文件"
            work.mkdir()
            _, _, checks = artwork.photoshop(work, {"work": str(work), "size": psd.size}, project_review=True)
            self.assertEqual(checks["ppi"], 300)

    def test_probe_uses_photoshop_com_version(self):
        app = SimpleNamespace(Version="24.0", Documents=SimpleNamespace(Count=0))
        client = SimpleNamespace(Dispatch=Mock(return_value=app))
        with patch.object(importlib, "import_module", return_value=client):
            self.assertEqual(artwork._photoshop_com(None), "24.0")

        client.Dispatch.assert_called_once_with("Photoshop.Application")

    def test_executes_existing_jsx_with_photoshop_com(self):
        app = SimpleNamespace(DoJavaScriptFile=Mock(return_value="ok"), Documents=SimpleNamespace(Count=0))
        client = SimpleNamespace(GetActiveObject=Mock(return_value=app), Dispatch=Mock())
        with tempfile.TemporaryDirectory() as temporary:
            jsx = Path(temporary) / "assemble.jsx"
            jsx.write_text("app.version")
            with patch.object(importlib, "import_module", return_value=client):
                artwork._photoshop_com(jsx.resolve())
                client.GetActiveObject.side_effect = OSError('closed during preparation')
                with self.assertRaises(OSError):
                    artwork._photoshop_com(jsx.resolve())

        app.DoJavaScriptFile.assert_called_once_with(str(jsx.resolve()))
        client.Dispatch.assert_not_called()

    def test_missing_pywin32_is_reported_for_photoshop_probe(self):
        with patch.object(sys, "platform", "win32"), patch.object(artwork.subprocess, "run",
            return_value=SimpleNamespace(returncode=2)
        ), self.assertRaisesRegex(artwork.Manual, "pywin32"):
            artwork.photoshop_version()

    def test_windows_com_runs_in_a_bounded_process(self):
        with patch.object(sys, "platform", "win32"), patch.object(artwork.subprocess, "run",
                return_value=SimpleNamespace(returncode=0, stdout=b"24.0\n")) as run:
            self.assertEqual(artwork.photoshop_version(), "24.0")
            self.assertEqual(run.call_args.kwargs["timeout"], 30)
            path = Path("/test/稿件/assemble.jsx").resolve()
            artwork.execute_photoshop_jsx(path, timeout=19)
            self.assertEqual(run.call_args.args[0][-1], str(path))
            self.assertEqual(run.call_args.kwargs["timeout"], 19)
            run.side_effect = subprocess.TimeoutExpired([], 19)
            with self.assertRaisesRegex(artwork.PhotoshopUnavailable, "超时"):
                artwork.execute_photoshop_jsx(path, timeout=19)

    def test_macos_photoshop_adapter_remains_osascript_based(self):
        result = SimpleNamespace(returncode=0, stdout=b"25.0\n")
        with patch.object(sys, "platform", "darwin"), patch.object(
            artwork.subprocess, "run", return_value=result
        ) as run:
            self.assertEqual(artwork.photoshop_version(), "25.0")

        self.assertEqual(run.call_args.args[0][0], "/usr/bin/osascript")


class WindowsPhotoshopLockTests(unittest.TestCase):
    def test_lock_serializes_and_unlocks_via_msvcrt(self):
        calls = []
        attempts = 0

        def locking(fd, mode, length):
            nonlocal attempts
            calls.append((mode, length))
            attempts += 1
            if attempts == 1:
                raise OSError(errno.EACCES, "lock held")

        msvcrt = SimpleNamespace(LK_NBLCK=1, LK_UNLCK=2, locking=locking)
        waiting = Mock()
        with tempfile.TemporaryDirectory() as temporary, patch.object(
            sys, "platform", "win32"
        ), patch.object(importlib, "import_module", return_value=msvcrt), patch.object(
            artwork.time, "sleep"
        ):
            lock_path = Path(temporary) / "photoshop.lock"
            with artwork.photoshop_lock(lock_path, on_wait=waiting):
                self.assertEqual(lock_path.read_bytes(), b"\0")

        self.assertEqual(calls, [(1, 1), (1, 1), (2, 1)])
        waiting.assert_called_once_with()

    def test_lock_does_not_read_the_byte_owned_by_another_process(self):
        msvcrt = SimpleNamespace(LK_NBLCK=1, LK_UNLCK=2, locking=Mock())
        with tempfile.TemporaryDirectory() as temporary, patch.object(
            sys, "platform", "win32"
        ), patch.object(importlib, "import_module", return_value=msvcrt):
            path = Path(temporary) / "photoshop.lock"
            path.write_bytes(b"\0")
            with path.open("a+b") as handle, patch.object(Path, "open", return_value=handle), \
                    patch.object(handle, "read", side_effect=PermissionError("locked")):
                with artwork.photoshop_lock(path):
                    pass


if __name__ == "__main__":
    unittest.main()
