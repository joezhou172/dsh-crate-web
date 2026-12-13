# 参与 DSH Crate

## 反馈问题

请用[反馈表单](https://github.com/joezhou172/dsh-crate-web/issues/new?template=crate-feedback.yml)写明系统、Node、DSH、Crate 和相关插件的准确版本。说明正在做什么、复现步骤、期望结果和实际结果。迁移问题请区分新建环境与增量导入。

公开内容只保留已脱敏的必要片段。请勿上传密钥、令牌、凭据文件、私人会话、整份环境包或未经检查的诊断报告。

## 提交改动

从最新 `main` 创建任务分支，说明本次要解决的问题。修改插件时同步核对受影响的源码、构建产物和测试。测试用独立的 `DSH_HOME`，避免修改日用环境。

版本核对与检查入口见[开发说明](DEVELOPMENT.md)。可在仓库根目录用 Python 3.14 和 Node.js 24 运行以下检查。

```powershell
python -B scripts/check_version.py
python -B -m unittest discover -s tests -p "test_*.py" -v
node --test tests/verify_published_release.mjs
```

完整自动检查见 [Crate CI](.github/workflows/ci.yml)。PR 请写明影响范围、测试环境、实际结果和未覆盖项。若涉及导入、覆盖或回滚，请附原环境保护和失败恢复的验证结果。运行测试不会授权发布。
