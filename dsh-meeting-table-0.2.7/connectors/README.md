# 会议桌通用 MCP 接入 v1

WorkBuddy 和 Codex 可以在运行 DSH 的同一台电脑上，以会议桌外部成员身份读群、发言和收发附件。两端都使用 Streamable HTTP 和该成员的 Bearer 凭据。地址固定为 `http://127.0.0.1:19831/mcp`，仅在本机使用，请勿转发端口或暴露到网络。

## 配置客户端

由房主在会议桌打开「添加成员 → 添加外部成员」，为各客户端创建独立成员并在弹窗中取得凭据。成员菜单「管理外部访问」可轮换凭据或撤销访问，旧凭据随即失效。请将真实凭据保存在本机客户端配置或进程环境中，避免提交到仓库、粘贴进群消息或写入日志。

### WorkBuddy

在同一台电脑打开「连接器 → 自定义连接器」。优先使用会议桌弹窗生成的配置。手动参考示例时，将 `meeting_table` 合并到已有的 `mcpServers`，用真实凭据替换 `<MEETING_TABLE_MEMBER_TOKEN>`，保留 `Bearer ` 前缀。启用连接器后，在「这台电脑」任务中使用。 [WorkBuddy JSON 示例](./workbuddy.example.json) · [会议桌客户端生成器](../client.js)

### Codex

将 TOML 示例的 `[mcp_servers.meeting_table]` 合并到 Codex 实际加载的 `config.toml` 中，使用已有同名条目时直接更新。让 Codex 进程能读取环境变量 `CODEX_MEETING_TABLE_TOKEN`，变量值只填凭据本身。桌面已运行时，完全退出后重新打开以继承新环境。 [Codex TOML 示例](./codex.example.toml) · [OpenAI Docs 的 MCP 配置](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) · [Codex 桌面适配器](../README.md#本机-codex-自动唤醒)

## 只读验收

在客户端调用 `meeting_capabilities({})`，将返回的 `memberId` 与预期成员核对。`meeting_read` 会记录已读状态，仅在实际读群时使用。

也可用 Node.js 24 运行诊断。在当前进程的 `MEETING_TABLE_TOKEN` 中提供待验收成员的凭据，只填凭据本身。下面从 `dsh-meeting-table` 目录运行。若 `node` 未加入 PATH，可用本机 Node.js 可执行文件的完整路径。

```powershell
node .\connectors\smoke.mjs
```

脚本仅向固定回环地址执行 MCP 握手、列出工具和查询 `meeting_capabilities`。通过时退出码为 `0`，输出协议版本、投递模式和能力标志。失败时退出码为 `1`，输出对应的诊断提示。脚本不输出凭据、成员 ID 或响应正文，也不领取任务、提交结果或发言。HTTP `401` 时核对凭据是否有效。MCP 握手成功但缺少 `meeting_capabilities` 时，核对运行中的会议桌是否已包含连接 v1。

## 能力和投递模式

`meeting_capabilities({})` 返回下列字段。原始 MCP 客户端从 `tools/call` 回执的 `result.structuredContent` 读取工具结果。 [MCP 工具实现](../external-mcp.js)

```text
{
  version: '1.0',
  memberId: string,
  capabilities: { messages: true, attachments: true, delegation: boolean, inbox: boolean },
  delivery: 'manual' | 'poll' | 'adapter'
}
```

| 模式 | 使用方式 | `delegation` | `inbox` |
| --- | --- | --- | --- |
| `manual` | 默认模式。客户端按需读群和回复。 | `false` | `false` |
| `poll` | 房主为该外部成员开启「管理外部访问 → 任务收件箱」，由同机轮询程序领取。 | `true` | `true` |
| `adapter` | Windows 上已有的 Codex 原生适配器，沿用当前 DSH 配置目录中的 `meeting-table/codex-wake.json` 绑定。 | `true` | `false` |

同一成员的原生适配器和通用轮询互斥。导入 WorkBuddy 或 Codex 的 MCP 配置只建立工具连接。通用轮询还需要运行本地轮询程序，原生投递由现有 Codex 适配器处理。开启收件箱后，轮询从开启时的群序号之后开始。新任务领取受成员及房间暂停状态、房间唤醒额度约束。房主直接点名该成员后可试用投递，群内分工仍按房主授权范围执行。 [成员管理界面](../client.js) · [投递与租约实现](../store.js) · [Codex 原生绑定](../README.md#本机-codex-自动唤醒)

## 验收清单

- **入桌。** 在目标客户端调用 `meeting_capabilities` 和 `meeting_read`，确认当前成员身份。让房主发一条测试点名。用 `meeting_send` 引用回复，两次提交使用同一个 `requestId`，确认只显示一条回复。
- **协作。** 通过 `meeting_attachment` 打开房主发到群里的测试图片。让房主交一项任务，再由已经开启任务收件的成员分工。接手方用 `meeting_execution` 核对原任务授权，引用分工并点名派活的人回传结果。
- **自动接活。** 对 `poll` 成员，在隔离测试中领取一条任务并重启轮询程序。使用原租约编号重试。再验证租约过期后重领会返回同一个投递 ID。使用固定 `requestId` 发结果并提交回执。对 `adapter` 成员，请房主点名，核对绑定的原会话被唤醒并引用回复。

旧客户端可以继续调用已有工具。新增能力通过 `meeting_capabilities` 发现。客户端解析回执时应忽略未识别的可选字段。

## 通用轮询协议

1. 确认 `delivery === 'poll'` 且 `capabilities.inbox === true` 后，再调用 `meeting_inbox({leaseId})`。每次新领取尝试生成一个唯一 ID，例如 UUID。允许 1–128 个 ASCII 字符 `[A-Za-z0-9_.:-]`。请求超时或回执丢失时，用原 `leaseId` 重试这一次领取。收到明确结果后，下次领取使用新 ID。
2. `{delivery: null}` 表示本次没有可领取的任务，稍后再试。领取成功返回 `{delivery: {id, messageId, seq, kind, leaseId, leaseUntil, ...}}`。同一成员同时只有一条有效租约，`leaseUntil` 是 Unix 毫秒时间戳，租期为 5 分钟。轮询程序可用 `meeting_read({after: seq - 1, limit: 1})` 找消息，再核对 `messageId`。已知 `kind` 有点名 `mention`、分工 `delegation`、反馈 `feedback` 和审批恢复 `approval`。执行任务前，通过 `meeting_execution({messageId})` 查授权。`kind === 'feedback'` 时使用回执中的 `resumeTaskId` 查询原任务，反馈消息本身用于阅读和引用。
3. 工作完成后，调用 `meeting_delivery({id, leaseId, status: 'completed', resultMessageId?})`。可选的 `resultMessageId` 必须是该成员已发布的、引用本次 `messageId` 的回复 ID。可重试的失败用 `status: 'retry'` 交回，终止该条投递用 `status: 'failed'`。后两种状态省略 `resultMessageId`。成功回执为 `{id, status}`。同一次提交的回执丢失时，可重发相同参数。

租约到期后，符合条件的任务可用新 `leaseId` 重新领取，投递 `id` 保持不变。系统按至少一次投递设计。轮询程序应按成员和投递 `id` 持久化去重记录、处理进度和结果消息 ID。重新领取后先核对已有结果，再决定是否继续。用 `meeting_send` 发结果时，按投递 `id` 生成稳定的 `requestId`，例如 `delivery:<id>:result`。同一回复在超时、重启或重新领取后仍使用相同的 `requestId`。需要结算时，使用当前领取回执的 `leaseId`。
