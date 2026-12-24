import { confirmationKey, SwitchConfirmation } from './SwitchConfirmation.tsx'
import { crateRequest, requestFailure, createProfileReader, followUpFailure, errorReport } from './request-feedback.mjs'
import { DesktopInstances } from './DesktopInstances.tsx'
import { SetupStatus } from './SetupStatus.tsx'
import { isSafeProfileName } from '../profile-name.ts'
import { MAX_UPLOAD_BYTES, packRequestFits } from '../pack-request.ts'
import { PluginFilters, emptyPluginFilter, hasPluginFilter, matchesPluginFilter } from './PluginFilters.tsx'
import { failureSummaries } from './failure-summary.ts'
import { IncrementalImport } from './IncrementalImport.tsx'
import { ImportVersionChoices } from './ImportVersionChoices.tsx'
import { importProblems } from './import-problems.ts'
import { ExportSelection, ReferenceConfirmation } from './ExportSelection.tsx'
import type { CatalogPlugin, ExportChoice } from './ExportSelection.tsx'
import { SizePreview } from './SizePreview.tsx'
import { CrateIcon } from './CrateIcon.tsx'
import { DESIGN_STYLE } from './design-style.ts'
import { useEffect, useMemo, useRef, useState } from 'react'
import { DetailsButton, ReportContext, ReportDialog } from './ReportDialog.tsx'
import type { AgentBridge } from './ReportDialog.tsx'
import { Toast } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { DshCrateLocaleKey } from './locales.ts'
import type { ReactNode } from 'react'

export const css = {
  section: 'dsh-crate-section', heading: 'dsh-crate-heading', intro: 'dsh-crate-intro', muted: 'dsh-crate-muted',
  tabs: 'dsh-crate-tabs', tab: 'dsh-crate-tab', form: 'dsh-crate-form', label: 'dsh-crate-label',
  select: 'dsh-crate-select', file: 'dsh-crate-file', plugin: 'dsh-crate-plugin', button: 'dsh-crate-button',
  report: 'dsh-crate-report', finding: 'dsh-crate-finding', history: 'dsh-crate-history', historyItem: 'dsh-crate-history-item',
  error: 'dsh-crate-error', preview: 'dsh-crate-preview', previewRow: 'dsh-crate-preview-row', diagnostic: 'dsh-crate-diagnostic',
  diagnosticGrid: 'dsh-crate-diagnostic-grid', step: 'dsh-crate-step', stepStatus: 'dsh-crate-step-status',
  inventory: 'dsh-crate-inventory', inventoryItem: 'dsh-crate-inventory-item', success: 'dsh-crate-success',
  modalBackdrop: 'dsh-crate-modal-backdrop', modal: 'dsh-crate-modal', modalActions: 'dsh-crate-modal-actions',
  group: 'dsh-crate-group', groupHead: 'dsh-crate-group-head', groupToggle: 'dsh-crate-group-toggle', groupBody: 'dsh-crate-group-body',
  badge: 'dsh-crate-badge', conflict: 'dsh-crate-conflict',
}

export const STYLE = `
.dsh-crate-choice{padding:10px 0;border-bottom:1px solid var(--dsw-alias-border-l2);overflow-wrap:anywhere}
.dsh-crate-choice-controls{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:6px}
.dsh-crate-choice-controls>*{min-width:0;max-width:100%}
.dsh-crate-choice label{font-size:13px}
.dsh-crate-section{display:flex;flex-direction:column;gap:12px;max-width:760px;color:var(--dsw-alias-label-primary)}
.dsh-crate-heading{margin:0;font-size:18px;font-weight:600}.dsh-crate-intro,.dsh-crate-muted{margin:0;font-size:13px;color:var(--dsw-alias-label-tertiary)}
.dsh-crate-tabs{display:flex;gap:20px;border-bottom:1px solid var(--dsw-alias-border-l2);overflow:auto}.dsh-crate-tab{border:0;padding:7px 1px 9px;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;cursor:pointer;white-space:nowrap}
.dsh-crate-tab[data-active=true]{color:var(--dsw-alias-label-primary);border-bottom:2px solid var(--dsw-alias-label-primary)}.dsh-crate-form{display:flex;flex-direction:column;gap:10px}
.dsh-crate-label{display:flex;flex-direction:column;gap:5px;font-size:13px}.dsh-crate-select,.dsh-crate-file{max-width:100%;min-width:0;padding:7px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background-color:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);color-scheme:inherit}.dsh-crate-select option{background-color:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}.dsh-crate-inventory-item{overflow-wrap:anywhere}.dsh-crate-inventory-item>span{min-width:0}
.dsh-crate-plugin{display:grid;grid-template-columns:minmax(0,1fr) 150px;gap:8px;align-items:center}.dsh-crate-button{align-self:flex-start;border:0;border-radius:6px;padding:8px 13px;background:var(--dsw-alias-state-business-primary);color:white;cursor:pointer}.dsh-crate-button:disabled{cursor:default;opacity:.5}
.dsh-crate-report,.dsh-crate-preview,.dsh-crate-diagnostic{display:flex;flex-direction:column;gap:8px;padding:10px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;overflow-wrap:anywhere;font-size:12px}.dsh-crate-finding,.dsh-crate-step{padding:7px;border-radius:5px;background:var(--dsw-alias-bg-module-platform)}
.dsh-crate-preview-row{display:grid;grid-template-columns:170px minmax(0,1fr);gap:8px}.dsh-crate-preview-row pre{margin:0;white-space:pre-wrap}.dsh-crate-diagnostic-grid{display:grid;grid-template-columns:150px minmax(0,1fr);gap:6px}.dsh-crate-diagnostic-grid dt{font-weight:600}.dsh-crate-diagnostic-grid dd{margin:0;white-space:pre-wrap}.dsh-crate-step{display:flex;gap:8px;align-items:flex-start}.dsh-crate-step-status{min-width:80px;font-weight:600}
.dsh-crate-history{list-style:none;display:flex;flex-direction:column;gap:8px;padding:0;margin:0}.dsh-crate-history-item{display:flex;justify-content:space-between;gap:10px;padding:8px;border-bottom:1px solid var(--dsw-alias-border-l2);font-size:12px}.dsh-crate-error{color:var(--dsw-alias-state-error-primary)}
.dsh-crate-inventory{display:flex;flex-direction:column;gap:6px;padding:8px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;font-size:12px}.dsh-crate-inventory-item{display:flex;justify-content:space-between;gap:8px;padding:4px 0;border-bottom:1px solid var(--dsw-alias-border-l2)}.dsh-crate-inventory-item:last-child{border-bottom:0}
.dsh-crate-success{display:flex;flex-direction:column;gap:8px;padding:10px;border:1px solid var(--dsw-alias-state-success-primary);border-radius:8px;background:var(--dsw-alias-state-success-tertiary);font-size:12px}
.dsh-crate-group{display:flex;flex-direction:column;gap:6px}.dsh-crate-group-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:2px 0}.dsh-crate-group-toggle{border:0;background:transparent;color:var(--dsw-alias-state-business-primary);font:inherit;font-size:12px;cursor:pointer;padding:2px 4px}.dsh-crate-group-body{display:flex;flex-direction:column;gap:6px}
.dsh-crate-badge{margin-left:6px;padding:1px 5px;border-radius:4px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-tertiary);font-size:11px;border:1px solid var(--dsw-alias-border-l2)}.dsh-crate-conflict{color:var(--dsw-alias-state-error-primary)}
.dsh-crate-modal-backdrop{position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(0,0,0,.58)}.dsh-crate-modal{display:flex;flex-direction:column;gap:12px;width:min(420px,calc(100vw - 48px));padding:18px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);box-shadow:0 18px 50px rgba(0,0,0,.45)}.dsh-crate-modal h3{margin:0;font-size:16px}.dsh-crate-modal p{margin:0;font-size:13px;color:var(--dsw-alias-label-tertiary)}.dsh-crate-modal-actions{display:flex;justify-content:flex-end;gap:8px}.dsh-crate-modal-actions button:last-child{background:var(--dsw-alias-state-business-primary);color:#fff}

.dsh-crate-section{min-width:0;width:100%;line-height:1.55}
.dsh-crate-section summary{cursor:pointer;font-weight:600;padding:6px 0}
.dsh-crate-section details[open]>summary{margin-bottom:8px}
.dsh-crate-section pre{white-space:pre-wrap;overflow-wrap:anywhere}
.dsh-crate-secondary{border:1px solid var(--dsw-alias-border-l2);border-radius:6px;padding:8px 12px;background:transparent;color:inherit;font:inherit;cursor:pointer;align-self:flex-start}
.dsh-crate-secondary:disabled{opacity:.5;cursor:default}
.dsh-crate-section :is(button,summary,.dsh-crate-modal,[data-field=importSuccess],[data-field=environmentName]):focus-visible,.dsh-crate-report-dialog :focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,currentColor);outline-offset:3px}
.dsh-crate-modal{box-sizing:border-box;max-height:100%;overflow-y:auto;overscroll-behavior:contain;overflow-wrap:anywhere}.dsh-crate-modal-actions{flex-wrap:wrap}
.dsh-crate-modal :is(button,input){scroll-margin-block:8px}
.dsh-crate-section [data-field=importSuccess]{scroll-margin-block:8px}
.dsh-crate-report-dialog{box-sizing:border-box;width:min(840px,calc(100vw - 32px));max-height:calc(min(100%,100dvh) - 32px);padding:20px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);overflow:auto}
.dsh-crate-report-dialog::backdrop{background:rgba(0,0,0,.55)}
.dsh-crate-report-dialog header{display:flex;align-items:center;justify-content:space-between;gap:12px}
.dsh-crate-report-dialog h3{margin:0;font-size:18px}
.dsh-crate-report-dialog pre{box-sizing:border-box;max-height:50dvh;overflow:auto;overscroll-behavior:contain;white-space:pre-wrap;overflow-wrap:anywhere;padding:12px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;font-size:12px;line-height:1.6}
.dsh-crate-dialog-actions,.dsh-crate-status-list{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}
.dsh-crate-status-list span{padding:3px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:5px}
.dsh-crate-report-dialog p{overflow-wrap:anywhere}
.dsh-crate-report-dialog textarea{box-sizing:border-box;width:100%;max-height:32dvh;overflow:auto;overscroll-behavior:contain;resize:vertical;padding:8px;background:transparent;color:inherit;border:1px solid var(--dsw-alias-border-l2);border-radius:6px}

@media(max-width:600px){
  [data-dsh-module=settings]:has(.dsh-crate-section){flex-direction:column;width:calc(100vw - 24px);max-width:calc(100vw - 24px)}
  [data-dsh-module=settings]:has(.dsh-crate-section)>nav{width:100%;gap:8px;padding:12px 12px 0}
  [data-dsh-module=settings]:has(.dsh-crate-section)>nav>div:last-child{flex-direction:row;overflow-x:auto}
  [data-dsh-module=settings]:has(.dsh-crate-section)>nav button{flex-shrink:0}
  [data-dsh-module=settings]:has(.dsh-crate-section)>div{min-height:0}
  [data-dsh-module=settings]:has(.dsh-crate-section)>div>div:last-child{padding:0 12px 12px}
  .dsh-crate-section{min-width:0;max-width:100%}
  .dsh-crate-inventory-item{flex-wrap:wrap;justify-content:flex-start}
  .dsh-crate-inventory-item>span:first-of-type{flex:1 1 100%}
  .dsh-crate-preview-row,.dsh-crate-diagnostic-grid{grid-template-columns:minmax(0,1fr)}
  .dsh-crate-section pre{max-width:100%;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere}
}

`

