# MMH 飞牛 fnOS 应用包

这个目录用于准备同一个飞牛 fnOS 应用在不同 CPU 架构下的安装包，`appname` 固定为：

```text
mmh
```

现有 MMH 普通 NAS 安装与更新主线仍然是 Docker，继续参考 `deploy/nas-install-manual.md` 和 `deploy/nas/`。飞牛版只是额外的 `.fpk` 分发形式，不把普通 NAS 安装改成 SQLite。

飞牛专用 `.fpk` 使用 SQLite 原生运行方式：包内包含 Next standalone、Prisma runtime、SQLite 初始化脚本和应用入口，不依赖 Docker/PostgreSQL。它不是源码包，也不是调试归档。由于包含原生二进制，正式 Release 资产按「架构 × 运行时」发布四支：内置 Node.js 22 的 bundled 包，以及**不内置运行时**的 `-external-node` 轻量包（约 20MB，manifest 声明 `install_dep_apps=nodejs_v22`）。两者区别与选包建议见下文「先选包」。应用 ID 始终是同一个 `mmh`。

## 用户安装

### 现在只有一支包：不含内置 Node.js（external-node）

**0.1.87 起 Release 每种架构只有一个 `.fpk`，文件名带 `-external-node`**，包内不含 Node.js：

| 资产名 | Node.js | 体积 |
|---|---|---|
| `mmh-fnos-v0.1.x-x86_64-external-node.fpk` | **不含**，安装时由应用中心自动装「Node.js 22」依赖 | 约 21MB |
| `mmh-fnos-v0.1.x-arm64-external-node.fpk` | 同上 | 约 21MB |

> 体积小是因为包里整个删掉了 `app/bin/node`，运行时去 `/vol*/@appcenter/nodejs_v22/bin/node` 等处找 Node.js 22（manifest 里声明了 `install_dep_apps=nodejs_v22`，应用中心会自己装这个依赖，不需要用户准备运行时）。找不到或主版本低于 22 会直接报错并提示，不会静默降级到别的 Node。
>
> 设备完全离线、应用中心拉不到「Node.js 22」时才需要内置 Node.js 的 bundled 包（文件名不带后缀，约 64MB）。它自 0.1.87 起只是手动兜底，**不再随 Release 发布**；`appname` 同样是 `mmh`，应用中心里只显示一个「MMH 记账」，装哪个都能覆盖升级。FN 软仓 / FnDepot 下发的也是轻量包。

### 推荐：FN 软仓安装和更新

如果飞牛里还没有 FN 软仓客户端，请先按 FN 软仓项目说明安装客户端：

```text
https://gitee.com/hhxs2025/fn-appstores/releases
```

打开 FN 软仓客户端，搜索 `MMH 记账`（或直接搜 `MMH`），点击安装。当前软仓已经内置 MMH 源，不需要手动添加应用源。软仓源提供 x86_64 和 arm64 两个架构的正式 `.fpk`，客户端会按设备架构下载对应安装包。

以后更新时，在 FN 软仓客户端里查看 MMH，看到新版本后直接点击更新。更新不会弹出任何向导：MMH 包内不包含 `wizard/install`、`wizard/upgrade`、`wizard/uninstall`，`0.1.47` 起 FN 软仓客户端的更新是完全静默的。更新会沿用已安装 MMH 写入 `.port` / `mmh.env` 的在用端口，不会用包内默认的 `7777` 覆盖已有端口。

> 说明：`0.1.46` 及更早版本的包内带 `wizard/install`，FN 软仓客户端只解析这个文件，解析到后会在每次更新时把它当安装向导渲染，弹出“服务端口”输入页。这是旧包的行为，升级到 `0.1.47` 之后不会再出现。

### 修改服务端口

安装后如果需要换端口，在飞牛应用中心里打开 MMH 的设置页修改“服务端口”并保存。这个设置页来自包内的 `wizard/config`，FN 软仓客户端不会解析它，所以不会让更新重新弹向导。保存后 MMH 会自动停服、写入新端口并重启，新端口会持久化到 `.port` / `mmh.env`，后续更新继续沿用。

同一设置页还有「监听方式」一项，默认「仅本机 (127.0.0.1)」。它决定本地兼容端口监听 `127.0.0.1` 还是 `0.0.0.0`，也就是局域网里的电脑、手机和 MCP / API 客户端能否绕过飞牛网关访问 MMH；改写端口不会重置这一项。详见下文「监听方式（MCP / API 客户端）」。

