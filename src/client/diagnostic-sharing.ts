// 路径可以带空格、引号和非拉丁文字。无法确定末尾时隐藏当前行余下部分，保留其余行。
// 识别盘符路径、UNC、file 地址及独立的根路径，避免把包子路径和网页地址当成路径。
const absolutePath = /(?:\bfile:[\\/]|(?<![a-z0-9])[a-z]:[\\/]|\\\\[^\s\\/]+[\\/]|(?<=^|[\s"'（(=,;\[{<：‘“【「『，；→])[\\/](?=\S)|(?<=:)(?:\\|\/(?!\/)))[^\r\n]*/gim

/** 只生成对外分享的文本，不改本地诊断。字段名也可能是完整的文件路径。 */
export function prepareSharedDiagnostic(text: string, hidden: string) {
  let redacted = false
  const mask = (value: string) => value.replace(absolutePath, () => {
    redacted = true
    return hidden
  })
  const clean = (value: unknown): unknown => {
    if (typeof value === 'string') return mask(value)
    if (Array.isArray(value)) return value.map(clean)
    if (value === null || typeof value !== 'object') return value
    const result: Record<string, unknown> = Object.create(null)
    let index = 0
    for (const [key, entry] of Object.entries(value)) {
      let name = mask(key)
      if (name !== key) {
        // 不让多个路径键互相覆盖，也不占用原有同名字段。
        while (Object.hasOwn(value, name) || Object.hasOwn(result, name)) {
          name = hidden + ' (' + ++index + ')'
        }
      }
      result[name] = clean(entry)
    }
    return result
  }

  let data: unknown
  try { data = JSON.parse(text) }
  catch { return { text: mask(text), redacted } }
  const shared = clean(data)
  return { text: redacted ? JSON.stringify(shared, null, 2) : text, redacted }
}

/** 手动复制也要检查选区。替换失败时不能回退到浏览器复制原路径。 */
export function copyDiagnosticSelection(
  event: Pick<ClipboardEvent, 'clipboardData' | 'preventDefault'>, selection: string, hidden: string,
) {
  const shared = prepareSharedDiagnostic(selection, hidden)
  if (!shared.redacted) return 'native'
  event.preventDefault()
  if (!event.clipboardData) return 'blocked'
  try {
    event.clipboardData.setData('text/plain', shared.text)
    return 'masked'
  } catch {
    return 'blocked'
  }
}
