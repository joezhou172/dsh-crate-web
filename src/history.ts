import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export type HistoryItem = Record<string, unknown>
const historyLocks = new Map<string, Promise<void>>()

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code
const busy = (error: unknown) => ['EACCES', 'EPERM', 'EBUSY'].includes(codeOf(error) ?? '')

// Windows 可能短暂占用正在读取的历史文件或正在释放的目录。只重试单次文件操作。
async function retryBusy<T>(operation: () => Promise<T>): Promise<T> {
  for (let retry = 0; ; retry++) {
    try { return await operation() } catch (error) {
      if (!busy(error) || retry >= 6) throw error
      await delay(10 * (retry + 1))
    }
  }
}

// 同一个 Home 可以有多个宿主。用非空目录原子地占用写入权，不能覆盖已有的持有者。
async function removeEmptyLock(dir: string) {
  await retryBusy(() => rmdir(dir)).catch(error => {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(codeOf(error) ?? '')) throw error
  })
}

async function releaseWriter(dir: string, owner: string) {
  // 只删除对应的唯一标记，绝不递归删除可能已被其他进程接管的目录。
  await retryBusy(() => unlink(join(dir, owner))).catch(error => { if (codeOf(error) !== 'ENOENT') throw error })
  await removeEmptyLock(dir)
}

async function recoverWriter(dir: string) {
  try {
    if (!(await lstat(dir)).isDirectory()) throw Error('Invalid history lock directory')
    const entries = await readdir(dir)
    if (!entries.length) return await removeEmptyLock(dir)
    if (entries.length !== 1) return
    const match = /^([1-9]\d{0,9})-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.exec(entries[0]!)
    if (!match) return
    try { process.kill(Number(match[1]), 0) } catch (error) {
      if (codeOf(error) === 'ESRCH') await releaseWriter(dir, entries[0]!)
    }
  } catch (error) {
    if (codeOf(error) !== 'ENOENT' && !busy(error)) throw error
  }
}

async function withHistoryWriter<T>(path: string, operation: () => Promise<T>): Promise<T> {
  const lock = path + '.lock'
  const owner = process.pid + '-' + randomUUID()
  const pending = lock + '-' + owner
  await mkdir(pending, { mode: 0o700 })
  let acquired = false
  try {
    await writeFile(join(pending, owner), '', { flag: 'wx', mode: 0o600 })
    for (let retry = 0; !acquired; retry++) {
      try {
        await rename(pending, lock)
        acquired = true
      } catch (error) {
        if (!busy(error) && !['EEXIST', 'ENOTEMPTY'].includes(codeOf(error) ?? '')) throw error
        if (retry >= 100) throw Error('历史记录正在写入，请稍后检查操作结果。 / History is busy. Check the operation result before retrying.')
        await recoverWriter(lock)
        await delay(Math.min(10 + retry * 5, 50))
      }
    }
    return await operation()
  } finally {
    await releaseWriter(acquired ? lock : pending, owner)
  }
}

async function withHistoryLock<T>(path: string, operation: () => Promise<T>): Promise<T> {
  const previous = historyLocks.get(path) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>(resolve => { release = resolve })
  historyLocks.set(path, current)
  await previous
  try {
    return await operation()
  } finally {
    release()
    if (historyLocks.get(path) === current) historyLocks.delete(path)
  }
}

async function readHistoryUnlocked(path: string): Promise<HistoryItem[]> {
  try {
    const value: unknown = JSON.parse(await retryBusy(() => readFile(path, 'utf8')))
    if (!Array.isArray(value) || value.some(item => item === null || typeof item !== 'object' || Array.isArray(item))) {
      throw new SyntaxError('Invalid Crate history')
    }
    return value
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

async function writeHistoryAtomically(path: string, entries: HistoryItem[]): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify(entries, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' })
  try {
    await retryBusy(() => rename(temporary, path))
  } catch (error) {
    await unlink(temporary).catch(() => undefined)
    throw error
  }
}

export async function readHistory(path: string): Promise<HistoryItem[]> {
  return withHistoryLock(path, () => readHistoryUnlocked(path))
}

export async function record(path: string, item: HistoryItem): Promise<HistoryItem> {
  return withHistoryLock(path, () => withHistoryWriter(path, async () => {
    const next = [...await readHistoryUnlocked(path), item].slice(-100)
    await writeHistoryAtomically(path, next)
    return item
  }))
}
