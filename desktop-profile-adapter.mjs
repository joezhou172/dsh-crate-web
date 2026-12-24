// Installed only into an explicitly approved, hash-checked Desktop copy.
import { existsSync, lstatSync, realpathSync, mkdirSync, readFileSync, openSync, fstatSync, writeFileSync, closeSync, renameSync, unlinkSync, cpSync, readdirSync } from 'node:fs'
import { join, resolve, relative, isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DesktopInstances } from './desktop-instances.mjs'
import { DesktopMaintenance } from './desktop-maintenance.mjs'

// 桌面启动必须同步选择环境。只重试读取和改名，不重复复制、生成状态或启动宿主。
function withWindowsRetry(operation, retry = true) {
  for (let attempt = 0; ; attempt++) {
    try {
      return operation(attempt)
    } catch (error) {
      if (!retry || process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt === 4) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * 2 ** attempt)
    }
  }
}

const entry = path => lstatSync(path, { bigint: true, throwIfNoEntry: false })
const sameEntry = (a, b) => a?.dev === b?.dev && a?.ino === b?.ino
function moveProfileDirectory(source, destination) {
  const before = entry(source)
  if (!before?.isDirectory() || before.isSymbolicLink()) throw Error('Expected an ordinary Desktop profile directory')
  withWindowsRetry(attempt => {
    if (entry(destination)) throw Error('Desktop move destination already exists')
    if (attempt && !sameEntry(before, entry(source))) throw Error('Desktop profile changed during move')
    renameSync(source, destination)
  })
}

// 状态写入与目录恢复可能分别成功。证据只属于本次事务和被移回的那个目录。
function recoveryMarker(paths, directory) {
  const stat = entry(directory)
  if (!stat?.isDirectory() || stat.isSymbolicLink() || !stat.ino) return
  return join(paths.dir, `restored-${stat.dev}-${stat.ino}-${stat.birthtimeNs}`)
}

function saveDesktopState(manager, file, state, retry = true) {
  for (const path of [manager.home, join(manager.home, '.dsh-pack'), manager.root]) {
    if (entry(path)?.isSymbolicLink()) throw Error('Linked desktop settings directories are not supported')
  }
  mkdirSync(manager.root, { recursive: true })
  const before = entry(file)
  if (before && !before.isFile()) throw Error('Expected an ordinary Desktop settings file')
  const temp = join(manager.root, `${randomUUID()}.tmp`)
  const fd = openSync(temp, 'wx', 0o600)
  let written
  try {
    try {
      written = fstatSync(fd, { bigint: true })
      writeFileSync(fd, JSON.stringify(state, null, 2))
    } finally {
      closeSync(fd)
    }
    withWindowsRetry(() => {
      const current = entry(file)
      if (!sameEntry(written, entry(temp)) || !sameEntry(before, current)
        || before?.size !== current?.size || before?.mtimeNs !== current?.mtimeNs) throw Error('Desktop settings changed during save')
      renameSync(temp, file)
    }, retry)
  } catch (error) {
    try { if (written && sameEntry(written, entry(temp))) unlinkSync(temp) } catch { /* 保留最初的写入错误。 */ }
    throw error
  }
}

