import { basename, dirname, join, resolve } from 'node:path'

type HostRuntime = { kind: 'desktop' | 'cli' | 'runner'; root: string }
const CLI_ENTRY = '/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js'

// 三个入口共用内置依赖，只有图形宿主把运行时目录放在 argv[2]。
export function hostRuntime(argv = process.argv): HostRuntime | undefined {
  const entry = (argv[1] ?? '').replaceAll('\\', '/')
  if (entry.endsWith(CLI_ENTRY)) {
    return { kind: 'cli', root: resolve(entry.slice(0, -CLI_ENTRY.length)) }
  }
  if (entry.endsWith('/open-profile-runner.mjs') && process.env.DSH_CRATE_DESKTOP_RUNTIME) {
    return { kind: 'runner', root: resolve(process.env.DSH_CRATE_DESKTOP_RUNTIME) }
  }
  if (/\/@deepseek-ai\/dsh-desktop-host\/(?:lib\/)?index\.js$/.test(entry) && argv[2]) {
    return { kind: 'desktop', root: resolve(argv[2]) }
  }
}

export function bundledPnpmPath(runtime: string): string {
  const parent = dirname(runtime)
  const resources = basename(parent) === 'app.asar' ? dirname(parent) : parent
  return join(resources, 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.cjs')
}
