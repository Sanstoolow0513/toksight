# 架构与数据流

## 边界

`toksight` 是 ESM Node.js CLI，支持 Node 22.x 的 22.15 及以上版本或 Node 23.8 及以上版本，根包没有运行时依赖。它读取本机 Agent 会话数据；刷新和导入更新自己的 SQLite，价格抓取更新自己的缓存文件，不修改 Agent 数据。`frontend/` 用 Next.js 构建静态页面，由 CLI 的 `node:http` 服务托管；没有 TUI。`scripts/` 是源码仓库开发工具，不随 npm 包发布。用户命令和选项见[命令行使用指南](cli.md)。

## 两条读写路径

```text
Agent 文件 -> src/clients/* -> collectAll
  -> 普通 CLI：只读合并已保存的历史 -> 定价与筛选 -> 文本 / --json
  -> refresh：仅本次观察到的记录 -> 事务合并到 SQLite

GET /api/data -> 检查价格更新并读取快照 -> 查询范围与筛选 -> buildPayload + Web 聚合
GET /api/calendar -> 检查价格更新并读取快照 -> 按统计时区汇总截至今天的每日用量
POST /api/refresh -> collectAll -> 合并请求、更新来源与采集状态 -> 提交快照
POST /api/import/xai -> 解析统一用量 CSV -> 只读预览或事务合并到 usage_events
数据库备份 -> 验证并合并 toksight SQLite -> 后续报告读取
prune-history -> 预览历史范围 -> 带 --confirm 时只清理符合条件的本机记录

frontend/ 源码 -> Next 静态导出 frontend/out/ -> src/webserver.js 提供页面与同源 API
```

普通 CLI 报告走 `collectAll`，Web 的 GET 只筛选已提交的快照。首次运行 `web` 若没有快照会采集一次；刷新失败保留旧快照。价格目录的更新与采集分开执行，报告可用已存价格重新定价，不必重扫 Agent 文件。

`collectAll` 默认返回过滤后的 `entries`、`warnings`、`pricing`，以及未过滤的 `perClient`（每项有 `id`、`label`、`roots`、`entries`，供 `env` 和空状态使用）。普通报告的 `reportOnly` 模式按 SQL 条件读取所需历史；`env` 仍读取完整数据。刷新使用 `forSnapshot` 模式，单独返回各客户端的 `scans`，避免把已保存的历史当成本次新采集的记录。`reportedCosts` 用 `WeakSet` 保存自报费用的来源，不给标准记录增加字段。`filterEntries` 由 CLI 采集与 Web 请求共同使用。

## 模块索引

| 位置 | 职责 |
| --- | --- |
| `bin/toksight.js`、`src/cli.js` | 可执行入口与命令分派；解析、采集、渲染和 HTTP 逻辑分别放在对应模块 |
| `src/args.js` | 命令与参数解析，支持 `--flag value` 和 `--flag=value`；测试可注入 `now` |
| `src/collect.js` | 所有客户端采集、导入记录合并、价格与筛选；`collectAll(opts, { env, home })` |
| `src/clients/`、`src/fsutils.js` | 各 Agent 解析器、SQLite 只读打开、文件遍历和容错 |
| `src/aggregate.js`、`src/dates.js` | 聚合与服务端日期运算（CLI 本地时区，Web 可选 IANA 时区） |
| `src/payload.js`、`src/render.js`、`src/format.js` | CLI JSON 契约、文本输出、ANSI/数字格式 |
| `src/database.js`、`src/usageimports.js` | 项目数据库、快照、跨进程版本检测及 CLI 只读访问 |
| `src/dbupgrade.js`、`src/usageevents.js` | v1 迁移与核对、v2 表结构、SQL 查询、请求写入和来源状态 |
| `src/usageidentity.js`、`src/sqliterows.js` | 请求身份与重复次数匹配；兼容最低 Node 版本的 SQLite 流式读取 |
| `src/codexcounters.js` | Codex 累计用量差分，按同一线程的已保存记录和本次日志校正分段缺失或补齐后的用量 |
| `src/clients/xai.js`、`src/xaiimport.js` | xAI 统一用量 CSV 解析、导入范围、去重和预览 |
| `src/dbtransfer.js`、`src/dbcommand.js` | SQLite 备份验证/合并与 CLI 文件操作 |
| `src/ghsync.js` | 可选的私有 GitHub 仓库手动备份与合并恢复（见[GitHub 备份](github-backup.md)） |
| `src/pricing.js`、`src/pricecatalog.js`、`src/costcoverage.js` | 价格来源、模型身份/作用域、费用来源统计 |
| `src/pricing.js`、`src/localpricedb.js`、`src/pricehistory.js`、`src/providerbindings.js` | 第一方 LiteLLM 下载、观察历史、逐请求历史查价及用户提供商绑定 |
| `src/priceselection.js`、`src/firstparty.js`、`src/nativeproviders.js` | 来源偏好与统一筛选、LiteLLM 提供商和模型归属校验、计价渠道别名 |
| `src/contextpricing.js` | LiteLLM 标准长上下文字段与 tiered_pricing 范围表的解析、验证和逐请求选价 |
| `src/webservice.js`、`src/webquery.js` | Web 快照服务、查询范围交集、共享刷新任务 |
| `src/webdata.js`、`src/comparison.js` | Web 补充聚合、等日历天数的相邻周期比较 |
| `src/webserver.js` | 静态资源与本机 HTTP API |
| `frontend/app/`、`frontend/components/`、`frontend/lib/` | 新版工作台、图表与设置组件；`useWorkspace.js` 管页面状态，日期与聚合计算独立可测 |

采集口径见[采集器](collectors.md)，稳定输出见[数据契约](data-contract.md)，持久化见[存储与定价](storage-pricing.md)。