export function safeName(name) {
  return typeof name === 'string' && name.length > 0 && name === name.trim() && !/[<>:"/\\|?*\x00-\x1f\x7f]/.test(name) && !/[. ]$/.test(name) && !['.', '..', 'node_modules'].includes(name.toLowerCase()) && !/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)
}
const inside = (root, path) => { const rel = relative(root, path); return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)) }
export class DesktopProfiles {
  constructor(home) {
    this.home = resolve(home)
    this.root = join(this.home, '.dsh-pack', 'desktop-launch')
    this.file = join(this.root, 'state.json')
    this.selected = undefined
  }
  read() {
    let content
    try { content = withWindowsRetry(() => readFileSync(this.file, 'utf8')) }
    catch (error) {
      if (error.code === 'ENOENT') return { schemaVersion: 1, defaultProfile: 'desktop' }
      throw error
    }
    const state = JSON.parse(content)
    if (state?.schemaVersion !== 1 || !safeName(state.defaultProfile)) throw new SyntaxError('Invalid desktop launch settings')
    return state
  }
  write(state) {
    saveDesktopState(this, this.file, state)
  }
  profile(name) {
    if (!safeName(name)) throw Error('Invalid environment name')
    const root = join(this.home, 'profiles'), path = join(root, name)
    if (lstatSync(root).isSymbolicLink() || lstatSync(path).isSymbolicLink() || !inside(realpathSync(root), realpathSync(path))) throw Error('Linked environment directories are not supported')
    const pkg = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'))
    return { path, pkg }
  }
  request({ action, target, makeDefault = false, confirm = false }, current) {
    if (!confirm) throw Error('Explicit confirmation is required')
    const { path, pkg } = this.profile(target)
    if (!pkg.dsh?.profile?.bundles?.includes('dsh-crate-web') || !existsSync(join(path, 'node_modules/dsh-crate-web/package.json'))) throw Error('Install DSH Crate in the target environment before restarting, so environment management remains available')
    const state = this.read()
    if (state.pending) throw Error('A desktop operation is already pending')
    if (action === 'default') {
      state.defaultProfile = target
      this.write(state)
      return { status: 'configured', defaultProfile: target }
    }
    if (!['switch', 'replace'].includes(action)) throw Error('Unsupported desktop operation')
    if (action === 'replace' && target === 'desktop') throw Error('Cannot replace desktop with itself')
    this.profile(current)
    const pending = { id: randomUUID(), action, target, previous: current, makeDefault: makeDefault === true, phase: 'scheduled' }
    state.pending = pending
    this.write(state)
    return { status: 'scheduled', operationId: pending.id, profileName: action === 'replace' ? 'desktop' : target }
  }
  treeWithoutLinks(path) {
    const stat = lstatSync(path)
    if (stat.isSymbolicLink()) throw Error('Replacement refuses linked files; export and import this environment first')
    if (stat.isDirectory()) for (const entry of readdirSync(path)) this.treeWithoutLinks(join(path, entry))
    else if (!stat.isFile()) throw Error('Unsupported environment file')
  }
  transactionPaths(pending) {
    if (!/^[0-9a-f-]{36}$/.test(pending.id)) throw Error('Invalid operation identity')
    const dir = join(this.root, pending.id)
    for (const path of [this.root, dir]) if (existsSync(path) && lstatSync(path).isSymbolicLink()) throw Error('Linked snapshot directories are not supported')
    return { dir, stage: join(dir, 'prepared'), backup: join(dir, 'desktop-snapshot'), failed: join(dir, 'failed-desktop'), desktop: join(this.home, 'profiles', 'desktop') }
  }
  restore(state, message) {
    const op = state.pending
    let restored = false
    let marker
    if (op?.action === 'replace') {
      const paths = this.transactionPaths(op)
      if (entry(paths.backup)) {
        marker = recoveryMarker(paths, paths.backup)
        if (existsSync(paths.desktop)) moveProfileDirectory(paths.desktop, paths.failed)
        moveProfileDirectory(paths.backup, paths.desktop)
        restored = true
      } else if (op.phase !== 'scheduled') {
        const previous = recoveryMarker(paths, paths.desktop)
        restored = !!previous && entry(previous)?.isFile() === true
      }
    }
    state.lastResult = { status: 'failed', operationId: op?.id, message, restored, target: op?.target }
    if (op?.defaultProbe) state.defaultProfile = 'desktop'
    delete state.pending
    try { this.write(state) }
    catch (error) {
      // 原目录已经移回，状态文件仍被占用。下次启动核对身份，不重复移动或误报同名目录。
      if (marker) {
        try { writeFileSync(marker, '', { flag: 'wx', mode: 0o600 }) } catch { /* 未能留下证据时不推断恢复成功。 */ }
      }
      throw error
    }
  }
  readForStartup() {
    try { return this.read() }
    catch (error) {
      // 仅为内容损坏的文件留档。读取受阻时保留原件，不能把默认环境重置为 desktop。
      if (!(error instanceof SyntaxError)) throw error
      renameSync(this.file, `${this.file}.invalid-${randomUUID()}`)
      const state = { schemaVersion: 1, defaultProfile: 'desktop', lastResult: { status: 'failed', message: 'Invalid desktop launch settings', restored: false } }
      this.write(state)
      return state
    }
  }
  select() {
    if (this.selected) return this.selected
    const state = this.readForStartup()
    let target = state.recoveryProfile || state.defaultProfile
    if (state.recoveryProfile) { delete state.recoveryProfile; this.write(state) }
    const op = state.pending
    if (op) {
      if (op.phase !== 'scheduled') {
        this.restore(state, 'Previous startup did not finish')
        target = op.previous
      } else {
        try {
          this.profile(op.target)
          if (op.action === 'replace') {
            const paths = this.transactionPaths(op)
            this.profile('desktop')
            if (existsSync(join(paths.desktop, 'lock'))) throw Error('Desktop is locked; replacement was not started')
            if (existsSync(join(this.profile(op.target).path, 'lock'))) throw Error('Source environment is locked; replacement was not started')
            this.treeWithoutLinks(this.profile(op.target).path)
            mkdirSync(paths.dir, { recursive: true })
            cpSync(this.profile(op.target).path, paths.stage, { recursive: true, errorOnExist: true, force: false })
            op.phase = 'prepared'; this.write(state)
            moveProfileDirectory(paths.desktop, paths.backup)
            op.phase = 'snapshot'; this.write(state)
            moveProfileDirectory(paths.stage, paths.desktop)
          }
          target = op.action === 'replace' ? 'desktop' : op.target
          op.phase = 'booting'; this.write(state)
        } catch (error) {
          this.restore(state, String(error))
          target = op.previous
        }
      }
    }
    if (target === 'desktop' && !existsSync(join(this.home, 'profiles/desktop'))) {
      this.selected = target // The official first-run initializer creates desktop.
      return target
    }
    try { this.profile(target) }
    catch (error) {
      target = 'desktop'; this.profile(target)
      state.defaultProfile = target
      state.lastResult = { status: 'failed', message: String(error), restored: false }
      this.write(state)
    }
    if (!state.pending && target !== 'desktop') {
      state.pending = { id: randomUUID(), action: 'switch', target, previous: 'desktop', defaultProbe: true, phase: 'booting' }
      this.write(state)
    }
    this.selected = target
    return target
  }
  ready() {
    const state = this.read(), op = state.pending
    if (!op || op.phase !== 'booting') return
    if (op.makeDefault) state.defaultProfile = this.selected
    // 冷启动的默认环境探测不应覆盖同一环境的维护结果和降级提示。
    if (!op.defaultProbe || state.lastResult?.stage !== 'maintenance' || state.lastResult.profileName !== this.selected) {
      state.lastResult = { status: 'ready', operationId: op.id, profileName: this.selected, snapshot: op.action === 'replace' ? this.transactionPaths(op).backup : undefined }
    }
    delete state.pending
    this.write(state)
  }
}

