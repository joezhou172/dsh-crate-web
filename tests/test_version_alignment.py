"""只使用本地文件和模拟 Git 对象，覆盖版本漂移和历史标签。"""
import json
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import check_version as check


class VersionAlignmentTests(unittest.TestCase):
    def setUp(self):
        self.overrides = {}
        self.version = json.loads(self.read("package.json"))["version"]
        self.other = self.version + ".1"

    def read(self, path):
        return self.overrides[path] if path in self.overrides else (check.ROOT / path).read_bytes()

    def change(self, path, old, new):
        source = self.read(path)
        self.assertIn(old, source)
        self.overrides[path] = source.replace(old, new, 1)

    def test_checkout_and_windows_line_endings(self):
        self.assertEqual(check.check_identity(self.read), self.version)
        for end in (b"\r\n", b"\n"):
            def text(path):
                return self.read(path).replace(b"\r\n", b"\n").replace(b"\n", end)
            check.check_references(text, self.version)

    def test_core_and_skill_cannot_drift(self):
        for path in ("core/dsh_pack/_version.py", "skills/dsh-crate-troubleshooting/compatibility.json"):
            with self.subTest(path=path):
                self.overrides.clear()
                self.change(path, self.version.encode(), self.other.encode())
                with self.assertRaisesRegex(ValueError, "Core"):
                    check.check_identity(self.read)

    def test_commented_or_ambiguous_core_version(self):
        path = "core/dsh_pack/_version.py"
        source = self.read(path)
        for candidate in (b"# " + source, source + b"\n" + source):
            self.overrides[path] = candidate
            with self.assertRaisesRegex(ValueError, "Core"):
                check.check_identity(self.read)

    def test_docs_and_component_cannot_drift(self):
        for path in ("README.md", "docs/CURRENT-STATUS.md",
                     "skills/dsh-crate-troubleshooting/reference/diagnostics.generated.md",
                     "packaging/desktop-bootstrap/manifest.json"):
            with self.subTest(path=path):
                self.overrides.clear()
                self.change(path, self.version.encode(), self.other.encode())
                with self.assertRaises(ValueError):
                    check.check_references(self.read, self.version)
        self.overrides.clear()
        self.change("README.md", b"add dsh-crate-web@", b"add dsh-crate-web@9.")
        with self.assertRaisesRegex(ValueError, "安装命令"):
            check.check_references(self.read, self.version)

    def test_component_integrity(self):
        self.overrides["packaging/desktop-bootstrap/component.json"] = b"{}"
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            check.check_references(self.read, self.version)

    def test_tag_read_uses_resolved_commit_not_checkout(self):
        tag = "v" + self.version
        oid = "a" * 40

        def git(*args):
            if args[0] == "rev-parse":
                self.assertEqual(args[-1], "refs/tags/" + tag + "^{commit}")
                return (oid + "\n").encode()
            self.assertEqual(args[:2], ("cat-file", "blob"))
            self.assertTrue(args[-1].startswith(oid + ":"))
            return self.read(args[-1].split(":", 1)[1])

        with patch.object(check, "git", side_effect=git):
            self.assertEqual(check.inspect(tag)["commit"], oid)
            self.change("package.json", self.version.encode(), self.other.encode())
            with self.assertRaisesRegex(ValueError, "package.json"):
                check.inspect(tag)

    def test_tag_must_exist_and_be_a_preview(self):
        with patch.object(check, "git", side_effect=subprocess.CalledProcessError(1, "git")) as git:
            for invalid in ("", "HEAD", "v1.2.3", "v1.2.3-preview.2^", "--help"):
                with self.assertRaises(ValueError):
                    check.inspect(invalid)
            git.assert_not_called()
            with self.assertRaisesRegex(ValueError, "本地无法解析"):
                check.inspect("v" + self.version)
