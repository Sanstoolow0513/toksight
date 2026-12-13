# 数据契约与时间口径

## 标准记录

报告中的 token 总量是新鲜输入、缓存读取、缓存写入和输出之和。推理 token 已包含在输出中，不重复计算。

缓存命中率表示提示词中有多少 token 来自缓存。例如，200 个新鲜输入 token 加上 800 个缓存读取 token，命中率为 `800 / (200 + 800) = 80%`。缓存写入和输出都不参与计算。

每个解析器的记录具有以下必需字段；`src/dbtransfer.js` 也按这些字段验证导入：

| 字段 | 含义 |
| --- | --- |
| `client`, `sessionId`, `model` | 客户端 ID、可空会话 ID、原始模型名 |
| `timestamp` | 毫秒 epoch 或 `null`；无效时间不可用 `NaN` 表示 |
| `inputTokens`, `outputTokens`, `reasoningTokens` | 新鲜输入、输出、输出中的推理 token |
| `cacheReadTokens`, `cacheWriteTokens` | 本次请求的缓存读取、写入 |
| `costUsd` | 美元费用或 `null`；除可信自报费用外，由 `src/collect.js` 调用 `computeCost` 计算 |
| `directory`, `title` | 可空会话上下文 |

新鲜输入不包含缓存读取。缓存命中率是 `cacheReadTokens / (inputTokens + cacheReadTokens)`，分母为零时返回 `null`。token、费用和模型按每条请求归属；同一会话换模型时会拆到对应模型。`reasoningTokens` 不额外计价。缺少 `sessionId` 的记录不产生会话明细。

