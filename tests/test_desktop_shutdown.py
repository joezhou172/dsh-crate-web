"""在内存中执行补丁生成的停机逻辑，不启动 Desktop 或真实子进程。"""
import importlib.util
import os
from pathlib import Path
import subprocess
import unittest


ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('desktop_patch', ROOT / 'scripts/desktop-profile-patch.py')
patcher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(patcher)

# 保留受支持构建的补丁锚点，其他接口用可观测的替身承接。
FIXTURE = r'''
import assert from "node:assert/strict";
const signals = [];
const child = { kill: s => signals.push(s) };
const app = {}, DesktopPlatformView = class {};
let lifecycle;
const registerDesktopLifecycle = value => { lifecycle = value };
const DesktopUpdatePreparationError = Error, locale = { messages: {} };

async function stop(requireGraceful, graceful) {
		if (!graceful) child.kill("SIGTERM");
        if (requireGraceful && !graceful) return "unclean";
}

async function session() {
    let requireCleanStop = false, updateStopFailure, updateStoppedHost = false, shuttingDown = false;
    const host = {};
    const backend = {
        host,
        async stop() {
            this.host = undefined;
            const reason = await stop(requireCleanStop, this.graceful);
            if (reason) updateStopFailure = new Error(reason);
        }
    };
	const platformView = new DesktopPlatformView();
    const update = async () => {
			requireCleanStop = true;
        try {
            await backend.stop();
            updateStoppedHost = true;
            return updateStopFailure?.message;
        } finally { requireCleanStop = false; }
    };
    return { backend, update, maintain: lifecycle.stop };
}
'''


class DesktopShutdownTests(unittest.TestCase):
    def test_native_update_and_maintenance_are_isolated(self):
        program = patcher.patch_shutdown(FIXTURE) + r'''
const ordinary = await session();
assert.equal(await ordinary.update(), "unclean");
assert.deepEqual(signals.splice(0), ["SIGTERM"]);
const maintenance = await session();
await assert.rejects(maintenance.maintain(), /Crate maintenance: normal shutdown timed out/);
assert.deepEqual(signals, []);
const clean = await session();
clean.backend.graceful = true;
await clean.maintain();
assert.deepEqual(signals, []);

// 更新和维护同时到达时，只有先开始的操作可以接管本次退出。
const first = await session();
const updating = first.update();
await assert.rejects(first.maintain(), /Crate maintenance/);
assert.equal(await updating, "unclean");
assert.deepEqual(signals.splice(0), ["SIGTERM"]);
const second = await session();
const maintaining = assert.rejects(second.maintain(), /normal shutdown timed out/);
await assert.rejects(second.update(), /tasks-unavailable/);
await maintaining;
assert.deepEqual(signals, []);
'''
        result = subprocess.run(
            ['node', '--input-type=module', '-'], input=program, text=True, encoding='utf-8',
            capture_output=True, timeout=15,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0,
        )
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_unrecognized_handoff_must_not_be_patched(self):
        for anchor in ('if (!graceful) child.kill("SIGTERM");', 'requireCleanStop = true;'):
            for replacement in ('', anchor + '\n\t\t\t' + anchor):
                with self.subTest(anchor=anchor, replacement=replacement):
                    with self.assertRaisesRegex(ValueError, '锚点'):
                        patcher.patch_shutdown(FIXTURE.replace(anchor, replacement))


if __name__ == '__main__':
    unittest.main()
