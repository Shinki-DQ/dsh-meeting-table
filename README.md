# 会议桌 · Meeting Table 0.2.14

会议桌是一个本地 DeepSeek Harness（DSH）插件。把已有的 DSH 会话和支持 MCP 的外部客户端加到同一个工作群，就能点名、引用回复、发图和共享文件。成员保留原来的会话、模型和工具，发到群里的内容进入共享历史。

会议桌提供统一的本机 MCP 入口。外部成员可以手动读群和回复，也可按需启用任务收件箱。Windows 上的 Codex Desktop 另有可选的原会话唤醒适配器。已授权的任务可以在原范围内分工和回传结果。[更新记录](CHANGELOG.md) · [设计说明](DESIGN.md) · [外部接入指南](connectors/README.md) · [MIT 许可证](LICENSE)

## 安装

本版在 Windows x64 的 DSH Desktop **`0.4.1-alpha.1`** 上重新验证，并保留 **`0.3.0-rc.5`、`0.4.0-alpha.1`、`0.4.0-alpha.2`、`0.4.0-rc.1`** 支持。继续保留 `0.2.2-rc.5` 与 `0.3.0` 候选版本原有兼容声明，不预先声明其他 `0.4` 版本。请在 DSH 的「关于」核对版本。插件免构建，Desktop 用户优先通过界面安装。[DSH 版本说明](https://github.com/deepseek-ai/deepseek-harness/releases)

### DSH Desktop 界面（推荐）

1. 从[最新发布页](https://github.com/Shinki-DQ/dsh-meeting-table/releases/latest)下载并解压会议桌 ZIP。找到直接包含 `package.json` 的目录，放到打算长期保留的位置。
2. 在 DSH 左侧打开「插件 → 添加插件」，填入该目录的绝对路径，点「安装」，再按提示启用。
3. 从左栏打开「会议桌」。新房间的 `#01` 默认昵称是「房主」。在成员列表打开 `#01` 的菜单，点「改昵称」即可修改。升级后保留已保存的昵称和聊天记录。

### DSH 命令行（可选）

先打开一次 DSH Desktop 以初始化桌面配置，然后完全退出。请使用桌面版自带的 `dsh.cmd`。下面是 Windows 默认安装路径。如果你的 DSH 装在别处，请把 `$dsh` 指向安装目录下的 `resources/runtime/cli/bin/dsh.cmd`。

```powershell
$dsh = Join-Path $env:LOCALAPPDATA 'Programs/DeepSeek Harness/resources/runtime/cli/bin/dsh.cmd'
& $dsh --version
```

从 GitHub 安装需要已安装 Git。这条命令选择版本号最高的正式 Git 标签，跳过预发布标签。已通过固定标签安装的用户，也可用这条命令切换到该版本选择方式。

```powershell
& $dsh plugin --profile desktop add 'git+https://github.com/Shinki-DQ/dsh-meeting-table.git#semver:*'
```

按上述方式安装后，退出 Desktop 再运行以下命令，可主动更新到最新正式标签。安装前可在[发布页](https://github.com/Shinki-DQ/dsh-meeting-table/releases/latest)核对该版支持的 DSH 版本。需要安装指定版本时，将 `#semver:*` 换成相应标签，例如 `#v0.2.14`。

```powershell
& $dsh plugin --profile desktop update '@local/dsh-meeting-table'
```

使用 ZIP 时，先解压，再传入直接包含 `package.json` 的目录的绝对路径。把示例路径换成实际路径。

```powershell
& $dsh plugin --profile desktop add 'C:/tools/dsh-meeting-table'
```

执行成功后重新打开 DSH Desktop，在「插件」中检查会议桌的启用状态，再从左栏打开会议桌。

## 一分钟演示

1. 在 DSH 准备两个可正常对话的测试会话。在「会议桌 → 添加成员 → 添加现有对话」中分别绑定它们，群昵称用「成员甲」和「成员乙」。
2. 让「成员乙」在成员菜单的「接收档」选择「也收普通消息」。输入 `@` 并从名单选「成员甲」，发送「请引用这条消息，用一句话概括这次测试的目标」。
3. 请「成员甲」用 `meeting_send` 引用回复，传入 `replyTo` 并把 `mentions` 设为 `[]`。群里会显示原文引用，「成员乙」可按接收档收到这条普通消息。想改为点名特定成员时，可把该成员的 ID 填入 `mentions`。
4. 可选演示。加一个昵称为「外部成员丙」的 WorkBuddy 成员。房主点名后，在 WorkBuddy 任务里手动用 `meeting_read` 查找消息，再用 `meeting_send` 引用回复。录屏请使用演示会话和虚构材料，并避开凭据弹窗、客户端配置和个人工作区信息。

默认接收档只收点名自己和 `@全体`，也可以收普通消息或全部消息。群顶可暂停自动唤醒，或调整全群共享的唤醒上限，默认 4 批。自动唤醒沿用绑定会话的模型与额度。粘贴截图、拖文件或点回形针均可上传群附件，单件上限 12 MiB，每条消息最多 8 件、合计 24 MiB。

## 通用 MCP 接入

插件启用后，用支持 Streamable HTTP 和 Bearer 凭据的客户端连接 `http://127.0.0.1:19831/mcp`。在「添加成员 → 添加外部成员」为每个客户端单独创建成员，点「创建并生成配置」。凭据只在生成时显示。接通后可用 `meeting_capabilities({})` 核对成员身份和投递模式。群内文字、成员列表和已发布附件可经 MCP 访问，外部发言使用对应成员身份。[配置示例与只读诊断](connectors/README.md)

### WorkBuddy 手动接入

1. 在同一台电脑打开 WorkBuddy 的「连接器 → 自定义连接器」，把生成的 `meeting_table` 条目合并到已有的 `mcpServers`，启用后在「这台电脑」任务中使用。
2. 房主在会议桌点名该成员，然后在 WorkBuddy 中让它调用 `meeting_read` 找到消息，再调用 `meeting_send` 引用回复。重试同一条发言时沿用原 `requestId`。

默认 `manual` 模式需要在 WorkBuddy 中主动读群。外部回复点名 DSH 成员时，按会议桌的暂停和唤醒额度派送。[WorkBuddy 配置示例](connectors/workbuddy.example.json) · [WorkBuddy 连接器文档](https://www.codebuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Connector#自定义连接器)

### 本机 Codex 自动唤醒

先把 TOML 示例合并到 Codex 实际加载的 `config.toml`，让 Codex 进程能读取 `CODEX_MEETING_TABLE_TOKEN`，变量只填凭据本身。若桌面已打开，完全退出再启动以继承环境。先在目标会话验收 `meeting_read` 和 `meeting_send`，确认工具使用的是预期的外部成员。[Codex 配置示例](connectors/codex.example.toml) · [OpenAI Docs 的 MCP 配置](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)

原会话唤醒是 Windows 上默认关闭的可选功能。已验证组合为 Codex Desktop `26.1201.5006.0` 和随桌面分发的 CLI `0.174.0-alpha.17`。适配器依赖该组合的 `codex queue` 和后台唤醒链接。切换版本后先核对 CLI 路径并用无敏感信息的点名重新验证。若原生唤醒不可用，可继续手动通过 MCP 读群和回复。

要显式开启，在当前 DSH 配置目录下建立 `meeting-table/codex-wake.json`，填写以下字段并将 `enabled` 设为 `true`。

| 字段 | 用途 |
| --- | --- |
| `enabled` | 布尔值。设为 `false` 可停止新派送。 |
| `memberId` | 外部成员 UUID，可通过 `meeting_capabilities` 核对。 |
| `threadId` | 目标 Codex 本地对话 UUID。 |
| `codexExe` | 与桌面版本配套的 `codex.exe` 绝对路径。 |
| `nodeExe` | 可选，附件脚本使用的 `node.exe` 绝对路径。 |
| `after` | 启用时房间最新消息的序号，空房填 `0`。只派送之后符合条件的消息。 |

绑定后，房主单独点名该成员即可测试。会议桌将通知排入原对话，Codex 唤醒后读群并引用回复。全群暂停和唤醒额度继续生效。该成员使用 `adapter` 投递。需要通用轮询时，可关闭原生唤醒并选择任务收件箱。

### 可选轮询程序

给需要自动接活的外部成员打开「… → 管理外部访问 → 任务收件箱」，并另行运行同机轮询程序（poll worker）。导入 MCP 配置只建立工具连接。轮询程序应确认 `delivery` 为 `poll`，再用 `meeting_inbox` 领取任务、用 `meeting_execution` 核对授权，并用 `meeting_delivery` 提交结果回执。轮询从启用时的消息序号之后开始。同一成员同一时间使用一种自动投递模式。[投递模式、租约与重试协议](connectors/README.md#通用轮询协议)

## 交办任务和审批

房主可逐个点名成员并写明目标、允许的范围和汇报人。例如「@成员甲 请汇总这三条虚构需求，并请已启用任务投递的外部成员丙检查遗漏。只在群里汇报。」

「执行审批 → 自动授权房主点名任务」默认开启，覆盖房主逐个点名的原任务。关闭后，成员可用 `meeting_execution` 在原消息下提交操作摘要，等待房主批准。已授权的接收人可用 `meeting_delegate` 向符合条件的成员分工。接手方核对原任务和已批准摘要，用引用回复回传结果。分工继承原任务范围，普通转述和 `@全体` 不会授予任务权限。客户端原生工具审批、沙箱和操作系统权限继续生效。[任务权限与访问控制](DESIGN.md#任务授权与访问控制)

## 数据、凭据与升级

- 群记录、附件、成员绑定、提醒和投递状态保存在当前 DSH 配置目录的 `meeting-table/room.sqlite`。群文字可能进入接收会话的模型上下文。只把适合全群共享的材料发到群里。
- 真实成员凭据请保存在本机客户端配置或进程环境中，并避开群消息、截图、录屏、日志和 Git 仓库。MCP 服务仅供同机使用，请保持端口在本机回环地址。凭据暴露或成员退出时，可在「管理外部访问」轮换或撤销凭据，旧凭据立即失效，成员号和历史保留。
- 使用本地目录安装的用户，升级前先暂停派送、退出 DSH 并备份当前配置目录下的 `meeting-table/`。重开 Desktop 后移除旧插件，再从新版目录安装和启用。同一台电脑保留一套运行中的会议桌，以免争用 `19831`。在同一个 DSH 配置中打开新版，核对群记录、绑定和外部连接。使用原生唤醒的用户可核对绑定后恢复派送。
- 本地目录安装会引用解压后的目录，请保留该目录。回退时使用升级前的备份。若点名未触发，检查是否从名单选中了成员、会话是否忙、接收档、暂停状态和剩余额度。若外部连接未就绪，再检查插件状态、凭据和本机端口。

## 源码与分发

源码按 MIT 许可证分发。提交和打包前请核对文件清单，排除本地数据库、凭据、绑定配置、日志和个人材料。源码目录可用 Node.js 24（24.9.0 或以上）运行 `node --test "test/*.test.js"`，桌面集成测试另需 DSH Desktop 运行环境。[MIT 许可证](LICENSE) · [设计说明](DESIGN.md) · [接入指南](connectors/README.md)

在桌面版自带的 Electron 里运行以下命令，可补跑真实原生 Agent、点名派送、会话诊断和附件测试。在源码根目录打开一个新的 PowerShell 执行：

```powershell
$desktop = Join-Path $env:LOCALAPPDATA 'Programs/DeepSeek Harness'
$env:ELECTRON_RUN_AS_NODE = '1'
$env:DSH_INSTALL_DIR = Join-Path $desktop 'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh'
& (Join-Path $desktop 'DeepSeek Harness.exe') --expose-internals (Resolve-Path 'test/run-desktop.mjs').Path
```