首次安装不提供端口输入，端口从 `7777` 开始自动探测，若已被占用则顺延到下一个空闲端口。

### 备用：手动安装 `.fpk`

1. 按架构下载：x86_64 设备用 `*-x86_64-external-node.fpk`，ARM64 设备用 `*-arm64-external-node.fpk`。包内不含 Node.js，安装时应用中心会自动装上「Node.js 22」依赖；设备离线装不了依赖时，才需要内网自备 bundled 包（不随 Release 发布）。
2. 在飞牛应用中心或支持手动安装 `.fpk` 的入口上传安装包。
3. 安装过程没有向导，直接安装完成。首次安装的服务端口从 `7777` 开始自动探测，若已被占用则顺延到下一个空闲端口；覆盖安装或更新会沿用已有的持久端口。装好后可在应用中心的 MMH 设置页里改端口。系统初始化、删除账簿等敏感操作验证当前登录用户的密码（操作仅管理员可见）。
4. 启动后访问（统一网关入口，飞牛账号认证后免密进入）：

```text
http://飞牛IP/app/mmh
```

本地兼容端口 `7777` 默认只监听 `127.0.0.1`（飞牛审核要求：统一网关应用不得对外监听端口），仅 NAS 本机可访问。要让局域网设备或 MCP 客户端能访问，在应用中心的 MMH 设置页把「监听方式」改为「所有网卡（0.0.0.0）」；也可以直接写 `mmh.env` 里的 `MMH_LOCAL_TCP_HOST=0.0.0.0`，但改端口等设置保存时会按当前值重写，优先用设置页。

#### 监听方式（MCP / API 客户端）

MMH 的对外入口是飞牛统一网关 `/app/mmh`，进网关要飞牛账号或访问码。浏览器能过，**MCP / API 客户端过不了**：它们只会带 MMH 的 Access Key，没法完成飞牛网关认证，所以必须走本地兼容端口从局域网访问。0.1.95 起这个端口默认只监听回环，表现为 `http://飞牛IP:7777/api/v1/mcp` 在局域网里 `connection refused`，而网关上 `/app/mmh/api/v1/mcp` 仍正常应答——这说明服务没坏，只是「监听方式」还停留在仅本机。

开通方式：

1. 飞牛应用中心 → MMH → 设置 → 把「监听方式」改成「所有网卡（0.0.0.0，MCP / API 客户端、局域网设备可访问）」并保存，应用会自动重启；
2. 用 `http://飞牛IP:<服务端口>/api/v1/mcp` 作为 MCP 地址，请求头带 `Authorization: Bearer <Access Key>`。

没开启时，MMH 自己的「设置 → MCP 接入说明」页顶部会直接提示“MCP 客户端连不上”，并给出按当前主机名和服务端口生成的兼容端口地址与可复制配置；不用去翻文档或猜端口。

从 0.1.94 及更早版本升级上来的安装不用做这一步：`upgrade_init` 会读到升级前的旧载荷版本，自动沿用原来的监听方式并把 `MMH_LOCAL_TCP_HOST=0.0.0.0` 写进 `mmh.env`，升级后既有客户端直接继续用。0.1.95–0.1.98 期间安装或升级过的默认仍是仅本机（这几个版本已经改成回环），需要时在设置里改一次；全新安装同样默认仅本机，符合应用中心审核要求。

开启后 MMH 会在局域网内监听该端口，请确保设置了强密码、Access Key 按需发放。若安全上不允许对外监听，就只能用只支持本机子进程的桥接脚本在 NAS 本机上转发，无法从局域网其他设备调用。

首次启动会在飞牛应用数据目录创建并初始化 SQLite 数据库：

```text
mmh.db
```

### 飞牛统一网关登录

通过飞牛统一网关进入 MMH 时，飞牛先完成飞牛账号认证，再由网关向 MMH 转发当前身份（`X-Trim-Userid`、`X-Trim-Username`、`X-Trim-Isadmin`）。这种登录不需要再次填写 MMH 用户名或密码。

这里的绑定标识是**飞牛用户名**（网关转发的 `X-Trim-Username`，例如 `jsbyfubin`），不是登录时额外填写的密码，也不是 MMH 自己生成的账号，更不是 FN Connect 的 FN ID。在 MMH 的「系统设置 → 用户」中绑定后，同一个飞牛账号即可免密进入对应账簿。一个飞牛身份可以绑定多个账簿，进入时会选择账簿。

