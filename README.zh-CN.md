# 🔭 toksight

[English](./README.md) · [快速开始](#快速开始) · [网页报告](#网页报告) · [使用指南](#使用指南)

toksight 把多个 AI 编程工具的 **token 用量、参考费用和缓存命中率** 汇总到一份本地报告里。你可以在终端查看总量，也可以在网页日历里选中某一天，找出消耗 token 最多的模型和会话。

toksight 直接读取已有的会话记录，不修改原文件。用量数据默认保存在本机，查看报告无需 API 密钥。

**支持的工具**：Claude Code、Codex CLI、Kimi Code、OpenCode 和 ZCode。从 v1.4.1 起，toksight 还支持 Gemini CLI 和 Antigravity CLI。

**手动导入**：网页报告支持从 Cursor 或 Grok 导出的 xAI 统一用量 CSV。

## 快速开始

需要 Node.js 22.x（22.15 起）或 23.8 及以上版本。在终端运行以下命令查看用量汇总：

```sh
npx toksight
```

如果经常使用，可以运行 `npm install -g toksight` 全局安装。之后用 `toksight daily --week` 查看最近七天的每日用量。完整命令列表见 `toksight --help`。

## 网页报告

在浏览器中打开本地报告：

```sh
npx toksight web --open
```

首次打开网页时，可以下载模型单价，也可以使用本机已有的价格。报告中的费用仅供参考，可能与实际账单不同。

![toksight 今天页示例：每小时的 token 用量，以及 Claude Code、Codex CLI 和 OpenCode 的用量与费用对比](https://raw.githubusercontent.com/Sanstoolow0513/toksight/release/doc/images/dashboard-zh-CN.png)

在这份示例报告中，Claude Code 的 token 用量占 41.9%，参考费用占 65.5%。点击 Claude Code 这一行，就能查看各个模型的明细。

在**日历**里拖选多天，可以查看这几天的会话明细，或把报告导出为图片。

### 导入 xAI 用量

打开**设置 → 全部用量数据**，点击**导入 xAI 用量 CSV**，选择 `personal-unified-usage-*.csv`。也可以从**今天**或**日历**页的顶栏打开同一导入窗口。

预览默认包含所有产品，可展开**导入范围**调整。确认后，日历会选中新增记录的日期范围。所有记录统一显示为 **xAI 系列产品**，也可用 `toksight models --client xai` 查看。重复导入不会重复计数。

参考费用按当前模型价格库计算，不使用 CSV 中的账单金额。`grok-bot-default` 参考 Claude Opus 5.5 的价格；Grok Build 缺少模型名时参考 `grok-build-latest`。没有匹配单价的记录仍统计 token。导入不会保留原始 CSV、账号或邮箱。

## 本机用量历史

点击**刷新**或运行 `toksight refresh` 保存新用量。即使 Agent 清理了原始日志，已保存的请求仍会计入报告。普通命令行报告会合并当前日志和已保存的历史，不写入用量数据库。

运行 `toksight prune-history` 可预览上次成功采集时已找不到原始日志的本机记录。可以用 `--client`、`--since` 和 `--until` 限定范围，核对后在同一命令末尾加 `--confirm` 才会删除。当前记录和通过 CSV、备份导入的记录不会被清理。如果日志无法读取或记录解析失败，刷新仍会保存有效请求，暂停清理该客户端的历史，直到下一次采集成功。此操作不修改 Agent 文件。

Codex 日志缺少中间分段时，报告会结合已保存的累计用量计算差值。补齐后，重复出现的累计值不会额外计费。即使分批补齐，清理历史也会跳过已由备份导入的请求。ZCode 在数据库和日志之间切换时，同一请求会保留数据库中的推理 token 明细。多次恢复同一条 Claude 流式回复的备份时，保留用量最大的导入记录，不覆盖本机已更正的数据。

首次以可写方式打开 v1 数据库时，toksight 会先在 `usage.sqlite` 所在目录的 `backups/before-v2-*.sqlite` 保存独立副本，再迁移到 v2。v2 可导入两种版本的备份，旧版不能读取 v2。如需回到旧版，请保留迁移前的副本。

## 使用指南

- **查看用量**：[命令行查询与筛选][cli] · [会话记录位置][agents] · [网页报告与图片导出][web]
- **费用与缓存**：[费用估算][cost] · [自定义单价与配置目录][prices] · [token 统计与缓存命中率][tokens]
- **备份与恢复**：[本地导出与合并][backup] · [备份到私有 GitHub 仓库][github]
- **开发**：[JSON 字段说明][json] · [开发与发布][dev]

## 许可与致谢

[MIT](./LICENSE)。本项目独立于各工具厂商，灵感来自 [tokscale](https://github.com/junhoyeo/tokscale) 和 [ccusage](https://github.com/ccusage/ccusage)。厂商标志来自 [LobeHub Icons](https://github.com/lobehub/lobe-icons)（[许可][icons]）。

[cli]: https://github.com/Sanstoolow0513/toksight/blob/release/doc/cli.md
[agents]: https://github.com/Sanstoolow0513/toksight/blob/release/doc/collectors.md#客户端与数据目录
[web]: https://github.com/Sanstoolow0513/toksight/blob/release/doc/web-report.md#查看与导出报告
[cost]: https://github.com/Sanstoolow0513/toksight/blob/release/doc/storage-pricing.md#价格目录与费用归属
[prices]: https://github.com/Sanstoolow0513/toksight/blob/release/doc/local-pricing.md#自定义单价
[tokens]: https://github.com/Sanstoolow0513/toksight/blob/release/doc/data-contract.md#标准记录
[backup]: https://github.com/Sanstoolow0513/toksight/blob/release/doc/storage-pricing.md#数据库备份
[github]: https://github.com/Sanstoolow0513/toksight/blob/release/doc/github-backup.md#备份与恢复步骤
[json]: https://github.com/Sanstoolow0513/toksight/blob/release/doc/data-contract.md#json-形状
[dev]: https://github.com/Sanstoolow0513/toksight/blob/release/doc/development-release.md
[icons]: https://github.com/Sanstoolow0513/toksight/blob/release/frontend/public/logos/LICENSE.txt