type Tab = 'export' | 'import' | 'inspect' | 'verify' | 'history'
type ImportMode = 'new' | 'overwrite' | 'add' | 'update'
export type Json = Record<string, unknown>
interface Profile { name: string; installedBundles: Json[] }
interface HistoryItem { time?: string; action?: string; status?: string; profile?: string; pack?: string; message?: string }
type PageProps = PropsRuntime<'settings.section'> & PropsLocale<'dsh.crate'> & { agentBridge?: AgentBridge }

export function isObject(value: unknown): value is Json { return value !== null && typeof value === 'object' && !Array.isArray(value) }

function resultOf(value: Json): Json {
  return isObject(value.result) ? value.result : value
}

export function objects(value: unknown): Json[] {
  return Array.isArray(value) ? value.filter(isObject) : []
}

function display(value: unknown): string {
  if (typeof value === 'string') return value
  const encoded = JSON.stringify(value, null, 2)
  return encoded === undefined ? String(value) : encoded
}

function pluginLabel(plugin: Json): string {
  const resolved = isObject(plugin.resolved) ? plugin.resolved : {}
  const runtime = isObject(plugin.runtime) ? plugin.runtime : {}
  const version = typeof resolved.version === 'string' && resolved.version !== 'unknown'
    ? resolved.version : runtime.version
  return `${String(plugin.name ?? 'unknown')}@${String(version ?? 'unknown')}`
}

function upsertProfileRow(list: Profile[], row: Json): Profile[] {
  const name = typeof row.name === 'string' ? row.name : ''
  if (!name) return list
  const entry: Profile = { name, installedBundles: objects(row.installedBundles) }
  return [...list.filter(item => item.name !== name), entry].sort((a, b) => a.name.localeCompare(b.name))
}

function installedBundleLabel(bundle: Json, t: (key: DshCrateLocaleKey) => string): string {
  const name = String(bundle.name ?? 'unknown')
  const version = String(bundle.version ?? 'unknown')
  const location = bundle.active === true ? t('active') : t('installationAnchor')
  const official = bundle.official === true ? ` · ${t('officialBadge')}` : ''
  return `${name}@${version} · ${location}${official}`
}

export function splitOfficial(items: Json[]): { official: Json[]; user: Json[] } {
  const official: Json[] = []
  const user: Json[] = []
  for (const item of items) (item.official === true ? official : user).push(item)
  return { official, user }
}

export function PluginName({ name, official, t }: { name: string; official: boolean; t: (key: DshCrateLocaleKey) => string }) {
  return <span>{name}{official ? <span className={css.badge} data-kind="official">{t('officialBadge')}</span> : null}</span>
}

export function PluginGroup({ label, count, defaultOpen = true, t, children }: { label: string; count: number; defaultOpen?: boolean; t: (key: DshCrateLocaleKey) => string; children: ReactNode }) {
  const [open, setOpen] = useState(defaultOpen)
  if (count === 0) return null
  return <div className={css.group} data-open={open}>
    <div className={css.groupHead}>
      <strong>{label} · {count}</strong>
      <button className={css.groupToggle} type="button" aria-expanded={open} onClick={() => setOpen(value => !value)}>{open ? t('collapse') : t('expand')}</button>
    </div>
    {open ? <div className={css.groupBody}>{children}</div> : null}
  </div>
}

function ExportPlugins({ value, t }: { value: Json | undefined; t: (key: DshCrateLocaleKey) => string }) {
  if (value === undefined) return null
  const result = resultOf(value)
  const plugins = objects(result.plugins)
  if (plugins.length === 0) return null
  return <details className={css.inventory} data-field="exportPlugins">
    <summary>{t('exportPlugins')} · {plugins.length}</summary>
    {plugins.map((plugin, index) => {
      const bundle = isObject(plugin.bundle) ? plugin.bundle : {}
      const artifact = isObject(plugin.artifact) ? plugin.artifact : {}
      const runtime = isObject(plugin.runtime) ? plugin.runtime : {}
      const bundleLabel = bundle.enabled === true
        ? `${t('bundle')} #${String(bundle.order ?? '?')}`
        : t('notBundle')
      return <div className={css.inventoryItem} data-field="exportPlugin" key={`${String(plugin.name)}-${index}`}>
        <span>{pluginLabel(plugin)}</span>
        <span>{bundleLabel} · {String(artifact.mode ?? 'unknown')} · {String(runtime.source ?? 'unknown')}</span>
      </div>
    })}
  </details>
}

export async function request(action: string, body: Json = {}): Promise<Json> {
  return crateRequest(action, body)
}

async function toBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  let binary = ''
  const chunk = 0x8000
  for (let index = 0; index < bytes.length; index += chunk) binary += String.fromCharCode(...bytes.subarray(index, index + chunk))
  return btoa(binary)
}

function diagnosticOf(value: Json): Json | undefined {
  if (isObject(value.error)) return value.error
  const result = resultOf(value)
  return isObject(result.error) ? result.error : undefined
}

export function statusLabel(value: unknown, t: (key: DshCrateLocaleKey) => string): string {
  const labels: Record<string, DshCrateLocaleKey> = {
    PASS: 'statusPass', FAIL: 'statusFail', failed: 'statusFail', UNTESTED: 'statusUntested', DEGRADED: 'statusDegraded',
    UNKNOWN: 'statusUnknown', prepared: 'statusPrepared', ready: 'statusReady', READY: 'statusReady',
    BLOCKED: 'statusBlocked', BLOCKER: 'statusBlocked', NOT_READY: 'statusBlocked', WARNING: 'statusWarning', 'already-active': 'switchAlreadyActive',
    exported: 'exportSuccess', created: 'createSuccess', deleted: 'deleteSuccess',
    YES: 'statusYes', NO: 'statusNo', UNPROVEN: 'statusUnproven', excluded: 'statusExcluded', unsupported: 'statusUnsupported',
    portable: 'statusPortable', 'secret-name-only': 'statusSecretName',
  }
  const key = labels[String(value)]
  return key ? t(key) : String(value ?? t('statusUnknown'))
}

function FailureSummary({ value, t }: { value: Json; t: (key: DshCrateLocaleKey) => string }) {
  const summaries = failureSummaries(value, t)
  return summaries.length ? <div role="alert" data-field="failureSummary" className={css.finding}>
    {summaries.map(item => <div key={item.title}><strong className={css.error}>{item.title}</strong><div>{item.next}</div></div>)}
  </div> : null
}

function Report({ value, t, showFailure = true }: { value: Json | undefined; t: (key: DshCrateLocaleKey) => string; showFailure?: boolean }) {
  if (value === undefined) return null
  const result = resultOf(value)
  const findings = objects(result.findings)
  return <div className={css.report} data-status={String(result.status ?? 'UNKNOWN')}>
    <strong>{t('coreStatus')} · {statusLabel(result.status ?? value.status, t)}</strong>
    {findings.length ? <span>{t('findings')}: {findings.length}</span> : null}
    {showFailure ? <FailureSummary value={value} t={t} /> : null}
    <DetailsButton value={value} t={t} />
  </div>
}

function ImportPreview({ value, t, targetProfile, overwrite }: { value: Json; t: (key: DshCrateLocaleKey) => string; targetProfile?: string; overwrite: boolean }) {
  const result = resultOf(value)
  if (typeof result.canContinue !== 'boolean') return null
  const pack = isObject(result.pack) ? result.pack : {}
  const profile = isObject(pack.profile) ? pack.profile : {}
  const requiredPlugins = objects(result.requiredPlugins)
  const optionalPlugins = objects(result.optionalPlugins)
  const warningCount = typeof result.warningCount === 'number' ? result.warningCount : 0
  const environment = isObject(result.environment) ? result.environment : {}
  const secrets = isObject(result.secrets) ? result.secrets : {}
  const target = targetProfile?.trim() || String(result.targetProfile ?? profile.name ?? 'UNKNOWN')
  const safety = overwrite ? t('overwritePreview') : t('willNotOverwrite')
  return <div className={css.preview}>
    <strong>{t('importPreview')}</strong>
    {isObject(result.compatibility) ? <div data-field="hostAdaptation">{t('adaptedHost')}: {String(result.compatibility.from)} → {String(result.compatibility.to)}</div> : null}
    {!result.canContinue ? <div data-field="importBlocker">
      <strong>{t('importBlocked')}</strong>
      <FailureSummary value={value} t={t} />
    </div> : null}
    <div className={css.previewRow} data-field="targetProfile"><strong>{t('targetProfile')}</strong><span>{target}</span></div>
    <div className={css.previewRow} data-field="warningCount"><strong>{t('warningCount')}</strong><span>{warningCount}</span></div>
    <div className={css.previewRow} data-field="requiredPlugins"><strong>{t('requiredPlugins')}</strong><span>{requiredPlugins.length}</span></div>
    <div className={css.previewRow} data-field="optionalPlugins"><strong>{t('optionalPlugins')}</strong><span>{optionalPlugins.length}</span></div>
    <details><summary>{t('environment')}</summary><pre>{display(environment)}</pre></details>
    {isObject(pack.modelApi) && <details open><summary>{t('modelApi')}</summary><pre>{display(pack.modelApi)}</pre></details>}
    <div className={css.previewRow} data-field="requiredSecrets"><strong>{t('requiredSecrets')}</strong><span>{Array.isArray(secrets.required) ? secrets.required.join(', ') || t('none') : t('none')}</span></div>
    <div className={css.previewRow} data-field="missingSecrets"><strong>{t('missingSecrets')}</strong><span>{Array.isArray(secrets.missing) ? secrets.missing.join(', ') || t('none') : t('none')}</span></div>
    <div className={css.previewRow} data-field="coreDecision"><strong>{t('coreDecision')}</strong><span>{result.canContinue ? t('canProceed') : t('cannotProceed')}</span></div>
    <div className={css.previewRow} data-field="safety"><strong>{t('safety')}</strong><span>{safety}</span></div>
  </div>
}

