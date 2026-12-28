import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { finished } from 'node:stream/promises'
import test from 'node:test'

const api = '/dsh-crate/api'
const download = '/dsh-crate/download'
const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }
const guest = { ...owner, principal: { kind: 'guest' } }

async function fixture(t, file, connection, { occupied = false, unavailableInventory = false } = {}) {
  const { apply } = await import(file)
  const env = process.env
  const home = await mkdtemp(join(tmpdir(), 'crate-auth-'))
  const exports = join(home, '.dsh-pack', 'exports')
  const routes = new Map(), disposers = []
  t.after(async () => {
    for (const dispose of disposers.reverse()) dispose()
    process.env = env
    await rm(home, { recursive: true, force: true, maxRetries: 3 })
  })
  t.mock.method(globalThis, 'fetch', async () => { throw Error('离线测试') })
  process.env = { ...env, DSH_HOME: home }
  await mkdir(exports, { recursive: true })
  await writeFile(join(exports, 'sample.dshcrate'), 'archive')
  if (occupied) routes.set(download, 'other')
  const register = () => apply({
    connection,
    get loader() {
      if (unavailableInventory) throw Error('未注入可选的插件清单')
      return undefined
    },
    on: () => () => {},
    effect: fn => { disposers.push(fn()) },
    webServer: { register(route) {
      if (routes.has(route.path)) throw Error('路由已被占用')
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    } },
  })
  if (occupied) {
    assert.throws(register, /路由已被占用/)
    assert.deepEqual([...routes], [[download, 'other']])
    return
  }
  register()
  return async (path, peer, method = path === api ? 'POST' : 'GET') => {
    const route = routes.get(path)
    // 客户端伪造的字段不得成为宿主准入凭据。
    const req = Object.assign(Readable.from([Buffer.from('{"action":"profiles"}')]), {
      method, url: path + '?name=sample.dshcrate', headers: { 'content-type': 'application/json' }, peer: owner,
    })
    const chunks = []
    const res = new Writable({ write(chunk, _, done) { chunks.push(chunk); done() } })
    res.writeHead = status => { res.statusCode = status; res.headersSent = true }
    await route.handler(req, res, peer)
    await finished(res)
    if ([401, 403, 503].includes(res.statusCode)) assert.equal(req.readableDidRead, false)
    return { status: res.statusCode, body: Buffer.concat(chunks).toString(), auth: route.auth }
  }
}

for (const [label, file] of [['源码', '../src/index.ts'], ['随包入口', '../lib/index.js']]) {
  test(label + '使用 0.3 已准入的所有者访问管理接口、预检和下载，不重复认证', async t => {
    const request = await fixture(t, file, { admit() { assert.fail('不得重复认证') } })
    const result = await request(api, owner)
    assert.equal(result.status, 200)
    assert.equal(result.auth, 'required')
    assert.equal(JSON.parse(result.body).status, 'ok')
    assert.deepEqual(await request(download, owner, 'HEAD'), { status: 200, body: '', auth: 'required' })
    assert.deepEqual(await request(download, owner), { status: 200, body: 'archive', auth: 'required' })
    for (const [peer, status] of [[undefined, 503], [{ principal: owner.principal }, 503],
      [guest, 403], [{ ...owner, signal: AbortSignal.abort() }, 401]]) {
      for (const path of [api, download]) assert.equal((await request(path, peer)).status, status)
    }
  })
  test(label + '旧宿主保留逐请求验证，连接拒绝时不读取上传或归档', async t => {
    const connection = { requestRejection() { return this.rejection } }
    const request = await fixture(t, file, connection)
    for (const status of [undefined, 401, 403, 503]) {
      connection.rejection = status
      for (const path of [api, download]) assert.equal((await request(path)).status, status ?? 200)
    }
    connection.requestRejection = () => { throw Error('连接不可用') }
    assert.equal((await request(api)).status, 503)
  })
  test(label + '连接服务缺失时拒绝管理和下载', async t => {
    const request = await fixture(t, file, undefined)
    for (const path of [api, download]) assert.equal((await request(path, owner)).status, 503)
  })
  test(label + '0.3 未提供可选的插件清单时仍能读取环境并标明清单不完整', async t => {
    const request = await fixture(t, file, {}, { unavailableInventory: true })
    const result = await request(api, owner)
    assert.equal(result.status, 200)
    const profiles = JSON.parse(result.body)
    assert.equal(profiles.runtimeInventoryComplete, false)
    assert.deepEqual(profiles.runtimePlugins, [])
  })
  test(label + '下载路由冲突时撤回本次注册的管理接口', async t => {
    await fixture(t, file, {}, { occupied: true })
  })
}
