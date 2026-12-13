# 🔭 toksight

[English](./README.md) · [快速开始](#快速开始) · [网页报告](#网页报告) · [使用指南](#使用指南)

toksight 把多个 AI 编程工具的 **token 用量、参考费用和缓存命中率** 汇总到一份本地报告里。你可以在终端查看总量，也可以在网页日历里选中某一天，找出消耗 token 最多的模型和会话。

toksight 直接读取已有的会话记录，不修改原文件。用量数据默认保存在本机，查看报告无需 API 密钥。

**支持的工具**：Claude Code、Codex CLI、Kimi Code、OpenCode 和 ZCode。从 v1.4.1 起，toksight 还支持 Gemini CLI 和 Antigravity CLI。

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
