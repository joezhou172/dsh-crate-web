import assert from 'node:assert/strict'
import { createAgentBridge } from '../src/client/agent-bridge.ts'
import { copyDiagnosticSelection, prepareSharedDiagnostic } from '../src/client/diagnostic-sharing.ts'

let activate, dispose, reads = 0, sends = 0
const root = {
  get sessions() { throw Error('cannot get property "sessions" without inject') },
  inject(names, callback) { assert.deepEqual(names, ['sessions']); activate = callback },
}
const bridge = createAgentBridge(root, () => 'unavailable')
assert.equal(bridge.getAgentTarget(), undefined)
await assert.rejects(bridge.forwardToAgent('diagnostic', 'a'), /unavailable/)
let current = 'a'
activate({
  effect(callback) { dispose = callback() },
  sessions: {
    list: { getSnapshot() { reads++; return { current, byId: { a: { title: 'A' } } } } },
    scope(id) { return id === 'a' ? { id } : undefined },
    sessionOf() { return { async prompt(parts, mode) { sends++; assert.equal(mode, 'queue'); return { ok: true } } } },
  },
})
assert.deepEqual(bridge.getAgentTarget(), { id: 'a', title: 'A' })
assert.equal(sends, 0, 'reading diagnostic target must never send')
current = 'b'
await assert.rejects(bridge.forwardToAgent('diagnostic', 'a'), /unavailable/)
current = 'a'
await bridge.forwardToAgent('diagnostic', 'a')
assert.equal(sends, 1)
dispose()
assert.equal(bridge.getAgentTarget(), undefined)
await assert.rejects(bridge.forwardToAgent('diagnostic', 'a'), /unavailable/)
assert(reads > 0)
console.log('PASS: strict injection, missing service, target lock, disposal, no implicit send')

// 路径可能是字段名，也可能在嵌套错误、系统消息或多行堆栈中。
const hidden = '[已隐藏绝对路径]'
const paths = [
  'X:\\测试 名称\\case-one\\config.yml', 'y:/case-two/demo',
  '\\\\fixture-host\\share\\case-three', '\\\\?\\Z:\\case-four',
  'file:///Q:/case-five/a%20b.txt', '/srv/case-six/file.txt',
  '打开失败：D:\\case-seven\\test', 'Error at (/opt/case-eight/module:7:2)',
  'file://fixture-host/share/case-nine', '//fixture-host/share/case-ten',
  '找不到“/home/case-eleven/目录”', 'source:\\Users\\case-twelve',
  '迁移目标 →/var/tmp/case-thirteen', '路径【/Users/case-fourteen】',
  'Error: \\\\?\\UNC\\test-share\\case-fifteen\\sub.txt',
]
const diagnostic = {
  status: 'failed', code: 'IMPORT_ROLLED_BACK',
  error: { stage: 'install', details: paths, message: 'example\n' + paths[0] + '\nnext step' },
  indexed: { [paths[0]]: 1, [paths[1]]: 2, [hidden]: 3 },
  keep: [null, true, 0, 3.5, '1.1.0', 'plugins/fixture.tgz', '@example/plugin', './build/info', 'registry', 'a'.repeat(180000)],
}
const local = JSON.stringify(diagnostic, null, 2)
const safe = prepareSharedDiagnostic(local, hidden)
assert.equal(safe.redacted, true)
assert.doesNotMatch(safe.text, /case-|fixture-host|测试 名称/)
const shared = JSON.parse(safe.text)
assert.deepEqual(shared.keep, diagnostic.keep)
assert.deepEqual(Object.values(shared.indexed), [1, 2, 3])
assert.equal(shared.indexed[hidden], 3)
assert.equal(shared.error.stage, diagnostic.error.stage)
assert.equal(shared.code, diagnostic.code)
assert.ok(shared.error.details.every(item => item.includes(hidden)))
assert.equal(shared.error.message, 'example\n' + hidden + '\nnext step')
assert.equal(JSON.stringify(diagnostic, null, 2), local)
const plain = prepareSharedDiagnostic('Error: ' + paths[2] + '\nFollow up', hidden)
assert.equal(plain.redacted, true)
assert.equal(plain.text, 'Error: ' + hidden + '\nFollow up')
for (const original of [
  'plugin/subpath', 'plugin@1.0.0', '8/8', 'output: local-only', 'C:relative.txt',
  'https://example.invalid/ordinary/page', '{"result":true,"lib":"@example/fixture"}',
  '../local', 'src\\relative\\path', 'C++', 'npm pack', 'node:internal/modules/loader',
  '参见 https://example.invalid/api?q=1', '自述文件「docs/README.md」', 'foo / bar',
]) assert.deepEqual(prepareSharedDiagnostic(original, hidden), { text: original, redacted: false })
console.log('PASS: local detail unchanged, absolute paths masked in shared text, unrelated diagnostic fields retained')

// 合成选区复制事件，不访问系统剪贴板。只有含路径的选区才覆盖浏览器默认复制。
const copySelection = (text, mode) => {
  let prevented = false
  let content
  const status = copyDiagnosticSelection({
    preventDefault() { prevented = true },
    clipboardData: mode === 'absent' ? null : {
      setData(type, value) {
        assert.ok(prevented)
        assert.equal(type, 'text/plain')
        if (mode === 'denied') throw Error('test denied')
        content = value
      },
    },
  }, text, hidden)
  return { status, prevented, content }
}
assert.deepEqual(copySelection(local), { status: 'masked', prevented: true, content: safe.text })
for (const path of paths) {
  const result = copySelection(path)
  assert.equal(result.status, 'masked')
  assert.ok(result.content.includes(hidden))
  assert.doesNotMatch(result.content, /case-|fixture-host/)
}
for (const text of ['', 'plugins/example', 'https://example.invalid/demo', '1.1.0', 'IMPORT_ROLLED_BACK']) {
  assert.deepEqual(copySelection(text), { status: 'native', prevented: false, content: undefined })
}
for (const mode of ['absent', 'denied']) {
  assert.deepEqual(copySelection(local, mode), { status: 'blocked', prevented: true, content: undefined })
}
console.log('PASS: manual copy masks paths, native plain selection, blocked fallback never copies originals')
