# 重大通知存档运维说明

本文描述当前实现；实际生产启用范围与验收见 [release-production.md](release-production.md)。不包含 secret 值，本地测试通过不等于生产补抓完成。

通知搜索单独见[百炼配置、功能验收与回滚](bailian-search-operations.md)。

## 1. 资源与配置

`wrangler.jsonc` 当前绑定：

| 用途 | 配置 |
| --- | --- |
| Worker | `name: cqu-feed`，`main: worker/index.mjs` |
| 静态资源 | `dist/`，binding `ASSETS`，SPA fallback，Worker 优先 |
| D1 | binding `DB`，database `cqu-feed-mvp` |
| R2 | binding `ARCHIVE`，bucket `cqu-feed-archive` |
| Workers AI | binding `AI` |
| Auth | service binding `AUTH`，服务 `cqu-moe-auth` |
| Workflow | binding `INGEST`，class `FeedIngest`；binding `PDF_OCR`，class `PdfOcrWorkflow` |
| Workflow | binding `CAPTURE`，class `CaptureWorkflow`，执行单篇采集任务 |
| Queue | producer/consumer 覆盖 `feed-jobs`、`feed-events`、`feed-mail` 三条业务队列，consumer 分别指向同名 `-dlq` |
| Cron | `0 * * * *` 扫描到期栏目与存档复查；`*/5 * * * *` 恢复已有任务/邮件并记录监控；旧 MVP 每日 Cron 已停 |

非敏感变量：

| 变量 | 当前值 | 作用 |
| --- | --- | --- |
| `BASE_URL` | `https://feed.cqu.moe` | OAuth 回调、桥接 URL 和安全 Origin 判断 |
| `BRIDGE_BASE_URL` | `https://cqu-feed.user-unauthorized.workers.dev` | 机器采集的验证码/附件辅助窗口；缺省时沿用 `BASE_URL`，使用现有 Worker 入口避免业务域名的浏览器挑战阻断弹窗 |
| `AUTH_BASE_URL` | `https://auth.cqu.moe` | OAuth/JWKS/userinfo/introspection 基础地址 |
| `MAX_OCR_PER_DAY` | `0` | 不设验证码调用上限；Workers AI 按实际神经元计量 |
| `MAX_ARTICLES_PER_RUN` | `5` | 每个来源 Workflow 每次运行最多处理的通知数 |
| `CRAWL_ENABLED` | `true` | 设为非 `true` 禁止每日和手动启动采集 |
| `SOURCE_MANAGEMENT_ENABLED` | `true` | T04 动态站点/栏目、样本验证与发现调度；需先应用 0006 迁移并绑定 DISCOVERY |
| `TASK_RUNTIME_ENABLED` | `true` | T03 单篇任务入口已启用；POST 需它与 `CRAWL_ENABLED` 同时为 `true`，状态 GET 不受此开关影响 |
| `MAX_TASK_ATTEMPTS` | `3` | 自动恢复的 429 等暂态失败最大尝试次数；配置会限制在 1–10 |
| `TASK_MAX_LAUNCH_ATTEMPTS` | `5` | start-job 出站投递恢复预算；超过后任务标记 `launch_delivery_exhausted` |
| `TASK_LAUNCH_REPLAY_AFTER_MS` | `900000` | 已发送但未确认交接的 start-job 重放等待窗口 |
| `TASK_RETRY_BASE_DELAY_MS` | `900000` | 429 等暂态任务失败的基础退避 |
| `TASK_RETRY_MAX_DELAY_MS` | `21600000` | 本地指数退避上限；不缩短供应商 Retry-After，超过 24 小时的供应商等待要求保持 blocked |
| `QUEUE_DEAD_LETTER_AFTER_MS` | `900000` | 业务 outbox 被运营诊断列为可人工重放的最小等待窗口 |
| `OPERATIONS_DIAGNOSTIC_LIMIT` | `20` | 每类诊断与管理界面单次展示上限，实际会限制在 1–100 |
| `PDF_OCR_ENABLED` | `true` | MVP 自动入队；显式 admin 对比任务另行控制。当前 wrangler 配置按五分钟恢复版本化任务，旧版午夜补偿入口只在收到相应 Cron 事件时运行 |
| `PDF_OCR_MODEL` | `textin-xparse-auto` | 固定文档 OCR 模型 |
| `MAX_PDF_OCR_PAGES_PER_DAY` | `0` | 不设应用日页数上限，保留预留页数账本 |
| `MAX_PDF_OCR_PAGES_PER_MONTH` | `0` | 不设应用月页数上限，保留预留页数账本 |

2026-10-14 用户授权充分使用免费/已有套餐额度，进入按量收费后通知。上表 OCR 的 `0` 仅表示取消对应应用上限，仍原子累计尝试/预留页数；正整数继续执行硬限制，负数或非法数值拒绝运行。旧账本不清零。生产人民币100元/月预算保留，它是跨供应商运维预算，当前不是供应商账号自动封顶；不自动充值、买套餐或开启供应商额外付费选项。

用量核对：管理员 `GET /internal/operations/provider-usage` 只读返回 TextIn 有效套餐、余额；部分不可读显示未知，不伪装成零费用。`node scripts/read-ai-usage.mjs` 使用已有 Wrangler 登录或环境变量中的 Cloudflare token，读取账号今日/昨日实际神经元；包含昨日是为了北京时间08:10能看到08:00 UTC日切前的用量。脚本不提交识别请求，不输出凭据。它是整个 Cloudflare 账号口径，不能直接当作 Feed 的人民币账单。

- Workers AI 免费额度为10,000神经元/UTC日，超出部分官方价0.011美元/千神经元；当前验证码模型按输入/输出token计量，不是固定每次1神经元。
- TextIn 使用其独立有效套餐/赠送余额；包有效期与服务范围必须匹配。额度包消耗不等于按量现金支出，T币不能未经核实就当成人民币；跟踪余额、`unpaid` 与 `pay_type` 的变化。
- 08:10/20:10的既有监控比较保存的供应商快照，首次看到实际进入按量费用时通知；这是定时核对，会有通知延迟。接近100元预算暂停新增付费采集/OCR并报告；读不到账单时报告不可核实，不声称已被自动硬封顶。供应商402、未知受理、OCR已有请求回执仍禁止盲目自动重试。

