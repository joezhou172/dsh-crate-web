/** Read the official Desktop's bundled sources without changing its installation. */
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { hostRuntime } from './host-runtime.ts'

export function desktopRuntimeRoot(argv = process.argv): string | undefined {
  const host = hostRuntime(argv)
  return host?.kind === 'desktop' ? host.root : undefined
}

export function hostRuntimeVersion(): string | undefined {
  const root = hostRuntime()?.root
  if (!root) return undefined
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'utf8'))
    return typeof pkg.version === 'string' ? pkg.version : undefined
  } catch { return undefined }
}

export interface RequestConnection {
  requestRejection?(request: unknown): number | undefined
}

export interface RequestPeer {
  readonly principal: { readonly kind: string }
  readonly signal: { readonly aborted: boolean }
}

function rejectionStatus(connection: RequestConnection | undefined, req: unknown, peer?: RequestPeer): number | undefined {
  if (!connection) return 503
  // 0.2 的 WebServer 只传入 req、res，仍须由连接服务检查来源与身份。
  if (typeof connection.requestRejection === 'function') {
    const status = connection.requestRejection(req)
    if (status !== undefined) return status === 401 || status === 403 ? status : 503
    if (peer === undefined) return
  }
  // 0.3 已完成准入。管理和下载只信任宿主传入的有效所有者，不从请求中推断身份。
  if (typeof peer?.signal?.aborted !== 'boolean') return 503
  if (peer.signal.aborted) return 401
  if (peer.principal?.kind !== 'owner') return 403
}

export function rejectRequest(connection: RequestConnection | undefined, req: unknown,
  res: { writeHead(status: number, headers?: Record<string, string>): unknown; end(body?: string): unknown },
  peer?: RequestPeer): boolean {
  let status: number | undefined
  try { status = rejectionStatus(connection, req, peer) } catch { status = 503 }
  if (status === undefined) return false
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify({ status: 'failed', error: {
    code: status === 503 ? 'SERVICE_NOT_READY' : 'REQUEST_REJECTED', stage: 'request-validation', httpStatus: status,
    message: status === 503 ? 'DSH connection service is not ready' : 'DSH rejected the request',
  }, automaticRetry: false }))
  return true
}

export async function copyPackage(source: string, target: string): Promise<void> {
  await mkdir(target, { recursive: true })
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (['node_modules', '.git', 'cache', 'logs'].includes(entry.name)) continue
    const input = join(source, entry.name)
    const output = join(target, entry.name)
    if (entry.isDirectory()) await copyPackage(input, output)
    else if (entry.isFile()) await writeFile(output, await readFile(input))
    else throw new Error(`Unsupported link in Desktop package: ${entry.name}`)
  }
}

/** Public evidence for dependencies already supplied by this exact host. */
export async function writeDesktopHostBundles(home: string, runtime = hostRuntime()?.root): Promise<string | undefined> {
  if (!runtime) return undefined
  const modules = join(runtime, 'node_modules')
  const bundles: Record<string, unknown> = {}
  const hashFiles = async (root: string, prefix = ''): Promise<Record<string, string>> => {
    const result: Record<string, string> = {}
    for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
      if (['node_modules', '.git', 'cache', 'logs'].includes(entry.name)) continue
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) Object.assign(result, await hashFiles(root, relative))
      else if (entry.isFile()) result[relative] = createHash('sha256').update(await readFile(join(root, relative))).digest('hex')
      else throw new Error('Unsupported link in official host Bundle evidence')
    }
    return result
  }
  for (const entry of await readdir(join(modules, '@deepseek-ai'), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const root = join(modules, '@deepseek-ai', entry.name)
    let manifest: Record<string, any>
    try { manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) }
    catch { continue }
    if (!manifest.dsh?.bundle?.patch) continue
    const dependencies: Record<string, string> = {}
    for (const name of Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies })) {
      try {
        const dependency = JSON.parse(await readFile(join(modules, ...name.split('/'), 'package.json'), 'utf8'))
        if (typeof dependency.version === 'string') dependencies[name] = dependency.version
      } catch { /* Core blocks missing required host dependencies explicitly. */ }
    }
    bundles[`@deepseek-ai/${entry.name}`] = { manifest, dependencies, files: await hashFiles(root) }
  }
  const content = JSON.stringify({ schemaVersion: 1, runtime, bundles })
  const digest = createHash('sha256').update(content).digest('hex')
  const destination = join(home, '.dsh-pack', 'runtime-sources', `${digest}-host-bundles.json`)
  await mkdir(dirname(destination), { recursive: true })
  // Contents are public package metadata and hashes, never credentials.
  try { if (await readFile(destination, 'utf8') === content) return destination } catch { /* First snapshot. */ }
  const staging = `${destination}.${randomUUID()}.tmp`
  await writeFile(staging, content, { flag: 'wx' })
  try { await rename(staging, destination) }
  catch (error) { if (await readFile(destination, 'utf8').catch(() => '') !== content) throw error }
  finally { await rm(staging, { force: true }) }
  return destination
}

