# Agent 采集器

## 客户端与数据目录

运行 `toksight env` 查看实际扫描的路径和读取到的记录数。若会话保存在其他位置，请将对应的环境变量设为新的基目录，不要填单个文件的路径。`~` 表示用户主目录。各客户端具体读取哪些文件，见[用量来源与计数规则](#各来源的计数口径)。

| 客户端 | `--client` 参数 | 默认基目录 | 指定目录的环境变量 |
| --- | --- | --- | --- |
| Claude Code | `claude` | `~/.claude` | `CLAUDE_CONFIG_DIR` |
| Codex CLI | `codex` | `~/.codex` | `CODEX_HOME` |
| Gemini CLI | `gemini` | `~` | `GEMINI_CLI_HOME` |
| Antigravity CLI | `antigravity` 或 `agy` | `~/.gemini/antigravity-cli` | `ANTIGRAVITY_CLI_DIR` |
| Kimi Code | `kimi` | `~/.kimi-code` | `KIMI_CODE_HOME` |
| OpenCode | `opencode` | `~/.local/share/opencode` | `OPENCODE_PATH` |
| ZCode | `zcode` | `~/.zcode` | `ZCODE_HOME` |
| xAI 系列产品 | `xai`、`x-ai` 或 `grok` | [在网页中导入 CSV](web-report.md#导入-xai-用量)，不扫描目录 | — |

Gemini CLI 从基目录下的 `.gemini/tmp/` 读取记录，macOS 还会检查 `.cache/.gemini/tmp/`。OpenCode 未设置 `OPENCODE_PATH` 时优先使用 `$XDG_DATA_HOME/opencode`，未设置 `XDG_DATA_HOME` 时才使用表中的默认目录。

从 v1.4.1 起，运行 `npx toksight --client gemini,agy` 即可查看 Gemini CLI 和 Antigravity CLI 的用量。其他筛选方式见[命令行使用指南](cli.md#筛选工具和日期)。

## 接入合同

每个 `src/clients/<id>.js` 导出 `id`、`label`、`sourceRoots({ env, home })`、`collect({ env, home, roots })`，最后一个返回 `{ entries, warnings }`。注册到 `src/clients/index.js` 的 `clients` 和 `clientAliases`；增加 `test/fixtures/<id>/`、`test/clients.test.js` 用例，并更新两个 README 的支持列表。记录字段与费用归属见[数据契约](data-contract.md)。

解析器通过参数获取 `env` 和 `home`，不要在解析过程中直接取 `process.env`。`collectAll` 把同一注入传给根路径、解析器和定价配置，测试可用 `ZCODE_HOME`、`CLAUDE_CONFIG_DIR`、`CODEX_HOME`、`OPENCODE_PATH`、`KIMI_CODE_HOME` 指向 fixture。

## 各来源的计数口径

| 客户端 | 主要来源 | 避免重复/错算的规则 |
| --- | --- | --- |
| Claude Code | `~/.claude/projects/**/*.jsonl` | 同一 message ID 可能有递增的 streaming 用量快照；按 token 总数保留最大一条 |
| Codex | `~/.codex/sessions/` 和 `~/.codex/archived_sessions/` 下的 `.jsonl`、`.jsonl.zst` | 优先用 `last_token_usage`，否则对累计 `total_token_usage` 做差；`cached_input_tokens` 从总输入中扣出 |
| Kimi Code | `~/.kimi-code/sessions/**/agents/*/wire.jsonl` | 每条 `usage.record` 都是真实请求，`turn` 与 `session` scope 都计入；`state.json` 给会话元数据 |
| Gemini CLI | `~/.gemini/tmp/<项目>/chats/session-*.json{,l}` 及子会话 JSONL | 只读带 tokens 的 Gemini 回复，按会话和消息 ID 合并重复写入与历史快照。新鲜输入为 input − cached + tool，输出为 output + thoughts，thoughts 同时作为推理子集 |
| Antigravity CLI | `~/.gemini/antigravity-cli/brain/<会话>/.system_generated/logs/` | transcript、transcript_full 和 chunks 副本按会话 ID 和 step_index 去重。input_tokens 已是新鲜输入，cache_read_tokens 单列；从 created_at 取时间，按步骤保留模型。conversations 中仅有 .db 时给出覆盖提示 |
| OpenCode | `<base>/opencode.db`：新版 `session_message`（`type = 'assistant'`，联结 `session_v2`），旧版 `message`（联结 `session`） | 新、旧消息表在同一只读事务中采集；同一 ID 优先计入新表的有效用量，遇到空用量或坏行时可采用旧表记录；DB 存在且可读时只用 DB；缺失或打不开才退到 `storage/message/*.json`，绝不合算两处。DB 中 `cost: 0` 是占位，只有非零自报费用可信；旧 JSON 的数值费用照录 |
| ZCode | `~/.zcode/cli/db/db.sqlite` 的 `model_usage`，联结 `session` | DB 优先，缺失或打不开才退到 `cli/rollout/*.jsonl`；两种来源的 `input_tokens` 都包含 cache read，需扣掉后作为新鲜输入 |

OpenCode 的消息表查询失败时报告警告，并继续采集同一数据库中其他可读的消息表。两种表均缺失时报告警告。ZCode 无法查询数据库用量表时也会报告警告。两者仅在数据库缺失或无法打开时读取旧文件。

Codex 流式解压归档。归档损坏时丢弃该文件的全部用量，并在警告中给出路径。标准 rollout 文件名中的线程 UUID 决定会话归属，旧式文件名依次回退到首个有效的 `session_meta.id` 和去掉格式后缀的文件名。模型随 `turn_context` 更新。同一线程的多个分段按事件时间合并，跨文件用时间戳和两份用量快照匹配重叠事件，每个事件保留单个文件中的最大出现次数。

Gemini CLI 在 macOS 同时扫描普通目录和 Seatbelt 的 `~/.cache/.gemini/tmp`。两处共享会话和消息去重。对于带 `--session-file` 导入标记的会话，按消息 ID、原始时间、模型及原始 token 分类匹配复制的历史请求，优先归属原会话。首次采集时只剩副本则选最早的导入，导入时间相同则按会话 ID 排序。导入时间之后的请求计入当前会话。

### 多次刷新之间的匹配

`identifyUsage` 把 Claude、Gemini、OpenCode 的消息 ID 或 Antigravity 的步骤序号与客户端、会话一起计算摘要。只有来源相同的请求才按该 ID 更新。Gemini 仅在一侧有明确导入标记时跨会话匹配，优先保留原会话。

Codex 按线程、时间和原始用量快照匹配归档分段，即使快照只有 `last_token_usage` 也能匹配。两个不同的累计快照即使同一毫秒的单次用量相同，也分别保留。归档缺少会话头或模型上下文时，沿用已匹配请求的提供商、目录和模型；原始明细替换先前的累计差值时也遵循这条规则。

仅有 `total_token_usage` 的请求按相邻累计值做差，期间已单独计入的 `last_token_usage` 不重复相加。同一毫秒内优先按累计计数区分先后。合并时结合已保存的同线程快照；补齐中间段会缩短后续请求的差分区间，移走或清理中间段不会再扩大区间。首条累计值找不到已知前序记录时只作基准，不算一次请求。若轮换后的日志只剩重复的累计值，仍用它们识别已有差值，避免将仍在日志中的请求当作可清理历史。普通 CLI 和刷新都在合并后统计；日期筛选不会丢掉计算差值所需的记录。

如果补齐后累计值没有增长，就不再把这个快照单独计为一次请求。例如，累计值从 10 增至 30，又出现一条单次用量 30，末尾累计值 60 只是重复确认。即使中间的 20 在另一个分段或备份里，也只统计原来的三次请求，保留各自的时间和模型。单次用量与紧随其后的累计快照在同一毫秒且四项计数完全吻合时，把已确认的累计值记在这次请求上，供后续轮换和恢复时判断顺序。

两个分段以同一个累计值结束，差值也可能对应不同的请求。合并时分别核对两边的起点和已计入的明细，只扣除能由明细解释的部分。更早的用量如果还没有对应的请求，就留在原来的差值中，等后续日志补齐。

若两个分段的记录只有单次用量，且线程、时间和单次快照完全相同，就没有足够信息判断它们是两次独立请求还是同一条记录的副本。此时与单次扫描的分段去重一致，保留可观察到的最大出现次数。

ZCode 数据库有推理 token 明细，rollout 没有。两种来源之间按会话、时间、模型和四类计费用量匹配，优先保留数据库的推理明细、目录和标题，补充日志中的提供商。先匹配完全相同的记录，再逐条匹配另一来源的副本，保留重复次数。同一来源内部和其他客户端仍按完整用量区分。

这些摘要不写入标准记录或 CLI JSON。v1 旧行缺少来源 ID，首次重新采集时按原有用量字段和出现次数匹配，无法仅凭旧数据追溯已经改变了内容的历史。详见[历史保留与合并](storage-pricing.md#已提交快照)。

## xAI 统一用量 CSV

`src/clients/xai.js` 只处理用户主动选择的 UTF-8 文件，按列名解析，支持 BOM、引号转义、字段内换行和列重排。只要求以下列：

| 列 | 处理方式 |
| --- | --- |
| `Billing Item ID` | 以 SHA-256 摘要去重，不用作会话 ID |
| `Event Time` | 读取带时区的 ISO 时间，保留毫秒时间戳，由报告按所选时区分组 |
| `Product` | 接受 `cursor`、`grok-chat`、`grok-bot`、`grok-build`，仅用于选择范围和缺失模型处理，统一归入 `xai` |
| `Charge Category` | 只计 `usage`；`Usage Type` 的 included、credits 和 on_demand 都计入 |
| `Usage` | 解析单元格中的 JSON，接受非负整数和十进制整数字符串 |
| `Model` | 保留模型名。Grok Build 空值采用 `grok-build-latest` 作为参考模型，其他空值记为 `unknown` |

`Prompt text tokens` 为新鲜输入，`Cached prompt text tokens` 为缓存读取，`Cache write text tokens` 为缓存写入，`Completion text tokens` 为输出。同样支持小写连字符形式，例如 `cached-prompt-text-tokens`。缺失类别为 0，不从新鲜输入再扣缓存读取。仅含 `Usage guidelines violation` 或四类均为 0 的行不计请求。

文件头、UTF-8 编码或 CSV 引号结构错误时拒绝整个文件；行内 JSON、时间、用量数值或账单标识无效时跳过该行并计数。不保存邮箱、账号或原始 CSV。导出没有会话标识，不生成会话。费用按[参考单价规则](storage-pricing.md#价格匹配规则)计算。

## 容错与过滤

可选提供商信息和 Claude 1h 缓存写入子集见[本机价格库](local-pricing.md#提供商映射)。
这些元数据不参与去重身份，也不改变五类 token 数的原有含义。

坏文件或坏行不影响其他有效请求，缺少用量或全零的记录跳过。已提供的用量对象和计数在差分或去重前校验，避免坏的流式快照覆盖有效记录。`collectAll` 用 `Promise.allSettled` 隔离各客户端异常。采集器通过可选的 `onInvalid` 回调报告跳过的坏行，按客户端汇总数量，不把原始内容写入警告。JSONL 截断、OpenCode 消息解析失败或其他读取错误会使相应客户端本轮采集不完整，暂停历史清理。根目录不存在时 `walkFiles` 静默，其他读取失败（如 `EACCES`、`ENOTDIR`）报警；存在但不可读或不可解析的 Kimi `state.json` 也报警。

时间戳统一为毫秒 epoch 或 `null`，非法 `Date.parse` 结果不可保留为 `NaN`。`--since` / `--until` 排除无可用时间戳的记录时要在 `warnings` 说明；警告在 CLI stderr 与 JSON `warnings` 中可见。Windows 路径也要用 fixture 验证，`pathExists` 用 `stat` 检查文件和目录，检查采集源时只对 `ENOENT` 保持静默。
