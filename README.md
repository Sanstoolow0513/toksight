# 🔭 toksight

[简体中文](./README.zh-CN.md) · [Quick start](#quick-start) · [Dashboard](#dashboard) · [Guides](#guides)

toksight tracks **token usage, estimated cost, and cache hit rate** across your AI coding agents. Check totals in your terminal, or pick a day on the local dashboard to see which models and sessions used the most tokens.

toksight reads your existing session history without modifying it. You don’t need an API key, and your usage data stays on your machine by default.

**Supported agents:** Claude Code, Codex CLI, Kimi Code, OpenCode, and ZCode. Starting with v1.4.1, toksight also supports Gemini CLI and Antigravity CLI.

**Manual import:** The dashboard accepts xAI unified usage CSVs exported from Cursor or Grok.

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

### Import xAI usage

Go to **Settings → All usage data**, click **Import xAI usage CSV**, and choose your `personal-unified-usage-*.csv` file. The toolbar on **Today** and **Calendar** also opens the same dialog.

The preview includes all products by default. Expand **Import scope** to change the selection. After confirmation, Calendar selects the date range of the new records. They appear together under **xAI products**. You can also run `toksight models --client xai`. Reimporting overlapping exports won't double-count usage.

Estimates use current model prices, not the amounts billed in the CSV. The reference rate for `grok-bot-default` is Claude Opus 5.5. Grok Build rows without a model use `grok-build-latest`. Unpriced requests still count toward token totals. The original CSV, account IDs and email addresses are not stored.

## Local usage history

Click **Refresh** or run `toksight refresh` to save new usage. Saved requests stay in reports even if the agent deletes its logs. Ordinary terminal reports combine live logs with saved history without writing usage to the database.

Run `toksight prune-history` to preview local requests missing from the last successful scan. You can narrow the preview with `--client`, `--since` and `--until`. Repeat the same command with `--confirm` to delete the matching history. Current requests and CSV or backup imports are protected. If a scan encounters unreadable files or malformed records, it saves valid requests but suspends cleanup for that agent until the next successful refresh. This never modifies agent files.

Codex reports use saved cumulative counters to account for gaps between log segments. A repeated total adds no extra charge when the missing requests arrive. Requests covered by a backup stay protected from cleanup even if you restore the logs in stages. When ZCode switches between its database and rollout logs, matching requests retain their reasoning token counts. Restoring multiple backups of a streamed Claude response keeps the largest imported snapshot without replacing local corrections.

The first writable open of a v1 database saves a standalone copy under `backups/before-v2-*.sqlite` next to `usage.sqlite` before migrating. Keep that copy if you need the older version. v2 can import both v1 and v2 backups; older versions cannot read v2.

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
