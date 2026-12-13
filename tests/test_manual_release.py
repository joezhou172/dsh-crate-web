import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
spec = importlib.util.spec_from_file_location('manual_release', ROOT / 'scripts/manual-release.py')
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)

class ManualReleaseTests(unittest.TestCase):
    def test_preview_only_and_no_shell_input(self):
        for version in ['1.2.3', '../preview', '0.1.2-preview.14;echo x', '0.1.2-preview.14\n']:
            with self.subTest(version=version), patch.dict(os.environ, {'RELEASE_VERSION': version, 'EXPECTED_SHA256': 'a' * 64}):
                with self.assertRaises(ValueError):
                    release.release_inputs()

    def test_valid_identity(self):
        with patch.dict(os.environ, {'RELEASE_VERSION': '0.1.2-preview.14', 'EXPECTED_SHA256': 'a' * 64}):
            self.assertEqual(release.release_inputs(), ('0.1.2-preview.14', 'a' * 64))

    def test_hash_mismatch_stops_before_archive_read(self):
        with patch.dict(os.environ, {'RELEASE_VERSION': '0.1.2-preview.14', 'EXPECTED_SHA256': 'a' * 64}), patch.object(Path, 'read_bytes', return_value=b'changed'), patch.object(release, 'inspect_tarball') as inspect:
            with self.assertRaisesRegex(ValueError, '不一致'):
                release.audit()
            inspect.assert_not_called()

class ReleaseEventTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.event = Path(tmp.name) / 'event.json'
        self.tag = 'v0.1.2-preview.28'
        self.commit = 'c' * 40
        self.asset = {'name': 'dsh-crate-web-0.1.2-preview.28.tgz',
                      'state': 'uploaded', 'digest': 'sha256:' + 'a' * 64}
        self.preview = {'tag_name': self.tag, 'draft': False, 'prerelease': True,
                        'assets': [{'name': 'desktop.json'}, self.asset]}
        self.env = {'GITHUB_REPOSITORY': 'joezhou172/dsh-crate-web', 'GITHUB_EVENT_NAME': 'release',
                    'GITHUB_REF': 'refs/tags/' + self.tag, 'GITHUB_SHA': self.commit,
                    'GITHUB_EVENT_PATH': str(self.event),
                    'RELEASE_VERSION': '9.9.9-preview.9', 'EXPECTED_SHA256': 'f' * 64}

    def request(self, action='published', **fields):
        self.event.write_text(json.dumps({'action': action, 'release': {**self.preview, **fields}}),
                              encoding='utf-8')
        with patch.dict(os.environ, self.env):
            return release.workflow_inputs()

    def test_published_asset_wins_over_manual_fields_and_unrelated_files(self):
        with patch.object(release, 'git', return_value=self.commit.encode()) as git:
            self.assertEqual(self.request(), ('0.1.2-preview.28', 'a' * 64))
            git.assert_any_call('rev-parse', '--verify', 'refs/tags/' + self.tag + '^{commit}')
            git.assert_any_call('merge-base', '--is-ancestor', self.commit, 'HEAD')

    def test_wrong_event_or_tag_cannot_publish(self):
        with patch.object(release, 'git') as git:
            for fields in [{'action': 'edited'}, {'action': 'created'}, {'draft': True},
                           {'prerelease': False}, {'tag_name': 'v0.1.2'},
                           {'tag_name': 'v1.2.3-preview.1\n'}, {'tag_name': 'v0.1.2-preview.29'}]:
                with self.subTest(fields=fields), self.assertRaises(ValueError):
                    self.request(**fields)
            for key, value in [('GITHUB_REF', 'refs/heads/main'), ('GITHUB_EVENT_NAME', 'push'),
                               ('GITHUB_EVENT_NAME', 'pull_request'), ('GITHUB_REPOSITORY', 'other/fork')]:
                with self.subTest(key=key, value=value), patch.dict(self.env, {key: value}), self.assertRaises(ValueError):
                    self.request()
            git.assert_not_called()

    def test_single_uploaded_asset_with_an_exact_digest_is_required(self):
        for assets in [[], [self.asset, self.asset], [{'name': 'different.tgz'}],
                       [dict(self.asset, state='new')], [dict(self.asset, digest=None)],
                       [dict(self.asset, digest='sha512:' + 'a' * 64)],
                       [dict(self.asset, digest=self.asset['digest'] + '\nextra=value')]]:
            with self.subTest(assets=assets), self.assertRaises(ValueError):
                self.request(assets=assets)

    def test_retargeted_tag_or_commit_outside_main_is_rejected(self):
        with patch.object(release, 'git', return_value=b'd' * 40), self.assertRaisesRegex(ValueError, '标签'):
            self.request()
        failure = subprocess.CalledProcessError(1, ['git', 'merge-base'])
        with patch.object(release, 'git', side_effect=[self.commit.encode(), failure]), self.assertRaisesRegex(ValueError, 'main'):
            self.request()

    def test_manual_inputs_still_require_main_and_a_verified_digest(self):
        self.env['GITHUB_EVENT_NAME'] = 'workflow_dispatch'
        with self.assertRaisesRegex(ValueError, 'main'):
            self.request()
        self.env['GITHUB_REF'] = 'refs/heads/main'
        self.assertEqual(self.request(), ('9.9.9-preview.9', 'f' * 64))
        self.env['EXPECTED_SHA256'] = ''
        with self.assertRaisesRegex(ValueError, 'SHA-256'):
            self.request()


if __name__ == '__main__':
    unittest.main()
