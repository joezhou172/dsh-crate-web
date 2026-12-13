"""发布检查的攻击样本全部在测试中合成，日志不得包含值。"""
import io
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
import zipfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from release_guard import scan_blob, inspect_tarball, inspect_windows_terminal_assets, WINDOWS_TERMINAL_FILES
from release_policy import validate_metadata


class ReleaseGuardTests(unittest.TestCase):
    def test_windows_terminal_delivery_requires_all_exact_patch_assets(self):
        payloads = {name: (ROOT / name).read_bytes() for name in WINDOWS_TERMINAL_FILES}
        self.assertEqual(inspect_windows_terminal_assets(payloads), [])
        name = next(name for name in payloads if name.endswith('.patch'))
        corrupt = dict(payloads, **{name: payloads[name] + b'changed'})
        self.assertTrue(any(x['rule'] == 'windows-terminal-patch-hash' for x in inspect_windows_terminal_assets(corrupt)))
        missing = dict(payloads)
        del missing[name]
        self.assertTrue(any(x['path'] == name and x['rule'] == 'missing-required-file' for x in inspect_windows_terminal_assets(missing)))
        path = 'packaging/windows-terminal/manifest.json'
        manifest = json.loads(payloads[path])
        manifest['patches'][0]['patch'] = '../outside.patch'
        invalid = dict(payloads, **{path: json.dumps(manifest).encode()})
        self.assertTrue(any(x['rule'] == 'windows-terminal-manifest' for x in inspect_windows_terminal_assets(invalid)))

    def test_tokens_and_local_credentials_are_reported_without_values(self):
        token = b"npm" + b"_" + b"aB9z" * 10
        report = scan_blob("source.ts", b"first\n" + token)
        self.assertEqual(report[0]["line"], 2)
        self.assertNotIn(token.decode(), json.dumps(report))
        self.assertEqual(scan_blob("data", b"plain-local-value", ["plain-local-value"])[0]["rule"], "known-local-credential")

    def test_realistic_literal_and_private_key_block_are_rejected(self):
        self.assertTrue(scan_blob("config.json", b'"apiKey": "' + b"zX9cQ4bN" * 4 + b'"'))
        key = b"-----BEGIN " + b"PRIVATE KEY-----\n" + b"ABCD" * 24 + b"\n-----END PRIVATE KEY-----"
        self.assertTrue(scan_blob("key.pem", key))

    def test_named_test_fixtures_and_secret_references_are_not_credentials(self):
        for payload in [b'apiKey: "SENSITIVE_FIXTURE_VALUE"', b'apiKey: "${API_KEY}"', b'apiKey: "CRATE_VERIFY_NO_MODEL_REQUESTS"', b'-----BEGIN PRIVATE KEY-----']:
            self.assertEqual(scan_blob("test.py", payload), [])

    def test_zip_payload_is_scanned(self):
        content = io.BytesIO()
        with zipfile.ZipFile(content, "w") as archive:
            archive.writestr("config.txt", b"npm" + b"_" + b"Ab9x" * 10)
        self.assertTrue(any("!config.txt" in item["path"] for item in scan_blob("runtime.zip", content.getvalue())))

    def test_tarball_refuses_escape_link_duplicate_and_extra_files(self):
        for name, kind in [("package/../escape", None), ("package/link", tarfile.SYMTYPE), ("package/.env", None), ("package/tests/test.py", None), ("package/skills/dsh-crate-troubleshooting/tests/run_tests.py", None)]:
            with self.subTest(name=name), tempfile.TemporaryDirectory() as directory:
                file = Path(directory) / "sample.tgz"
                with tarfile.open(file, "w:gz") as archive:
                    item = tarfile.TarInfo(name)
                    if kind:
                        item.type = kind
                        item.linkname = "outside"
                    archive.addfile(item, io.BytesIO(b""))
                self.assertEqual(inspect_tarball(file)["status"], "FAIL")

    def test_preview_version_tag_and_metadata_are_enforced(self):
        pkg = {"name": "dsh-crate-web", "version": "0.1.1-preview.1", "publishConfig": {"access": "public", "tag": "preview"}, "repository": {"url": "git+https://github.com/joezhou172/dsh-crate-web.git"}}
        self.assertEqual(validate_metadata(pkg, "tag", "v0.1.1-preview.1"), pkg["version"])
        with self.assertRaises(ValueError): validate_metadata(pkg, "tag", "v0.1.0")
        with self.assertRaises(ValueError): validate_metadata(dict(pkg, version="0.1.1"))
        with self.assertRaises(ValueError): validate_metadata(dict(pkg, publishConfig={"access": "public"}))
        with self.assertRaises(ValueError): validate_metadata(dict(pkg, repository={"url": "https://github.com/joezhou172/open-dsh-stack.git"}))

    def test_publish_decision_and_hash_validation_without_network(self):
        node = """
import {publicationDecision,validateAudit} from './scripts/npm-release.mjs';
import assert from 'node:assert/strict';
assert.equal(publicationDecision(404,null,'a'),'publish');
assert.equal(publicationDecision(200,'a','a'),'skip');
for(const status of [401,403,429,500]) assert.throws(()=>publicationDecision(status,null,'a'));
assert.throws(()=>publicationDecision(200,'old','new'));
const hash='a'.repeat(64);
const audit={status:'PASS',package:'dsh-crate-web',version:'0.1.1-preview.1',filename:'release.tgz',sha256:hash};
validateAudit(audit,hash,hash);
assert.throws(()=>validateAudit(audit,hash,'b'.repeat(64)));
assert.throws(()=>validateAudit({...audit,filename:'../outside'},hash,hash));
"""
        subprocess.run(["node", "--input-type=module", "-e", node], cwd=ROOT, check=True, capture_output=True)

    def test_workflow_does_not_publish_pr_or_repack_in_publish_job(self):
        data = (ROOT / ".github/workflows/publish-dsh-crate-web.yml").read_text(encoding="utf-8")
        self.assertIn("workflow_dispatch:", data)
        self.assertNotIn("pull_request:", data)
        self.assertEqual(data.count("github.ref == 'refs/heads/main'"), 2)
        publish = data.split("\n  publish:\n", 1)[1]
        self.assertNotIn("npm pack", publish)
        self.assertIn("actions/download-artifact@", publish)
        self.assertIn("EXPECTED_SHA256", publish)
        self.assertIn("github.event.repository.private == false", publish)
        self.assertNotIn("NODE_AUTH_TOKEN:", data)

    def test_manual_check_is_distinct_from_a_publish_request(self):
        data = (ROOT / ".github/workflows/publish-dsh-crate-web.yml").read_text(encoding="utf-8")
        title = next((line for line in data.splitlines() if line.startswith("run-name:")), "")
        self.assertIn("inputs.publish", title)
        self.assertIn("仅校验", title)
        self.assertIn("inputs.version", title)
        validate, publish = data.split("\n  publish:\n", 1)
        self.assertIn("default: false", validate)
        self.assertIn("GITHUB_STEP_SUMMARY", validate)
        self.assertIn("未发布到 npm", validate)
        self.assertNotIn("id-token: write", validate)
        self.assertIn("id-token: write", publish)
        self.assertNotIn("npm-release.mjs release", validate)
        self.assertIn("node scripts/npm-release.mjs --check-only work/checked-preview", validate)

    def test_check_only_exercises_the_same_node24_artifact_transfer_as_publish(self):
        data = (ROOT / ".github/workflows/publish-dsh-crate-web.yml").read_text(encoding="utf-8")
        validate, publish = data.split("\n  publish:\n", 1)
        self.assertRegex(validate, r"actions/upload-artifact@[0-9a-f]{40}  # v7\.\d+\.\d+")
        download = next(line.strip().removeprefix("- ") for line in publish.splitlines()
                        if "actions/download-artifact@" in line)
        self.assertRegex(download, r"actions/download-artifact@[0-9a-f]{40}  # v8\.\d+\.\d+")
        self.assertIn(download, validate)
        self.assertLess(validate.index("actions/upload-artifact@"), validate.index(download))
        self.assertLess(validate.index(download), validate.index("--check-only"))
        for job in (validate, publish):
            transfer = job.split(download, 1)[1].split("\n      - ", 1)[0]
            self.assertIn("name: checked-preview", transfer)
            self.assertIn("digest-mismatch: error", transfer)
        self.assertIn("path: work/checked-preview", validate)
        self.assertIn("path: release", publish)

    def test_release_requires_source_tag_before_downloading_the_artifact(self):
        data = (ROOT / ".github/workflows/publish-dsh-crate-web.yml").read_text(encoding="utf-8")
        validate, publish = data.split("\n  publish:\n", 1)
        steps = ["fetch-depth: 0", "manual-release.py inputs",
                 'scripts/check_version.py --tag "v${RELEASE_VERSION}"',
                 'gh release download "v${RELEASE_VERSION}"', "manual-release.py audit"]
        positions = [validate.index(step) for step in steps]
        self.assertEqual(positions, sorted(positions))
        self.assertIn("needs: validate", publish)
        self.assertIn("inputs.publish == true", publish)

    def test_published_preview_only_uses_validated_inputs_and_the_same_main_snapshot(self):
        data = (ROOT / ".github/workflows/publish-dsh-crate-web.yml").read_text(encoding="utf-8")
        trigger, jobs = data.split("\njobs:\n", 1)
        self.assertIn("  release:\n    types: [published]", trigger)
        self.assertNotIn("  push:", trigger)
        self.assertNotIn("  pull_request:", trigger)
        validate, publish = jobs.split("\n  publish:\n", 1)
        for job in (validate, publish):
            condition = job.split("runs-on:", 1)[0]
            for guard in ("github.event_name == 'release'", "github.event.action == 'published'",
                          "github.event.release.prerelease == true", "github.event.release.draft == false",
                          "github.event_name == 'workflow_dispatch'", "github.ref == 'refs/heads/main'"):
                self.assertIn(guard, condition)
        self.assertIn("'refs/heads/main' || github.sha", validate)
        self.assertIn("manual-release.py inputs --github-output", validate)
        self.assertIn("steps.candidate.outputs.sha256", validate)
        self.assertIn("steps.candidate.outputs.version", validate)
        self.assertIn("ref: ${{ needs.validate.outputs.source }}", publish)
        self.assertIn("needs.validate.outputs.version", publish)
        self.assertIn("needs.validate.outputs.sha256", publish)
        self.assertNotIn("inputs.version", publish)
        self.assertNotIn("inputs.sha256", publish)
        self.assertNotIn("github.event.release.body", data)

    def test_ci_has_no_publish_permissions_or_publication_commands(self):
        ci = (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
        self.assertIn("pull_request:", ci)
        self.assertIn("push:", ci)
        self.assertIn("contents: read", ci)
        self.assertIn("persist-credentials: false", ci)
        for marker in ("pull_request_target:", "write-all", ": write", "secrets.",
                       "npm publish", "npm-release.mjs release", "manual-release.py audit"):
            self.assertNotIn(marker, ci)
        for check in ("scripts/check_version.py", "unittest discover", "node --test"):
            self.assertIn(check, ci)

    def test_publish_argument_is_unambiguously_a_local_tarball(self):
        node = """
import {publishArguments} from './scripts/npm-release.mjs';
import {resolve,isAbsolute} from 'node:path';
import assert from 'node:assert/strict';
const input='release/dsh-crate-web-0.1.2-preview.2.tgz';
const args=publishArguments(input);
assert.equal(args[0],'publish');
assert(isAbsolute(args[1]),'npm must receive a local path, not a GitHub shorthand');
assert.equal(args[1],resolve(input));
assert.equal(args[args.indexOf('--tag')+1],'preview');
assert(args.includes('--ignore-scripts'));
assert(args.includes('--fetch-retries=0'));
"""
        subprocess.run(["node", "--input-type=module", "-e", node], cwd=ROOT, check=True, capture_output=True)


if __name__ == "__main__": unittest.main()