let manager, lifecycle, instances, maintenance, instanceError, clientReady = false, ready = false, busy = false, watchdog
export function desktopSelection(home) {
  if (!manager) {
    const next = new DesktopProfiles(home)
    next.readForStartup()
    new DesktopMaintenance(next).startup()
    manager = next
  }
  return manager.select()
}
export function restoreDesktopWindow(window, displays) {
  if (!manager) return
  const file = join(manager.root, 'window.json')
  try {
    const state = JSON.parse(readFileSync(file, 'utf8')), b = state.bounds
    if (b && ['x', 'y', 'width', 'height'].every(k => Number.isFinite(b[k])) && b.width >= 520 && b.height >= 600
      && displays.some(({ workArea: a }) => Math.min(b.x + b.width, a.x + a.width) - Math.max(b.x, a.x) >= 100 && Math.min(b.y + b.height, a.y + a.height) - Math.max(b.y, a.y) >= 100)) window.setBounds(b)
    if (state.maximized) window.maximize()
    if (state.fullscreen) window.setFullScreen(true)
  } catch { /* First launch, damaged state, or disconnected display: use official defaults. */ }
  const save = event => {
    if (window.isDestroyed() || window.isMinimized()) return
    try {
      // 移动窗口时不改写启动状态，也不让连续事件阻塞界面。关闭时再做有限重试。
      saveDesktopState(manager, file, { bounds: window.getNormalBounds(), maximized: window.isMaximized(), fullscreen: window.isFullScreen() }, event === 'close')
    } catch (error) { console.error('Crate window state was not saved:', String(error)) }
  }
  for (const event of ['resized', 'moved', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen', 'close']) window.on(event, () => save(event))
}
export function registerDesktopLifecycle(value) {
  lifecycle = value
  maintenance = new DesktopMaintenance(manager, value)
  instances = new DesktopInstances(manager.home, value, name => manager.profile(name))
  void instances.serve(() => ready).catch(error => { instanceError = String(error) })
  if (manager?.read().pending?.phase === 'booting' || manager?.read().maintenance?.phase === 'booting') watchdog = setTimeout(() => void failedStartup('Desktop environment startup timed out'), 90000)
}
export function handleDesktopFailure(error) {
  if (!manager || !lifecycle || (!manager.read().pending && !manager.read().maintenance)) return false
  void failedStartup(String(error))
  return true
}
async function failedStartup(message) {
  if (busy || !lifecycle || (!manager?.read().pending && !manager?.read().maintenance)) return
  busy = true; clearTimeout(watchdog)
  try {
    if (await maintenance?.failed(message)) return
    await lifecycle.stop()
    const state = manager.read(), previous = state.pending?.previous || 'desktop'
    manager.restore(state, message)
    // Recover this launch without changing the user's saved default.
    const recovered = manager.read()
    recovered.recoveryProfile = previous
    manager.write(recovered)
    lifecycle.restart()
  } catch (error) { console.error('Crate desktop recovery failed:', error); busy = false }
}
export function handleDesktopHostMessage(message, child) {
  if (message?.type === 'crate-client-ready') {
    clientReady = true
    if (ready) { maintenance?.ready(); clearTimeout(watchdog) }
    return true
  }
  if (message?.type === 'ready') { ready = true; manager?.ready(); if (!manager?.read().maintenance || clientReady) { maintenance?.ready(); clearTimeout(watchdog) } return false }
  if (message?.type === 'fatal' && (manager?.read().pending || manager?.read().maintenance)) void failedStartup(String(message.message || 'Environment startup failed'))
  if (message?.type !== 'crate-desktop-request') return false
  const reply = value => { if (child.connected) child.send({ type: 'crate-desktop-result', id: message.id, ...value }) }
  if (message.request?.action === 'maintenance') {
    try {
      if (busy || !maintenance) throw Error('Desktop is busy')
      const result = maintenance.begin(message.request.jobId, message.request.confirm)
      busy = true; reply({status:'ok',result})
      setTimeout(() => void maintenance.execute().finally(() => { busy = false }), 1500)
    } catch(error) { reply({status:'failed',error:{message:String(error)}}) }
    return true
  }
  if (message.request?.action === 'instances') {
    void (async () => {
      if (!instances || instanceError || busy) throw Error(instanceError || 'Desktop is busy')
      const request = message.request
      let result
      if (request.operation === 'list') result = { instances: await instances.list(), mode: manager.read().instanceMode || 'single', sharingSupported: true }
      else if (request.operation === 'mode') {
        if (!['single', 'multi'].includes(request.mode)) throw Error('Invalid Desktop mode')
        const state = manager.read(); state.instanceMode = request.mode; manager.write(state)
        result = { mode: request.mode }
      } else if (request.operation === 'start') {
        if (!request.confirm) throw Error('Confirm opening an independent Desktop copy first')
        result = await instances.start(request.target, request.instanceId, request.sharing)
      } else result = await instances.control(request.instanceId, request.operation, request.confirm)
      reply({ status: 'ok', result })
    })().catch(error => reply({ status: 'failed', error: { message: String(error) } }))
    return true
  }
  try {
    if (!lifecycle || busy) throw Error('Desktop is busy')
    const result = manager.request(message.request, manager.selected)
    reply({ status: 'ok', result })
    if (result.status === 'scheduled') {
      busy = true
      setTimeout(async () => {
        try { await lifecycle.stop(); lifecycle.restart() }
        catch (error) {
          manager.restore(manager.read(), `Desktop did not stop cleanly: ${String(error)}`)
          busy = false
        }
      }, 1500)
    }
  } catch (error) { reply({ status: 'failed', error: { message: String(error) } }) }
  return true
}
