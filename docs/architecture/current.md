# 当前实现与状态所有权

从用户动作选择改动入口。领域用语以 [GLOSSARY](../../GLOSSARY.md) 为准，设计演进背景见 [2026 年 10 月的模块提案](modules.md)。物理绑定、定时表达式和默认开关由根目录 `wrangler.jsonc` 定义，表结构及触发器由依次应用的 `migrations/` 定义。

```mermaid
flowchart LR
  web[React 阅读与管理界面] --> http[Worker fetch / 会话与授权]
  http --> read[阅读、文件与搜索]
  http --> subs[订阅命令与私有 RSS]
  http --> ops[管理员命令与诊断]
  cron[scheduled] --> sources[栏目调度]
  sources --> ledger[D1 任务、attempt、outbox]
  ops --> ledger
  ledger --> queues[Queue 消费与恢复]
  queues --> workflows[发现、采集、OCR Workflow]
  workflows --> browser[按站点的浏览器 Container]
  workflows --> archive[原件、版本与派生结果]
  archive --> ready[完整性判定与内容事件]
  ready --> queues
  queues --> mail[匹配、摘要、邮件投递]
  subs --> mail
  archive --> read
  archive --> index[搜索投影与百炼同步]
  index --> read
```

箭头表示请求或数据流。Queue 的异步回边通过 D1 中的稳定身份交接。代码依赖覆盖 Worker、浏览器、Container 和共享代码四个根目录。

| 改什么 | 权威实现与公开入口 | 写入、读者与跨模块契约 |
| --- | --- | --- |
| 登录、权限、订阅权益 | `index.fetch → auth.session / adminAuthorizationError`，`feed-auth-client` 调用 Auth | BFF 持有 D1 的 `feed_login/feed_session`。Auth 持有当前权益和邮箱。受保护文件也经过阅读权限检查，后台写命令在授权后检查 Origin。私有 RSS 有独立的凭证和权益核验。 |
| 栏目接入与调度 | `createSources`、`source-validation`、`backfill-control`、`site-scheduler` | 管理命令维护 sites/sources，发现写 article_sources、历史游标及后续任务。调度把栏目配置冻结到任务。动态来源默认从 D1 读，静态兼容清单和用于接入的目录各有调用方。 |
| 执行、重试与恢复 | `task-runtime` 的 startJob/recover，`task-statements` 构造 launch outbox，Workflow 按 step 执行 | tasks 与 task_attempts 拥有当前 attempt 和执行回执。业务写入与 outbox 同一 D1 batch，队列消费者收到后核对持久身份。site_execution_leases 拥有同站执行权。诊断和管理员恢复经 operations/internal。 |
| 采集与版本 | `createArchive().captureTask`、`collect`、`archive-capture`、`archive-versions`、`reconcileRevision` | 原件在 R2，D1 artifact_objects、article_revisions、revision_requirements 记录对应关系。最近观测和最近完整版本可不同；完整性通过后才更新可读模型和事件。archive-migration 管理旧档升级和重跑。 |
| PDF 与 OCR | `pdf-text` 读取文字层，`ocr-cache` 获取或预留已付费的派生结果，`archive-ocr` 处理版本要求，`pdf-ocr` 服务旧任务 | pdf_ocr_jobs/calls/budget/usage 与 derived_outputs 持有识别身份、请求和页预算。TextIn 用于当前流程，Mistral 有历史结果和显式调用。OCR 输出可重建，原 PDF 保留。 |
| 阅读、附件和搜索 | `apiRoute`、`archiveRoute`、`storage`、`bailianSearch`、`runBailianSync` | 阅读 API 选择版本或旧档，storage 处理私有流、Range 和快照。D1 变更触发索引 generation，百炼结果经本地关联再呈现。列表、仅外链、旧档、历史版本的可读条件分别有契约。 |
| 订阅与 RSS | `createSubscriptions`、`computeSubscriptionRuntime`、`subscription-credentials`、`rssRoute` | subscriptions/subscription_sources 保存配置和生效时间，requests/commands 保存幂等结果。选中范围、软删除、RSS 轮换由订阅命令写入。运行集合从配置、排序和实时权益算出，RSS 在条件响应前检查访问。 |
| 更新提醒与邮件 | `createNotifications`、`createMail`、`createDigestCompiler`、`mail-provider-resend` | 内容事件和栏目关联触发匹配。notification_matches、user_deliveries、mail_messages/items/digest_windows 分别记录命中、用户占用、固定信件和摘要窗口。发送与重放复用持久身份。 |
| 页面与设计系统 | `src/main.tsx` 管路由，`src/api.ts` 与各后台页面的解析器校验响应，`src/components.tsx` 与 `@cqu-moe/ui` 组装界面 | 搜索和当前版本可由 URL 重建，表单和请求反馈由页面持有。共享阅读清理在 `shared/reading-noise.mjs`。主题与基础控件来自锁定的设计包，仓库的设计检查扫描 src。 |
| 运行观测与配置 | `worker/telemetry.mjs`、`src/telemetry.ts`、`provider-usage`、`operations` | 产品事件按执行环境使用不同 SDK 和字段白名单。后台诊断从 D1 与供应商读取，业务真值仍在各自账本。私有密钥由绑定注入。 |
| 构建、测试与现场证据 | `package.json`、`.github/workflows/ci.yml`、`tests/`、`e2e/`、`live/` | Node/Miniflare 检查 D1、R2、Queue 与接口；Playwright 检查构建后的网页；隔离 E2E 编排 Auth、Feed 与可控提供方。live 工具的真实环境及账号验收另记。 |

并行修改时以状态所有权划分文件。涉及 task 与业务写入的事务由发起方组装同一批语句，修改其读者时用复用的真实迁移验证。端点返回形状、稳定的 Workflow 类名与 step 名、队列消息、R2 键、Auth RPC 和浏览器 URL 都是跨发布契约。既有部署与现场账号证据见[运维](../operations.md)和[验收](../acceptance.md)。
