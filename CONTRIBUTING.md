# 参与 Agent Investigation

欢迎提交安装反馈、可复现缺陷、文档改进或小范围功能修改。首次贡献建议从复跑订单示例或修正文档开始。

本项目为仅限非商用的源码公开项目。提交贡献前请阅读 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)，确认自己有权按本项目许可提交相关代码、文档或示例，不要加入未经授权的业务代码和材料。

## 本地开发

需要 Node.js ≥24.9、npm 与 PostgreSQL。先按 [README](README.md) 启动免 Key 演示，再修改代码。

```sh
npm ci --ignore-scripts --no-audit
npm run setup
npm run build:web
npx vitest run tests/unit
```

完整的 `npm test` 同时包含单元与数据库集成测试。运行前阅读 `compose.test.yml`、`tests/support/` 中的数据库配置，准备独立测试数据库。测试会创建、更新和清理测试数据，不得连接业务数据库。

评测 Python 工具位于 `evaluation/`；运行其测试需要 pytest。提交涉及数据库、预算、权限或证据绑定的修改时，请附相关集成测试结果。

## 提交问题

请提供系统与 Node.js 版本、复现步骤、预期结果和实际结果。日志中删除 API Key、数据库密码、Cookie、个人信息与业务数据。优先使用随包合成示例复现；不要上传生产环境的原始材料。

## 提交改动

说明要解决的问题、改动范围和验证方式。文档源文件在 `项目笔记/`，帮助页由 `npm run build:web` 生成，请勿只修改生成文件。保留 NOTICE、第三方许可文本和上游出处。

真实模型效果与费用需独立测量；模拟测试结果只能支持其覆盖的流程与机制。提交结果时请说明使用模拟模型还是真实供应商。