只有通过飞牛统一网关的 `/app/mmh` 地址访问时，才有上述免密登录能力。直接访问 `http://飞牛IP:端口/` 不经过统一网关，不会带 `X-Trim-*` 身份头，因此仍使用 MMH 自己的本地登录方式。MMH 的“退出”只退出 MMH 会话，不退出飞牛账号；再次从飞牛应用入口打开 MMH 时，仍应由飞牛网关提供免密身份。

手动更新时，下载更高版本、同架构的 `.fpk`，然后在已安装的 MMH 上直接执行更新/覆盖升级。更新不会弹向导，端口沿用已安装 MMH 保留在应用数据目录里的 `.port` / `mmh.env`。卸载只属于用户主动删除应用或异常恢复流程；卸载会保留应用数据目录，重新安装后仍会沿用原来的端口与数据。

## 打包

正式包必须在 Linux/fnOS 打包环境中生成，因为 `better-sqlite3` 等原生依赖必须匹配目标平台。x86 包要在 Linux x64 runner 构建，ARM64 包要在 Linux arm64 runner 构建。fnOS 5.149 使用 GLIBC 2.36；打包环境也必须使用 GLIBC 2.36 或更低，推荐在 fnOS 机器或 Debian 12/bookworm builder 中执行，不要用 Ubuntu 24+/`ubuntu-latest` 直接发布包。

打包脚本会在生成 `.fpk` 前检查 GLIBC 版本，并用包内 Node 实际加载 `better-sqlite3`、执行一次内存库查询；加载失败时中止打包，避免把与包内运行时 ABI 不符的原生 `.node` 放进飞牛包。
`better-sqlite3` 13 起不再提供 install 钩子、改为随包发布 N-API prebuild，`npm rebuild` 对它不生效，所以脚本直接用 `npm ci` 装出的 binding 做验证，不再源码重编；包内 Node 的主版本必须满足该依赖 `engines.node` 的下限，脚本会在编译前先比对并给出明确错误。

```bash
npm run build:fnos:app
FNOS_NODE_TARBALL=/path/to/node-v22.x-linux-x64.tar.gz npm run build:fnos
FNOS_TARGET_ARCH=arm64 FNOS_NODE_TARBALL=/path/to/node-v22.x-linux-arm64.tar.gz npm run build:fnos

# 不含 Node.js 的轻量变体（每架构再出一个包）
FNOS_EXTERNAL_NODE=1 FNOS_NODE_TARBALL=/path/to/node-v22.x-linux-x64.tar.gz npm run build:fnos
FNOS_EXTERNAL_NODE=1 FNOS_TARGET_ARCH=arm64 FNOS_NODE_TARBALL=/path/to/node-v22.x-linux-arm64.tar.gz npm run build:fnos
```

external-node 变体仍然要传 `FNOS_NODE_TARBALL`：包里虽然不放 Node，但打包时要用它校验 `better-sqlite3` 的 ABI 与 `engines.node` 下限。

成功后生成（不带后缀的是内置 Node.js 的 bundled 包；加 `FNOS_EXTERNAL_NODE=1` 再跑一次，产出不含 Node.js 的轻量包）：

```text
release-artifacts/fnos/mmh-fnos-v0.1.x-x86_64.fpk
release-artifacts/fnos/mmh-fnos-v0.1.x-arm64.fpk
release-artifacts/fnos/mmh-fnos-v0.1.x-x86_64-external-node.fpk
release-artifacts/fnos/mmh-fnos-v0.1.x-arm64-external-node.fpk
```

仅调试 FPK 工程结构时，可以运行：

```bash
npm run stage:fnos
```

它会生成：

```text
release-artifacts/fnos/mmh-fnos-v0.1.x-x86_64-fpk-source.tgz
release-artifacts/fnos/mmh-fnos-v0.1.x-arm64-fpk-source.tgz
```

这个归档只用于排查 `manifest`、`cmd`、应用文件和图标结构，不是用户安装包。正式安装和应用源下载目标只能是 `.fpk`：

```text
mmh-fnos-v0.1.x-x86_64-external-node.fpk        # 发布资产：不含 Node.js，约 21MB
mmh-fnos-v0.1.x-arm64-external-node.fpk         # 发布资产：不含 Node.js，约 21MB
mmh-fnos-v0.1.x-x86_64.fpk                      # 手动兜底：内置 Node.js 22，不随 Release 发布
mmh-fnos-v0.1.x-arm64.fpk                       # 手动兜底：内置 Node.js 22，不随 Release 发布
```

