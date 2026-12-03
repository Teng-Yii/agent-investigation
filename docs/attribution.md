# 上游与实现归属

本产品使用 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 0.2.2-rc.1，保留其原生会话、模型执行、工具与持久事件。MIT 文本见 `licenses/dsh-LICENSE`。

本产品包含可选上下文组件 [billion-context](https://github.com/ranxianglei/billion-context) 0.1.213（内含 [acp-kernel](https://github.com/ranxianglei/acp-kernel)）。其压缩与恢复能力归上游。许可文本包含 MIT 及额外产品表面出处要求，全文见 `licenses/billion-context-LICENSE`；不能只标成无附加条件 MIT。当前 UI 默认使用 dsh 原生上下文，也可明确选择 billion，由隔离 worker 执行。

设计参考（未安装为本产品运行依赖、未复制实现代码）：

- [claude-mem](https://github.com/thedotmack/claude-mem/tree/8618199533e3f93f7d2d039a9f34234eed81f7e6)：自动观察、分层检索和逐记录同步思想。阅读 `src/services/sync/ChromaSync.ts`。本项目采用 PostgreSQL outbox/revision、人确认与撤回规则；没有宣称复刻其完整语义记忆或 Chroma 检索能力。
- [OpenMausBot](https://github.com/milind-soni/OpenMausBot/tree/3f81576655ca45af91bfaaa63dc37251222828eb)：后续消息持久排队、线程执行边界。阅读 `server/channel-queue.ts`。本项目自行实现取消优先、scope revision、任务租约和迟到结果隔离。

预算账本、调查领域对象、范围与引用约束、受限 Skill、策略 trace 和评测协议是本项目实现。依赖清单以 package-lock 为准。本仓库仅分发项目源码、文档与示例，不包含已安装依赖或第三方原生二进制。第三方组件继续适用各自许可证；真实模型的效果与成本需要在目标任务上独立验证。

工作台在构建时使用 Marked 将随包的 Markdown 笔记渲染为浏览器帮助页。构建入口为 `scripts/build-tutorial.mjs`，依赖版本由 `package-lock.json` 固定。

本项目原创源码、文档与合成示例的许可为 [PolyForm Noncommercial 1.0.0](../LICENSE)，仅限该许可证规定的非商用用途。该许可不覆盖或变更上文第三方组件的原有许可。
