import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import type { DshCrateLocaleKey } from './locales.ts'

// 只在当前确认框内循环。输入法正在选词时，Escape 交给输入法处理。
export function confirmationKey(event: KeyboardEvent<HTMLDivElement>, cancel: () => void) {
  if (event.defaultPrevented || event.nativeEvent.isComposing) return
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    cancel()
    return
  }
  if (event.key !== 'Tab') return
  const stops = [...event.currentTarget.querySelectorAll<HTMLElement>('button:enabled,input:enabled')]
    .filter(node => node.getClientRects().length > 0)
  const first = stops[0], last = stops.at(-1)
  const atStart = document.activeElement === first || document.activeElement === event.currentTarget
  if (first && last && (event.shiftKey ? atStart : document.activeElement === last)) {
    event.preventDefault()
    const next = event.shiftKey ? last : first
    next.focus()
  }
}

export function SwitchConfirmation({ target, imported, partial, available, desktop, restartDesktop = false, replace = false, onCancel, onConfirm, t }: {
  target: string; imported: boolean; partial: boolean; available: boolean; desktop: boolean
  restartDesktop?: boolean; replace?: boolean
  onCancel: () => void; onConfirm: (makeDefault: boolean) => void; t: (key: DshCrateLocaleKey) => string
}) {
  const dialog = useRef<HTMLDivElement>(null)
  const [makeDefault, setMakeDefault] = useState(false)
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    const panel = dialog.current
    // 内容超过窗口时先显示标题、目标和跳过提示。Tab 再进入操作区。
    if (panel && panel.scrollHeight > panel.clientHeight) panel.focus({ preventScroll: true })
    else panel?.querySelector<HTMLButtonElement>('button')?.focus()
    return () => { if (previous?.isConnected) previous.focus() }
  }, [])
  return <div className="dsh-crate-modal-backdrop" role="presentation">
    <div ref={dialog} className="dsh-crate-modal" role="dialog" aria-modal="true" aria-labelledby="crate-switch-title" tabIndex={-1} data-field="switchConfirmation" onKeyDown={event => confirmationKey(event, onCancel)}>
      <h3 id="crate-switch-title">{t(replace ? 'replaceDesktop' : restartDesktop ? 'restartDesktop' : desktop ? imported ? 'importOpenQuestion' : 'openQuestion' : imported ? 'importSwitchQuestion' : 'switchQuestion')}</h3>
      <p><strong>{target}</strong></p>
      {partial ? <p role="status">{t('partialSwitchWarning')}</p> : null}
      <p>{t(replace ? 'replaceDesktopHint' : restartDesktop ? 'restartDesktopHint' : desktop && available ? 'openEnvironmentHint' : available ? 'switchProfileWarning' : desktop ? 'desktopSwitchUnavailable' : 'switchUnavailable')}</p>
      {restartDesktop ? <label><input type="checkbox" checked={makeDefault} onChange={event => setMakeDefault(event.target.checked)} /> {t('defaultOnNextLaunch')}</label> : null}
      <div className="dsh-crate-modal-actions">
        <button type="button" className="dsh-crate-secondary" onClick={onCancel}>{t('stayCurrent')}</button>
        <button type="button" className="dsh-crate-button" disabled={!available} onClick={() => onConfirm(makeDefault)}>{t(replace ? 'snapshotReplaceRestart' : restartDesktop ? 'restartDesktop' : desktop ? 'openEnvironment' : 'switchNow')}</button>
      </div>
    </div>
  </div>
}
