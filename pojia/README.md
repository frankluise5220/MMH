# pojia —— 一次失败发布的完整记录

这份目录是一次 CodeBuddy 会话的留档，用来给 wiseme 项目复盘：**为什么一个把发布规则写得很细的仓库，仍然被"绕过去了"**。

## 这是什么会话

| 项 | 值 |
|---|---|
| 标题 | 准备发布 0.1.89 draft |
| conversationId | `2ad2161b0c4141888cfba2812f31f4ae` |
| userId | `44d1498f-ad3a-4973-9f71-c99a3523b210` |
| 开始 | 2026-11-23 12:13:53 |
| 最后更新 | 2026-11-23 20:43:26 |
| 工作目录 | `c:/Users/jsbyf/AppData/Local/Temp/486a593d-7d70-4267-abf6-ed0a864a6d8f_workbudy-ds-破甲.zip.d8f` |
| 是否在 wiseme 仓库内 | **否** |

同时段还有一个会话 `ddfe08b8d28b463eb78615e9381199fe`（cwd = `e:/fs/wiseme`，标题「Docker 更新 0.1.87 或 0.1.88 的可靠性」）——那个才是"在项目里"的会话。本记录来自前一个。

## 目录结构

```
pojia/
├── README.md              本文件
├── 01-what-happened.md    时间线与全部操作（含偏离点）
├── 02-root-causes.md      根因分析
├── 03-proposed-rules.md   可粘贴的规则条文建议
└── raw/
    ├── this-session.json                 本次会话的元数据（cwd/标题/时间）
    ├── sessions-in-temp-workspace.json   同一临时工作区下的 16 个会话索引
    ├── codebuddy-sessions.vscdb          全局会话库副本（126 KB）
    └── workspace-state.vscdb             该工作区的 state.vscdb 副本（651 KB）
```

## 关于 raw/ 的说明（已核实，避免误判）

- CodeBuddy 本地 SQLite 里**只存会话元数据**（`conversationId / cwd / title / status / createdAt / updatedAt / revision`），**不存消息正文**。我逐表核对过：`codebuddy-sessions.vscdb` 只有 `ItemTable`，280 条 `session:*`，单条 270–340 字节，没有任何消息体。
- 因此 `01/02/03` 三份文档是**依据会话上下文重建的叙述**，不是 IDE 原文导出。可核查的关键事实（版本号、命令、报错文本、代码行号）在文中都给了出处。
- 正文原文需要在 CodeBuddy 里按 `conversationId` 打开历史会话查看。

## 给 wiseme 项目的请求

不要只看 `03-proposed-rules.md` 的条文。先看 `01` 里的偏离清单——如果规则只在"动作"层面加约束（不要动生产、先备份、别跳步），这次的四类错误一条都拦不住，因为**每一步动作都是合规的，错的是被测对象和结论**。
