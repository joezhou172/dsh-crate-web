import assert from 'node:assert/strict'
import { crateRequest, requestFailure, requireProfilesResponse, createProfileReader, followUpFailure, errorReport, errorDisplay } from '../src/client/request-feedback.mjs'
import { failureSummaries } from '../src/client/failure-summary.ts'
import { en, zh } from '../src/client/locales.ts'

// 新宿主使用有界元数据加原始二进制，旧宿主和非文件请求继续使用 JSON。
{
  const packFile = new Blob([new Uint8Array([0, 255, 10, 13, 128])])
  const sent = []
  const fetcher = async (url, init) => {
    assert.equal(url, '/dsh-crate/api')
    assert.equal(init.method, 'POST')
    sent.push(init)
    return Response.json({ status: 'ok' })
  }
  await crateRequest('inspect', { packFile, targetProfile: '测试环境' }, fetcher)
  const upload = sent[0]
  assert.equal(upload.headers['content-type'], 'application/octet-stream')
  assert.ok(upload.body instanceof Blob)
  const bytes = Buffer.from(await upload.body.arrayBuffer())
  const split = bytes.indexOf(10)
  assert.deepEqual(JSON.parse(bytes.subarray(0, split)), { action: 'inspect', targetProfile: '测试环境', fileBytes: 5 })
  assert.deepEqual(bytes.subarray(split + 1), Buffer.from(await packFile.arrayBuffer()))
  await crateRequest('import', { packBase64: 'YWJj', planOnly: true }, fetcher)
  assert.equal(sent[1].headers['content-type'], 'application/json')
  assert.deepEqual(JSON.parse(sent[1].body), { action: 'import', packBase64: 'YWJj', planOnly: true })
  await assert.rejects(crateRequest('history', { packFile }, fetcher))
  await assert.rejects(crateRequest('import', { packFile, packBase64: 'YWJj' }, fetcher))
  await assert.rejects(crateRequest('import', { packFile: new Blob() }, fetcher))
  await assert.rejects(crateRequest('import', { packFile, data: '中'.repeat(22000) }, fetcher), /64 KiB/)
  assert.equal(sent.length, 2)
  let attempts = 0
  await assert.rejects(crateRequest('import', { packFile }, async () => { attempts++; throw Error('offline') }),
    error => requestFailure(error).status === 'UNKNOWN' && !error.diagnostic.automaticRetry)
  assert.equal(attempts, 1)
}
for (const status of [200, 204, 401, 403, 503]) {
  let count = 0
  await assert.rejects(crateRequest('import', {}, async () => { count++; return new Response(null, { status }) }), error => {
    const value = requestFailure(error)
    assert.equal(value.status, 'UNKNOWN'); assert.equal(value.error.httpStatus, status)
    assert.equal(value.error.automaticRetry, false); assert.equal(errorReport(String(error)).status, 'UNKNOWN')
    return true
  })
  assert.equal(count, 1)
}
await assert.rejects(crateRequest('import', { planOnly: true }, async () => new Response(null, { status: 503 })), error => {
  assert.equal(error.diagnostic.writeRequested, false); assert.equal(error.diagnostic.requestKind, 'import-plan')
  assert.equal(requestFailure(error).status, 'failed'); return true
})
for (const text of ['{', 'null', '[]', '<html>private-value</html>']) {
  await assert.rejects(crateRequest('profiles', {}, async () => new Response(text)), error => {
    assert.ok(!JSON.stringify(error.diagnostic).includes('private-value')); return true
  })
}
const server = { status: 'failed', error: { code: 'SERVICE_NOT_READY', evidence: { retained: true } } }
for (const status of [200, 401, 503]) {
  const value = await crateRequest('profiles', {}, async () => new Response(JSON.stringify(server), { status }))
  assert.deepEqual(value.error, server.error)
  assert.throws(() => requireProfilesResponse(value), error => {
    assert.equal(error.diagnostic.serverReport.error.code, 'SERVICE_NOT_READY')
    const feedback = followUpFailure(error); assert.equal(feedback.status, 'DEGRADED')
    assert.equal(errorReport(JSON.stringify(feedback)).status, 'DEGRADED')
    for (const locale of [en, zh]) {
      assert.equal(errorDisplay(JSON.stringify(feedback), k => locale[k]), locale.postImportRefreshFailed)
      assert.equal(failureSummaries(feedback, k => locale[k])[0].title, locale.postImportRefreshFailed)
    }
    return true
  })
}
assert.throws(() => requireProfilesResponse({ status: 'ok' }))
const valid = { status: 'ok', profiles: [], runtime: {}, runtimePlugins: [] }
assert.equal(requireProfilesResponse(valid), valid)

// 自动刷新、窗口重新聚焦和操作完成后的刷新可能重叠。旧结果不能撤销新选择。
{
  let reply
  const read = createProfileReader(action => {
    assert.equal(action, 'profiles')
    return new Promise((resolve, reject) => { reply = { resolve, reject } })
  })
  const start = () => {
    const result = read()
    return { result, ...reply }
  }
  const added = { ...valid, profiles: [{ name: 'new' }] }
  const old = start(), latest = start()
  latest.resolve(added)
  assert.equal(await latest.result, added)
  old.resolve(valid)
  assert.equal(await old.result, undefined)

  const obsolete = start(), malformed = start(), current = start()
  current.resolve(added)
  assert.equal(await current.result, added)
  obsolete.reject(Error('old request'))
  malformed.resolve({ status: 'failed' })
  assert.equal(await obsolete.result, undefined)
  assert.equal(await malformed.result, undefined)

  const earlier = start(), failure = start()
  failure.resolve(server)
  await assert.rejects(failure.result, e => e.diagnostic.code === 'PROFILE_REFRESH_FAILED')
  earlier.resolve(valid)
  assert.equal(await earlier.result, undefined)

  // 下一次查询还未返回时，慢速轮询仍应展示已经取得的有效列表。
  const slow = start(), later = start()
  slow.resolve(valid)
  assert.equal(await slow.result, valid)
  later.resolve(added)
  assert.equal(await later.result, added)
  const offline = start()
  offline.reject(Error('latest request'))
  await assert.rejects(offline.result, /latest request/)

  // 连续慢请求都失败时，只要还没有更新的结果，失败就要正常上报。
  const slowError = start(), slowInvalid = start(), recovery = start()
  slowError.reject(Error('slow failure'))
  await assert.rejects(slowError.result, /slow failure/)
  slowInvalid.resolve(server)
  await assert.rejects(slowInvalid.result, e => e.diagnostic.code === 'PROFILE_REFRESH_FAILED')
  recovery.resolve(added)
  assert.equal(await recovery.result, added)
  assert.equal(await createProfileReader(async () => valid)(), valid)
}
console.log('PASS: profile refresh ordering, failed responses and independent readers')
await assert.rejects(crateRequest('profiles', {}, async () => new Response('{"status":"ok"}', { status: 500 })), e => e.diagnostic.code === 'HTTP_ERROR')
await assert.rejects(crateRequest('import', {}, async () => { throw Error('private transport detail') }), e => e.diagnostic.httpStatus === null && !e.message.includes('private transport detail'))
const broken = new Response(new ReadableStream({ start(c) { c.error(new Error('interrupted')) } }))
await assert.rejects(crateRequest('import', {}, async () => broken), e => e.diagnostic.code === 'RESPONSE_READ_FAILED')
console.log('PASS: request helper, unknown write outcomes, read-only planning, preserved server evidence, profile validation and localized summaries')