function ImportSuccess({ value, t }: { value: Json | undefined; t: (key: DshCrateLocaleKey) => string }) {
  if (value === undefined) return null
  const result = resultOf(value)
  if (result.status !== 'prepared') return null
  const plan = isObject(result.plan) ? result.plan : {}
  const installed = objects(result.installedPlugins)
  const profileName = String(plan.profileName ?? 'UNKNOWN')
  const overwritten = plan.overwrite === true
  const skipped = objects(result.skippedPlugins)
  const reason = (code: unknown) => t(code === 'PLUGIN_OS_UNSUPPORTED' ? 'skipOS'
    : code === 'PLUGIN_DEPENDENCY_UNAVAILABLE' || code === 'PLUGIN_DEPENDENCY_INSTALL_FAILED' ? 'skipDependency'
    : typeof code === 'string' && (code.startsWith('BUNDLE_') || code.startsWith('PACKAGE_MANIFEST_') || code === 'PLUGIN_VERSION_MISMATCH') ? 'skipInvalid'
    : 'skipInstall')
  return <div className={skipped.length ? css.preview : css.success} data-field="importSuccess" role="status" tabIndex={-1}>
    <strong>{t(skipped.length ? 'importPartial' : 'importSuccess')}</strong>
    <div data-field="preparedProfile"><strong>{t('preparedProfile')}</strong> · {profileName}</div>
    {overwritten ? <div data-field="overwriteConfirmed">{t('overwritePreview')}</div> : null}
    <div data-field="installedPlugins"><strong>{t('installedPlugins')}</strong> · {installed.length}</div>
    {skipped.length ? <ul data-field="skippedPlugins">{skipped.map(row => <li key={String(row.name)}>{String(row.name)} · {t(row.retainedExisting ? 'retainedExisting' : 'skippedPlugin')} · {reason(row.reason)}</li>)}</ul> : null}
    {skipped.some(row => row.configurationPreserved) ? <p>{t('fallbackConfiguration')}</p> : null}
    <p>{t('runtimeNotVerified')}</p>
  </div>
}

function VerifyReport({ value, t }: { value: Json | undefined; t: (key: DshCrateLocaleKey) => string }) {
  if (value === undefined) return null
  const result = resultOf(value)
  const steps = objects(result.steps)
  const counts = steps.reduce<Record<string, number>>((all, step) => {
    const key = String(step.status ?? 'UNKNOWN'); all[key] = (all[key] ?? 0) + 1; return all
  }, {})
  return <div className={css.report} data-status={String(result.status ?? 'UNKNOWN')}>
    <strong>{t('coreStatus')} · {statusLabel(result.status, t)}</strong>
    <span>{t('stepCount')}: {steps.length}</span>
    <div className="dsh-crate-status-list">{Object.entries(counts).map(([status, count]) => <span key={status}>{statusLabel(status, t)} {count}</span>)}</div>
    <DetailsButton value={value} t={t} />
  </div>
}

function DownloadLink({ name, t, onStart }: { name: string; t: (key: DshCrateLocaleKey) => string; onStart: () => void }) {
  const href = '/dsh-crate/download?name=' + encodeURIComponent(name)
  const container = useRef<HTMLDivElement>(null)
  const pending = useRef<AbortController | null>(null)
  const [checking, setChecking] = useState(false)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const box = container.current
    if (failed && box?.contains(document.activeElement)) box.scrollIntoView({ block: 'nearest' })
  }, [failed])
  useEffect(() => () => {
    pending.current?.abort()
    pending.current = null
  }, [])
  const download = async () => {
    if (pending.current) return
    const controller = new AbortController()
    pending.current = controller
    onStart()
    setChecking(true)
    setFailed(false)
    const timer = window.setTimeout(() => controller.abort(), 15000)
    try {
      // 先检查文件占用，失败时保留当前预览。大归档仍由浏览器直接下载。
      const response = await fetch(href, { method: 'HEAD', cache: 'no-store', redirect: 'error', signal: controller.signal })
      if (!response.ok || !response.headers.get('content-disposition')?.startsWith('attachment')) throw Error()
      if (pending.current !== controller || controller.signal.aborted) return
      const link = document.createElement('a')
      link.href = href
      link.download = name
      link.click()
    } catch {
      if (pending.current === controller) setFailed(true)
    } finally {
      window.clearTimeout(timer)
      if (pending.current === controller) {
        pending.current = null
        setChecking(false)
      }
    }
  }
  return <div data-field="download" ref={container}>
    <a href={href} download={name} aria-busy={checking} aria-disabled={checking} aria-describedby={failed ? 'crate-download-error' : undefined} onClick={event => {
      event.preventDefault()
      void download()
    }}>{t(checking ? 'checkingDownload' : 'download')}</a>
    {failed ? <p className={css.error} role="alert" id="crate-download-error">{t('downloadUnavailable')}</p> : null}
  </div>
}

