# CQU Feed 开发入口

全云端通知采集、私有存档与统一阅读。用户业务需求以当前会话为准。

- `README.md`：功能、来源范围、运行方式及已知边界。
- `docs/operations.md`：Cloudflare、Auth、迁移、额度与运维。
- `docs/ci-cd.md`：GitHub 检查、Cloudflare Git Connector 和发布验证；日常部署 push 到 main。
- `docs/acceptance.md`：实际验收证据与未验证事项。
- 跨模块改动先查[当前架构与数据所有权](docs/architecture/current.md)，按[架构治理记录](docs/architecture/progress.md)认领互不冲突的批次。
- `worker/workflow.mjs`、`discovery.mjs`、`collect.mjs`：云任务与存档。
- `worker/page-action.mjs`、`bridge*.mjs`：按站 Container 源站浏览器与临时 OCR/上传桥接。保留 origin、HMAC、有效期、文件签名和额度校验。
- `worker/auth.mjs`：独立 BFF 会话。阅读 API、R2 文件、截图、快照实时检查 `feed.access`；`/internal/*` 管理 API 复用会话并实时检查 Auth 的 `feed.admin`，写请求校验 Feed Origin，无共享 token 回退。
- `worker/storage.mjs`：受保护文件流、Range 和静态快照。只给已保存的 PDF 嵌入自托管 PDF.js 阅读框；源站脚本与表单提交保持禁用。
- PDF OCR 的版本入口在 `worker/archive-ocr.mjs`，旧任务在 `pdf-ocr.mjs`。付费请求与缓存复用见 `ocr-cache.mjs`，页数额度与预留见 `ocr-budget.mjs`，TextIn 适配器见 `textin-ocr.mjs`。设计和真实对比分别见 `docs/pdf-ocr-design.md` 和 `docs/ocr-comparison.md`。原 PDF 与识别结果分开保存。
- `src/`：CQU Moe Design 1.1.0 阅读界面。先读 `node_modules/@cqu-moe/ui/dist/START-HERE.md`；基础组件来自 `@cqu-moe/ui`，样式使用语义变量，不覆盖 `.ds-*` 内部实现。

采集不能依赖本机浏览器。不得提交 `.private/`、`.dev.vars`、OAuth 凭据或会话数据。R2 原始产物保留，派生文本可重建；不要把验证码 HTML 当成功附件。

修改后执行 `pnpm test`、`pnpm build`、`pnpm check:design`、`git diff --check`。UI 修改另外验证真实登录、中文搜索、PDF/下载、双主题与响应式；编译通过不等于业务验收。部署前先应用 D1 迁移；部署与真实账号验证分开记录。

## Agent skills

### Modern Web Guidance

修改 HTML、CSS 或浏览器 JavaScript 前，使用 `modern-web-guidance` 检索并读取相关指南；全项目现代化审查按其扫描流程核实命中。项目适配与验收边界见 `docs/agents/modern-web-guidance.md`。

### Issue tracker

任务与发布的规格使用 `cqu-moe/feed` GitHub Issues。见 `docs/agents/issue-tracker.md`。

### Triage labels

采用五个默认 triage 标签。见 `docs/agents/triage-labels.md`。

### Domain docs

使用 single-context 布局：根目录 `GLOSSARY.md` 与按需创建的 `docs/adr/`。见 `docs/agents/domain.md`。
