import { readdir, unlink, type FileHandle } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { join } from 'node:path'
import { MAX_UPLOAD_BYTES, MAX_UPLOAD_HEADER_BYTES, validateUpload } from './pack-request.ts'

const incomplete = '文件长度与声明不符，请重新选择完整的迁移包。 / Upload length mismatch. Select the complete package.'

// 正常退出或断连由请求本身清理。宿主意外终止时，只回收能确认写入进程已经退出的文件。
export async function clearInterruptedUploads(work: string) {
  for (const entry of await readdir(work, { withFileTypes: true })) {
    if (!entry.isFile()) continue
    const match = /^upload-([1-9]\d{0,9})-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.dshcrate$/.exec(entry.name)
    if (!match || Number(match[1]) === process.pid) continue
    try { process.kill(Number(match[1]), 0) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue
      await unlink(join(work, entry.name)).catch(error => {
        if (error.code !== 'ENOENT') console.warn('DSH Crate 无法移除中断的上传文件。')
      })
    }
  }
}

function parseHeader(bytes: Buffer): Record<string, unknown> {
  let value: unknown
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) }
  catch { throw Error('无法读取上传选项。 / Invalid upload header.') }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid upload header')
  return value as Record<string, unknown>
}

// 先核对选项，再独占创建临时文件。每次等待写完才读取下一块，未完整接收时不调用 Core。
export async function readPackUpload(req: IncomingMessage, create: () => Promise<FileHandle>) {
  const length = req.headers['content-length']
  let file: FileHandle | undefined
  try {
    if (length !== undefined && Number(length) > MAX_UPLOAD_BYTES + MAX_UPLOAD_HEADER_BYTES + 1) {
      throw Error('文件上限为 128 MiB。 / Upload limit is 128 MiB.')
    }
    const header = Buffer.alloc(MAX_UPLOAD_HEADER_BYTES)
    let used = 0, remaining = 0
    let fields: Record<string, unknown> | undefined
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      let bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      if (!file) {
        const newline = bytes.indexOf(10)
        const count = newline < 0 ? bytes.length : newline
        if (used + count > header.length) throw Error('上传选项超过 64 KiB。 / Upload options exceed 64 KiB.')
        bytes.copy(header, used, 0, count)
        used += count
        if (newline < 0) continue
        fields = parseHeader(header.subarray(0, used))
        remaining = validateUpload(fields)
        if (length !== undefined && Number(length) !== used + 1 + remaining) throw Error(incomplete)
        file = await create()
        bytes = bytes.subarray(newline + 1)
      }
      if (bytes.length > remaining) throw Error(incomplete)
      if (bytes.length) await file.writeFile(bytes)
      remaining -= bytes.length
    }
    if (!fields || remaining !== 0 || req.complete === false) throw Error(incomplete)
    return fields
  } catch (error) {
    // 留出发送结构化错误的机会，不再保存余下的数据。
    if (!req.destroyed) req.resume()
    throw error
  } finally {
    await file?.close()
  }
}
