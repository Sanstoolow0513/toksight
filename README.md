# 🔭 toksight

[简体中文](./README.zh-CN.md) · [Quick start](#quick-start) · [Dashboard](#dashboard) · [Guides](#guides)

toksight tracks **token usage, estimated cost, and cache hit rate** across your AI coding agents. Check totals in your terminal, or pick a day on the local dashboard to see which models and sessions used the most tokens.

toksight reads your existing session history without modifying it. You don’t need an API key, and your usage data stays on your machine by default.

**Supported agents:** Claude Code, Codex CLI, Kimi Code, OpenCode, and ZCode. Starting with v1.4.1, toksight also supports Gemini CLI and Antigravity CLI.

## Quick start

Requires Node.js 22.15+ in the 22.x series, or Node.js 23.8 or later. To see your totals, run:

```sh
npx toksight
```

To install globally, run `npm install -g toksight`. Then try `toksight daily --week` for daily totals over the last seven days, or `toksight --help` for all commands.

## Dashboard

Open the local report in your browser:

```sh
npx toksight web --open
```

On first launch, you can download model prices or continue with local rates. Estimated costs may differ from your actual bill.

![Sample Today dashboard with hourly usage and a breakdown of tokens and costs for Claude Code, Codex CLI, and OpenCode](https://raw.githubusercontent.com/Sanstoolow0513/toksight/release/doc/images/dashboard-en.png)

In this example, Claude Code accounts for 41.9% of tokens but 65.5% of estimated cost. Expand that row to compare usage and cost by model.

To review a longer period, drag across several days on the **Calendar**. You can inspect sessions for those dates or export the report as an image.

## Guides

Detailed guides are in Chinese.

- **Explore usage:** [CLI examples and filters][cli] · [Agent history locations][agents] · [Dashboard and image export][web]
- **Costs and caching:** [Cost estimates][cost] · [Custom rates and file location][prices] · [Token counts and cache hit rate][tokens]
- **Back up and restore:** [Local export and merge][backup] · [Private GitHub repository][github]
- **For developers:** [JSON fields][json] · [Development and releases][dev]

## License and credits

[MIT](./LICENSE). Independent of the agent vendors. Inspired by [tokscale](https://github.com/junhoyeo/tokscale) and [ccusage](https://github.com/ccusage/ccusage). Provider logos are from [LobeHub Icons](https://github.com/lobehub/lobe-icons) ([license][icons]).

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