## 发布

- GitHub Release 通过 `.github/workflows/fnos-release.yml` 构建并上传 `release-artifacts/fnos/*.fpk`。
- 一次发布固定是**两支**资产（x86_64/arm64 × external-node）。matrix 仍保留 bundled 两条腿，但 `release: published` 只跑 external-node，上传步骤也 gate 到 `external-node`——`-external-node` 两支持续缺失即视为发布不完整，bundled 出现在 Release 上同样视为发布不完整（它只是 `workflow_dispatch` 手动兜底，且不上传 Release）。
- Release workflow 每次发布都必须重新构建并覆盖既有 `.fpk` 资产，不能因为 Release 已存在某个 `.fpk` 就跳过构建。
- 飞牛包版本直接使用 `package.json` 的 `0.1.x`，与 GitHub Release tag `v0.1.x` 和 GHCR 镜像 tag 一致；不要再发布 `v0.1.x-fnos` 或包内 `-fnos` 版本。
- 上传前必须运行 `FNOS_VERIFY_BUILT_FPK=1 npm run check:fnos`，确认包内 `cmd/main`、manifest 和数据目录逻辑来自当前源码。
- Release workflow 会按 x86 / arm64 安装对应架构的官方 `fnpack`；如果安装或验证失败，workflow 必须失败，不能上传 `*-fpk-source.tgz` 作为替代。
- `repository/apps.example.json` 的 `download_url` / `download_urls.x86_64` 指向 VPS 托管的 `http://fnapp.floatingice.win/apps/mmh-0.1.x.fpk`，`download_urls.arm64` 指向 GitHub Release 中的 `mmh-fnos-v0.1.x-arm64.fpk`。

## 软仓源维护说明

- 当前验证过的公开源地址是：
  `http://fnapp.floatingice.win`（直连 `http://107.175.62.109:5660`）
- FN 软仓当前已经内置 MMH 源，普通用户不需要手动添加源。
- VPS 侧不是镜像 `main/deploy/fnos/repository` 目录，而是 `sync.sh` 每小时读 GitHub Release：下载本版 fpk 到 `data/apps/`、拉两个群晖 SPK、重写 `data/fn-appstores.json`（mmh 的 `x86` + `arm` 两条目，FPK 由 5660 本地直发），再由 `fn-appstores.json` 监听器追加公告；管理页（`https://fnapp.floatingice.win/fnstore/`）与群晖源由 5661 的 Python 补丁旁路提供。详见 `docs/fnos-selfhosted-source.md`。
- **`fnpack.json` 的 release 条目由「发布」创建，不由 `npm run release:version` 写入**：该文件会被 FnDepot 每小时镜像，bump 时就写条目会让还没发布的版本提前出现在用户的应用源里，点下载必然 404（FnDepot 报「Range 探测返回 HTTP 404」）。条目改由 `release: published` 触发的 `.github/workflows/fnos-fndepot-sync.yml` → `scripts/sync-fndepot-source.cjs` 建立并回填 `sha256` / `size`。**因此「源里没有当前版本」是正常的待发布状态，不是缺漏。**
- `check:release-version` 会拦住三类坏源：条目缺 `sha256` / `size`（= 死链）、`changelog` 指向别的版本、版本数超过 5 或顺序错乱；`fnos-fndepot-sync.yml` 在回填前还会用 `sync-fndepot-source.cjs --check` 实时查一遍 GitHub Release，确认没有死链条目。
- `download_url` 和 `download_urls.x86_64` 指向 VPS 托管的 x86_64 包 `http://fnapp.floatingice.win/apps/mmh-0.1.x.fpk`，`download_urls.arm64` 仍指向 GitHub Release 中的 arm64 FPK —— 这是 FnDepot（GitHub 侧静态源）的口径；自建软仓源 `data/fn-appstores.json` 的两个条目都已本地托管（`/apps/mmh-<版本>-x86.fpk` 与 `-arm.fpk`）。

## 升级边界

