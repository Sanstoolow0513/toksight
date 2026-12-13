# 开发、验证与发布

项目约定见 [AGENTS.md](../AGENTS.md)，模块分工见[架构与数据流](architecture.md)。

## 本地命令

在仓库根目录使用 Node 22.x 的 22.15 及以上版本或 Node 23.8 及以上版本：

| 命令 | 用途 |
| --- | --- |
| `npm test` / `node --test` | 无网络的 node:test 套件；不要在 Node v24/Windows 上把 `test/` 当目录参数传给 `node --test` |
| `npm run smoke` / `node bin/toksight.js` | 用真实本机来源运行源码 CLI |
| `npm run web:ci` | 按 `frontend/package-lock.json` 安装网页构建依赖，首次需要网络 |
| `npm run web:build` | 构建并检查静态导出 `frontend/out/`，不负责安装依赖 |
| `npm run web:dev` | 同时启动 API 4729 和 Next 3000；`-- --port <ui> --api-port <api> --offline` 可覆盖，Ctrl+C 关闭两者 |
| `npm run web:dev:ui` | 只运行 Next；与 `node bin/toksight.js web --api-only` 配合，`TOKSIGHT_DEV_API` 可改开发代理目标 |
| `npm run check:package` | 打包、临时离线安装并用 fixture 验证页面、静态资源、API 和数据库刷新 |

Next 生产构建始终静态导出，不受 `TOKSIGHT_DEV_API` 影响。源码运行 `toksight web` 前需要构建 `frontend/out/`，否则 `/` 显示指引页。根包不添加运行时依赖；依赖只放在 `frontend/package.json`。项目使用 JavaScript ESM，没有独立 linter 或 typechecker。

前端源码与依赖统一位于 `frontend/`。也可使用同义的
`frontend:install` / `frontend:ci` / `frontend:dev` / `frontend:dev:ui` / `frontend:build` 命令。
`web:*` 保留兼容，全部指向 `frontend/`。前端依赖锁与 CI 缓存均使用 `frontend/package-lock.json`。

前端直接依赖固定为已验证的稳定版本，间接依赖由 lockfile 锁定。升级时检查 `npm outdated --prefix frontend`，执行 `npm audit --prefix frontend`，并通过测试、静态构建及安装包检查；审计结果只代表检查时已知的漏洞。

## Playwright MCP

可在本地 `.codex/config.toml`（已由 Git 忽略）中为 Codex 配置项目级 `playwright` MCP 服务，通过 `npx -y @playwright/mcp@latest` 启动。首次下载或检查更新需要网络，启动超时可设为 60 秒；它是开发工具，不加入根包或 Web 的依赖。

在 Codex 中信任此项目并重新启动会话后，用 `/mcp` 查看服务；也可在仓库根目录运行 `codex mcp get playwright` 检查配置。浏览器检查前先运行 `npm run web:ci` 和 `npm run web:dev`，再让 Agent 使用 Playwright 打开 `http://127.0.0.1:3000`。默认启动有界面的浏览器，需要无头运行时可在 `args` 中追加 `"--headless"`。

本地 `.playwright-mcp/` 中的快照、截图等生成产物已由 Git 忽略。配置格式与可选参数见 [Codex MCP 文档](https://developers.openai.com/codex/mcp)和 [Playwright MCP 文档](https://github.com/microsoft/playwright-mcp)。

## 修改时的检查

| 修改范围 | 检查 |
| --- | --- |
| 解析器或标准记录 | 更新对应 fixture、`test/clients.test.js`、[采集器](collectors.md)和双语 README 的支持列表；运行 `npm test` |
| 日期、聚合、JSON | 保持 CLI JSON 原字段；核对本地时区、DST 与过滤；运行对应 node:test 套件 |
| SQLite / 导入 / HTTP | 核对事务回滚、重复导入、Host/Origin、跨进程读取；运行 `npm test` 与安装包检查 |
| Web 布局或交互 | 对照 `design-spec.md`，运行 `npm run web:build`；用户可见改动同步两份 README |
| CLI 选项、来源、价格或 JSON 形状 | 同步 `README.md` 与 `README.zh-CN.md`，保持两份文档结构大体一致；命令示例与具体规则更新到[对应指南](README.md#使用指南) |

npm 安装包只包含 `package.json`、`bin/`、`src/`、`frontend/out/`、双语 README 和许可证。开发文档保存在仓库中，README 通过 GitHub 链接引用。

`npm run check:package` 会先准备网页构建依赖，再打包到临时目录，检查实际安装的文件，并用 fixture 验证页面、资源、`/api/data` 查询范围和周期、`/api/calendar` 每日汇总、SQLite 备份合并、刷新，以及 xAI CSV 的预览、导入去重和 CLI 汇总。Windows 路径和 `C:\\...` fixture 是测试范围的一部分。

## 分支与推送

| 分支 | 职责 | 推送后的检查 |
| --- | --- | --- |
| `dev` | 日常开发，开发 PR 的目标分支 | `.github/workflows/ci.yml` 运行测试与安装包检查 |
| `release` | 仓库默认分支，接收发布和维护 PR | `.github/workflows/release.yml` 重跑检查，再按版本决定是否发布 |

日常在 `dev` 开发，用 `git push origin dev` 推送；PR 均运行 CI，以 `release` 为目标的 PR 额外校验版本。GitHub 默认分支不会改写本地分支的 upstream，也不会自动同步分支。合入 `release` 后，将 `origin/release` 合回 `dev` 并推送，同步版本和维护改动。

## 发布

从当前 `release` 分支准备包含待发布代码的 PR，运行 `npm run release:version -- 1.1.0` 同步更新根 `package.json`、`frontend/package.json` 及两个 lockfile。PR CI 校验版本、Ubuntu/Windows 的 Node 22/24 测试和两平台的安装包检查；通过后合并到 `release`。

`.github/workflows/release.yml` 由 `release` 分支的推送触发，重跑检查后创建同版本标签，通过 npm Trusted Publishing 发布，再创建 GitHub Release。版本不变的维护 PR 不发布。`prepublishOnly` 重跑测试；`prepack` 安装锁定的网页依赖并重建 `frontend/out/`。配置、恢复和线上验收以[发布指南](release.md)为准。
