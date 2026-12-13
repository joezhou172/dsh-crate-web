"""只读检查本地 Crate 工作区或一个已获取的 Preview 标签。"""
import argparse
import hashlib
import json
import re
import subprocess
import sys

from release_policy import ROOT, validate_metadata, validate_source_versions


def git(*args):
    return subprocess.check_output(
        ["git", "--no-optional-locks", "-C", str(ROOT), *args], stderr=subprocess.PIPE,
    )


def check_identity(read, tag=None):
    pkg = json.loads(read("package.json"))
    if tag and tag != "v" + pkg["version"]:
        raise ValueError(f"{tag} 指向的 package.json 声明了 {pkg['version']}")
    version = validate_metadata(pkg)
    validate_source_versions(
        version, read("core/dsh_pack/_version.py").decode("utf-8"),
        json.loads(read("skills/dsh-crate-troubleshooting/compatibility.json")),
    )
    return version


def check_references(read, version):
    expected = "dsh-crate-web@" + version
    for path in ("README.md", "docs/CURRENT-STATUS.md"):
        text = read(path).decode("utf-8")
        headers = [line for line in text.splitlines() if line.startswith("当前预览版")]
        if len(headers) != 1 or re.findall(r"dsh-crate-web@[\w.-]+", headers[0]) != [expected]:
            raise ValueError(f"{path} 的当前预览版应为 {expected}")
        if path == "README.md":
            installs = re.findall(r"(?m)^dsh plugin [^\n]*?\badd\s+(dsh-crate-web@\S+)", text)
            if not installs or set(installs) != {expected}:
                raise ValueError(f"README.md 的插件安装命令应使用 {expected}")
    reference = "skills/dsh-crate-troubleshooting/reference/diagnostics.generated.md"
    generated = [line for line in read(reference).decode("utf-8").splitlines()
                 if line.startswith("> Generated from ")]
    if len(generated) != 1 or f"crate {version})." not in generated[0]:
        raise ValueError("诊断文档版本不一致，请运行 scripts/generate-skill-reference.py")
    folder = "packaging/desktop-bootstrap/"
    manifest = json.loads(read(folder + "manifest.json"))
    url = f"https://github.com/joezhou172/dsh-crate-web/releases/download/v{version}/{manifest['id']}.json"
    if manifest["url"] != url:
        raise ValueError("桌面组件下载地址与当前版本不一致")
    if hashlib.sha256(read(folder + "component.json")).hexdigest() != manifest["sha256"]:
        raise ValueError("桌面组件与 manifest.json 的 SHA-256 不一致")


def inspect(tag=None):
    if tag is not None:
        if not re.fullmatch(r"v\d+\.\d+\.\d+-preview\.\d+", tag):
            raise ValueError("请指定完整的 Preview 标签名")
        try:
            oid = git("rev-parse", "--verify", f"refs/tags/{tag}^{{commit}}").decode().strip()
        except subprocess.CalledProcessError:
            raise ValueError(f"本地无法解析标签 {tag}，请核对仓库和已获取的标签") from None
        # 直接读取标签对象，避免用当前工作区的文件代替历史源码。
        version = check_identity(lambda path: git("cat-file", "blob", f"{oid}:{path}"), tag)
        return {"scope": "tag", "tag": tag, "commit": oid, "version": version}

    def read(path):
        return (ROOT / path).read_bytes()

    version = check_identity(read)
    check_references(read, version)
    return {"scope": "worktree", "root": str(ROOT), "version": version,
            "branch": git("branch", "--show-current").decode().strip() or None,
            "commit": git("rev-parse", "HEAD").decode().strip(),
            "dirty": bool(git("status", "--porcelain", "-uall"))}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tag", help="仅核对本地标签、包、Core 和 Skill 的版本")
    args = parser.parse_args()
    try:
        result = inspect(args.tag)
    except (ValueError, OSError, KeyError, TypeError, subprocess.CalledProcessError) as exc:
        print(json.dumps({"status": "FAIL", "error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        sys.exit(1)
    print(json.dumps({"status": "PASS", **result}, ensure_ascii=False))
