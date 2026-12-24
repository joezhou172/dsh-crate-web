/** 只解析配置，不求值 !!js；按映射键与 Cordis row id 合并。 */
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { join, win32 } from 'node:path'
const require = createRequire(join(process.argv[2], 'package.json'))
const { parseDocument, isMap, isSeq, isAlias, isScalar, visit } = require('yaml')
const input = JSON.parse(readFileSync(0, 'utf8'))
const parse = text => {
  const doc = parseDocument(text, { uniqueKeys: true, customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: value => value }] })
  if (doc.errors.length) throw Error('配置语法错误，未合并')
  if (doc.warnings.length) throw Error('配置含不支持的标签，未合并')
  visit(doc, (_, node) => { if (isAlias(node)) throw Error('配置含 YAML 引用，需先展开后合并') })
  return doc
}
if (input.operation === 'workspace-model-selectors') {
  const doc = parse(input.text)
  const overrides = isMap(doc.contents) && doc.contents.get('overrides', true)
  const markers = /apiKeyEnv|llm-pi-ai|agent-default-model/
  const pkg = /^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/
  const allowed = new Set()
  const packageKeys = new Set()
  if (isMap(overrides)) for (const { key, value } of overrides.items) {
    if (!isScalar(key) || typeof key.value !== 'string') continue
    // Only literal npm names in selector position may account for a model marker.
    const names = key.value.split('>')
    if (!names.every(name => pkg.test(name) && (!markers.test(name) ||
        /^@deepseek-ai\/dsh-(?:agent-default-model|llm-pi-ai)$/.test(name)))) continue
    if (isScalar(value) && typeof value.value === 'string' &&
        /^(?:-|[~^]?\d+\.\d+\.\d+(?:-[\w.-]+)?)$/.test(value.value)) {
      if (names.every(name => name.startsWith('@'))) packageKeys.add(key)
      if (markers.test(key.value)) allowed.add(key)
    }
  }
  let safe = allowed.size > 0
  visit(doc, (_, node) => {
    if (node?.tag || node?.anchor) safe = false
    if (isScalar(node) && !allowed.has(node) && markers.test(String(node.value))) safe = false
    if (isMap(node) && node.items.some(({ key }) => !packageKeys.has(key) && (!isScalar(key) ||
        /^(?:providers|baseURL|defaultModel|.*(?:api[_-]?key|password|token|secret|private[_-]?key)|authorization|credentials)$/i.test(String(key.value))))) safe = false
  })
  // Check unparsed text too (including comments). Never alter exported bytes.
  let rest = input.text
  for (const node of [...allowed].sort((a, b) => b.range[0] - a.range[0])) {
    rest = rest.slice(0, node.range[0]) + rest.slice(node.range[1])
  }
  process.stdout.write(JSON.stringify(safe && !markers.test(rest)))
  process.exit(0)
}
if (input.operation === 'omit-workspace-paths') {
  const doc = parse(input.text)
  let removed = 0
  // 只沿宿主的行结构查找。插件自己的配置示例也可能有 id 和 config 字段。
  const project = row => {
    if (isSeq(row)) {
      for (const child of row.items) project(child)
      return
    }
    if (!isMap(row)) return
    project(row.get('insert', true))
    const config = row.get('config', true)
    if (row.get('group')) project(config)
    if (row.get('id') !== 'workspace-controller' && row.get('name') !== '@deepseek-ai/dsh-api-workspace-controller') return
    if (config?.tag || config?.anchor) throw Error('工作区需要静态配置')
    if (!isMap(config) || !config.has('documentsDirectory')) return
    const node = config.get('documentsDirectory', true)
    if (!isScalar(node) || node.tag || node.anchor || typeof node.value !== 'string') {
      throw Error('工作区目录需要静态字符串')
    }
    // win32.isAbsolute 同时识别盘符、UNC 和以 / 开头的路径。保留相对值。
    if (win32.isAbsolute(node.value) || /^file:[\\/]/i.test(node.value)) {
      config.delete('documentsDirectory')
      removed++
    }
  }
  project(doc.contents)
  let text = input.text
  if (removed) {
    text = doc.toString()
    if (!input.text.endsWith('\n')) text = text.replace(/\n$/, '')
    if (input.text.includes('\r\n')) text = text.replace(/\r?\n/g, '\r\n')
  }
  await new Promise(resolve => process.stdout.write(JSON.stringify({ removed, text }), resolve))
  process.exit(0)
}
if (input.operation === 'model-api') {
  const doc = parse(input.text)
  const owners = { 'llm-pi-ai': '@deepseek-ai/dsh-llm-pi-ai', 'agent-default-model': '@deepseek-ai/dsh-agent-default-model' }
  const providers = Object.create(null)
  let defaultModel, touched = false
  if (doc.contents && !isSeq(doc.contents)) throw Error('Unsupported Profile patch')
  for (const row of [...(doc.contents?.items ?? [])]) {
    const id = isMap(row) ? row.get('id') : null
    if (!Object.hasOwn(owners, id)) continue
    if ((row.has('name') && row.get('name') !== owners[id]) || row.items.some(pair => !['id', 'name', 'config'].includes(pair.key.value))) throw Error('Unsupported model Profile patch')
    const configNode = row.get('config', true)
    if (!isMap(configNode)) throw Error('Unsupported model configuration')
    visit(configNode, (_, node) => { if (node?.tag || node?.anchor) throw Error('Dynamic model configuration cannot be migrated') })
    const config = configNode.toJSON()
    if (id === 'llm-pi-ai') {
      for (const [name, entry] of Object.entries(config.providers ?? {})) {
        if (Object.hasOwn(providers, name) || !entry || typeof entry !== 'object') throw Error('Ambiguous model provider')
        const clean = Object.fromEntries(['displayName', 'api', 'baseURL', 'apiKeyEnv'].filter(key => Object.hasOwn(entry, key)).map(key => [key, entry[key]]))
        if (entry.models !== undefined) clean.models = entry.models.map(model => ({ id: model.id, ...(model.name === undefined ? {} : { name: model.name }) }))
        providers[name] = clean
      }
    } else {
      if (defaultModel) throw Error('Ambiguous default model')
      defaultModel = { provider: config.provider, model: config.model }
    }
    doc.contents.items.splice(doc.contents.items.indexOf(row), 1)
    touched = true
  }
  visit(doc, { Map(_, node) {
    if (Object.hasOwn(owners, node.get('id')) || Object.values(owners).includes(node.get('name'))) throw Error('Unsupported nested model configuration')
  } })
  const selected = Object.fromEntries(Object.entries(providers).filter(([key]) => input.selected.includes(key)))
  const activeDefault = defaultModel && Object.hasOwn(selected, defaultModel.provider) ? defaultModel : null
  if (Object.keys(selected).length) doc.add(doc.createNode({ id: 'llm-pi-ai', config: { providers: selected } }))
  if (activeDefault) doc.add(doc.createNode({ id: 'agent-default-model', config: activeDefault }))
  process.stdout.write(JSON.stringify({ providers, defaultModel, text: touched ? doc.toString() : input.text }))
  process.exit(0)
}
if (input.operation === 'exclude-plugins') {
  const names = new Set(input.names)
  const ids = new Set()
  const belongs = name => typeof name === 'string' && [...names].some(pkg => name === pkg || name.startsWith(pkg + '/'))
  const collect = node => {
    if (isSeq(node)) for (const item of node.items) collect(item)
    if (isMap(node)) {
      // A patch can modify an official row; its id does not imply ownership.
      if (belongs(node.get('name')) && typeof node.get('id') === 'string') ids.add(node.get('id'))
      for (const key of ['insert', 'config']) if (isSeq(node.get(key, true))) collect(node.get(key, true))
    }
  }
  for (const patch of input.bundlePatches ?? []) collect(parse(patch).contents)
  const prune = node => {
    if (!isSeq(node)) return
    node.items = node.items.filter(row => !isMap(row) || (!belongs(row.get('name')) && !ids.has(row.get('id'))))
    for (const row of node.items) if (isMap(row)) {
      prune(row.get('insert', true))
      if (row.get('group')) prune(row.get('config', true))
    }
  }
  const files = {}
  for (const [name, text] of Object.entries(input.files)) {
    const doc = parse(text)
    if (doc.contents && !isSeq(doc.contents)) throw Error('Loader configuration must be a sequence')
    prune(doc.contents); files[name] = doc.toString()
  }
  process.stdout.write(JSON.stringify({ files }))
  process.exit(0)
}
const target = parse(input.target), source = parse(input.source)
function merge(a, b, depth = 0) {
  if (depth > 64) throw Error('配置嵌套过深')
  if (isMap(a) && isMap(b)) {
    for (const pair of b.items) {
      const key = String(pair.key.value)
      if (['__proto__', 'constructor', 'prototype'].includes(key)) throw Error('不支持的配置键')
      if (a.has(key)) a.set(key, merge(a.get(key, true), pair.value, depth + 1))
      else a.set(key, pair.value?.clone() ?? null)
    }
    return a
  }
  if (isSeq(a) && isSeq(b) && [...a.items, ...b.items].every(row => isMap(row) && typeof row.get('id') === 'string')) {
    for (const seq of [a, b]) if (new Set(seq.items.map(row => row.get('id'))).size !== seq.items.length) throw Error('配置包含重复 row id')
    for (const row of b.items) {
      const index = a.items.findIndex(old => old.get('id') === row.get('id'))
      if (index < 0) a.items.push(row.clone())
      else a.items[index] = merge(a.items[index], row, depth + 1)
    }
    return a
  }
  return input.mode === 'add' ? a : b?.clone() ?? null
}
const before = target.toString()
target.contents = merge(target.contents, source.contents)
const merged = target.toString()
// 保留无实质变更时的原文，实际合并时沿用目标文件统一的 CRLF 换行。
const content = merged === before ? input.target
  : input.target.includes('\r\n') && !/(^|[^\r])\n/.test(input.target)
    ? merged.replace(/\r?\n/g, '\r\n') : merged
process.stdout.write(JSON.stringify({ content }))
