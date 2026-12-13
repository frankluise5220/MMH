# MMH MCP 接入指南

MMH 内置 MCP（Model Context Protocol）服务端。AI 助手（Claude Desktop、Claude Code、Cursor、CodeBuddy 等）通过它访问你的账簿：查询账户、分类、流水、持仓、存单和收支统计，以及记账和删账。

所有余额、合计、持仓盈亏由 MMH 服务端计算后返回，助手不自行重算，口径与 Web 界面一致。账本数据留在你自己的设备或 NAS 上，助手只是远程调用。

本指南的工具清单以 **0.1.97** 为准。MCP 端点从 0.1.71 起提供，但股票 / 基金交易、净资产看板、修改流水这些工具需要 0.1.97。

## 前置条件

- MMH 0.1.71 或更高版本，更早版本没有 MCP 端点；要使用本文列出的全部工具，请升到 0.1.97。
- 一把 Access Key，在「设置 → MCP 接入说明」页顶部的 Access Key 列表创建。
  - 「只读（仅查询）」：只能查询，建议作为默认选择。
  - 「读写（查询 + 记账）」：额外允许记账和删账。
  - 完整 Key 只在创建弹窗里显示一次，关闭后无法再查看，请当场复制保存。

## 连接方式

MMH 的 MCP 端点是 `POST /api/v1/mcp`（Streamable HTTP，无状态，每次请求独立鉴权）。鉴权用请求头 `Authorization: Bearer <Access Key>`，也接受 `X-Api-Key`。

### 支持远程 HTTP 的客户端

在客户端的 MCP 设置里添加：

```json
{
  "mcpServers": {
    "mmh": {
      "type": "http",
      "url": "http://<MMH 地址>/api/v1/mcp",
      "headers": { "Authorization": "Bearer <Access Key>" }
    }
  }
}
```

`<MMH 地址>` 填你的 MMH 访问地址，例如 `192.168.5.199:7777`。

> **飞牛（fnOS）安装版**：浏览器可以从飞牛统一网关 `/app/mmh` 进入，但 MCP / API 客户端没法完成飞牛网关的访问码认证。0.1.95 起本地兼容端口默认只绑定 `127.0.0.1`，客户端会连不上；到应用中心的 MMH 设置页把「监听方式」设为「所有网卡（0.0.0.0）」后，用 `http://飞牛IP:<服务端口>/api/v1/mcp` 连接。详见 `deploy/fnos/README.md`。

### 只支持本机子进程的客户端

部分客户端（Claude Desktop、CodeBuddy）只启动 `type: "stdio"` 的本地子进程。用仓库自带的桥接脚本 `scripts/mmh-mcp-stdio.cjs` 转发，无需改动 MMH：

```json
{
  "mcpServers": {
    "mmh": {
      "type": "stdio",
      "command": "node",
      "args": ["<仓库路径>/scripts/mmh-mcp-stdio.cjs"],
      "env": {
        "MMH_MCP_URL": "http://<MMH 地址>/api/v1/mcp",
        "MMH_MCP_KEY": "<Access Key>"
      }
    }
  }
}
```

Key 走环境变量，不经过对话记录。

## 工具清单

| 工具 | 权限 | 用途 |
| --- | --- | --- |
| `mmh_list_accounts` | 只读 | 列出账簿全部账户及余额 |
| `mmh_list_categories` | 只读 | 列出三级分类树 |
| `mmh_list_transactions` | 只读 | 按账户分页读取流水 |
| `mmh_get_investment_shell` | 只读 | 单个投资账户的持仓、明细、市值 / 成本 / 收益 |
| `mmh_list_deposit_lots` | 只读 | 列出存款存单 |
| `mmh_list_bond_lots` | 只读 | 列出债券存单 |
| `mmh_query_investment_flow` | 只读 | 按日期区间汇总买入 / 卖出金额 |
| `mmh_get_monthly_summary` | 只读 | 年度收支统计 |
| `mmh_get_net_worth` | 只读 | 净资产、投资市值、本月收支与信用卡占用 |
| `mmh_list_stock_holdings` | 只读 | 单个股票账户的持仓、成本与浮盈 |
| `mmh_create_transaction` | 读写 | 记一笔支出 / 收入 / 转账 |
| `mmh_record_stock_trade` | 读写 | 记一笔股票买入 / 卖出 / 分红 / 送转 |
| `mmh_delete_stock_trade` | 读写 | 删除一笔股票交易 |
| `mmh_record_fund_trade` | 读写 | 记一笔基金 / 货币基金申购、赎回或分红 |
| `mmh_update_transaction` | 读写 | 改一笔支出 / 收入的备注、分类、标签 |
| `mmh_delete_transaction` | 读写 | 删除一笔流水 |

