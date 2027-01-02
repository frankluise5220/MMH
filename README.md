# MoneyMoneyHome（MMH）

<p align="center">
  <a href="#中文">中文</a>
  ·
  <a href="#english">English</a>
  ·
  <a href="#日本語">日本語</a>
</p>

> 本地优先的家庭记账与全资产管理工作台：程序和账本数据都保存在你自己的 NAS、家庭服务器或本机环境里，不经过第三方云端。

QQ 群：1107775195

## 中文

### 这是什么

MMH（MoneyMoneyHome）是一套面向家庭和个人的本地优先智能财务工作台。它把日常记账、信用卡账单、基金、股票、债券、存款、理财、房产、保险、贷款和往来款放进同一套账，让家庭的资产和负债有同一个长期稳定的视图。

它不是把家庭账本交给外部平台的 SaaS。它部署在自己的 NAS、家庭服务器或本机，敏感财务数据留在自己掌握的地方。

### 快速开始

按你的情况选一条最短路径：

| 如果你是… | 这样做 |
| --- | --- |
| 飞牛 NAS 用户 | 打开应用中心搜索 MMH，或者通过 `FN软仓` 或 `Fndepot` 仓库客户端搜索 MMH 安装，再或从 [Releases](https://github.com/frankluise5220/MMH/releases) 下载 `.fpk` |
| 群晖 NAS 用户 | 在套件中心里添加源 `https://synology.floatingice.win` 后查找 MMH，或者从 [Releases](https://github.com/frankluise5220/MMH/releases) 下载 `.spk`，在套件中心手动安装 |
| Windows 电脑用户 | 从 [Releases](https://github.com/frankluise5220/MMH/releases) 下载 Windows 桌面版安装包，双击安装即可使用，数据保存在本机 |
| 有 Docker 的用户 | 使用预构建镜像 `ghcr.io/frankluise5220/mmh` 部署，日常更新直接拉取新镜像 |

首次打开有使用向导引导初始化账簿。完整步骤见 [NAS / 飞牛 fnOS / 群晖 DSM 安装与更新](deploy/nas-install-manual.md)。

### 它能帮你解决什么

- **一张表看清全部资产和负债**：资金、信用卡、投资、房产、保险、贷款统一到一个视图，不用在多个 App 和表格之间来回看。
- **账单进来，账自动对好**：支付宝/微信 Excel、财智8、邮箱/PDF/截图 AI 识别，预览后批量导入；配合余额校准把记录与实际余额对齐。
- **周期的事不用反复记**：定投、还款、转账、缴费、存款取息、债券付息按计划自动入账；债券按存单计息，每期付息自动落账，到期提醒，可核销。
- **贷款变化随时重算**：LPR 调整、提前还款（月供不变缩短期限 / 期限不变减少月供）自动重算还款计划。
- **AI 助手聊天记账，也能远程管账**：对话式记账、查账、批量修改、恢复误删，账单文本或截图直接丢给它；另内置 MCP 服务端，Claude Desktop、Cursor 等助手可接入查账、记账（含股票 / 基金交易）和净资产看板。

### 真正花功夫的，是这些日常操作

基金、存款、贷款这些「条线」大家都有，MMH 更在意每天记账和对账时手是不是顺：

- **表格按你的习惯重排**：列宽直接拖、列序可调、点表头排序，表头有统一的列设置和下拉筛选；偏好存下来，下次打开还是你排好的样子，账户、分类、标签也能拖拽排序。
- **批量改账，误操作可撤销**：多选流水后批量改分类、换账户、加标签、删除；外部账单先预览、确认后批量入账，整批同样可撤销。
- **录入时少点几下**：「再记一笔」保留当前模式和常用默认值；可搜索下拉里能边选边新建账户、分类、标签；日期、金额、往来对象按历史智能补全。
- **改了哪里只刷哪里**：保存后只刷新受影响的记录和合计，不整页重绘；数字表紧凑、稳定、能扫。
- **一家人共用一本账**：账户所有人和家庭成员是同一批人，一边改名另一边同步；往来款能算清谁欠谁。

### 功能模块

| 模块 | 说明 |
| --- | --- |
| 概览 | 汇总资金、投资、固定资产、保险、负债等账户和关键指标。 |
| 日常记账 | 支出、收入、转账，以及代付、借入、借出、还款等往来款；多币种与汇率、二级收支分类、标签、机构、家庭成员、往来对象。 |
| 账户与信用卡 | 现金、借记卡、电子钱包、存款、信用卡和各类投资账户及其归属；信用卡账单周期、分期计划和还款记录。 |
| 基金 | 基金交易、净值缓存、持仓、份额、成本、收益和确认/到账规则，支持定投计划。 |
| 股票 | 股票账户、证券资金账户、买卖交易、分红、费用、收盘价和持仓盈亏。 |
| 债券与存款 | 城投债、国债与各类存款都以存单为单位管理：按存单计息，付息、取息自动落账，到期提醒；债券支持核销。 |
| 理财与贵金属 | 理财产品和贵金属持仓。 |
| 固定资产 | 房产等固定资产、装修投入、资产估值、抵押关联和关联流水。 |
| 保险 | 保险产品、保单、投保记录、缴费计划、现金价值和续保。 |
| 贷款 | 房贷等贷款，还款计划、LPR 利率调整、提前还款（月供不变缩短期限 / 期限不变减少月供）和还款重算。 |
| 往来款 | 代付、借入、借出、还款和与往来对象相关的余额结果。 |
| 费用报销 | 把代付记录归入报销批次和报销单，支持审核、到账冲销和报销单打印。 |
| 计划任务 | 定投、还款、转账、缴费、存款取息、债券付息等周期任务，自动入账。 |
| 报表与统计 | 收支统计、资产报表和余额校准对账，口径与账本明细一致。 |
| AI 识别与助手 | 邮箱/文本/PDF/截图识别账单并批量导入；对话记账、查账、批量修改、恢复误删；内置 MCP 服务端供外部 AI 助手接入查账、记账与股票 / 基金交易。 |
| 数据安全与多语言 | 流水附件、误操作撤销与删除恢复、手动/自动备份；界面支持中文、English、日本語。 |

### 用 AI 助手管账（MCP）

MMH 内置 MCP（Model Context Protocol）服务端，端点从 0.1.71 起提供，下列工具清单以 0.1.97 为准（股票 / 基金交易、净资产看板、修改流水需要 0.1.97）。Claude Desktop、Claude Code、Cursor、CodeBuddy 等助手接入后，可以直接问「这个月花了多少」「定投投了多少」「现在总共有多少钱」「股票持仓赚了多少」，或者说「记一笔 32 元的午饭支出」「记一笔股票买入」，由助手调用 MMH 完成。余额、合计、持仓盈亏由服务端计算，与 Web 界面同口径，助手不自行重算。

| 工具 | 用途 |
| --- | --- |
| `mmh_list_accounts` | 账户及余额（投资账户为市值，信用卡为当前账单周期） |
| `mmh_list_categories` | 三级分类树 |
| `mmh_list_transactions` | 按账户分页读流水，可用 `dateFrom` / `dateTo` 限定显示区间 |
| `mmh_get_investment_shell` | 单个投资账户的持仓、明细、市值 / 成本 / 收益 |
| `mmh_list_deposit_lots` | 存款存单 |
| `mmh_list_bond_lots` | 债券存单 |
| `mmh_query_investment_flow` | 按日期区间汇总买入 / 卖出金额，定投单列 |
| `mmh_get_monthly_summary` | 年度收支统计，与「统计」页面同口径 |
| `mmh_get_net_worth` | 净资产看板：净资产、投资市值 / 浮盈、固定资产、本月收支、信用卡占用 |
| `mmh_list_stock_holdings` | 单个股票账户的持仓、成本、市价与浮盈 |
| `mmh_create_transaction` | 记一笔支出 / 收入 / 转账 |
| `mmh_record_stock_trade` | 记一笔股票买入 / 卖出 / 分红 / 送转 |
| `mmh_delete_stock_trade` | 删除一笔股票交易 |
| `mmh_record_fund_trade` | 记一笔基金 / 货币基金申购、赎回或分红 |
| `mmh_update_transaction` | 改一笔支出 / 收入的备注、分类、标签 |
| `mmh_delete_transaction` | 删除一笔流水 |

接入只需两步：在「设置 → MCP 接入说明」页顶部的 Access Key 列表创建一把 Key（默认选只读，需要助手记账时选读写，完整 Key 只显示一次），再把客户端指向 `<MMH 地址>/api/v1/mcp`；只支持本机子进程的客户端用仓库自带的 `scripts/mmh-mcp-stdio.cjs` 桥接。该页可直接复制接入配置、查看工具清单与提示词；账户按 id 或唯一名称定位，重名会返回候选让助手追问。参数、口径与提示词详见 [MCP 接入指南](MCP.md)。

### 部署与更新

| 运行方式 | 说明 |
| --- | --- |
| 飞牛 fnOS 原生 | 原生 `.fpk` 应用包，不依赖 Docker 和 PostgreSQL，数据保存在飞牛应用数据目录。 |
| 群晖 DSM 原生 | 原生 `.spk` 套件包，数据保存在群晖套件数据目录。 |
| Docker | 预构建镜像，适合 NAS / 家庭服务器；日常更新直接拉取新镜像，不在 NAS 上反复构建。 |
| Windows 桌面端 | 桌面应用内置本地 SQLite，打开即用，无需额外服务。 |

完整的安装、更新、备份与升级说明见 [NAS / 飞牛 fnOS / 群晖 DSM 安装与更新](deploy/nas-install-manual.md)。最新版本和安装包见 [GitHub Releases](https://github.com/frankluise5220/MMH/releases)。

### 常见问题

| 问题 | 回答 |
| --- | --- |
| 数据会上传到云端吗？ | 不会。账本数据保存在你自己的环境里；只有获取基金净值、股票行情等公开数据，以及你主动配置的邮箱导入、AI 服务才需要联网。 |
| 需要什么硬件？ | 飞牛/群晖原生包不依赖 Docker 和 PostgreSQL，低内存 NAS 也能运行；Docker 版需要能跑 Docker 的 NAS 或服务器。 |
| 不会命令行能用吗？ | 可以。飞牛/群晖装应用包、Windows 装桌面版都不需要命令行。 |
| 支持手机使用吗？ | 支持。手机浏览器可直接访问 Web 版，另有 Android App。 |
| 数据丢了怎么办？ | 支持手动/自动备份，可导出备份文件；误删的记录可以撤销，或从回收站恢复。 |
| 有多种安装方式，选哪个？ | 飞牛用户优先装 `.fpk`，群晖用户装 `.spk`，Windows 用户装桌面版，已有 Docker 环境的用镜像部署。 |
| AI 助手能直接管账吗？ | 可以。MMH 内置 MCP 服务端，接入后助手可查账、记账，口径与 Web 一致；见 [MCP 接入指南](MCP.md)。 |

### 技术栈（给开发者）

- Web 端：Next.js + React + TypeScript + Prisma；Docker 版使用 PostgreSQL，飞牛/群晖/桌面版使用 SQLite。
- 客户端：响应式 Web、Windows 桌面端（Electron）、Android App；开放 API（`/api/v1`）和 MCP 端点（`/api/v1/mcp`）供多端、第三方与 AI 助手接入。
- 界面语言：中文、English、日本語，多端共享同一套业务口径。

### 安全模型

MMH 面向自托管环境，远程访问时需要注意明确的安全边界：

- 推荐通过 HTTPS 反向代理访问。
- 可用 `MMH_ALLOWED_HOSTS` 限定允许访问的域名或 IP。
- 登录会话 Cookie 使用 `HttpOnly`、`SameSite=Lax`，生产环境默认 `Secure`。
- 系统初始化、删除账簿等敏感操作会验证当前登录用户自己的密码。
- 数据库端口应只暴露给应用容器或本机网络；业务 API 会从当前会话解析账簿、用户和角色上下文，避免跨账簿访问。

### 参与与反馈

- 问题与建议：[GitHub Issues](https://github.com/frankluise5220/MMH/issues)
- 版本与安装包：[GitHub Releases](https://github.com/frankluise5220/MMH/releases)
- 交流：QQ 群 1107775195

## English

### What it is

MMH (MoneyMoneyHome) is a local-first finance workspace for households and individuals. It keeps everyday bookkeeping, credit-card bills, funds, stocks, bonds, deposits, wealth products, property, insurance, loans and money owed between people in a single ledger, so a household's assets and liabilities share one long-term, stable view.

It is not a SaaS that hands your household ledger to an outside platform. You run it on your own NAS, home server or PC, and your financial data stays where you control it.

### Quick start

Pick the shortest path for your setup:

| If you are… | Do this |
| --- | --- |
| Feiniu (fnOS) NAS user | Search MMH in the App Center, or find MMH in the `FN软仓` / `Fndepot` client, or download the `.fpk` from [Releases](https://github.com/frankluise5220/MMH/releases) |
| Synology NAS user | Add `https://synology.floatingice.win` as a package source in Package Center and look up MMH, or download the `.spk` from [Releases](https://github.com/frankluise5220/MMH/releases) and install it manually |
| Windows user | Download the Windows desktop installer from [Releases](https://github.com/frankluise5220/MMH/releases) and run it; data stays on your PC |
| Docker user | Deploy the prebuilt image `ghcr.io/frankluise5220/mmh`; updating is just a new pull |

The first launch runs a setup wizard that initializes your book. Full steps: [NAS / 飞牛 fnOS / 群晖 DSM 安装与更新](deploy/nas-install-manual.md) (Chinese).

### What it solves

- **Every asset and liability in one table**: cash, credit cards, investments, property, insurance and loans in a single view, instead of switching between apps and spreadsheets.
- **Bills come in, the books get reconciled**: Alipay/WeChat Excel exports, 财智8 files, and AI recognition of email, PDF and screenshot bills; preview before a batch import, then reconcile against real balances with balance calibration.
- **Recurring items stop needing attention**: regular investing, loan repayments, transfers, bill payments, deposit interest and bond coupons post on schedule. Bonds accrue by certificate, each coupon posts automatically, with maturity reminders and write-off.
- **Loan changes recalculate instantly**: an LPR adjustment or an early repayment (keep the payment and shorten the term, or keep the term and lower the payment) recalculates the schedule.
- **An AI assistant that books entries and checks balances**: conversational entry, lookup, batch edits and undo; paste bill text or a screenshot. A built-in MCP server also lets Claude Desktop, Cursor and similar assistants read your books, record entries (including stock and fund trades) and show a net-worth board.

### The everyday operations we actually polished

Funds, deposits and loans are table stakes. What MMH cares about is how comfortable bookkeeping and reconciliation feel every day:

- **Tables that rearrange to your habits**: drag column widths, reorder columns, sort by header, with one shared column setting and header dropdown filters. Preferences persist, and accounts, categories and tags can be dragged into your order.
- **Batch edits with undo**: select many entries to re-categorize, move accounts, add tags or delete; external bills are previewed and confirmed before posting, and the whole batch can be undone.
- **Fewer taps while entering**: "record another" keeps the current mode and common defaults; searchable selects create accounts, categories and tags on the fly; dates, amounts and counterparties autocomplete from history.
- **Only what changed gets refreshed**: saving refreshes affected rows and totals instead of repainting the page; numeric tables stay compact, stable and scannable.
- **One book for the whole family**: account owners and household members are the same people, so a rename syncs everywhere, and balances owed between people stay settled.

### Modules

| Module | What it covers |
| --- | --- |
| Overview | Cash, investments, fixed assets, insurance and liabilities with key indicators. |
| Daily bookkeeping | Expenses, income, transfers, plus advances, borrowings, loans out and repayments; multi-currency and exchange rates, two-level categories, tags, institutions, members, counterparties. |
| Accounts & credit cards | Cash, debit cards, e-wallets, deposits, credit cards and every investment account with ownership; credit-card billing cycles, instalment plans and repayment records. |
| Funds | Fund trades, NAV cache, holdings, shares, cost, returns, confirmation/settlement rules, and regular investment plans. |
| Stocks | Stock accounts, brokerage cash accounts, trades, dividends, fees, closing prices and holding profit/loss. |
| Bonds & deposits | Municipal and treasury bonds and all deposit types are managed per certificate: interest by certificate, automatic coupon and interest postings, maturity reminders, bond write-off. |
| Wealth products & precious metals | Wealth-management products and precious-metal holdings. |
| Fixed assets | Property and other fixed assets, renovation spending, valuations, mortgage links and related entries. |
| Insurance | Insurance products, policies, applications, payment schedules, cash value and renewals. |
| Loans | Mortgages and other loans, repayment schedules, LPR adjustments, early repayment (keep payment / keep term) and recalculation. |
| Counterparties | Advances, borrowings, loans out, repayments and the resulting balances per counterparty. |
| Expense reimbursement | Group advances into reimbursement batches and claims, with review, settlement write-off and printable claims. |
| Scheduled tasks | Recurring regular investments, repayments, transfers, bill payments, deposit interest and bond coupons that post automatically. |
| Reports & statistics | Income/expense statistics, asset reports and balance calibration reconciliation, consistent with the ledger detail. |
| AI recognition & assistant | Bill recognition from email, text, PDF and screenshots with batch import; conversational entry, lookup, batch edits and undo; built-in MCP server for external assistants to read, write and trade. |
| Data safety & languages | Entry attachments, undo and delete recovery, manual/automatic backups; UI in Chinese, English and Japanese. |

### Managing your books with an AI assistant (MCP)

MMH ships an MCP (Model Context Protocol) server, available since 0.1.71; the tool list below matches 0.1.97 (stock/fund trades, the net-worth board and editing entries need 0.1.97). Once Claude Desktop, Claude Code, Cursor or CodeBuddy is connected, you can ask "how much did I spend this month", "how much went into regular investments", "how much do I have in total" or "record a 32 CNY lunch", and the assistant calls MMH. Balances, totals and holding profit/loss are computed on the server with the same rules as the web UI; assistants never recompute them.

Tools: `mmh_list_accounts`, `mmh_list_categories`, `mmh_list_transactions`, `mmh_get_investment_shell`, `mmh_list_deposit_lots`, `mmh_list_bond_lots`, `mmh_query_investment_flow`, `mmh_get_monthly_summary`, `mmh_get_net_worth`, `mmh_list_stock_holdings`, `mmh_create_transaction`, `mmh_record_stock_trade`, `mmh_delete_stock_trade`, `mmh_record_fund_trade`, `mmh_update_transaction`, `mmh_delete_transaction`.

Setup takes two steps: create a key in the Access Key list at the top of Settings → MCP 接入说明 (read-only by default, choose read-write if the assistant should record entries; the full key is shown once), then point the client at `<MMH address>/api/v1/mcp`. Clients that only support local subprocesses can bridge through the bundled `scripts/mmh-mcp-stdio.cjs`. Accounts are addressed by id or unique name, and a duplicate name returns candidates so the assistant can ask which one. Parameters and rules: [MCP 接入指南](MCP.md) (Chinese).

### Deployment and updates

| Form | Notes |
| --- | --- |
| Feiniu fnOS native | Native `.fpk` package, no Docker or PostgreSQL; data lives in the fnOS app data directory. |
| Synology DSM native | Native `.spk` package; data lives in the Synology package data directory. |
| Docker | Prebuilt image for NAS / home servers; update by pulling a new image instead of rebuilding on the NAS. |
| Windows desktop | Desktop app with a local SQLite database; open and use, no extra service. |

Install, update, backup and upgrade details: [NAS / 飞牛 fnOS / 群晖 DSM 安装与更新](deploy/nas-install-manual.md) (Chinese). Latest version and installers: [GitHub Releases](https://github.com/frankluise5220/MMH/releases).

### FAQ

| Question | Answer |
| --- | --- |
| Does data go to the cloud? | No. Ledger data stays in your own environment; the network is only used for public data such as fund NAVs and stock quotes, plus the email import and AI services you configure yourself. |
| What hardware do I need? | The native fnOS/DSM packages need neither Docker nor PostgreSQL, so a low-memory NAS works; the Docker build needs a NAS or server that can run Docker. |
| Can I use it without a command line? | Yes. The fnOS/DSM packages and the Windows desktop app need no terminal. |
| Can I use it on a phone? | Yes. Mobile browsers can open the web app directly, and there is an Android app. |
| What if I lose data? | Manual and automatic backups with exportable backup files; deleted entries can be undone or restored from the recycle bin. |
| Which install form should I pick? | `.fpk` on Feiniu, `.spk` on Synology, the desktop app on Windows, the image if you already run Docker. |
| Can an AI assistant manage the books? | Yes. The built-in MCP server lets an assistant read and record entries with the same rules as the web UI; see [MCP 接入指南](MCP.md). |

### Tech stack (for developers)

- Web: Next.js + React + TypeScript + Prisma; PostgreSQL in the Docker build, SQLite on fnOS, DSM and desktop.
- Clients: responsive web, Windows desktop (Electron), Android app; an open API (`/api/v1`) and an MCP endpoint (`/api/v1/mcp`) for clients, third parties and AI assistants.
- UI languages: Chinese, English, Japanese, sharing one set of business rules across clients.

### Security model

MMH targets self-hosted environments, so remote access has explicit boundaries:

- Put it behind an HTTPS reverse proxy.
- Restrict allowed hosts or IPs with `MMH_ALLOWED_HOSTS`.
- Session cookies use `HttpOnly` and `SameSite=Lax`, `Secure` by default in production.
- Sensitive actions such as initial setup and book deletion re-verify the signed-in user's own password.
- Keep the database port reachable only from the app container or local network; business APIs resolve the book, user and role from the current session to prevent cross-book access.

### Feedback

- Questions and issues: [GitHub Issues](https://github.com/frankluise5220/MMH/issues)
- Versions and installers: [GitHub Releases](https://github.com/frankluise5220/MMH/releases)
- Chat: QQ group 1107775195

## 日本語

### これは何か

MMH（MoneyMoneyHome）は、家庭と個人のためのローカルファーストな財務ワークベンチです。日々の記帳、クレジットカードの明細、投資信託、株式、債券、預金、理財商品、不動産、保険、ローン、貸し借りをひとつの帳簿にまとめ、家庭の資産と負債を長期にわたって安定した視点で見られるようにします。

家庭の帳簿を外部プラットフォームに預ける SaaS ではありません。自分の NAS、家庭サーバー、または PC 上で動作し、機微な財務データは自分の管理下に残ります。

### クイックスタート

環境に合わせて最短の経路を選んでください：

| あなたが… | 手順 |
| --- | --- |
| 飛牛（fnOS）NAS ユーザー | アプリセンターで MMH を検索、または `FN软仓`／`Fndepot` クライアントから MMH を探してインストール、もしくは [Releases](https://github.com/frankluise5220/MMH/releases) から `.fpk` をダウンロード |
| Synology NAS ユーザー | パッケージセンターの「パッケージソース」に `https://synology.floatingice.win` を追加して MMH を検索、または [Releases](https://github.com/frankluise5220/MMH/releases) から `.spk` をダウンロードして手動インストール |
| Windows ユーザー | [Releases](https://github.com/frankluise5220/MMH/releases) から Windows デスクトップ版をダウンロードしてインストール。データは PC 内に保存されます |
| Docker ユーザー | ビルド済みイメージ `ghcr.io/frankluise5220/mmh` でデプロイ。更新は新しいイメージを pull するだけ |

初回起動時にはセットアップウィザードが帳簿の初期化を案内します。詳しい手順は [NAS / 飞牛 fnOS / 群晖 DSM 安装与更新](deploy/nas-install-manual.md)（中国語）を参照してください。

### 解決できること

- **資産と負債を一枚の表で**：現金、クレジットカード、投資、不動産、保険、ローンをひとつのビューに集約し、複数のアプリや表計算を行き来する必要がありません。
- **明細が入れば帳簿が合う**：Alipay／WeChat の Excel、財智8、メール・PDF・スクリーンショットの AI 認識に対応。プレビュー後に一括取込し、残高キャリブレーションで実際の残高と合わせます。
- **定期的な項目を覚えなくてよい**：積立、返済、振替、支払い、預金利息、債券クーポンが予定どおり自動計上。債券は証書ごとに利息を計算し、クーポンは自動計上、満期通知と消込にも対応します。
- **ローンの変化を即再計算**：LPR の変更や繰上返済（返済額を維持して期間短縮／期間を維持して返済額減額）で返済計画を再計算します。
- **AI アシスタントで記帳と残高確認**：会話での記帳・照会・一括編集・誤削除の復元、明細テキストやスクリーンショットの取り込み。内蔵の MCP サーバーにより Claude Desktop や Cursor などのアシスタントが帳簿の照会、記帳（株式・投信の取引を含む）、純資産ボードの表示を行えます。

### 日々の操作でこそ手をかけた部分

投信・預金・ローンといった項目はどの製品にもあります。MMH が重視するのは、毎日の記帳と照合の手触りです：

- **表を自分の習慣に合わせて組み替え**：列幅のドラッグ、列順の変更、ヘッダーでの並べ替え、共通の列設定とヘッダーのドロップダウンフィルター。設定は保存され、口座・カテゴリ・タグもドラッグで並べ替えられます。
- **一括編集と元に戻す**：複数行を選んでカテゴリ変更、口座の移動、タグ追加、削除。外部明細はプレビューと確認のうえ一括計上し、その一括処理も取り消せます。
- **入力のタップ数を削減**：「もう一件記録」で現在のモードとよく使う初期値を保持。検索可能なセレクトから口座・カテゴリ・タグをその場で新規作成でき、日付・金額・取引先は履歴から補完されます。
- **変わったところだけ更新**：保存後は影響を受ける行と合計だけを更新し、ページ全体を描画し直しません。数値の表は簡潔で安定し、読み取りやすいままです。
- **家族でひとつの帳簿**：口座の所有者と家族メンバーは同じ人なので、名前の変更は両方に反映され、貸し借りの残高も明確になります。

### 機能モジュール

| モジュール | 内容 |
| --- | --- |
| 概要 | 現金、投資、固定資産、保険、負債などの口座と主要指標を集計。 |
| 日々の記帳 | 支出・収入・振替、立替・借入・貸出・返済などの貸し借り。多通貨と為替、二段階の収支カテゴリ、タグ、金融機関、家族メンバー、取引先。 |
| 口座とクレジットカード | 現金、デビットカード、電子ウォレット、預金、クレジットカードと各種投資口座の帰属。カードの請求サイクル、分割払い、返済記録。 |
| 投資信託 | 取引、基準価額キャッシュ、保有、口数、コスト、収益、約定／入金ルール、積立計画。 |
| 株式 | 株式口座、証券キャッシュ口座、売買、配当、手数料、終値、保有損益。 |
| 債券と預金 | 地方債・国債・各種預金を証書単位で管理。証書ごとの利息計算、利息の自動計上、満期通知、債券の消込。 |
| 理財商品と貴金属 | 理財商品と貴金属の保有。 |
| 固定資産 | 不動産などの固定資産、リフォーム費用、評価額、抵当との関連、関連する明細。 |
| 保険 | 保険商品、証券、申込記録、支払計画、解約返戻金、更新。 |
| ローン | 住宅ローンなどの返済計画、LPR の変更、繰上返済（返済額維持／期間維持）と再計算。 |
| 貸し借り | 立替、借入、貸出、返済と取引先ごとの残高。 |
| 経費精算 | 立替記録を精算バッチと精算書にまとめ、承認、入金消込、精算書の印刷。 |
| 定期タスク | 積立、返済、振替、支払い、預金利息、債券クーポンなどの定期処理を自動計上。 |
| レポートと統計 | 収支統計、資産レポート、残高キャリブレーションによる照合。帳簿明細と同じ基準。 |
| AI 認識とアシスタント | メール・テキスト・PDF・スクリーンショットからの明細認識と一括取込。会話での記帳・照会・一括編集・誤削除の復元。内蔵 MCP サーバーで外部アシスタントが照会・記帳・取引を実行。 |
| データ安全と多言語 | 明細の添付、誤操作の取り消しと削除復元、手動／自動バックアップ。UI は中国語・English・日本語。 |

### AI アシスタントで帳簿を管理する（MCP）

MMH は MCP（Model Context Protocol）サーバーを内蔵しています。エンドポイントは 0.1.71 から提供し、以下のツール一覧は 0.1.97 時点です（株式・投信の取引、純資産ボード、明細の編集には 0.1.97 が必要）。Claude Desktop、Claude Code、Cursor、CodeBuddy などを接続すると、「今月いくら使った」「積立にいくら入れた」「全部でいくらある」「株式の保有損益は」と尋ねたり、「32 元のランチを記録して」と頼んだりでき、アシスタントが MMH を呼び出します。残高・合計・保有損益はサーバーが計算し、Web UI と同じ基準です。アシスタント側で再計算しません。

ツール：`mmh_list_accounts`、`mmh_list_categories`、`mmh_list_transactions`、`mmh_get_investment_shell`、`mmh_list_deposit_lots`、`mmh_list_bond_lots`、`mmh_query_investment_flow`、`mmh_get_monthly_summary`、`mmh_get_net_worth`、`mmh_list_stock_holdings`、`mmh_create_transaction`、`mmh_record_stock_trade`、`mmh_delete_stock_trade`、`mmh_record_fund_trade`、`mmh_update_transaction`、`mmh_delete_transaction`。

接続は 2 ステップです。「設定 → MCP 接入说明」ページ上部の Access Key 一覧でキーを作成（既定は読み取り専用、記帳も任せる場合は読み書きを選択。完全なキーは一度だけ表示）、クライアントの接続先を `<MMH のアドレス>/api/v1/mcp` に設定します。ローカルのサブプロセスしか使えないクライアントは、同梱の `scripts/mmh-mcp-stdio.cjs` でブリッジできます。口座は id または一意な名前で指定し、同名が複数ある場合は候補を返してアシスタントが確認します。パラメータと基準は [MCP 接入指南](MCP.md)（中国語）を参照してください。

### デプロイと更新

| 形態 | 説明 |
| --- | --- |
| 飛牛 fnOS ネイティブ | ネイティブな `.fpk` パッケージ。Docker も PostgreSQL も不要で、データは飛牛のアプリデータディレクトリに保存されます。 |
| Synology DSM ネイティブ | ネイティブな `.spk` パッケージ。データは Synology のパッケージデータディレクトリに保存されます。 |
| Docker | ビルド済みイメージ。NAS／家庭サーバー向けで、更新は新しいイメージを pull するだけ。NAS 上でビルドし直す必要はありません。 |
| Windows デスクトップ | ローカルの SQLite を内蔵し、起動するだけですぐ使えます。追加サービス不要。 |

インストール、更新、バックアップ、アップグレードの詳細は [NAS / 飞牛 fnOS / 群晖 DSM 安装与更新](deploy/nas-install-manual.md)（中国語）。最新版とインストーラーは [GitHub Releases](https://github.com/frankluise5220/MMH/releases) にあります。

### よくある質問

| 質問 | 回答 |
| --- | --- |
| データはクラウドに送られますか？ | いいえ。帳簿データは自分の環境に保存されます。ネットワークを使うのは投信の基準価額や株価などの公開データの取得、および自分で設定したメール取込・AI サービスのみです。 |
| 必要なハードウェアは？ | 飛牛／Synology のネイティブパッケージは Docker も PostgreSQL も不要なので、メモリの少ない NAS でも動作します。Docker 版は Docker が動く NAS またはサーバーが必要です。 |
| コマンドラインが使えなくても大丈夫？ | はい。飛牛／Synology はパッケージを入れるだけ、Windows はデスクトップ版を入れるだけで、ターミナルは不要です。 |
| スマートフォンで使えますか？ | はい。モバイルブラウザから Web 版に直接アクセスでき、Android アプリもあります。 |
| データを失ったら？ | 手動／自動バックアップがあり、バックアップファイルを書き出せます。削除した記録は取り消すか、ごみ箱から復元できます。 |
| インストール方法はどれを選ぶ？ | 飛牛なら `.fpk`、Synology なら `.spk`、Windows ならデスクトップ版、Docker 環境があるならイメージでデプロイします。 |
| AI アシスタントに帳簿を任せられますか？ | はい。内蔵の MCP サーバーに接続すれば、Web と同じ基準で照会と記帳ができます。[MCP 接入指南](MCP.md) を参照してください。 |

### 技術スタック（開発者向け）

- Web：Next.js + React + TypeScript + Prisma。Docker 版は PostgreSQL、飛牛／Synology／デスクトップ版は SQLite。
- クライアント：レスポンシブ Web、Windows デスクトップ（Electron）、Android アプリ。オープン API（`/api/v1`）と MCP エンドポイント（`/api/v1/mcp`）をクライアント、第三者、AI アシスタントに開放。
- UI 言語：中国語、English、日本語。すべてのクライアントが同じ業務基準を共有します。

### セキュリティモデル

MMH はセルフホスト環境を前提としているため、リモートアクセスには明確な境界が必要です：

- HTTPS リバースプロキシ経由でのアクセスを推奨します。
- `MMH_ALLOWED_HOSTS` で許可するドメインや IP を限定できます。
- セッション Cookie は `HttpOnly`、`SameSite=Lax`、本番環境では既定で `Secure` です。
- 初期設定や帳簿の削除などの重要な操作では、ログイン中のユーザー自身のパスワードを再確認します。
- データベースのポートはアプリコンテナまたはローカルネットワークにのみ公開してください。業務 API は現在のセッションから帳簿・ユーザー・ロールを解決し、帳簿をまたぐアクセスを防ぎます。

### フィードバック

- 質問と提案：[GitHub Issues](https://github.com/frankluise5220/MMH/issues)
- バージョンとインストーラー：[GitHub Releases](https://github.com/frankluise5220/MMH/releases)
- 交流：QQ グループ 1107775195
