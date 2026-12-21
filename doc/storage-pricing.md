# 存储、导入与定价

首次建库、第一方 LiteLLM 筛选、更新、历史和提供商绑定见[本机价格库](local-pricing.md)。

## 已提交快照

网页报告的**刷新**和 `toksight refresh` 会将本次采集结果合并进 `usage.sqlite`。清理 Agent 的日志不会删除已保存的用量。若要主动清理仅来自本机、已经不在日志里的历史，先用 [`toksight prune-history` 预览](cli.md#保存与清理历史)，再加 `--confirm` 确认。

### v2 表结构

| 表 | 职责 |
| --- | --- |
| `usage_events` | 一条请求一行。客户端、时间、模型、五类 token、费用与自报标志分别存列；`extra_json` 保存可选提供商信息、缓存时长、xAI 账单摘要、Codex 累计计数和差分起点等 |
| `usage_sessions` | 相同客户端、会话 ID、目录和标题只存一份。允许同一会话有不同的历史元数据；没有会话信息时不建空会话 |
| `usage_sources` | 以 `event_id` 关联请求。`local_state` 是本机当前记录 `current`、保留历史 `history` 或空；`import_kind` 是备份 `backup`、统一用量 `xai` 或空。两种来源可以同时存在 |
| `import_prices` | 相同的导入回退价只存一份 JSON，由 `usage_sources.price_id` 引用。回退价只供关联的请求使用 |
| `collection_runs` | 每个客户端最近一次采集的时间、状态、有效记录数、警告与上次成功时间。手动导入的 xAI 不参与扫描 |
| `snapshot_meta` | 版本、最近一次用量提交时间、去重后总请求数、警告和本机价格回退 |
| `model_prices`、`price_history`、`price_updates`、`price_preferences`、`web_setup` | 价格目录、历史、更新状态、来源偏好和网页初始化设置 |

### 写入与查询

1. `collectAll` 全量读取本机日志。刷新时只把本次实际观察到的记录交给数据库，不把导入记录或历史冒充本机日志。
2. `src/usageevents.js` 在 `BEGIN IMMEDIATE` 后按[请求身份](#导出与合并规则)与最新提交合并。成功采集（`ok`）的客户端才将未再出现的当前记录标为历史。部分成功（`partial`）仍可保存有效记录；失败（`failed`）或有警告时保留原状态，暂停该客户端的历史清理。日志重新出现时恢复为当前记录。请求、来源、价格和采集状态一同提交，写入错误整体回滚。
3. Web 启动预载已提交快照，没有快照才自动采集。`GET /api/data` 和 `GET /api/calendar` 使用内存快照，SQLite `data_version` 变化时重新加载。并发刷新共享同一任务。
4. 普通 CLI 报告只读合并日志和已保存记录。v2 按客户端和日期使用 `(client, timestamp)`、`(timestamp)` 索引缩小历史查询范围；补查无时间记录以保留日期警告，按来源 ID 匹配时间被修正的请求。Codex 差分可能依赖查询起点之前的记录，起始计数也可能只保存在结束日期之后的差分里。按相关线程补查这些记录，合并后再筛选。`env` 读取所有客户端的完整记录。

清理命令在写事务中重新计算匹配范围。只有 `local_state = 'history'`、`import_kind IS NULL` 且最近一次采集成功的请求能被删除。删除请求时外键级联删除对应来源，同时清理不再引用的会话信息，更新总数和提交时间。`reset-prices` 只清除[价格、价格历史和回退值](local-pricing.md#重置价格库)，保留用量。

### 从 v1 升级

普通查询和命令行 `export-db` 不会升级数据库，旧库可以先导出 v1 文件。命令行 `import-db` 会先校验输入，再打开目标库。第一次以可写方式打开 v1 时，`src/dbupgrade.js` 先用 `VACUUM INTO` 在数据库旁生成 `backups/before-v2-<随机标识>.sqlite`，包含 WAL 中已提交的内容，并核对完整性。文件含用量和会话元数据，请妥善保管。

迁移在单个事务中合并旧表 `entries` 与 `usage_imports`，逐条核对请求字段、身份、来源、自报标志和回退价，再替换旧表并设置 `PRAGMA user_version = 2`。旧快照无法证明一条重叠记录的本机日志是否仍在，因此先保留导入标志，由下一次成功采集确认本机状态。已停用的 Cursor 记录单独保留，不参与统计。备份失败、备份期间旧数据发生变化或校验失败均不会提交迁移。成功后尝试压缩主库，迁移前的文件另行保留。

新版可导入 v1、v2 备份。不要让新旧版本同时写同一数据库。若要回到旧版，停止相关服务，在单独的配置目录中使用迁移前副本；旧版不能读取 v2 后新增的记录。`TOKSIGHT_CONFIG_DIR` 可以指定独立目录。

## 数据库备份

在网页报告的**设置**页选择**导出数据库**或**导入数据库**。要把最新会话也备份下来，先在报告页点击**刷新**。也可以在命令行操作：

```sh
toksight refresh                   # 读取最新会话
toksight export-db backup.sqlite   # 导出到新文件，不覆盖已有文件
```

将备份文件复制到目标电脑后，在文件所在目录运行：

```sh
toksight import-db backup.sqlite
```

备份包含所有日期、所有客户端的用量，不受当前报告筛选条件限制。导入会保留本地记录，相同记录只计一次。备份中可能包含会话标题和项目目录，请妥善保管。也可以[手动备份到私有 GitHub 仓库](github-backup.md)。

### 导出与合并规则

CLI export-db / import-db 对应 Web GET /api/export/db / POST /api/import/db。
导出用 VACUUM INTO 生成含已提交 WAL 数据的独立 SQLite。导入上限 256 MB；先验证文件头、schema、版本、
完整性、行字段与身份，再原子合并；错误文件不改变目标库。

`src/usageidentity.js` 优先匹配按客户端和会话限定的原生消息或步骤 ID 摘要，允许同一请求的流式更新修正原记录。没有稳定 ID 时，沿用 v1 的客户端、会话、时间、模型和五类 token 数的 SHA-256 摘要与出现序号，费用、标题和目录不参与身份。相同请求的多次出现分别保留，重叠备份不重复累计。没有原生 ID 的旧记录若连时间、模型或 token 数也变了，无法可靠判断是否为同一次请求。

恢复时不沿用备份中的采集状态。即使本机已有相同请求，导入后也会保留其导入标志，清理历史时跳过该请求。已有自报费用优先；备份中的自报费用可替代估价。对于同一条 Claude 流式消息，纯导入记录保留 token 总量最大的快照；已有本机记录时，恢复不会覆盖本机的更正。备份中的价格目录可补齐目的库缺失的价格，不覆盖目的库偏好。单条记录携带的回退价不影响同名模型的其他请求。

Codex、Gemini 和 ZCode 的副本匹配规则见[多次刷新之间的匹配](collectors.md#多次刷新之间的匹配)。先导入 Gemini 副本，再导入原会话时，以原会话的身份和元数据替换副本，其他独立会话不会再次匹配同一副本。

Codex 的可选 `codexCounters` 只用于存储和备份。`total` 保存已知的累计输入、缓存读取、输出和推理计数，只有单次用量且无法确认累计值时为 `null`。`from` 是计算差值时最后扣除的记录时间。如果其中包含单次用量，`anchor` 另存推算前的实际累计值与时间，避免把更晚的推算值误认为更大的实测值。读取备份时校验这些字段，报告不暴露内部计数。旧记录无此信息时，无法只凭标准用量恢复原始累计计数。

一条导入的累计差值可能对应多次请求。分批补齐时，每次从差值中分离出的请求都保留导入标志，清理历史时跳过。若较早的明细还没出现，在已知的累计记录上用 `backupStart` 记下导入区间的起点时间和四项计数，供后续明细计算差值和核对来源。起点本身不计费，区间外用量相同的请求也不继承导入标志。导入结果仍按备份中的记录数统计。

若先后保存的单次用量和累计差值曾因先后不明而分别计入，后续日志或备份可以确认它们是同一次请求。除了核对线程、时间、累计值和单次计数，还要检查计算差值时是否已经扣除了这条明细。已扣除时，即使用量相同也不能据此合并。确认重复后，在同一事务中合并来源和可信费用；若后续差值也多扣了这次用量，按四项计数核对后更正。推算的差值存在负数、缓存读取超过输入或推理超过输出时，不能据此缩小已保存的用量。写入失败则整体回滚。

若推算后续差值时还扣除了一条与前序差值同毫秒、同用量的明细，`deducted` 会保留这条明细的匹配摘要。即使两者之间的其他历史后来已被清理，也能在确认重复后只撤销这一笔扣减。未发生过这笔扣减时，不会因为两个请求数值相同就恢复已清理的用量。

[xAI 统一用量](collectors.md#xai-统一用量-csv)使用 `xai:<billingItemHash>` 作为身份，不加出现序号。同一个标识只保留首次导入的用量；不同标识即使模型、时间和 token 完全相同也分别计数。确认导入时在同一写事务内重新查重并写入 `usage_events` 与 `usage_sources`，备份恢复时校验摘要与身份。

价格按原始目录名称（忽略大小写和首尾空白）区分，不按去日期的 modelId 合并，避免不同快照版本丢价。
上下文档位保存在目录和逐模型回退中，CLI、Web、重开数据库及离线导入共用逐请求选档。
当前读取和备份合并只接受受支持客户端、用户覆盖及符合第一方规则的 LiteLLM 价格。
旧数据库中已移除客户端的原始存储保留，但不参与报告；旧备份相应记录跳过。

## 价格目录与费用归属

参考费用不一定等于实际账单，尤其是使用订阅套餐时。toksight 优先采用客户端上报的可信金额；未上报时，先查[自定义单价](local-pricing.md#自定义单价)，再查 LiteLLM 收录的模型厂商 API 单价。没有可靠单价的请求仍计入 token 总量，费用为 `null`，不计入金额汇总。

### 价格匹配规则

- src/firstparty.js 同时校验提供商和模型归属，防止旧缓存、历史或备份恢复转售价格。来源统一为 litellm，provider 表示原厂渠道。
- src/pricecatalog.js 将原始计价键与展示 modelId 分离。同来源先精确原名，再尝试提供商前缀/唯一后缀和日期别名；不剥离 ft: 等计费前缀。同模型、同提供商的日期别名仅在完整费率一致时合并。
- Kimi Code 的 kimi-code/k3、kimi-code/k3-256k 使用 moonshot/kimi-k3 参考别名，保留原始用量 ID。精确端点和用户覆盖优先，不使用第三方 K3 报价；滚动端点不推断历史底层模型。
- Antigravity CLI 的 Gemini 模型在同一来源内先查完整 ID，再尝试去除末尾的 `-low`、`-medium`、`-high` 或 `-xhigh`。基础模型使用用户覆盖或 Google 第一方价，用量记录保留完整 ID。
- xAI 统一用量按当前价格库估算，不采用 `Pricing Contracted`（包括非零金额），也不按账单日期锁定历史价。仅对 `xai` 客户端，`grok-bot-default` 参考 Anthropic 的 `claude-opus-5-5` 单价；Grok Build 缺少模型时参考 xAI 的 `grok-build-latest`。Grok、Gemini 和 Claude 的完整模型名无匹配时，再去掉上述推理强度后缀匹配对应厂商的基础模型。用户覆盖优先，长上下文仍逐请求选档。没有单价时保留 token 并标记未定价。
- 四类 USD/token 费率为 input、output、cacheRead、cacheWrite。缓存价缺失退回输入价，costCoverage 披露受影响请求。缓存读取不计入新鲜输入，缓存写入不进入命中率分母。
- src/contextpricing.js 解析标准 `*_above_N_tokens` / `*_above_Nk_tokens` 字段及 `tiered_pricing` 连续范围表，以单次 input + cacheRead + cacheWrite 选择最高阈值；输出和会话累计量不参与。xAI 阈值包含边界。档位缺少输出/缓存价沿用已公布基础价；基础缓存价也缺失时使用档位输入价。不推断缓存时长、Priority、Flex、Batch 条件。
- model_prices.metadata_json 保存 contextTiers 与 maxInputTokens / maxTokens 等可选元数据，encodePriceMetadata / decodePriceRecord 统一编码和校验。上下文上限只作展示，priceSignature 不包含它们，因此只改上限不会产生价格历史修订。备份验证非负费率、阈值和回退标志；旧库无元数据时使用基础价。
- usedPriceIds 返回价格 id 到日志原始模型名集合的映射，pricegroups 据此为 GET /api/prices 的合并模型行生成 usedAs。
- 同一原始 ID 跨多个实际费率时，pricing.modelRates 标记 variableRates、source 为 null 并省略单一单价。每条请求仍按其适用历史版本和档位算费。costCoverage 区分 reported、user、litellm 和 unknown。

完成引导且开启自动更新后，Web 按小时、启动及报告读取检查 LiteLLM 是否到期；手动更新强制检查。
--offline 禁止网络请求，允许使用有效缓存、历史和用户覆盖。价格更新不扫描 Agent 文件。