只读 Key 的 `tools/list` 看不到写工具，写调用还会在服务端再次被拦下。

### 账户怎么选

投资类工具（股票持仓、股票交易、基金申赎）都支持 `accountId` 或 `accountName`，资金账户支持 `cashAccountId` 或 `cashAccountName`。规则由服务端固定，不靠助手自觉：

- 给 id：必须是该类型账户，否则返回 `ACCOUNT_NOT_FOUND`；
- 给名称：必须唯一命中；同名多个返回 `AMBIGUOUS_ACCOUNT` 并列出候选，助手应当追问；
- 都不给：只有一个候选时自动使用；两个及以上返回 `ACCOUNT_REQUIRED`，**绝不默认第一个**。

成功返回里带 `resolvedAccount` / `resolvedAccounts`，写明最终记到了哪个账户。

## 各工具说明

### mmh_list_accounts

列出账簿全部账户及余额，不做类型过滤，覆盖现金、储蓄卡、信用卡、电子钱包、存款、投资（基金 / 理财 / 债券 / 股票 / 贵金属 / 固定资产）、往来款、贷款和保险账户。

余额口径由服务端按账户类型计算：纯投资账户返回市值，保险账户返回展示余额，信用卡返回当前账单周期余额，其余返回维护余额。可选参数 `kind`、`investProductType` 按类型过滤。

### mmh_list_categories

列出分类树。分类分三级：一级是交易类型（expense / income / transfer / advance / investment），二级是该类型下的顶级分类（如餐饮、住房、固定资产），三级是子分类。固定资产是支出下的二级分类，不属于住房。可选参数 `type` 按交易类型过滤。

### mmh_list_transactions

按账户分页读取流水，行含 id、date、postedAt、type、amount、accountName、toAccountName、categoryName、note；金额带符号，支出为负、收入为正。`dateFrom` / `dateTo` 按明细页的时间轴窗口过滤（两端都含，各自可省略），`totalCount` 与分页也跟着窗口走，所以「这个月到现在」一次调用即可：`dateFrom` 填当月第一天、不填 `dateTo`。合计类问题仍优先用 `mmh_get_monthly_summary` 或 `mmh_query_investment_flow`，不要逐页加总。参数：`accountId`、`dateFrom`、`dateTo`、`page`、`pageSize`（最大 100）、`locateDate`（定位到某日期附近的页）。

### mmh_get_investment_shell

单个投资账户的一站式视图：持仓、已清仓持仓、全部明细行、市值 / 成本 / 历史收益合计。覆盖基金、理财、贵金属与固定资产账户；债券用 `mmh_list_bond_lots`，存款用 `mmh_list_deposit_lots`。

明细行的 date 是申请日，fundConfirmDate 是 T+N 确认日，两者可能跨月。参数：`accountId`（必填）、`fundCode`、`entryScope`、`showCleared`。

### mmh_list_deposit_lots 与 mmh_list_bond_lots

按张列存单：一笔买入行即一张存单，同一产品可以有多张存单，每张各自计息、付息。存单带期限、利率、到期日、付息计划和剩余本金。参数 `accountIds` 按账户过滤；存款侧另有 `includeClosed`（已结清存单默认不返回）。

### mmh_query_investment_flow

按日期区间汇总买入 / 卖出金额，服务端固定口径，调用方不要用明细重算：

- 默认按申请日（`dateBasis=apply`）归集，可选确认日（`confirm`）。月底申购 T+N 确认会跨月，两种口径结果可能不同。
- 分红再投（dividend_reinvest）不计入买入：只增加份额，没有现金流出。
- 申购失败退款从买入总额中扣除。
- 定投产生的申购计入买入，同时在 `regularInvestAmount` 中单列。
- 买入金额取申购金额（含手续费），不是份额 × 净值，也不是赎回到账金额。
- 只覆盖基金与货币基金；理财、债券、贵金属、固定资产各有独立业务表，暂不支持。

参数：`from`、`to`（必填，YYYY-MM-DD，`to` 含当天）、`subtype`（buy / sell / all）、`productType`（fund / money / all）、`dateBasis`、`groupBy`（none / fund / account）。

### mmh_get_monthly_summary

按年度返回收支统计：全年收支合计、逐月收支与结余、分类 / 标签 / 机构分布，与 Web「统计」页面完全同口径。「这个月花了多少」「哪类支出最多」优先用它。参数：`year`（省略为当前年）、`accountIds`、`tagIds`。

