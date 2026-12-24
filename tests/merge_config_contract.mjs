import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { join } from 'node:path'
const runtime = process.argv[2]
if (!runtime) throw Error('Pass an existing DSH runtime directory')
function merge(target, source, mode = 'update') {
  return spawnSync(process.execPath, [join(import.meta.dirname, '../merge-config.mjs'), runtime], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', input: JSON.stringify({ target, source, mode })
  })
}
const before = '- id: one\n  value: 1\n  keep: true\n'
const after = '- id: one\n  value: 2\n- id: two\n  value: null\n'
for (const mode of ['add', 'update']) {
  const result = merge(before, after, mode)
  assert.equal(result.status, 0, result.stderr)
  const text = JSON.parse(result.stdout).content
  assert.match(text, new RegExp(`value: ${mode === 'add' ? 1 : 2}`))
  assert.match(text, /keep: true/); assert.match(text, /id: two/)
}
assert.notEqual(merge(before, '- id: one\n- id: one\n').status, 0)
assert.notEqual(merge('a: &x 1\nb: *x\n', 'b: 2\n').status, 0)
assert.notEqual(merge('a: 1\na: 2\n', 'b: 2\n').status, 0)
assert.equal(merge('a: !!js process.exit(99)\n', 'b: null\n').status, 0)
console.log(JSON.stringify({ yamlModes: 'PASS', duplicateIds: 'PASS', aliasesBlocked: 'PASS', duplicateKeys: 'PASS', inertJsTag: 'PASS' }))

for (const mode of ['add', 'update']) {
  const multiline = '# 项目注释\r\n- id: one\r\n  value: 1\r\n  keep: true\r\n'
  for (const original of [multiline, multiline.trimEnd(), multiline.replaceAll('\r\n', '\n'), '- {id: one, value: 1}\r\n']) {
    const result = merge(original, '[]\n', mode)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(JSON.parse(result.stdout).content, original, mode + ' 无实质变更应保留文件字节')
  }
  const changed = merge(multiline, after, mode)
  assert.equal(changed.status, 0, changed.stderr)
  const content = JSON.parse(changed.stdout).content
  assert.match(content, /id: two/)
  assert.match(content, new RegExp(`value: ${mode === 'add' ? 1 : 2}`))
  assert.match(content, /\r\n/)
  assert.doesNotMatch(content, /(^|[^\r])\n|\r\r\n/)
  const second = merge(content, after, mode)
  assert.equal(second.status, 0, second.stderr)
  assert.equal(JSON.parse(second.stdout).content, content)
}
console.log(JSON.stringify({ unchangedYamlBytes: 'PASS', crlfMerge: 'PASS', repeatedMerge: 'PASS' }))

const excluded = spawnSync(process.execPath, [join(import.meta.dirname, '../merge-config.mjs'), runtime], {
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', input: JSON.stringify({
    operation: 'exclude-plugins', names: ['bad-plugin'],
    bundlePatches: ['- id: official\n  config:\n    enabled: true\n- id: bad-owned\n  name: bad-plugin\n'],
    files: { 'cordis.patch.yml': '- id: official\n  config:\n    keep: true\n- id: bad-owned\n  config:\n    active: true\n- id: nested\n  group: true\n  config:\n    - id: child\n      name: bad-plugin/subpath\n    - id: kept\n      name: good-plugin\n' },
  }),
})
assert.equal(excluded.status, 0, excluded.stderr)
const pruned = JSON.parse(excluded.stdout).files['cordis.patch.yml']
assert.match(pruned, /id: official/); assert.match(pruned, /name: good-plugin/)
assert.doesNotMatch(pruned, /bad-owned|bad-plugin/)
console.log(JSON.stringify({ skippedPluginRows: 'PASS', unrelatedOfficialRow: 'PASS', nestedRows: 'PASS' }))
