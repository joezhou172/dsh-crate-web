import { installOpenCodeGoCompatibility, type HeaderHookContext } from './opencode-go-compat.ts'
import { openProfile, openedProfiles, closeOpenedProfile, closeOpenedProfiles } from './open-profile.ts'
import { desktopControl, desktopControlState } from './desktop-control.ts'
import { CrateSetup, locateDesktopRoot } from './setup.ts'
import { isSafeProfileName } from './profile-name.ts'
import { MAX_BODY_BYTES, UPLOAD_TYPE } from './pack-request.ts'
import { clearInterruptedUploads, readPackUpload } from './pack-upload.ts'
import { sealChoices, selectedPack } from './import-choices.ts'
import { readRuntimeInventory } from '../runtime-inventory.mjs'
/** Host half: a small local HTTP bridge to the installed dsh-crate Core CLI. */

import { createHash, randomUUID } from 'node:crypto'
import { installWindowsRunnerHook, prepareWindowsRunner, windowsTerminalRuntime, type SandboxHook, type WindowsTerminalConfig } from './windows-terminal.ts'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import type { BigIntStats } from 'node:fs'
import { access, copyFile, lstat, mkdir, open, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, platform as osPlatform } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { readHistory, record as appendHistory, type HistoryItem } from './history.ts'
import { copyPackage, desktopRuntimeRoot, hostRuntimeVersion, materializeDesktopModules, rejectRequest, type RequestConnection, type RequestPeer, writeDesktopHostBundles } from './desktop.ts'
import { bundledPnpmPath, hostRuntime } from './host-runtime.ts'
import { prepareVerifyArgs } from './verify.ts'

const API_PATH = '/dsh-crate/api'
const DOWNLOAD_PATH = '/dsh-crate/download'
const SAFE_NAME = /^[A-Za-z0-9._-]+$/
const SAFE_PLUGIN_NAME = /^@?[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)?$/
const SAFE_OPERATION_ID = /^[0-9a-f-]{36}$/i
const CRATE_PACKAGE_NAME = 'dsh-crate-web'
const setups = new Map<string, Promise<CrateSetup>>()
function setupFor(home: string) {
  let pending = setups.get(home)
  if (!pending) {
    const service = new CrateSetup({ home, resolveDesktop: () => locateDesktopRoot(desktopRuntimeRoot()), packageRoot: dirname(dirname(fileURLToPath(import.meta.url))) })
    service.start(); pending = Promise.resolve(service)
    setups.set(home, pending)
  }
  return pending
}

type JsonObject = Record<string, unknown>
type Action = 'export-catalog' | 'registry-versions' | 'profiles' | 'history' | 'inspect' | 'export' | 'export-plan' | 'import' | 'delete-profile' | 'create-profile' | 'switch-profile' | 'switch-status' | 'close-profile' | 'desktop-control' | 'desktop-instances' | 'maintenance-ready' | 'verify'
  | 'setup-status' | 'setup-retry' | 'setup-apply' | 'update-check' | 'prepare-import-versions'

interface CoreRun {
  code: number
  stdout: string
  stderr: string
}

interface CoreCommand {
  command: string
  prefix: string[]
  env?: NodeJS.ProcessEnv
}

/** Minimal structural projection of the Cordis Loader entry tree used by DSH. */
interface LoaderEntryOptions {
  id: string
  name: string
  group?: boolean | null
  disabled?: boolean | null
}

interface LoaderEntry {
  id: string
  options: LoaderEntryOptions
  readonly disabled: boolean
  fiber?: { state: number } | undefined
}

interface RuntimeLoader {
  entries(): Iterable<LoaderEntry>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    loader?: RuntimeLoader
  }
}


function json(res: ServerResponse, status: number, body: JsonObject): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(payload)
}

function failMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// 历史记录是操作完成后的附加信息。写入失败不能覆盖已生效的结果或 Core 的错误原因。
async function record(path: string, item: HistoryItem): Promise<HistoryItem> {
  try {
    return await appendHistory(path, item)
  } catch {
    const message = '历史记录未保存，请检查历史文件和写入权限。 / History not saved. Check the history file and write permissions.'
    console.warn(message)
    return { ...item, status: 'DEGRADED', code: 'HISTORY_WRITE_FAILED', message }
  }
}

function safeProfileName(value: unknown, label: string): string {
  if (!isSafeProfileName(value)) {
    throw new Error(`${label}: invalid environment name. Chinese, letters, numbers and spaces are allowed; paths, reserved system names and trailing dots are not.`)
  }
  return value
}

function downloadDisposition(name: string): string {
  if (SAFE_NAME.test(name)) return 'attachment; filename="' + name + '"'
  // 新旧导出名末尾均有随机编号。只为合法环境生成的归档放行其余字符。
  const match = /^(.+?)(?:-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z)?-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.dshcrate$/su.exec(name)
  if (!match || !isSafeProfileName(match[1])) throw Error('Invalid download name')
  const encoded = encodeURIComponent(name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
  return `attachment; filename="crate-${match[2]}.dshcrate"; filename*=UTF-8''${encoded}`
}

function safePluginName(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SAFE_PLUGIN_NAME.test(value)) {
    throw new Error(`${label} must be a valid package name`)
  }
  return value
}

async function readRequest(req: IncomingMessage): Promise<JsonObject> {
  const tooLarge = '请求超过 64 MiB，请缩小导出范围或使用 Core 命令行。 / Request exceeds 64 MiB. Export fewer items or use the Core CLI.'
  if (Number(req.headers?.['content-length']) > MAX_BODY_BYTES) {
    req.resume()
    throw new Error(tooLarge)
  }
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    length += bytes.length
    if (length > MAX_BODY_BYTES) {
      req.resume()
      throw new Error(tooLarge)
    }
    chunks.push(bytes)
  }
  if (length === 0) return {}
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('request body must be a JSON object')
  }
  return value as JsonObject
}

function decodePack(value: unknown): Buffer {
  if (typeof value !== 'string' || value.length === 0) throw new Error('packBase64 is required')
  const pack = Buffer.from(value, 'base64')
  if (pack.length === 0) throw new Error('packBase64 is empty')
  return pack
}

type TemporaryFiles = Map<string, Pick<BigIntStats, 'dev' | 'ino' | 'birthtimeNs'>>

// 只重新处理本实例已结束的请求。占用解除后同名文件可能已被替换。
async function cleanTemporary(files: TemporaryFiles, deferred: TemporaryFiles) {
  const waits = files === deferred ? [0] : [0, 25, 50, 100, 200]
  await Promise.all([...files].map(async ([path, identity]) => {
    deferred.delete(path)
    for (const wait of waits) {
      if (wait) await delay(wait)
      try {
        const current = await lstat(path, { bigint: true })
        if (!current.isFile() || current.dev !== identity.dev || current.ino !== identity.ino ||
            current.birthtimeNs !== identity.birthtimeNs) return
        await rm(path, { force: true })
        return
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOENT') return
        if (code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES') break
      }
    }
    deferred.set(path, identity)
    console.warn('DSH Crate 临时文件仍被占用或无法移除，将在下次读取环境列表时重试。')
  }))
}

async function ensureWorkspace(home: string, deferred: TemporaryFiles) {
  const root = join(home, '.dsh-pack')
  const exports = join(root, 'exports')
  const work = join(root, 'ui-work')
  const history = join(root, 'ui-history.json')
  await mkdir(exports, { recursive: true })
  await mkdir(work, { recursive: true })
  // 仅登记本次请求独占创建的文件。并发请求即使创建失败，也不能清除他人的占用标记。
  const owned: TemporaryFiles = new Map()
  async function createTemporary(path: string) {
    const file = await open(path, 'wx', 0o600)
    try {
      const { dev, ino, birthtimeNs } = await file.stat({ bigint: true })
      owned.set(path, { dev, ino, birthtimeNs })
    } catch (error) {
      await file.close()
      await rm(path, { force: true })
      throw error
    }
    return file
  }
  async function temporary(path: string, data: string | Buffer) {
    const file = await createTemporary(path)
    try { await file.writeFile(data) } finally { await file.close() }
    return path
  }
  async function cleanup() {
    await cleanTemporary(owned, deferred)
  }
  const removeAfterCommit = (path: string, info: BigIntStats) => { owned.set(path, info) }
  return { root, exports, work, history, createTemporary, temporary, cleanup, removeAfterCommit,
    retryCleanup: () => cleanTemporary(deferred, deferred) }
}

async function bundledCorePath(): Promise<string | undefined> {
  const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)))
  const core = join(packageRoot, 'core')
  try {
    await access(join(core, 'dsh_pack', '__main__.py'))
    return core
  } catch {
    return undefined
  }
}

