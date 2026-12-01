# GitHub 与 Cloudflare Git Connector

仓库为私有的 `cqu-moe/feed`。仓库根目录对应本地 `feed/mvp/`，实验目录和其他 worktree 不上传。

## GitHub Actions

`.github/workflows/ci.yml` 在 main push、PR 和手动触发时运行。单测/Miniflare 集成测试分成 2 片；前端构建、设计规范、Worker/Docker dry-run 与浏览器回归共用一个安装环境；两轮真实 Auth/Feed 的 reader、ingestion、mail E2E；2 片邮件负向校验互相并行。手动运行额外覆盖 Firefox 和 WebKit。未删除用例、第二轮、移动端或负向校验。所有 job 使用 `ubuntu-latest`，包括路径判断、汇总门禁及文档 PR 的空 E2E 检查，避免 `ubuntu-slim` 无法分配运行器时阻塞门禁。

同一 PR 的新提交会取消旧运行。main 和手动运行使用独立 run ID 分组。PR 始终生成检查，按完整 diff 选择测试。main 的普通文档提交跳过 CI。若文档变更包含 `docs/architecture/current.md`，PR 和 main 都在路径判断 job 中运行独立的 D1 所有权测试，仅使用仓库指定的 Node。文档 PR 仍展开 E2E matrix 并跳过内部步骤，以保留 6 个必需检查名称。代码移入文档目录或空 diff 会执行全套检查，路径判断失败会阻止汇总通过。

保留现有 7 个必需检查名称。`Tests, build, design and Worker packaging` 是汇总门禁：所有分片、浏览器、打包、业务 E2E 和邮件负向校验必须成功；代码 PR 中的跳过、失败或取消均阻止通过。路径判断与汇总门禁是真实依赖，其余检查不串行等待。E2E 与汇总 job 使用 `!cancelled()`，避免 `always()` 在取消旧 PR 时仍继续执行并阻塞新提交；普通失败仍会触发汇总并拒绝通过。

本地 `pnpm build` 使用 TypeScript 原生增量检查，缓存放在已忽略的 `node_modules/.cache/`；Vite 和 PDF 静态资源仍正常重建，不以旧 `dist/` 跳过校验。

依赖使用 `actions/setup-node` 自带的 pnpm/npm 缓存。E2E 的 pnpm key 同时包含 Feed 与固定 Auth 前端 lockfile，npm key 包含 Auth 后端 lockfile。不缓存 `node_modules`、账号、会话、运行数据或浏览器证据；不增加 Docker/浏览器大缓存。仓库缓存预算按 10 GB 控制，升级 lockfile 后留意无用旧缓存。

Linux 浏览器依赖安装前，`scripts/ci-apt-mirror.sh` 将 runner 已配置的 Ubuntu 官方 HTTPS 镜像调为首选，保留 Azure 和安全镜像作为备用。Azure HTTP 源可能响应缓慢但不报错，此时 APT 不会自动切到备用源。此调整覆盖打包、E2E 和邮件负向校验，保留完整 `--with-deps` 安装、APT 签名及包哈希校验，不新增系统包缓存。

浏览器回归运行真实构建后的前端与 PDF.js，通过受控 HTTP fixture 提供通知和文件；权限、Range/HEAD、版本不可变与快照净化仍由 Miniflare 集成测试验证。普通构建和本地虚拟 PostHog token 构建分别运行，不能复用编译时配置不同的产物。`pnpm run ci` 保留给本地和 Cloudflare Builds；Actions 把同样的命令拆开并行，不再重复调用整套 `ci`。

只授予 `contents: read`，不配置 Cloudflare secret，不负责部署。失败的浏览器截图、trace 和报告，以及经过脱敏的 E2E 证据保留 7 天。Worker dry-run 验证 Wrangler 配置、Worker 打包及 Linux Chrome 容器测试，不上传部署，也不证明远端绑定可用。

