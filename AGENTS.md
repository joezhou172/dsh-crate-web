# DSH Crate 插件

在这个仓库维护 DeepSeek Harness 的环境迁移插件 `dsh-crate-web`。面向用户和协作者的说明、审查和交付记录使用简体中文。

## 开始工作

1. 核对 `git rev-parse --show-toplevel`、`git status --short --branch` 和 `git worktree list`。确认目标仓库是 `joezhou172/dsh-crate-web`，以根目录 `package.json` 为准。保留已有修改，按任务使用独立分支。
2. 查产品行为先读 [README](README.md)，查当前版本与限制读 [版本状态](docs/CURRENT-STATUS.md)。遇到旧 Stack 工程、同名目录或带版本号的工作树，先核对提交和包名。旧版规划只用于回溯。
3. 宿主入口为 `src/index.ts`，设置页入口为 `src/client/index.tsx`，Python 源码在 `core/dsh_pack/`。插件使用自己的 Core。修改源码后按需生成产物，保留 `lib/`、随包运行时与源码的对应关系。

## 版本与交付

- 核对工作区、追查历史版本或准备发布时，按[开发说明](DEVELOPMENT.md)运行只读检查。区分工作区内容、Git 提交、标签、发布制品和 npm 渠道。历史标签可能与源码版本不符，复现时另核对制品摘要。
- 修改 Desktop 支持前读[桌面兼容说明](docs/desktop-compatibility.md)，按宿主制品和哈希判断适用范围。涉及导入、恢复或启动的测试使用独立的 `DSH_HOME`，保留原 Profile 和失败回滚证据。模型配置只记录所需密钥名称，凭据值不得进入包、测试记录或仓库。
- 运行与变更相关的检查，区分静态验证、单元测试和真实 DSH 验收。兼容性结论注明实际 OS、Node、DSH、插件及制品版本。按执行证据使用 `PASS`、`FAIL`、`UNTESTED` 和 `DEGRADED`。
- 保护用户改动。提交、合并、改写标签、发布、远程写入、调用付费模型和改动用户环境须有明确授权。统一托管保持暂停。