async function bundledRuntimeCommand(): Promise<CoreCommand | undefined> {
  const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)))
  const command = join(packageRoot, 'runtime', 'python', 'python.exe')
  try {
    await access(command)
    return { command, prefix: ['-B', '-m', 'dsh_pack'] }
  } catch {
    return undefined
  }
}

function configuredCoreCommand(): CoreCommand | undefined {
  if (!process.env.DSH_PACK_CLI) return undefined
  let prefix: string[] = []
  if (process.env.DSH_PACK_CLI_PREFIX) {
    const parsed: unknown = JSON.parse(process.env.DSH_PACK_CLI_PREFIX)
    if (!Array.isArray(parsed) || parsed.some(item => typeof item !== 'string')) throw new Error('DSH_PACK_CLI_PREFIX must be a JSON string array')
    prefix = parsed
  }
  return { command: process.env.DSH_PACK_CLI, prefix }
}

function isCommandNotFound(error: unknown): boolean {
  return isObject(error) && error.code === 'ENOENT'
    && typeof error.syscall === 'string' && error.syscall.startsWith('spawn ')
}

/** Match official dsh-home-paths: env override, then ~/.dsh; never Profile cwd. */
function resolveHome(): string {
  const configured = process.env.DSH_HOME
  const value = configured?.trim() ? configured : join(homedir(), '.dsh')
  return resolve(value === '~' ? homedir()
    : value.startsWith('~/') || value.startsWith('~\\') ? join(homedir(), value.slice(2)) : value)
}

async function spawnCore(home: string, command: CoreCommand, args: string[], prepareOnly = false): Promise<CoreRun> {
  const selectedNames = args.flatMap((arg, index) =>
    (arg === '--embed' || arg === '--reference-only') && typeof args[index + 1] === 'string' ? [args[index + 1]!] : [])
  const hostBundlesFile = await writeDesktopHostBundles(home)
  const policyIndex = args.indexOf('--compatibility-policy')
  const compatible = policyIndex >= 0 && args[policyIndex + 1] === 'compatible'
  if ((args.includes('--adapt-host') || compatible) && hostBundlesFile) {
    const evidence = JSON.parse(await readFile(hostBundlesFile, 'utf8'))
    selectedNames.push(...Object.keys(evidence.bundles ?? {}))
  }
  const runtimeModules = await materializeDesktopModules(home, selectedNames)
  const desktopRoot = hostRuntime()?.root
  let pnpmCommand: string | undefined
  let patchAdapterCommand: string | undefined
  if (desktopRoot) {
    const entry = bundledPnpmPath(desktopRoot)
    await access(entry)
    pnpmCommand = JSON.stringify([process.execPath, '--expose-internals', entry])
    const helper = join(dirname(dirname(fileURLToPath(import.meta.url))), 'desktop-patch-helper.mjs')
    await access(helper)
    patchAdapterCommand = JSON.stringify([process.execPath, '--expose-internals', helper, desktopRoot])
  }
  const env = {
        ...process.env,
        ...command.env,
        DSH_HOME: home,
        DSH_PACK_ACTIVE_PROFILE: String(currentRuntime(home).currentProfile ?? ''),
        DSH_PACK_CORE_MODE: '1',
        PYTHONDONTWRITEBYTECODE: '1',
        ...(runtimeModules ? { DSH_PACK_RUNTIME_MODULES: runtimeModules } : {}),
        ...(pnpmCommand ? { DSH_PACK_PNPM_COMMAND: pnpmCommand } : {}),
        ...(hostBundlesFile ? { DSH_PACK_HOST_BUNDLES_FILE: hostBundlesFile } : {}),
        ...(patchAdapterCommand ? { DSH_PACK_PATCH_ADAPTER_COMMAND: patchAdapterCommand } : {}),
        ...(desktopRoot ? { DSH_PACK_CONFIG_MERGE_COMMAND: JSON.stringify([process.execPath, '--expose-internals', join(dirname(dirname(fileURLToPath(import.meta.url))), 'merge-config.mjs'), desktopRoot]) } : {}),
      }
  if (prepareOnly) return { code: 0, stdout: JSON.stringify({ command, args, env: Object.fromEntries(Object.entries(env).filter(([key]) => key.startsWith("DSH_PACK_") || key === "PYTHONPATH")) }), stderr: "" }
  return await new Promise((resolveRun, reject) => {
    const child = spawn(command.command, [...command.prefix, ...args], { cwd: home, env, shell: false, windowsHide: true })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    child.stdout.on('data', chunk => stdout.push(Buffer.from(chunk)))
    child.stderr.on('data', chunk => stderr.push(Buffer.from(chunk)))
    child.once('error', reject)
    child.once('close', code => resolveRun({
      code: code ?? 1,
      stdout: Buffer.concat(stdout).toString('utf8'),
      stderr: Buffer.concat(stderr).toString('utf8'),
    }))
  })
}

async function runCore(home: string, args: string[]): Promise<CoreRun> {
  const configured = configuredCoreCommand()
  if (configured) return spawnCore(home, configured, args)

  const candidates: CoreCommand[] = []
  const bundledRuntime = await bundledRuntimeCommand()
  if (bundledRuntime) candidates.push(bundledRuntime)
  candidates.push({ command: 'dsh-crate', prefix: [] })
  const bundled = await bundledCorePath()
  if (bundled) {
    const pythonPath = [bundled, process.env.PYTHONPATH].filter(Boolean).join(process.platform === 'win32' ? ';' : ':')
    candidates.push(
      { command: 'python', prefix: ['-B', '-m', 'dsh_pack'], env: { PYTHONPATH: pythonPath } },
      { command: 'python3', prefix: ['-B', '-m', 'dsh_pack'], env: { PYTHONPATH: pythonPath } },
      { command: 'py', prefix: ['-3', '-B', '-m', 'dsh_pack'], env: { PYTHONPATH: pythonPath } },
    )
  }

  let lastError: unknown
  for (const candidate of candidates) {
    try {
      return await spawnCore(home, candidate, args)
    } catch (error) {
      lastError = error
      if (!isCommandNotFound(error)) throw error
    }
  }
  throw new Error(`DSH Crate Core is unavailable: ${failMessage(lastError)}. Install dsh-crate or keep the bundled Core runner in the plugin package.`)
}

function parseCore(stdout: string): unknown {
  const value: unknown = JSON.parse(stdout)
  return value
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function coreDiagnostic(result: unknown, fallback: string): JsonObject {
  if (isObject(result) && isObject(result.error)) return result.error
  return { message: fallback }
}

function runtimeCoreArgs(): string[] {
  const args = [
    '--node-version', process.version.replace(/^v/, ''),
    '--os-name', osPlatform() === 'win32' ? 'windows' : osPlatform(),
  ]
  // Desktop exposes its exact installation manifest; CLI deployments may
  // supply a version explicitly. Node's version is never a DSH version.
  const version = hostRuntimeVersion() ?? process.env.DSH_VERSION
  if (version) args.push('--dsh-version', version)
  return args
}

function argumentValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag)
  return index >= 0 && typeof args[index + 1] === 'string' ? args[index + 1] : undefined
}

function replaceArgument(args: string[], flag: string, value: string): string[] {
  const next = [...args]
  const index = next.indexOf(flag)
  if (index >= 0 && index + 1 < next.length) next[index + 1] = value
  else next.push(flag, value)
  return next
}

function currentRuntime(home: string): JsonObject {
  const args = process.argv.slice(2)
  const host = hostRuntime()
  const desktop = host?.kind === 'desktop'
  // 桌面附带的 CLI 也接受 dsh web 和 --profile=web。
  const cliProfile = host?.kind === 'cli'
    ? args.find(arg => arg.startsWith('--profile='))?.slice('--profile='.length) ?? (args[0]?.startsWith('-') ? undefined : args[0])
    : undefined
  const portValue = argumentValue(args, '--port') ?? process.env.DSH_PACK_PORT
  const port = portValue !== undefined && /^\d+$/.test(portValue) ? Number(portValue) : undefined
  return {
    ...desktopControlState(home),
    currentProfile: argumentValue(args, '--profile') ?? cliProfile ?? process.env.DSH_PACK_ACTIVE_PROFILE ?? process.env.DSH_PROFILE ?? (desktop ? 'desktop' : null),
    pid: process.pid,
    dshHome: home,
    port: port ?? null,
    openedProfiles: openedProfiles(home),
    openConfigured: !!host,
    restartConfigured: !host && typeof process.argv[1] === 'string' && port !== undefined,
    launcher: desktop ? 'official-desktop' : 'cli',
  }
}

