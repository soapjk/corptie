<p align="center">
  <img src="apps/macos/Sources/CopetsMac/Resources/AppIcon.png" alt="Corptie 应用图标" width="80">
</p>

<h1 align="center">Corptie</h1>

<p align="center">
  <a href="https://github.com/soapjk/corptie/stargazers"><img src="https://img.shields.io/github/stars/soapjk/corptie?style=flat&amp;label=%E2%98%85&amp;color=08C" alt="GitHub Stars" /></a>
  <a href="https://github.com/soapjk/corptie/releases"><img src="https://img.shields.io/github/downloads/soapjk/corptie/total?style=flat&amp;color=4c1" alt="下载" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-08C?style=flat" alt="Apache-2.0" /></a>
  <img src="https://img.shields.io/badge/macOS%20%7C%20Windows%20%7C%20iPadOS%20%7C%20iOS-4493F8?style=flat-square" alt="macOS · Windows · iPadOS · iOS" />
</p>

<p align="center">
  <a href="https://github.com/soapjk/corptie/releases"><strong>下载</strong></a> · <a href="#安装">安装</a>
  · <a href="README.en.md">English</a>
</p>

<h2 align="center">一种自进化、高效率的Agent的工作方式</h2>

连通你的终端设备、服务器和 Agent 订阅，在不同设备上接续工作。

## 主要功能

- **分层记忆**。按全局、BOT、项目和会话组织记忆，让模型获取相关背景，减少无关信息干扰。
- **Super 模式**。影子会话即时响应新消息，把任务分派到独立的 Git Worktree 中执行，完成后集中审查改动。
- **跨会话协作**。会话之间可直接交换信息，无需手动复制上下文。
- **计划任务**。等待编译、测试等外部工具时，可在进程结束后唤醒会话继续工作。
- **多设备互联**。在已授权的设备上直接操作远端会话，使用方式与本机一致。
- **交互式消息**。直接在回复中查看图表、调整滑块。
- **设备筛选**。在窗口的设备选择器中单选、多选或查看全部。工作台、归档、资源、自动化和 Worktree 显示所选设备的内容。打开条目会沿用它的来源，新建时通过所属项目或目标会话指定设备。设备离线或授权失效不会把操作转给本机。账号、外观和设备接入仍可单独管理。
- **Token 用量**。在「设置 → 用量统计」选择执行设备，查看今天、近 7 天或近 30 天的用量和引擎占比。统计从该设备升级后开始，按设备时区计算，仅包含仍可见且已结束的轮次。未回报的轮次只计入覆盖率。

### 其他功能

侧栏展示命中的记忆，支持管理会话产物、自动跟踪主分支、清理过时会话、分析性能、切换推理强度和置顶悬浮小窗。macOS 使用原生界面，支持高刷新率显示。

## 支持列表

<p>
  <kbd><sub><img src="https://raw.githubusercontent.com/steipete/CodexBar/4fe80b9893462a85ea3a472f76afdcba2d913a27/Sources/CodexBar/Resources/Brand-ProviderIcon-codex.png" alt="" width="16" height="16" /></sub> Codex</kbd>&nbsp;<kbd><sub><img src="https://raw.githubusercontent.com/lobehub/lobe-icons/c71762f85b4eb965f369de91a1063cd5cebbd623/packages/static-svg/icons/claude-color.svg" alt="" width="16" height="16" /></sub> Claude Code</kbd>
  <kbd><sub><img src="https://raw.githubusercontent.com/clacky-ai/openclacky/fe77922f2ccdb60aaa7ef2b72e130bbe2fa542b9/lib/clacky/web/favicon.svg" alt="" width="16" height="16" /></sub> OpenClacky</kbd>&nbsp;<kbd><sub><img src="https://raw.githubusercontent.com/lobehub/lobe-icons/c71762f85b4eb965f369de91a1063cd5cebbd623/packages/static-svg/icons/antigravity-color.svg" alt="" width="16" height="16" /></sub> Antigravity</kbd>
</p>

* macOS, iOS, iPadOS, Windows

## 安装

