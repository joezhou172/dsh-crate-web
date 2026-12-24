import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { DesktopProfiles, safeName, desktopSelection, restoreDesktopWindow } from '../desktop-profile-adapter.mjs'
const root = mkdtempSync(join(import.meta.dirname, '../work/desktop-adapter-unit-'))
function setup(label) {
  const home = join(root, label)
  for (const name of ['desktop', '安全研究 测试', '坏环境']) {
    const dir = join(home, 'profiles', name)
    mkdirSync(join(dir, 'node_modules/dsh-crate-web'), { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, dsh: { profile: { bundles: ['dsh-crate-web'] } } }))
    writeFileSync(join(dir, 'node_modules/dsh-crate-web/package.json'), '{}')
    writeFileSync(join(dir, 'marker'), name)
  }
  return home
}
assert(safeName('安全研究 测试'))
for (const name of ['../x', 'CON', 'desktop/', ' test', 'x.']) assert(!safeName(name))
{
 const home = setup('once'), first = new DesktopProfiles(home)
 first.request({ action: 'switch', target: '安全研究 测试', confirm: true }, 'desktop')
 const next = new DesktopProfiles(home)
 assert.equal(next.select(), '安全研究 测试'); assert.equal(next.select(), '安全研究 测试'); next.ready()
 assert.equal(new DesktopProfiles(home).select(), 'desktop')
 assert.equal(readFileSync(join(home, 'profiles/desktop/marker'), 'utf8'), 'desktop')
}
{
 const home = setup('default'), first = new DesktopProfiles(home)
 first.request({ action: 'switch', target: '安全研究 测试', makeDefault: true, confirm: true }, 'desktop')
 assert.equal(first.read().defaultProfile, 'desktop')
 const next = new DesktopProfiles(home); next.select(); next.ready()
 const cold = new DesktopProfiles(home); assert.equal(cold.select(), '安全研究 测试'); cold.ready()
 next.request({ action: 'default', target: 'desktop', confirm: true }, '安全研究 测试')
 assert.equal(new DesktopProfiles(home).select(), 'desktop')
}
{
 const home = setup('replace'), first = new DesktopProfiles(home)
 first.request({ action: 'replace', target: '安全研究 测试', confirm: true }, 'desktop')
 const next = new DesktopProfiles(home); assert.equal(next.select(), 'desktop')
 assert.equal(readFileSync(join(home, 'profiles/desktop/marker'), 'utf8'), '安全研究 测试')
 const backup = next.transactionPaths(next.read().pending).backup
 assert.equal(readFileSync(join(backup, 'marker'), 'utf8'), 'desktop')
 // Simulate process death before ready: next launch must restore original.
 const recovery = new DesktopProfiles(home); assert.equal(recovery.select(), 'desktop')
 assert.equal(readFileSync(join(home, 'profiles/desktop/marker'), 'utf8'), 'desktop')
 assert.equal(recovery.read().lastResult.restored, true)
 assert.equal(readFileSync(join(home, 'profiles/安全研究 测试/marker'), 'utf8'), '安全研究 测试')
}
{
 const home = setup('locked'), first = new DesktopProfiles(home)
 first.request({ action: 'replace', target: '安全研究 测试', confirm: true }, 'desktop')
 writeFileSync(join(home, 'profiles/desktop/lock'), 'locked')
 const next = new DesktopProfiles(home); next.select()
 assert.equal(next.read().lastResult.status, 'failed')
 assert.equal(next.read().lastResult.restored, false)
 assert.equal(readFileSync(join(home, 'profiles/desktop/marker'), 'utf8'), 'desktop')
}
{
 const home = setup('no-confirm'), first = new DesktopProfiles(home)
 assert.throws(() => first.request({action:'replace',target:'安全研究 测试'}, 'desktop'), /confirmation/)
 assert(!existsSync(first.file))
}
{
 const home = setup('broken-default'), first = new DesktopProfiles(home)
 first.request({action:'default',target:'坏环境',confirm:true},'desktop')
 const cold = new DesktopProfiles(home); assert.equal(cold.select(),'坏环境')
 const recovered = new DesktopProfiles(home); assert.equal(recovered.select(),'desktop')
 assert.equal(recovered.read().defaultProfile,'desktop')
 assert.equal(recovered.read().lastResult.status,'failed')
}
{
 const home = join(root,'first-run');mkdirSync(home)
 assert.equal(new DesktopProfiles(home).select(),'desktop')
}
{
 const home = setup('copy-failure'), first = new DesktopProfiles(home)
 first.request({action:'replace',target:'安全研究 测试',confirm:true},'desktop')
 const paths = first.transactionPaths(first.read().pending)
 mkdirSync(paths.dir,{recursive:true});writeFileSync(paths.stage,'occupied')
 const next = new DesktopProfiles(home);assert.equal(next.select(),'desktop')
 assert.equal(next.read().lastResult.status,'failed')
 assert.equal(next.read().lastResult.restored,false)
 assert.equal(readFileSync(join(home,'profiles/desktop/marker'),'utf8'),'desktop')
 assert(!existsSync(paths.backup))
}
// 只在本测试进程中拦截准备目录的改名，其他操作（包括恢复）仍在真实目录执行。
for (const [code, limit] of [['EPERM', 1], ['EBUSY', 2], ['EACCES', Infinity], ['EIO', Infinity]]) {
 const home = setup('rename-' + code), first = new DesktopProfiles(home)
 first.request({action:'replace',target:'安全研究 测试',confirm:true},'desktop')
 const paths = first.transactionPaths(first.read().pending)
 const original = fs.renameSync
 const next = new DesktopProfiles(home)
 let attempts = 0
 try {
  fs.renameSync = (from, to) => {
   if (from === paths.stage && to === paths.desktop && ++attempts <= limit) {
    throw Object.assign(new Error('fixture: ' + code), { code })
   }
   return original(from, to)
  }
  syncBuiltinESMExports()
  assert.equal(next.select(), 'desktop')
 } finally {
  fs.renameSync = original
  syncBuiltinESMExports()
 }
 const retryable = process.platform === 'win32' && code !== 'EIO'
 const replaced = retryable && Number.isFinite(limit)
 assert.equal(attempts, retryable ? Math.min(limit + 1, 5) : 1)
 assert.equal(readFileSync(join(paths.desktop, 'marker'), 'utf8'), replaced ? '安全研究 测试' : 'desktop')
 assert.equal(readFileSync(join(home, 'profiles/安全研究 测试/marker'), 'utf8'), '安全研究 测试')
 if (replaced) {
  assert.equal(next.read().pending.phase, 'booting')
  assert.equal(readFileSync(join(paths.backup, 'marker'), 'utf8'), 'desktop')
  next.ready()
  assert.equal(next.read().lastResult.status, 'ready')
 } else {
  assert.equal(next.read().lastResult.status, 'failed')
  assert.equal(next.read().lastResult.restored, true)
  assert.equal(readFileSync(join(paths.stage, 'marker'), 'utf8'), '安全研究 测试')
 }
}
// 重试只允许发布同一份状态，不能覆盖其他写入。
for (const [fault, count] of [['EPERM', 1], ['EBUSY', 2], ['EACCES', Infinity], ['EIO', Infinity], ['changed', 1]]) {
 const home = setup('state-' + fault), manager = new DesktopProfiles(home)
 manager.write(manager.read())
 const original = fs.renameSync, temps = []
 const other = { schemaVersion: 1, defaultProfile: '坏环境', note: 'another writer' }
 const retry = process.platform === 'win32' && fault !== 'EIO'
 const succeeds = retry && Number.isFinite(count) && fault !== 'changed'
 try {
  fs.renameSync = (from, to) => {
   if (to === manager.file) {
    temps.push(from)
    if (temps.length <= count) {
     if (fault === 'changed') writeFileSync(to, JSON.stringify(other))
     throw Object.assign(new Error('fixture: ' + fault), { code: fault === 'changed' ? 'EPERM' : fault })
    }
   }
   return original(from, to)
  }
  syncBuiltinESMExports()
  const change = () => manager.request({ action: 'default', target: '安全研究 测试', confirm: true }, 'desktop')
  if (succeeds) change()
  else assert.throws(change)
 } finally {
  fs.renameSync = original
  syncBuiltinESMExports()
 }
 assert.equal(temps.length, retry && fault !== 'changed' ? Math.min(count + 1, 5) : 1)
 assert.equal(new Set(temps).size, 1)
 assert.equal(existsSync(temps[0]), false)
 if (fault === 'changed') assert.deepEqual(manager.read(), other)
 else assert.equal(manager.read().defaultProfile, succeeds ? '安全研究 测试' : 'desktop')
}
{
 const home = setup('state-write-failed'), manager = new DesktopProfiles(home)
 manager.write(manager.read())
 const original = fs.writeFileSync
 try {
  fs.writeFileSync = (file, data, options) => {
   original(file, data.slice(0, 4), options)
   throw Object.assign(new Error('fixture: disk full'), { code: 'ENOSPC' })
  }
  syncBuiltinESMExports()
  assert.throws(() => manager.write({schemaVersion: 1, defaultProfile: '坏环境'}), { code: 'ENOSPC' })
 } finally {
  fs.writeFileSync = original
  syncBuiltinESMExports()
 }
 assert.equal(manager.read().defaultProfile, 'desktop')
 assert.deepEqual(fs.readdirSync(manager.root), ['state.json'])
}
{
 const home = setup('window'), manager = new DesktopProfiles(home)
 manager.write(manager.read())
 assert.equal(desktopSelection(home), 'desktop')
 const callbacks = {}
 const bounds = { x: 20, y: 40, width: 1080, height: 810 }
 const window = { isDestroyed: () => false, isMinimized: () => false, isMaximized: () => false, isFullScreen: () => false,
  getNormalBounds: () => bounds, on: (event, fn) => { callbacks[event] = fn } }
 restoreDesktopWindow(window, [])
 const before = fs.statSync(manager.file, { bigint: true }).ino
 callbacks.moved()
 callbacks.close()
 assert.equal(fs.statSync(manager.file, { bigint: true }).ino, before)
 assert.deepEqual(JSON.parse(readFileSync(join(manager.root, 'window.json'), 'utf8')).bounds, bounds)
}
// 读不到状态不代表内容损坏。除真实语法或结构错误外，不得移走原件。
for (const [code, count] of [['EBUSY', 2], ['EACCES', Infinity], ['EIO', Infinity]]) {
 const home = setup('read-' + code), manager = new DesktopProfiles(home)
 manager.write({ schemaVersion: 1, defaultProfile: '安全研究 测试' })
 const read = fs.readFileSync, old = read(manager.file, 'utf8')
 let attempts = 0
 const retry = process.platform === 'win32' && code !== 'EIO'
 try {
  fs.readFileSync = (file, ...args) => {
   if (file === manager.file && ++attempts <= count) throw Object.assign(new Error('fixture: ' + code), { code })
   return read(file, ...args)
  }
  syncBuiltinESMExports()
  if (retry && Number.isFinite(count)) assert.equal(manager.select(), '安全研究 测试')
  else assert.throws(() => manager.select(), { code })
 } finally {
  fs.readFileSync = read
  syncBuiltinESMExports()
 }
 assert.equal(attempts, retry ? Math.min(count + 1, 5) : 1)
 assert.deepEqual(fs.readdirSync(manager.root), ['state.json'])
 assert.equal(manager.read().defaultProfile, '安全研究 测试')
 if (!retry || !Number.isFinite(count)) assert.equal(read(manager.file, 'utf8'), old)
}
for (const [name, content] of [['syntax', '{'], ['null', 'null'], ['schema', '{"schemaVersion":2}']]) {
 const home = setup('invalid-' + name), manager = new DesktopProfiles(home)
 mkdirSync(manager.root, { recursive: true })
 writeFileSync(manager.file, content)
 assert.equal(manager.select(), 'desktop')
 const invalid = fs.readdirSync(manager.root).filter(x => x.startsWith('state.json.invalid-'))
 assert.equal(invalid.length, 1)
 assert.equal(readFileSync(join(manager.root, invalid[0]), 'utf8'), content)
 assert.equal(manager.read().lastResult.status, 'failed')
}
// 真正的入口先检查维护任务。损坏的启动设置也必须能留档，不能跳过维护任务检查。
{
 const home = setup('invalid-entrypoint'), manager = new DesktopProfiles(home)
 mkdirSync(manager.root, { recursive: true })
 writeFileSync(manager.file, '{')
 const isolated = await import('../desktop-profile-adapter.mjs?invalid-entrypoint')
 assert.equal(isolated.desktopSelection(home), 'desktop')
 assert.equal(fs.readdirSync(manager.root).filter(x => x.startsWith('state.json.invalid-')).length, 1)
 assert.equal(manager.read().lastResult.status, 'failed')
}
// 目录已恢复，写回状态却失败。只在同一事务的原目录仍在原位时认可上次恢复。
for (const changed of [false, true]) {
 const home = setup('recover-' + changed), manager = new DesktopProfiles(home)
 const operation = manager.request({ action: 'replace', target: '安全研究 测试', confirm: true }, 'desktop')
 const paths = manager.transactionPaths(manager.read().pending)
 assert.equal(manager.select(), 'desktop')
 class Interrupted extends DesktopProfiles {
  write(state) {
   if (state.lastResult?.restored) throw Object.assign(new Error('fixture: cannot save recovery'), { code: 'EPERM' })
   super.write(state)
  }
 }
 assert.throws(() => new Interrupted(home).select(), { code: 'EPERM' })
 assert.equal(readFileSync(join(paths.desktop, 'marker'), 'utf8'), 'desktop')
 if (changed) {
  fs.renameSync(paths.desktop, join(home, 'profiles/kept-original'))
  fs.cpSync(join(home, 'profiles/坏环境'), paths.desktop, { recursive: true, force: false })
 }
 const next = new DesktopProfiles(home)
 assert.equal(next.select(), 'desktop')
 const result = next.read().lastResult
 assert.equal(result.status, 'failed')
 assert.equal(result.operationId, operation.operationId)
 assert.equal(result.restored, !changed)
 assert.equal(next.read().pending, undefined)
 assert.equal(readFileSync(join(paths.desktop, 'marker'), 'utf8'), changed ? '坏环境' : 'desktop')
 assert.equal(readFileSync(join(paths.failed, 'marker'), 'utf8'), '安全研究 测试')
}
console.log(JSON.stringify({status:'PASS',root,scope:'state transitions, default commit, replacement snapshot, interrupted boot rollback, copy failure preservation, lock and confirmation guards, broken default recovery, first run'}))