function operationDiagnostic(code: string, stage: string, item: string, message: string, impact: string, suggestedNextStep: string): JsonObject {
  return {
    code,
    stage,
    severity: 'BLOCKER',
    item,
    expected: 'the requested Profile operation completes safely',
    observed: message,
    evidence: { code, stage, item },
    impact,
    canContinue: false,
    suggestedNextStep,
    suggestedChecks: [
      'confirm the exact Profile name and operation evidence above',
      'verify the target DSH_HOME and Profile path are correct',
      'retry after correcting the reported item',
    ],
    message,
  }
}

type Workspace = Awaited<ReturnType<typeof ensureWorkspace>> & { uploaded?: string }

async function readBody(req: IncomingMessage, workspace: Workspace) {
  const type = req.headers?.['content-type']?.split(';', 1)[0]?.trim().toLowerCase()
  if (type !== UPLOAD_TYPE) return readRequest(req)
  // 路径只来自当前请求的工作区，不能由请求正文指定或跨请求复用。
  const path = join(workspace.work, 'upload-' + process.pid + '-' + randomUUID() + '.dshcrate')
  const fields = await readPackUpload(req, () => workspace.createTemporary(path))
  workspace.uploaded = path
  return fields
}

function savePack(workspace: Workspace, action: string, value: unknown) {
  return workspace.uploaded ?? workspace.temporary(join(workspace.work, `${action}-${randomUUID()}.dshcrate`), decodePack(value))
}

async function clearExpiredPlans(work: string) {
  for (const entry of await readdir(work, { withFileTypes: true })) {
    if (!entry.isFile()) continue
    const match = /^(export-plan|import-choice)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.(json|json\.used|dshcrate)$/.exec(entry.name)
    if (!match || (match[1] === 'import-choice' && match[2] === 'json.used')) continue
    const file = join(work, entry.name)
    const info = await lstat(file).catch(() => undefined)
    const minutes = match[1] === 'export-plan' ? 20 : 24 * 60 + 5
    if (info?.isFile() && Date.now() - info.mtimeMs > minutes * 60000) {
      await rm(file, { force: true }).catch(() => console.warn('DSH Crate 暂时无法清理过期的预览文件。'))
    }
  }
}

async function readInstalledBundle(packagePath: string, location: string): Promise<JsonObject | undefined> {
  try {
    const packageJson: unknown = JSON.parse(await readFile(join(packagePath, 'package.json'), 'utf8'))
    if (!isObject(packageJson)) return undefined
    const dsh = packageJson.dsh
    const bundle = dsh !== null && typeof dsh === 'object' && !Array.isArray(dsh)
      ? (dsh as JsonObject).bundle
      : undefined
    if (bundle === null || typeof bundle !== 'object' || Array.isArray(bundle)) return undefined
    const patch = (bundle as JsonObject).patch
    const validPatch = typeof patch === 'string' ? patch.trim() !== ''
      : Array.isArray(patch) && patch.length > 0 && patch.every(value => typeof value === 'string' && value.trim() !== '')
    if (typeof packageJson.name !== 'string' || typeof packageJson.version !== 'string' || !validPatch) return undefined
    return { name: packageJson.name, version: packageJson.version, patch, location }
  } catch {
    return undefined
  }
}