- FN 软仓测试源只能验证“源里有新版本、下载地址可用、版本号能比较”这条测试链路。它不能替代飞牛官方应用中心的升级发布。
- 正常更新必须是同一 `appname=mmh` 的覆盖升级：安装更高版本、同架构的 `.fpk` 时，飞牛应走 `cmd/upgrade_init` / `cmd/upgrade_callback`，不得把常规更新实现为先卸载再安装。
- **已装 MMH 时，飞牛应用中心的「手动安装 `.fpk`」会被直接拒绝**（2026-10-04 在 149 实测）。判定在应用中心前端 `installByManual`：`installed && !installedInfo.canUpgrade` 成立就**中止安装**，`manual_install` 只决定用哪句文案——`true` 给「已安装相同或更高版本」，`false` 给「无法安装 MMH，请卸载应用中心版本的 MMH 后再进行手动安装」。MMH 不在飞牛官方应用中心里，`canUpgrade` 恒为假，所以**与要装的版本号高低无关**。149 上那个 0.1.58 是 CLI 装的，`manual_install=false`（该字段在 `/usr/trim/bin/trim_app_center` 里是 `not null default false`），于是命中后者。
- 要用本地 `.fpk` 覆盖已装实例，只能**先卸载**：在飞牛应用中心 UI 卸载并选「保留用户数据（推荐）」，应用数据目录（含 `.port` / `mmh.env` / `mmh.db`）原样保留，再手动安装即可继续用原来的账簿与端口。命令行卸载（`appcenter-cli`）同样不删数据。
- 覆盖升级后必须验证 `/var/apps/mmh/manifest`、`/vol1/@appcenter/mmh/server/package.json` 和关键 API，确认实际运行代码与 manifest 版本都已更新。
- 包内不得包含安装类向导：`wizard/install`、`wizard/upgrade` 都不允许。FN 软仓客户端（`fn-appstores-client`）只解析 `wizard/install`：只要该文件存在，更新时就会渲染向导、等待用户输入，并把输入写入 `wizard.env` 后传给 `appcenter-cli install-fpk --env`；没有该文件时客户端直接安装，更新才是静默的。`wizard/uninstall` 例外（见下条）。端口必须先读取已安装 MMH 的 `.port` / `mmh.env`，只有两者都不存在时才从 `TRIM_SERVICE_PORT` / 默认 `7777` 开始用 `/dev/tcp` 探测空闲端口。
- 包内包含 `wizard/uninstall`（卸载向导）：只在用户从飞牛**系统应用中心 UI 手动卸载**时弹出，提供「保留用户数据（推荐）/ 删除用户数据」选择。软仓客户端不解析该文件；其“卸载+重装”更新路径走 CLI，不会传向导参数，`cmd/uninstall_callback` 里 `wizard_delete_data` 缺省视为保留，因此静默更新完全不受影响。字段值以同名小写环境变量注入生命周期脚本。`uninstall_callback` 只在显式 `wizard_delete_data=true` 时删除数据目录，并且直接清空，不再先写目录外备份；删完后 `mmh.db` 还在则卸载失败。实测参照：qBittorrent / tailscale / techfunway-bill（账单）均为同一机制。
- 改端口只能走 `wizard/config`（应用中心 MMH 设置页），不能改回安装向导。软仓客户端不解析 `wizard/config`，只有用户主动打开设置页时才显示；`cmd/config_callback` 校验端口后停服、把新端口写入 `.port` 与 `mmh.env` 再启动。因为 `resolve_port()` 优先读已持久化的 `.port`，`config_callback` 必须把向导值显式传给 `write_env_file`，否则新端口会被旧值覆盖。
- `cmd/main` 启动服务时读的是 `mmh.env` 里的 `PORT`（`export PORT="${PORT:-${env_port:-7777}}"`），不读 `.port`。所以改端口必须同时更新这两个文件，只改 `.port` 不会生效。
- 实测记录：FN 软仓客户端的“更新”实际执行的是**先卸载再重装**（客户端日志依次为 `卸载: mmh`、`向导安装命令: ... install-fpk ... --env .../wizard.env`、`安装完成: mmh 带向导安装`），并不调用 `cmd/upgrade_init` / `cmd/upgrade_callback`。因此端口与数据的沿用完全依赖卸载时保留的应用数据目录，`uninstall_init` 的备份兜底不能移除。
- 数据库结构变化必须通过包内 SQLite 运行时迁移处理。新增字段应使用幂等 `ALTER TABLE ADD COLUMN`；字段重命名、拆分或表结构重组必须写显式迁移和数据回填，不能靠重建数据库或清空表来“适配”新版。
- `uninstall_init` 只作为用户主动卸载或异常恢复时的数据兜底；正常升级验收不能依赖卸载重装。生命周期在检测到 `data/mmh.db` 时，会先把应用数据目录复制到同级的 `mmh-upgrade-backups` 目录。`uninstall_callback` 在卸载向导选择「删除用户数据」时直接清空数据目录；选择「保留」（或未经过向导的 CLI 卸载）则不动数据。用户仍应优先在 MMH 里导出 `.mmh-backup` 后再做高风险操作。
- 生命周期脚本不能默认以 `mmh` 包用户运行。`install_init` / `upgrade_init` / `uninstall_init` 需要由应用中心/root 完成安装前权限准备和同级备份；`cmd/main start` 再把数据目录归属修正为 `mmh:mmh`，并降权到 `mmh` 用户运行 Node 服务。
- 面向普通用户的正式升级必须走飞牛官方应用中心上架/审核后的版本发布链路。只有官方应用中心记录了同一个 `appname` 的新版本，后续用户才应在飞牛自身应用中心里看到并执行升级。
- **官方应用中心的「应用名 / 应用介绍 / 版本说明」三项都来自包内 `manifest`**（`display_name=` / `desc=` / `changelog=`），飞牛官方 2026-11-02 明确回复「这个是封装在 fpk 的呀」：商店后台和飞书申请表都改不动它们，改完只有重新打包 + 重新提交审核才会生效。`desc` 由打包脚本从 `deploy/fnos/repository/fnpack.json` 取全渠道共用的中文简介（`resolveStoreIntro()`），不要在这个目录里另写一份；`display_name` 由 `scripts/build-fnos-package.cjs` 的 `displayName` 常量决定，改名前确认 `appname=mmh` 保持不变，否则老用户无法覆盖升级、数据目录也会换路径。

