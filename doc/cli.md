# 命令行使用指南

用 `npx toksight` 可以直接查看报告。下文以全局安装（`npm install -g toksight`）为例；没有全局安装时，把命令开头的 `toksight` 换成 `npx toksight` 即可。

## 查看用量

| 想查什么 | 命令 |
| --- | --- |
| 全部用量、各工具的用量和主要模型 | `toksight` |
| 最近七天每天用了多少 token | `toksight daily --week` |
| Codex CLI 每个月的用量 | `toksight monthly --client codex` |
| 今天各模型的用量和参考费用 | `toksight models --today` |
| [从网页导入](web-report.md#导入-xai-用量)的 xAI 系列产品用量 | `toksight models --client xai` |
| 本月参考费用最高的五个会话 | `toksight sessions --month --top 5` |

## 筛选工具和日期

用 `--client` 指定一个或多个[客户端 ID](collectors.md#客户端与数据目录)，多个 ID 用逗号分隔。例如，查看 Claude Code 和 Codex CLI 在 9 月 1 日到 7 日的每日用量：

```sh
toksight daily --client claude,codex --since 2026-09-01 --until 2026-09-07
```

命令行按本机时区统计。`--since` 和 `--until` 都用 `YYYY-MM-DD` 格式，包含起止两天，也可以只指定一端。`--today` 表示今天，`--week` 表示含今天在内的最近七天，`--month` 表示本月截至今天。

## 数据来源与离线使用

- 运行 `toksight env` 查看实际读取的目录、各工具的记录数和价格配置。如果缺少某个工具的用量，先核对[默认目录和环境变量](collectors.md#客户端与数据目录)。
- 添加 `--offline` 可以跳过公开价格下载，例如 `toksight --offline`。没有可用价格的请求仍计入 token 总数。详见[费用估算](storage-pricing.md#价格目录与费用归属)与[自定义单价](local-pricing.md#自定义单价)。
- 运行 `toksight web --open` 打开[网页报告](web-report.md#查看与导出报告)。要查看新会话，点击报告页的**刷新**或运行 `toksight refresh`。备份与迁移见[本地导出与合并](storage-pricing.md#数据库备份)。

## 保存与清理历史

普通报告会合并当前日志与已保存的用量，但不会把刚读到的请求写入数据库。若准备清理 Agent 日志，先运行 `toksight refresh` 保存用量。以后再刷新，已保存的记录仍会保留。

`prune-history` 默认只预览。以下示例仅清理截至 2026 年 8 月 31 日、已不在 Codex 日志中的本机记录：

```sh
toksight prune-history --client codex --until 2026-08-31
toksight prune-history --client codex --until 2026-08-31 --confirm
```

预览和确认按同一规则分别查询。命令使用最近一次已提交的采集结果，不会重扫日志。若日志目录或配置变动，先确认 `toksight env` 的目录并刷新。未指定日期时也包含没有时间戳的历史；指定日期后只匹配时间明确的请求。当前日志记录、CSV 或数据库导入记录，以及最近一次采集有警告或失败的客户端不参与清理。清理不改变 Agent 文件和已导出的备份。如果日志恢复，下一次刷新会重新采集。

## JSON 输出

给报告命令加上 `--json`，例如将最近七天的报告保存到文件：

```sh
toksight daily --week --json > usage.json
```

报告包含总量、按客户端、模型、日期和会话划分的明细、定价信息及采集警告。文件可能包含会话标题和项目路径，分享前请检查内容。具体字段见 [JSON 说明](data-contract.md#json-形状)。

运行 `toksight --help` 查看当前安装版本支持的全部命令和选项。