async function listInstalledBundles(profileModules: string, anchorModules: string): Promise<JsonObject[]> {
  const bundles = new Map<string, JsonObject>()
  const addBundle = (bundle: JsonObject | undefined) => {
    if (bundle === undefined || typeof bundle.name !== 'string' || bundles.has(bundle.name)) return
    bundles.set(bundle.name, bundle)
  }
  const scanRoot = async (root: string, location: string): Promise<void> => {
    let entries
    try {
      entries = await readdir(root, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const candidate = join(root, entry.name)
      const direct = await readInstalledBundle(candidate, location)
      if (direct !== undefined) {
        addBundle(direct)
        continue
      }
      if (!entry.name.startsWith('@')) continue
      let scopedEntries
      try {
        scopedEntries = await readdir(candidate, { withFileTypes: true })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      for (const scopedEntry of scopedEntries) {
        if (scopedEntry.name.startsWith('.')) continue
        addBundle(await readInstalledBundle(join(candidate, scopedEntry.name), location))
      }
    }
  }
  const runtime = hostRuntime()?.root
  if (runtime) await scanRoot(join(runtime, 'node_modules'), 'installation-anchor')
  await scanRoot(profileModules, 'profile')
  await scanRoot(anchorModules, 'installation-anchor')
  return [...bundles.values()].sort((left, right) => String(left.name).localeCompare(String(right.name)))
}

/**
 * Packages published by the DSH project are treated as official built-ins.
 * This is the single source of truth for the official/user split used by the
 * plugin inventory UI: a runtime loader row is official only when the package
 * itself is an official bundle. Loader row ids are deliberately NOT used,
 * because a user plugin may register a row id that collides with an official
 * built-in (for example a custom sidebar) and must stay in the user group.
 */
function isOfficialPackage(name: string): boolean {
  return name.startsWith('@deepseek-ai/')
}

/** Collect loader row ids registered via top-level ``insert`` blocks. */
function insertedLoaderIds(patchText: string): string[] {
  const ids: string[] = []
  let inInsert = false
  let insertIndent: number | undefined
  for (const raw of patchText.split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '')
    const stripped = line.trim()
    if (!stripped || stripped.startsWith('#')) continue
    const indent = line.length - line.trimStart().length
    if (indent === 0 && stripped.startsWith('- ')) {
      const key = stripped.slice(2).trim()
      inInsert = key === 'insert:'
      insertIndent = undefined
      continue
    }
    if (!inInsert) continue
    if (!stripped.startsWith('- ')) continue
    if (insertIndent === undefined) insertIndent = indent
    if (indent !== insertIndent) continue
    const row = stripped.slice(2).trim()
    if (row.startsWith('id:')) {
      const value = row.slice(3).trim().replace(/^["']|["']$/g, '')
      if (value) ids.push(value)
    }
  }
  return ids
}

/** Loader row ids registered by one installed Bundle patch. */
async function installedBundlePatchIds(home: string, profileName: string, bundleName: string, patch: string | string[]): Promise<Set<string>> {
  const ids = new Set<string>()
  const segments = bundleName.split('/')
  const runtime = hostRuntime()?.root
  const candidates = [
    ...(runtime ? [join(runtime, 'node_modules', ...segments)] : []),
    join(home, 'profiles', profileName, 'node_modules', ...segments),
    join(home, 'profiles', 'node_modules', ...segments),
  ]
  for (const candidate of candidates) {
    try {
      for (const file of Array.isArray(patch) ? patch : [patch]) {
        const patchText = await readFile(join(candidate, file), 'utf8')
        for (const id of insertedLoaderIds(patchText)) ids.add(id)
      }
      break
    } catch {
      // Try the next resolution root; a missing patch leaves an empty set.
    }
  }
  return ids
}


async function listProfiles(home: string): Promise<JsonObject[]> {
  const root = join(home, 'profiles')
  try {
    const entries = await readdir(root, { withFileTypes: true })
    const profiles: JsonObject[] = []
    for (const entry of entries) {
      if (!entry.isDirectory() || !isSafeProfileName(entry.name)) continue
      try {
        const packageJson: unknown = JSON.parse(await readFile(join(root, entry.name, 'package.json'), 'utf8'))
        if (packageJson === null || typeof packageJson !== 'object' || Array.isArray(packageJson)) continue
        const manifest = packageJson as JsonObject
        const dsh = manifest.dsh
        const profile = dsh !== null && typeof dsh === 'object' && !Array.isArray(dsh)
          ? (dsh as JsonObject).profile
          : undefined
        const bundles = profile !== null && typeof profile === 'object' && !Array.isArray(profile)
          ? (profile as JsonObject).bundles
          : []
        const dependencies = manifest.dependencies
        const dependencyNames = dependencies !== null && typeof dependencies === 'object' && !Array.isArray(dependencies)
          ? Object.keys(dependencies as JsonObject)
          : []
        // Only Bundles declared in dsh.profile.bundles are composed at boot. A
        // plain dependency is installed but not mounted: it may even insert a
        // loader row that duplicates an official built-in and must not be
        // exported as an active Bundle.
        const composedBundles = Array.isArray(bundles) ? bundles.filter((name): name is string => typeof name === 'string') : []
        const activePlugins = new Set(composedBundles)
        const installedBundles = (await listInstalledBundles(
          join(root, entry.name, 'node_modules'),
          join(root, 'node_modules'),
        ))
          .map((bundle): JsonObject & { active: boolean; official: boolean } => ({
            ...bundle,
            active: activePlugins.has(String(bundle.name)),
            official: isOfficialPackage(String(bundle.name)),
          }))
          // A Profile's plugin list is its declared Bundles plus any
          // dependency that is itself an installed Bundle package. Packages
          // hoisted into the shared installation anchor by the DSH runtime
          // (for example official DSH UI modules and their transitive
          // bundles) are not Profile plugins and must not be listed.
          .filter(bundle => bundle.active === true || dependencyNames.includes(String(bundle.name)))
        const activeRowIds = new Set<string>()
        const installedRowIds = new Map<string, Set<string>>()
        for (const bundle of installedBundles) {
          if (typeof bundle.patch !== 'string' && !Array.isArray(bundle.patch)) continue
          const rowIds = await installedBundlePatchIds(home, entry.name, String(bundle.name), bundle.patch as string | string[])
          installedRowIds.set(String(bundle.name), rowIds)
          if (bundle.active === true) for (const id of rowIds) activeRowIds.add(id)
        }
        const conflicts = new Map<string, boolean>()
        for (const bundle of installedBundles) {
          if (bundle.active === true) continue
          const rowIds = installedRowIds.get(String(bundle.name)) ?? new Set<string>()
          for (const id of rowIds) {
            if (activeRowIds.has(id)) {
              conflicts.set(String(bundle.name), true)
              break
            }
          }
        }
        const composedInstalledBundles = installedBundles.map(bundle => ({
          ...bundle,
          conflict: conflicts.get(String(bundle.name)) === true,
        }))
        profiles.push({ name: entry.name, plugins: [...activePlugins], installedBundles: composedInstalledBundles })
      } catch {
        // A half-created/non-Profile directory is not a selectable Profile.
      }
    }
    return profiles.sort((a, b) => String(a.name).localeCompare(String(b.name)))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

const PROFILE_PATCH_TEMPLATE = `# Your patch layer for this dsh profile, applied after every bundle layer:
# a top-level YAML array of loader patch entries (id-targeted config
# overrides, disables, and insert lists; \`!!js\` expressions allowed).
[]
`

const PROFILE_PNPM_WORKSPACE = `packages:
  - .

nodeLinker: hoisted
autoInstallPeers: false
`

/** Official bundles every newly created Profile composes by default. */
const DEFAULT_CREATE_BUNDLES = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', CRATE_PACKAGE_NAME]

async function readInstalledVersion(packageRoot: string): Promise<string | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'))
    if (isObject(value) && typeof value.version === 'string' && value.version !== '') return value.version
    return undefined
  } catch {
    return undefined
  }
}

async function createProfile(home: string, body: JsonObject, workspace: { root: string; exports: string; work: string; history: string }): Promise<JsonObject> {
  const profileName = safeProfileName(body.profileName, 'profileName')
  if (profileName === '.' || profileName === '..' || profileName === 'node_modules') {
    const error = operationDiagnostic('PROFILE_NAME_RESERVED', 'planning', profileName, `Profile name is reserved: ${profileName}`, 'The requested Profile was not created.', 'Choose another Profile name and retry.')
    return { status: 'failed', command: 'create-profile', exitCode: 2, error }
  }
  const profilesRoot = join(home, 'profiles')
  const profileDir = join(profilesRoot, profileName)
  const profileRelative = relative(profilesRoot, resolve(profileDir))
  if (!profileRelative || profileRelative.startsWith('..') || profileRelative.includes('\\')) throw new Error('profileName escaped DSH_HOME')
  try {
    await lstat(profileDir)
    const error = operationDiagnostic('PROFILE_EXISTS', 'planning', profileName, `Profile already exists: ${profileName}`, 'No Profile was created or modified.', 'Choose a different Profile name, or delete the existing Profile first.')
    return { status: 'failed', command: 'create-profile', exitCode: 2, error }
  } catch (error) {
    // 新建时 lstat 应报告目标不存在，其他错误仍然阻止写入。
    if (!isObject(error) || error.code !== 'ENOENT') throw error
  }

  const runtime = hostRuntime()?.root
  if (!runtime && !process.env.DSH_PACK_PNPM_COMMAND) {
    const error = operationDiagnostic('PACKAGE_MANAGER_REQUIRED', 'planning', profileName,
      'A trusted pnpm command is required to create a managed Profile.',
      'The requested Profile was not created.', 'Use the official Desktop runtime or configure DSH_PACK_PNPM_COMMAND explicitly.')
    return { status: 'failed', command: 'create-profile', exitCode: 2, error }
  }

  const officialModules = join(runtime ?? profilesRoot, 'node_modules')
  const officialBase = await readInstalledVersion(join(officialModules, '@deepseek-ai', 'dsh-base'))
  const officialWeb = await readInstalledVersion(join(officialModules, '@deepseek-ai', 'dsh-web-app'))
  if (officialBase === undefined || officialWeb === undefined) {
    const missing = officialBase === undefined ? '@deepseek-ai/dsh-base' : '@deepseek-ai/dsh-web-app'
    const error = operationDiagnostic('OFFICIAL_BUNDLE_MISSING', 'planning', profileName, `cannot resolve official bundle version: ${missing}`, 'The requested Profile was not created.', `Install the official DSH bundles into this DSH_HOME first (${profilesRoot}/node_modules), then retry.`)
    return { status: 'failed', command: 'create-profile', exitCode: 2, error }
  }
  const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)))
  const sourceManifest = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8')) as JsonObject
  const crateVersion = typeof sourceManifest.version === 'string' ? sourceManifest.version : undefined
  if (crateVersion === undefined) {
    const error = operationDiagnostic('CRATE_VERSION_MISSING', 'planning', profileName, 'DSH Crate package version is missing', 'The requested Profile was not created.', 'Repair the DSH Crate installation and retry.')
    return { status: 'failed', command: 'create-profile', exitCode: 2, error }
  }

  const manifest = {
    name: `dsh-profile-${profileName}`,
    private: true,
    dependencies: {
      '@deepseek-ai/dsh-base': officialBase,
      '@deepseek-ai/dsh-web-app': officialWeb,
      [CRATE_PACKAGE_NAME]: crateVersion,
    },
    dsh: { profile: { bundles: [...DEFAULT_CREATE_BUNDLES] } },
  }
  // Export a private, empty seed Home. Only Import creates the visible target,
  // using the same manager-owned installation and atomic commit as restoration.
  const seedRoot = join(workspace.work, `create-${randomUUID()}`)
  await mkdir(seedRoot)
  try {
    const seedProfile = join(seedRoot, 'profiles', profileName)
    await mkdir(seedProfile, { recursive: true })
    await writeFile(join(seedProfile, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    await writeFile(join(seedProfile, 'cordis.yml'), '[]\n', 'utf8')
    await writeFile(join(seedProfile, 'cordis.patch.yml'), PROFILE_PATCH_TEMPLATE, 'utf8')
    await writeFile(join(seedProfile, 'pnpm-workspace.yaml'), PROFILE_PNPM_WORKSPACE, 'utf8')
    await copyPackage(packageRoot, join(seedProfile, 'node_modules', ...CRATE_PACKAGE_NAME.split('/')))
    const pack = join(seedRoot, 'new-profile.dshcrate')
    const exported = await runCore(home, ['export', '--profile', seedProfile, '--output', pack,
      '--preset', 'freeze', ...DEFAULT_CREATE_BUNDLES.flatMap(name => ['--embed', name]), '--json', ...runtimeCoreArgs()])
    const exportResult = parseCore(exported.stdout)
    if (exported.code !== 0) {
      return { status: 'failed', command: 'create-profile', exitCode: exported.code,
        stage: 'export', error: coreDiagnostic(exportResult, 'Could not prepare the empty Profile seed.') }
    }
    const imported = await runCore(home, ['import', pack, '--dsh-home', home, '--target-profile', profileName,
      '--offline', '--json', ...runtimeCoreArgs()])
    const importResult = parseCore(imported.stdout)
    if (imported.code !== 0 || !isObject(importResult) || importResult.status !== 'prepared') {
      return { status: 'failed', command: 'create-profile', exitCode: imported.code || 2,
        stage: 'import', error: coreDiagnostic(importResult, 'The new managed Profile could not be prepared.') }
    }
  } finally {
    // Only remove this operation's exclusively-created seed, never the target.
    try {
      const actual = await realpath(seedRoot)
      const base = await realpath(workspace.work)
      const leaf = relative(base, actual)
      const homeRelative = relative(await realpath(home), actual)
      if (!leaf || isAbsolute(leaf) || leaf.startsWith('..') || isAbsolute(homeRelative) || homeRelative.startsWith('..') || (await lstat(seedRoot)).isSymbolicLink()) throw new Error('Unsafe Profile seed cleanup path')
      await rm(seedRoot, { recursive: true, force: true })
    } catch {
      await record(workspace.history, { time: new Date().toISOString(), action: 'create-profile-cleanup',
        status: 'FAIL', profile: profileName, message: 'Temporary seed cleanup failed; committed targets were not removed.', seedRoot })
    }
  }
  const item = await record(workspace.history, { time: new Date().toISOString(), action: 'create-profile', status: 'PASS', profile: profileName })
  const row = (await listProfiles(home)).find(candidate => candidate.name === profileName)
  return { status: 'ok', command: 'create-profile', exitCode: 0, profile: row ?? { name: profileName, plugins: DEFAULT_CREATE_BUNDLES, installedBundles: [] }, history: item }
}

async function handleApi(home: string, body: JsonObject, workspace: Workspace, runtimePlugins: object[] = [], runtimeInventoryComplete = false): Promise<JsonObject> {
  const action = body.action as Action
  if (body.action === 'setup-status' || body.action === 'setup-retry' || body.action === 'setup-apply' || body.action === 'update-check') {
    const service = await setupFor(home)
    if (body.action === 'setup-retry') await service.prepare()
    if (body.action === 'update-check') await service.checkUpdates(true)
    if (body.action === 'setup-apply') return { status: 'ok', result: await service.schedule(body.confirmRestart === true) }
    return { status: 'ok', result: await service.status() }
  }
  if (action === 'profiles') {
    await workspace.retryCleanup()
    await clearInterruptedUploads(workspace.work).catch(() => console.warn('DSH Crate 无法检查中断的上传文件。'))
    const runtime = currentRuntime(home)
    const isOfficialRow = (row: object): boolean =>
      'name' in row && typeof row.name === 'string' && isOfficialPackage(row.name)
    const classifiedPlugins = runtimePlugins.map(row => ({ ...row, official: isOfficialRow(row) }))
    return { status: 'ok', profiles: await listProfiles(home), runtimePlugins: classifiedPlugins, runtimeInventoryComplete, runtime, exportRequestVersion: 2, streamUploadVersion: 1 }
  }
  if (action === 'create-profile') return createProfile(home, body, workspace)
  if (action === 'history') {
    try { return { status: 'ok', history: await readHistory(workspace.history) } }
    catch { throw Error('无法读取操作历史，请检查历史文件。 / Unable to read history. Check the history file.') }
  }

  if (action === 'prepare-import-versions') {
    if (!Array.isArray(body.choices) || body.choices.length < 1 || body.choices.length > 50) throw Error('Select 1–50 plugins')
    await clearExpiredPlans(workspace.work)
    const source = await savePack(workspace, 'choice-source', body.packBase64)
    const id = randomUUID(), prefix = join(workspace.work, `import-choice-${id}`)
    const choicesFile = prefix + '.choices.json', prepared = prefix + '.dshcrate'
    await workspace.temporary(choicesFile, JSON.stringify(body.choices))
    const profile = join(home, 'profiles', safeProfileName(currentRuntime(home).currentProfile || body.profileName, 'profileName'))
    const run = await runCore(home, ['choose-import-versions', source, '--profile', profile, '--choices-json', choicesFile, '--output', prepared, '--json'])
    const result = parseCore(run.stdout)
    if (run.code !== 0) return { status: 'failed', result, error: coreDiagnostic(result, 'Could not prepare selected versions') }
    await sealChoices(workspace.work, id, source, prepared, body)
    return { status: 'ok', result, replacementId: id }
  }

  if (action === 'inspect') {
    const pack = await selectedPack(workspace.work, await savePack(workspace, 'inspect', body.packBase64), body)
    const adaptationArgs = ['--compatibility-policy', body.compatibilityPolicy === 'strict' ? 'strict' : 'compatible', ...(body.adaptHost === true ? ['--adapt-host'] : [])]
    const run = await runCore(home, ['inspect', pack, '--json', '--allow-network-reference-install', ...adaptationArgs, ...runtimeCoreArgs()])
    try {
      const result = parseCore(run.stdout)
      let targetProfile: string | undefined
      let requestedProfileName: string | undefined
      let planFailure: JsonObject | undefined
      const maintenancePreview = body.choiceMode !== 'new' && body.targetProfile === currentRuntime(home).currentProfile && process.env.DSH_CRATE_DESKTOP_MAINTENANCE === '1'
      try {
        if (!maintenancePreview) {
        const planArgs = ['import', pack, '--dsh-home', home, '--plan-only', '--json', ...adaptationArgs, ...runtimeCoreArgs()]
        if (body.choiceMode === 'add' || body.choiceMode === 'update') planArgs.push('--incremental', body.choiceMode)
        if (typeof body.targetProfile === 'string') planArgs.push('--target-profile', safeProfileName(body.targetProfile, 'targetProfile'))
        if (body.overwrite === true || body.choiceMode === 'overwrite') planArgs.push('--overwrite')
        const planRun = await runCore(home, planArgs)
        if (planRun.code === 0) {
          const planned = parseCore(planRun.stdout)
          if (isObject(planned) && isObject(planned.plan)) {
            if (typeof planned.plan.profileName === 'string') targetProfile = planned.plan.profileName
            if (typeof planned.plan.requestedProfileName === 'string') requestedProfileName = planned.plan.requestedProfileName
          }
        } else {
          const diagnostic = coreDiagnostic(parseCore(planRun.stdout), planRun.stderr || 'Import planning failed')
          // The new-Profile dialog chooses a name after Inspect. An occupied
          // default name is therefore deferred to that explicit choice; Home
          // data collisions and all other planning failures remain blockers.
          if (!(diagnostic.code === 'PROFILE_EXISTS' && body.targetProfile === undefined && body.overwrite !== true)) planFailure = diagnostic
        }
        }
      } catch (error) {
        planFailure = coreDiagnostic(undefined, failMessage(error))
      }
      const enriched = isObject(result)
        ? { ...result, ...(targetProfile ? { targetProfile } : {}), ...(requestedProfileName ? { requestedProfileName } : {}),
            ...(planFailure ? { canContinue: false, error: planFailure } : {}) }
        : result
      return { status: 'ok', command: action, exitCode: run.code, result: enriched }
    } catch {
      return { status: 'failed', command: action, exitCode: run.code, error: coreDiagnostic(undefined, run.stderr || run.stdout || 'dsh-crate inspect failed') }
    }
  }

  if (action === 'export-catalog' || action === 'registry-versions') {
    const profile = join(home, 'profiles', safeProfileName(body.profileName, 'profileName'))
    const args = ['export-catalog', '--profile', profile, '--json']
    if (action === 'registry-versions') args.push('--package', safePluginName(body.packageName, 'packageName'))
    if (action === 'registry-versions' && body.details === true) args.push('--details')
    if (action === 'registry-versions' && typeof body.version === 'string') args.push('--version', body.version)
    const run = await runCore(home, args)
    const result = parseCore(run.stdout)
    return { status: run.code === 0 ? 'ok' : 'failed', result,
      ...(run.code ? { error: coreDiagnostic(result, 'Registry or inventory request failed') } : {}) }
  }

  if (action === 'export' || action === 'export-plan') {
    const profileName = safeProfileName(body.profileName, 'profileName')
    const profile = join(home, 'profiles', profileName)
    const profileRelative = relative(join(home, 'profiles'), resolve(profile))
    if (!profileRelative || profileRelative.startsWith('..') || profileRelative.includes('\\')) throw new Error('profileName escaped DSH_HOME')
    await clearExpiredPlans(workspace.work)
    const versioned = body.requestVersion === 2
    if (body.requestVersion !== undefined && !versioned) throw new Error('Unsupported export request version')
    if (!versioned && (body.plugins !== undefined || body.compression !== undefined)) throw new Error('Export selections require requestVersion 2')
    if (body.keepWorkspacePaths !== undefined && (!versioned || typeof body.keepWorkspacePaths !== 'boolean')) throw new Error('Invalid workspace path selection')
    // 明确绑定路径选择。更新前冻结的归档可能含有绝对路径，必须重新预览。
    const draft: JsonObject = { ...body, keepWorkspacePaths: body.keepWorkspacePaths === true }
    delete draft.action; delete draft.planId; delete draft.confirmReferences
    const fingerprint = createHash('sha256').update(JSON.stringify(draft)).digest('hex')
    if (versioned && action === 'export') {
      if (typeof body.planId !== 'string' || !SAFE_OPERATION_ID.test(body.planId)) throw new Error('Preview this selection before exporting')
      const planPath = join(workspace.work, 'export-plan-' + body.planId + '.json')
      // Windows 上并发 rename 不能保证只有一次成功。先独占，再读取预览，直到提交完成。
      try {
        await workspace.temporary(planPath + '.used', '')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw Error('导出预览正在使用。 / Export preview is already in use.')
        throw error
      }
      const saved = JSON.parse(await readFile(planPath, 'utf8').catch(error => {
        if (error.code === 'ENOENT') throw Error('预览已使用或过期，请重新预览。 / Export preview already used or expired; preview again.')
        throw error
      }))
      if (saved.fingerprint !== fingerprint || Date.now() > saved.expires) throw new Error('Export preview expired or selection changed; preview again')
      if (saved.references > 0 && body.confirmReferences !== true) throw new Error('Reference export confirmation is required')
      const frozen = join(workspace.work, 'export-plan-' + body.planId + '.dshcrate')
      const original = await lstat(frozen, { bigint: true })
      if (!original.isFile()) throw Error('Invalid frozen export')
      const bytes = await readFile(frozen)
      if (createHash('sha256').update(bytes).digest('hex') !== saved.sha256) throw new Error('Frozen export integrity mismatch')
      const outputName = profileName + '-' + randomUUID() + '.dshcrate'
      try {
        await copyFile(frozen, join(workspace.exports, outputName))
        await rm(planPath)
      } catch (error) {
        await rm(join(workspace.exports, outputName), { force: true })
        throw error
      }
      workspace.removeAfterCommit(frozen, original)
      const item = await record(workspace.history, { time: new Date().toISOString(), action, status: 'PASS', profile: profileName, pack: outputName })
      return { status: 'ok', command: action, result: { ...saved.result, status: 'exported' }, downloadName: outputName, history: item }
    }
    const planId = versioned ? randomUUID() : undefined
    const outputName = `${profileName}-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}.dshcrate`
    const args = ['export', '--profile', profile, '--output', (planId ? join(workspace.work, 'export-plan-' + planId + '.dshcrate') : join(workspace.exports, outputName)), '--json', ...runtimeCoreArgs()]
    if (action === 'export-plan') args.push('--plan-only')
    // 旧版外置 Core 不识别新开关时，应停止导出，避免静默带出路径。
    args.push(body.keepWorkspacePaths === true ? '--keep-workspace-paths' : '--no-keep-workspace-paths')
    if (body.modelProviders !== undefined) {
      if (!versioned || !Array.isArray(body.modelProviders) || body.modelProviders.length > 128) throw Error('Invalid model provider selection')
      for (const provider of body.modelProviders) {
        if (typeof provider !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_./:-]{0,127}$/.test(provider)) throw Error('Invalid model provider identifier')
        args.push('--model-provider', provider)
      }
    }
    if (versioned) {
      if (!Array.isArray(body.plugins) || !['fast', 'compact'].includes(String(body.compression))) throw new Error('Invalid export draft')
      args.push('--compression', String(body.compression), '--freeze-preview')
    }
    if (typeof body.preset === 'string') args.push('--preset', body.preset)
    if (body.includeInstalledBundles === true) args.push('--include-installed-bundles')
    const embed = Array.isArray(body.embed) ? body.embed : []
    const referenceOnly = Array.isArray(body.referenceOnly) ? body.referenceOnly : []
    for (const name of embed) args.push('--embed', safePluginName(name, 'embed plugin'))
    for (const name of referenceOnly) args.push('--reference-only', safePluginName(name, 'reference-only plugin'))
    if (body.requiredSecrets !== undefined && !Array.isArray(body.requiredSecrets)) throw new Error('requiredSecrets must be an array of environment variable names')
    const requiredSecrets = Array.isArray(body.requiredSecrets) ? body.requiredSecrets : []
    for (const name of requiredSecrets) {
      if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error('requiredSecrets accepts environment variable names only; never supply Secret values')
      args.push('--required-secret', name)
    }
    if (versioned) {
      const pluginSelectionPath = await workspace.temporary(join(workspace.work, 'plugins-' + randomUUID() + '.json'), JSON.stringify(body.plugins))
      args.push('--plugin-selection-json', pluginSelectionPath)
    }
    if (body.dataSelection !== undefined) {
      if (!Array.isArray(body.dataSelection)) throw new Error('dataSelection must be an array')
      const selectionPath = await workspace.temporary(join(workspace.work, 'selection-' + randomUUID() + '.json'), JSON.stringify(body.dataSelection))
      args.push('--data-selection-json', selectionPath)
    }
    const run = await runCore(home, args)
    let result: unknown
    try { result = parseCore(run.stdout) } catch { result = undefined }
    if (action === 'export-plan') {
      if (planId && run.code === 0 && isObject(result)) {
        const frozen = join(workspace.work, 'export-plan-' + planId + '.dshcrate')
        const bytes = await readFile(frozen)
        const completeness = isObject(result.completeness) ? result.completeness : {}
        await writeFile(join(workspace.work, 'export-plan-' + planId + '.json'), JSON.stringify({
          fingerprint, expires: Date.now() + 15 * 60 * 1000,
          sha256: createHash('sha256').update(bytes).digest('hex'),
          references: Array.isArray(completeness.referenceOnly) ? completeness.referenceOnly.length : 0, result,
        }), { flag: 'wx' })
        result = { ...result, planId }
      }
      return { status: run.code === 0 ? 'ok' : 'failed', command: action, exitCode: run.code, result,
        ...(run.code === 0 ? {} : { error: coreDiagnostic(result, run.stderr || 'Export preview failed') }) }
    }
    if (run.code !== 0 || result === undefined) {
      const failure = { status: 'failed', action, exitCode: run.code, error: coreDiagnostic(result, run.stderr || run.stdout || 'dsh-crate export failed'), result }
      await record(workspace.history, { time: new Date().toISOString(), action, status: 'FAIL', profile: profileName, message: String(failure.error.message ?? 'dsh-crate export failed'), code: failure.error.code, stage: failure.error.stage })
      return failure
    }
    const item = await record(workspace.history, { time: new Date().toISOString(), action, status: 'PASS', profile: profileName, pack: outputName })
    return { status: 'ok', command: action, exitCode: run.code, result, downloadName: outputName, history: item }
  }

  if (action === 'maintenance-ready') {
    if (process.env.DSH_CRATE_DESKTOP_MAINTENANCE === '1' && process.send) process.send({ type: 'crate-client-ready' }, () => {})
    return { status: 'ok' }
  }
  if (action === 'import') {
    if (typeof body.targetProfile === 'string' && openedProfiles(home).includes(body.targetProfile)) throw Error('Close the opened environment before importing into it.')
    const pack = await selectedPack(workspace.work, await savePack(workspace, 'import', body.packBase64), { ...body, choiceMode: undefined })
    const args = ['import', pack, '--dsh-home', home, '--json', '--compatibility-policy', body.compatibilityPolicy === 'strict' ? 'strict' : 'compatible', ...runtimeCoreArgs()]
    if (body.adaptHost === true) args.push('--adapt-host')
    if (body.incremental === 'add' || body.incremental === 'update') {
      args.push('--incremental', body.incremental)
      if (body.planOnly === true) args.push('--plan-only')
      else if (typeof body.planToken === 'string') args.push('--plan-token', body.planToken)
    }
    if (typeof body.targetProfile === 'string') args.push('--target-profile', safeProfileName(body.targetProfile, 'targetProfile'))
    if (body.overwrite === true) args.push('--overwrite')
    if (body.confirmOverwrite === true) args.push('--confirm-overwrite')
    if (body.targetProfile === currentRuntime(home).currentProfile && (body.overwrite === true || body.incremental === 'add' || body.incremental === 'update')) {
      if (process.env.DSH_CRATE_DESKTOP_MAINTENANCE !== '1' || body.confirmMaintenance !== true || body.planOnly === true) throw Error('运行中的环境需要确认停机、快照和导入；请使用支持维护功能的桌面补丁。')
      const command = await bundledRuntimeCommand()
      if (!command) throw Error('停机维护需要随包提供的 Core 运行器')
      const id = randomUUID(), jobs = join(workspace.root, 'maintenance'), jobRoot = join(jobs, id)
      if (!(await lstat(workspace.root)).isDirectory()) throw Error('Invalid maintenance root')
      await mkdir(jobs, { recursive: true })
      if (!(await lstat(jobs)).isDirectory()) throw Error('Invalid maintenance directory')
      await mkdir(jobRoot, { mode: 0o700 })
      try {
        // 桌面停机后由独立进程执行任务，输入不能依赖本次 HTTP 请求的临时文件。
        const input = join(jobRoot, 'input.dshcrate')
        await copyFile(pack, input)
        args[1] = input
        const packageRoot = dirname(dirname(fileURLToPath(import.meta.url))), runner = join(jobRoot, 'runner')
        await copyPackage(packageRoot, runner)
        const prepared = JSON.parse((await spawnCore(home, command, args, true)).stdout)
        const env: Record<string, string> = {}
        for (const [key, value] of Object.entries(prepared.env)) if (typeof value === 'string' && key !== 'DSH_PACK_ACTIVE_PROFILE') env[key] = value.split(packageRoot).join(runner).split(JSON.stringify(packageRoot).slice(1, -1)).join(JSON.stringify(runner).slice(1, -1))
        const job = { id, home, target: body.targetProfile, args, env, command: join(runner, 'runtime/python/python.exe') }
        await writeFile(join(jobRoot, 'job.json'), JSON.stringify(job), { flag: 'wx', mode: 0o600 })
      } catch (error) {
        // 仅回收本次独占创建且尚未交给桌面的目录。发出请求后即使超时也可能已排队。
        await rm(jobRoot, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
          .catch(() => console.warn('DSH Crate 无法移除未派发的维护任务。'))
        throw error
      }
      const result = await desktopControl({ action: 'maintenance', jobId: id, confirm: true })
      return { status: 'ok', result }
    }
    const run = await runCore(home, args)
    let result: unknown
    try { result = parseCore(run.stdout) } catch { result = undefined }
    if (run.code !== 0 || result === undefined) {
      const message = run.stderr || run.stdout || 'dsh-crate import failed'
      const failure = { status: 'failed', action, exitCode: run.code, error: coreDiagnostic(result, message), result }
      await record(workspace.history, { time: new Date().toISOString(), action, status: 'FAIL', message: String(failure.error.message ?? message), code: failure.error.code, stage: failure.error.stage })
      return failure
    }
    const prepared = result as JsonObject
    if (body.planOnly === true) return { status: 'ok', command: action, exitCode: run.code, result }
    const plan = prepared.plan
    const profileName = plan !== null && typeof plan === 'object' && !Array.isArray(plan) && typeof (plan as JsonObject).profileName === 'string'
      ? (plan as JsonObject).profileName as string
      : undefined
    // 跳过部分插件时 Core 也会正常退出。历史只记录导入结果，不保存插件诊断内容。
    const partial = prepared.completionStatus === 'DEGRADED' ||
      (Array.isArray(prepared.skippedPlugins) && prepared.skippedPlugins.length > 0)
    const item = await record(workspace.history, {
      time: new Date().toISOString(), action, status: partial ? 'DEGRADED' : 'PASS',
      ...(profileName ? { profile: profileName } : {}),
    })
    let profileRow: JsonObject | undefined
    if (profileName !== undefined) {
      try {
        profileRow = (await listProfiles(home)).find(candidate => candidate.name === profileName)
      } catch {
        // The import already succeeded; the client retries Profile freshness.
      }
    }
    return {
      status: 'ok',
      command: action,
      exitCode: run.code,
      result,
      ...(profileRow !== undefined ? { profile: profileRow } : {}),
      history: item,
    }
  }

  if (action === 'delete-profile') {
    const profileName = safeProfileName(body.profileName, 'profileName')
    const running = currentRuntime(home)
    if (running.currentProfile === profileName || openedProfiles(home).includes(profileName)) {
      const error = operationDiagnostic('ACTIVE_PROFILE', 'planning', profileName, `cannot delete the active Profile: ${profileName}`, 'The running DSH process would lose its Profile files.', 'Switch to another Profile first, then delete this Profile.')
      return { status: 'failed', command: action, exitCode: 2, error }
    }
    const args = ['delete-profile', '--dsh-home', home, '--profile', profileName, '--json']
    if (body.confirmDelete === true) args.push('--confirm-delete')
    const run = await runCore(home, args)
    let result: unknown
    try { result = parseCore(run.stdout) } catch { result = undefined }
    if (run.code !== 0 || result === undefined) {
      const message = run.stderr || run.stdout || 'dsh-crate Profile deletion failed'
      const failure = { status: 'failed', action, exitCode: run.code, error: coreDiagnostic(result, message), result }
      await record(workspace.history, { time: new Date().toISOString(), action, status: 'FAIL', profile: profileName, message: String(failure.error.message ?? message), code: failure.error.code, stage: failure.error.stage })
      return failure
    }
    const item = await record(workspace.history, { time: new Date().toISOString(), action, status: 'PASS', profile: profileName })
    return { status: 'ok', command: action, exitCode: run.code, result, history: item }
  }

  if (action === 'switch-status') {
    const operationId = typeof body.operationId === 'string' && SAFE_OPERATION_ID.test(body.operationId)
      ? body.operationId
      : (() => { throw new Error('operationId is invalid') })()
    const reportPath = join(workspace.work, `switch-${operationId}.json`)
    try {
      const value: unknown = JSON.parse(await readFile(reportPath, 'utf8'))
      return { status: 'ok', command: action, operationId, result: isObject(value) ? value : { status: 'failed', message: 'switch report is malformed' } }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'ok', command: action, operationId, result: { status: 'pending', operationId, message: 'Switch operation has not produced a report yet.' } }
      throw error
    }
  }

  if (action === 'desktop-instances') {
    const operation = String(body.operation)
    if (!['list', 'mode', 'start', 'stop', 'restart'].includes(operation)) throw Error('Invalid Desktop instance operation')
    const instanceId = typeof body.instanceId === 'string' ? body.instanceId : undefined
    if (instanceId && !/^[a-f0-9]{24}$/.test(instanceId)) throw Error('Invalid Desktop instance identity')
    if (['stop', 'restart'].includes(operation) && !instanceId) throw Error('Choose a Desktop instance')
    const target = operation === 'start' && !instanceId ? safeProfileName(body.profileName, 'profileName') : undefined
    if (target && openedProfiles(home).includes(target)) throw Error('Close the Web environment before creating its Desktop copy')
    const result = await desktopControl({ action: 'instances', operation: operation as 'list' | 'mode' | 'start' | 'stop' | 'restart', target, instanceId,
      mode: body.mode as 'single' | 'multi', confirm: body.confirmDesktop === true, sharing: { credentials: body.shareCredentials === true, skills: body.shareSkills === true } })
    return { status: 'ok', result }
  }

  if (action === 'desktop-control') {
    const target = safeProfileName(body.profileName, 'profileName')
    const operation = body.operation
    if (!['switch', 'default', 'replace'].includes(String(operation))) throw Error('Invalid Desktop operation')
    if (openedProfiles(home).includes(target)) throw Error('Stop the separately opened environment before using Desktop restart')
    const result = await desktopControl({ action: operation as 'switch' | 'default' | 'replace', target, makeDefault: body.makeDefault === true, confirm: body.confirmDesktop === true })
    return { status: 'ok', result }
  }

  if (action === 'close-profile') {
    const name = safeProfileName(body.profileName, 'profileName')
    if (body.confirmClose !== true) throw Error('Closing an environment requires confirmation')
    await closeOpenedProfile(home, name)
    return { status: 'ok', result: { status: 'closed', profileName: name } }
  }

  if (action === 'switch-profile') {
    const profileName = safeProfileName(body.profileName, 'profileName')
    if (body.confirmSwitch !== true) {
      return { status: 'failed', command: action, exitCode: 2, error: operationDiagnostic('SWITCH_CONFIRMATION_REQUIRED', 'planning', profileName, 'switching Profile requires explicit confirmation', 'The current DSH process was not changed.', 'Confirm the switch and retry.') }
    }
    const available = await listProfiles(home)
    if (!available.some(profile => profile.name === profileName)) {
      return { status: 'failed', command: action, exitCode: 2, error: operationDiagnostic('PROFILE_MISSING', 'planning', profileName, `Profile does not exist: ${profileName}`, 'The current DSH process was not changed.', 'Choose an existing Profile and retry.') }
    }
    const runtime = currentRuntime(home)
    const oldProfile = typeof runtime.currentProfile === 'string' ? runtime.currentProfile : undefined
    if (oldProfile === profileName) {
      // Switching to the Profile that is already running is a no-op, not an
      // error: the requested end state already holds, so no restart is needed.
      const item = await record(workspace.history, { time: new Date().toISOString(), action, status: 'PASS', profile: profileName, message: 'Profile is already active; no restart was needed' })
      return {
        status: 'ok',
        command: action,
        exitCode: 0,
        result: { status: 'already-active', profileName, message: `Profile is already active: ${profileName}`, impact: 'The current DSH process was not changed; the requested Profile is already running.', canContinue: true },
        history: item,
      }
    }
    // 随附 CLI 也可独立打开环境，保留当前页面的连接和认证。
    const host = hostRuntime()
    if (host) {
      try {
        const result = await openProfile(home, profileName, host.root, join(dirname(fileURLToPath(import.meta.url)), '..', 'open-profile-runner.mjs'), workspace.work)
        return { status: 'ok', command: action, result }
      } catch (error) {
        return { status: 'failed', command: action, error: operationDiagnostic('ENVIRONMENT_OPEN_FAILED', 'boot', profileName, failMessage(error), 'The original desktop and other environments were not replaced or restarted.', 'Review the target environment configuration and retry opening it.') }
      }
    }
    if (runtime.restartConfigured !== true || typeof process.argv[1] !== 'string' || typeof runtime.port !== 'number') {
      return { status: 'failed', command: action, exitCode: 2, error: operationDiagnostic('RESTART_NOT_CONFIGURED', 'planning', profileName, 'the current DSH launch command cannot be safely reconstructed', 'The current DSH process was not changed.', 'Start DSH with an explicit --profile and --port, or configure the DSH Crate restart launcher.') }
    }
    const operationId = randomUUID()
    const reportPath = join(workspace.work, `switch-${operationId}.json`)
    const args = replaceArgument(replaceArgument(process.argv.slice(2), '--profile', profileName), '--port', String(runtime.port))
    const helperPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'restart-helper.mjs')
    try { await access(helperPath) } catch { throw new Error(`restart helper is missing: ${helperPath}`) }
    const spec = {
      operationId, reportPath, oldPid: process.pid, oldProfile, targetProfile: profileName,
      nodePath: process.execPath, scriptPath: resolve(process.argv[1]), args, cwd: process.cwd(),
      env: { ...process.env, DSH_HOME: home, DSH_PACK_ACTIVE_PROFILE: profileName, DSH_PACK_PORT: String(runtime.port) },
      url: `http://127.0.0.1:${runtime.port}/`,
    }
    await writeFile(reportPath, `${JSON.stringify({ status: 'pending', operationId, stage: 'scheduled', oldProfile, targetProfile: profileName, message: 'Switch scheduled.' }, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' })
    const encoded = Buffer.from(JSON.stringify(spec), 'utf8').toString('base64url')
    const helper = spawn(process.execPath, [helperPath, encoded], { detached: true, windowsHide: true, stdio: 'ignore' })
    helper.unref()
    const item = await record(workspace.history, { time: new Date().toISOString(), action, status: 'PASS', profile: profileName, oldProfile, operationId, message: 'Switch scheduled; waiting for the target Profile to become ready.' })
    setTimeout(() => process.exit(0), 650)
    return { status: 'ok', command: action, operationId, history: item, result: { status: 'pending', operationId, oldProfile, targetProfile: profileName, message: 'Switch scheduled; waiting for the target Profile to become ready.' } }
  }

  if (action === 'verify') {
    const profileName = safeProfileName(body.profileName, 'profileName')
    const mode = body.mode === undefined ? 'web' : body.mode
    if (mode !== 'web' && mode !== 'headless') throw new Error('mode must be web or headless')
    const prepared = await prepareVerifyArgs(
      ['verify', '--dsh-home', home, '--profile', profileName, '--mode', mode, '--json', ...runtimeCoreArgs()],
      {
        mode,
        profilePath: join(home, 'profiles', profileName),
        workDirectory: join(workspace.work, 'verify'),
        requestConfig: body.runnerConfig,
        configuredPath: process.env.DSH_PACK_VERIFY_RUNNER_CONFIG,
        defaultConfig: process.platform === 'win32' && mode === 'web' && desktopRuntimeRoot() ? {
          kind: 'desktop', mode: 'web', desktopExecutable: process.execPath,
          runtimeRoot: desktopRuntimeRoot(),
          controllerScript: join(dirname(dirname(fileURLToPath(import.meta.url))), 'verify-desktop.mjs'),
          maximumBoots: 1, modelRequests: 0, automaticRetries: 0,
        } : undefined,
      },
    )
    const run = await runCore(home, prepared.args)
    let result: unknown
    try { result = parseCore(run.stdout) } catch { result = undefined }
    if (result === undefined) {
      return { status: 'failed', action, exitCode: run.code, error: coreDiagnostic(undefined, run.stderr || run.stdout || 'dsh-crate verify failed') }
    }
    const resultObject = isObject(result) ? result : {}
    const status = typeof resultObject.status === 'string' ? resultObject.status : 'FAIL'
    const success = status === 'PASS'
    const item = await record(workspace.history, { time: new Date().toISOString(), action, status, profile: profileName })
    return { status: 'ok', command: action, exitCode: run.code, result, history: item, success }
  }

  throw new Error(`unsupported DSH Crate action: ${String(action)}`)
}

async function handleDownload(home: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405)
    res.end()
    return
  }
  const name = new URL(req.url ?? DOWNLOAD_PATH, 'http://dsh.local').searchParams.get('name')
  if (!name) throw Error('Missing download name')
  const disposition = downloadDisposition(name)
  const root = resolve(join(home, '.dsh-pack', 'exports'))
  const path = resolve(join(root, name))
  if (dirname(path) !== root) throw new Error('download path escaped export directory')
  if (!(await lstat(path)).isFile()) throw Error('Expected an export file')
  // Windows 独占锁允许 stat，但拒绝打开。预检和实际传输都要先验证可读性。
  const file = await open(path, 'r')
  try {
    const info = await file.stat()
    if (!info.isFile()) throw Error('Expected an export file')
    if (res.destroyed || res.writableEnded) return
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': info.size,
      'content-disposition': disposition,
    })
    if (req.method === 'HEAD') { res.end(); return }
    await pipeline(file.createReadStream(), res)
  } finally {
    await file.close()
  }
}

/** Register the host bridge. The Core executable is intentionally external. */
export const inject = ['webServer', 'connection']

export function apply(ctx: Context, config: WindowsTerminalConfig = {}): void {
  const deferred: TemporaryFiles = new Map()
  installOpenCodeGoCompatibility(ctx as unknown as HeaderHookContext)
  const home = resolveHome()
  void setupFor(home).catch(() => { /* Optional preparation must not block the Core bridge. */ })
  const terminalRuntime = windowsTerminalRuntime(config)
  if (terminalRuntime) {
    ctx.inject(['sandbox'], (scoped) => {
      scoped.effect(async () => {
        const args = await prepareWindowsRunner(home, terminalRuntime)
        return installWindowsRunnerHook((scoped as unknown as { sandbox: SandboxHook }).sandbox, args)
      }, 'dsh-crate-web: optional Windows terminal host')
    })
  }
  const connection = (ctx as unknown as { connection?: RequestConnection }).connection
  const protectedRoute = (path: string, handle: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>) => ({
    kind: 'exact' as const,
    auth: 'required' as const,
    path,
    handler(req: IncomingMessage, res: ServerResponse, peer?: RequestPeer) {
      if (rejectRequest(connection, req, res, peer)) return
      return handle(req, res)
    },
  })
  ctx.effect(() => {
    const api = protectedRoute(API_PATH, async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      try {
        const inventory = readRuntimeInventory(ctx)
        const workspace = await ensureWorkspace(home, deferred)
        let result: JsonObject
        try {
          const body = await readBody(req, workspace)
          result = await handleApi(home, body, workspace, inventory.rows, inventory.complete)
        } finally { await workspace.cleanup() }
        json(res, 200, result)
      } catch (error) {
        json(res, 400, { status: 'failed', error: { message: failMessage(error) } })
      }
    })
    const download = protectedRoute(DOWNLOAD_PATH, (req, res) => {
      return handleDownload(home, req, res).catch(error => {
        if (res.destroyed || res.writableEnded) return
        if (res.headersSent) { res.destroy(); return }
        if (req.method === 'HEAD') { res.writeHead(404); res.end(); return }
        const message = error instanceof Error && 'code' in error
          ? '归档不可用，请确认文件存在且未被占用后重试。 / Check that the archive exists and is not in use, then retry.'
          : failMessage(error)
        json(res, 404, { status: 'failed', error: { message } })
      })
    })
    const disposeApi = ctx.webServer.register(api)
    let disposeDownload: () => void
    try { disposeDownload = ctx.webServer.register(download) } catch (error) {
      disposeApi()
      throw error
    }
    return () => { disposeApi(); disposeDownload(); closeOpenedProfiles(home) }
  }, 'dsh-crate-web: local Core bridge')
}
