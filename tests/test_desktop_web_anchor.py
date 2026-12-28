"""Desktop 导入后，Web 启动服务必须跟随宿主升级。"""
from dataclasses import replace
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'core'))
from test_incremental_host_retention import HostRetentionFixture
from dsh_pack.compatibility import adapt_data
from dsh_pack.errors import PackImportError
from dsh_pack.export import ExportOptions, export_profile
from dsh_pack.importer import create_import_plan, import_pack
from dsh_pack.incremental import execute_incremental, merge_packs, plan_incremental
from dsh_pack.pack import create, read, sha256_bytes
from dsh_pack.snapshot import inventory
from dsh_pack.verify import VerifyOptions, _composition_step


class DesktopWebAnchorTests(HostRetentionFixture, unittest.TestCase):
    def setUp(self):
        super().setUp()
        store = {name: str(self.root / name) for name in (
            'npm_config_store_dir', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME')}
        env = patch.dict(os.environ, store)
        env.start()
        self.addCleanup(env.stop)
        command = tuple(json.loads(os.environ.get('CRATE_PNPM_COMMAND') or '[]'))
        self.managed = replace(self.options, pnpm_command=command or ('fixture-pnpm',),
                               allow_network_reference_install=False)

    def manager(self, args, *, cwd, **kwargs):
        """只复制测试中创建的第三方样本。正式 pnpm 另有离线对照。"""
        self.assertIn('--offline', args)
        dependencies = json.loads((cwd / 'package.json').read_bytes())['dependencies']
        self.assertNotIn(self.name, dependencies)
        for name in dependencies:
            self.assertIn(name, ('third-party', 'new-plugin'))
            shutil.copytree(self.root / 'source/node_modules' / name, cwd / 'node_modules' / name)
        (cwd / 'pnpm-lock.yaml').write_text('lockfileVersion: 9\n')
        (cwd / 'node_modules/.modules.yaml').write_text(json.dumps({
            'nodeLinker': 'hoisted', 'virtualStoreDir': '.pnpm'}))
        return subprocess.CompletedProcess(args, 0, '', '')

    def check_profile(self, profile):
        value = json.loads((profile / 'package.json').read_bytes())
        self.assertIn(self.name, value['dsh']['profile']['bundles'])
        self.assertNotIn(self.name, value['dependencies'])
        self.assertFalse((profile / 'node_modules' / self.name).exists())
        result = _composition_step(VerifyOptions(self.home, profile.name))
        self.assertEqual(result.status, 'PASS', result.evidence)

    def test_web_artifact_kept_but_not_requested_from_pnpm(self):
        with patch('dsh_pack.importer.subprocess.run', side_effect=self.manager):
            result = import_pack(self.source, self.home, options=self.managed)
        self.check_profile(result.profile_path)
        web = next(row for row in read(self.source).plugins_lock['plugins'] if row['name'] == self.name)
        artifact = result.profile_path / '.dsh-crate/artifacts' / (web['artifact']['sha256'] + '.tgz')
        self.assertTrue(artifact.is_file())
        self.assertNotIn(self.name, result.network_installs[-1]['requests'])
        self.assertNotIn('hostBundleArtifacts', result.network_installs[-1])
        artifact.write_bytes(b'corrupted')
        self.assertEqual(_composition_step(VerifyOptions(self.home, result.profile_path.name)).status, 'FAIL')

    def test_no_silent_success_if_host_or_its_patch_disappears(self):
        with patch('dsh_pack.importer.subprocess.run', side_effect=self.manager):
            result = import_pack(self.source, self.home, options=self.managed)
        options = VerifyOptions(self.home, result.profile_path.name)
        with patch.dict(os.environ, {'DSH_PACK_RUNTIME_MODULES': ''}):
            self.assertEqual(_composition_step(options).status, 'FAIL')
        (self.modules / self.name / 'cordis.patch.yml').unlink()
        self.assertEqual(_composition_step(options).status, 'FAIL')

    def test_damaged_receipt_does_not_authorize_other_host_packages(self):
        with patch('dsh_pack.importer.subprocess.run', side_effect=self.manager):
            result = import_pack(self.source, self.home, options=self.managed)
        record = result.metadata_path / 'prepared.json'
        receipt = json.loads(record.read_bytes())
        options = VerifyOptions(self.home, result.profile_path.name)
        for forged in ({self.name: None}, {'third-party': 'file:./other'}, [], {}):
            with self.subTest(host_artifacts=forged):
                receipt['installation']['hostBundleArtifacts'] = forged
                record.write_text(json.dumps(receipt))
                self.assertEqual(_composition_step(options).status, 'FAIL')

    def test_without_host_evidence_generic_import_keeps_the_embedded_package(self):
        result = import_pack(self.source, self.home, options=replace(self.options, host_bundles=None))
        self.assertTrue((result.profile_path / 'node_modules' / self.name / 'package.json').is_file())
        self.assertEqual(_composition_step(VerifyOptions(self.home, result.profile_path.name)).status, 'PASS')

    def test_legacy_shadow_is_not_verified_just_because_it_matches_the_old_lock(self):
        result = import_pack(self.source, self.home, options=replace(self.options, host_bundles=None))
        options = VerifyOptions(self.home, result.profile_path.name)
        self.assertEqual(_composition_step(options).status, 'PASS')
        before = inventory(result.profile_path)
        host = self.modules / self.name / 'package.json'
        current = json.loads(host.read_bytes())
        current['version'] = '0.3.0-rc.5'
        host.write_text(json.dumps(current))
        verification = _composition_step(options)
        self.assertEqual(verification.status, 'FAIL')
        self.assertIn('HOST_BUNDLE_MISMATCH', str(verification.evidence))
        self.assertEqual(inventory(result.profile_path), before)

    def test_add_and_update_match_the_chosen_anchors_dependency_declaration(self):
        declared = read(self.source)
        packed = self.root / 'source/package.json'
        manifest = json.loads(packed.read_bytes())
        del manifest['dependencies'][self.name]
        packed.write_text(json.dumps(manifest))
        anchor = export_profile(packed.parent, self.root / 'anchor.dshcrate',
                                options=ExportOptions(environment=self.env, export_mode='freeze')).data
        for mode, target, incoming, expected in [
                ('add', anchor, declared, None), ('update', declared, anchor, None),
                ('add', declared, anchor, '0.2.2-rc.3'), ('update', anchor, declared, '0.2.2-rc.3')]:
            with self.subTest(mode=mode, expected=expected):
                data, _ = merge_packs(target, incoming, mode)
                package = json.loads(data.profile_files['package.json'])
                row = next(item for item in data.plugins_lock['plugins'] if item['name'] == self.name)
                self.assertEqual(package['dependencies'].get(self.name), expected)
                self.assertEqual(row['requested']['specifier'], expected or 'unknown')

    def test_reexported_profile_can_be_adapted_without_inventing_a_version_request(self):
        with patch('dsh_pack.importer.subprocess.run', side_effect=self.manager):
            result = import_pack(self.source, self.home, options=self.managed)
        again = export_profile(result.profile_path, self.root / 'again.dshcrate',
                               options=ExportOptions(environment=self.env, export_mode='freeze'))
        version = '0.3.0-rc.5'
        evidence = self.host[self.name]
        evidence['manifest']['version'] = version
        manifest_path = self.modules / self.name / 'package.json'
        manifest_path.write_text(json.dumps(evidence['manifest']))
        evidence['files']['package.json'] = sha256_bytes(manifest_path.read_bytes())
        # 直接升级不会篡改旧归档的校验依据。版本已变化，与环境内残留旧包是两种情况。
        check = _composition_step(VerifyOptions(self.home, result.profile_path.name))
        self.assertEqual([row['code'] for row in check.evidence['issues']], ['PACKAGE_IDENTITY_MISMATCH'])
        self.assertFalse((result.profile_path / 'node_modules' / self.name).exists())
        adapted, _ = adapt_data(again.data, version, self.host, self.modules)
        self.assertNotIn(self.name, json.loads(adapted.profile_files['package.json'])['dependencies'])
        web = next(item for item in adapted.plugins_lock['plugins'] if item['name'] == self.name)
        self.assertEqual(web['requested'], {'specifier': 'unknown', 'sourceType': 'unknown'})
        path = create(adapted, self.root / 'adapted.dshcrate')
        options = replace(self.managed, current_environment=adapted.manifest['environment'], target_profile_name='newer')
        with patch('dsh_pack.importer.subprocess.run', side_effect=self.manager):
            imported = import_pack(path, self.home, options=options)
        self.check_profile(imported.profile_path)

    def test_post_install_shadow_is_rejected_before_commit(self):
        def hoist(args, *, cwd, **kwargs):
            result = self.manager(args, cwd=cwd)
            shutil.copytree(self.target / 'node_modules' / self.name, cwd / 'node_modules' / self.name)
            return result
        before = inventory(self.target)
        with patch('dsh_pack.importer.subprocess.run', side_effect=hoist), self.assertRaises(PackImportError) as error:
            import_pack(self.source, self.home, options=replace(self.managed, allow_partial_plugins=True))
        self.assertEqual(error.exception.code, 'HOST_BUNDLE_MISMATCH')
        self.assertEqual(inventory(self.target), before)
        self.assertFalse((self.home / 'profiles/source').exists())

    def test_verify_detects_shadow_even_if_not_declared(self):
        with patch('dsh_pack.importer.subprocess.run', side_effect=self.manager):
            result = import_pack(self.source, self.home, options=self.managed)
        shutil.copytree(self.target / 'node_modules' / self.name, result.profile_path / 'node_modules' / self.name)
        verification = _composition_step(VerifyOptions(self.home, result.profile_path.name))
        self.assertEqual(verification.status, 'FAIL')
        self.assertIn('HOST_BUNDLE_MISMATCH', str(verification.evidence))

    def test_reference_only_still_checks_host_content(self):
        data = read(self.source)
        web = next(row for row in data.plugins_lock['plugins'] if row['name'] == self.name)
        del data.plugin_artifacts[web['artifact']['path'].removeprefix('plugins/')]
        web['artifact'] = {'mode': 'reference-only'}
        path = create(data, self.root / 'ref.dshcrate')
        options = replace(self.managed, reference_plugin_sources={self.name: self.modules / self.name})
        with patch('dsh_pack.importer.subprocess.run', side_effect=self.manager):
            result = import_pack(path, self.home, options=options)
            self.check_profile(result.profile_path)
            (self.modules / self.name / 'index.js').write_text('modified')
            with self.assertRaises(PackImportError) as failure:
                import_pack(path, self.home, options=replace(options, target_profile_name='other'))
        self.assertEqual(failure.exception.code, 'HOST_BUNDLE_MISMATCH')
        self.assertFalse((self.home / 'profiles/other').exists())

    def test_cannot_claim_an_unverified_profile_dependency_as_a_host_bundle(self):
        data = read(self.source)
        web = next(row for row in data.plugins_lock['plugins'] if row['name'] == self.name)
        web['runtime']['source'] = 'profile-dependency'
        path = create(data, self.root / 'local.dshcrate')
        with self.assertRaises(PackImportError) as error:
            create_import_plan(path, self.home, options=self.managed)
        self.assertEqual(error.exception.code, 'HOST_BUNDLE_MISMATCH')

    @unittest.skipUnless(os.environ.get('CRATE_PNPM_COMMAND'), 'requires existing offline pnpm')
    def test_manager_retry_can_skip_a_broken_third_party_plugin(self):
        profile = self.root / 'source'
        entry = profile / 'node_modules/new-plugin/package.json'
        package = json.loads(entry.read_bytes())
        package['dependencies'] = {'crate-unavailable-test-fixture': '9999.0.0'}
        entry.write_text(json.dumps(package))
        pack = export_profile(profile, self.root / 'broken.dshcrate',
                              options=ExportOptions(environment=self.env, export_mode='freeze')).path
        result = import_pack(pack, self.home, options=replace(self.managed, allow_partial_plugins=True))
        self.assertEqual([r['name'] for r in result.as_dict()['skippedPlugins']], ['new-plugin'])
        self.check_profile(result.profile_path)

    @unittest.skipUnless(os.environ.get('CRATE_PNPM_COMMAND'), 'requires existing offline pnpm')
    def test_web_only_profile_does_not_need_a_dummy_dependency(self):
        profile = self.root / 'webonly'
        profile.mkdir()
        (profile / 'package.json').write_text(json.dumps({
            'name': 'webonly', 'dependencies': {}, 'dsh': {'profile': {'bundles': [self.name]}}}))
        pack = export_profile(profile, self.root / 'only.dshcrate',
                              options=ExportOptions(environment=self.env, export_mode='freeze')).path
        result = import_pack(pack, self.home, options=self.managed)
        self.check_profile(result.profile_path)

    @unittest.skipUnless(os.environ.get('CRATE_PNPM_COMMAND'), 'requires existing offline pnpm')
    def test_managed_import_leaves_web_app_to_the_installation(self):
        before = inventory(self.modules)
        result = import_pack(self.source, self.home, options=self.managed)
        profile = result.profile_path
        self.check_profile(profile)
        self.assertNotIn(self.name, (profile / 'pnpm-lock.yaml').read_text(encoding='utf8'))
        self.assertTrue((profile / 'node_modules/third-party/package.json').is_file())
        self.assertEqual(inventory(self.modules), before)
        again = export_profile(profile, self.root / 'roundtrip.dshcrate',
                               options=ExportOptions(environment=self.env, export_mode='freeze'))
        web = next(row for row in again.data.plugins_lock['plugins'] if row['name'] == self.name)
        self.assertEqual(web['runtime']['source'], 'installation-anchor')
        self.assertEqual(web['runtime']['version'], '0.2.2-rc.3')

    @unittest.skipUnless(os.environ.get('CRATE_PNPM_COMMAND'), 'requires existing offline pnpm')
    def test_incremental_removes_old_shadow_and_preserves_local_plugin(self):
        # 仅删除声明无法修好旧环境，未登记的目录仍会被 DSH 解析。
        original = json.loads((self.target / 'package.json').read_bytes())
        del original['dependencies'][self.name]
        (self.target / 'package.json').write_text(json.dumps(original))
        old_tree = inventory(self.target)
        work = self.root / 'preview'
        work.mkdir()
        preview, _, _ = plan_incremental(self.source, self.home, 'target', 'add', self.managed, work)
        self.assertEqual(inventory(self.target), old_tree)
        run = self.root / 'run'
        run.mkdir()
        result = execute_incremental(self.source, self.home, 'target', 'add', self.managed, preview['planToken'], run)
        self.check_profile(self.target)
        self.assertEqual((self.target / 'node_modules/third-party/local-only.txt').read_text(),
                         'keep exact third-party local patch')
        self.assertEqual(result['snapshot']['status'], 'retained')
        self.assertEqual(result['incremental']['hostRuntimeAdaptations'][0]['name'], self.name)

    def test_modified_host_cannot_replace_the_verified_artifact(self):
        self.host[self.name]['files']['index.js'] = '0' * 64
        before = inventory(self.target)
        with self.assertRaises(PackImportError) as error:
            create_import_plan(self.source, self.home, options=self.managed)
        self.assertEqual(error.exception.code, 'HOST_BUNDLE_MISMATCH')
        self.assertEqual(inventory(self.target), before)
