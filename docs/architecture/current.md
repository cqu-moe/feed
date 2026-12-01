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

箭头表示请求或数据流。Queue 的异步回边通过 D1 中的稳定身份交接。查看实际文件依赖可运行 `pnpm check:architecture`，导出完整路径和导入类型可运行 `node scripts/check-architecture.mjs --dot > production.dot`。图包括 Worker、浏览器、Container 和共享代码四个生产根目录。第三方包由 pnpm 锁文件固定，D1、R2、Queue、Workflow 与 Auth 的运行时调用见上图。

| 改什么 | 权威实现与公开入口 | 写入、读者与跨模块契约 |
| --- | --- | --- |
| 登录、权限、订阅权益 | `index.fetch → auth.session / adminAuthorizationError`，`feed-auth-client` 调用 Auth | BFF 持有 D1 的 `feed_login/feed_session`。Auth 持有当前权益和邮箱。受保护文件也经过阅读权限检查，后台写命令在授权后检查 Origin。私有 RSS 有独立的凭证和权益核验。 |
| 栏目接入与调度 | `createSources`、`source-validation`、`backfill-control`、`site-scheduler` | 管理命令维护 sites/sources，发现写 article_sources、历史游标及后续任务。调度把栏目配置冻结到任务。动态来源默认从 D1 读，静态兼容清单和用于接入的目录各有调用方。 |
| 执行、重试与恢复 | `task-runtime` 的 startJob/recover，`workflow-attempt` 领取，`task-statements` 构造 launch outbox，`outbox-dispatch` 发送 | 任务、attempt、消息和执行结果分别持久化。队列消费者核对持久身份。栏目、采集和匹配需要与自己的业务写入一起提交任务进度，见下方写入边界。 |
| 采集与版本 | `createArchive().captureTask`、`collect`、`archive-capture`、`archive-versions`、`reconcileRevision` | 原件在 R2，D1 artifact_objects、article_revisions、revision_requirements 记录对应关系。最近观测和最近完整版本可不同；完整性通过后才更新可读模型和事件。archive-migration 管理旧档升级和重跑。 |
| PDF 与 OCR | `pdf-text` 读取文字层，`ocr-cache` 管理付费请求和缓存，`ocr-budget` 校验额度并预留页数，`archive-ocr` 处理版本要求，`pdf-ocr` 服务旧任务 | pdf_ocr_jobs/calls/budget/usage 与 derived_outputs 持有识别身份、请求和页预算。TextIn 用于当前流程，Mistral 有历史结果和显式调用。OCR 输出可重建，原 PDF 保留。 |
| 阅读、附件和搜索 | `apiRoute` 解析列表输入，`article-read-queries` 提供卡片，`archiveRoute` 读取版本详情与文件，`storage` 输出字节 | D1 变更经 `runBailianSync` 同步索引，`bailianSearch` 将结果关联到本地通知。列表、仅外链、旧档、历史版本的可读条件分别有契约。 |
| 订阅与 RSS | `createSubscriptions` 写配置，`subscription-read` 读展示及运行投影，`computeSubscriptionRuntime` 排名，`rssRoute` 处理私有订阅 | 软删除、RSS 凭据轮换与生效时间随订阅命令写入。运行集合结合实时权益计算。RSS 会在条件响应前检查访问，ETag 使用订阅目标 ID 和公开事件投影。 |
| 更新提醒与邮件 | `createNotifications`、`createMail`、`createDigestCompiler`、`mail-provider-resend` | 内容事件和栏目关联触发匹配。notification_matches、user_deliveries、mail_messages/items/digest_windows 分别记录命中、用户占用、固定信件和摘要窗口。发送与重放复用持久身份。 |
| 页面与设计系统 | `src/main.tsx` 管路由，`src/api.ts` 与各后台页面的解析器校验响应，`src/components.tsx` 与 `@cqu-moe/ui` 组装界面 | 搜索和当前版本可由 URL 重建，表单和请求反馈由页面持有。共享阅读清理在 `shared/reading-noise.mjs`。主题与基础控件来自锁定的设计包，仓库的设计检查扫描 src。 |
| 运行观测与配置 | `worker/telemetry.mjs`、`src/telemetry.ts`、`provider-usage`、`operations` | 产品事件按执行环境使用不同 SDK 和字段白名单。后台诊断从 D1 与供应商读取，业务真值仍在各自账本。私有密钥由绑定注入。 |
| 构建、测试与现场证据 | `package.json`、`.github/workflows/ci.yml`、`tests/`、`e2e/`、`live/` | Node/Miniflare 检查 D1、R2、Queue 与接口；Playwright 检查构建后的网页；隔离 E2E 编排 Auth、Feed 与可控提供方。live 工具的真实环境及账号验收另记。 |

并行修改时以状态所有权划分文件。涉及 task 与业务写入的事务由发起方组装同一批语句，修改其读者时用复用的真实迁移验证。端点返回形状、稳定的 Workflow 类名与 step 名、队列消息、R2 键、Auth RPC 和浏览器 URL 都是跨发布契约。既有部署与现场账号证据见[运维](../operations.md)和[验收](../acceptance.md)。

## D1 与外部状态的写入边界