## Cloudflare Workers Builds

在已有 Worker `cqu-feed` 的 Settings → Builds 中连接 GitHub 仓库：

| 设置 | 值 |
| --- | --- |
| Git repository | `cqu-moe/feed` |
| Production branch | `main` |
| Root directory | `/` |
| Build command | `pnpm run ci` |
| Deploy command | `pnpm deploy:ci` |
| Non-production branch builds | 禁用；当前绑定生产 D1/R2/Auth，尚未配置隔离预览环境 |
| Build variable `NODE_VERSION` | `22.22.3`，与 `.nvmrc` 一致 |
| Build variable `PNPM_VERSION` | `11.19.0`，与 `packageManager` 一致 |

2026-10-12 已将上述设置保存到 Worker `cqu-feed`，使用 Cloudflare 自动创建的专用 `cqu-feed build token`。构建环境自动安装依赖；pnpm 使用提交的 lockfile 和 `.design/` 本地包。`pnpm deploy:ci` 先应用远程 D1 迁移，成功后再部署 Worker。构建 token 需要该账号的 Workers Scripts Edit 与 D1 Edit 权限；Worker 绑定的已有 R2、AI、Workflow 和 Auth 资源沿用 `wrangler.jsonc`。

运行时 secrets 留在 Worker 的 Variables and secrets，不复制到 GitHub。Build variables 与 Worker 运行时变量分别管理；Node/pnpm 版本放在 Build variables。

`wrangler.jsonc` 同步保留已有 `feed.cqu.moe` Custom Domain。`BASE_URL` 与 OAuth 回调使用 `https://feed.cqu.moe`；Auth client 必须允许 `https://feed.cqu.moe/auth/callback`。

Auth 的 `cqu-feed` 客户端已同步主页与上述回调；保留原 workers.dev 回调用于旧登录流程完成。两个 origin 的浏览器会话 Cookie 分别保存，迁移域名后需要在新域名重新登录。

日常部署通过提交并 push 到 main 触发 Git Connector。`pnpm deploy` 保留为需要手动部署时的命令，也会先迁移；常规发布使用 Git Connector。

GitHub CI 与 Cloudflare Builds 独立触发，因此 Cloudflare Build command 本身也执行检查。验证分别查看 GitHub CI、对应提交的 Cloudflare build/deployment、线上 `/health` 和实际登录业务；前两者通过不代表真实账号验收完成。

参考：[Workers Git integration](https://developers.cloudflare.com/workers/ci-cd/builds/git-integration/)、[Build configuration](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/)、[Build image](https://developers.cloudflare.com/workers/ci-cd/builds/build-image/)。

## 本地浏览器回归

首次运行先执行 `pnpm exec playwright install chromium`，再执行 `pnpm test:browser`。测试会构建前端并启动独立预览服务，不复用已有开发服务器。多 worktree 并行时用 `FEED_TEST_PORT=5191 pnpm test:browser` 指定不同端口。已安装 Chrome 的本地环境也可使用 `PLAYWRIGHT_CHANNEL=chrome pnpm test:browser`，测试仍创建独立无头浏览器上下文。

`pnpm run ci` 保持无浏览器依赖，供 Cloudflare 构建使用。浏览器回归作为 GitHub Actions 的独立步骤执行，不能把 fixture 会话通过当成生产 Auth 登录已验收。


PDF 打开事件另用 `VITE_POSTHOG_PROJECT_TOKEN=phc_feed_browser_test pnpm test:browser tests/browser/pdf-telemetry.spec.ts` 验证，GitHub Actions 会运行此步骤。测试配置只接受这个虚拟项目标识，并将统计主机固定为本地截获端点；不会沿用真实项目 token。该测试模拟普通浏览器属性，使 SDK 不因 webdriver 过滤所有事件，再检查真实 SDK 的 HTTP 事件。普通浏览器回归跳过这两项，由此专用步骤执行。
