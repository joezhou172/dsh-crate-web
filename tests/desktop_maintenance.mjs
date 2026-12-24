import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DesktopProfiles } from '../desktop-profile-adapter.mjs'
import { DesktopMaintenance } from '../desktop-maintenance.mjs'
const home=mkdtempSync(join(import.meta.dirname,'../work/maintenance-unit-'))
mkdirSync(join(home,'profiles/desktop'),{recursive:true});writeFileSync(join(home,'profiles/desktop/package.json'),'{}')
const manager=new DesktopProfiles(home);manager.select()
const id=randomUUID(),dir=join(home,'.dsh-pack/maintenance',id);mkdirSync(dir,{recursive:true})
writeFileSync(join(dir,'job.json'),JSON.stringify({id,home,target:'desktop',command:join(dir,'runner/runtime/python/python.exe')}))
let restarts=0
const maintenance=new DesktopMaintenance(manager,{stop:async()=>{throw Error('fixture: normal stop timed out')},restart:()=>restarts++})
assert.throws(()=>maintenance.begin(id,false),/Confirm/)
assert.equal(manager.read().maintenance,undefined)
maintenance.begin(id,true);await maintenance.execute()
assert.equal(manager.read().maintenance,undefined)
assert.equal(manager.read().lastResult.failurePhase,'queued')
assert.equal(restarts,0)
assert.equal(existsSync(join(home,'.dsh-pack/snapshots')),false)
assert.equal(readFileSync(join(home,'profiles/desktop/package.json'),'utf8'),'{}')
maintenance.begin(id,true);const state=manager.read();state.maintenance.phase='executing';manager.write(state)
writeFileSync(join(dir,'worker.json'),JSON.stringify({pid:process.pid,finished:false}))
assert.throws(()=>maintenance.startup(),/仍在运行/)
const failedState=manager.read();failedState.maintenance.phase='booting';manager.write(failedState)
const recovery=new DesktopMaintenance(manager,{stop:async()=>{},restart:()=>restarts++})
recovery.invoke=async()=>{throw Error('fixture: backup file is locked')}
await assert.rejects(recovery.failed('client failed'),/backup file is locked/)
assert.equal(manager.read().lastResult.stage,'rollback')
assert.equal(manager.read().lastResult.restored,false)
assert.equal(manager.read().maintenance.phase,'booting')
assert.equal(restarts,0)
console.log(JSON.stringify({status:'PASS',scope:'cancel, stop failure never snapshots or restarts, active worker prevents concurrent recovery'}))

function bootFixture({ target = '工作 环境', missing = false, result = {}, report = {} } = {}) {
  const root = mkdtempSync(join(home, 'boot-'))
  for (const name of missing ? ['desktop'] : ['desktop', target]) {
    const profile = join(root, 'profiles', name)
    mkdirSync(profile, { recursive: true })
    writeFileSync(join(profile, 'package.json'), '{}')
  }
  const id = randomUUID(), dir = join(root, '.dsh-pack/maintenance', id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'job.json'), JSON.stringify({ id, home: root, target, command: join(dir, 'runner/runtime/python/python.exe') }))
  const file = join(dir, 'result.json')
  writeFileSync(file, JSON.stringify({ status: 'awaiting-boot', target, result, ...report }))
  const manager = new DesktopProfiles(root)
  manager.write({ ...manager.read(), maintenance: { id, target, phase: 'awaiting-boot' } })
  const controller = new DesktopMaintenance(manager)
  controller.startup()
  manager.select()
  manager.ready()
  return { manager, controller, file, root, target }
}

test('维护目标不可用时，默认环境启动不能确认原任务', () => {
  const { manager, controller, file, target } = bootFixture({ missing: true })
  assert.equal(manager.selected, 'desktop')
  const original = readFileSync(file)
  assert.equal(controller.ready(), false)
  assert.deepEqual(readFileSync(file), original)
  assert.equal(manager.read().maintenance.target, target)
  assert.equal(manager.read().lastResult.status, 'failed')
})

test('不同目标或仍在恢复的记录不能转为已启动', () => {
  for (const report of [{ target: 'other' }, { status: 'recovery-failed' }, { status: 'snapshot' }]) {
    const { manager, controller, file } = bootFixture({ report })
    const original = readFileSync(file)
    assert.equal(controller.ready(), false)
    assert.deepEqual(readFileSync(file), original)
    assert.equal(manager.read().maintenance.phase, 'booting')
  }
})

test('启动确认已落盘但状态写入中断，重启只补写成功记录', () => {
  const { manager, controller, root, file, target } = bootFixture()
  manager.write = () => { throw Error('模拟状态写入中断') }
  assert.throws(() => controller.ready(), /模拟状态写入中断/)
  assert.equal(JSON.parse(readFileSync(file)).status, 'ready')
  assert.equal(manager.read().maintenance.phase, 'booting')
  const after = new DesktopProfiles(root)
  const resumed = new DesktopMaintenance(after)
  resumed.invoke = () => assert.fail('已确认的提交不能再触发回滚')
  resumed.startup()
  assert.equal(after.read().maintenance, undefined)
  assert.equal(after.read().lastResult.status, 'ready')
  assert.equal(after.read().lastResult.profileName, target)
  assert.equal(after.select(), target)
  after.ready()
  assert.equal(after.read().lastResult.stage, 'maintenance')
})

test('已确认导入的环境再次探测时保留维护反馈', () => {
  const { manager, controller, root, target } = bootFixture({ result: { completionStatus: 'DEGRADED' } })
  assert.equal(controller.ready(), true)
  const last = manager.read().lastResult
  const cold = new DesktopProfiles(root)
  assert.equal(cold.select(), target)
  cold.ready()
  assert.deepEqual(cold.read().lastResult, last)
  assert.equal(cold.read().pending, undefined)
})

test('维护导入跳过插件时，桌面就绪仍须提示降级和验证限制', () => {
  for (const result of [{ completionStatus: 'DEGRADED' }, { skippedPlugins: [{ name: 'one' }, { name: 'two' }] }]) {
    const { manager, controller } = bootFixture({ result })
    assert.equal(controller.ready(), true)
    const last = manager.read().lastResult
    assert.equal(last.status, 'ready')
    assert.equal(last.completionStatus, 'DEGRADED')
    assert.match(last.message, /降级/)
    assert.match(last.message, /未验证/)
    if (result.skippedPlugins) assert.match(last.message, /跳过 2 个插件/)
  }
})
