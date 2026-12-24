import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import test from 'node:test'
import { MAX_BODY_BYTES, packRequestFits } from '../src/pack-request.ts'

const digest = value => createHash('sha256').update(value).digest('hex')
const draft = { requestVersion: 2, profileName: 'sample', plugins: [], compression: 'fast', keepWorkspacePaths: false }

test('文件上传前按 Base64 分组和请求选项的 UTF-8 字节数检查大小', () => {
  const fields = { action: 'inspect', targetProfile: '测试环境', choiceMode: 'add' }
  const overhead = Buffer.byteLength(JSON.stringify({ ...fields, packBase64: '' }))
  const maximum = 3 * Math.floor((MAX_BODY_BYTES - overhead) / 4)
  assert.ok(packRequestFits(maximum, fields))
  assert.ok(!packRequestFits(maximum + 1, fields))
  assert.ok(!packRequestFits(maximum, { ...fields, targetProfile: '测试环境二号' }))
  assert.ok(!packRequestFits(48 * 1024 * 1024, {}))
})

// 预置已冻结的预览，单独验证宿主对归档、互斥和临时文件的管理。
async function fixture(t, entry, rejection) {
  const home = await mkdtemp(join(tmpdir(), 'crate-workspace-'))
  const root = join(home, '.dsh-pack')
  const work = join(root, 'ui-work')
  const out = join(root, 'exports')
  const env = process.env
  t.after(async () => {
    process.env = env
    await rm(home, { force: true, recursive: true })
  })
  t.mock.method(globalThis, 'fetch', async () => { throw Error('离线测试') })
  const core = join(home, 'core.cjs')
  await writeFile(core, `
    const fs = require('node:fs')
    const [action, file, ...args] = process.argv.slice(2)
    if (action === 'export') {
      const keep = args.includes('--keep-workspace-paths')
      if (keep === args.includes('--no-keep-workspace-paths')) process.exit(2)
      fs.writeFileSync(args[args.indexOf('--output') + 1], keep ? 'original' : 'filtered')
      console.log(JSON.stringify({ workspacePathsRemoved: keep ? 0 : 1 }))
      process.exit(0)
    }
    const bytes = fs.readFileSync(file)
    const contents = bytes.toString('utf8')
    if (contents === 'bad') process.exit(2)
    if (action === 'choose-import-versions') {
      fs.readFileSync(args[args.indexOf('--choices-json') + 1])
      fs.writeFileSync(args[args.indexOf('--output') + 1], 'prepared')
    }
    console.log(JSON.stringify({ status: 'READY', contents, sha256: require('node:crypto').createHash('sha256').update(bytes).digest('hex') }))
  `)
  process.env = { ...env, DSH_HOME: home, DSH_PACK_CLI: process.execPath, DSH_PACK_CLI_PREFIX: JSON.stringify([core]) }
  await mkdir(work, { recursive: true })
  const routes = new Map()
  entry.apply({
    on: () => () => {}, effect: fn => fn(), connection: { requestRejection: () => rejection },
    webServer: { register(route) { routes.set(route.path, route.handler); return () => {} } },
  })
  const send = async (chunks, headers) => {
    const req = Readable.from(chunks)
    req.method = 'POST'
    req.headers = headers
    let status, result
    await routes.get('/dsh-crate/api')(req, {
      writeHead: code => { status = code },
      end: content => { result = JSON.parse(content) },
    })
    assert.ok(status === 200 || (status === (rejection ?? 400) && result.status === 'failed'))
    return result
  }
  const request = (body, headers = {}) => send([Buffer.from(JSON.stringify(body))], { 'content-type': 'application/json', ...headers })
  const upload = (chunks, headers = {}) => send(chunks, { 'content-type': 'application/octet-stream', ...headers })
  const plan = async (extra = {}) => {
    const planId = randomUUID()
    const prefix = join(work, 'export-plan-' + planId)
    const saved = { fingerprint: digest(JSON.stringify(draft)), expires: Date.now() + 60000,
      references: 0, sha256: digest(planId), result: {}, ...extra }
    await writeFile(prefix + '.json', JSON.stringify(saved))
    await writeFile(prefix + '.dshcrate', planId)
    return { prefix, body: { action: 'export', ...draft, planId } }
  }
  return { home, work, out, request, upload, plan, download: routes.get('/dsh-crate/download') }
}