### mmh_get_net_worth

整个账簿的看板总览，与 Web 首页同口径：净资产、日常账户合计、投资市值 / 成本 / 浮盈、固定资产、保险资产、本月收支、信用卡已用与额度、资产分布、前几大持仓。

- 所有合计都已换算成账簿本位币；缺汇率的币种不计入合计，单列在 `missingFxCurrencies`，不会按 1:1 混算。
- 账户级明细不在这里重复，用 `mmh_list_accounts`。

### mmh_list_stock_holdings

单个股票账户的持仓：数量、成本、市价、市值、浮盈，以及账户合计。参数：`accountId` 或 `accountName`、`includeZero`（连已清仓的零持仓一起返回，分红 / 红利税录入需要）、`tradeDate`（按指定日期取当时持仓）。多个股票账户且未指定时返回 `ACCOUNT_REQUIRED`，不会猜一个。

### mmh_create_transaction

记一笔支出 / 收入 / 转账。服务端解析分类、维护账户余额与投资持仓、写入账单周期。

- `amount` 传绝对值，符号由 `type` 决定，传负数也会取绝对值。
- 账户和分类按 ID 或精确名称指定；分类必须已存在，不会隐式创建，重名会被拒绝。
- 转账需给出转出与转入账户，且不能相同。
- `date` 省略用今天，`postedAt` 省略与 `date` 相同。
- 贷款、存款、基金资金、股票资金、基金、理财账户不能作为普通转账对手方，这类操作请用 MMH 里对应的专用记账窗口。

返回新建流水的 id。

### mmh_record_stock_trade

在一个股票账户里记一笔交易。服务端写资金侧流水、更新持仓、按账户费率规则算费用。

- 账户用 `accountId` 或 `accountName`；两个及以上股票账户且都没给时返回 `ACCOUNT_REQUIRED`，会列出候选等用户选择。
- `action`：`buy` / `sell`（数量 + 价格必填）、`dividend`（`grossAmount` 为税前分红，`netAmount` 为实际到账）、`bonus_share` / `split_share` / `merge_share`（只给数量）、`fee_adjustment` / `tax_adjustment` / `tax_refund`（只给金额）。
- `securityId` 或 `stockCode` 指定证券；没有证券档案时按代码 / 名称 / 市场自动创建，市场可从代码推断。
- `cashAccountId` 是资金账户，省略则用该券商账户的默认资金账户；也可以用 `cashAccountName` 指定，同名多个同样会返回 `AMBIGUOUS_ACCOUNT`。
- 各项费用可省略（按规则算）也可显式给。
- 传 `externalLinkId` 可幂等：同一 id 重复提交返回已存在的行并带 `duplicate=true`，适合券商流水导入去重。
- 返回带 `resolvedAccount` / `resolvedCashAccount` 与行上的 `stockAccountName` / `cashAccountName`，助手应把账户名复述给用户。

### mmh_delete_stock_trade

按交易 id（也接受其资金流水 id）删除一笔股票交易；服务端同步删除资金行、重算持仓，并保留可撤销快照。删除前先回读确认。

### mmh_record_fund_trade

记一笔基金 / 货币基金申赎或分红，写资金流水并重算持仓；给了 `fundCode` 时按确认库自动推导 T+N 确认日与到账日。

- `action`：`buy` / `sell`（赎回）/ `dividend_cash` / `dividend_reinvest` / `switch_in` / `switch_out` / `buy_failed`。
- 基金账户用 `accountId` 或 `accountName`；多个基金账户且未指定时返回 `ACCOUNT_REQUIRED`，不默认第一个。
- 买入：`cashAccountId` 是付款账户，`amount` 是含手续费的申购金额；买、卖与现金分红都必须能定位资金账户（`cashAccountId` 或 `cashAccountName`），否则资金侧不会落账。
- 赎回：`units` 是赎回份额，`amount` 是赎回总额，`arrivalAmount` 是实际到账；`sell` 在服务端落为 `redeem`。
- 红利再投没有现金流动，给了 `units` 时 `amount` 可以为 0。
- 只覆盖基金与货币基金；理财、存款、债券、贵金属各有业务表，不在此工具范围。

### mmh_update_transaction

改一笔**支出 / 收入**的备注、分类、标签。参数：`id`（必填）、`note`、`categoryId` / `categoryName`、`tagIds`。没传的字段保持原值。

金额、日期、类型、账户**故意不开放**：改它们可能让这笔流水脱离报销单、业务关联或基金 / 存单凭条，而编辑接口会静默地断开，不提示。这类修改请在 Web 界面做，那里会列出影响范围并让你确认。已对账锁定的流水也不能改，先解锁。