依据：[Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/)、[TextIn套餐查询](https://www.textin.com/document/open_api_package)、[TextIn余额查询](https://www.textin.com/document/open_api_balance)。

`MAX_UPLOAD_BYTES_PER_DAY` 未写入 `wrangler.jsonc` 时使用代码默认值 268,435,456 字节，即 256 MiB。它只限制 Container 源站页面通过 `/internal/upload` 桥接上传的附件字节，不限制 Worker 直接 `put` 的正文、快照、截图、manifest 等对象。

Workers secrets：

| Secret | 用途 |
| --- | --- |
| `BRIDGE_SECRET` | 给 Container 源站页面签发 10 分钟源站 origin 绑定 HMAC capability，与既有采集租约对齐 |
| `TEXTIN_APP_ID` / `TEXTIN_SECRET_CODE` | 默认 TextIn xParse PDF OCR 凭据 |
| `MISTRAL_API_KEY` | 可选，仅显式历史对比；默认采集不调用 |
| `FEED_AUTH_CLIENT_ID` | auth.cqu.moe 机密 OAuth client ID |
| `FEED_AUTH_CLIENT_SECRET` | auth.cqu.moe 机密 OAuth client secret |
| `FEED_SESSION_ENCRYPTION_KEY` | 加密 OAuth transaction 和 BFF 会话 payload |

配置命令：

```sh
pnpm exec wrangler secret put TEXTIN_APP_ID --name cqu-feed
pnpm exec wrangler secret put TEXTIN_SECRET_CODE --name cqu-feed
pnpm exec wrangler secret put BRIDGE_SECRET --name cqu-feed
pnpm exec wrangler secret put FEED_AUTH_CLIENT_ID --name cqu-feed
pnpm exec wrangler secret put FEED_AUTH_CLIENT_SECRET --name cqu-feed
pnpm exec wrangler secret put FEED_SESSION_ENCRYPTION_KEY --name cqu-feed
```

不要把 `.private/production-secrets.json` 提交到仓库，也不要在文档、日志或终端回显中复制其内容。

### 已退出的采集供应商

Firecrawl 的客户端、余额查询、专用配置和自动/手动回退均已移除；旧 `usage` 账本仅用于历史统计。生产切换完成后删除旧 `FIRECRAWL_API_KEY` Secret，不读取其值。浏览器 Container 由现有 `cqu-feed` Worker 及原 Builds 流程管理，绑定为 `BROWSER`，不另建浏览器 Worker。

## 2. Auth 与访问控制

Feed 使用机密 OAuth client + Feed BFF 会话：

- `GET /auth/login` 发起 PKCE、state、nonce 和浏览器绑定 OAuth 登录。
- `GET /auth/callback` 校验 EdDSA ID token、issuer、audience、nonce 和 userinfo subject。
- `POST /auth/logout` 删除 Feed BFF 会话，不撤销 auth.cqu.moe 中央登录。
- Cookie 为 host-only `__Host-feed_session` 与 `__Host-feed_login`，`Secure; HttpOnly; SameSite=Lax`。
- D1 只保存 cookie/state/token 的 SHA-256 哈希；access/refresh token 和 OAuth transaction 使用 AES-GCM 加密。
- 会话绝对有效期 7 天，并用 `revision`/`refresh_until` 限制并发 refresh。
- 每次受保护请求都会实时 introspection，并要求 `caps.feed.access === true`。

Auth 侧需要存在 `feed.access` 能力。OAuth client 回调必须是：

```text
https://<feed-origin>/auth/callback
```

当前 `<feed-origin>` 来自 `BASE_URL`。如果以后接入自定义域名，必须同时更新：

1. Worker `BASE_URL`；
2. auth.cqu.moe OAuth client redirect URI；
3. 桥接页面可访问的公开 HTTPS origin。

`GET /internal/auth-check` 使用无效 token 调 Auth introspection。预期结果是 Auth 返回 200 且 `active:false`；这只验证 client 凭据与 Auth 通路，不代表真实用户登录成功。

## 3. D1 迁移

迁移目录是 `migrations/`：

- `0001_feed.sql`：来源、通知、附件、运行记录、额度、OCR slot，以及 FTS5 表和同步触发器。
- `0002_auth.sql`：删除未使用原型表，创建 OAuth login transaction 和 BFF session 表。
- `0003_collection_lease.sql`：给通知增加采集 lease，避免手动和每日任务重复扣外部额度。
- `0004_pdf_ocr.sql`：文档 OCR jobs、calls、原子预算、usage 和阅读派生字段。
- `0005_task_runtime.sql`：任务、attempt 账本、outbox、文章 capture fence，以及后续 T04/T06 使用的任务 kind 和三个 topic 枚举。
- `0006_sources.sql`：动态站点/栏目、验证状态与发现 journal。
- `0007_archive_versions.sql`：不可变通知版本与物理对象引用。
- `0009_subscriptions.sql`：个人订阅配置、目标区间和 RSS 凭证。
- `0010_subscription_editing.sql`：订阅版本、删除时的栏目快照、编辑命令回执、所有者偏好版本和恢复额度原子计数。
- `0018_outbox_receipts.sql`：记录三条业务 outbox 的消费者处理、失败和人工重放回执。
- `0019_site_execution_leases.sql`：每站一条执行租约，防止同站不同栏目同时唤醒浏览器。
- `0020_daily_source_schedule.sql`：现有栏目统一每日，以稳定站点顺序错开首次窗口；不改变启停、配置/校验版本或旧任务终态。

远程迁移：

```sh
pnpm exec wrangler d1 migrations list cqu-feed-mvp --remote
pnpm exec wrangler d1 migrations apply cqu-feed-mvp --remote
```

本地迁移：

```sh
pnpm exec wrangler d1 migrations list cqu-feed-mvp --local
pnpm exec wrangler d1 migrations apply cqu-feed-mvp --local
```

`pnpm deploy:ci` 和 `pnpm deploy` 都会先应用远程迁移，再部署 Worker。部署失败时先查看迁移和部署各自的日志；已成功应用的 D1 迁移不会随 Worker 回滚。

## 4. T03 单篇采集任务运行时

当前使用 `tasks`、`task_attempts` 和 `outbox` 保存单篇采集意图、每次执行与启动消息。执行方式由 `COLLECTION_EXECUTOR` 控制：`queue` 由消费者抓取，`workflow` 由消费者交给单任务 Workflow；同一次尝试保留原执行身份。切换步骤见[采集调度](queue-collection.md)。Queue payload 只包含 `v/type/outboxId/taskId/attempt`；来源与文章 URL 始终从 D1 权威上下文读取，不接受消息或管理请求中的任意 URL。

上线前置条件：

1. 先在目标 D1 应用 `0005_task_runtime.sql`，确认 `tasks/task_attempts/outbox` 和 `articles.capture_fence` 存在。
2. 显式创建 `feed-jobs` 与 `feed-jobs-dlq`，不要复用或改名历史 `rss-*` 资源。
3. 确认 Worker 具有 `FEED_JOBS` producer/consumer 与 `CAPTURE` Workflow binding。
4. 显式把 `TASK_RUNTIME_ENABLED` 与 `CRAWL_ENABLED` 配置为 `true` 后再部署。默认 `TASK_RUNTIME_ENABLED=false`，保证既有 MVP 行为不受新管理提交入口影响。

管理接口复用 Feed OAuth BFF 会话，每次向 Auth introspection 检查当前 `caps.feed.admin === true`。Auth 的 `admin` / `superAdmin` 自动拥有该权限，普通用户可由 Auth 超级管理员单独授予。管理权与 `feed.access` 阅读权益独立。未登录返回 401，缺少管理权返回 403，Auth 不可用返回 503；写请求必须携带与 Feed 配置地址完全一致的 `Origin`。旧 `ADMIN_TOKEN` 不再参与授权：

| 方法与路径 | 作用 |
| --- | --- |
| `POST /internal/capture-tasks` | 提交 `{articleId,requestId}`；同一 requestId 幂等返回同一 taskId |
| `GET /internal/capture-tasks` | 查看最近任务列表 |
| `GET /internal/capture-tasks/:taskId` | 查看任务、当前 attempt 与文章状态 |
| `POST /internal/capture-tasks/recover` | 手动执行与定时恢复相同的 outbox/attempt 恢复规则 |

浏览器管理入口为 `/admin/tasks` 和 `/admin/sources`，使用现有 Auth 登录；具备管理权时显示后台入口，不再输入共享凭据。权限撤销后下一次管理请求拒绝访问。提交结果不明时，重试复用原 requestId；明确成功后再次提交代表新的采集意图。

任务状态含义：

- `queued`：任务和启动 outbox 已持久化，等待 Queue。
- `starting`/`running`：队列消费者或 Workflow 已接手。Workflow 的这次尝试也可能正在等待站点或重试。
- `succeeded`：这次采集已结束并保存结果；文章可能仍为 partial，不能据此认定版本已完整或允许推送。
- `deferred`：429、采集占用等暂态原因等待恢复。
- `blocked`：402/预算耗尽、尝试上限或启动投递耗尽，需要人工处理外部条件。
- `failed`：采集或 Workflow 业务失败。

恢复规则由每 5 分钟 cron 和手动 recover 共用：数据库已提交但 Queue 暂不可用时，outbox 保留并在到期后重发；Queue 已接收但 sent 收据未提交时允许重复发送，消费者按持久任务身份幂等。create 结果未知或记账失败时使用同一 `task-<taskId>-a<attempt>` 实例 ID 查询，不创建随机新实例。只有确认旧实例 terminal 后，到期 deferred 才递增 attempt 并原子写入新 outbox。

网络断开、超时和暂态服务错误进入有限退避；确认的 404、解析和文件错误明确失败。Queue 执行方式遇到源站 429 会延期；Workflow 执行方式在同一实例中尊重 Retry-After，默认最多向源站尝试 3 次（含第一次）；402、预算或额度耗尽保存为 `quota_exhausted` blocked，不按分钟级自动重试。`Archive.capture` 抢占失败返回 skipped 时任务只能延期，不能记成功；这可能表示其他有效采集持有 lease。R2 临时产物允许留下，attachment、article 更新和 task attempt receipt 必须由同一 fence、attempt 和提交时间守卫下的 D1 原子批发布；旧 attempt 或过期 fence 不能污染权威数据。

本地测试使用真实 Miniflare D1/R2/Queue、真实业务采集代码、浏览器外部边界替身和可控 Workflow 执行适配器。Miniflare Queue broker 是内存态，本地投递和恢复通过不能证明 Cloudflare 的实际投递时间或平台并发。两项的实测记录见[隔离演练](../live/FEED-63/README.md)；演练未测生产账号额度。

## 4A. T15 运行诊断与恢复

应用 `0018_outbox_receipts.sql` 后，`/admin/tasks` 的「运行诊断」面板和下列管理接口可用。诊断按 source/task/revision/event/message 只展示业务 ID，区分 `queue_handoff`、`workflow_failure`/`workflow_deferred`、`missing_requirement`、`matching_pending`、`auth_unavailable` 与 `mail_unknown`；错误原因经服务端去除 URL、Bearer/token/secret/password 和邮箱后返回。

| 方法与路径 | 作用 |
| --- | --- |
| `GET /internal/operations/diagnostics?limit=<1-100>` | 汇总三条业务队列候选、任务、版本缺项、邮件结果与指标 |
| `POST /internal/operations/replay` | 仅对指定 `{outboxId,topic}` 重放持久化原文，保持业务身份 |
| `POST /internal/operations/tasks/:taskId/recover` | 只恢复指定 Workflow 任务；先查询平台状态，active/waiting 不新建实例 |

诊断的 `configuration` 给出持久任务和邮件实际采用的重试参数。例如将任务基础延迟设为 900000 毫秒、最大延迟设为 60000 毫秒时，诊断显示生效的最大延迟为 900000 毫秒。单条任务的下次到期时间还会考虑源站的 Retry-After。邮件按整次计数，`MAX_MAIL_ATTEMPTS=2.1` 或 `2.5` 都在第 3 次达到上限，诊断也显示 3。

`maxPdfOcrPagesPerDay` 与 `maxPdfOcrPagesPerMonth` 和 OCR 预留使用相同的解析与默认值：未配置时分别为 50 和 1000，`0` 表示不设应用上限，配置的整数按原值返回。字段无效时该字段返回 `null`，其他字段与诊断继续可用；预留会拒绝同一配置，不写入预留或用量。

`worker/ocr-budget.mjs` 独占 PDF OCR 页预算的默认值、环境变量读取和 `pdf_ocr_budget`/`pdf_ocr_usage` 账本写入；`ocr-cache` 与 `archive-ocr` 的付费预留都经它执行。预算行、额度判定和日/月两条用量记录在同一个 D1 batch 内提交：用量写失败时整批回滚，同一页可直接重试；额度不足时不写用量，也不推进周期计数。

Worker 内没有列出 Cloudflare DLQ 原消息的 API。运营诊断以持久 outbox 与 `outbox_receipts` 为审查来源：超过 `QUEUE_DEAD_LETTER_AFTER_MS` 仍未 processed 的 sent 消息、或有失败回执的消息，按对应业务队列展示为候选；人工重放会把同一 JSON payload 发回原业务 Queue，消费者继续用 outbox/task/message 幂等身份去重。Cloudflare DLQ 中的原消息仍按平台保留策略存在，云端 DLQ 存量与告警属于 T17 隔离验收。

人工重放先在 D1 原子占用新的等待窗口；并发或窗口内再次点击返回 409。诊断暂时隐藏窗口内候选。Queue 响应丢失或发送前进程退出也保留该窗口，到期后才可再次按原身份重放。消费者写入的 processed 回执和首次 processed 时间不会被迟到的 replay 或失败回执覆盖。

指标包含最老 queued outbox/active task/immediate delivery、live 发现到 ready 的最小/最大延迟、必要缺项、历史采集/OCR 用量与页数、Auth unavailable、邮件 unknown，以及仍被版本或派生结果引用的不可变原件数量。诊断只覆盖 T03–T11 的 live 采集、版本、匹配和及时邮件链路；每日摘要、复查、补抓和迁移由各自任务接入恢复行为。

指定任务恢复只从任务账本推进。对已有实例的 active、failed 和到期 deferred 均查询同一 `task-<taskId>-a<attempt>` 的真实平台状态；平台仍 active/waiting 时返回未恢复，未知状态或查询失败不启动下一次尝试。只有确认该 attempt 的平台实例 terminal 后，failed 或到期 deferred 才原子递增 attempt 并写入新 start-job outbox。恢复及 start-job 人工重放要求 `TASK_RUNTIME_ENABLED`、`CRAWL_ENABLED` 同时开启；诊断读取、事件和邮件操作不受采集开关影响。402/预算耗尽保持 blocked，不自动进入付费重试。邮件 `submission_unknown` 只显示人工处理状态；未确认受理前不提供重发按钮，避免同一邮件重复投递。

任务、attempt、requirement 和 Queue 回执的诊断错误统一脱敏，包含 JSON 凭据、Basic/Bearer、邮箱和 URL，原始 R2 证据保持原样。OCR 通过 input hash、processor、processor version、options hash 四元组追溯引用它的 requirements、通知版本和来源；任务及队列诊断返回有界 `references` 与截断标志，缺项诊断分别保留 OCR `taskId` 和 `captureTaskId`。管理面板可展开关联版本；每个 OCR trace 使用本次诊断 limit，最多 100 条。

## 4B. T05 不可变版本读写开关

T05 使用两个默认关闭的独立开关，便于采集写入与阅读切换分批上线：

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `ARCHIVE_VERSIONS_ENABLED` | `false` | capture task 保存不可变版本、产物清单和物理对象引用，保留旧 MVP 字段与原件 |
| `ARCHIVE_READS_ENABLED` | `false` | 通知详情与文件读取改走最新 ready 版本；关闭后继续使用旧 MVP 读字段 |

版本 API 均要求 Feed 会话与 `feed.access`：

| 方法与路径 | 作用 |
| --- | --- |
| `GET /api/articles/:articleId/revisions` | 返回按版本号倒序的观察时间线 |
| `GET /api/articles/:articleId/revisions/:revisionId` | 返回指定版本详情、产物清单和该版本附件 |
| `GET /api/articles/:articleId/revisions/:revisionId/files/:filename` | 读取该版本原始附件字节，支持 `HEAD` 与 `Range` |
| `GET /api/articles/:articleId/revisions/:revisionId/snapshot` | 读取绑定该版本的原貌存档 |
| `GET /api/articles/:articleId/revisions/:revisionId/screenshot` | 读取该版本可选截图 |

阅读端 `/api/articles/:articleId` 优先选择最新 ready 版本；没有完整版本时选择最近的观察版本。如果仅缺普通附件，开放该版本已保存的正文、文件、截图和快照，缺失附件不提供下载。其他未就绪版本仍只展示状态与可用快照。部分可读不改变归档状态，也不产生完整版本的推送。版本编号在采集租约下预留，失败重试可能形成编号空隙；A→B→A 是三次独立观察，第三次可复用 A 的物理对象。同名附件内容变化时，两个版本继续保留各自原始字节。

历史原貌中的附件链接和 PDF iframe 均改写为上述 revision-bound 路由；阅读器页面为 `/reader/:articleId/revisions/:revisionId/:filename`。原貌 CSP 仍禁止源站脚本、表单提交和未知 frame。T05 本地 Miniflare 测试覆盖 A→B→A、同名附件字节变化、同任务重放、缺项版本保留旧阅读、PDF-only 正文原件不可用时的 blocked 观察、R2 成功后 D1 失败重试、过期 fence、历史原貌改写和未登录拒绝。真实云端与账号验收仍留在 T17。

PDF-only 缺失原件时保留 blocked 观察，列表明确显示缺项，待确认完整后才开放阅读。文件抓取时间按实际下载记录保存；未记录的时间保持未知，不用其他文件的时间冒充。

## 4C. T06 正文 OCR 与完整版本发布

应用 `0008_content_events.sql` 后，正式版增加 `ARCHIVE_OCR` Workflow、`FEED_EVENTS` Queue 及其 DLQ。采集只保存观察结果与后续 outbox；采集任务成功不代表文章已完整。所有版本统一经 `Archive.reconcileRevision` 检查必需原件与 OCR，确认 R2 对象存在且匹配记录后，在同一 D1 批次提交 ready、内容事件、来源证据、阅读投影、只向前移动的最新完整版本指针和事件 outbox。管理任务详情同时显示版本缺项。

正文 PDF 逐页检查可提取文字；混合 PDF 仅把需识别页发送给 OCR，完整结果仍包含原生文字页。输入文件 hash、处理器版本和选项决定任务与缓存身份。`PDF_OCR_MODEL` 默认 `textin-xparse-auto`，`ARCHIVE_OCR_PROCESSOR_VERSION` 默认 `v1`；改变识别规则时显式升级处理器版本。每份 PDF 最多 20 个需 OCR 页，日/月预算按整个输入页数预留。请求前写入不可覆盖的 R2 receipt，响应原始字节先于 JSON 解析保存；随后保存派生结果日志并建立 D1 引用。正式版与 MVP 共享 PDF 内容/config/cache-version 身份及租约，重放先复用完整结果或 raw。超时、解析或存储失败后若付费结果不确定，task 停为 blocked/ocr_review_required，禁止自动重付；并发占用为 deferred/ocr_busy。详见 [PDF OCR 实现](pdf-ocr-design.md)。

`POST /internal/articles/:articleId/pdf-ocr` 使用当前处理器配置重建当前阅读投影，`GET` 返回对应 OCR 状态。历史完整版本继续使用发布时冻结的结果；重做不新建源版本或内容事件。多份正文 PDF 的结果按文件保存到聚合投影，版本检查避免并发重做覆盖另一份文件的识别改进。新源版本的投影与旧投影分开，HTML 后续版本不会继承旧 PDF 的 OCR。

仅缺普通附件时，按上节规则开放该候选版本已保存的内容；正文或必要 OCR 缺失时，继续使用既有完整版本。历史补抓/迁移的内容事件带 `history_only`，日期未知的事件保留待核实。当前 `event-ready` 仅完成持久交接校验，订阅匹配与投递由后续任务接入；不能把事件存在等同于已发邮件。本地验证包括实际 Worker Queue/BFF 入口、R2/D1 故障重放、乱序就绪与多 PDF 重做；云平台持久步骤及真实供应商验收仍属于 T17。

## 4D. T07 个人订阅配置

应用 `0009_subscriptions.sql` 后，登录用户可在 `/subscriptions` 命名并创建多个订阅，选择栏目或创建时展开的站点范围，默认每日摘要。当前切片只保存配置，RSS 内容与邮件由后续 T09/T11 开放，界面明确显示这一状态。

`GET /api/subscriptions` 返回当前会话所有者的配置、当前 Auth 配额、计算出的运行状态和可选栏目。`POST /api/subscriptions` 接受 `{requestId,name,siteIds,sourceIds,emailMode}`，校验同源 Origin；不接受客户端指定 owner。所有未删除配置计创建额度，包括暂停、邮件关闭和 RSS 撤销项；条件 INSERT 与目标、请求回执同批提交，防止并发超额。同 requestId 重试返回原订阅和原栏目范围，不因站点新增栏目而扩大。

每个订阅生成 256 bit 随机 RSS token。D1 保存 hash 及 AES-GCM 密文，密文绑定所有者、订阅 ID 和凭证代次，使用区别于 BFF 会话的用途派生密钥。当前密钥材料使用既有 `FEED_SESSION_ENCRYPTION_KEY`（兼容别名 `SESSION_ENCRYPTION_KEY`）；不新增必须配置的 secret。登录后的所有者可持续查看和复制当前链接，刷新或重试不会生成新链接。响应不缓存，token 不写入日志。重置/撤销功能由 T08 接入。

更换上述密钥材料前，应使用旧密钥解密并迁移 RSS 密文，再切换运行时 secret；只更换 secret 会使旧 RSS 链接无法在设置中取回。RSS hash 校验与密文展示分别保留，后续轮换可重建凭证；不能通过静默重置链接掩盖密钥丢失。

界面区分零/缺失额度、权限撤回、超额和 Auth 暂不可用；已保存配置保留。创建后发生降额或 Auth 查询故障，返回 `created` 与当前暂停原因；响应丢失时按同 requestId 重试，不断言保存失败。保存期间锁定表单，避免旧响应覆盖新草稿。

## 4E. T08 订阅编辑与运行集合

应用 `0010_subscription_editing.sql` 后，登录所有者可以编辑订阅名称、栏目、邮件模式、启用状态和优先级，也可以软删除、恢复、轮换或撤销 RSS 链接。除创建和恢复外，这些收窄或重排操作不重新消耗创建额度，也不因当前已超额、撤权或 Auth 暂不可用而丢失配置。

写接口均要求同源 Origin 与当前会话，且不接受客户端指定 owner：

| 方法与路径 | 作用 |
| --- | --- |
| `PATCH /api/subscriptions/:id` | 全量更新名称、栏目、邮件模式、启用意愿和优先级 |
| `DELETE /api/subscriptions/:id` | 软删除配置，撤销当前 RSS 并关闭当前目标区间 |
| `POST /api/subscriptions/:id/restore` | 重新检查 access 与创建额度后恢复配置 |
| `POST /api/subscriptions/:id/rss/rotate` | 仅替换该订阅的 RSS 凭证 |
| `POST /api/subscriptions/:id/rss/revoke` | 仅撤销该订阅的当前 RSS 凭证 |

编辑、删除、恢复和 RSS 命令都携带 `{requestId,expectedVersion}`；恢复和编辑还携带完整配置。D1 在同一原子批中写入命令回执、主配置和派生目标区间，所有派生写同时要求本命令回执、命令 hash 和版本条件匹配。并发编辑只有一个命令能从 expected 版本推进，失败方不留下目标区间或偏好副作用；同 requestId 重放返回 `changed:false`，版本或内容冲突返回 409。恢复先用 `feed_accounts.active_subscription_count` 和本次请求预约做原子额度 CAS；并发恢复只允许限额内数量成功，失败回执会被清理，额度释放后可用原 requestId 重试。

目标区间保留历史：移除后再次加入会生成新的 `effective_from`，不会沿用原创建时间。区间身份取自保存请求，连续命令即使时间相同也保持独立。删除时在同一事务保存当时的栏目清单，恢复表单从这份快照预填，不用删除时间推算栏目。管理员停用或验证失效后，已选栏目可以继续保留在编辑请求中，重命名、关闭邮件、暂停、删除或缩小范围不受阻；只有新增目标才要求当前站点、栏目启用且验证通过。恢复删除同样生成新的目标生效时间，不复活旧区间。

运行集合由 `worker/subscription-runtime.mjs` 统一计算：未删除且用户希望启用的配置按 `(priority,created_at,id)` 排序，在限额内输出；暂停、邮件关闭和 RSS 撤销仍计创建数量，软删除不计。配额下降只把超额项标为 `quota_exceeded`，不删除配置或 RSS 身份；配额恢复不会打开用户主动关闭的订阅。列表的 `usage` 只计未删除配置，已删除配置仍返回给所有者以便恢复，状态为 `deleted`。

每个订阅的 `effectiveStatus` 表示整体权益/额度/启用状态，`rssStatus` 单独区分 `rss_revoked`，`emailStatus` 单独区分 `mail_off` 与 `email_unverified`。邮箱未验证不影响 RSS 配置；Auth 暂不可用时已保存配置保持可管理并显示 `auth_unavailable`。RSS 内容与邮件投递仍未开放，等待 T09/T11 接入实际输出。

RSS 轮换生成新 token 与新代次密文，AAD 继续绑定所有者、订阅 ID 和代次；旧 hash 被原子替换，撤销将 `rssUrl` 置空。轮换和撤销不改变创建数量，也不写 token 到日志。密文仍复用 `FEED_SESSION_ENCRYPTION_KEY`（兼容别名 `SESSION_ENCRYPTION_KEY`）；更换密钥前必须先按 T07 说明迁移旧密文，再切换 secret。迁移后可要求所有者逐项轮换，不能用静默重置掩盖密文不可解。

## 5. 构建与部署

日常部署通过 push 到 main 触发 Cloudflare Git Connector；GitHub Actions 只运行检查。构建命令、部署命令和环境配置见 [ci-cd.md](ci-cd.md)。Cloudflare 执行 `pnpm run ci` 后，再执行 `pnpm deploy:ci`。

本地检查及必要时的手动部署：

```sh
pnpm install --frozen-lockfile
pnpm run ci
pnpm deploy
```

`pnpm deploy` 的实际内容是：

```sh
pnpm build && pnpm deploy:ci
# deploy:ci: wrangler d1 migrations apply cqu-feed-mvp --remote && wrangler deploy
```

部署后做只读检查：

```sh
curl https://feed.cqu.moe/health
FEED_URL=https://feed.cqu.moe \
FEED_SESSION_COOKIE='__Host-feed_session=<redacted>' \
node scripts/manage.mjs auth-check
```

不要把真实 token 替换进文档或提交记录。真实账号登录、搜索和存档验证见 `acceptance.md`。权益撤销通过隔离集成测试验证，不会为测试撤销生产账号权益。

### 后台权限版本切换

先发布包含 `feed.admin` 的 Auth，再发布 Feed。没有新字段的旧 Auth 会使 Feed 后台拒绝访问，不会回退到共享 token。Auth 角色继承实时计算，不需要新增权限表或批量写入管理员权益。Feed 发布后确认管理员、单独授权用户、普通用户与撤权行为，再移除已不使用的 Worker `ADMIN_TOKEN` secret；回滚到旧 Feed 版本前须核对其凭据要求。

## 6. 旧版采集 Workflow（兼容入口）

下述每日 `FeedIngest` 流程仅保留给旧版兼容入口；生产配置使用每小时到期扫描，由 Queue 延迟投递、Workflow 执行采集，见[采集调度](queue-collection.md)。新增来源与故障排查见 [来源维护](source-maintenance.md)，不要依据旧版五来源清单判断当前生产范围。

Cron 每天采集的 5 个来源来自 `worker/sources.json`：

| ID | 名称 | 列表入口 |
| --- | --- | --- |
| `jwc` | 教务处 | `/index/tzgg.htm`、`/index/tzgg/xjgl.htm` |
| `intex` | 国际处 | `/index/tzgg.htm` |
| `civil` | 土木学院 | `/xzwb/tzgg.htm` |
| `xgb` | 学工部 | `/list.jsp?urltype=tree.TreeTempUrl&wbtreeid=1024` |
| `news` | 新闻网 | `/tzggjb.htm` |

这些路径均相对于各自站点 origin；正文链接必须匹配对应 `articlePattern` 且保持同源。

当前 `0 * * * *` Cron 只为启用、验证通过且到期的栏目写入任务和 outbox；Queue 在消息的延迟时间结束后交给所配置的执行器。站点对应一个稳定 Container 身份，同站访问串行；Workflow 执行方式在实例内等待重试，不让容器空等。详见 [按站采集设计](container-collection-rollout.md)。

旧 `FeedIngest` 保留平台类供历史实例结束，但调用只返回 retired，不再读取来源或抓取通知。管理入口 `/internal/run` 只调度当前到期栏目并派发既有任务，不补跑历史失败任务、不启动旧 Workflow。

日期缺失的列表条目不猜测发布时间，历史补抓需要单独授权。

### Container 源站页面动作

正文采集发生在 Container 的源站浏览器页面中：

- 有列表标题时先核对文章标题，然后等正文文字、正文内图片/表格或原文 PDF 出现再提取；仅导航或标题加载完成不算成功。
- 扫描附件链接、iframe、embed、object。
- 附件下载保持在源站 origin，并使用原浏览器会话。
- 每篇最多处理 8 个附件；不再设置附件集合或页面动作的固定总限时，单次请求超时及既有 Workflow/业务租约仍保留。
- 单附件最大 64 MiB；小于等于 2 MiB 的文件随页面动作返回，大于 2 MiB 的文件经临时 Worker 桥接流式上传 R2。
- 附件响应先检查 HTTP 状态和实际文件头；声明为 PDF 的附件必须返回 PDF 文件头。只有返回下载验证码表单才尝试识别，最多提交 2 次；HTTP 错误或普通 HTML 立即停止该附件。归档 manifest 的 `downloads[].responses` 按请求顺序记录状态码和内容类别，便于区分重复验证、原站错误页和文件成功。验证码图片和识别结果经 10 分钟 HMAC capability 关联到具体 run、文章和源站 origin。
- Worker 校验文件名、长度、magic bytes、Origin 和每日上传字节，R2 写入后用 SHA-256 manifest 读回验证。

### 存档产物

每篇文章保存在：

```text
articles/{articleId}/{runId}/
```

典型对象包括：

- `body.txt`、`body.md`、`rendered.html`
- `snapshot.html`、`offline.html`
- `original.png`
- `attachment-1.pdf`、`attachment-2.docx` 等
- `attachment-N.pdf.txt`（正文型 PDF 文字层；早期记录为 `.md`）
- `manifest.json`

R2 桶不公共开放。所有读取都由 Worker 查 D1 后代理，响应为 `private, no-store`，附件支持 `Range`、`HEAD`、ETag/If-Range 和 416。

## 7. 搜索与索引

D1 FTS5 表：

```sql
CREATE VIRTUAL TABLE article_search USING fts5(
  id UNINDEXED,
  title,
  body_text,
  tokenize='trigram'
);
```

插入、更新标题/正文、删除通知时由触发器同步索引。

可搜索内容：

- 通知标题；
- 页面正文文本；
- 页面动作提取的正文；
- 正文 PDF 的 unpdf 文字层和成功发布的 TextIn OCR；已迁移 MVP 普通 PDF 附件结果也继续可读、可搜索。

不索引：

- 普通 `.doc/.docx/.xls/.xlsx/.ppt/.pptx` 附件内容；
- ZIP/RAR/7Z 内容；
- 附件二进制元数据；
- 未保存成功的附件；
- 快照 HTML 本身。

因此“附件已保存”不代表“附件全文可搜索”。如果正文型 PDF 转换失败，文章会保留原 PDF 和错误信息，状态为 partial，正文搜索不包含该 PDF 文本。

## 8. 管理命令

现有脚本：

```sh
FEED_URL=https://feed.cqu.moe \
FEED_SESSION_COOKIE='__Host-feed_session=<redacted>' \
node scripts/manage.mjs status

FEED_URL=https://feed.cqu.moe \
FEED_SESSION_COOKIE='__Host-feed_session=<redacted>' \
node scripts/manage.mjs run

FEED_URL=https://feed.cqu.moe \
FEED_SESSION_COOKIE='__Host-feed_session=<redacted>' \
node scripts/manage.mjs auth-check
```

- `status`：最近 20 个 run、按来源/状态聚合的文章数、最近 20 条每日用量。
- `run`：手动创建 5 个来源 Workflow；仍受 `CRAWL_ENABLED`、lease、attempts 和全局额度限制。
- `auth-check`：验证 OAuth client 与 Auth introspection 通路。
- `capture-tasks`：T03 管理 HTTP 入口见上一节；单篇恢复使用同一个 `recover` 接口，不重跑整站。

管理脚本只接受操作者显式提供的 `FEED_SESSION_COOKIE`，使用该登录会话的当前管理权，发送同源 `Origin`，并拒绝重定向。脚本不读取浏览器资料或默认生产 secrets 文件。会话失效需重新登录；日常操作直接使用后台页面。不要把真实会话放入命令历史、提交记录、构建产物或日志。

首次补抓快照记录在 `acceptance.md`。后续运行以 `/internal/status` 和 D1/R2 读回为准。`complete` 仅表示已发现候选的存档完整，不承诺发现站点所有历史栏目或为扫描文件完成 OCR。

## 9. 额度、成本与失效行为

| 边界 | 当前值 | 失效行为 |
| --- | --- | --- |
| 验证码 OCR 全局每日次数 | 不限（配置0） | 继续记账，按账号实际神经元检查费用 |
| 每次发现列表页数 | 2 | 正式发现保存游标、分段继续；不是每天只能发现两篇 |
| 文章内容错误尝试次数 | 3 | 之后人工排查；容量等待不消耗真实采集次数，源站失败仍计次 |
| 附件数量 | 每篇 8 个 | 超出的候选附件不下载，记为 attachment limit reached |
| 附件大小 | 64 MiB | 拒绝下载/上传 |
| 桥接附件上传 | 默认每日 256 MiB | 返回 429，相关附件失败 |
| 页面动作内嵌产物 | 8 MiB | 超 2 MiB 的附件改走桥接；其他 artifact 超限失败 |
| Worker 直接写 R2 artifact | 12 MiB | 对应产物失败，文章可能 partial |
| Container HTTP 响应 | 40 MiB | 请求失败 |

额度在 D1 `usage(day, kind, used)` 中按自然日保留。OCR 在发起外部调用前先占用额度，因此外部调用失败通常也会消耗一次。桥接上传额度在验证请求后、R2 完成前增加，流式上传中途失败也可能消耗字节额度。

早期 MVP 的120次/天与30天补抓示例已不代表当前生产配置。正式版补抓按来源配置、Queue任务和供应商容量推进；不能把 `partial` 直接当作站点不可用，应同时检查 task error、required artifacts 和供应商余额。

Workers AI、R2 PUT、R2 存储、D1 行数和 Workers CPU 都会产生费用或免费额度消耗。D1 的 OCR/上传额度不约束快照、正文、截图、manifest 和小附件写入，也不约束用户读取流量。扩大站点、历史窗口或放开附件前必须重新估算并调整这些上限。

## 10. 安全模型

- SPA HTML 使用 CSP 限制脚本、连接、frame、object、base 和 form，主题初始化脚本以 SHA-256 hash 允许。
- 所有 `/api/*` 内容出口先经过 Feed BFF session 和 Auth introspection。
- 未登录返回 401；已登录但缺 `feed.access` 返回 403；Auth/DB 故障 fail closed 返回 503。
- R2 不直接暴露；附件、截图、快照全部经 Worker 查 D1 后读取。
- 文件响应带 `private, no-store`、`nosniff`、ETag 和 `Accept-Ranges`。
- 原貌 HTML 用 `HTMLRewriter` 删除 script、base、meta、object、embed、applet、preload/prefetch、事件属性、`srcdoc`、`ping`、`formaction` 等活动内容。
- 快照 CSP 为 `default-src 'none'; script-src 'none'`，仅允许 data 样式/图片/字体和 self frame；源站脚本与网络请求不可执行。
- form 只移除标签外壳，保留包裹的文章内容；CSP 禁止提交。只有 D1 中已保存的 PDF 文件名会被写回 iframe，移除 SingleFile 的 PDF sandbox 以嵌入自托管 PDF.js 阅读器；未知 frame 被删除。
- 快照内附件链接改写为 Feed 受保护下载路由，并移除源站 `onclick`/`target`。
- Worker 日志会清理 URL 和 Bearer token，并截断错误文本。

## 11. 验证与派生文本维护

验收记录见 [acceptance.md](acceptance.md)，区分本地测试、真实账号业务验证和云端对象完整性。

清理已保存正文中的阅读器提示、PDF 元数据和网页导航，不重新访问源站：

```sh
node scripts/clean-reading.mjs --remote
node scripts/clean-reading.mjs --remote --apply
```

第一条只预览。第二条先把原始派生文本备份到忽略的 `.private/`，再用 content hash 条件更新 D1；FTS 触发器自动同步索引。R2 原始产物和 manifest 保持不变。后续新采集会直接保存清理后的 `body.txt`。

正文 PDF 使用 unpdf 的 serverless PDF.js 在 Worker 内提取文字层，最大 12 MiB / 100 页，无额外转换服务调用。有文字层但被第三方转换器遗漏的历史文件，可执行 `node scripts/manage.mjs repair-text <article-id>`：在云端读取 R2，写入独立 `reading-v2.txt` 和派生 manifest，再更新 D1/FTS。没有文字层的正文扫描件自动进入独立 PdfOcrWorkflow；失败、超限、预算不足时保留原件和原正文。详见 [OCR 实现](pdf-ocr-design.md)。

PDF 阅读页使用 `/reader/{articleId}/revisions/{revisionId}/{filename}`，旧存档仍支持 `/reader/{articleId}/{filename}`。阅读页先验证 Feed 会话，受保护文件路由在读取 R2 前实时检查权限。正文和附件预览共用 PDF.js 官方 `PDFViewer`，查看器与 Worker 来自同一个 `pdfjs-dist` 包。`scripts/copy-pdf-assets.mjs` 将 CMaps、标准字体、WASM、ICC 色彩配置、图标和许可证复制到本地静态资源。阅读器按需加载，其页面 CSP 允许同源嵌入和 `wasm-unsafe-eval`，仍禁止脚本字符串求值。

## 12. 文档 OCR 运维

对已归档样片执行：

```sh
node scripts/compare-ocr.mjs status
node scripts/compare-ocr.mjs results textin-xparse-auto
node scripts/compare-ocr.mjs publish textin-xparse-auto
```

已完成结果 publish 只更新阅读与索引，不再收费识别。start 可能发起付费调用，仍受文件缓存和全局页数预算约束。任意其他 article 通过登录会话且具备 `feed.admin` 的 `/internal/pdf-ocr/<id>` 管理。

查看 D1 `pdf_ocr_jobs` 了解失败和延期；`pdf_ocr_usage` 是按日/月的预留/成功处理页数与估算费用，`pdf_ocr_budget` 是原子配额状态。超时可能已经收费，因此失败不释放预算，不要为恢复任务随意清除 calls/attempts。`PDF_OCR_ENABLED=false` 只停止新自动入队，已启动 Workflow 仍可完成；不清空 key、数据或已发布文字。

正式版必要 OCR 为正文 PDF；legacy 文字提取支持正文与普通 PDF 附件。仅无文字层且有图像的页调用 TextIn。最大 12 MiB/100 个源页/20 个 OCR 页，按每次请求完整源页数保守预留预算。TextIn 单价以账号计费为准，不沿用历史 Mistral 美元估算；应用额度不封顶 Cloudflare 或整个供应商账号账单。


## 正式版多来源接入（T04，默认关闭）

先应用 `0006_sources.sql`，在独立环境绑定 `DISCOVERY` → `DiscoveryWorkflow`，并启用 `SOURCE_MANAGEMENT_ENABLED`、`TASK_RUNTIME_ENABLED` 与 `CRAWL_ENABLED`。不要在未完成隔离验收前修改生产开关。旧 MVP 的五个来源沿用原 ID；新站点和栏目保存在 D1，动态开关关闭时仍使用旧来源清单。

管理入口 `/admin/sources` 复用 Auth 登录并检查 `feed.admin`；保存站点后创建栏目草稿。配置包含同站 HTTPS 列表 URL、文章路径正则、含附件的通知样本、刷新间隔（1800–604800 秒）与 IANA 时区。修改抓取配置须先暂停栏目；版本递增后要重新验证。暂停站点或栏目只停止新增调度，已有存档仍可阅读。

`POST /internal/sites` 接收 `{name, origin, requestId}`；`requestId` 为 8–100 个 URI-safe 字符，同请求同内容重试返回同一站点，同请求不同内容返回 409。Origin 只约束抓取域，不合并逻辑站点；不同创建请求可以建立同 Origin 的独立站点。栏目身份按站点与列表 URL 确定，通知身份仍按 canonical URL 跨栏目去重。管理页在内存中保留尚未确认的创建请求，网络失败后原样重试，成功或退出时清理。

样本验证通过 `POST /internal/sources/:id/verify` 提交 `{requestId}`，立即返回 HTTP 202 和持久任务 ID。相同配置版本与 requestId 的重试复用原任务；服务端检查列表、最多一页分页、正文、附件文件签名与原貌快照。无分页的列表明确记录 `paginationMode=absent`。旧配置的验证结果不能批准新配置；验证成功后仍须管理员单独启用。页面会轮询状态，离开页面不取消任务。

每小时扫描到期栏目，将配置快照与启动 outbox 同批持久化。一个 Queue 消费任务处理一页，先将列表原始报告与解析结果保存为任务独占的 R2 日志，再在同一事务中记录来源关联、单篇采集任务、下一页任务与执行回执。每轮默认最多两页（`MAX_DISCOVERY_PAGES_PER_RUN` 可配置 1–10），完整历史补抓由 T14 独立负责。数据库提交前失败会持久延期并复用 R2 日志；提交响应丢失时从回执及 outbox 恢复，已保存页面不重新调用抓取，首次发现时间仍使用原列表结果时间。不同栏目遇到同 canonical URL 时共享通知身份及首次采集任务，但保留各自发现证据；不同 URL 不按标题合并。

`GET /internal/sources/:id/discoveries` 返回该栏目最近 100 条发现证据：首次/最近发现、live/backfill/migrated 分类、日期精度、原站日历日期、准确时间与时区。日级日期不补成零点，未知日期不补成当前日期；明确分钟时间按来源时区转换，夏令时歧义降为日级证据。后续推送仍要经过日期资格与版本完整性检查。

验证并启用后的栏目可用 `POST /internal/sources/:id/backfill` 启动历史补抓，请求带 8–100 字符 `requestId`，可选 1–3650 天 `windowDays`。未提供时优先使用该栏目已保存的天数，再使用 `DEFAULT_BACKFILL_WINDOW_DAYS`（默认 365，范围 1–3650）；管理页面显示服务端默认值，未修改时不覆盖它。运行窗口固定为启动时来源时区的当天及之前 N 个日历日，跨夏令时不会多减一天，也不接收未来日级日期。未知日期保留待核实，历史基线及后来核实的历史内容不补发邮件。

一个 backfill 任务只处理一页。游标、通知发现、去重计数、下一页任务、outbox 与页回执同批提交；文章去重存 `backfill_seen_articles`，不将所有文章 ID 复制进后续 payload。`MAX_BACKFILL_PAGES_PER_RUN` 默认 100，上限 1000；到达页数上限且还有后续页时保存游标并进入 `paused`，不会显示完成。可通过 `/backfill/resume` 显式提交 `{ "maxPages": 200 }` 增加本次总页数上限；最大 1000，仍有后续页时需人工检查分页配置。此时游标与 R2 列表原件保留，页面显示人工检查提示，但不留下无法执行的 page 1001 任务或 outbox。游标 JSON 上限 128 KiB，超出进入可见失败并保留原 R2 列表回执，不截断后假报完成。

日常发现不再使用旧 `MAX_LIVE_DISCOVERY_TASKS_PER_RUN` 每分钟配额；到期栏目由整点扫描排队。整点扫描按站点错开本小时的定时首页任务，Queue 原生延迟后交接；同站一次抓一项，不设置跨站两项的业务上限。执行方式切换参见[采集调度](queue-collection.md)。历史补抓保留 `MAX_BACKFILL_TASKS_PER_RUN`（默认 5，范围 0–100，0 暂停新准入），避免历史任务挤占日常采集；`DISCOVERY_ADMISSION_INTERVAL_SEC` 默认 60，范围 60–3600。历史页的管理员启动、分页继续和重试复用 `discovery_admissions` 中的 task/attempt 准入，配额不足时保留原任务与 outbox。派发已有任务时优先取日常列表。派发积压不额外扫描到期栏目。

五分钟恢复任务会清理过期的 discovery permit：`DISCOVERY_ADMISSION_RETENTION_MS` 默认 7 天，范围 1 小时–30 天。只有超过保留期，且任务已 `succeeded`/`cancelled`，或 permit 所属 attempt 已被任务当前更大的 attempt 取代时才会删除；活跃 attempt 以及仍可能用于人工恢复的 failed/blocked/deferred 同 attempt permit 保留。每次恢复最多清理 100 条，剩余记录由后续轮次继续处理。

`POST /internal/sources/:id/backfill/pause` 暂停，`/resume` 恢复同一运行及当前页。源/站点启用、已验证配置、配置版本、run ID、running 状态均在准入、付费列表读取前及 D1 原子发布时检查；在途暂停/禁用保留 R2 列表，恢复时不重复抓取已保存页面。普通来源错误、429 自动重试达到 `MAX_TASK_ATTEMPTS`、402/余额耗尽将当前 run 显示为 `failed`，停止自动付费重试。修复原因后使用 `/resume` 或页面“重试当前分页”，为同一 task 开启新的有限 attempt 额度；已成功页、首次发现证据与版本保持不变。Workflow 未确认终止前恢复器不创建新实例；attempt 身份上限 1000 后保持人工处理。

禁用来源后修改适配配置会在同一事务中取消旧配置的未完成 backfill task，清空当前 run/cursor 并回到 `idle`；原件、已完成任务和历史关联保留。新配置重新验证并启用后可启动独立新 run，即便重用先前 requestId 也不会重用旧配置任务。

本地验收：真实 Worker 管理及 BFF 阅读入口、Miniflare D1/R2/Queue、外部 Auth 与浏览器 Adapter；覆盖异步验证、重复请求、旧配置结果、分页原子恢复、多栏目身份、限流隔离、暂停阅读和日期精度。真实站点样本、云 Queue/Workflow 交接与生产开关验收属于 T17/T18，不能用这些本地结果替代。

## 正式版邮件

启用前应用 0014 迁移，配置独立 `FEED_MAIL` Queue 与 DLQ、`MAIL_FROM`，并通过 Worker secrets 设置 `RESEND_API_KEY`。生产使用仅限 `feed.cqu.moe` 的 Sending access API key；发件域须在 Resend 验证。不得把密钥写入 Git、请求日志或操作记录。

当前 `MAIL_FROM` 为 `CQU Feed <noreply@feed.cqu.moe>`。新准备的即时通知和每日摘要由 Worker 共享模板生成 HTML 与纯文本，品牌头使用 `https://feed.cqu.moe/brand/icon-192.png`。邮件展示标题沿用500长度上限，超出时加省略号并保留原版本链接，避免异常源标题阻塞摘要；存档原始标题不变。模板改版只影响之后新准备的邮件；已冻结在私有 R2 的旧 payload 不回填、不重写，同一幂等 key 也不因模板变化重写 payload 或重发。

匹配完成后准备及时邮件；Cron 每五分钟恢复遗漏准备、持久延期及超时提交，再分发 outbox。`MAIL_PREPARE_LIMIT` 每轮默认20、上限50，`MAX_MAIL_ATTEMPTS` 默认6、上限10。定时器和 Queue 同时触发也共用 delivery 条件占用。每代 outbox 的投递次数也受同一上限约束；快照读取等提交前故障耗尽 Queue 重试后，不会被 Cron 无限重新入队，而是保留消息与占用、停止自动恢复，显示待人工处理。关闭发送时停止邮件恢复。

管理员 `GET /internal/mail` 查看提交状态；`POST /internal/mail/prepare` 与 `/internal/mail/recover` 复用生产准备/恢复规则。Resend 受理后即完成 Feed 的发送任务。需要确认收件服务器是否接收或提交结果不明时，在 Resend 后台核对，不手动重发。新退信与投诉由 [Resend 抑制](https://resend.com/docs/dashboard/emails/email-suppressions)，已有 Feed 抑制记录和历史状态继续保留。

[#94](https://github.com/cqu-moe/feed/issues/94) 部署后可清理停用的 Resend endpoint、Worker 的旧签名密钥，以及 Cloudflare 跳过规则中的邮件回调分支；保留同一规则的 RSS 放行条件。无需清理历史 D1/R2 回执。

### 每日摘要

迁移 `0016_mail_digests.sql` 必须在启用邮件前应用。原有每5分钟恢复任务同时推进摘要：窗口固定为北京时间每日20:00，错过该时刻可以恢复最近到期窗口及之前未完成的窗口。空窗口不创建邮件；晚完成的 OCR、匹配及 Auth 暂时不可用导致的 pending 在后续合格批次进入摘要。暂停期间形成的积压继续合并摘要，用户将普通待发摘要改为及时模式时会转入及时通路。

`DIGEST_MAX_ITEMS` 默认20，范围1–50；`DIGEST_MAX_BYTES` 默认65536，范围8192–262144，按最终快照的 UTF-8 JSON 大小计。超过任一阈值使用窗口内稳定批号分批；每轮每用户最多准备一批，剩余候选保留持久游标。此为保守应用阈值，远小于 [Resend 当前40MB总邮件上限](https://resend.com/docs/api-reference/emails/send-email)；摘要不发送附件。仅管理员可调用 `POST /internal/mail/digests/prepare` 手动推进同一规则；它不会绕过20:00窗口。

摘要发送复用 T11 的不可变快照、原子 delivery 占用和提交结果不明时的有界恢复。服务关闭时不准备新摘要。管理员在邮件状态列表看到类型“每日摘要”，用户在订阅活动中查看相同投递事实。

以上是本地实现和配置说明。真实 Queue、供应商与指定邮箱的完整验收仍在 T17；正式开启按 T18 上线方案审批。

### 已存档通知的分级复查

`GET /internal/rechecks` 返回就绪、到期和复查任务计数；`POST /internal/rechecks` 可提交一次有界调度（`limit` 默认20，范围1–100）。每小时 Cron 复用同一调度器；新增任务必须同时开启 `CRAWL_ENABLED`、`TASK_RUNTIME_ENABLED` 和 `ARCHIVE_VERSIONS_ENABLED`。暂停不删除已有存档和已发生的任务事实。

默认按冻结的源站发布日期区分30天内近期通知与旧通知，日期不可用才回退观察时间；近期每7天、旧通知每30天复查。首次完整归档 ready 时初始化下一次复查时间，避免数分钟后立即重抓；已有显式排期和旧存档仍按原到期扫描推进。三个秒级参数分别为 `RECHECK_RECENT_AFTER_SEC`、`RECHECK_RECENT_INTERVAL_SEC`、`RECHECK_OLD_INTERVAL_SEC`。这些默认值不是已批准的生产容量或费用参数，上线前仍需按实测预算确认。

共享通知优先选原来源，否则选按ID排序的有效关联来源，要求站点、栏目、验证状态、文章origin和路径均相容。任务与outbox提交时再次校验来源配置版本和启用状态；只有对应任务已持久化才推进文章的下次复查时间。`0017_archive_recheck.sql` 的独立扫描游标记录批次位置，扫到末尾后循环；路径已不相容的旧通知保持到期，但不会长期阻挡后面的有效记录。游标与任务在同一D1批次提交，故障重试继续使用相同业务身份。

## 正式 Auth 后台客户端

浏览器 OAuth 客户端继续沿用 `cqu-feed`。后台独立客户端仅允许 `getFeedPolicy`、`getFeedRecipient`，metadata subsystem 为 `feed`，不授予浏览器 grant、scope 或 redirect URI。运行时凭据为 `FEED_AUTH_RPC_CLIENT_ID` / `FEED_AUTH_RPC_CLIENT_SECRET`；RSS 链接加密沿用会话加密密钥，按实现读取。权益仅合并到指定用户，不能替换其他子系统权益。

### 快照、网页表格与正文 PDF

已验证的 HTML 快照可以独立于通知版本的发布状态读取。例如 OCR 尚未结束、某个附件下载失败时，详情页仍给出同一版本的快照。快照中内嵌的已验证正文 PDF 可读，普通附件、统一正文、订阅发布仍遵循完整版本门禁。没有采集到来源内容时不生成成功快照。SingleFile 未能打包时，若已获得正文页面，保存带缺资源说明的渲染后 HTML，仍经静态快照的清理与 CSP 保护。

通知地址本身返回 PDF 时，容器读取主文档的响应字节；不再请求一次性的下载地址。PDF 原件作为正文型 PDF 进入现有逐页文字提取或 OCR 流程。此类来源没有 HTML，网页快照是打开归档原件的静态阅读页。

阅读页从同一版本已存的 HTML 恢复表格，只在单元格文字与统一正文匹配时替换相应文字段。旧版本优先保持原有字节，不因阅读排版产生新版本或更新提醒。新采集的通知在原有版本元数据中记录是否需要读取正文 HTML，纯文本页不额外读取快照。