function waitForClose(stream) {
  if (stream.closed) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('下载未关闭 ' + stream.constructor.name)), 3000)
    stream.once('close', () => { clearTimeout(timer); resolve() })
  })
}

// 使用真实文件流和可中断的响应，检测响应与源文件两端是否都已释放。
async function transfer(download, method = 'GET', mode = 'normal', name = 'sample.dshcrate') {
  const chunks = [], responses = []
  let source
  const res = new Writable({
    write(chunk, encoding, next) {
      chunks.push(chunk)
      if (mode === 'cancel') this.destroy()
      next()
    },
  })
  res.writeHead = (status, headers) => {
    res.headersSent = true
    responses.push({ status, headers })
  }
  res.on('error', () => {})
  res.on('pipe', stream => {
    source = stream
    if (mode === 'read-error') {
      // 在写入响应头之后模拟磁盘读取失败。
      stream.on('error', () => {})
      stream.destroy(Error('模拟归档读取失败'))
    }
  })
  try {
    download({ method, url: '/dsh-crate/download?name=' + encodeURIComponent(name) }, res)
    await waitForClose(res)
    if (source) await waitForClose(source)
    assert.equal(responses.length, 1)
    return { ...responses[0], body: Buffer.concat(chunks), finished: res.writableFinished }
  } finally {
    source?.destroy()
    res.destroy()
  }
}

const header = (action, fileBytes, fields = {}) => Buffer.from(JSON.stringify({ action, fileBytes, ...fields }) + '\n')