## 安全边界

- 飞牛包的对外入口是飞牛统一网关（`/app/mmh`）。本地兼容端口 `7777` 默认只监听 `127.0.0.1`，仅 NAS 本机可达（飞牛审核要求统一网关应用不得对外监听端口）；在应用中心 MMH 设置页把「监听方式」设为「所有网卡（0.0.0.0）」（等价于 `MMH_LOCAL_TCP_HOST=0.0.0.0`）才会对局域网开放。
- 飞牛包使用 SQLite，没有 PostgreSQL 连接密码。页面中要求输入“当前用户密码”的敏感操作，验证的是当前登录用户自己的密码（该用户须为管理员）。
- 数据保存在飞牛应用数据目录中的 SQLite 文件，升级包不得删除用户数据目录。
- 升级/卸载前的生命周期备份也只复制飞牛应用数据目录，不会把数据库放回应用安装目录。
- 应用中心生命周期脚本可以用 root 做包安装和备份准备，但长期运行的 Next/Node 进程必须降权为 `mmh` 包用户。
- 长期运行的 Node 服务默认使用 `MMH_NODE_MAX_OLD_SPACE_MB=auto`，启动时按宿主机内存自动分档；如果正常导入或识别任务频繁触顶，可在应用数据目录的 `mmh.env` 中写成明确数字后重启应用。`/api/health` 会返回宿主内存、运行限制和内存压力，便于区分数据库不可用、应用未启动和内存接近阈值。
- 启动时不写死运行时：`cmd/main` 先找设备上已安装的 Node.js（`MMH_NODE_BIN` 显式配置优先，其次 `/usr/local/bin/node`、`command -v node`、`/var/apps/nodejs_v22/…`），主版本 ≥ 22 才采用；设备上已有的 Node 24 会优先于应用中心的「Node.js 22」依赖被采用（满足 ≥22 时没必要为 MMH 多养一个运行时），候选太旧再回落到 nodejs_v22 依赖，bundled 包最后还回落到包内 `app/bin/node`。日志里 `MMH node runtime:` 一行记录了本次实际使用的解释器。
- 运行端口会保存到 `.port` 和 `mmh.env`，覆盖升级沿用该端口；为兼容旧版本，启动脚本仍会生成 `MMH_SYSTEM_PASSWORD` 并保存到 `mmh.env` 和 `mmh-system-password.txt`（文件权限尽量收紧为仅应用用户可读写），敏感操作验证不再使用该密码。
- 包内不得包含本机 `.env`、私有 token、SSH 信息、邮箱授权码、AI key 或数据库备份。
