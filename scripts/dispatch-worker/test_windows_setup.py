"""Exercise only synthetic local packages; no installer, network or station is started."""
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch
from zipfile import ZipFile

import windows_build as builder
import windows_setup as setup


class Package(unittest.TestCase):
    def mocked(self, target, attr, *args, **kwargs):
        context = patch.object(target, attr, *args, **kwargs)
        self.addCleanup(context.stop)
        return context.start()

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.source, self.parent = self.base / '解压 目录', self.base / '独立画师'
        self.wheels, self.code = self.base / 'wheels', self.base / 'code'
        for folder in self.parent, self.wheels, self.code:
            folder.mkdir()
        self.mocked(builder, 'HERE', self.code)
        for name in (*setup.worker_names('development'), 'windows_acceptance.py', 'windows_guided.py', 'windows_resident.py'):
            (self.code / name).write_bytes(b'fixture')
        (self.code / 'windows_setup.py').write_bytes(Path(setup.__file__).read_bytes())
        for name in ('print_alignment.py', 'print_alignment.md', 'runninghub_images.py', 'artwork_history.py'):
            (self.code / name).write_bytes(Path(setup.__file__).with_name(name).read_bytes())
        self.wheel = self.wheels / 'fixture-1-py3-none-any.whl'
        self.wheel.write_bytes(b'offline')
        hashes = {'wheels/' + self.wheel.name: sha256(self.wheel.read_bytes()).hexdigest()}
        self.mocked(setup, 'WHEELS_SHA256', sha256(json.dumps(hashes, separators=(',', ':')).encode()).hexdigest())
        self.mocked(builder, 'HELPERS', {k: sha256(b'example').hexdigest() for k in builder.HELPERS})
        docs = {f'project/{builder.SKILL}/{f}': 'example' for f in builder.FILES}
        raw = json.dumps({'files': {**docs, 'unrelated': 'not included'}}).encode()
        self.reviewed = self.base / (sha256(raw).hexdigest() + '.json')
        self.reviewed.write_bytes(raw)
        self.zip = self.base / 'fixture.zip'

    def build(self, mode='development'):
        builder.build(self.zip, self.reviewed, self.wheels, mode, ['cdn.example.com'], 1)

    def extract(self, mode='development'):
        self.build(mode)
        with ZipFile(self.zip) as archive:
            archive.extractall(self.source)
        self.listing = self.source / 'manifest.json'
        pin = sha256(self.listing.read_bytes()).hexdigest()
        self.assertIn(pin.encode(), (self.source / 'windows_setup.py').read_bytes())
        self.mocked(setup, 'MANIFEST_SHA256', pin)

    def stage(self):
        return setup.stage(self.source, self.parent)

    def test_artist_techniques_are_optional_and_available_in_both_packages(self):
        for mode in ('development', 'production'):
            with self.subTest(mode=mode):
                self.zip = self.base / (mode + '.zip')
                self.build(mode)
                with ZipFile(self.zip) as archive:
                    guide = archive.read('project/AGENTS.md').decode()
                    skill = archive.read(f'project/{builder.SKILL}/SKILL.md').decode()
                    entry = archive.read(f'project/{builder.SKILL}/references/订单制作入口.md').decode()
                    self.assertIn('print_alignment.md', guide)
                    self.assertIn('印刷前的平面设计', guide)
                    reference = archive.read(f'project/{builder.SKILL}/references/print_alignment.md').decode()
                    for concept in ('长宽比', '刻意倾斜', '异形', '证据不足'):
                        self.assertIn(concept, reference)
                    for path in ('scripts/print_alignment.py', 'references/print_alignment.md'):
                        self.assertEqual(archive.read(f'project/{builder.SKILL}/{path}'),
                                         (self.code / Path(path).name).read_bytes())
                self.assertIn('技法参考', guide)
                self.assertNotIn('回图只按实拍差异局修', skill)
                self.assertEqual(entry.count('## 技法参考'), 1)
                self.assertIn('background=transparent', entry)
                self.assertIn('浅色印花', entry)
                if mode == 'production':
                    self.assertIn('可优先考虑 nano-banana-3', skill)
                    self.assertIn('GPT 仍是主选', skill)
                if mode == 'development':
                    self.assertTrue(entry.startswith('example'))
                self.assertNotIn('新旧位置', guide)
                for technique in ('透视', '新旧位置', '缩小20%', '白墨', '低清处用原照定位', '平切、漏抠'):
                    self.assertIn(technique, entry.split('## 技法参考')[1])

    def test_single_install_entry_then_local_menu(self):
        self.extract()
        self.assertEqual([f.name for f in self.source.rglob('*.cmd')], ['安装并检查.cmd'])
        self.assertIn(b'py -3.12 -I -B -X utf8 windows_setup.py', setup.INSTALL)
        self.assertIn(b'%LOCALAPPDATA%', setup.INSTALL)
        self.assertNotIn(b'\n', setup.INSTALL.replace(b'\r\n', b''))
        self.assertFalse((self.source / 'unrelated').exists())
        root = self.stage()
        self.assertEqual(root, self.parent / 'development')
        self.assertEqual((root / '管理画师.cmd').read_bytes(), setup.MENU)
        self.assertIn(b'windows_service.py menu', setup.MENU)
        self.assertIn(b'if not exist "installed"', setup.MENU)
        self.assertFalse((root / '安装并检查.cmd').exists())
        for module in ('windows_pilot.py', 'image_channels.py', 'trial_auto.py'):
            self.assertTrue((root / 'worker' / module).is_file())
        guide = (root / 'project/AGENTS.md').read_text(encoding='utf-8')
        self.assertEqual(guide, builder.GUIDE)
        self.assertNotEqual((root/'project'/builder.SKILL/'SKILL.md').read_text(encoding='utf-8'),builder.PRODUCTION_DOCS['SKILL.md'])
        self.assertIn('先读 .agents/skills/phone-case-print-extraction/references/订单制作入口.md', guide)
        self.assertIn('谷歌和 GPT 同为主选', guide)
        self.assertIn('按需付费重画，不限次数', guide)
        self.assertIn('仅修改分层时保留原画，不生图', guide)
        self.assertNotIn('至少一次真实生图', guide)

    def test_production_does_not_bundle_developer_commands(self):
        self.extract('production')
        root = self.stage()
        self.assertEqual(root, self.parent / 'production')
        self.assertNotIn('Yanzu', (root / 'project/AGENTS.md').read_text(encoding='utf-8'))
        self.assertFalse((self.parent / 'development').exists())
        self.assertTrue((root / 'worker/image_channels.py').is_file())
        self.assertTrue((root / 'worker/artist_usage.py').is_file())
        self.assertTrue((root / 'worker/artwork_history.py').is_file())
        from runninghub_images import TOOLS
        content = (root/'project/.agents/skills/runninghub-images/SKILL.md').read_text(encoding='utf8')
        for name in TOOLS:
            self.assertIn(f'| {name} |', content)
        self.assertNotIn('https:',content)
        self.assertLess(len(content.encode()),2400)
        for module in ('windows_pilot.py', 'trial_auto.py', 'windows_acceptance.py',
                       'windows_guided.py', 'windows_resident.py'):
            self.assertFalse((root / 'worker' / module).exists())

    def test_production_guide_starts_with_order_and_keeps_reviewed_references(self):
        self.extract('production')
        root = self.stage()
        manifest = json.loads(self.listing.read_bytes())
        entry = 'project/AGENTS.md'
        guide = (root / entry).read_text(encoding='utf-8')
        self.assertTrue(guide.startswith('# 造梦网站订单\n\n1. 先看本单 order.json'))
        self.assertNotIn('网站订单段落', guide)
        for name, text in builder.PRODUCTION_DOCS.items():
            self.assertEqual((root/'project'/builder.SKILL/name).read_text(encoding='utf-8'),text)
            self.assertLess(len(text.encode()),2400)
            self.assertNotIn('intake.md',text)
        self.assertIn('inspection.result',builder.PRODUCTION_DOCS['SKILL.md'])
        self.assertNotIn('至少一次真实生图', guide)
        for policy in ('自主选择本轮可用模型，无固定顺序', '不限生图次数', '费用或回执不明先停止',
                       '仅修改分层时保留原画，不生图', '只交底色、元素两层', '人工终审'):
            self.assertIn(policy, guide)
        for name in (entry, *(f'project/{builder.SKILL}/{name}' for name in builder.FILES)):
            with self.subTest(name=name):
                self.assertEqual(manifest[name], sha256((root / name).read_bytes()).hexdigest())

    def test_resident_test_contains_only_regular_queue_and_its_own_guard(self):
        self.extract('resident_test')
        root = self.stage()
        self.assertEqual(root, self.parent / 'resident_test')
        self.assertEqual({p.name for p in (root / 'worker').iterdir()}, {*setup.WORKER, 'windows_resident.py', 'image_channels.py'})
        guide = (root / 'project/AGENTS.md').read_text(encoding='utf-8')
        self.assertEqual(guide, builder.GUIDE + builder.RESIDENT_GUIDE)
        self.assertIn('Yanzu 谷歌或 GPT 主通道', guide)
        self.assertIn('付费重画，不限次数', guide)
        self.assertIn('禁止生图', guide)
        with self.assertRaises(ValueError):
            setup.validate_config(dict(mode='resident_test', slots=2, hosts=['cdn.example.com']))
        with self.assertRaises(RuntimeError):
            setup.stage(self.source, self.parent, pilot=True)

    def test_isolated_acceptance_has_one_slot_and_no_legacy_pilot(self):
        self.extract('acceptance')
        root = self.stage()
        self.assertEqual(root.name, 'acceptance')
        self.assertTrue((root / 'worker/windows_acceptance.py').is_file())
        self.assertFalse((root / 'worker/windows_pilot.py').exists())
        with self.assertRaises(ValueError):
            setup.validate_config(dict(mode='acceptance', slots=2, hosts=['cdn.example.com']))
        with self.assertRaises(RuntimeError):
            setup.stage(self.source, self.parent, pilot=True)

    def test_guided_has_private_jobs_and_neither_bridge_nor_login_entry(self):
        self.extract('guided')
        root = self.stage()
        self.assertEqual(root, self.parent / 'guided')
        self.assertTrue((root / 'jobs').is_dir())
        self.assertTrue((root / 'worker/windows_guided.py').is_file())
        self.assertTrue((root / 'worker/windows_acceptance.py').is_file())
        for name in ('windows_pilot.py', 'trial_auto.py', 'image_channels.py'):
            self.assertFalse((root / 'worker' / name).exists())
        with self.assertRaises(ValueError):
            setup.validate_config(dict(mode='guided', slots=2, hosts=['cdn.example.com']))
        with self.assertRaises(RuntimeError):
            setup.stage(self.source, self.parent, pilot=True)

    def test_bad_config(self):
        valid = dict(mode='production', hosts=['cdn.example.com'], slots=1)
        for bad in ({'slots': True}, {'slots': 21}, {'hosts': 'x'}, {'hosts': []}, {'mode': '../production'},
                    {'hosts': ['user@host']}, {'token': 'unused'}):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                setup.validate_config({**valid, **bad})

    def test_reinstall_verifies_both_copies_preserving_jobs(self):
        self.extract()
        root = self.stage()
        job = root / 'jobs/billing-review-abc.json'
        job.write_bytes(b'keep')
        (root / 'project/视觉设计').mkdir()
        (root / 'station.log').touch()
        self.assertEqual(self.stage(), root)
        for directory in self.source, root:
            for name in ('worker/worker.py', 'station.json', 'wheels/' + self.wheel.name, 'manifest.json'):
                file = directory / name
                data = file.read_bytes()
                file.write_bytes(b'changed')
                with self.subTest(name=name), self.assertRaises(RuntimeError):
                    self.stage()
                self.assertEqual(file.read_bytes(), b'changed')
                file.write_bytes(data)
        (root / 'worker/worker.py').unlink()
        with self.assertRaises(RuntimeError):
            self.stage()
        self.assertEqual(job.read_bytes(), b'keep')

    def test_no_additional_files_or_redirected_folders(self):
        self.extract()
        root = self.stage()
        for directory in self.source, root:
            for name in ('extra', 'wheels/more.whl', 'project/other', 'worker/other.py'):
                file = directory / name
                file.touch()
                with self.subTest(name=name), self.assertRaises(RuntimeError):
                    self.stage()
                file.unlink()
        for name in ('worker', 'project', 'jobs'):
            path = root / name
            original = self.base / name
            path.rename(original)
            path.symlink_to(original, target_is_directory=True)
            with self.assertRaises(RuntimeError):
                self.stage()
            path.unlink()
            original.rename(path)
        os.link(root / 'worker/worker.py', self.base / 'alias')
        with self.assertRaises(RuntimeError):
            self.stage()

    def test_rejects_linked_parents_before_writing(self):
        self.extract()
        link = self.base / 'shortcut'
        link.symlink_to(self.parent, target_is_directory=True)
        with self.assertRaises(RuntimeError):
            setup.local_folder(link / 'new', create=True)
        self.assertFalse((self.parent / 'new').exists())
        with self.assertRaises(RuntimeError):
            setup.stage(self.source, link)
        self.assertFalse(list(self.parent.iterdir()))

    def test_invalid_manifest_paths(self):
        self.extract()
        files = json.loads(self.listing.read_bytes())
        for name in ('/absolute', '../jobs/a', 'worker/../a', 'D:/a', 'worker/a:stream', 'worker\\a', 'worker//a'):
            self.listing.write_bytes(json.dumps({**files, name: '0' * 64}).encode())
            with patch.object(setup, 'MANIFEST_SHA256', sha256(self.listing.read_bytes()).hexdigest()), \
                    self.subTest(name=name), self.assertRaises(ValueError):
                self.stage()
        self.assertFalse(list(self.parent.iterdir()))

    def test_changed_extra_missing_and_linked_wheels_rejected(self):
        extra = self.wheels / 'other-1-py3-none-any.whl'
        extra.touch()
        with self.assertRaises(ValueError):
            self.build()
        extra.unlink()
        self.wheel.write_bytes(b'changed')
        with self.assertRaises(ValueError):
            self.build()
        self.wheel.unlink()
        with self.assertRaises(ValueError):
            self.build()
        self.wheel.symlink_to(self.reviewed)
        with self.assertRaises(RuntimeError):
            self.build()
        self.assertFalse(self.zip.exists())

    def test_partial_zip_not_published_or_overwritten(self):
        with patch.object(ZipFile, 'writestr', side_effect=OSError), self.assertRaises(OSError):
            self.build()
        self.assertFalse(self.zip.exists())
        with patch.object(ZipFile, 'testzip', return_value='worker/worker.py'), self.assertRaises(RuntimeError):
            self.build()
        self.assertFalse(self.zip.exists())
        self.zip.write_bytes(b'original')
        with self.assertRaises(FileExistsError):
            self.build()
        self.assertEqual(self.zip.read_bytes(), b'original')

    def fake_run(self, args, **kwargs):
        self.assertTrue(kwargs['check'])
        self.assertEqual(kwargs['env']['PIP_CONFIG_FILE'], os.devnull)
        self.assertNotIn('PIP_FIND_LINKS', kwargs['env'])
        if '--copies' in args:
            venv = args[-1]
            (venv / 'Scripts').mkdir(parents=True)
            (venv / 'Scripts/python.exe').write_bytes(b'fixture')
            (venv / 'pyvenv.cfg').touch()
        elif 'install' in args:
            for option in ('--no-deps', '--no-index', '--only-binary=:all:', '--isolated', '--disable-pip-version-check'):
                self.assertIn(option, args)
            self.assertEqual(args[-1], kwargs['cwd'] / 'wheels' / self.wheel.name)
        else:
            self.assertEqual(args[-1], 'check')

    def test_failed_pip_is_recoverable_without_running_old_python(self):
        self.extract()
        root = self.stage()
        def failed(args, **kwargs):
            self.fake_run(args, **kwargs)
            if 'install' in args:
                raise subprocess.CalledProcessError(1, args)
        with patch.object(subprocess, 'run', side_effect=failed), self.assertRaises(subprocess.CalledProcessError):
            setup.prepare_environment(root)
        self.assertFalse((root / 'installed').exists())
        self.assertTrue((root / 'installing').exists())
        (root / 'venv/Scripts/python.exe').write_bytes(b'partial')
        with patch.dict(os.environ, PIP_FIND_LINKS='ignored'), patch.object(subprocess, 'run', side_effect=self.fake_run) as run:
            python = setup.prepare_environment(self.stage())
            self.assertEqual(run.call_count, 3)
            self.assertEqual(setup.prepare_environment(self.stage()), python)
            self.assertEqual(run.call_count, 3)
        self.assertEqual(python.read_bytes(), b'fixture')
        self.assertFalse((root / 'installing').exists())
        self.assertEqual(next(self.parent.glob('未完成安装-*/venv/Scripts/python.exe')).read_bytes(), b'partial')

    def test_unknown_or_changed_environment_not_executed(self):
        self.extract()
        root = self.stage()
        venv = root / 'venv'
        venv.mkdir()
        with patch.object(subprocess, 'run') as run, self.assertRaises(RuntimeError):
            setup.prepare_environment(self.stage())
        run.assert_not_called()
        venv.rmdir()
        with patch.object(subprocess, 'run', side_effect=self.fake_run):
            setup.prepare_environment(root)
        for file in (venv / 'Scripts/python.exe', venv / 'pyvenv.cfg', root / 'installed'):
            old = file.read_bytes()
            file.write_bytes(b'changed')
            with self.assertRaises(RuntimeError):
                setup.prepare_environment(self.stage())
            file.write_bytes(old)
        (venv / 'injected.pth').touch()
        with self.assertRaises(RuntimeError):
            setup.prepare_environment(self.stage())

    def test_only_successful_check_can_offer_menu_no_automatic_enable(self):
        for code, answer, expected in ((1, '1', ['check']), (0, '', ['check']), (0, '1', ['check', 'menu'])):
            with patch.object(subprocess, 'call', return_value=code) as call, patch('builtins.input', return_value=answer), \
                    patch('sys.stdin') as stdin:
                stdin.isatty.return_value = True
                self.assertEqual(setup.check_station(self.parent, 'python'), code)
                self.assertEqual([c.args[0][-1] for c in call.call_args_list], expected)

    def test_pilot_entry_delegates_one_check_and_consent_to_development_service(self):
        self.extract()
        root = setup.stage(self.source, self.parent, pilot=True)
        with patch.object(subprocess, 'call', return_value=7) as call, patch('builtins.input') as prompt:
            self.assertEqual(setup.check_station(root, 'python', pilot=True), 7)
            call.assert_called_once_with(['python', '-I', '-B', '-X', 'utf8', root / 'worker/windows_service.py', 'pilot'],
                                         cwd=root)
            prompt.assert_not_called()

    def test_pilot_rejects_production_before_copy_or_launch(self):
        self.extract('production')
        with self.assertRaises(RuntimeError):
            setup.stage(self.source, self.parent, pilot=True)
        self.assertFalse(list(self.parent.iterdir()))
        with patch.object(subprocess, 'call') as call, self.assertRaises(RuntimeError):
            setup.check_station(self.parent / 'production', 'python', pilot=True)
        call.assert_not_called()

    def test_bootstrap_only_accepts_literal_pilot_or_no_args(self):
        with patch.object(setup, 'install', return_value=0) as install:
            for args in (['enable'], ['run'], ['pilot', 'extra'], ['production'], ['--pilot']):
                with self.assertRaises(ValueError):
                    setup.main(args)
            install.assert_not_called()
            self.assertEqual(setup.main([]), 0)
            install.assert_called_once_with(pilot=False)
            install.reset_mock()
            self.assertEqual(setup.main(['pilot']), 0)
            install.assert_called_once_with(pilot=True)

    def test_changed_wheel_during_venv_creation_never_reaches_pip(self):
        self.extract()
        root = self.stage()
        def changed(args, **kwargs):
            self.fake_run(args, **kwargs)
            (root / 'wheels' / self.wheel.name).write_bytes(b'changed')
        with patch.object(subprocess, 'run', side_effect=changed) as run, self.assertRaises(ValueError):
            setup.prepare_environment(root)
        self.assertEqual(run.call_count, 1)
        self.assertFalse((root / 'installed').exists())


if __name__ == '__main__':
    unittest.main()