for (const [label, file] of [['源码', '../src/index.ts'], ['随包入口', '../lib/index.js']]) {
  test(label + '工作区绝对路径默认移除，明确保留需绑定到本次预览', async t => {
    const { request, out, plan } = await fixture(t, await import(file))
    const { keepWorkspacePaths: _, ...legacy } = draft
    const preview = options => request({ action: 'export-plan', ...options })
    for (const value of [1, null, 'true', 'false']) {
      assert.equal((await preview({ ...draft, keepWorkspacePaths: value })).status, 'failed')
    }
    assert.equal((await preview({ profileName: 'sample', keepWorkspacePaths: true })).status, 'failed')
    const stale = await plan({ fingerprint: digest(JSON.stringify(legacy)) })
    assert.equal((await request(stale.body)).status, 'failed')
    for (const options of [legacy, draft, { ...draft, keepWorkspacePaths: true }]) {
      const keep = options.keepWorkspacePaths === true
      const changed = await preview(options)
      assert.equal(changed.status, 'ok')
      assert.equal(changed.result.workspacePathsRemoved, keep ? 0 : 1)
      assert.equal((await request({ action: 'export', ...options, keepWorkspacePaths: !keep, planId: changed.result.planId })).status, 'failed')
      const current = await preview(options)
      const result = await request({ action: 'export', ...options, planId: current.result.planId })
      assert.equal(result.status, 'ok')
      assert.equal(await readFile(join(out, result.downloadName), 'utf8'), keep ? 'original' : 'filtered')
    }
  })

  test(label + '中文、空格和标点环境的新旧归档均可预检、按原名下载和重试', async t => {
    const { request, download, out } = await fixture(t, await import(file))
    const profileName = "资料 A (一) 🌿 + 7% #'"
    const options = { ...draft, profileName }
    const preview = await request({ action: 'export-plan', ...options })
    for (const args of [{ ...options, planId: preview.result.planId }, { profileName }]) {
      const result = await request({ action: 'export', ...args })
      assert.equal(result.status, 'ok')
      assert.equal(result.history.profile, profileName)
      const name = result.downloadName
      assert.ok(name.startsWith(profileName + '-'))
      for (const method of ['HEAD', 'GET', 'GET']) {
        const r = await transfer(download, method, 'normal', name)
        assert.equal(r.status, 200)
        const cd = r.headers['content-disposition']
        assert.match(cd, /^attachment; filename="[\w.-]+\.dshcrate"; filename\*=UTF-8''[\w!#$&+.^|~%-]+$/)
        assert.equal(decodeURIComponent(cd.split("UTF-8''")[1]), name)
        assert.equal(r.body.toString(), method === 'GET' ? 'filtered' : '')
      }
    }
    const suffix = '-' + randomUUID() + '.dshcrate'
    const invalid = ['中文.dshcrate', '中文' + suffix + '.backup', ' 中文' + suffix]
    for (const name of invalid) await writeFile(join(out, name), 'not an export')
    for (const name of [...invalid, '上级/../中文' + suffix, '../中文' + suffix, '中文\\路径' + suffix, '中文\r\n' + suffix]) {
      assert.equal((await transfer(download, 'HEAD', 'normal', name)).status, 404)
    }
  })

  test(label + '清理短暂占用的上传文件，长期占用解除后重试且保护同名替换', async t => {
    const { upload, request, work } = await fixture(t, await import(file))
    const original = fs.rm
    let calls = 0, locked = false
    const remove = t.mock.method(fs, 'rm', async (path, options) => {
      if (String(path).endsWith('.dshcrate') && (++calls <= 2 || locked)) {
        throw Object.assign(Error('模拟占用'), { code: 'EBUSY' })
      }
      return original(path, options)
    })
    syncBuiltinESMExports()
    try {
      const inspect = () => upload([header('inspect', 3), Buffer.from('abc')])
      assert.equal((await inspect()).status, 'ok')
      assert.deepEqual(await readdir(work), [])
      locked = true
      assert.equal((await inspect()).status, 'ok')
      assert.equal((await inspect()).status, 'ok')
      const files = await readdir(work)
      assert.equal(files.length, 2)
      const replaced = join(work, files[0])
      await fs.rename(replaced, join(work, 'moved'))
      await writeFile(replaced, 'other')
      locked = false
      assert.equal((await request({ action: 'profiles' })).status, 'ok')
      assert.deepEqual((await readdir(work)).sort(), ['moved', files[0]].sort())
      assert.equal(await readFile(replaced, 'utf8'), 'other')
    } finally {
      remove.mock.restore()
      syncBuiltinESMExports()
    }
  })

  test(label + '提交完成后预览副本短暂占用，结果和历史仍指向唯一可下载的包', async t => {
    const { request, plan, out, work, download } = await fixture(t, await import(file))
    const current = await plan()
    const target = current.prefix + '.dshcrate'
    const original = fs.rm
    let denied = 0
    const remove = t.mock.method(fs, 'rm', async (path, options) => {
      if (path === target && !denied++) throw Object.assign(Error('模拟占用'), { code: 'EBUSY' })
      return original(path, options)
    })
    syncBuiltinESMExports()
    try {
      const r = await request(current.body)
      assert.equal(r.status, 'ok')
      assert.equal((await request(current.body)).status, 'failed')
      assert.deepEqual(await readdir(work), [])
      assert.deepEqual(await readdir(out), [r.downloadName])
      assert.equal((await request({ action: 'history' })).history.length, 1)
      const file = await transfer(download, 'GET', 'normal', r.downloadName)
      assert.equal(file.body.toString(), current.body.planId)
    } finally {
      remove.mock.restore()
      syncBuiltinESMExports()
    }
  })

  test(label + '过期归档占用时仍可提交另一份有效预览', async t => {
    const { request, plan } = await fixture(t, await import(file))
    const old = await plan(), fresh = await plan()
    const target = old.prefix + '.dshcrate'
    await utimes(target, new Date(0), new Date(0))
    const original = fs.rm
    const remove = t.mock.method(fs, 'rm', async (path, options) => {
      if (path === target) throw Object.assign(Error('模拟文件被占用'), { code: 'EPERM' })
      return original(path, options)
    })
    syncBuiltinESMExports()
    try {
      assert.equal((await request(fresh.body)).status, 'ok')
      assert.equal(await readFile(target, 'utf8'), old.body.planId)
    } finally {
      remove.mock.restore()
      syncBuiltinESMExports()
    }
  })

  test(label + '维护输入复制失败只移除尚未派发的新任务', async t => {
    const { home, upload, work } = await fixture(t, await import(file))
    process.env.DSH_PACK_ACTIVE_PROFILE = 'desktop'
    process.env.DSH_CRATE_DESKTOP_MAINTENANCE = '1'
    const jobs = join(home, '.dsh-pack', 'maintenance')
    await mkdir(join(jobs, 'previous'), { recursive: true })
    await writeFile(join(jobs, 'previous', 'input.dshcrate'), 'keep')
    const partial = t.mock.method(fs, 'copyFile', async (source, target) => {
      await writeFile(target, 'partial')
      throw Error('模拟维护准备中断')
    })
    syncBuiltinESMExports()
    try {
      const meta = header('import', 3, { targetProfile: 'desktop', incremental: 'add', confirmMaintenance: true })
      const r = await upload([meta, Buffer.from('abc')])
      assert.equal(r.status, 'failed')
      assert.match(r.error.message, /模拟维护准备中断/)
    } finally {
      partial.mock.restore()
      syncBuiltinESMExports()
    }
    assert.deepEqual(await readdir(jobs), ['previous'])
    assert.equal(await readFile(join(jobs, 'previous', 'input.dshcrate'), 'utf8'), 'keep')
    assert.deepEqual(await readdir(work), [])
  })

  test(label + '下载归档途中取消时关闭文件，重试能读到完整内容', async t => {
    const { out, download } = await fixture(t, await import(file))
    const bytes = Buffer.alloc(512 * 1024, 42)
    await mkdir(out, { recursive: true })
    await writeFile(join(out, 'sample.dshcrate'), bytes)
    const head = await transfer(download, 'HEAD')
    assert.equal(head.status, 200)
    assert.equal(head.body.length, 0)
    assert.equal(head.headers['content-length'], bytes.length)
    const canceled = await transfer(download, 'GET', 'cancel')
    assert.equal(canceled.finished, false)
    assert.ok(canceled.body.length > 0 && canceled.body.length < bytes.length)
    const retry = await transfer(download)
    assert.equal(retry.status, 200)
    assert.ok(retry.finished)
    assert.deepEqual(retry.body, bytes)
  })

  test(label + '下载归档遇到文件占用时返回失败，不提前发送成功响应', async t => {
    const { home, out, download } = await fixture(t, await import(file))
    const target = join(out, 'sample.dshcrate')
    await mkdir(out, { recursive: true })
    await writeFile(target, 'exported')
    const original = fs.open
    const busy = t.mock.method(fs, 'open', async (path, ...args) => {
      if (path === target) throw Object.assign(Error('busy ' + target), { code: 'EBUSY' })
      return original(path, ...args)
    })
    syncBuiltinESMExports()
    try {
      const probe = await transfer(download, 'HEAD')
      assert.equal(probe.status, 404)
      assert.equal(probe.body.length, 0)
      const response = await transfer(download)
      assert.equal(response.status, 404)
      const failure = JSON.parse(response.body)
      assert.equal(failure.status, 'failed')
      assert.ok(!failure.error.message.includes(home))
    } finally {
      busy.mock.restore()
      syncBuiltinESMExports()
    }
    const ready = await transfer(download, 'HEAD')
    assert.equal(ready.status, 200)
    assert.match(ready.headers['content-disposition'], /^attachment/)
    assert.equal((await transfer(download)).body.toString(), 'exported')
  })

  test(label + '下载归档开始后发生读取错误时终止传输，不追加第二份响应', async t => {
    const { out, download } = await fixture(t, await import(file))
    await mkdir(out, { recursive: true })
    await writeFile(join(out, 'sample.dshcrate'), 'original')
    const broken = await transfer(download, 'GET', 'read-error')
    assert.equal(broken.status, 200)
    assert.equal(broken.finished, false)
    assert.equal(broken.body.length, 0)
    assert.equal((await transfer(download)).body.toString(), 'original')
  })

  test(label + '导入历史反映跳过插件的降级结果，完整导入与运行验证分开记录', async t => {
    const { home, request, upload } = await fixture(t, await import(file))
    // 只在此夹具中将上传内容作为 Core 的结构化结果返回。
    await writeFile(join(home, 'core.cjs'), "process.stdout.write(require('node:fs').readFileSync(process.argv[3]))")
    const skipped = [{ name: 'sample-context', reason: 'PLUGIN_DEPENDENCY_INSTALL_FAILED', diagnostic: 'private-detail' }]
    const rows = [
      [{ completionStatus: 'DEGRADED', skippedPlugins: skipped }, 'DEGRADED'],
      [{ completionStatus: 'DEGRADED' }, 'DEGRADED'],
      [{ skippedPlugins: skipped }, 'DEGRADED'],
      [{ completionStatus: 'PASS', skippedPlugins: [] }, 'PASS'],
      [{}, 'PASS'],
    ]
    for (const [fields, status] of rows) {
      const result = { status: 'prepared', plan: { profileName: 'target' }, runtimeVerification: 'UNTESTED', ...fields }
      const bytes = Buffer.from(JSON.stringify(result))
      const response = await upload([header('import', bytes.length), bytes])
      assert.equal(response.status, 'ok')
      assert.deepEqual(response.result, result)
      assert.equal(response.history.status, status)
      assert.equal(response.history.profile, 'target')
      assert.equal(response.history.code, undefined)
    }
    const { history } = await request({ action: 'history' })
    assert.deepEqual(history.map(item => item.status), rows.map(([, status]) => status))
    assert.ok(!JSON.stringify(history).includes('private-detail'))
  })

  test(label + '流式上传按字节还原分片，预检、并发导入及换版均使用本次上传', async t => {
    const { work, request, upload } = await fixture(t, await import(file))
    assert.equal((await request({ action: 'profiles' })).streamUploadVersion, 1)
    const bytes = Buffer.from([0, 255, 10, 13, 0, 254, 8])
    const inspect = header('inspect', bytes.length, { targetProfile: '测试环境' })
    const packet = Buffer.concat([inspect, bytes])
    const original = Buffer.from('original')
    const [a, b, c] = await Promise.all([
      upload(Array.from(packet, byte => Buffer.from([byte]))),
      upload([packet], { 'content-length': String(packet.length) }),
      upload([header('import', original.length), original]),
    ])
    assert.equal(a.result.sha256, digest(bytes))
    assert.equal(b.result.sha256, digest(bytes))
    assert.equal(c.result.contents, 'original')
    assert.deepEqual(await readdir(work), [])
    const choice = header('prepare-import-versions', original.length, { profileName: 'sample', choices: [{}] })
    const { replacementId } = await upload([choice, original])
    assert.ok(replacementId)
    for (const action of ['inspect', 'import']) {
      const meta = header(action, original.length, { replacementId })
      assert.equal((await upload([meta, original])).result.contents, 'prepared')
      assert.equal((await upload([meta, Buffer.from('modified')])).status, 'failed')
    }
    assert.deepEqual((await readdir(work)).sort(), ['import-choice-' + replacementId + '.dshcrate', 'import-choice-' + replacementId + '.json'])
  })

  test(label + '流式上传拒绝超限、混合载荷、截断与中断，失败后不留输入文件', async t => {
    const { work, request, upload } = await fixture(t, await import(file))
    const bytes = Buffer.from('abc')
    const meta = header('import', 3)
    const large = 128 * 1024 * 1024 + 1
    const invalid = [
      [], [bytes], [Buffer.from('{\n')], [Buffer.from([0xff, 10])],
      [Buffer.alloc(65537, 32), meta, bytes], [header('history', 3), bytes],
      [header('inspect', 3, { packBase64: 'YWJj' }), bytes], [header('import', 3, { packFile: 'abc' }), bytes],
      [header('import', 0)], [header('import', 2.5), bytes], [header('import', '3'), bytes],
      [header('import', 2), bytes], [meta, bytes, bytes], [header('import', 4), bytes],
      [meta, Buffer.from('bad')], [header('prepare-import-versions', 3, { choices: [] }), bytes],
    ]
    for (const chunks of invalid) assert.equal((await upload(chunks)).status, 'failed')
    assert.match((await upload([header('inspect', large)])).error.message, /128 MiB/)
    assert.match((await upload([], { 'content-length': String(large + 65537) })).error.message, /128 MiB/)
    assert.equal((await upload([meta, bytes], { 'content-length': '7' })).status, 'failed')
    async function* interrupted() {
      yield meta
      yield bytes.subarray(0, 1)
      throw Error('interrupted')
    }
    assert.equal((await upload(interrupted())).status, 'failed')
    assert.deepEqual(await readdir(work), [])
    assert.equal((await request({ action: 'history' })).history.filter(item => item.status === 'PASS').length, 0)
    assert.equal((await upload([header('inspect', 3), bytes])).result.contents, 'abc')
    assert.deepEqual(await readdir(work), [])
  })

  test(label + '流式上传仍由 DSH 校验请求，驳回前不读取正文', async t => {
    const { work, upload } = await fixture(t, await import(file), 403)
    let read = false
    async function* chunks() { read = true; yield header('import', 1); yield Buffer.from('x') }
    assert.equal((await upload(chunks())).error.code, 'REQUEST_REJECTED')
    assert.equal(read, false)
    assert.deepEqual(await readdir(work), [])
  })

  test(label + '流式上传异常退出后只清理已退出进程的临时文件', async t => {
    const { work, request } = await fixture(t, await import(file))
    const name = pid => 'upload-' + pid + '-' + randomUUID() + '.dshcrate'
    const retired = name(1234567)
    const keep = [name(process.pid), name(1234568), name(1234569), 'upload-1234567-other.dshcrate', name(1234567) + '.backup']
    for (const file of [retired, ...keep]) await writeFile(join(work, file), 'partial')
    const dir = name(1234567)
    await mkdir(join(work, dir))
    t.mock.method(process, 'kill', (pid, signal) => {
      assert.equal(signal, 0)
      if (pid === 1234567) throw Object.assign(Error('gone'), { code: 'ESRCH' })
      if (pid === 1234568) throw Object.assign(Error('unknown'), { code: 'EPERM' })
      return true
    })
    assert.equal((await request({ action: 'profiles' })).status, 'ok')
    assert.deepEqual((await readdir(work)).sort(), [...keep, dir].sort())
  })
  test(label + '新建环境允许目标尚不存在，已存在或无权读取时保护原目录', async t => {
    const { home, work, request } = await fixture(t, await import(file))
    const body = { action: 'create-profile', profileName: '资料 验收甲' }
    const target = join(home, 'profiles', body.profileName)
    // 未配置运行器时应走到运行器检查，不能把目标目录不存在当成创建失败。
    delete process.env.DSH_PACK_PNPM_COMMAND
    assert.equal((await request(body)).error.code, 'PACKAGE_MANAGER_REQUIRED')
    await assert.rejects(readdir(target), { code: 'ENOENT' })
    await mkdir(target, { recursive: true })
    await writeFile(join(target, 'original'), 'keep')
    assert.equal((await request(body)).error.code, 'PROFILE_EXISTS')
    const original = fs.lstat
    const check = t.mock.method(fs, 'lstat', async (path, ...args) => {
      if (path === target) throw Object.assign(Error('denied'), { code: 'EACCES' })
      return original(path, ...args)
    })
    syncBuiltinESMExports()
    try {
      assert.match((await request(body)).error.message, /denied/)
    } finally {
      check.mock.restore()
      syncBuiltinESMExports()
    }
    assert.equal(await readFile(join(target, 'original'), 'utf8'), 'keep')
    assert.deepEqual(await readdir(work), [])
  })

  test(label + '声明的请求体超限时直接拒绝且仍能接收后续请求', async t => {
    const { work, request } = await fixture(t, await import(file))
    const bad = await request({ action: 'history' }, { 'content-length': String(64 * 1024 * 1024 + 1) })
    assert.equal(bad.status, 'failed')
    assert.match(bad.error.message, /64 MiB/)
    assert.deepEqual(await readdir(work), [])
    assert.deepEqual((await request({ action: 'history' })).history, [])
  })

  test(label + '历史文件损坏时保留原文，导出和导入仍返回真实结果，错误原因不被替换', async t => {
    const { work, out, request, plan } = await fixture(t, await import(file))
    const history = join(work, '..', 'ui-history.json')
    const damaged = '[{"action":"unfinished"'
    await writeFile(history, damaged)
    const exported = await request((await plan()).body)
    assert.equal(exported.status, 'ok')
    assert.deepEqual(await readdir(out), [exported.downloadName])
    const imported = await request({ action: 'import', packBase64: Buffer.from('original').toString('base64') })
    assert.equal(imported.status, 'ok')
    assert.equal(imported.result.contents, 'original')
    for (const result of [exported, imported]) {
      assert.equal(result.history.status, 'DEGRADED')
      assert.equal(result.history.code, 'HISTORY_WRITE_FAILED')
      assert.ok(!JSON.stringify(result).includes('unfinished'))
    }
    const failed = await request({ action: 'import', packBase64: Buffer.from('bad').toString('base64') })
    assert.equal(failed.status, 'failed')
    assert.equal(failed.exitCode, 2)
    assert.ok(failed.error.message)
    const read = await request({ action: 'history' })
    assert.equal(read.status, 'failed')
    assert.ok(!JSON.stringify(read).includes('unfinished'))
    assert.equal(await readFile(history, 'utf8'), damaged)
    await writeFile(history, '[]')
    assert.equal((await request((await plan()).body)).history.status, 'PASS')
    assert.equal((await request({ action: 'history' })).history.length, 1)
  })

  test(label + '同一份预览只能发布一次，其他预览可同时发布', async t => {
    const { work, out, request, plan } = await fixture(t, await import(file))
    const a = await plan()
    const b = await plan()
    const responses = await Promise.all([a, a, b, a, b, a].map(p => request(p.body)))
    const winners = responses.filter(r => r.status === 'ok')
    const rejected = responses.filter(r => r.status === 'failed')
    assert.equal(winners.length, 2)
    assert.equal(rejected.length, 4)
    for (const r of [...rejected, await request(a.body)]) {
      assert.match(r.error.message, /preview/i)
      assert.doesNotMatch(r.error.message, /ENOENT|EEXIST|ui-work/)
    }
    const names = winners.map(r => r.downloadName).sort()
    assert.deepEqual((await readdir(out)).sort(), names)
    assert.deepEqual(new Set(await Promise.all(names.map(name => readFile(join(out, name), 'utf8')))),
      new Set([a.body.planId, b.body.planId]))
    assert.deepEqual((await request({ action: 'history' })).history.map(item => item.pack).sort(), names)
    assert.deepEqual(await readdir(work), [])
  })

  test(label + '拒绝占用中的预览且不删除占用标记，确认失败后仍可重试', async t => {
    const { work, out, request, plan } = await fixture(t, await import(file))
    const { prefix, body } = await plan({ references: 1 })
    const claim = prefix + '.json.used'
    await writeFile(claim, 'another request')
    assert.equal((await request({ ...body, confirmReferences: true })).status, 'failed')
    assert.equal(await readFile(claim, 'utf8'), 'another request')
    assert.deepEqual(await readdir(out), [])
    await rm(claim)
    assert.equal((await request(body)).status, 'failed')
    assert.equal((await request({ ...body, confirmReferences: true })).status, 'ok')
    assert.deepEqual(await readdir(work), [])
  })

  test(label + '归档写入失败时移除半成品、解除占用并允许原预览重试', async t => {
    const { work, out, request, plan } = await fixture(t, await import(file))
    const { body } = await plan()
    const copy = t.mock.method(fs, 'copyFile', async (source, target) => {
      assert.equal(source, join(work, 'export-plan-' + body.planId + '.dshcrate'))
      await writeFile(target, 'partial')
      throw Error('模拟落盘失败')
    })
    syncBuiltinESMExports()
    try {
      const failure = await request(body)
      assert.equal(failure.status, 'failed')
      assert.match(failure.error.message, /模拟落盘失败/)
    } finally {
      copy.mock.restore()
      syncBuiltinESMExports()
    }
    assert.deepEqual(await readdir(out), [])
    assert.deepEqual((await request({ action: 'history' })).history, [])
    assert.equal((await request(body)).status, 'ok')
    assert.deepEqual(await readdir(work), [])
    assert.equal((await readdir(out)).length, 1)
  })

  test(label + '只回收超过保留时间的预览文件，保留相似名称、目录和未过期预览', async t => {
    const { work, out, request, plan } = await fixture(t, await import(file))
    const old = await plan({ expires: Date.now() - 60000 })
    const fresh = await plan()
    const expired = await plan({ expires: Date.now() - 1000 })
    const dir = join(work, 'export-plan-' + randomUUID() + '.json')
    await mkdir(dir)
    const other = old.prefix + '.json.bak'
    const used = old.prefix + '.json.used'
    await writeFile(other, 'user')
    await writeFile(used, '')
    const past = new Date(Date.now() - 21 * 60000)
    for (const name of [old.prefix + '.json', old.prefix + '.dshcrate', used, dir, other]) await utimes(name, past, past)
    assert.equal((await request(expired.body)).status, 'failed')
    assert.deepEqual(await readdir(out), [])
    assert.equal((await request(fresh.body)).status, 'ok')
    const names = await readdir(work)
    assert.equal(names.length, 4)
    assert.equal(await readFile(other, 'utf8'), 'user')
    assert.deepEqual(await readdir(dir), [])
    assert.equal(await readFile(expired.prefix + '.dshcrate', 'utf8'), expired.body.planId)
  })

  test(label + '预检、导入、选版和失败请求清理各自的临时文件，保留有效的选版结果', async t => {
    const { work, request, plan } = await fixture(t, await import(file))
    const packBase64 = Buffer.from('original').toString('base64')
    const inspect = { action: 'inspect', packBase64 }
    const choose = { action: 'prepare-import-versions', packBase64, profileName: 'sample', choices: [{}] }
    const requests = await Promise.all([request(inspect), request(inspect), request({ action: 'import', packBase64 })])
    for (const response of requests) assert.equal(response.result.contents, 'original')
    assert.equal((await request({ action: 'import', packBase64: Buffer.from('bad').toString('base64') })).status, 'failed')
    assert.equal((await request({ ...inspect, replacementId: 'invalid' })).status, 'failed')
    assert.equal((await request({ ...choose, choices: [] })).status, 'failed')
    assert.equal((await request({ ...draft, action: 'export-plan', dataSelection: 'invalid' })).status, 'failed')
    assert.deepEqual(await readdir(work), [])
    const { replacementId } = await request(choose)
    assert.ok(replacementId)
    for (const action of ['inspect', 'import']) {
      assert.equal((await request({ action, packBase64, replacementId })).result.contents, 'prepared')
    }
    assert.deepEqual((await readdir(work)).sort(), ['import-choice-' + replacementId + '.dshcrate', 'import-choice-' + replacementId + '.json'])
    const past = new Date(Date.now() - 25 * 3600000)
    for (const name of await readdir(work)) await utimes(join(work, name), past, past)
    assert.equal((await request((await plan()).body)).status, 'ok')
    assert.deepEqual(await readdir(work), [])
  })
}
