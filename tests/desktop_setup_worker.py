"""实际 ASAR 应用/撤销在隔离目录；不会启动 Electron 窗口。"""
import hashlib
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('worker', ROOT / 'scripts/desktop-setup-worker.py')
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


@unittest.skipUnless(sys.platform == 'win32', '使用 Windows PowerShell 和 Windows 命令行参数解析')
class SetupProcessProbe(unittest.TestCase):
    def test_preserve_non_ascii_arguments(self):
        # 仅替换进程记录，使用真实 PowerShell 管道、筛选和参数解析。子进程从简体中文代码页开始。
        actual_run = subprocess.run
        expected = ['--user-data-dir=测试 目录 🌿', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0']

        def synthetic_processes(command, **kwargs):
            env = kwargs['env']
            exe = env['CRATE_PATCH_EXE']
            main = {'ProcessId': 21, 'ParentProcessId': 10, 'ExecutablePath': exe,
                    'CommandLine': subprocess.list2cmdline([exe, '--discard', *expected])}
            env['CRATE_TEST_PROCESSES'] = json.dumps([
                main, dict(main, ProcessId=22, ParentProcessId=21),
                dict(main, ProcessId=23, CommandLine='child --type=renderer')
            ])
            query = command[-1]
            self.assertEqual(query.count('Get-CimInstance Win32_Process'), 1)
            query = query.replace('Get-CimInstance Win32_Process', '($env:CRATE_TEST_PROCESSES | ConvertFrom-Json)')
            command[-1] = '[Console]::OutputEncoding=[Text.Encoding]::GetEncoding(936); ' + query
            return actual_run(command, **kwargs)

        with patch.object(subprocess, 'run', side_effect=synthetic_processes):
            self.assertEqual(worker.restart_arguments(ROOT), expected)

    def test_localized_error_keeps_process_guard(self):
        spec = importlib.util.spec_from_file_location('launcher', ROOT / 'scripts/desktop-patch-launcher.py')
        launcher = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(launcher)
        actual_run = subprocess.run

        def fail_query(command, **kwargs):
            # 错误流含非 UTF-8 字节，主线程应按退出码拒绝操作，管道读取线程也不能抛错。
            command[-1] = '$b=[byte[]](206,222,183,168); [Console]::OpenStandardError().Write($b,0,$b.Length); exit 1'
            return actual_run(command, **kwargs)

        with patch.object(subprocess, 'run', side_effect=fail_query), patch.object(threading, 'excepthook') as errors:
            for probe in (launcher.running, worker.restart_arguments):
                with self.subTest(probe=probe.__name__), self.assertRaisesRegex(RuntimeError, '未修改程序'):
                    probe(ROOT)
            errors.assert_not_called()


class SetupWorker(unittest.TestCase):
    def setUp(self):
        self.base = Path(tempfile.mkdtemp(prefix='setup-worker-', dir=ROOT / 'work'))
        self.target = self.base / 'desktop'
        (self.target / 'resources').mkdir(parents=True)
        (self.target / 'DeepSeek Harness.exe').write_bytes(b'not executed')
        self.job = self.base / 'job'
        self.job.mkdir()
        manifest = json.loads((ROOT / 'packaging/desktop-bootstrap/manifest.json').read_bytes())
        for file in manifest['files']:
            dest = self.job / file
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / file, dest)
        self.report = self.base / 'task.json'
        self.config = self.job / 'job.json'
        self.config.write_text(json.dumps({'id': 'test', 'root': str(self.target), 'report': str(self.report), 'componentId': 'test', 'startedAt': 0}))

    def test_unknown_archive_preserved(self):
        archive = self.target / 'resources/app.asar'
        archive.write_bytes(b'unknown')
        self.assertEqual(worker.execute(self.config), 1)
        self.assertEqual(archive.read_bytes(), b'unknown')
        self.assertEqual(json.loads(self.report.read_text())['status'], 'failed')
        self.assertFalse((self.target / '.crate-setup.lock').exists())

    def test_busy_worker_refused(self):
        (self.target / '.crate-setup.lock').write_text('another worker')
        self.assertEqual(worker.execute(self.config), 1)
        self.assertEqual((self.target / '.crate-setup.lock').read_text(), 'another worker')

    def test_real_apply_and_restore_no_desktop_launch(self):
        original = ROOT / 'work/desktop-profile-isolated/resources/app.asar.crate-original'
        if not original.exists(): self.skipTest('Exact official Desktop fixture not available')
        archive = self.target / 'resources/app.asar'
        shutil.copyfile(original, archive)
        # Launcher and process-state probes run for real. Only the final Electron start is suppressed.
        actual_popen = subprocess.Popen
        launches = []
        def popen(args, *rest, **kw):
            if args[0] == str(self.target / 'DeepSeek Harness.exe'):
                launches.append(args); return None
            return actual_popen(args, *rest, **kw)
        with patch.object(worker.subprocess, 'Popen', side_effect=popen), patch.object(worker, 'restart_arguments', return_value=[]):
            self.assertEqual(worker.execute(self.config), 0)
        self.assertEqual(len(launches), 1)
        state = json.loads(self.report.read_text())
        self.assertEqual(state['status'], 'applied')
        receipt = json.loads((self.target / 'resources/crate-profile-patch.json').read_text())
        self.assertEqual(receipt['componentId'], 'test')
        self.assertEqual(hashlib.sha256(archive.read_bytes()).hexdigest(), receipt['patchedSha256'])
        restored = subprocess.run([sys.executable, '-B', str(self.job / 'scripts/desktop-patch-launcher.py'), 'restore', '--root', str(self.target), '--yes'], capture_output=True, creationflags=subprocess.CREATE_NO_WINDOW)
        self.assertEqual(restored.returncode, 0, restored.stdout.decode(errors='replace'))
        self.assertEqual(hashlib.sha256(archive.read_bytes()).hexdigest(), receipt['originalSha256'])
        (self.base / 'verification.json').write_text(json.dumps({'status': 'PASS', 'actualAsarApplyRestore': True, 'desktopRestart': 'UNTESTED', 'desktopWindowsOpened': 0}))


if __name__ == '__main__': unittest.main()
