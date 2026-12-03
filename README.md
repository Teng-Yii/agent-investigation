# Agent Investigation

**源码公开 · 仅限非商用（PolyForm Noncommercial 1.0.0）**

面向研发排障的只读 Agent 工作台。使用者给出问题、材料与允许读取的来源，系统保存本轮依据，组织取证和复核，产出可逐条回到原文的报告。资料不足时可以在原调查补料续查。

![模拟调查报告与证据原文](docs/tutorial/assets/order-evidence.png)

## 第一次打开

下载源码后，先阅读本页和下方 Markdown 笔记。完成 `npm run build:web` 后，可以双击 [开始这里.html](开始这里.html) 离线浏览生成的图文教程。[项目笔记目录](项目笔记/README.md)收录 8 篇主笔记和 8 篇技术专题。给同事或面试官演示时，建议从[一笔订单的源码走读](项目笔记/08-用一笔订单读懂调查链路.md)开始，对照合成日志、实际运行截图、源码和失败用例阅读。

| 你想做什么 | 从哪里开始 |
| --- | --- |
| 五分钟理解项目 | [案例、报告和源码](项目笔记/08-用一笔订单读懂调查链路.md) |
| 亲手跑一次调查 | [安装与部署](项目笔记/03-本地部署与快速开始.md) → [练习与复盘](项目笔记/04-项目流程讲解.md) |
| 深入架构和技术取舍 | [项目架构](项目笔记/02-项目架构.md) → [八个技术专题](项目笔记/05-项目亮点.md) |
| 准备项目经历 | [简历短版与岗位侧重](项目笔记/06-项目简历描述.md) · [一分钟讲解与追问](项目笔记/07-面试%20Q%26A.md) |

工作台内的帮助页由同一套 Markdown 生成。修改笔记后执行 `npm run build:web`，即可更新工作台帮助。

## 运行免 Key 演示

在含有 package.json 的目录运行。需要 Node.js ≥24.9、npm 和可用的 PostgreSQL。以下命令使用 Docker 提供本地数据库，首次安装需要访问依赖源。

```sh
docker compose -f compose.local.yml up -d --wait
npm ci --ignore-scripts --no-audit
npm run setup
npm run build:web
npm run start:demo -- --local-personal
```

打开本机 [4330 工作台](http://127.0.0.1:4330/)，选「个人项目」，在「补充资料」中添加 [订单样例](examples/orders/order-timing.txt) 的文本，资料类型选日志，询问“订单请求 r418 主要慢在排队还是执行？”。点击报告中的引用即可核对第 1 行。在终端按 Ctrl-C 停止工作台；使用上面 Docker 配置时可执行 `docker compose -f compose.local.yml stop` 停止数据库。已有 PostgreSQL 时见安装页的端口和账号说明。

## 源码归属与验证

DSH 提供模型会话、工具循环和持久事件。项目在其上实现了调查范围、引用校验、角色成果验收、续查和预算账本。业务代码在 [调查服务](packages/investigation/src/team/investigations.ts)；双入口适配见 [DSH 插件](packages/dsh-investigation/host.mjs)，评测与审核见 [评测服务](packages/investigation/src/evaluation/api.ts) 和 [Python 汇总](evaluation/src/investigation_eval/report.py)。第三方归属见 [NOTICE](NOTICE) 与 [上游说明](docs/attribution.md)。

[本包的复核命令与验收范围](项目笔记/08-用一笔订单读懂调查链路.md#自己复核这些行为) 区分本地模拟、针对性测试与仍需独立测量的业务指标。

## 使用范围与验证

免 Key 演示使用模拟模型，用于理解调查流程与工程机制，不代表真实模型的排障准确率。真实模型需要自行配置供应商与凭据，调用费用由供应商计收。示例日志与评测案例为合成材料。

本项目适合本地学习、复现和二次开发。接入真实环境前需要验证数据授权、权限隔离、报告质量和成本。默认在本机回环地址运行；Docker 示例数据库使用本地开发配置，不应直接暴露到公网。

开发检查：

```sh
npm run build:web
npx vitest run tests/unit
```

集成测试需要独立测试数据库，参见 [贡献说明](CONTRIBUTING.md)。不要对业务数据库运行测试。

## 反馈与贡献

安装问题、可复现缺陷和改进建议可通过仓库 Issues 提交；欢迎提交小范围、附验证说明的 Pull Request。请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 许可证与非商用边界

本项目原创源码、配套文档和合成示例采用 [PolyForm Noncommercial License 1.0.0](LICENSE)。允许许可证所规定的非商用学习、研究、使用、修改和分享，分发时须保留许可及 [NOTICE](NOTICE) 中的必要声明。本许可不授予商业使用权，包括以商业目的销售本项目或修改版、提供收费服务、集成到商业产品或用于商业运营。

具体许可范围以 LICENSE 原文为准，其中也规定了非商业组织的允许用途。第三方组件、原样附带的许可证及其他另有标注的内容继续适用各自许可，本项目的非商用条款不替代第三方许可。

由于限制商业用途，本项目属于 source-available（源码可见），不称为符合 OSI 定义的开源软件。
