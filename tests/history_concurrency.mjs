import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import { mkdir, mkdtemp, readFile, readdir, rm, rmdir, unlink, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { readHistory, record } from '../src/history.ts'

const fresh = async t => {
  const dir = await mkdtemp(join(tmpdir(), 'crate-history-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return join(dir, 'ui-history.json')
}

if (process.argv[2] === 'writer') {
  const [, , , file, id] = process.argv
  const ready = once(process, 'message')
  process.send('ready')
  await ready
  for (let index = 0; index < 15; index++) await record(file, { id, index })
  process.disconnect()
} else {
  test('多个独立宿主同时追加历史时，最近一百条不丢失、不重复', { timeout: 20000 }, async t => {
    const file = await fresh(t)
    const older = Array.from({ length: 100 }, (_, index) => ({ id: 'old', index }))
    await writeFile(file, JSON.stringify(older))
    const ids = ['a', 'b', 'c', 'd']
    const writers = ids.map(id => fork(new URL(import.meta.url), ['writer', file, id], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true,
    }))
    t.after(() => { for (const writer of writers) if (writer.exitCode === null && !writer.signalCode) writer.kill() })
    const exits = writers.map(child => once(child, 'exit'))
    await Promise.all(writers.map(child => once(child, 'message')))
    for (const child of writers) child.send('start')
    for (const [code] of await Promise.all(exits)) assert.equal(code, 0)
    const rows = await readHistory(file)
    assert.equal(rows.length, 100)
    assert.deepEqual(rows.slice(0, 40), older.slice(-40))
    for (const id of ids) {
      assert.deepEqual(rows.filter(item => item.id === id).map(item => item.index),
        Array.from({ length: 15 }, (_, i) => i))
    }
    const lock = file + '.lock'
    await mkdir(lock)
    await writeFile(join(lock, writers[0].pid + '-' + randomUUID()), '')
    await record(file, { id: 'after-exit' })
    assert.equal((await readHistory(file)).at(-1).id, 'after-exit')
    await mkdir(lock)
    await record(file, { id: 'after-unlink' })
    assert.equal((await readHistory(file)).at(-1).id, 'after-unlink')
    assert.deepEqual(await readdir(dirname(file)), ['ui-history.json'])
  })

  test('Windows 短暂占用历史锁目录时只重试释放操作，已写入的历史不会被误报失败或重复', async t => {
    const file = await fresh(t)
    const original = fs.rmdir
    const codes = ['EPERM', 'EBUSY', 'EACCES']
    const release = t.mock.method(fs, 'rmdir', async (path, ...args) => {
      if (path === file + '.lock' && codes.length) {
        throw Object.assign(Error('rmdir busy'), { code: codes.shift() })
      }
      return original(path, ...args)
    })
    syncBuiltinESMExports()
    try {
      await record(file, { id: 'once' })
      assert.equal(codes.length, 0)
    } finally {
      release.mock.restore()
      syncBuiltinESMExports()
    }
    await record(file, { id: 'next' })
    assert.deepEqual(await readHistory(file), [{ id: 'once' }, { id: 'next' }])
    assert.deepEqual(await readdir(dirname(file)), ['ui-history.json'])
  })

  test('活跃写入者未释放前必须等待，遇到损坏文件时释放占用并保留原文', async t => {
    const file = await fresh(t)
    const lock = file + '.lock'
    await mkdir(lock)
    const active = join(lock, process.pid + '-' + randomUUID())
    await writeFile(active, '')
    await writeFile(file, '[]')
    const pending = record(file, { id: 'second' })
    await delay(100)
    const whileBusy = await readFile(file, 'utf8')
    await unlink(active)
    await rmdir(lock)
    await pending
    assert.equal(whileBusy, '[]')
    assert.deepEqual(await readHistory(file), [{ id: 'second' }])
    for (const damaged of ['[invalid', '{"partial":true}', '[{},null]', '["bad"]']) {
      await writeFile(file, damaged)
      await assert.rejects(record(file, { id: 'invalid' }), SyntaxError)
      assert.equal(await readFile(file, 'utf8'), damaged)
    }
    assert.deepEqual(await readdir(dirname(file)), ['ui-history.json'])
  })
}
