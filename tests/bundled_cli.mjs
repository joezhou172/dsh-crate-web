import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { desktopRuntimeRoot } from '../src/desktop.ts'
import { bundledPnpmPath, hostRuntime } from '../src/host-runtime.ts'

const root = resolve(import.meta.dirname, '..')
const runtime = join(root, 'resources', 'app.asar', 'dsh')
const host = base => join(base, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib')
const argv = (file, ...args) => [process.execPath, join(host(runtime), file), ...args]

test('只有桌面宿主入口把第二个参数当作运行时路径', () => {
  assert.equal(desktopRuntimeRoot(argv('index.js', runtime)), runtime)
  assert.equal(desktopRuntimeRoot(argv('cli.js', '--profile', 'web')), undefined)
  assert.equal(desktopRuntimeRoot(argv('cli.js', 'web')), undefined)
  assert.equal(desktopRuntimeRoot(argv('cli.js', '--help')), undefined)
  assert.equal(desktopRuntimeRoot([process.execPath, 'dsh/lib/bin.js', 'web']), undefined)
  assert.deepEqual(hostRuntime(argv('cli.js', '--profile', 'web')), { kind: 'cli', root: runtime })
  assert.equal(hostRuntime([process.execPath, 'dsh/lib/bin.js', 'web']), undefined)
  assert.equal(bundledPnpmPath(runtime), join(root, 'resources/runtime/primary-runtime/dependencies/pnpm/bin/pnpm.cjs'))
  assert.equal(bundledPnpmPath(join(root, 'resources/dsh')), bundledPnpmPath(runtime))
})

async function api(entry) {
  const routes = new Map()
  entry.apply({
    on: () => () => {}, effect: callback => callback(), connection: { requestRejection: () => undefined },
    webServer: { register(route) { routes.set(route.path, route.handler); return () => {} } },
  })
  return async (body, expected = 'ok') => {
    const req = Readable.from([Buffer.from(JSON.stringify(body))])
    req.method = 'POST'
    req.headers = { 'content-type': 'application/json' }
    let status, result
    await routes.get('/dsh-crate/api')(req, {
      writeHead: code => { status = code },
      end: content => { result = JSON.parse(content) },
    })
    assert.equal(status, 200, JSON.stringify(result.error))
    assert.equal(result.status, expected, JSON.stringify(result.error))
    return result
  }
}

for (const [label, file] of [['源码', '../src/index.ts'], ['随包入口', '../lib/index.js']]) {
  test(label + '使用桌面附带的 CLI 启动 Web 时从宿主目录读取内置包', async t => {
    const saved = { argv: process.argv, env: process.env }
    t.after(() => { process.argv = saved.argv; process.env = saved.env })
    t.mock.method(globalThis, 'fetch', async () => { throw Error('离线测试') })
    await mkdir(join(root, 'work'), { recursive: true })
    const home = await mkdtemp(join(root, 'work', 'bundled-cli-'))
    const dsh = join(home, '测试 程序', 'resources', 'app.asar', 'dsh')
    const modules = join(dsh, 'node_modules', '@deepseek-ai')
    const pnpm = join(dsh, '../../runtime/primary-runtime/dependencies/pnpm/bin')
    const profile = join(home, 'profiles', 'web')
    for (const dir of [profile, pnpm, join(modules, 'dsh'), join(modules, 'dsh-base')]) {
      await mkdir(dir, { recursive: true })
    }
    await writeFile(join(pnpm, 'pnpm.cjs'), 'throw Error("列目录不应启动包管理器")')
    await writeFile(join(modules, 'dsh/package.json'), '{"version":"0.2.2-rc.3"}')
    const name = '@deepseek-ai/dsh-base'
    await writeFile(join(modules, 'dsh-base/package.json'), JSON.stringify({
      name, version: '0.2.2-rc.3', dsh: { bundle: { patch: './cordis.patch.yml' } },
    }))
    await writeFile(join(modules, 'dsh-base/cordis.patch.yml'), '[]')
    await writeFile(join(profile, 'package.json'), JSON.stringify({
      name: 'web', dependencies: {}, dsh: { profile: { bundles: [name] } },
    }))
    process.env = { ...saved.env, DSH_HOME: home }
    for (const key of ['DSH_PROFILE', 'DSH_PACK_ACTIVE_PROFILE', 'DSH_PACK_CLI', 'DSH_PACK_CLI_PREFIX']) delete process.env[key]
    const cli = join(host(dsh), 'cli.js')
    process.argv = [process.execPath, cli, '--profile', 'web', '--port', '8190']
    const request = await api(await import(file))
    for (const args of [['--profile', 'web'], ['web'], ['--profile=web']]) {
      process.argv = [process.execPath, cli, ...args, '--port', '8190']
      const { runtime, profiles } = await request({ action: 'profiles' })
      assert.equal(runtime.launcher, 'cli')
      assert.equal(runtime.currentProfile, 'web')
      assert.equal(runtime.openConfigured, true)
      assert.equal(runtime.restartConfigured, false)
      const missing = await request({ action: 'switch-profile', profileName: 'web' }, 'failed')
      assert.equal(missing.error.code, 'SWITCH_CONFIRMATION_REQUIRED')
      const active = await request({ action: 'switch-profile', profileName: 'web', confirmSwitch: true })
      assert.equal(active.result.status, 'already-active')
      assert(profiles[0].installedBundles.some(row => row.name === name && row.official))
      const result = await request({ action: 'export-catalog', profileName: 'web' })
      assert.deepEqual(result.result.plugins.map(p => p.name), [name])
    }

    // 使用随包启动器和最小 DSH 模块，验证子进程拿到的包管理器不是 --port。
    for (const pkg of ['dsh', 'dsh-app-boot']) {
      await mkdir(join(modules, pkg, 'lib'), { recursive: true })
      await writeFile(join(modules, pkg, 'lib/package.json'), '{"type":"module"}')
    }
    await writeFile(join(modules, 'dsh-app-boot/lib/index.js'), `
      export const loadLayeredEnv = () => ({})
      export const loadProfileDirectory = () => ({})
    `)
    await writeFile(join(modules, 'dsh/lib/profile-boot.js'), `
      import assert from 'node:assert/strict'
      export async function runProfile({ packageManager, profile }) {
        const pnpm = ${JSON.stringify(join(pnpm, 'pnpm.cjs'))}
        assert.deepEqual(packageManager.args, ['--expose-internals', pnpm])
        assert.equal(process.env.DSH_CRATE_DESKTOP_PNPM, pnpm)
        assert.equal(process.env.DSH_PROFILE, profile)
        return { ctx: {
          webServer: { protocol: 'http:', port: 8111 },
          connection: { authenticatedUrl: url => url }, dispose() {},
        } }
      }
    `)
    const other = join(home, 'profiles', 'restored')
    await mkdir(other)
    await writeFile(join(other, 'package.json'), '{"name":"restored","dsh":{"profile":{"bundles":[]}}}')
    process.argv = [process.execPath, cli, '--profile', 'web', '--port', '8190']
    const open = { action: 'switch-profile', profileName: 'restored', confirmSwitch: true }
    try {
      const first = (await request(open)).result
      assert.equal(first.status, 'opened')
      assert.equal((await request(open)).result.pid, first.pid)
      assert.deepEqual((await request({ action: 'profiles' })).runtime.openedProfiles, ['restored'])
    } finally {
      await request({ action: 'close-profile', profileName: 'restored', confirmClose: true })
    }
    assert.deepEqual((await request({ action: 'profiles' })).runtime.openedProfiles, [])
  })
}
