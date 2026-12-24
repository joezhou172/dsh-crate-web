"""Gate 6 UI/Core boundary contracts.

These tests intentionally inspect the small browser/host adapter surface. The
browser must render Core decisions and diagnostics, not recreate them.
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
CLIENT = ROOT / "src" / "client" / "DshCratePage.tsx"
HOST = ROOT / "src" / "index.ts"
LOCALES = ROOT / "src" / "client" / "locales.ts"
CLIENT_LIB = ROOT / "lib" / "client.js"
HOST_LIB = ROOT / "lib" / "index.js"


class Phase6UiContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.client = CLIENT.read_text(encoding="utf-8")
        cls.host = HOST.read_text(encoding="utf-8")
        cls.locales = LOCALES.read_text(encoding="utf-8")

    def test_version_dialog_belongs_to_visible_export_selection(self) -> None:
        selection = (CLIENT.parent / "ExportSelection.tsx").read_text(encoding="utf-8")
        self.assertIn("active={subpage === 'export-plugins'}", self.client)
        self.assertIn("{active && target ?", selection)
        self.assertIn("generation.current += 1", selection)
        self.assertIn("}, [active])", selection)
        self.assertLess(selection.index("if (id !== generation.current) return"), selection.index("setTarget(packageName.trim())"))
        self.assertIn("if (id === generation.current) onError", selection)
        self.assertIn("if (id === generation.current) setLoading(false)", selection)

    def test_version_filter_discards_hidden_selection(self) -> None:
        selection = (CLIENT.parent / "ExportSelection.tsx").read_text(encoding="utf-8")
        # 筛掉当前项后应取消选择。清空筛选条件也不能恢复旧选择。
        self.assertIn("onChange={e => changeFilter(e.target.value)}", selection)
        self.assertIn("setVersion(current => current.includes(next) ? current : '')", selection)
        # 下拉框、按钮与最终加入校验必须使用同一份可见版本列表。
        self.assertIn("visibleVersions.map(", selection)
        self.assertIn("visibleVersions.includes(version)", selection)
        self.assertIn("disabled={!canAddVersion} onClick={addVersion}", selection)
        self.assertIn("if (!target || !canAddVersion) return", selection)

    def test_version_dialog_returns_focus_to_trigger_or_name_input(self) -> None:
        selection = (CLIENT.parent / "ExportSelection.tsx").read_text(encoding="utf-8")
        self.assertIn("load(name, event.currentTarget)", selection)
        self.assertIn("load(item.name, event.currentTarget)", selection)
        self.assertIn("ref={nameInput}", selection)
        self.assertIn("opener.current = trigger", selection)
        self.assertIn("trigger.isConnected && !trigger.disabled ? trigger : nameInput.current", selection)
        self.assertIn("control?.focus(", selection)

    def test_preflight_exposes_top_level_core_continue_decision(self) -> None:
        preflight = Path(ROOT / "core" / "dsh_pack" / "preflight.py").read_text(encoding="utf-8")
        self.assertIn("def can_continue", preflight)
        self.assertIn('"canContinue": self.can_continue', preflight)
        self.assertIn('"warningCount": self.warning_count', preflight)
        self.assertIn('"requiredPlugins": self.required_plugins', preflight)
        self.assertIn('"optionalPlugins": self.optional_plugins', preflight)

    def test_import_preview_has_target_safety_and_environment_sections(self) -> None:
        for marker in (
            "targetProfile",
            "requiredPlugins",
            "optionalPlugins",
            "warningCount",
            "environment",
            "willNotOverwrite",
        ):
            with self.subTest(marker=marker):
                self.assertIn(marker, self.client)
        self.assertIn("result.targetProfile", self.client)
        self.assertIn("--plan-only", self.host)

    def test_failure_keeps_structured_diagnostic_and_copy_action(self) -> None:
        dialog = (CLIENT.parent / "ReportDialog.tsx").read_text(encoding="utf-8")
        # 本地保留原文。复制和转发使用同一份隐藏绝对路径的诊断，不截断其他字段。
        for marker in ("JSON.stringify(value, null, 2)", "prepareSharedDiagnostic(",
                       "navigator.clipboard.writeText(shared.text)", "<dialog", "forwardToAgent",
                       "id=\"crate-diagnostic-text\"", ">{text}</pre>", "shared.redacted",
                       "diagnosticSharingNotice"):
            with self.subTest(marker=marker):
                self.assertIn(marker, dialog)
        self.assertIn(r"\n\n${shared.text}", dialog)
        self.assertNotIn("writeText(text)", dialog)
        self.assertIn("openDetails(value)", self.client)
        self.assertNotIn(".slice(", dialog)
        self.assertIn("Copy diagnostic", self.locales)
        self.assertIn("已隐藏检测到的绝对路径", self.locales)
        self.assertNotIn("throw new Error(error)", self.client)

    def test_diagnostic_selected_copy_and_denied_permission(self) -> None:
        dialog = (CLIENT.parent / "ReportDialog.tsx").read_text(encoding="utf-8")
        self.assertIn("onCopy=", dialog)
        self.assertIn("copyDiagnosticSelection(", dialog)
        self.assertIn("window.getSelection()", dialog)
        self.assertIn("value={shared.text}", dialog)
        self.assertIn("readOnly", dialog)
        self.assertIn("manualCopyLabel", dialog)
        self.assertNotIn("上方全文", self.locales)
        self.assertNotIn("Select the full text above", self.locales)
        self.assertNotIn("value={text}", dialog)

    def test_manual_copy_focus_is_visible(self) -> None:
        dialog = (CLIENT.parent / "ReportDialog.tsx").read_text(encoding="utf-8")
        field = dialog.split("<textarea ref={manualCopy}", 1)[1].split("/>", 1)[0]
        self.assertIn("onFocus=", field)
        self.assertIn("event.currentTarget.select()", field)
        self.assertIn("event.currentTarget.scrollIntoView({ block: 'nearest' })", field)

    def test_diagnostic_scroll_stays_with_the_text(self) -> None:
        self.assertRegex(self.client, r"\.dsh-crate-report-dialog pre\{[^}]*overflow:auto;[^}]*overscroll-behavior:contain")
        self.assertRegex(self.client, r"\.dsh-crate-report-dialog\{[^}]*max-height:calc\(min\(100%,100dvh\) - 32px\)")
        dialog = (CLIENT.parent / "ReportDialog.tsx").read_text(encoding="utf-8")
        self.assertIn('<pre id="crate-diagnostic-text" tabIndex={0}', dialog)

    def test_core_failure_diagnostic_preserves_profile_lifecycle(self) -> None:
        errors = Path(ROOT / "core" / "dsh_pack" / "errors.py").read_text(encoding="utf-8")
        self.assertIn('"originalProfileStatus"', errors)
        self.assertIn('"failedProfileStatus"', errors)

    def test_verify_is_available_through_host_and_ui(self) -> None:
        self.assertIn("action === 'verify'", self.host)
        self.assertIn("['verify'", self.host)
        self.assertIn("'verify'", self.client)
        self.assertIn("verifyButton", self.client)

    def test_client_does_not_reimplement_core_status_rules(self) -> None:
        forbidden = (
            "result.status === 'READY'",
            "result.status === 'PASS'",
            "finding.severity ===",
        )
        for expression in forbidden:
            with self.subTest(expression=expression):
                self.assertNotIn(expression, self.client)

    def test_export_defaults_to_embedded_for_importable_packs(self) -> None:
        self.assertIn("artifactMode: 'embedded'", self.client)

    def test_workspace_path_opt_in_belongs_to_the_preview(self) -> None:
        self.assertIn("[keepWorkspacePaths, setKeepWorkspacePaths] = useState(false)", self.client)
        self.assertIn("setKeepWorkspacePaths(false)", self.client)
        draft = self.client.split("const exportBody = {", 1)[1].split("const exportSignature", 1)[0]
        self.assertIn("keepWorkspacePaths", draft)
        selection = self.client.split("setKeepWorkspacePaths(event.target.checked)", 1)[1].split("}}", 1)[0]
        self.assertIn("setExportPlan(undefined)", selection)
        self.assertIn("setReviewedSelection('')", selection)
        self.assertIn("setDownloadSelection('')", selection)
        for key in ("keepWorkspacePaths", "workspacePathsHint", "workspacePathsRemoved", "workspacePathsKept"):
            self.assertIn(key, self.client)
            self.assertEqual(self.locales.count(key + ":"), 2)

    def test_download_keeps_the_page_and_checks_before_streaming(self) -> None:
        link = self.client.split("function DownloadLink(", 1)[1].split("export function DshCratePage(", 1)[0]
        self.assertIn("event.preventDefault()", link)
        self.assertIn("pending.current?.abort()", link)
        self.assertLess(link.index("method: 'HEAD'"), link.index("link.click()"))
        self.assertIn("link.download = name", link)
        self.assertNotIn(".blob()", link)
        self.assertNotIn(".arrayBuffer()", link)
        self.assertIn('role="alert"', link)
        self.assertIn("scrollIntoView", link)
        self.assertEqual(self.locales.count("downloadUnavailable:"), 2)

    def test_installed_bundle_inventory_is_separate_from_active_export_plugins(self) -> None:
        for marker in ("listInstalledBundles", "installedBundles", "installation-anchor"):
            with self.subTest(marker=marker):
                self.assertIn(marker, self.host)
        self.assertIn("installedBundles", self.client)
        self.assertIn("active", self.client)
        self.assertIn("export-catalog", self.client)
        self.assertIn("requestVersion: 2", self.client)
        self.assertIn("include-installed-bundles", self.host)
        self.assertNotIn("selectedProfile?.plugins", self.client)

    def test_export_result_expands_plugins_bundle_order_and_artifact_mode(self) -> None:
        for marker in ("exportPlugins", "plugin.bundle", "bundle.order", "artifact.mode", "runtime.source"):
            with self.subTest(marker=marker):
                self.assertIn(marker, self.client)
        self.assertIn("exportPlugins", self.locales)

    def test_import_success_has_explicit_result_and_target(self) -> None:
        for marker in ("ImportSuccess", "importSuccess", "installedPlugins", "preparedProfile"):
            with self.subTest(marker=marker):
                self.assertIn(marker, self.client)
        self.assertIn("importSuccess", self.locales)

    def test_import_dialog_keyboard_and_return_focus(self) -> None:
        # 名称确认取消时仍可编辑，完成后原按钮已禁用，焦点应回到可读结果。
        switch = (CLIENT.parent / "SwitchConfirmation.tsx").read_text(encoding="utf-8")
        for marker in ("confirmationKey(event, onCancel)", "event.nativeEvent.isComposing",
                       "event.key === 'Escape'", "event.key !== 'Tab'", "event.shiftKey",
                       "event.stopPropagation()", "next.focus()", "panel.scrollHeight > panel.clientHeight",
                       "panel.focus({ preventScroll: true })"):
            with self.subTest(marker=marker):
                self.assertIn(marker, switch)
        for marker in ("confirmationKey(event, cancelNewProfile)", "onClick={cancelNewProfile}",
                       "ref={importButton}", "onCancel={cancelSwitch}", "switchPrompt?.imported",
                       "importFocus.current = 'button'", "importFocus.current = 'result'",
                       'data-field="importSuccess" role="status" tabIndex={-1}',
                       "target?.focus(", "target?.scrollIntoView(",
                       "toast && !switchPrompt && !newProfileDialogOpen", "overscroll-behavior:contain"):
            with self.subTest(marker=marker):
                self.assertIn(marker, self.client)

    def test_import_target_modes_require_core_confirmation_for_destructive_actions(self) -> None:
        for marker in ("ImportMode", "overwrite", "window.confirm", "newProfileDialogOpen", "confirmNewProfileImport", "confirmOverwrite", "targetProfile", "profileNameExists"):
            with self.subTest(marker=marker):
                self.assertIn(marker, self.client if marker != "targetProfile" else self.client)
        self.assertIn("OVERWRITE", Path(ROOT / "core" / "dsh_pack" / "importer.py").read_text(encoding="utf-8"))
        self.assertIn("--confirm-overwrite", self.host)

    def test_cancel_overwrite_uses_non_modal_feedback(self) -> None:
        # 取消确认后保持当前操作可用，不能再打开一个需要用户关闭的错误对话框。
        for path in (CLIENT, CLIENT_LIB):
            with self.subTest(path=path.name):
                content = "\n".join(line for line in path.read_text(encoding="utf-8").splitlines() if "overwriteCanceled" in line)
                self.assertRegex(content, r"""showToast\(t\(['"]overwriteCanceled['"]\)\)""")
                self.assertNotRegex(content, r"""setError\(t\(['"]overwriteCanceled['"]\)\)""")

    def test_profile_refresh_ignores_older_replies(self) -> None:
        self.assertIn("useState(() => createProfileReader(request))", self.client)
        load = self.client.split("const loadProfiles = async () => {", 1)[1].split("  useEffect(", 1)[0]
        self.assertIn("const value = await readProfiles()", load)
        self.assertLess(load.index("if (!value) return"), load.index("setProfiles(rows)"))
        self.assertIn("loadProfilesRef.current = loadProfiles", self.client)

    def test_profile_delete_requires_confirmation_and_uses_core(self) -> None:
        self.assertIn("delete-profile", self.host)
        self.assertIn("confirmDelete", self.client)
        self.assertIn("window.confirm", self.client)
        self.assertIn("DELETE_CONFIRMATION_REQUIRED", Path(ROOT / "core" / "dsh_pack" / "importer.py").read_text(encoding="utf-8"))

    def test_delete_returns_focus_to_a_name_without_overriding_navigation(self) -> None:
        remove = self.client.split("const deleteSelectedProfile =", 1)[1].split("const desktopOperation =", 1)[0]
        self.assertLess(remove.index("if (!window.confirm"), remove.index("requestWithHistory('delete-profile'"))
        self.assertLess(remove.index("if (value.status === 'failed')"), remove.index("await loadProfiles()"))
        self.assertLess(remove.index("await loadProfiles()"), remove.index("deletedRow.current = profiles.findIndex"))
        effect = self.client.split("const deletedRow =", 1)[1].split("}, [busy, managerOpen, profiles, subpage])", 1)[0]
        self.assertIn("busy || deletedRow.current === null", effect)
        self.assertIn("deletedRow.current = null", effect)
        self.assertIn("!managerOpen || subpage || document.activeElement !== document.body", effect)
        self.assertIn("Math.min(index, names.length - 1)", effect)
        self.assertIn('data-field="environmentName" tabIndex={-1}', self.client)
        self.assertIn("[data-field=environmentName]):focus-visible", self.client)
        self.assertIn("next?.focus({ preventScroll: true })", effect)
        self.assertIn("next?.scrollIntoView({ block: 'nearest' })", effect)

    def test_published_lib_contains_profile_safety_flow(self) -> None:
        client_lib = CLIENT_LIB.read_text(encoding="utf-8")
        host_lib = HOST_LIB.read_text(encoding="utf-8")
        for marker in ("newProfileDialogOpen", "confirmNewProfileImport", "window.confirm", "profileNameExists", "delete-profile", "confirmDelete"):
            with self.subTest(marker=marker):
                self.assertIn(marker, client_lib)
        for marker in ("--target-profile", "--confirm-overwrite", 'action === "delete-profile"'):
            with self.subTest(marker=marker):
                self.assertIn(marker, host_lib)

    def test_profile_management_exposes_delete_and_real_switch_restart(self) -> None:
        for marker in (
            'data-field="profileManagement"',
            'switch-profile',
            'switch-status',
            'switchSelectedProfile',
            'window.confirm',
            'currentRuntimeProfile',
        ):
            with self.subTest(marker=marker):
                self.assertIn(marker, self.client)
        for marker in (
            "action === 'switch-profile'",
            "action === 'switch-status'",
            'SWITCH_CONFIRMATION_REQUIRED',
            'ACTIVE_PROFILE',
            'restart-helper.mjs',
        ):
            with self.subTest(marker=marker):
                self.assertIn(marker, self.host)
        self.assertIn('data-field": "profileManagement"', CLIENT_LIB.read_text(encoding="utf-8"))
        self.assertIn('action === "switch-profile"', HOST_LIB.read_text(encoding="utf-8"))
        self.assertIn('PROFILE_SWITCH_READY', (ROOT / 'src' / 'restart-helper.mjs').read_text(encoding='utf-8'))

    def test_create_profile_defaults_to_official_and_crate_bundles(self) -> None:
        for marker in (
            "create-profile",
            "DEFAULT_CREATE_BUNDLES",
            "OFFICIAL_BUNDLE_MISSING",
            "PROFILE_EXISTS",
            "CRATE_PACKAGE_NAME",
        ):
            with self.subTest(marker=marker):
                self.assertIn(marker, self.host)
        for marker in ("createSelectedProfile", "createProfile", "createSuccess", "createTarget"):
            with self.subTest(marker=marker):
                self.assertIn(marker, self.client)
        for marker in ("createProfile", "createProfileHint", "createPending", "createSuccess"):
            with self.subTest(marker=marker):
                self.assertIn(marker, self.locales)
        self.assertIn('action === "create-profile"', HOST_LIB.read_text(encoding="utf-8"))
        self.assertIn("createSelectedProfile", CLIENT_LIB.read_text(encoding="utf-8"))

    def test_reading_profiles_never_installs_crate_into_other_profiles(self) -> None:
        # The old global repair changed unrelated user Profiles during read-only
        # actions. Explicit new-Profile creation may install only into its target.
        self.assertNotIn("ensureCrateBundleInAllProfiles", self.host)
        reader = self.host.split("async function listProfiles(", 1)[1].split("const PROFILE_PATCH_TEMPLATE", 1)[0]
        self.assertNotIn("writeFile(", reader)
        self.assertNotIn("copyPackage(", reader)
        creator = self.host.split("async function createProfile(", 1)[1].split("async function handleApi(", 1)[0]
        self.assertNotIn("copyPackage(packageRoot, join(profileDir, 'node_modules'", creator)
        self.assertIn("copyPackage(packageRoot, join(seedProfile, 'node_modules'", creator)
        self.assertIn("['export', '--profile', seedProfile", creator)
        self.assertIn("['import', pack, '--dsh-home', home", creator)
        self.assertIn("await lstat(profileDir)", creator)


if __name__ == "__main__":
    unittest.main()