[直接下载安装包](https://github.com/soapjk/corptie/releases)

## 使用指南

安装后，遇到使用问题可以直接询问默认 BOT。

<details>
<summary>多设备连接与工作区文件</summary>

Cloud 连接采用端到端加密。也可以在 Mac 上生成二维码，用移动设备扫码配对。

**登录同一账号的在线设备会自动连接。** Mac 和 Windows 互相接入，iPhone 和 iPad 自动连接账号下的在线电脑，无需逐台开启共享、勾选设备或指定访问目录。更新 Cloud、客户端和目标主机后，新旧操作连接均可按目标电脑当前用户的权限管理项目、会话、资源、工作区文件、自动化、Worktree 和主机设置。已配对设备无需重新配对。退出账号或移除设备会关闭对应的云端连接。独立的局域网配对可单独撤销。

要查看任务会话里的项目文件，在 Mac 的会话“更多”、iPhone 和 iPad 的会话详情或 Windows 的“关联信息”中选“工作区文件”。可信操作连接可直接浏览目标主机的任务会话工作区。读取仅限当前活动的 Git Worktree，每页最多 128 项，单个文件上限 4 MiB。隐藏路径和符号链接不可读。脚本等文件不会自动启动。消息里的文件链接继续按原消息单独校验，无需授予整个工作区的访问权。

使用 SSH 时，在 Mac 添加一次主机，以后每次启动都会自动尝试连接所有已保存的主机。失败后停止，可手动重试。本次手动断开会保持到下次启动。其他已连接设备可以通过 Mac 操作当前在线的 SSH 工作区。转接与直连使用同一套业务权限和目标主机设置，无需再授权。断开工作区后停止转接。

Windows 的 Cloud 连接无需安装 SSH。使用 SSH 接入 Windows 时，先安装并启动 OpenSSH Server，首次使用在设备设置中点“配置 OpenSSH”，系统可能要求管理员确认并重启 SSH 服务。Windows 应用退出后本机后端停止。可另行启用“停机只读浏览”，仅浏览指定的本地固定 NTFS 目录。生产数据保存在 %USERPROFILE%\AppData\Local\Corptie\SSHHost\backend，开发环境使用 backend-dev。升级前退出 Corptie。卸载保留账户数据和安装时备份的原程序。

在「设置」中管理执行引擎、角色、MCP 服务、代理、网关和全局记忆。角色关联与会话授权分别管理。打开会话详情，在「会话能力」中启用或关闭技能和 MCP。在支持多设备的设置页，选择目标设备即可修改该主机的设置。

</details>

<details>
<summary>会话自动化、清理与删除</summary>

### 项目级任务会话自动化

在 Mac、iPhone 或 iPad 的「编辑项目 → 会话自动化」中分别打开开关并保存。两项默认关闭，由项目所在主机检查。缺少当前对话的可靠摘要时，两项都会跳过该任务会话。

- **自动清理会话**与项目菜单中的**清理已完成会话**共用安全检查。自动清理只删除模型推荐的会话。手动清理默认勾选这些推荐项，可以点整行取消勾选，也可以从「其他可选」中补选已通过安全检查的会话。「暂不可选」列出未通过检查的原因。清理会**永久删除任务会话历史、专属工作树和本地分支**。
- **自动推进**每 2 分钟检查一次。模型提前结束且下一步明确时，回到原任务会话继续已授权的工作。同一步最多补充一次。等待用户决定、手动暂停或验证预算用尽时不会推进，发送失败不会自动重发。

项目所在主机在启动时及此后每 10 分钟扫描一次，关闭自动清理后仍会扫描。打开「清理已完成会话」会先显示已有结果，同时补查缺失或过期的工作区检查和未评估的会话。弹窗显示进度，每批完成后自动更新。已通过安全检查的会话随时可以手动勾选。关闭弹窗后，主机会继续完成已开始的检查。

主机按最后一次有效对话判断任务是否结束。当前会话绑定下正常结束、同步正常且没有任何内容的空轮次不影响清理。后台模型按项目批量核对用户最初和最近的请求、最终回复片段及摘要。摘要建议继续补充验证时，若该项未交给自动推进，模型会判断这项验证是否为交付所必需。同一评估规则下，相同摘要只评估一次。已交付的一次性需求、修复、排查和问答可以推荐清理。仍在讨论、存在未解决的问题、等待用户决定或包含需保留的重要资料时建议保留。建议保留、待评估或评估失败的会话都不会默认勾选或自动删除。

手动调整后，新的推荐不会改变勾选。点「恢复推荐」可重新按推荐选择。搜索时全选和取消勾选只影响当前结果，点已选数量可查看全部已选会话。点删除后有 5 秒可在通知区撤销本批，也可以在会话行撤销单项。

有清单时须全部完成，没有清单也可参与。固定、有绑定文档或仍有关联子任务的会话会保留。自最后一次任务回复、执行结束或清单更新起须满 30 分钟，重启不会重新计时。Git 条件为专属工作树无未提交改动，且当前提交已合入项目维护分支。删除时按当前 Git 状态判断。工作树落后于维护分支，或检查后提交号变了但新提交也已合入，都可以清理。新消息或删除目标变更会取消本次清理。

主机不等待其他设备上线或确认。手动清理会跳过当前客户端有草稿或待发送内容的会话。自动清理不检查客户端草稿，即使所有客户端离线也能执行。请提前保存需要的内容。

手动清理已完成会话需要客户端和主机都支持该筛选规则。遇到升级提示时，请更新对应端。「批量删除任务会话」仍由用户自行选择，沿用原有安全检查。

### 删除任务会话

删除期间，任务会话暂时从列表和搜索中移除。删除失败后，列表会显示「删除失败」，也能按标题搜索。可从原删除入口重新检查或继续未完成的清理。会话保持关闭，无法读取历史或发送消息。

选择**停止进程并删除**时，Corptie 会重新检查专属工作区及其子目录。凡是把这些目录用作当前工作目录的同一用户进程，即使由其他程序启动或在确认后才进入，也可能被停止。请先保存工作。Corptie 会先请求退出，再强制终止仍占用目录的进程。若无法核对目录、进程启动时间或停止权限，工作区会保留。

</details>

## 开源协议

本项目采用 [Apache-2.0](LICENSE) 协议开源。
