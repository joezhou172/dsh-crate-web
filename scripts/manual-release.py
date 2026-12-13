"""核对手动输入或 GitHub 预发布事件，锁定已验收的制品，不重新构建。"""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
from check_version import git
from release_guard import inspect_tarball
from release_policy import validate_metadata

def checked_inputs(version, digest):
    if not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+-preview\.[0-9]+', version):
        raise ValueError('只接受明确的 Preview 版本')
    if not re.fullmatch(r'[0-9a-f]{64}', digest):
        raise ValueError('必须提供已验收制品的 SHA-256')
    return version, digest

def release_inputs():
    return checked_inputs(os.environ.get('RELEASE_VERSION', ''), os.environ.get('EXPECTED_SHA256', ''))

def workflow_inputs():
    """自动发布以发布瞬间的事件为准，不从可编辑的正文或下载后的文件推导预期摘要。"""
    if os.environ.get('GITHUB_REPOSITORY') != 'joezhou172/dsh-crate-web':
        raise ValueError('发布来源仓库不符')
    event = os.environ.get('GITHUB_EVENT_NAME')
    ref = os.environ.get('GITHUB_REF')
    if event == 'workflow_dispatch':
        if ref != 'refs/heads/main':
            raise ValueError('只能从 main 手动运行')
        return release_inputs()
    if event != 'release':
        raise ValueError('不支持的发布事件')

    payload = json.loads(Path(os.environ['GITHUB_EVENT_PATH']).read_bytes())
    release = payload['release']
    if (payload.get('action') != 'published' or release.get('draft') is not False
            or release.get('prerelease') is not True):
        raise ValueError('只接收新发布的 GitHub 预发布版')
    tag = release.get('tag_name', '')
    if not tag.startswith('v') or ref != 'refs/tags/' + tag:
        raise ValueError('GitHub 事件与标签引用不一致')
    version = tag[1:]
    name = f'dsh-crate-web-{version}.tgz'
    assets = [a for a in release.get('assets', []) if a.get('name') == name]
    if len(assets) != 1 or assets[0].get('state') != 'uploaded':
        raise ValueError('发布前应在草稿中上传唯一的对应版本 tgz。可在 main 手动核对已验收制品。')
    match = re.fullmatch(r'sha256:([0-9a-f]{64})', assets[0].get('digest') or '')
    if not match:
        raise ValueError('发布事件缺少有效制品摘要。请在 main 使用本机验收的 SHA-256 手动核对。')
    version, digest = checked_inputs(version, match[1])
    try:
        commit = git('rev-parse', '--verify', ref + '^{commit}').decode().strip()
    except subprocess.CalledProcessError:
        raise ValueError('无法解析发布标签') from None
    if commit != os.environ.get('GITHUB_SHA'):
        raise ValueError('发布后标签指向已变化，停止发布')
    # 自动入口检出的是受保护的 main。允许带版本的提交之后有文档等更新。
    try:
        git('merge-base', '--is-ancestor', commit, 'HEAD')
    except subprocess.CalledProcessError:
        raise ValueError('无法确认发布标签所指提交属于 main 历史') from None
    return version, digest

def audit():
    version, digest = release_inputs()
    path = Path('release') / f'dsh-crate-web-{version}.tgz'
    if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
        raise ValueError('下载制品与本机验收制品不一致')
    report = inspect_tarball(path)
    if report['status'] != 'PASS':
        print(json.dumps(report['findings']))
        raise ValueError('制品安全检查失败')
    with tarfile.open(path, 'r:gz') as archive:
        pkg = json.load(archive.extractfile('package/package.json'))
        if validate_metadata(pkg) != version:
            raise ValueError('制品版本与手动输入不符')
        core = archive.extractfile('package/core/dsh_pack/_version.py').read().decode()
        skill = json.load(archive.extractfile('package/skills/dsh-crate-troubleshooting/compatibility.json'))
        match = re.search(r'__version__\s*=\s*[\'"]([^\'"]+)', core)
        if not match or match[1] != version or skill['skillVersion'] != version:
            raise ValueError('Core、Skill 和 npm 版本不一致')
        if 'package/open-profile-runner.mjs' not in archive.getnames():
            raise ValueError('缺少独立环境启动器')
    report['filename'] = path.name
    Path('release/audit.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps({k: report[k] for k in ('status', 'version', 'sha256', 'fileCount')}))

if __name__ == '__main__':
    if sys.argv[1:] == ['inputs']:
        release_inputs()
    elif len(sys.argv) == 4 and sys.argv[1:3] == ['inputs', '--github-output']:
        version, digest = workflow_inputs()
        with Path(sys.argv[3]).open('a', encoding='utf-8', newline='\n') as output:
            output.write(f'version={version}\nsha256={digest}\n')
        print(f'已锁定 dsh-crate-web@{version}，SHA-256 为 {digest}')
    elif sys.argv[1:] == ['audit']:
        audit()
    else:
        raise SystemExit('需要 inputs 或 audit')
