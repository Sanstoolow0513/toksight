# toksight 文档索引

工具介绍和快速开始见 [README.md](../README.md) / [README.zh-CN.md](../README.zh-CN.md)。

## 使用指南

- [命令行查询与筛选](cli.md) · [客户端与数据目录](collectors.md#客户端与数据目录) · [查看与导出网页报告](web-report.md#查看与导出报告)
- [导入 xAI 统一用量 CSV](web-report.md#导入-xai-用量) · [CSV 字段与计数规则](collectors.md#xai-统一用量-csv)
- [token 统计与缓存命中率](data-contract.md#标准记录) · [费用估算](storage-pricing.md#价格目录与费用归属) · [自定义单价](local-pricing.md#自定义单价)
- [本地备份与合并](storage-pricing.md#数据库备份) · [GitHub 备份与恢复](github-backup.md) · [JSON 输出](cli.md#json-输出)

## 开发与维护

视觉和交互验收以 [design-spec.md](../design-spec.md) 为准。实现细节若与文档冲突，以当前代码和测试为准，并同步修正文档。

| 想查什么 | 文档 | 主要代码 |
| --- | --- | --- |
| 模块职责、数据流、命令入口 | [架构](architecture.md) | `src/cli.js`、`src/collect.js`、`src/webservice.js` |
| 新增 Agent、解析器口径、容错与去重 | [采集器](collectors.md) | `src/clients/`、`src/fsutils.js` |
| 标准记录、日期、聚合、CLI JSON 与 Web 数据字段 | [数据契约](data-contract.md) | `src/payload.js`、`src/aggregate.js`、`src/webdata.js` |
| SQLite 历史保留、升级、备份与定价 | [存储与定价](storage-pricing.md) | `src/database.js`、`src/usageevents.js`、`src/dbupgrade.js`、`src/dbtransfer.js` |
| 首次建库、公开价格下载、定时更新、观察历史与提供商绑定 | [本机价格库](local-pricing.md) | `src/pricing.js`、`src/firstparty.js`、`src/pricehistory.js`、`src/localpricedb.js` |
| HTTP 路由与安全边界、报告页、单日展开 | [Web 报告](web-report.md) | `src/webserver.js`、`frontend/` |
| 手动备份到私有 GitHub 仓库、合并恢复、令牌存放与错误 | [GitHub 备份](github-backup.md) | `src/ghsync.js`、`frontend/components/GitHubBackup.jsx` |
| 本地验证、打包和发布入口 | [开发与发布](development-release.md) | `package.json`、`scripts/`、`.github/workflows/` |
| 发布 PR、版本号、npm 和 GitHub Release、失败恢复 | [发布指南](release.md) | `scripts/release-*.js`、`.github/workflows/release.yml` |

这些文档按主题检索，不按开发时间排列。新增事实应更新对应主题；根 [AGENTS.md](../AGENTS.md) 只保留工作边界和入口。
