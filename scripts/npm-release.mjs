// 只发布已经通过检查的 tgz；绝不隐式重新打包或覆盖已发布版本。
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join, basename, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'

export function publicationDecision(status, remoteIntegrity, localIntegrity) {
  if (status === 404) return 'publish'
  if (status !== 200) throw new Error(`npm registry 查询失败：HTTP ${status}；停止发布`)
  if (remoteIntegrity !== localIntegrity) throw new Error('此版本已经存在且制品不同；必须升版，禁止覆盖')
  return 'skip'
}

export function publishArguments(tarball) {
  return ['publish', resolve(tarball), '--ignore-scripts', '--access', 'public', '--tag', 'preview', '--registry=https://registry.npmjs.org', '--fetch-retries=0']
}

// 同一工作流可能收到延迟的旧事件。按四段数字比较，避免把 preview.10 排在 preview.9 之前。
async function requireNewerPreview(version, fetch) {
  const response = await fetch('https://registry.npmjs.org/-/package/dsh-crate-web/dist-tags', {
    signal: AbortSignal.timeout(30000), redirect: 'error',
  })
  if (!response.ok) throw new Error(`npm preview 渠道查询失败，HTTP ${response.status}`)
  const current = (await response.json()).preview
  const numbers = value => {
    const match = /^(\d+)\.(\d+)\.(\d+)-preview\.(\d+)$/.exec(value)
    if (!match) throw new Error('无法核对 npm preview 渠道版本，停止发布')
    return match.slice(1).map(BigInt)
  }
  const previous = numbers(current), next = numbers(version)
  const i = next.findIndex((part, index) => part !== previous[index])
  if (i === -1 || next[i] < previous[i]) {
    throw new Error(`npm preview 已指向 ${current}，禁止回退或重复推送 ${version}`)
  }
}

export function validateAudit(audit, expectedSha256, actualSha256) {
  if (audit.status !== 'PASS' || audit.package !== 'dsh-crate-web'
      || !/^\d+\.\d+\.\d+-preview\.\d+$/.test(audit.version)
      || !audit.filename || basename(audit.filename) !== audit.filename
      || !/^[a-f0-9]{64}$/.test(expectedSha256 || '')
      || audit.sha256 !== expectedSha256 || actualSha256 !== expectedSha256) {
    throw new Error('发布制品身份或 SHA-256 不符')
  }
}

export async function runNpmRelease(args, {
  expectedSha256 = process.env.EXPECTED_SHA256, expectedVersion = process.env.RELEASE_VERSION,
  fetch = globalThis.fetch, run = spawnSync, log = console.log,
} = {}) {
  const checkOnly = args[0] === '--check-only'
  const dir = checkOnly ? args[1] : args[0]
  if (!dir || dir.startsWith('-') || args.length !== (checkOnly ? 2 : 1)) {
    throw new Error('用法为 npm-release.mjs [--check-only] <已校验制品目录>')
  }
  const audit = JSON.parse(await readFile(join(dir, 'audit.json'), 'utf8'))
  if (!audit.filename || basename(audit.filename) !== audit.filename) throw new Error('非法制品路径')
  const tarball = join(dir, audit.filename)
  const data = await readFile(tarball)
  validateAudit(audit, expectedSha256, createHash('sha256').update(data).digest('hex'))
  if (audit.version !== expectedVersion) throw new Error('待发布版本与校验任务不一致')
  const integrity = 'sha512-' + createHash('sha512').update(data).digest('base64')
  const url = `https://registry.npmjs.org/${encodeURIComponent(audit.package)}/${encodeURIComponent(audit.version)}`
  const response = await fetch(url, { signal: AbortSignal.timeout(30000), redirect: 'error' })
  const remote = response.status === 200 ? await response.json() : null
  const decision = publicationDecision(response.status, remote?.dist?.integrity, integrity)
  if (decision === 'skip') {
    log('相同版本及相同制品已存在，无需重复发布；不更改 dist-tag。')
    return
  }
  await requireNewerPreview(audit.version, fetch)
  if (checkOnly) {
    log('npm 尚未发布此版本。确认要发布时，请在 main 上重新运行并勾选发布选项。')
    return
  }
  const result = run('npm', publishArguments(tarball), { stdio: 'inherit', shell: false })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error('npm 发布失败：请核对包的 Trusted Publisher / 组织发布权限，不要把 token 写入仓库')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runNpmRelease(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1 })
}