下表依据已应用至 `0022_bailian_search.sql` 的迁移，含 50 张业务表及 FTS 虚表。新增表时在相应领域补上其写入者和读者。SQLite 的内部表与 FTS 的内部索引由数据库维护。

| 状态 | 写入所有权与验证点 |
| --- | --- |
| `feed_login`、`feed_session` | Auth 回调和 BFF 会话刷新写入。账户身份、邮箱及权益由独立 Auth 服务提供，Feed 每次受保护访问按原契约核验。 |
| `sites`、`sources`、`article_sources`、`backfill_seen_articles`、`discovery_admissions`、`site_execution_leases` | 栏目管理持有配置，发现及历史翻页维护关联、游标与执行准入。site-scheduler 用站点、attempt、租约期限和 generation 排除过期写入。 |
| `tasks`、`task_attempts`、`outbox`、`outbox_receipts` | 运行时负责领取、幂等启动、重试及落回执。业务模块可以在同一事务内推进自己的执行进度。operations 的定点恢复同样核对持久身份和回执。 |
| `articles`、`attachments`、`article_search`、`runs`、`usage`、`ocr_slots` | 采集保存通知身份及旧档，FTS 由触发器维护。内部状态入口仍读历史 runs。桥接的上传用量、识别次数和运行 slot 有独立额度及幂等含义。 |
| `artifact_objects`、`capture_observations`、`article_revisions`、`revision_requirements`、`derived_outputs`、`article_read_models`、`article_read_search` | 采集与旧档迁移按不可变 R2 内容建立身份。版本完整性核对通过才发布可读投影，FTS 跟随投影变更。先到的新观测可以仍在组装，历史版本继续可读。 |
| `archive_migration_runs`、`archive_migration_articles`、`archive_recheck_cursor` | 迁移记录逐通知比较与恢复。archive-recheck 使用到期时间、文章和 generation 推进巡检游标。 |
| `pdf_ocr_jobs`、`pdf_ocr_calls`、`pdf_ocr_budget`、`pdf_ocr_usage` | 旧 PDF 工作流维护作业，ocr-cache 记录付费请求和实际处理页数。ocr-budget 将日/月额度与对应的用量预留记录一起写入 D1。供应商余额、D1 支出和 R2 派生字节是不同读数。 |
| `content_events`、`event_sources`、`event_source_corrections`、`notification_matches` | 版本就绪发布内容事件，发现与对账附上来源证据。通知匹配使用最近的日期更正生成命中，RSS 读取允许公开的事件字段。 |
| `feed_accounts`、`subscriptions`、`subscription_sources`、`subscription_requests`、`subscription_commands` | 订阅写入方负责本地数量、配置版本、来源生效区间与同一请求的重放。可选数量和权益仍取自 Auth。 |
| `user_deliveries`、`mail_messages`、`mail_items`、`mail_digest_windows` | 通知匹配建立候选。即时邮件按单个候选取得占用，摘要按窗口和游标领取一批，消息固定后发送器按租约记回执。摘要尚未建信时释放占用，与撤销已建信件时恢复待发的前提不同。 |
| `mail_suppressions`、`mail_webhook_receipts` | 发送与摘要查询已有抑制记录。迁移已预留 webhook 回执；当前 Worker 没有写这两张表的生产入口，供应商接收回执也不证明邮件到达。 |
| `bailian_notices`、`bailian_files`、`bailian_control` | 触发器推进 generation，bailian-sync 写投影进度、远程文件关联、冷却和同步租约。远程检索结果仍须通过本地阅读规则。 |

D1 之外，R2 持有原件、冻结的邮件内容和可重建的派生结果。Workflow 平台保存 step 进度，Queues 保存运输中的消息。百炼读取的暂时限流可缓存在单个 Worker 实例，跨实例同步租约存于 D1。React Router 的 URL 持有列表筛选与选中的历史版本，页面持有当前请求与表单。浏览器 PostHog 客户端和 Worker 遥测客户端分别处理本端事件，受保护的业务决定由 Auth、D1 与对应领域模块作出。

### 同一任务行的写入者

- `task-runtime` 和 `workflow-attempt` 依据 task、attempt 和平台实例推进领取、交接、终态与重试。启动 outbox 可先落库后发送，发送成功和业务完成有各自的回执。回归见 `tests/task-runtime.test.mjs`。
- `sources` 在配置变更时取消旧补抓，在管理员恢复时调整重试起点，在发现下一页时推进 checkpoint。这些写入与栏目版本或分页结果共用事务。站点等待由 `site-scheduler` 更新运行中任务的到期时间。回归见 `tests/sources.test.mjs`。
- `collect` 与 `archive-versions` 在旧档或新版本写入的同一事务内固定 attempt 结果。版本写入还核对采集租约和 fence。迁移可以连同已有内容插入已完成的迁移任务。回归见 `tests/archive-versions.test.mjs` 和 `tests/archive-migration.test.mjs`。
- `notifications` 的匹配任务由 Queue 分页执行。只有 checkpoint 和来源日期更正代数仍匹配时，才能同时写命中、投递候选与下一页。较新的日期更正可以取消上一代的任务。回归见 `tests/notification-matching.test.mjs`。
