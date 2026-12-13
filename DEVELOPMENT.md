# DSH Crate 开发与版本核对

当前功能及安装方式见 [README](README.md)，版本变化和限制见[版本状态](docs/CURRENT-STATUS.md)。开发从独立仓库 [joezhou172/dsh-crate-web](https://github.com/joezhou172/dsh-crate-web) 开始。核对 `git status --short --branch` 和 `git worktree list` 后再选分支。目录名可能保留创建时的版本号。

## 本地检查

在仓库根目录执行以下命令。第二条以一个已发布版本为例，查其他版本时替换标签名。

```powershell
python -B scripts/check_version.py
python -B scripts/check_version.py --tag v0.1.2-preview.27
```

- 第一条读取工作区，核对 npm 包元数据、Core、排障 Skill、安装命令、版本说明、诊断文档和桌面组件清单。输出包含目录、分支、提交与修改状态。`dirty: true` 表示有未提交内容，版本检查通过也不能将这些内容归入当前提交。
- 第二条直接读取本地标签所指提交的包、Core 和 Skill 文件，不会切换分支。缺标签时先查远端是否有该标签，不能拿当前工作区代替。两条命令均不联网，也不触发发布。
- 定位已发布版本时，分别核对 [npm 渠道](https://registry.npmjs.org/-/package/dsh-crate-web/dist-tags)中的 `latest` 和 `preview`，以完整版本取包。对照 npm 的 `dist.integrity` 和 [GitHub Release](https://github.com/joezhou172/dsh-crate-web/releases) 制品的 SHA-256。源码一致性、发布制品一致性与运行验收分开记录。

## 合并和发布

面向 `main` 的 PR 和 `main` 上的新提交都会运行 [Crate CI](.github/workflows/ci.yml)。它在 Windows 上用 Python 3.14 和 Node.js 24 检查版本与提交内容，执行 Python 测试和可独立运行的 Node 测试。缺少精确宿主、pnpm 或运行时夹具而跳过的用例仍属未测。真实 DSH 兼容性需要单独验收。

### 从 GitHub 预发布版自动发布

发布预发布版即确认维护者已经在本机验收了所附的插件包。该操作将触发 [npm 发布工作流](.github/workflows/publish-dsh-crate-web.yml)，通过检查后自动更新 npm 的 `preview` 渠道。普通提交、PR、单独推送标签、保存草稿、编辑说明和发布正式版都不会触发 npm 写入。

1. 将版本改动合并至 `main`，从包含此工作流的主线提交创建 `vX.Y.Z-preview.N` 标签。插件、Core 与排障 Skill 必须使用同一版本。
2. 在 GitHub 创建 Release 草稿，选择该标签、勾选预发布版，先上传已验收的 `dsh-crate-web-X.Y.Z-preview.N.tgz` 及配套桌面组件。将本机 TGZ 的 SHA-256 与 GitHub 记录的摘要核对一致，再发布草稿。
3. 查看 [Actions](https://github.com/joezhou172/dsh-crate-web/actions/workflows/publish-dsh-crate-web.yml)。工作流读取发布事件中该文件的 SHA-256，确认标签未移动且属于主线，核对源码版本，再下载、扫描并在空环境安装同一制品。通过后用相同的主线脚本和已校验的制品执行 npm 可信发布，最后从注册表重新下载并核对字节。

同版本同制品会跳过重复发布，不移动渠道。同版本内容不同、渠道可能回退、文件缺失或摘要不符时会停止。npm 的 `latest` 保持不变。发布成功后注册表可能短暂返回 404，先查看重试的最终结果。

使用 GitHub 界面或以维护者身份运行 GitHub CLI 发布。GitHub 的[事件触发规则](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow)会阻止其他工作流使用默认 `GITHUB_TOKEN` 创建的 Release 触发后续发布。发布时缺附件、事后才上传、事件缺摘要或使用旧工作流标签时，请先核对原始验收包，再走手动入口。

### 手动校验与补发

在同一工作流选择 `Run workflow`，分支选 `main`，填写不带 `v` 的完整 Preview 版本和本机已验收 tgz 的 SHA-256。手动入口也会核对对应标签、制品及空环境安装结果。

默认只校验。Actions 标题显示“仅校验，不发布”，`publish` 作业显示 `Skipped` 属于预期。校验作业会回读上传至 Actions 的制品，核对 npm 上的版本和内容，并将结果写入运行摘要。只读查询无法验证 npm 写入权限。

确认需要补发时重新运行并勾选发布选项。保留既有可信发布工作流文件名和仓库身份，只有实际发布作业获得 OIDC 权限。不要在仓库中添加 npm 长期令牌。

## 历史标签注意事项

2026-12-13 核对发现，`v0.1.2-preview.14` 以及 `v0.1.2-preview.16` 至 `v0.1.2-preview.19` 这五个标签所指源码的 `package.json` 均声明 `0.1.2-preview.6`。其中 Preview.18 和 Preview.19 指向同一提交 `56eaec2`。对应 npm 制品内的包、Core 和 Skill 版本与各自发布号一致，下载文件的 SHA-256 与各自 GitHub Release 资产摘要一致。复现这些版本时按发布制品核对，保留标签原有指向。