/** Electron can read ASAR; Python/npm cannot. Materialize only public package files. */
let materializing: Promise<unknown> = Promise.resolve()

export async function materializeDesktopModules(home: string, selectedNames: string[] = []): Promise<string | undefined> {
  const pending = materializing.then(() => materializeDesktopModulesOnce(home, selectedNames))
  materializing = pending.catch(() => undefined)
  return pending
}

async function materializeDesktopModulesOnce(home: string, selectedNames: string[]): Promise<string | undefined> {
  const runtime = hostRuntime()?.root
  if (!runtime) return undefined
  const modules = join(runtime, 'node_modules')
  const version = await readFile(join(modules, '@deepseek-ai', 'dsh', 'package.json'), 'utf8')
  const identity = createHash('sha256').update(runtime).update(version).digest('hex').slice(0, 20)
  const destination = join(home, '.dsh-pack', 'runtime-sources', identity, 'node_modules')
  const names = new Set(selectedNames.filter(name => /^@deepseek-ai\/[A-Za-z0-9._-]+$/.test(name)))
  const profiles = join(home, 'profiles')
  for (const entry of await readdir(profiles, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    try {
      const pkg = JSON.parse(await readFile(join(profiles, entry.name, 'package.json'), 'utf8'))
      for (const name of [...Object.keys(pkg.dependencies ?? {}), ...(pkg.dsh?.profile?.bundles ?? [])]) {
        if (typeof name === 'string' && /^@deepseek-ai\/[A-Za-z0-9._-]+$/.test(name)) names.add(name)
      }
    } catch {
      // Another Profile must not block this operation. Core validates the
      // explicitly requested Profile and reports its own malformed manifest.
      continue
    }
  }
  for (const name of names) {
    const source = join(modules, ...name.split('/'))
    let manifest: string
    try { manifest = await readFile(join(source, 'package.json'), 'utf8') }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    const target = join(destination, ...name.split('/'))
    try {
      if (await readFile(join(target, 'package.json'), 'utf8') === manifest) continue
    } catch { /* First use in this isolated Home. */ }
    const staging = `${target}.staging-${process.pid}`
    await rm(staging, { recursive: true, force: true })
    try {
      await copyPackage(source, staging)
      await mkdir(dirname(target), { recursive: true })
      await rm(target, { recursive: true, force: true })
      // Windows scanners can briefly hold a freshly copied package open.
      // Retry only sharing/permission errors, then surface the actual failure.
      for (let attempt = 0; ; attempt += 1) {
        try { await rename(staging, target); break }
        catch (error) {
          if (attempt >= 4 || !['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
          await new Promise(done => setTimeout(done, 100 * (attempt + 1)))
        }
      }
    } finally { await rm(staging, { recursive: true, force: true }) }
  }
  return destination
}