[xAI 统一用量](collectors.md#xai-统一用量-csv)的 `client` 固定为 `xai`，`sessionId`、`directory`、`title` 为空。仅这类记录在数据库和备份中带有 `billingItemHash`（64 位小写十六进制摘要）；该字段不进入报告 JSON。CSV 金额不算自报费用。

## 日期与范围

记录可增加 `providerId`、派生的 `pricingProvider` / `providerEndpoint` 和作为 cacheWriteTokens 子集的
`cacheWrite1hTokens`；旧记录可缺失，备份校验这些字段，不参与身份去重。详情见[本机价格库](local-pricing.md)。

CLI 的 `--since` / `--until` 与按天聚合保持机器本地时区。Web 可传 `timezone`（IANA 名称，省略时仍使用服务端本地时区）；浏览器默认检测自己的时区，手动选择保存在 `toksight-timezone`。所有服务端算法集中在 `src/dates.js`，通过可选时区参数参与日期边界、天/月分组、小时归属、热力图、趋势、连续天数和相邻周期计算，不修改全局 `process.env.TZ` 或原始时间戳。

按所选时区的日历天运算。批量分组时，统计时区与服务端本地时区相同就用 `Date` 的本地年月日和小时，其他时区用 `Intl.DateTimeFormat` 转换。显式传入的时区仍用于计算日期边界和标注报告。缓存的日界查找处理午夜缺失或重复，整日范围包含最后一毫秒。每一天仍使用 24 个钟面小时桶，重复小时合并、跳过小时为零，界面不区分夏令 / 冬令子视图。前端 `frontend/lib/period.js` 用所选时区生成真实时间的日期键，月 / 年 / 周与日步进只对民用日期标签运算；UTC 仅充当标签运算的临时日历，不能用真实时间的 UTC 日期替代当地日期。

Web 查询 `period` 接受 `all`、`today`、`7d`、`30d`、`month`、`custom`，另有 `client`、`since`、`until`、`timezone`、`days`。`custom` 必须同时带起止日；预设周期不能带起止日。`days` 是逗号分隔的 `YYYY-MM-DD` 本地日列表（按 `timezone` 解释，最多 4000 个，服务端排序去重），只保留这些日期的记录，并与其他筛选取交集，不会扩大范围；响应的 `view.days` 回显规范化后的列表，未传时为 `null`。前端日历的不连续选区以 `since` / `until` 包住首尾日并附 `days`。未知 / 重复参数、无效日期、格式错误的 `days` 或时区均返回 HTTP 400。查询与启动时的客户端、绝对时间范围取交集，不能扩大启动范围。`scopeRange` 反映启动范围内的活动边界，与当前查询周期无关。`timezone` 返回本次报告实际使用的时区；CLI JSON 的字段语义保持不变。

## JSON 形状

命令行示例见[导出 JSON 报告](cli.md#json-输出)。

报告命令的 `--json` 由 `src/payload.js` 构造：元信息 `tool`、`version`、`generatedAt`、`range`、`clientsFilter`，以及 `totals`、`cacheHitRate`、`clients`、`models`、`daily`、`monthly`、`sessions`、`pricing`、`warnings`。`pricing` 有 `sources`、`configDir`、`unpricedModels`、`updates`、`modelRates`。`clients` 每项的总量和命中率都从过滤后的记录计算。`models` 按客户端和展示名聚合，并保留原始 `modelIds`；价格细节仍在 `modelRates` 按原始 ID 输出。`refresh --json` 返回数据库刷新状态，不是报告载荷。

LiteLLM 长上下文估价逐请求选档；同一原始 ID 跨多个实际单价时，`pricing.modelRates` 同样增加 `variableRates: true`、返回 `source: null` 并省略四种单价。只含同一档位的过滤结果输出该档实际单价。模型原始 ID、展示归并和已有字段的单位保持不变，不给标准用量记录增加缓存时长或服务档位字段。

`prune-history --json` 返回 `database`、`preview`、`matched`、`removed`、`totalTokens`。预览时 `removed` 为 0，`totalTokens` 按匹配的请求计算，推理 token 不重复相加。

### 网页报告字段

`/api/data` 与 `/api/calendar` 中的 `snapshot.entries` 是已提交的去重后总请求数，包含保留历史和导入。`refreshedAt` 是最近一次用量提交时间。`historyEntries` 是不含导入标志的本机历史记录数，最近一次采集失败或有警告时，其中部分记录暂不可清理。`scans` 只列出启动时允许的客户端，每项包含 `client`、`attemptedAt`、`lastSuccessAt`、`status`（`ok`、`partial` 或 `failed`）与本次观察到的 `entries` 数量。仅导入或刚迁移、尚未刷新时可为空数组。

`GET /api/calendar` 只接受可选的 `timezone`，省略时使用服务端时区。响应含 `daily`、`scopeRange`、`timezone`、`view.today`、`view.availableClients`、`snapshot`、`version`、`warnings` 和导出页脚所需的 `pricing.updates`、`pricing.unpricedModels`。它遵守启动时的 Agent 和日期限制，`scopeRange` 为该范围内的完整活动边界，`daily` 仅列截至所选时区今天有记录的日期，字段与同范围 `/api/data` 的 `daily` 一致。无记录时返回空数组和两个均为 `null` 的活动边界。

`GET /api/data` 保留命令行报告的字段，额外提供：

- 基础 Web 聚合：`heatmap`、`trend`、`trend7`、`trend90`、`trendByAgent`、`hourly`、`today`、`last7Days`、`last30Days`、`thisMonth`、`activeDays`、`streaks`、`peakDay`、`topSessions`、`longestSession`、`activityRange`、`timezone`。
- 快照/选择：`snapshot`、`view`、`scopeRange`、`selection`。`selection` 的趋势/热力图最多呈现最后 366 天，`totals` 与 `comparison` 仍用完整请求范围。
- 本机价格：`priceDatabase` 给出引导、自动更新、价格/历史版本数与离线状态；目录来源仅为 litellm，provider 标明原厂计价渠道。
- 费用说明：`costCoverage` 按 `reported`、`user`、`litellm`、`unknown` 分来源统计请求和金额，并给出未定价与使用缓存价格回退的请求数。
- 相邻周期：`comparison` 用等日历天数的前一段作为基准，给出贡献和覆盖情况；没有起始日期时默认比较截至选定终点/今天的七天。前段越过启动范围时返回不可比较状态。

本期、上期的费用覆盖统计使用同一份价格快照；无基准、范围不完整等情况由比较结果显式表达，不能靠空数组推断。

价格目录独立由 `GET /api/prices` 返回，不并入报告载荷。`records` 保持 USD/token 的四项基础单价、缓存回退
布尔值与 contextTiers 元数据，附加来源隔离的 `id`、本机 `observedAt` 和 `revisions`；LiteLLM 给出时还有 `maxInputTokens` / `maxTokens`（正安全整数，未知时省略，不参与价格签名、不产生新修订）。
`models` 每行（按模型合并）增加 `usedAs`：日志中解析到该模型的原始模型名，排序后的数组，未使用时为 `[]`。
`updates` 保留每个来源的获取/检查时间及状态，`status` 给出本地建库状态。传单个 `key=<id>` 时改为返回
`history`（从新到旧的 observedAt / record）；页面仅在展示时转换为美元/百万 token。这些字段不改变 CLI JSON。

`topSessions` 和 `longestSession` 中的 `durationMs` 是原始跨度，`activeMs` 将请求间空闲间隔封顶为五分钟；最长会话按 `activeMs` 排名。新增 Web 字段应维持 CLI JSON 的既有字段。
