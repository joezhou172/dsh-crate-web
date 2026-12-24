"""预览只供本机选择，清单和冻结的下载只携带同意迁移的数据。"""
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from zipfile import ZipFile

from test_size_preview import ENV, artifact, fixture, snapshot
from dsh_pack.errors import ExportError
from dsh_pack.export import ExportOptions, export_profile
from dsh_pack.importer import ImportOptions
from dsh_pack.incremental import plan_incremental
from dsh_pack.pack import read
from dsh_pack.size_preview import build_preview
from dsh_pack.user_cli import _invoke_core


class ExportPrivacyTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.profile = fixture(self.root)
        self.home = self.profile.parent.parent
        self.start_patch(patch("dsh_pack.export._npm_command", return_value="fixture"))
        self.start_patch(patch("dsh_pack.export._npm_pack", side_effect=artifact))

    def start_patch(self, mock):
        mock.start()
        self.addCleanup(mock.stop)

    def test_unselected_data_stays_local_even_in_frozen_preview(self):
        paths = ("sessions/hidden-project/hidden-id/session.v4.jsonl",
                 "sessions/hidden-project/hidden-id/hidden-note.txt",
                 "storages/hidden-unit.json")
        for item in paths:
            path = self.home / item
            path.parent.mkdir(exist_ok=True, parents=True)
            path.write_bytes(b'{"text":"hidden-body"}')
        name = "storages/keep.json"
        content = b'{"count":42}'
        (self.home / name).write_bytes(content)
        before = snapshot(self.home)
        for mode, compression, selected in (("share", None, False), ("freeze", "fast", True),
                                            ("custom", "compact", False)):
            with self.subTest(mode=mode):
                target = self.root / (mode + ".dshcrate")
                selection = ({"kind": "plugin-data", "owner": "fixture-plugin", "path": name},) if selected else ()
                options = ExportOptions(environment=ENV, export_mode=mode, compression=compression,
                                        required_secrets=("EXAMPLE_TOKEN",), data_selection=selection)
                preview = build_preview(self.profile, options=options, frozen_output=target)
                visible = {item.get("path") for item in preview["dataInventory"]}
                self.assertTrue(set(paths + (name,)) <= visible)
                self.assertIn(paths[0], preview["completeness"]["excluded"])
                self.assertIn(paths[2], preview["completeness"]["unsupported"])
                self.assertEqual(preview["sizePreview"]["archiveBytes"], target.stat().st_size)
                data = read(target)
                self.assertEqual(data.user_data, {name: content} if selected else {})
                self.assertEqual(data.manifest["requiredSecrets"], ["EXAMPLE_TOKEN"])
                self.assertIn("credentials", data.manifest["completeness"]["excluded"])
                saved = {entry["path"] for entry in data.manifest["dataInventory"] if "path" in entry}
                self.assertEqual(saved, set(data.user_data))
                with ZipFile(target) as archive:
                    for entry in archive.namelist():
                        self.assertNotIn("hidden-", entry)
                        self.assertNotIn(b"hidden-", archive.read(entry), entry)
                self.assertEqual(snapshot(self.home), before)

    def test_no_parser_never_shares_a_workspace_path_by_default(self):
        config = b'- id: workspace-controller\n  config: {documentsDirectory: "X:/hidden-dir"}\n'
        (self.profile / "cordis.patch.yml").write_bytes(config)
        target = self.root / "sample.dshcrate"
        with patch.dict(os.environ, {"DSH_PACK_CONFIG_MERGE_COMMAND": ""}):
            with self.assertRaises(ExportError) as caught:
                export_profile(self.profile, target, options=ExportOptions(environment=ENV))
            self.assertNotIn("hidden-dir", str(caught.exception))
            self.assertFalse(target.exists())
            export_profile(self.profile, target, options=ExportOptions(environment=ENV, keep_workspace_paths=True))
            self.assertEqual(read(target).profile_files["cordis.patch.yml"], config)

    @unittest.skipUnless(os.environ.get("DSH_PACK_CONFIG_MERGE_COMMAND"), "requires host static YAML parser")
    def test_default_removes_only_absolute_workspace_configuration(self):
        original = ("- id: workspace-controller\r\n  config:\r\n    documentsDirectory: 'X:/hidden-dir/中文'\r\n"
                    "    keep: true\r\n- id: another\r\n  config: {documentsDirectory: 'X:/other'}\r\n").encode()
        base = b'- insert:\r\n    - id: workspace-controller\r\n      config: {documentsDirectory: "//hidden-server/docs"}\r\n'
        (self.profile / "cordis.patch.yml").write_bytes(original)
        (self.profile / "cordis.yml").write_bytes(base)
        before = snapshot(self.home)
        for keep in (False, True):
            with self.subTest(keep=keep):
                target = self.root / f"config-{keep}.dshcrate"
                args = ["export", "--profile", str(self.profile), "--output", str(target),
                        "--plan-only", "--freeze-preview", "--json"]
                if keep:
                    args.append("--keep-workspace-paths")
                code, preview = _invoke_core(args)
                self.assertEqual(code, 0, preview)
                self.assertEqual(preview["workspacePathsRemoved"], 0 if keep else 2)
                self.assertNotIn("hidden-", json.dumps(preview))
                files = read(target).profile_files
                self.assertIn(b"X:/other", files["cordis.patch.yml"])
                self.assertIn(b"keep: true", files["cordis.patch.yml"])
                for filename, expected in (("cordis.patch.yml", original), ("cordis.yml", base)):
                    self.assertEqual(b"hidden-" in files[filename], keep)
                    if keep:
                        self.assertEqual(files[filename], expected)
                    else:
                        self.assertNotIn(b"\n", files[filename].replace(b"\r\n", b""))
                self.assertEqual(snapshot(self.home), before)

    @unittest.skipUnless(os.environ.get("DSH_PACK_CONFIG_MERGE_COMMAND"), "requires host static YAML parser")
    def test_relative_and_unrelated_rows_stay_byte_identical(self):
        raw = b"# keep\r\n- id: workspace-controller\r\n  config: {documentsDirectory: ./my-documents}"
        (self.profile / "cordis.patch.yml").write_bytes(raw)
        result = export_profile(self.profile, self.root / "rel.dshcrate", options=ExportOptions(environment=ENV))
        self.assertEqual(read(result.path).profile_files["cordis.patch.yml"], raw)

    @unittest.skipUnless(os.environ.get("DSH_PACK_CONFIG_MERGE_COMMAND"), "requires host static YAML parser")
    def test_nested_groups_escaped_keys_and_other_plugin_settings(self):
        raw = (r"""- id: parent
  group: true
  config:
    - name: '@deepseek-ai/dsh-api-workspace-controller'
      config: {"documents\u0044irectory": 'C:\hidden-username\test'}
    - id: workspace-controller
      config: {documentsDirectory: /hidden-dir}
- id: other
  config:
    example: {id: workspace-controller, config: {documentsDirectory: '/keep/example'}}
    nested: !!js process.exit(99)
- id: workspace-controller
  config: {documentsDirectory: file:///hidden-data}
""").encode("utf-8-sig")
        (self.profile / "cordis.patch.yml").write_bytes(raw)
        result = export_profile(self.profile, self.root / "group.dshcrate", options=ExportOptions(environment=ENV))
        projected = read(result.path).profile_files["cordis.patch.yml"]
        self.assertTrue(projected.startswith(b"\xef\xbb\xbf"))
        self.assertIn(b"/keep/example", projected)
        self.assertIn(b"process.exit(99)", projected)
        self.assertNotIn(b"hidden-", projected)
        self.assertEqual(result.plan["workspacePathsRemoved"], 3)

    @unittest.skipUnless(os.environ.get("DSH_PACK_CONFIG_MERGE_COMMAND"), "requires host static YAML parser")
    def test_unsafe_workspace_configuration_does_not_create_a_pack(self):
        target = self.root / "unsafe.dshcrate"
        for value in ("{documentsDirectory: !!js 'hidden-value'}",
                      "{documentsDirectory: &hidden '/hidden-value'}",
                      "{documentsDirectory: /hidden-value, documentsDirectory: /hidden-second}",
                      "!!js '({documentsDirectory: \"/hidden-value\"})'"):
            with self.subTest(value=value):
                raw = ("- id: workspace-controller\n  config: " + value + "\n").encode()
                (self.profile / "cordis.patch.yml").write_bytes(raw)
                with self.assertRaises(ExportError) as caught:
                    export_profile(self.profile, target, options=ExportOptions(environment=ENV))
                self.assertNotIn("hidden-", str(caught.exception))
                self.assertFalse(target.exists())

    @unittest.skipUnless(os.environ.get("DSH_PACK_CONFIG_MERGE_COMMAND"), "requires host static YAML parser")
    def test_incremental_import_preserves_the_target_workspace(self):
        patch_name = "cordis.patch.yml"
        source = b"- id: workspace-controller\n  config: {documentsDirectory: '/source-docs'}\n"
        target = b"- id: workspace-controller\r\n  config: {documentsDirectory: 'X:/target-docs'}\r\n"
        (self.profile / patch_name).write_bytes(source)
        archive = self.root / "transfer.dshcrate"
        export_profile(self.profile, archive, options=ExportOptions(environment=ENV, export_mode="freeze"))
        destination = fixture(self.root / "receiver")
        (destination / patch_name).write_bytes(target)
        before = snapshot(destination)
        options = ImportOptions(target_profile_name="sample", current_environment=ENV)
        for mode in ("add", "update"):
            with self.subTest(mode=mode):
                folder = self.root / mode
                folder.mkdir()
                plan, merged, _ = plan_incremental(archive, destination.parent.parent, "sample", mode, options, folder)
                self.assertTrue(plan["canContinue"])
                self.assertEqual(read(merged).profile_files[patch_name], target)
                self.assertEqual(snapshot(destination), before)