export function DshCratePage({ t, agentBridge }: PageProps) {
  const [detail, setDetail] = useState<{ value: unknown; key: number }>()
  const detailSequence = useRef(0)
  const openDetails = (value: unknown) => setDetail({ value, key: ++detailSequence.current })
  const [managerOpen, setManagerOpen] = useState(false)
  const [desktopMode, setDesktopMode] = useState<'single' | 'multi'>('single')
  const [tab, setTab] = useState<Tab>('export')
  const [subpage, setSubpage] = useState<'export-plugins' | 'runtime-plugins' | null>(null)
  const pageRoot = useRef<HTMLDivElement>(null)
  const subpageHeading = useRef<HTMLHeadingElement>(null)
  const returnFocus = useRef<HTMLElement | null>(null)
  const mainScroll = useRef(0)
  const scrollOwner = () => {
    let node = pageRoot.current?.parentElement
    while (node) {
      if (/(auto|scroll)/.test(getComputedStyle(node).overflowY)) return node
      node = node.parentElement
    }
    return document.scrollingElement as HTMLElement | null
  }
  const openSubpage = (page: 'export-plugins' | 'runtime-plugins') => {
    returnFocus.current = document.activeElement as HTMLElement
    mainScroll.current = scrollOwner()?.scrollTop ?? 0
    setSubpage(page)
  }
  const closeSubpage = () => setSubpage(null)
  useEffect(() => {
    const owner = scrollOwner()
    if (owner) owner.scrollTop = subpage ? 0 : mainScroll.current
    if (subpage) subpageHeading.current?.focus({ preventScroll: true })
    else returnFocus.current?.focus({ preventScroll: true })
  }, [subpage])
  const [profiles, setProfiles] = useState<Profile[]>([])
  const [readProfiles] = useState(() => createProfileReader(request))
  const [profile, setProfile] = useState('')
  const [choices, setChoices] = useState<ExportChoice[]>([])
  const [catalog, setCatalog] = useState<CatalogPlugin[]>([])
  const [catalogReady, setCatalogReady] = useState(false)
  const [modelCatalog, setModelCatalog] = useState<string[]>([])
  const [modelProviders, setModelProviders] = useState<string[]>([])
  const [keepWorkspacePaths, setKeepWorkspacePaths] = useState(false)
  const [compression, setCompression] = useState('fast')
  const [confirmReference, setConfirmReference] = useState(false)
  const [preset, setPreset] = useState('custom')
  const [secretNames, setSecretNames] = useState('')
  const [dataSelection, setDataSelection] = useState<Json[]>([])
  const [dataOwners, setDataOwners] = useState<Record<string, string>>({})
  const [dataKinds, setDataKinds] = useState<Record<string, string>>({})
  const [exportPlan, setExportPlan] = useState<Json>()
  const [reviewedSelection, setReviewedSelection] = useState('')
  const [downloadSelection, setDownloadSelection] = useState('')
  const [file, setFile] = useState<File>()
  const [packError, setPackError] = useState<'packTooLarge' | 'uploadTooLarge' | 'emptyPack'>()
  const [streamUpload, setStreamUpload] = useState(false)
  const fileFields = async (packFile: File) => streamUpload ? { packFile } : { packBase64: await toBase64(packFile) }
  const [report, setReport] = useState<Json>()
  const [history, setHistory] = useState<HistoryItem[]>([])
  const [historyLoad, setHistoryLoad] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [historyNotSaved, setHistoryNotSaved] = useState(false)
  const requestWithHistory = async (action: string, body: Json) => {
    const value = await request(action, body)
    if (isObject(value.history)) setHistoryNotSaved(value.history.code === 'HISTORY_WRITE_FAILED')
    return value
  }
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const [error, setError] = useState('')
  const [importMode, setImportMode] = useState<ImportMode>('new')
  const [compatibilityPolicy, setCompatibilityPolicy] = useState<'compatible' | 'strict'>('compatible')
  const [importTarget, setImportTarget] = useState('')
  const [replacement, setReplacement] = useState<Json>()
  const replacementId = typeof replacement?.id === 'string' ? replacement.id : undefined
  const choiceTarget = importMode === 'new' ? '' : importTarget
  useEffect(() => { setReplacement(undefined) }, [file, importMode, choiceTarget, compatibilityPolicy])
  const [deleteReport, setDeleteReport] = useState<Json>()
  const [switchPrompt, setSwitchPrompt] = useState<{ target: string; imported: boolean; partial: boolean; replace?: boolean }>()
  const [switchReport, setSwitchReport] = useState<Json>()
  const [openedLink, setOpenedLink] = useState<{name: string; url: string}>()
  const [runtime, setRuntime] = useState<Json>()
  const [runtimePlugins, setRuntimePlugins] = useState<Json[]>([])
  const [updatedAt, setUpdatedAt] = useState('')
  const [runtimeFilter, setRuntimeFilter] = useState({ ...emptyPluginFilter })
  const [toast, setToast] = useState<{ key: number; text: string }>()
  const toastSeq = useRef(0)
  const showToast = (text: string) => { toastSeq.current += 1; setToast({ key: toastSeq.current, text }) }
  const [createTarget, setCreateTarget] = useState('')
  const [newProfileDialogOpen, setNewProfileDialogOpen] = useState(false)
  const [newProfileDraft, setNewProfileDraft] = useState('')
  const [newProfileDialogError, setNewProfileDialogError] = useState('')
  const importButton = useRef<HTMLButtonElement>(null)
  const importFocus = useRef<'button' | 'result' | null>(null)
  const deletedRow = useRef<number | null>(null)
  useEffect(() => {
    if (busy || deletedRow.current === null) return
    const index = deletedRow.current
    deletedRow.current = null
    // 删除按钮已随原行消失。用户在等待期间移走了焦点时，保留新位置。
    if (!managerOpen || subpage || document.activeElement !== document.body) return
    const names = pageRoot.current?.querySelectorAll<HTMLElement>('[data-field="environmentName"]')
    const next = names?.[Math.min(index, names.length - 1)]
      ?? pageRoot.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
    next?.focus({ preventScroll: true })
    next?.scrollIntoView({ block: 'nearest' })
  }, [busy, managerOpen, profiles, subpage])
  const cancelNewProfile = () => {
    importFocus.current = 'button'
    setNewProfileDialogOpen(false)
  }
  const cancelSwitch = () => {
    if (switchPrompt?.imported) {
      importFocus.current = 'result'
      setToast(undefined)
    }
    setSwitchPrompt(undefined)
  }
  // 成功后导入按钮已禁用。等确认框卸载，再让读屏和键盘从导入结果继续。
  useEffect(() => {
    if (newProfileDialogOpen || switchPrompt || !importFocus.current) return
    const result = importFocus.current === 'result'
    importFocus.current = null
    const control = result ? pageRoot.current?.querySelector<HTMLElement>('[data-field="importSuccess"]') : importButton.current
    const target = control ?? pageRoot.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
    target?.focus({ preventScroll: true })
    target?.scrollIntoView({ block: result ? 'start' : 'nearest' })
  }, [newProfileDialogOpen, switchPrompt])
  useEffect(() => { if (error) openDetails(errorReport(error)) }, [error])

  const selectedProfile = useMemo(() => profiles.find(item => item.name === profile), [profiles, profile])
  const installedBundles = selectedProfile?.installedBundles ?? []
  const exportBundles = installedBundles.filter(bundle => bundle.active === true)
  const conflictBundles = installedBundles.filter(bundle => bundle.conflict === true)
  const exportNames = choices.filter(row => row.included).map(row => row.name)
  const requiredSecrets = [...new Set(secretNames.split(/[\s,]+/).filter(Boolean))]
  const invalidSecretNames = requiredSecrets.some(name => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
  const exportBody = {
    requestVersion: 2, profileName: profile, preset, dataSelection, requiredSecrets,
    compression, plugins: choices, modelProviders, keepWorkspacePaths,
  }
  const exportSignature = JSON.stringify(exportBody)
  const previewExport = async () => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true); setError(''); setDownloadSelection('')
    try {
      const value = await request('export-plan', exportBody)
      if (value.status === 'failed') { openDetails(value); setReviewedSelection(''); return }
      if (typeof resultOf(value).planId !== 'string') throw new Error(t('catalogUnavailable'))
      if (!Number.isInteger(resultOf(value).workspacePathsRemoved)) throw new Error(t('workspaceCheckUnavailable'))
      setExportPlan(resultOf(value))
      setReviewedSelection(exportSignature)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
      setReviewedSelection('')
    } finally { busyRef.current = false; setBusy(false) }
  }
  useEffect(() => {
    setDataSelection([]); setDataOwners({}); setDataKinds({}); setSecretNames('')
    setKeepWorkspacePaths(false); setDownloadSelection('')
    setExportPlan(undefined); setReviewedSelection('')
  }, [profile])
  useEffect(() => {
    let disposed = false
    setChoices([]); setCatalog([]); setCatalogReady(false)
    setModelCatalog([]); setModelProviders([])
    setConfirmReference(false)
    if (profile) void request('export-catalog', { profileName: profile }).then(value => {
      if (disposed) return
      const result = resultOf(value)
      if (value.status === 'failed' || result.requestVersion !== 2) { openDetails(value); return }
      const items = objects(result.plugins) as unknown as CatalogPlugin[]
      setCatalog(items)
      setModelCatalog(Array.isArray(result.modelProviders) ? result.modelProviders.filter((name): name is string => typeof name === 'string') : [])
      setChoices(items.map(item => ({ name: item.name, included: true, selection: { kind: 'installed' }, artifactMode: 'embedded', activateOnImport: item.active })))
      setCatalogReady(true)
    }).catch(error => { if (!disposed) setError(String(error)) })
    return () => { disposed = true }
  }, [profile])
  useEffect(() => { setConfirmReference(false) }, [exportSignature])
  const canImport = isObject(report?.result) && report.result.canContinue === true
  const currentRuntimeProfile = typeof runtime?.currentProfile === 'string' ? runtime.currentProfile : ''
  const openedNames = Array.isArray(runtime?.openedProfiles) ? runtime.openedProfiles.filter((name): name is string => typeof name === 'string') : []
  const inactiveImportProfiles = profiles.filter(item => item.name !== currentRuntimeProfile && !openedNames.includes(item.name))
  const importableProfiles = profiles.filter(item => !openedNames.includes(item.name) && (item.name !== currentRuntimeProfile || runtime?.desktopMaintenanceConfigured === true))
  const existingImportTarget = currentRuntimeProfile && importableProfiles.some(item => item.name === importTarget) ? importTarget : ''
  const maintenanceTarget = !!existingImportTarget && existingImportTarget === currentRuntimeProfile
  const maintenanceImport = async () => {
    if (!file || !maintenanceTarget || !window.confirm(`${t('maintenanceConfirm')}\n\n${existingImportTarget} · ${t(importMode === 'overwrite' ? 'overwriteProfile' : importMode === 'add' ? 'incrementalAdd' : 'incrementalUpdate')}`)) return
    setBusy(true)
    try {
      const value = await requestWithHistory('import', { replacementId, targetProfile: existingImportTarget, ...await fileFields(file), compatibilityPolicy, confirmMaintenance: true,
        ...(importMode === 'overwrite' ? { overwrite: true, confirmOverwrite: true } : { incremental: importMode }) })
      setReport(value)
      if (value.status === 'failed') openDetails(value)
      else showToast(t('maintenanceScheduled'))
    } catch (error) {
      const failure = requestFailure(error)
      setReport(failure); openDetails(failure)
      showToast(t(failure.status === 'UNKNOWN' ? 'importOutcomeUnknown' : 'error'))
    }
    finally { setBusy(false) }
  }
  const changeImportMode = (mode: ImportMode) => {
    setImportMode(mode); setReport(undefined); setError(''); setToast(undefined)
  }
  const incrementalResult = (value: Json) => {
    setReport(value)
    if (value.status === 'UNKNOWN' || value.status === 'failed' || resultOf(value).status === 'failed' || resultOf(value).status === 'FAIL') {
      openDetails(value); showToast(t(value.status === 'UNKNOWN' ? 'importOutcomeUnknown' : 'error'))
    } else if (resultOf(value).status === 'prepared') {
      setSwitchPrompt({ target: existingImportTarget, imported: true, partial: resultOf(value).completionStatus === 'DEGRADED' })
      showToast(`${t(resultOf(value).completionStatus === 'DEGRADED' ? 'importPartial' : 'importSuccess')} ${existingImportTarget}`)
      void refreshAfterImport()
    }
  }

  const refreshAfterImport = async () => {
    try { await loadProfiles(); return true }
    catch (caught) {
      const feedback = followUpFailure(caught)
      setSwitchReport(feedback); setError(JSON.stringify(feedback)); return false
    }
  }
  const loadProfiles = async () => {
    const value = await readProfiles()
    if (!value) return
    const rows = objects(value.profiles).map(item => ({
      name: String(item.name ?? ''),
      installedBundles: objects(item.installedBundles),
    }))
    const runtimeValue = isObject(value.runtime) ? value.runtime : undefined
    setProfiles(rows)
    setStreamUpload(value.streamUploadVersion === 1)
    setProfile(current => (rows.some(item => item.name === current) ? current : rows[0]?.name || ''))
    if (runtimeValue) {
      setRuntime(runtimeValue)
      if (isObject(runtimeValue.desktopLastResult) && runtimeValue.desktopLastResult.status === 'failed') setSwitchReport({ status: 'failed', error: runtimeValue.desktopLastResult })
    }
    setRuntimePlugins(objects(value.runtimePlugins))
    setUpdatedAt(new Date().toLocaleTimeString())
  }
  useEffect(() => {
    void loadProfiles().catch(caught => setError(caught instanceof Error ? caught.message : String(caught)))
  }, [])
  useEffect(() => {
    busyRef.current = busy
  }, [busy])
  const loadProfilesRef = useRef<() => Promise<void>>(() => Promise.resolve())
  const feedbackRef = useRef({ report, error })
  useEffect(() => {
    loadProfilesRef.current = loadProfiles
    feedbackRef.current = { report, error }
  })
  // Keep the Profile/bundle list fresh without a manual reload: poll while
  // the section is mounted and refresh when the tab regains focus. Operations
  // that are in flight are left alone so polling cannot interrupt them.
  useEffect(() => {
    let disposed = false
    const refresh = () => {
      if (disposed || busyRef.current) return
      void loadProfilesRef.current().catch(caught => {
        const previous = feedbackRef.current
        // Background refresh must not replace an import's outcome or reopen its report.
        if (previous.report?.status === 'UNKNOWN' || errorReport(previous.error).scope === 'post-import') return
        if (previous.report && resultOf(previous.report).status === 'prepared') {
          const feedback = followUpFailure(caught)
          setSwitchReport(feedback); setError(JSON.stringify(feedback))
        } else setError(caught instanceof Error ? caught.message : String(caught))
      })
    }
    const onVisibility = () => { if (document.visibilityState === 'visible') refresh() }
    const timer = window.setInterval(refresh, 10000)
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      disposed = true
      window.clearInterval(timer)
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])
  useEffect(() => {
    if (tab !== 'history') return
    let active = true
    setHistoryLoad('loading')
    void request('history').then(value => {
      if (!active) return
      if (value.status !== 'ok' || !Array.isArray(value.history)) { setHistoryLoad('failed'); return }
      setHistory(objects(value.history) as HistoryItem[])
      setHistoryLoad('ready')
    }).catch(() => { if (active) setHistoryLoad('failed') })
    return () => { active = false }
  }, [tab])

  const run = async (action: string, body: Json) => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true); setError('')
    if (action === 'export') {
      // 提交后预览令牌即被占用。再次导出须重新预览，下载可单独重试。
      setReviewedSelection(''); setDownloadSelection('')
    }
    try {
      const value = await requestWithHistory(action, { ...body, ...(action === 'inspect' || action === 'import' ? { compatibilityPolicy } : {}) })
      setReport(value)
      const result = resultOf(value)
      const profileLabel = String(body.profileName ?? '')
      if (value.status === 'failed' || result.status === 'failed' || result.status === 'FAIL') {
        openDetails(value); showToast(t('error'))
      } else if (action === 'export' && typeof value.downloadName === 'string') {
        setDownloadSelection(exportSignature)
        showToast(`${t('exportSuccess')} ${profileLabel}`.trim())
      } else if (action === 'inspect') {
        showToast(result.canContinue === false ? t('cannotProceed') : t('inspectSuccess'))
      } else if (action === 'verify' && value.success !== true) {
        showToast(`${t('verifyFinished')} ${profileLabel} · ${statusLabel(result.status, t)}`.trim())
      }
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught)
      setError(message)
      showToast(t('error'))
    }
    finally { busyRef.current = false; setBusy(false) }
  }
  const createSelectedProfile = async () => {
    const target = createTarget.trim()
    if (!target) { showToast(t('profileNameRequired')); return }
    if (profiles.some(item => item.name === target)) { showToast(t('profileNameExists')); return }
    setBusy(true); setError('')
    try {
      const value = await requestWithHistory('create-profile', { profileName: target })
      if (value.status === 'failed') {
        openDetails(value); showToast(t('error'))
      } else {
        setCreateTarget('')
        await loadProfiles()
        showToast(`${t('createSuccess')} ${target}`)
      }
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught)
      setError(message)
      showToast(t('error'))
    } finally { busyRef.current = false; setBusy(false) }
  }
  const deleteSelectedProfile = async (target: string) => {
    if (!target || busyRef.current || target === currentRuntimeProfile) return
    if (!window.confirm(`${t('deleteProfileWarning')}\n\n${target}`)) return
    setBusy(true); setError('')
    try {
      const value = await requestWithHistory('delete-profile', { profileName: target, confirmDelete: true })
      setDeleteReport(value)
      if (value.status === 'failed') {
        openDetails(value); showToast(t('error'))
      } else {
        await loadProfiles()
        deletedRow.current = profiles.findIndex(item => item.name === target)
        showToast(`${t('deleteSuccess')} ${target}`)
      }
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught)
      setError(message)
      showToast(t('error'))
    } finally { busyRef.current = false; setBusy(false) }
  }
  const desktopOperation = async (target: string, operation: 'switch' | 'default' | 'replace', makeDefault = false) => {
    if (busyRef.current) return
    busyRef.current = true; setBusy(true); setError(''); setSwitchPrompt(undefined)
    try {
      const value = await request('desktop-control', { profileName: target, operation, makeDefault, confirmDesktop: true })
      setSwitchReport(value)
      if (value.status === 'failed') { openDetails(value); showToast(t('error')) }
      else if (operation === 'default') { await loadProfiles(); showToast(t('setDefaultEnvironment')) }
      else showToast(t('desktopOperationPending'))
    } catch (caught) { setError(String(caught)) }
    finally { busyRef.current = false; setBusy(false) }
  }
  const switchSelectedProfile = async (target: string) => {
    if (!target || busyRef.current) return
    setSwitchPrompt(undefined)
    if (target === currentRuntimeProfile) {
      // Switching to the Profile that is already running is a no-op: the
      // requested end state already holds, so report it as a benign result.
      setSwitchReport({ status: 'ok', result: { status: 'already-active', profileName: target, message: `Profile is already active: ${target}`, impact: 'The current DSH process was not changed; the requested Profile is already running.', canContinue: true } })
      showToast(`${t('switchAlreadyActive')} ${target}`)
      return
    }
    busyRef.current = true
    setBusy(true); setError(''); setSwitchReport(undefined)
    try {
      const scheduled = await requestWithHistory('switch-profile', { profileName: target, confirmSwitch: true })
      if (resultOf(scheduled).status === 'opened') {
        const result = resultOf(scheduled)
        const url = new URL(String(result.url))
        if (url.hostname !== '127.0.0.1' || !['http:', 'https:'].includes(url.protocol) || result.profileName !== target) throw Error(t('switchIdentityMismatch'))
        setOpenedLink({ name: target, url: url.href })
        window.open(url.href, '_blank', 'noopener,noreferrer')
        setSwitchReport({ status: 'ok', result: { status: 'ready', profileName: target, message: t('environmentOpened') } })
        await loadProfiles(); showToast(t('environmentOpened')); return
      }
      if (scheduled.status === 'failed') { setSwitchReport(scheduled); openDetails(scheduled); showToast(t('error')); return }
      if (resultOf(scheduled).status === 'already-active') { await loadProfiles(); setSwitchReport(scheduled); showToast(t('switchAlreadyActive')); return }
      const operationId = typeof scheduled.operationId === 'string' ? scheduled.operationId : ''
      let last: Json = scheduled
      setSwitchReport(scheduled)
      if (!operationId) { setSwitchReport({ status: 'failed', error: { code: 'SWITCH_REPORT_MISSING', stage: 'scheduling', message: 'Switch operation did not return an operation ID.' } }); showToast(t('error')); return }
      for (let attempt = 0; attempt < 200; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 500))
        try {
          const value = await request('switch-status', { operationId })
          last = value
          const result = resultOf(value)
          if (result.status === 'ready' || result.status === 'failed') break
        } catch {
          // The old DSH process is expected to disappear briefly before the new one binds.
        }
      }
      let result = resultOf(last)
      if (result.status !== 'ready' && result.status !== 'failed') {
        last = { status: 'failed', error: { code: 'SWITCH_STATUS_TIMEOUT', message: t('switchTimedOut'), operationId, targetProfile: target } }
        result = { status: 'failed' }
      }
      if (result.status === 'ready') {
        const refreshed = await request('profiles')
        if (!isObject(refreshed.runtime) || refreshed.runtime.currentProfile !== target) throw Error(t('switchIdentityMismatch'))
        await loadProfiles()
        setSwitchReport(last)
        showToast(`${t('switchSuccess')} ${target}`)
      } else if (result.status === 'failed') {
        setSwitchReport(last); openDetails(last); showToast(t('error'))
      }
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught)
      const failure = { status: 'failed', error: { message, targetProfile: target } }
      setSwitchReport(failure); openDetails(failure)
      setError(message)
      showToast(t('error'))
    } finally { busyRef.current = false; setBusy(false) }
  }
  const closeEnvironment = async (target: string) => {
    if (busyRef.current || !window.confirm(`${t('closeEnvironmentWarning')}\n\n${target}`)) return
    busyRef.current = true; setBusy(true)
    try {
      const value = await request('close-profile', { profileName: target, confirmClose: true })
      if (value.status === 'failed') { openDetails(value); return }
      if (openedLink?.name === target) setOpenedLink(undefined)
      await loadProfiles()
    } catch (caught) { setError(String(caught)) }
    finally { busyRef.current = false; setBusy(false) }
  }
  const importPack = async () => {
    if (!file) return
    if (importMode === 'new') {
      const packResult = resultOf(report ?? {})
      const pack = isObject(packResult.pack) ? packResult.pack : {}
      const packProfile = isObject(pack.profile) ? pack.profile : {}
      setNewProfileDraft(importTarget.trim() || String(packProfile.name ?? ''))
      setNewProfileDialogError('')
      setToast(undefined)
      setNewProfileDialogOpen(true)
      return
    }
    const target = existingImportTarget
    if (!target) { setError(t('noProfiles')); return }
    if (!window.confirm(`${t('overwriteWarning')}\n\n${target}`)) { showToast(t('overwriteCanceled')); return }
    setBusy(true); setError('')
    try {
      const value = await requestWithHistory('import', { replacementId, ...await fileFields(file), targetProfile: target, overwrite: true, confirmOverwrite: true, compatibilityPolicy })
      setReport(value)
      if (value.status === 'failed' || !(isObject(value.result) && value.result.status === 'prepared')) {
        openDetails(value); showToast(t('error'))
      } else {
        await refreshAfterImport()
        setProfiles(current => isObject(value.profile) ? upsertProfileRow(current, value.profile) : current)
        setSwitchPrompt({ target: typeof resultOf(value).profileName === 'string' ? String(resultOf(value).profileName) : target, imported: true, partial: resultOf(value).completionStatus === 'DEGRADED' })
        showToast(`${t(resultOf(value).completionStatus === 'DEGRADED' ? 'importPartial' : 'importOverwritten')} ${target}`)
      }
    } catch (caught) {
      const failure = requestFailure(caught)
      setReport(failure); setError(JSON.stringify(failure))
      showToast(t(failure.status === 'UNKNOWN' ? 'importOutcomeUnknown' : 'error'))
    } finally { busyRef.current = false; setBusy(false) }
  }
  const confirmNewProfileImport = async () => {
    if (!file) return
    const target = newProfileDraft.trim()
    if (!target) { setNewProfileDialogError(t('profileNameRequired')); return }
    if (!isSafeProfileName(target)) { setNewProfileDialogError(t('profileNameInvalid')); return }
    if (profiles.some(item => item.name === target)) { setNewProfileDialogError(t('profileNameExists')); return }
    setImportTarget(target)
    setNewProfileDialogOpen(false)
    setNewProfileDialogError('')
    setBusy(true); setError('')
    try {
      const value = await requestWithHistory('import', { replacementId, ...await fileFields(file), targetProfile: target, overwrite: false, confirmOverwrite: false, compatibilityPolicy })
      setReport(value)
      if (value.status === 'failed' || !(isObject(value.result) && value.result.status === 'prepared')) {
        openDetails(value); showToast(t('error'))
      } else {
        await refreshAfterImport()
        setProfiles(current => isObject(value.profile) ? upsertProfileRow(current, value.profile) : current)
        setProfile(target)
        setSwitchPrompt({ target: typeof resultOf(value).profileName === 'string' ? String(resultOf(value).profileName) : target, imported: true, partial: resultOf(value).completionStatus === 'DEGRADED' })
        showToast(`${t(resultOf(value).completionStatus === 'DEGRADED' ? 'importPartial' : 'importSuccess')} ${target}`)
      }
    } catch (caught) {
      const failure = requestFailure(caught)
      setReport(failure); setError(JSON.stringify(failure))
      showToast(t(failure.status === 'UNKNOWN' ? 'importOutcomeUnknown' : 'error'))
    } finally { busyRef.current = false; setBusy(false) }
  }
  const inspectFile = async (nextFile: File | undefined) => {
    const fields = { replacementId: nextFile === file ? replacementId : undefined,
      choiceMode: importMode, ...(importMode === 'new' ? {} : { targetProfile: importTarget }) }
    let issue: typeof packError
    if (nextFile) {
      if (!nextFile.size) issue = 'emptyPack'
      else if (streamUpload && nextFile.size > MAX_UPLOAD_BYTES) issue = 'uploadTooLarge'
      else if (!streamUpload && !packRequestFits(nextFile.size, { ...fields, compatibilityPolicy, action: 'inspect' })) issue = 'packTooLarge'
    }
    setPackError(issue)
    setFile(issue ? undefined : nextFile); setReport(undefined); setError(''); setToast(undefined)
    if (!nextFile || issue) return
    await run('inspect', { ...fields, ...await fileFields(nextFile) })
  }
  const prepareVersions = async (choices: Json[]) => {
    if (!file || busyRef.current) return
    busyRef.current = true; setBusy(true)
    try {
      const upload = await fileFields(file)
      const scope = { choiceMode: importMode, compatibilityPolicy, ...(importMode === 'new' ? {} : { targetProfile: importTarget }) }
      const prepared = await request('prepare-import-versions', { ...upload, ...scope, choices, profileName: currentRuntimeProfile || profile })
      if (prepared.status === 'failed' || typeof prepared.replacementId !== 'string') { openDetails(prepared); return }
      setReplacement({ ...resultOf(prepared), id: prepared.replacementId }); setReport(undefined)
      const checked = await request('inspect', { ...upload, ...scope, replacementId: prepared.replacementId })
      setReport(checked)
      if (checked.status === 'failed') openDetails(checked)
    } catch (error) { setReport(undefined); openDetails({ status: 'failed', error: { message: String(error) } }) }
    finally { busyRef.current = false; setBusy(false) }
  }
  const input = <label className={css.label}>{t('choosePack')}
    <input className={css.file} type="file" accept=".dshcrate,application/zip" disabled={busy} aria-invalid={!!packError}
      aria-describedby={packError ? 'crate-pack-size-error' : undefined} onChange={event => { void inspectFile(event.target.files?.[0]) }} />
    {packError && <span className={css.error} id="crate-pack-size-error" role="alert">{t(packError)}</span>}
  </label>
  const profileSelect = <label className={css.label}>{t('profile')}<select aria-label={t('profile')} className={css.select} value={profile} disabled={busy} onChange={event => {
    if (choices.some(row => row.selection.kind === 'registry' || !row.included) && !window.confirm(t('discardExportDraft'))) return
    setProfile(event.target.value)
  }}>{profiles.map(item => <option key={item.name} value={item.name}>{item.name}</option>)}</select></label>
  const profileManager = <details id="crate-profile-manager" className={css.inventory} data-field="profileManagement" open={managerOpen} hidden={!managerOpen}>
    <summary>{t('profileManagement')}</summary>
    {managerOpen && runtime?.desktopInstancesConfigured === true ? <DesktopInstances t={t} sources={inactiveImportProfiles.map(item => item.name)} onMode={setDesktopMode} onError={openDetails} /> : null}
    {openedNames.length > 0 ? <section data-field="webInstances"><strong>Web</strong>{openedNames.map(name => <div key={name} className="dsh-crate-environment-row"><span>{name}</span><button className="dsh-crate-secondary" disabled={busy} onClick={() => void closeEnvironment(name)}>{t('closeEnvironment')}</button></div>)}</section> : null}
    <span className={css.muted}>{t('currentRunningProfile')}: {currentRuntimeProfile || t('none')}</span>
    <div data-field="environmentList">
      {profiles.map(item => <div key={item.name} className="dsh-crate-environment-row" data-environment={item.name}>
        <div><strong data-field="environmentName" tabIndex={-1}>{item.name}</strong>{item.name === currentRuntimeProfile ? <span className={css.muted}> · {t('currentRunningProfile')}</span> : openedNames.includes(item.name) ? <span className={css.muted}> · {t('openedState')}</span> : null}{runtime?.desktopRestartConfigured === true && runtime.defaultProfile === item.name ? <span className={css.muted}> · {t('defaultEnvironment')}</span> : null}</div>
        <div className="dsh-crate-environment-actions">
          {desktopMode === 'single' ? <button className="dsh-crate-secondary" type="button" disabled={busy || item.name === currentRuntimeProfile} onClick={() => setSwitchPrompt({ target: item.name, imported: false, partial: false })}>{t(item.name === currentRuntimeProfile ? 'active' : runtime?.desktopRestartConfigured === true ? 'restartDesktop' : runtime?.openConfigured === true ? 'openEnvironment' : 'switchNow')}</button> : null}
          {runtime?.desktopRestartConfigured === true ? <details><summary>{t('desktopMore')}</summary>
            {runtime?.openConfigured === true ? <button className="dsh-crate-secondary" type="button" disabled={busy || item.name === currentRuntimeProfile || openedNames.includes(item.name)} onClick={() => { if (window.confirm(`${t('openWebConfirm')}\n\n${item.name}`)) void switchSelectedProfile(item.name) }}>{t('openWeb')}</button> : null}
            <button className="dsh-crate-secondary" type="button" disabled={busy || runtime.defaultProfile === item.name} onClick={() => void desktopOperation(item.name, 'default')}>{t('setDefaultEnvironment')}</button>
            <button className="dsh-crate-secondary" type="button" disabled={busy || item.name === 'desktop' || openedNames.includes(item.name)} onClick={() => setSwitchPrompt({ target: item.name, imported: false, partial: false, replace: true })}>{t('replaceDesktop')}</button>
          </details> : null}
          <button className="dsh-crate-secondary" type="button" disabled={busy || !currentRuntimeProfile || item.name === currentRuntimeProfile || openedNames.includes(item.name)} onClick={() => void deleteSelectedProfile(item.name)}>{t('deleteProfile')}</button>
        </div>
      </div>)}
    </div>
    <details className="dsh-crate-create-environment"><summary>{t('createProfile')}</summary>
    <label className={css.label}>{t('createProfile')}<input className={css.file} value={createTarget} placeholder={t('createProfilePlaceholder')} onChange={event => setCreateTarget(event.target.value)} /></label>
    <span className={css.muted}>{t('createProfileHint')}</span>
    <button className={css.button} type="button" disabled={busy || !createTarget.trim()} onClick={() => void createSelectedProfile()}>{busy ? t('createPending') : t('createProfile')}</button>
    </details>
    {switchReport ? <Report value={switchReport} t={t} /> : null}
    {deleteReport ? <Report value={deleteReport} t={t} /> : null}
  </details>

  return <ReportContext.Provider value={openDetails}><div ref={pageRoot} className={css.section}>
    <style>{STYLE + DESIGN_STYLE}</style>
    <div className="dsh-crate-page" hidden={subpage !== null}>
    <header className="dsh-crate-header">
      <div className="dsh-crate-brand"><CrateIcon name="cube" /><div><h2 className={css.heading}>{t('title')}</h2><p className={css.intro}>{t('intro')}</p></div></div>
      {profiles.length > 0 ? <button className="dsh-crate-manage" type="button" aria-expanded={managerOpen} aria-controls="crate-profile-manager" onClick={() => setManagerOpen(value => !value)}>{t('profileManagement')}</button> : null}
    </header>
    {profiles.length > 0 ? profileManager : null}
    <SetupStatus t={t} onError={openDetails} />
    {isObject(runtime?.desktopLastResult) && runtime.desktopLastResult.stage === 'maintenance' ? <div data-field="maintenanceResult"><p>{String(runtime.desktopLastResult.message || '')}</p><Report value={runtime.desktopLastResult} t={t} /></div> : null}
    <div className={css.tabs} role="tablist">
      {(['export', 'import', 'inspect', 'verify', 'history'] as Tab[]).map(item => <button key={item} className={css.tab} data-active={tab === item} type="button" role="tab" aria-selected={tab === item} onClick={() => setTab(item)}>{t(item)}</button>)}
    </div>
    {historyNotSaved && tab !== 'history' ? <p className={css.error} role="alert" data-field="historyNotSaved">{t('historyNotSaved')}</p> : null}
    {error ? <div><FailureSummary value={errorReport(error)} t={t} /><DetailsButton value={errorReport(error)} t={t} /></div> : null}
    {tab === 'export' ? <div className={css.form}>
      {profiles.length === 0 ? <p className={css.muted}>{t('noProfiles')}</p> : <>
        <h3 className="dsh-crate-section-title">{t('exportHeading')}</h3>
        <div className="dsh-crate-environment">{profileSelect}{profile === currentRuntimeProfile ? <span className="dsh-crate-running"><i aria-hidden="true" />{t('currentRunningProfile')}</span> : null}</div>
        <div className="dsh-crate-page-links">
          <button type="button" className="dsh-crate-page-link" data-field="exportPluginsEntry" disabled={busy} onClick={() => openSubpage('export-plugins')}>
            <span>{t('exportSelection')}</span><span className="dsh-crate-count">{choices.filter(row => row.included).length}/{choices.length}</span><span aria-hidden="true">›</span>
          </button>
          <button type="button" className="dsh-crate-page-link" data-field="runtimePluginsEntry" onClick={() => openSubpage('runtime-plugins')}>
            <span>{t('runtimePlugins')}</span><span className="dsh-crate-count">{runtimePlugins.length}</span><span aria-hidden="true">›</span>
          </button>
        </div>
        <label className={css.label}>{t('compression')}<select aria-label={t('compression')} className={css.select} disabled={busy} value={compression} onChange={event => setCompression(event.target.value)}>
          <option value="fast">{t('compressionFast')}</option><option value="compact">{t('compressionCompact')}</option>
        </select></label>
        {conflictBundles.length > 0 ? <div className={css.inventory} data-field="conflictBundles"><strong>{t('conflictBundles')}</strong>{conflictBundles.map(bundle => <div className={css.inventoryItem} key={`conflict-${String(bundle.name)}`}><span>{installedBundleLabel(bundle, t)}</span><span className={css.conflict}>{t('conflictWarning')}</span></div>)}</div> : null}
        <details><summary>{t('advanced')}</summary>
        <label className="dsh-crate-preset">{t('exportPreset')} <select className={css.select} value={preset} disabled={busy} onChange={event => {
          const value = event.target.value
          setPreset(value)
          if (value !== 'custom') setChoices(rows => rows.map(row => ({ ...row, artifactMode: value === 'freeze' ? 'embedded' : 'reference-only' })))
        }}><option value="share">{t('sharePreset')}</option><option value="freeze">{t('freezePreset')}</option><option value="custom">{t('customPreset')}</option></select></label>
        {modelCatalog.length > 0 && <fieldset><legend>{t('modelApi')}</legend>{modelCatalog.map(name => <label key={name}><input type="checkbox" checked={modelProviders.includes(name)} disabled={busy} onChange={event => setModelProviders(current => event.target.checked ? [...current, name] : current.filter(item => item !== name))} />{name}</label>)}</fieldset>}
        <label><input type="checkbox" checked={keepWorkspacePaths} disabled={busy} aria-describedby="crate-workspace-hint"
          onChange={event => {
            setKeepWorkspacePaths(event.target.checked)
            setExportPlan(undefined); setReviewedSelection(''); setDownloadSelection('')
          }} /> {t('keepWorkspacePaths')}</label>
        <p className={css.muted} id="crate-workspace-hint">{t('workspacePathsHint')}</p>
        <label className={css.label}>{t('requiredSecrets')}
          <input className={css.file} value={secretNames} disabled={busy} autoComplete="off" spellCheck={false} aria-describedby="crate-secret-hint" aria-invalid={invalidSecretNames} onChange={event => setSecretNames(event.target.value)} />
        </label>
        <p className={css.muted} id="crate-secret-hint">{t('secretNamesHint')}</p>
        {invalidSecretNames ? <p className={css.error} role="alert">{t('invalidSecretNames')}</p> : null}</details>
        {exportPlan ? <div className={css.inventory} data-field="exportPreview">
          <SizePreview value={exportPlan.sizePreview} stale={reviewedSelection !== exportSignature} exported={downloadSelection === exportSignature} t={t} />
          {keepWorkspacePaths || Number(exportPlan.workspacePathsRemoved) > 0
            ? <strong data-field="workspacePaths">{t(keepWorkspacePaths ? 'workspacePathsKept' : 'workspacePathsRemoved')}</strong>
            : null}
          {isObject(exportPlan.modelApi) && <details open><summary>{t('modelApi')}</summary><pre>{display(exportPlan.modelApi)}</pre></details>}
          {Array.isArray(exportPlan.requiredSecrets) && exportPlan.requiredSecrets.length > 0 ? <><strong>{t('requiredSecrets')}</strong><span data-field="reviewedSecrets">{exportPlan.requiredSecrets.join(', ')}</span></> : null}
          <details><summary>{t('portableData')} · {objects(exportPlan.dataInventory).length}</summary><p>{t('privacyReview')}</p>
          {objects(exportPlan.dataInventory).map((item, index) => {
            const path = typeof item.path === 'string' ? item.path : ''
            const conversation = item.kind === 'conversation'
            const chosen = dataSelection.some(row => row.path === path)
            const owner = conversation ? '@deepseek-ai/dsh-session-persistence-jsonl' : dataOwners[path] || ''
            const selectable = item.selectable === true || item.classification === 'portable'
            return <div className={css.inventoryItem} key={path || index}>
              {selectable ? <input type="checkbox" aria-label={path} disabled={busy || !owner} checked={chosen} onChange={event => {
                setDataSelection(current => event.target.checked
                  ? [...current.filter(row => row.path !== path), { path, owner, kind: conversation ? 'conversation' : dataKinds[path] || 'plugin-data' }]
                  : current.filter(row => row.path !== path))
              }} /> : null}
              <span>{path || String(item.name ?? '')} · {statusLabel(item.classification, t)}</span>
              {selectable && !conversation ? <>
                <select className={css.select} aria-label={path + ' ' + t('dataOwner')} disabled={busy || chosen} value={owner} onChange={event => setDataOwners(current => ({ ...current, [path]: event.target.value }))}>
                  <option value="">{t('chooseOwner')}</option>{objects(exportPlan.plugins).map(plugin => <option key={String(plugin.name)} value={String(plugin.name)}>{String(plugin.name)}</option>)}
                </select>
                <select className={css.select} aria-label={path + ' ' + t('dataKind')} disabled={busy || chosen} value={dataKinds[path] || 'plugin-data'} onChange={event => setDataKinds(current => ({ ...current, [path]: event.target.value }))}>
                  <option value="plugin-data">{t('pluginData')}</option><option value="plugin-config">{t('pluginConfig')}</option><option value="plugin-workflow">{t('pluginWorkflow')}</option>
                </select>
              </> : null}
            </div>
          })}
          </details>
          {isObject(exportPlan.completeness) ? <>
            <strong>{t('completeness')}</strong>
            <p>{t('embedded')}: {Array.isArray(exportPlan.completeness.embedded) ? exportPlan.completeness.embedded.length : 0}
              {' · '}{t('referenceOnly')}: {Array.isArray(exportPlan.completeness.referenceOnly) ? exportPlan.completeness.referenceOnly.length : 0}
              {' · '}{t('offlineRestore')}{': '}{statusLabel(exportPlan.completeness.offlineRestorable ?? 'UNPROVEN', t)}</p>
            <DetailsButton value={exportPlan} t={t} />
          </> : null}
        </div> : null}
        <div className="dsh-crate-export-actions"><button className={reviewedSelection === exportSignature ? 'dsh-crate-secondary' : css.button} type="button" disabled={busy || !profile || !catalogReady || !exportNames.length || invalidSecretNames} onClick={() => void previewExport()}>{busy ? t('working') : t('previewExport')}</button><button className={css.button} type="button" disabled={busy || !profile || invalidSecretNames || reviewedSelection !== exportSignature} onClick={() => { if (choices.some(row => row.included && row.artifactMode === 'reference-only')) setConfirmReference(true); else void run('export', { ...exportBody, planId: exportPlan?.planId }) }}>{busy ? t('exporting') : t('exportButton')}</button>{reviewedSelection !== exportSignature ? <span className={css.muted}>{t('previewFirst')}</span> : null}</div>
        {!busy && downloadSelection === exportSignature && isObject(report) && typeof report.downloadName === 'string' ? <DownloadLink key={report.downloadName} name={report.downloadName} t={t} onStart={() => setToast(undefined)} /> : null}
        <ExportPlugins value={downloadSelection === exportSignature ? report : undefined} t={t} />
        <Report value={downloadSelection === exportSignature ? report : undefined} t={t} />
      </>}
    </div> : null}
    {tab === 'import' ? <fieldset disabled={busy} className={css.form} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
      {input}
      <label className={css.label}>{t('compatibilityPolicy')}<select className={css.select} data-field="compatibilityPolicy" value={compatibilityPolicy} onChange={event => { setCompatibilityPolicy(event.target.value as 'compatible' | 'strict'); setReport(undefined) }}><option value="compatible">{t('compatiblePolicy')}</option><option value="strict">{t('strictPolicy')}</option></select></label>
      <button className="dsh-crate-secondary" disabled={busy || !file} onClick={() => { if (file) void inspectFile(file) }}>{t('inspectButton')}</button>
      <label className={css.label}>{t('importMode')}<select className={css.select} value={importMode} onChange={event => changeImportMode(event.target.value as ImportMode)}><option value="new">{t('newProfile')}</option><option value="overwrite">{t('overwriteProfile')}</option><option value="add">{t('incrementalAdd')}</option><option value="update">{t('incrementalUpdate')}</option></select></label>
      {importMode === 'new' ? <label className={css.label}>{t('newProfileName')}<input className={css.file} value={importTarget} placeholder={t('newProfileName')} onChange={event => setImportTarget(event.target.value)} /></label> : <>
        <label className={css.label}>{t('targetProfile')}<select className={css.select} value={existingImportTarget} onChange={event => { setImportTarget(event.target.value); setReport(undefined); setError(''); setToast(undefined) }}><option value="" disabled>{t('chooseImportTarget')}</option>{profiles.map(item => <option key={item.name} value={item.name} disabled={!currentRuntimeProfile || !importableProfiles.some(p => p.name === item.name)}>{item.name}{item.name === currentRuntimeProfile ? ` · ${t(runtime?.desktopMaintenanceConfigured === true ? 'currentRunningProfile' : 'importTargetRunning')}` : ''}</option>)}</select></label>
        {!importableProfiles.length ? <p role="status">{t('noInactiveImportTarget')}</p> : null}
        {importMode === 'overwrite' ? <p className={css.error}>{t('overwriteWarning')}</p> : null}
      </>}
      <ImportVersionChoices key={`${file?.name}:${file?.lastModified}:${importMode}:${choiceTarget}:${compatibilityPolicy}`} problems={importProblems(report)} prepared={replacement} t={t}
        query={(packageName, version) => request('registry-versions', { profileName: currentRuntimeProfile || profile, packageName, version, details: true })}
        apply={prepareVersions} clear={() => { setReplacement(undefined); setReport(undefined) }} onError={openDetails} />
      {!maintenanceTarget && (importMode === 'add' || importMode === 'update') ? <IncrementalImport choiceRevision={replacementId} file={file} target={existingImportTarget} mode={importMode} compatibilityPolicy={compatibilityPolicy} t={t} onBusy={setBusy} onResult={incrementalResult} send={async body => { if (!file) throw Error(t('choosePack')); try { return await requestWithHistory('import', { ...body, replacementId, ...await fileFields(file) }) } catch (caught) { return requestFailure(caught) } }} /> : null}
      {report && (importMode === 'new' || importMode === 'overwrite') ? <ImportPreview value={report} t={t} targetProfile={(importMode === 'overwrite' ? (importTarget || profiles[0]?.name) : importTarget) || undefined} overwrite={importMode === 'overwrite'} /> : null}
      {report ? <ImportSuccess value={report} t={t} /> : null}
      {report ? <Report value={report} t={t} showFailure={importMode === 'add' || importMode === 'update' || resultOf(report).canContinue !== false} /> : null}
      {maintenanceTarget ? <button className={css.button} disabled={busy || !file || !canImport} onClick={() => void maintenanceImport()}>{t('maintenanceImport')}</button> : null}
      {!maintenanceTarget && (importMode === 'new' || importMode === 'overwrite') ? <button ref={importButton} className={css.button} type="button" disabled={busy || !file || !canImport || (importMode === 'overwrite' && !existingImportTarget)} onClick={() => void importPack()}>{busy ? t('working') : t('importButton')}</button> : null}
    </fieldset> : null}
    {tab === 'inspect' ? <div className={css.form}>{input}<Report value={report} t={t} /><button className={css.button} type="button" disabled={busy || !file} onClick={async () => { if (file) await run('inspect', { ...await fileFields(file) }) }}>{busy ? t('working') : t('inspectButton')}</button></div> : null}
    {tab === 'verify' ? <div className={css.form}>{profiles.length === 0 ? <p className={css.muted}>{t('noProfiles')}</p> : <>{profileSelect}<button className={css.button} type="button" disabled={busy || !profile} onClick={() => void run('verify', { profileName: profile, mode: 'web' })}>{busy ? t('working') : t('verifyButton')}</button><VerifyReport value={report} t={t} /></>}</div> : null}
    {tab === 'history' && historyLoad === 'failed' ? <p className={css.error} role="alert">{t('historyUnavailable')}</p> : null}
    {tab === 'history' && historyLoad === 'loading' ? <p role="status">{t('working')}</p> : null}
    {tab === 'history' && historyLoad === 'ready' ? <ul className={css.history}>{history.length === 0 ? <li className={css.muted}>{t('noHistory')}</li> : history.map((item, index) => <li className={css.historyItem} key={`${item.time}-${index}`}><span>{item.time} · {(['export', 'import', 'inspect', 'verify'].includes(item.action ?? '') ? t(item.action as Tab) : item.action)} · {item.profile ?? item.pack ?? ''}</span><strong>{statusLabel(item.status, t)}</strong><DetailsButton value={item} t={t} /></li>)}</ul> : null}
    </div>
    <div className="dsh-crate-page" hidden={subpage === null} data-field="pluginSubpage">
      <header className="dsh-crate-subpage-header">
        <button type="button" className="dsh-crate-secondary dsh-crate-text-button" onClick={closeSubpage}><span aria-hidden="true">←</span>{t('backToExport')}</button>
        <div><h2 ref={subpageHeading} tabIndex={-1} className="dsh-crate-section-title">{subpage === 'runtime-plugins' ? t('runtimePlugins') : t('exportSelection')}</h2>
          <p className={css.muted}>{subpage === 'runtime-plugins' ? currentRuntimeProfile || t('none') : profile}</p></div>
      </header>
      <div className="dsh-crate-page" hidden={subpage !== 'export-plugins'} data-field="exportPluginsPage">
        {catalogReady ? <ExportSelection key={profile} active={subpage === 'export-plugins'} rows={choices} catalog={catalog} disabled={busy} t={t}
          onChange={rows => { setChoices(rows); setPreset('custom') }} onError={openDetails}
          query={packageName => request('registry-versions', { profileName: profile, packageName })} /> : <p className={css.muted}>{t('catalogUnavailable')}</p>}
        <button type="button" className={css.button} onClick={closeSubpage}>{t('doneSelecting')}</button>
      </div>
      <div className="dsh-crate-page" hidden={subpage !== 'runtime-plugins'} data-field="runtimePlugins">
            <p className={css.muted}>{t('exportOnlyHint')}</p>
          <div className="dsh-crate-toolbar"><span className={css.muted}>{t('updatedAt')}: {updatedAt || t('none')}</span>
          <button className="dsh-crate-secondary dsh-crate-text-button" type="button" disabled={busy} onClick={() => { void loadProfiles().catch(caught => setError(caught instanceof Error ? caught.message : String(caught))) }}>{t('refresh')}</button></div>
          {currentRuntimeProfile && selectedProfile?.name !== currentRuntimeProfile
            ? <span className={css.muted}>{t('runtimePluginsInactive')}</span>
            : runtimePlugins.length === 0
              ? <span className={css.muted}>{t('none')}</span>
              : (() => {
                  const runtimeChoice = (name: string) => choices.find(item => item.name === name) ?? choices.filter(item => name.startsWith(item.name + '/')).sort((a, b) => b.name.length - a.name.length)[0]
                  const filtered = runtimePlugins.filter(plugin => matchesPluginFilter(runtimeFilter, String(plugin.name ?? ''), plugin.official === true, runtimeChoice(String(plugin.name ?? ''))?.included))
                  const groups = splitOfficial(filtered)
                  const row = (plugin: Json) => {
                    const name = String(plugin.name ?? 'unknown')
                    const choice = runtimeChoice(name)
                    const required = choice && catalog.some(item => item.name === choice.name && item.official)
                    return <div className={css.inventoryItem} data-field="runtimePlugin" key={String(plugin.id ?? plugin.name)}>
                      {choice ? <label className="dsh-crate-runtime-choice"><input type="checkbox" aria-label={name + ' ' + t('includeInExport')} checked={choice.included} disabled={busy || required} onChange={event => { setChoices(rows => rows.map(item => item.name === choice.name ? { ...item, included: event.target.checked } : item)); setPreset('custom') }} /><span className="dsh-crate-sr-only">{t('includeInExport')}</span></label> : <span aria-hidden="true" />}
                      <div className="dsh-crate-plugin-copy"><PluginName name={name} official={plugin.official === true} t={t} /><span className={css.muted}>{plugin.enabled === true ? t('runtimeEnabled') : t('runtimeDisabled')} · {String(plugin.phase ?? '—')}</span></div>
                      {required || !choice ? <span className={css.muted}>{t(required ? 'officialRequired' : 'runtimeNotExportable')}</span> : null}
                    </div>
                  }
                  return <>
                    <PluginFilters value={runtimeFilter} onChange={setRuntimeFilter} count={filtered.length} total={runtimePlugins.length} t={t} />
                    <PluginGroup key={'user-' + JSON.stringify(runtimeFilter)} label={t('userPlugins')} count={groups.user.length} defaultOpen t={t}>{groups.user.map(row)}</PluginGroup>
                    <PluginGroup key={JSON.stringify(runtimeFilter)} label={t('officialPlugins')} count={groups.official.length} defaultOpen={hasPluginFilter(runtimeFilter)} t={t}>{groups.official.map(row)}</PluginGroup>
                  </>
                })()}
      </div>
    </div>
    {openedLink ? <p role="status" data-field="openedEnvironment">{t('environmentOpened')} <a href={openedLink.url} target="_blank" rel="noopener noreferrer">{t('openEnvironment')}: {openedLink.name}</a></p> : null}
    {switchPrompt ? <SwitchConfirmation key={switchPrompt.target + String(switchPrompt.replace)} target={switchPrompt.target} imported={switchPrompt.imported} partial={switchPrompt.partial} available={runtime?.desktopRestartConfigured === true || runtime?.restartConfigured === true || runtime?.openConfigured === true} desktop={runtime?.openConfigured === true} restartDesktop={runtime?.desktopRestartConfigured === true} replace={switchPrompt.replace} onCancel={cancelSwitch} onConfirm={makeDefault => runtime?.desktopRestartConfigured === true ? void desktopOperation(switchPrompt.target, switchPrompt.replace ? 'replace' : 'switch', makeDefault) : void switchSelectedProfile(switchPrompt.target)} t={t} /> : null}
    {newProfileDialogOpen ? <div className={css.modalBackdrop} role="presentation">
      <div className={css.modal} role="dialog" aria-modal="true" aria-labelledby="dsh-crate-new-profile-title" onKeyDown={event => confirmationKey(event, cancelNewProfile)}>
        <h3 id="dsh-crate-new-profile-title">{t('newProfileName')}</h3>
        <p>{t('confirmImport')}</p>
        <label className={css.label}>{t('newProfileName')}<input autoFocus className={css.file} value={newProfileDraft} onChange={event => { setNewProfileDraft(event.target.value); setNewProfileDialogError('') }} /></label>
        {newProfileDialogError ? <p className={css.error} role="alert">{newProfileDialogError}</p> : null}
        <div className={css.modalActions}>
          <button className={css.button} type="button" onClick={cancelNewProfile}>{t('cancel')}</button>
          <button className={css.button} type="button" onClick={() => void confirmNewProfileImport()}>{t('importButton')}</button>
        </div>
      </div>
    </div> : null}
    {confirmReference ? <ReferenceConfirmation evidence={objects(exportPlan?.referencePlugins)} rows={choices.filter(row => row.included && row.artifactMode === 'reference-only')} t={t} onCancel={() => setConfirmReference(false)} onConfirm={() => { setConfirmReference(false); void run('export', { ...exportBody, planId: exportPlan?.planId, confirmReferences: true }) }} /> : null}
    {detail ? <ReportDialog key={`report-${detail.key}`} value={detail.value} t={t} bridge={agentBridge} onClose={() => setDetail(undefined)} /> : null}
    {toast && !switchPrompt && !newProfileDialogOpen ? <Toast key={toast.key} text={toast.text} onDone={() => setToast(undefined)} /> : null}
  </div></ReportContext.Provider>
}
