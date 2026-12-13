import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runNpmRelease } from '../scripts/npm-release.mjs'
import { verifyPublishedRelease } from '../scripts/verify-published-release.mjs'

const version = '0.1.2-preview.24'
const bytes = Buffer.from('fixture archive')
const expected = createHash('sha256').update(bytes).digest('hex')
const metadata = () => Response.json({ dist: { tarball: 'https://registry.npmjs.org/dsh-crate-web/-/fixture.tgz' } })

function registry(responses) {
  const urls = []
  let time = 1
  return {
    urls,
    options: {
      now: () => time,
      sleep: async ms => { time += ms },
      log: () => {},
      fetch: async (url, init) => {
        assert.equal(init.redirect, 'error')
        urls.push(new URL(url))
        const value = responses.shift()
        assert.ok(value, 'unexpected request')
        if (value instanceof Error) throw value
        return value
      },
    },
  }
}

test('版本可见但 tgz 暂不可下载时，重新获取并核对实际字节', async () => {
  const registryMock = registry([
    new Response(null, { status: 404 }),
    metadata(), new Response(null, { status: 404 }),
    metadata(), new Response(null, { status: 503 }),
    metadata(), new Response(bytes),
  ])
  const report = await verifyPublishedRelease(version, expected, registryMock.options)
  assert.equal(report.sha256, expected)
  const downloads = registryMock.urls.filter(url => url.pathname.endsWith('.tgz'))
  assert.equal(downloads.length, 3)
  assert.equal(new Set(downloads.map(url => url.search)).size, 3)
})

test('超时可重试；超过期限报告最后失败的阶段和状态码', async () => {
  const { options } = registry([new DOMException('timeout', 'TimeoutError'), metadata(), new Response(null, { status: 429 })])
  await assert.rejects(verifyPublishedRelease(version, expected, { ...options, timeoutMs: 20000 }), /tgz.*HTTP 429/)
})

test('凭据错误、非法下载地址和内容哈希不符立即停止', async () => {
  for (const [responses, message] of [
    [[metadata(), new Response(null, { status: 403 })], /tgz.*HTTP 403/],
    [[Response.json({ dist: { tarball: 'https://example.net/file' } })], /地址/],
    [[metadata(), new Response('different bytes')], /SHA-256/],
  ]) {
    const { options } = registry(responses)
    await assert.rejects(verifyPublishedRelease(version, expected, options), message)
  }
})

async function candidate(t, responses, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'crate-npm-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const filename = 'dsh-crate-web-' + version + '.tgz'
  await writeFile(join(dir, filename), bytes)
  await writeFile(join(dir, 'audit.json'), JSON.stringify({
    status: 'PASS', package: 'dsh-crate-web', version, filename, sha256: expected,
  }))
  const mock = registry(responses)
  const calls = [], logs = []
  return {
    calls, logs, urls: mock.urls,
    run: (...flags) => runNpmRelease([...flags, dir], {
      expectedSha256: expected, expectedVersion: version, fetch: mock.options.fetch,
      run: (...args) => { calls.push(args); return { status: 0 } },
      log: message => logs.push(message), ...options,
    }),
  }
}

const missing = () => new Response(null, { status: 404 })
const tags = preview => Response.json({ latest: '0.1.1', preview })
const existing = () => Response.json({
  dist: { integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64') },
})

test('仅校验区分未发布和已发布，不运行 npm 子进程', async t => {
  for (const [answers, message] of [
    [[missing(), tags('0.1.2-preview.9')], /尚未发布/],
    [[existing()], /相同制品已存在/],
  ]) {
    const check = await candidate(t, answers)
    await check.run('--check-only')
    assert.match(check.logs.join(''), message)
    assert.equal(check.calls.length, 0)
  }
})

test('新版本只走 preview，同一版本重试不再发布', async t => {
  const check = await candidate(t, [missing(), tags('0.1.2-preview.9'), existing()])
  await check.run()
  await check.run()
  assert.deepEqual(check.urls.map(u => u.pathname), [
    '/dsh-crate-web/' + version, '/-/package/dsh-crate-web/dist-tags', '/dsh-crate-web/' + version,
  ])
  assert.equal(check.calls.length, 1)
  const [program, args, options] = check.calls[0]
  assert.equal(program, 'npm')
  assert.equal(args[0], 'publish')
  assert.equal(args[args.indexOf('--tag') + 1], 'preview')
  assert.equal(options.shell, false)
})

test('旧事件、制品冲突和注册表异常均不能触发发布', async t => {
  for (const [answers, message] of [
    [[missing(), tags('0.1.2-preview.25')], /回退/],
    [[missing(), tags('0.2.0-preview.1')], /回退/],
    [[missing(), tags(version)], /回退/],
    [[missing(), tags('invalid')], /preview/],
    [[missing(), new Response(null, { status: 503 })], /HTTP 503/],
    [[Response.json({ dist: { integrity: 'different' } })], /禁止覆盖/],
    [[new Response(null, { status: 403 })], /HTTP 403/],
  ]) {
    for (const args of [[], ['--check-only']]) {
      const check = await candidate(t, answers.map(r => r.clone()))
      await assert.rejects(check.run(...args), message)
      assert.equal(check.calls.length, 0)
    }
  }
})

test('版本、摘要或参数有误时连注册表都不应查询', async t => {
  for (const [args, options] of [
    [[], { expectedVersion: '0.1.2-preview.25' }], [[], { expectedSha256: '0'.repeat(64) }],
    [['--check-only', '--publish'], {}], [['--unknown'], {}],
  ]) {
    const check = await candidate(t, [], options)
    await assert.rejects(check.run(...args), /版本|SHA-256|用法/)
    assert.equal(check.urls.length, 0)
    assert.equal(check.calls.length, 0)
  }
})
