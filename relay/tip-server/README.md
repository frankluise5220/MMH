# MMH 赞赏对账服务（tip-server）

MMH 赞赏页原本只有静态收款码：用户付完钱自己填邮箱，作者再对着支付宝账单人工核对。这个服务把其中「对账」这一步自动化，思路参考了 [PerPay](https://github.com/Mashiro0619/PerPay) 的「唯一金额 + 账务明细匹配」：

1. 赞赏页点「生成应付金额」，服务在档位价上加一个 0.01–0.99 的随机尾数（如 ¥19.93），并保证同时有效期内不会有第二笔相同金额（数据库上有部分唯一索引兜底）。
2. 用户按这个精确金额付款。
3. 作者把支付宝导出的交易明细 CSV 上传到本服务，服务按「金额 + 时间窗 + 备注邮箱」把流水和意图配对，命中即标记已确认；MMH 赞赏页轮询状态，几秒后显示「已确认到账」。
4. 金额相同且有多个候选、金额对不上但备注能证明归属的，进后台人工处理，不会瞎猜。

第二条渠道是**爱发电**：爱发电支持个人创作者，订单有 webhook 推送与查询 API，因此不需要导出任何账单。赞赏页生成一笔爱发电专属链接（把意图 id 放进 `custom_order_id`），用户付款后 webhook 直接把订单转成一条流水并确认意图，漏推时后台可一键回查补偿。

零依赖，只需要 Node 与一个 SQLite 文件。

## 前置条件：为什么还需要导出流水

支付宝个人收款码没有可调用的流水接口。真正的定时查账需要**已上线**的支付宝开放平台应用，并且单独开通「账务明细查询」（`alipay.data.bill.accountlog.query`）权限——这个权限按签约主体（企业/商户）资质开，**个人账号通常拿不到**，也不需要为此去办营业执照：个人对账走导出即可。

个人可用的两种导出方式（都不需要营业执照）：

- 手机：支付宝 → 我的 → 账单 → 右上角「…」→ **开具交易流水证明** → 用途选 **「用于个人对账」** → 选时间范围（最长一年）→ 填邮箱。收到的邮件是**加密压缩包**，解压密码在「申请记录」里，解开后是 GBK 编码的 CSV。
- 网页：`https://www.alipay.com` → 交易记录 → 筛选时间段 → 导出，直接得到 CSV。

拿到 CSV 后在后台首页选文件（或直接粘贴内容）导入即可：服务会自动识别 GBK、跳过支出/关闭/失败的行，并按支付宝交易号去重，重复导入不会产生重复流水。

> 每天/每周导一次的成本是「点几下 + 传一个文件」，比逐条人工核对省事；要完全免手动，得等有企业主体能开通账务明细查询。

## 部署

### Docker Compose（推荐）

把本目录（`relay/tip-server`）拷到服务器，例如 `/opt/mmh-tip`，然后：

```yaml
# /opt/mmh-tip/docker-compose.yml
services:
  tip-server:
    build: .
    image: mmh-tip-server:0.1
    container_name: mmh-tip-server
    restart: unless-stopped
    env_file: .env
    environment:
      TIP_HOST: 0.0.0.0
      TIP_PORT: "6191"
      TIP_DB_PATH: /data/tips.db
    ports:
      - "127.0.0.1:6191:6191"
    volumes:
      - ./data:/data
```

```bash
cd /opt/mmh-tip
printf 'TIP_ADMIN_TOKEN=%s\nTIP_PUBLIC_BASE_URL=https://tips.example.com\n' "$(openssl rand -hex 32)" > .env
chmod 600 .env
docker compose up -d
```

`data/tips.db` 是唯一状态（意图、流水、事件），升级只要覆盖源码后 `docker compose up -d --build`。
注意 `.env` 与 `data/` 都不要进版本库。

### systemd（裸机，Node ≥ 22.5）

```ini
# /etc/systemd/system/mmh-tip-server.service
[Unit]
Description=MMH tip server
After=network.target

[Service]
WorkingDirectory=/opt/mmh-tips
Environment=TIP_HOST=127.0.0.1
Environment=TIP_PORT=6191
Environment=TIP_DB_PATH=/var/lib/mmh-tips/tips.db
Environment=TIP_ADMIN_TOKEN=换成随机长串
ExecStart=/usr/bin/node src/server.mjs
Restart=always

[Install]
WantedBy=multi-user.target
```

Node 22.5–23.3 的 `node:sqlite` 还需要加 `--experimental-sqlite`；Node 24 起不需要。

对外只暴露后台需要的域名（建议 `tips.example.com`），用 Nginx/Caddy 加 HTTPS 反代到 `127.0.0.1:6191`。**只反代 `/api/*` 与 `/admin`，并给 `/admin` 加一层访问限制**，因为后台 token 是唯一凭据。

### 作者这台 VPS 的实际接法（2026-11-29 部署）

`https://mmh-tip.floatingice.win` → `107.175.62.109`（`ssh fnvps`）。

1. 源码在 `/opt/mmh-tip`，`docker compose up -d`，容器只发布到 `127.0.0.1:6191`，状态库 `/opt/mmh-tip/data/tips.db`，后台 token 在 `/opt/mmh-tip/.env`（同时留了一份 `/opt/mmh-tip/.admin-token` 备用）。
2. 这台机器的 `:443` 由 `/usr/local/bin/mmh-synology-sni-proxy.py`（`mmh-synology-sni-proxy.service`）独占，按 ClientHello 的 SNI 分流并前置 PROXY protocol v1 头。新增域名必须**同时**改两处：
   - 脚本里的 `ROUTES`：`"mmh-tip.floatingice.win": ("127.0.0.1", 9448)`，改完 `systemctl restart mmh-synology-sni-proxy`；
   - `/etc/nginx/conf.d/mmh-tip.floatingice.win.conf`：`listen 127.0.0.1:9448 ssl proxy_protocol;` + `set_real_ip_from 127.0.0.1; real_ip_header proxy_protocol;`，反代 `http://127.0.0.1:6191`，`nginx -t && systemctl reload nginx`。
     两边只有后端是 nginx 才能发 PROXY 头；给 xray 发了会直接握手失败。
3. 证书用 acme.sh（Cloudflare DNS 验证）签，安装到 `/etc/nginx/certs/mmh-tip.floatingice.win/`：

   ```bash
   /root/.acme.sh/acme.sh --install-cert -d mmh-tip.floatingice.win --ecc \
     --key-file /etc/nginx/certs/mmh-tip.floatingice.win/mmh-tip.floatingice.win.key \
     --fullchain-file /etc/nginx/certs/mmh-tip.floatingice.win/fullchain.cer \
     --reloadcmd "systemctl reload nginx"
   ```

   `acme.sh` 会自动续期。DNS 上除了 A 记录还专门加了一条 `AAAA → 100::`：泛解析的 AAAA 指向家里那台，VPS 又没有公网 IPv6，不屏蔽会连到错误的后端。
4. 自检：`curl https://mmh-tip.floatingice.win/api/channels` 应返回 `{"alipay":{"enabled":true},"afdian":{"enabled":false}}`；`/admin` 无 token 必须 401。

## 爱发电渠道（可选）

爱发电走的是创作者的**自选金额赞助**（`/order/create?user_id=<user_id>`）：`custom_price` 只在这个「自选金额」方案上生效，按**每月单价**计价，所以链接里必须把 `month=1` 钉死，否则总价会乘上月数。付款是一次性的（页面写明「赞助到期后不会自动续费」），不是自动续费订阅。

1. 爱发电开发者页（`https://afdian.com/dashboard/dev`）创建 API token，记下 user_id。
2. 设置 → 赞助方案 → 打开「自选金额赞助」（置底/置顶都行，隐藏则不收款），保存。
3. Webhook 地址填 `https://tips.example.com/api/webhooks/afdian`（账号未完成创作者认证时平台不允许保存）。
4. 服务端填 `AFDIAN_USER_ID`，重启后 `curl https://tips.example.com/api/channels` 应看到 `afdian.enabled = true`。

行为说明：

- 生成的链接形如 `https://afdian.com/order/create?user_id=<user_id>&custom_price=19.90&month=1&custom_order_id=<意图 id>`，付款完成后爱发电把 `custom_order_id` 原样带回来，因此同时有多笔同价赞赏也能精确绑定。
- 固定档位和自定义金额都走同一个链接，实付即请求金额，不再有「固定档位只能按方案价」的限制。
- 支持者自己改金额/改月数时实付 ≠ 意图金额，仍会确认，流水记录真实金额，并在 `tip_events` 留一条 `afdian_amount_mismatch` 供后台核查。
- 只有 `status = 2`（已支付）的订单会入账；未支付、已退款的推送直接忽略，避免产生假流水。
- 游客绕过专属链接、直接搜创作者付款时退回「按金额匹配」：恰好一笔同价爱发电意图才确认，多笔则进「待人工」。
- 2025-07 起平台推送带 RSA-SHA256 签名，本地验签通过即入账；老版本无签名的推送会用订单查询 API 回查一次再入账，回查不到就拒绝，不会凭空确认。Webhook 存不上时（例如还没过认证），用后台「同步爱发电订单」或 `POST /api/admin/afdian/sync` 主动拉单兜底。
- 爱发电订单以 `afdian:<out_trade_no>` 作为流水号，重复推送幂等；后台列表显示渠道与订单号尾号。
- 退款/撤销推送不自动回滚已确认的意图（只在 `tip_events` 记一条 `afdian_unpaid`），需要冲正时人工处理。

## MMH 侧配置

在 MMH 的环境变量里加：

```
MMH_TIP_SERVER_URL=https://tips.example.com
```

作者这台生产实例填的是 `https://mmh-tip.floatingice.win`。这是服务端变量，浏览器永远看不到它；改完要重启 MMH 容器/进程才生效。

### 认出打赏者身份（数据链路）

赞赏页 UI 保持不变（固定金额收款码 + 付款后登记邮箱）。`MMH_TIP_SERVER_URL` 只驱动后台数据链路，与页面外观无关：

1. **透传身份**：用户登记打赏时，`POST /api/v1/sponsor/tips` 在服务端用 `getCurrentUser()` 拿到登录用户 id，调用 tip-server `POST /api/intents` 时带上 `mmhUserId`（浏览器无法伪造），本地 `SponsorTipIntent` 存下返回的 `tipIntentId`。
2. **认出身份**：作者导入支付宝流水后，tip-server 对带 `mmhUserId` 的意图**按备注邮箱匹配**（用户付款时被要求把登记邮箱写进支付宝备注），不依赖金额尾数，也不受 30 分钟意图有效期限制——作者隔几天再导账单也能对上。后台意图列表新增「MMH用户」列，可直接看到是哪位用户打赏。同一固定金额有多笔时靠备注邮箱区分，邮箱重复或缺失的进「待人工」。
3. **回写状态**：MMH 的系统任务（`runDueSystemTasks`）每隔一轮查询这些意图，把已确认的按 `tipIntentId` 回写到本地 `SponsorTipIntent.status = 'confirmed'` 与 `confirmedAt`。服务未配置或不可达时静默跳过，静态码 + 人工对账流程照常工作。

因此仍是**半自动**：支付宝个人号拿不到流水接口，导入 CSV 这一步要作者手动做；导入之后的用户识别与状态回写是自动的。爱发电渠道若配了，则通过 webhook 全自动确认。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `TIP_PORT` | `6191` | 监听端口 |
| `TIP_HOST` | `127.0.0.1` | 监听地址；容器里用 `0.0.0.0` |
| `TIP_DB_PATH` | `./data/tips.db` | SQLite 文件，备份它即可 |
| `TIP_ADMIN_TOKEN` | 无（必填） | 后台与导入接口的凭据，至少 16 字符 |
| `AFDIAN_USER_ID` | 无 | 爱发电创作者 user_id（开发者页可见）；填了它爱发电渠道才可用 |
| `AFDIAN_API_TOKEN` | 无 | 爱发电 API token；用于订单回查与后台同步 |
| `AFDIAN_API_BASE` | `https://afdian.com` | 接口域名，测试时可指向桩服务 |
| `AFDIAN_WEBHOOK_PUBLIC_KEY` | 平台公钥 | 爱发电更换签名公钥时覆盖 |
| `AFDIAN_ALLOW_UNSIGNED_WEBHOOK` | 关 | 仅本地调试：`1` 时接受无签名推送 |

只要配置了 `AFDIAN_USER_ID`，`GET /api/channels` 就会把爱发电标记为可用；MMH 赞赏页据此显示渠道切换。金币档位不需要在服务端登记，金额直接写进下单链接。

## 后台

`https://tips.example.com/admin?token=<TIP_ADMIN_TOKEN>`

- 上传支付宝交易明细 CSV → 自动匹配并显示「自动确认 n 笔 / 待人工 n 笔」。
- 列表里可手动「确认到账」「驳回」；待人工流水可「关联到意图」。
- 点「重新对账」可重跑匹配（例如导入顺序乱了、或想再试一次）。
- 点「同步爱发电订单」会拉取最近几页订单，把漏推的已支付订单补成流水并确认。

## 匹配规则

- 只认「收/支 = 收入」且状态为成功/已收款的流水；支出、关闭、退款行跳过。
- 金额必须精确等于应付金额（分），且只与 `channel = alipay` 的意图比对；爱发电意图不参与金额分配。
- 付款时间需落在「意图创建前 5 分钟 ~ 失效后 30 分钟」之间；过期意图在这段时间内仍可被匹配。
- 备注里出现意图 ID 前 8 位或付费人邮箱时，优先匹配该意图。
- 每笔流水只能消费一个意图；同一金额的第二笔流水不会重复确认。
- 金额在「意图有效期内 + 失效后 30 分钟」不会被再次分配，避免一笔付款同时像两笔赞赏。

## 接口

公开：

- `POST /api/intents` `{ amountCents | amount, tier?, channel?: "alipay"|"afdian", email?, note?, source? }` → `{ id, channel, payableCents, expiresAt, orderLink? }`
- `GET /api/intents/:id`
- `POST /api/intents/:id/claim` `{ email? }` 用户自报已付款（金额仍保持占用）
- `GET /api/channels` → `{ alipay: { enabled }, afdian: { enabled } }`
- `POST /api/webhooks/afdian` 爱发电订单推送（按平台约定返回 `{ ec: 200, em: "" }`）
- `GET /api/health`

后台（`x-admin-token` 或 `Authorization: Bearer`）：

- `POST /api/admin/ledger/import`（`text/csv` 或 JSON 数组）
- `POST /api/admin/reconcile`
- `POST /api/admin/afdian/sync?pages=3` 拉取最近订单补账
- `GET /api/admin/intents?status=&limit=`
- `GET /api/admin/entries?status=ambiguous|all`
- `POST /api/admin/intents/:id/confirm` `{ entryId? }` / `POST /api/admin/intents/:id/reject`

## 测试

```bash
cd relay/tip-server
npm test
```

## 以后接开放平台

流水源是独立的：只要把「拉支付宝账务明细」的结果转成 `{ externalId, amountCents, paidAt, memo }` 调 `importLedgerEntries`，匹配与状态机都不用改。需要先备好已上线应用、应用私钥/支付宝公钥和账务明细查询权限。