### mmh_delete_transaction

按 ID 删除一笔流水。服务端负责撤销快照、回滚账户余额与投资持仓。删除前先回读确认目标流水，避免误删。

## 口径与限制

- 合计、余额、持仓盈亏一律以服务端返回为准，不要用明细行自行加总。
- 记账用三级分类名（如「外出就餐」）。「餐饮」是二级父分类，直接传入会失败，先调 `mmh_list_categories` 确认真实名称。
- 日期统一用 YYYY-MM-DD；金额不做跨币种换算（净资产与资产分布除外，它们已按本位币换算）。
- 在浏览器里直接调用 `/api/v1/transactions/detail` 等 GET 端点会被 CORS 预检拦下（这些端点未导出 OPTIONS）；经 `/api/v1/mcp` 调用不受影响，桌面 MCP 客户端也不受限制。

## 常见鉴权失败

| 现象 | 原因 |
| --- | --- |
| `{"ok":false,"code":"UNAUTHORIZED","error":"未登录"}` | 没带 `Bearer ` 前缀。只认 `Bearer <key>` 与 `X-Api-Key`，裸 token 会被当成未登录 |
| `{"ok":false,"code":"INVALID_API_KEY","error":"API Key 无效"}` | Key 与库中任何一条都不匹配。多数情况是复制了列表里的掩码（完整 Key 只在新增弹窗出现一次），或末尾多了空格、换行 |

## 交给 AI 助手的提示词

把下面整段复制给你的助手（harness），它会按 MMH 的口径使用这些工具：

```text
你是我的家庭账簿助手，通过 MMH（MoneyMoneyHome）的 MCP 服务端访问我的本地账本。数据不出我的设备；只使用下列 MCP 工具，不要编造账本里没有的数据。

查账：
- 账户和余额用 mmh_list_accounts。余额一律以服务端返回为准，禁止用流水自行加总。
- 分类用 mmh_list_categories。分类分三级，记账时必须用已存在的三级分类名（如「外出就餐」）；「餐饮」是二级父分类，不能直接使用。
- 按账户翻流水用 mmh_list_transactions。可以用 dateFrom / dateTo 限定显示区间，不要为了「这个月」逐页扫描全表。
- 「这个月花了多少」「哪类支出最多」优先用 mmh_get_monthly_summary（年度收支统计，与 Web 统计页同口径）。
- 「现在总共有多少钱」「投资赚了多少」用 mmh_get_net_worth（净资产看板，合计已按本位币换算）。
- 「这个月买了多少基金」「今年赎回了多少」「定投投了多少」用 mmh_query_investment_flow。口径：默认按申请日归集（可选确认日）；分红再投不计入买入；申购失败退款从买入中扣除；定投申购计入买入并在 regularInvestAmount 单列；目前只覆盖基金与货币基金。
- 单个投资账户的持仓、明细、市值 / 成本 / 历史收益用 mmh_get_investment_shell；股票持仓用 mmh_list_stock_holdings；债券用 mmh_list_bond_lots，存款用 mmh_list_deposit_lots（按张管理，一张一行）。

记账与删账：
- 记一笔支出 / 收入 / 转账用 mmh_create_transaction。金额传绝对值，符号由 type 决定；账户和分类按 ID 或精确名称指定；贷款、存款、基金资金、股票资金、基金、理财账户不能作为普通转账对手方。
- 股票买卖、分红、送转用 mmh_record_stock_trade（买卖必须给数量和价格；分红给金额；送转给数量）；删除股票交易用 mmh_delete_stock_trade，删除前先回读确认。
- 基金 / 货币基金申购、赎回、分红用 mmh_record_fund_trade；赎回时 action 传 sell。理财、存款、债券、贵金属不在这个工具范围内。
- 改备注 / 分类 / 标签用 mmh_update_transaction，没传的字段保持原值。金额、日期、类型、账户不开放：改它们会牵涉报销与业务关联，请在 Web 界面改。
- 删除流水用 mmh_delete_transaction。删除前必须先回读确认目标流水。

纪律：
1. 合计、余额、持仓盈亏一律以服务端返回为准，不要用明细重算。
2. 写操作（记账、删账）执行前，先向我复述要点并等我确认。
3. 名称匹配不到或重名时，先调对应的 list 工具确认真实名称，不要猜 ID。
4. 日期统一用 YYYY-MM-DD；金额不做跨币种换算。
5. 工具报错时如实转告错误信息，不要编造参数重试。
```
