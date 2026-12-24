// 旧宿主使用 Base64，限制针对整个 JSON 请求。流式协议分别限制元数据和原始文件。
export const MAX_BODY_BYTES = 64 * 1024 * 1024
export const MAX_UPLOAD_BYTES = 128 * 1024 * 1024
export const MAX_UPLOAD_HEADER_BYTES = 64 * 1024
export const UPLOAD_TYPE = 'application/octet-stream'

export function validateUpload(fields: Record<string, unknown>): number {
  const { action, fileBytes } = fields
  if ((action !== 'inspect' && action !== 'import' && action !== 'prepare-import-versions') ||
      'packBase64' in fields || 'packFile' in fields) {
    throw Error('无效的上传选项。 / Invalid upload options.')
  }
  if (typeof fileBytes !== 'number' || !Number.isSafeInteger(fileBytes) || fileBytes <= 0 || fileBytes > MAX_UPLOAD_BYTES) {
    throw Error('请选择非空且不超过 128 MiB 的文件。 / Select a nonempty file up to 128 MiB.')
  }
  return fileBytes
}

// 首行是 UTF-8 JSON，随后是未经编码的文件。Blob 直接引用文件，避免整体读入 JS 内存。
export function packUpload(action: string, body: Record<string, unknown>): Blob {
  const { packFile, ...options } = body
  if (!(packFile instanceof Blob)) throw Error('请选择迁移包。 / Choose a migration package.')
  const fields = { ...options, action, fileBytes: packFile.size }
  validateUpload(fields)
  const header = new TextEncoder().encode(JSON.stringify(fields))
  if (header.length > MAX_UPLOAD_HEADER_BYTES) throw Error('上传选项超过 64 KiB。 / Upload options exceed 64 KiB.')
  return new Blob([header, '\n', packFile], { type: UPLOAD_TYPE })
}

export function packRequestFits(fileBytes: number, fields: Record<string, unknown>): boolean {
  const metadata = new TextEncoder().encode(JSON.stringify({ ...fields, packBase64: '' }))
  return 4 * Math.ceil(fileBytes / 3) + metadata.byteLength <= MAX_BODY_BYTES
}
