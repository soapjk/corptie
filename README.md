<p align="center">
  <img src="apps/macos/Sources/CopetsMac/Resources/AppIcon.png" alt="Corptie 应用图标" width="80">
</p>

<h1 align="center">Corptie</h1>

<p align="center">
  一种自进化、高效率的Agent的工作方式
</p>

<p align="center">
  <img src="apps/ipad/Sources/Assets.xcassets/ProviderCodex.imageset/icon.png" width="25" height="25" align="middle" alt="Codex" title="Codex">&nbsp;
  <img src="apps/ipad/Sources/Assets.xcassets/ProviderClaudeCode.imageset/icon.png" width="21" height="21" align="middle" alt="Claude Code" title="Claude Code">&nbsp;
  <img src="apps/ipad/Sources/Assets.xcassets/ProviderOpenClacky.imageset/icon.png" width="25" height="25" align="middle" alt="OpenClacky" title="OpenClacky">&nbsp;
  <img src="apps/ipad/Sources/Assets.xcassets/ProviderAntigravity.imageset/icon.png" width="27" height="27" align="middle" alt="Google Antigravity" title="Google Antigravity">
  &ensp;·&ensp;
  <img src="packages/CorptieConversation/Sources/CorptieConversation/Resources/DeviceIcons.xcassets/device-imac.imageset/device-imac.png" width="25" height="25" align="middle" alt="macOS" title="macOS">&nbsp;
  <img src="packages/CorptieConversation/Sources/CorptieConversation/Resources/DeviceIcons.xcassets/device-windows.imageset/device-windows.svg" width="18" height="18" align="middle" alt="Windows" title="Windows">&nbsp;
  <img src="packages/CorptieConversation/Sources/CorptieConversation/Resources/DeviceIcons.xcassets/device-ipad.imageset/device-ipad.png" width="26" height="26" align="middle" alt="iPadOS" title="iPadOS">
  <img src="packages/CorptieConversation/Sources/CorptieConversation/Resources/DeviceIcons.xcassets/device-iphone.imageset/device-iphone.png" width="26" height="26" align="middle" alt="iOS" title="iOS">
</p>

<p align="center">
  <a href="https://github.com/soapjk/corptie/releases"><strong>下载</strong></a> · <a href="#开始使用">安装</a>
  ·
  <a href="README.en.md">English</a>
</p>

Corptie 让不同 Agent 沿用同一个项目的经验。你可以在 Mac 上拆分任务，在 iPhone 或 iPad 上查看进度、回复任务会话。

## 主要功能

- **项目记忆**。把项目约定保存一次，后续任务会话可以继续使用。
- **Super Agent 模式**。将需求拆成子任务，各自在独立的 Git worktree 中开发，再集中审查改动。
- **跨会话协作**。任务会话可以直接向另一个会话询问接口细节。
- **长任务**。编译或测试结束后唤醒会话，继续下一步。
- **设备筛选**。在窗口的设备选择器中单选、多选或查看全部。工作台、归档、资源、自动化和 Worktree 显示所选设备的内容。打开条目会沿用它的来源，新建时通过所属项目或目标会话指定设备。设备离线或授权失效不会把操作转给本机。账号、外观和设备接入仍可单独管理。
- **Token 用量**。在「设置 → 用量统计」选择执行设备，查看今天、近 7 天或近 30 天的用量和引擎占比。统计从该设备升级后开始，按设备时区计算，仅包含仍可见且已结束的轮次。未回报的轮次只计入覆盖率。

## 开始使用

### 运行环境要求
* **macOS 14 或更高版本**（推荐 Apple Silicon Mac）。
* 已安装并完成认证的 AI 运行环境（Codex、Claude Code 或 OpenClacky 至少一个）。

### 快速开始
1. 从 [GitHub Releases](https://github.com/soapjk/corptie/releases) 下载并安装 Corptie。
2. 打开应用，确认本地服务与已安装的 AI 运行环境状态正常。
3. 创建一个 **Project**，绑定你的本地代码仓库。
4. 创建 **Task** 明确开发目标，选择 BOT 并开启任务会话，开始并行研发。

## 使用指南

<details>
<summary>查看项目、任务会话、Git 与移动端的详细说明</summary>

## 核心工作流全景

Corptie 围绕 **Project（项目）** 与 **Task（任务）** 建立清晰的开发闭环：

<p align="center">
  <img src="resources/workflow.svg" alt="Corptie 核心工作流" width="100%">
</p>


## 核心心智模型：学会区分四个概念

在深入使用前，理清 Corptie 的四个核心概念及其空间层级与装配关系，能帮助你准确理解其设计理念：

<p align="center">
  <img src="resources/core-concepts.svg" alt="Corptie 四大核心概念与层级装配关系" width="100%">
</p>

* **层级包含关系**：**Project 是顶层项目容器**（绑定本地代码仓库），一个 Project 拆解并包含多个具体的 **Task**；每个 Task 在内部拥有独立的 Git Worktree 物理隔离环境，并由该 Task 派生运行的 **Session** 负责具体执行。
* **BOT** 保存可复用的职责和工作指令。使用同一个 BOT 的会话各自保留对话记录和授权。

| 概念 | 你可以理解成 | 在 Corptie 中的核心职责 |
| :--- | :--- | :--- |
| **Project** | 一个长期项目（顶层容器） | 绑定本地代码仓库，承载全局架构讨论，维护项目级长期记忆与公共资料，包含多个 Task。 |
| **Task** | 一项可独立完成和验收的工作 | 隶属于 Project，拥有专属的 Git Worktree 隔离开发环境与独立分支，具备清晰的验收闭环。 |
| **BOT** | 可复用的配置 | 定义职责、工作方式与提示词。 |
| **Session** | 执行操作和保存上下文的会话 | 个人聊天按 BOT 分组。任务会话在项目内推进工作。 |

> **💡 最关键的核心认知**：
> **BOT 提供工作指令，Provider 提供执行引擎，Session 负责执行操作。**
> Skill 和 MCP 按会话启用。选择 BOT 不会自动授予工具权限。


## 双轨会话体系：项目开发与聊天对话

Corptie 将会话严格区分为 **项目开发会话** 与 **聊天对话会话** 两类，确保不同场景下的心智模型与物理环境界限分明：

<p align="center">
  <img src="resources/sessions-classification.svg" alt="双轨会话体系" width="100%">
</p>

* **项目开发会话 (Task Session)**：
  * **实体代码交付**：每个开发任务绑定独立的 Git Worktree 与工作分支，享有专用工作目录，修改代码绝不污染主干。
  * **完整工程能力**：具备文件读写、终端构建、执行自动化测试及子任务派发权限。
  * **长任务休眠唤醒**：执行耗时编译或测试时自动休眠，避免资源空耗，结果产出后自动唤醒继续执行。
* **聊天对话会话 (Project Chat / Free Session)**：
  * **纯思考咨询**：面向架构论证、需求调研与技术咨询，不锁定、不修改任何本地代码仓库。
  * **知识共享中枢**：直接访问当前项目的记忆背景与全局 Artifacts 方案。
  * **无缝派发任务**：在对话中理清思路后，可直接将讨论成果一键提炼并派发为具体的项目开发任务。


## Project 与 Git Worktree 物理隔离管理

告别单工作区频繁切换分支的混乱。Corptie 为每个开发任务（Task）分配独立的 Git Worktree 与工作分支，提供原生、安全的 Git 全生命周期管理：

<p align="center">
  <img src="resources/work-git-workflow.svg" alt="Project 与 Git Worktree 管理全流程" width="100%">
</p>

* **⚡ 一键同步 (Sync & Rebase)**：主仓库主线（main / master）有更新时，一键拉取最新 commit 并平滑变基到当前 Worktree 分支，时刻保持基底最新。
* **🔍 代码审查与集成计划 (Diff & Plan)**：内置直观的可视化代码对比视图，精准审查 Agent 生成的修改 Diff 与交付方案。
* **✅ 一键合并回主线 (Safe Merge)**：测试与验收通过后，一键安全合入主分支，并自动清理临时 Worktree 目录。
* **⚠️ 冲突处理 (Conflict Assistance)** — Agent 在专用临时工作树中解决合并冲突，遇到需要你决定的取舍时会提问。

确认目标分支已包含解决结果后，Corptie 会自动回收冲突处理任务会话。回收会停止当前用户下以该临时工作树或其子目录为工作目录的进程，并删除临时分支和工作树，包括 Git 忽略的文件。请勿在此目录存放需要保留的数据。若工作树被其他会话占用、仍有未提交的代码改动或提交尚未合入，Corptie 会保留现场。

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


## 子任务层级交付与跨会话原生协作

面对复杂工程，Corptie 支持结构化拆解与跨会话原生直连，打破传统多窗口切换的人肉二传手模式：

<p align="center">
  <img src="resources/collaboration-subtasks.svg" alt="子任务层级交付与跨会话协作" width="100%">
</p>

### 🌿 子任务（Parent / Child Tasks）层级分发与集成
* **方案与实现解耦**：父任务负责系统级设计与总体验收，自主将复杂需求拆解为专注的子任务（如 OAuth 协议对接、Token 加密存储）。
* **独立子 Worktree 开发**：子任务拥有各自独立的开发空间，独立测试通过后向上交付代码产物。
* **集中集成快照验收**：父任务接收所有交付后，自动触发集成快照并在父任务环境中执行端到端集中验证，杜绝局部完成但集成崩溃。

### 💬 跨会话原生通信通道（Channel）
* **受控直连通信**：前端任务会话与后端任务会话可直接建立 Channel 通信，自主对齐数据结构。
* **告别人肉传话**：前端向后端提需求：“请把刚改的 `/auth/token` 接口字段格式同步给我”，后端会话改完即刻回传契约定义，双方无缝完成联调。


## BOT、模型切换与分层记忆

在「设置 → 执行引擎」选择设备后，分别保存新会话的默认模型与权限、指令验证预算、底层能力模型。普通任务会话、子任务会话、聊天、项目讨论和临时处理可以单独设置权限，也可以跟随设备默认值。影子任务会话的权限始终跟随主会话。修改默认值只影响之后新建的会话和预算。第三方 API 的密钥保存在所选设备上，更换地址会清除原密钥。

在聊天列表展开一个 BOT，可以继续之前的对话。点 BOT 旁的 **＋** 新建一条独立聊天，创建页会预选这个 BOT，你可以继续选择执行引擎和模型。

新建聊天或任务时，所选权限从首条消息起生效。已有会话中更改权限会直接保存，各设备同步最后一次保存的选择。正在执行的任务从下一轮开始使用新权限，当前审批仍需单独确认。

创建和编辑项目无需分配 BOT。新建任务会话时，可以选择项目所在设备上任一可用的 BOT。同一个 BOT 可以用于多条个人聊天和任务会话。项目讨论和任务会话始终留在各自的项目中。

<p align="center">
  <img src="resources/roles-memory.svg" alt="BOT、模型切换与分层记忆" width="100%">
</p>

### 🔄 在会话中切换 BOT 与模型
* **切换 BOT** 可以更换职责与工作规则，保留已有的会话记录。
* **自由切换底层模型**：支持在 Codex、Claude Code、OpenClacky 等主流 AI 运行环境之间自由切换。架构论证选强推理模型，大批量搬运代码切高性价比模型。

### 🧠 三层精准记忆架构
* **L1 全局偏好记忆 (Global Preferences)**：跨所有项目与任务全局生效，记录用户个人的编码风格、技术选型铁律与禁忌。
* **L2 项目级长期记忆 (Project Context)**：当前项目内所有 Task 共享，沉淀核心模块边界与业务设计原则，新任务无需从头解释背景。
* **L3 任务级工作记忆 (Task Memory)**：单个任务执行期的临时上下文与即时决策，任务完成后归档，永不污染其他任务。


## Artifacts 资料管理与安全物化

生成文件时，Agent 先调用 `corptie_artifact_stage` 申请当前会话的暂存位置，写完并关闭文件后，用 `source: {type: "file", file_id}` 和稳定的 `idempotency_key` 调用 `corptie_artifact_create` 或 `corptie_artifact_publish_version`。更新已有私有文档时保留原制品 ID、引用和预期版本。使用回执中的 `link` 打开固定版本。同一次交付重试时沿用相同参数和文件引用。若执行环境无法写入主机暂存位置，应明确报告限制。

成功交付后，后端会清理对应的暂存文件。写入冲突时保留暂存文件，刷新版本后可重试。Mac 手动导入会保留选中的原文件。Mac、iPhone 和 iPad 可对有导出权限的 PDF、DOCX、XLSX 和 PPTX 点“系统预览”。远端大图点“加载原图”才会传输完整文件。桌面端可选择“导出此版本”，也可以对支持的文件选择“保存并打开…”，选址后用本机默认应用打开副本。本机编辑不会写回主机或发布新版本。iPhone 和 iPad 可在“更多”中导出到“文件”或打开系统分享面板。

**登录同一账号的在线设备会自动连接。** Mac 和 Windows 互相接入，iPhone 和 iPad 自动连接账号下的在线电脑，无需逐台开启共享、勾选设备或指定访问目录。更新 Cloud、客户端和目标主机后，新旧操作连接均可按目标电脑当前用户的权限管理项目、会话、资源、工作区文件、自动化、Worktree 和主机设置。已配对设备无需重新配对。退出账号或移除设备会关闭对应的云端连接。独立的局域网配对可单独撤销。

要查看任务会话里的项目文件，在 Mac 的会话“更多”、iPhone 和 iPad 的会话详情或 Windows 的“关联信息”中选“工作区文件”。可信操作连接可直接浏览目标主机的任务会话工作区。读取仅限当前活动的 Git Worktree，每页最多 128 项，单个文件上限 4 MiB。隐藏路径和符号链接不可读。脚本等文件不会自动启动。消息里的文件链接继续按原消息单独校验，无需授予整个工作区的访问权。

短文本使用 `source: {type: "text", text}`。仅无磁盘文件的小型内存图片可使用 `source: {type: "image", base64}`。两者上限均为 256 KiB。各端需同步升级。导出使用 `export_chunk` 按固定版本和偏移量分段读取，每段最多 768 KiB。后续请求携带首段返回的 SHA-256，客户端完整校验后才提供文件。中断后可重新选择导出。

代码属于 Git，而设计草稿、接口文档、敏感临时数据不宜污染仓库。Corptie 建立了独立的 Artifacts 分层管理体系：

<p align="center">
  <img src="resources/artifacts-architecture.svg" alt="Artifacts 资料管理与分层架构" width="100%">
</p>

* **分层管理作用域**：
  * **Project 层级 Artifacts**：面向项目全局的只读参考资料，如系统架构设计书、PRD、接口规范，供所有任务和会话调阅。
  * **Task 层级 Artifacts**：面向当前任务私有的中间交付物，如重构方案明细、单次覆盖率报告、调试日志，独立保留演进历史。
* **安全物化机制 (Materialize)**：
  * 平时资料统一保存在 Corptie 本地托管存储中，不占用代码目录；
  * 仅当本地编译器或测试脚本明确需要读取时，才安全物化至受忽略的 `.corptie/artifacts/` 目录；
  * 绝不进入 Git 历史，任务结束后自动安全回收，保持源码仓库绝对纯粹。


## 自动化唤醒与苹果生态随身接续

### ⏰ 长任务自动唤醒（无需守着终端）
* **主动休眠**：执行长时间的大型构建、测试套件或持续集成任务时，AI 会话自动休眠，不空耗算力与 Token 轮询。
* **事件唤醒**：配置进程监控或自动化条件，任务完成、退出或遇到报错时，系统立即唤醒会话继续下一步工作。

### 📱 苹果全家桶移动端支持（Mac 执行，移动端接续）
重度编译与推理在桌面端运行，移动端提供无缝的随身跟进与控制体验：
* **随身掌控**：在 iPhone 或 iPad 上实时查看任务进度、查阅代码 Diff、发送文字/图片截图指导修改、停止异常任务。
* **安全灵活的双连接模式**：
  * **局域网配对**：在工位通过扫码直接与 Mac 建立高速本地连接，零延迟即时交互。
  * **Cloud 远程连接**登录同一账号后自动发现在线电脑，通信内容端到端加密。
* **状态即时触达**：任务完成、遭遇阻碍或需要审批时，移动端即时推送通知，点击直达会话。

</details>

## 源码运行与开发

### 编译依赖
* Node.js 22.13+（支持内置 `node:sqlite`）
* Swift 6 工具链
* Rust / Cargo
* Python 3
* （可选）移动端开发需要 Xcode 及对应调试证书

### 一键开发命令
项目根目录提供了便捷的 `Makefile` 指令：

```sh
# 安装依赖并构建原生模块
npm ci --prefix apps/backend
npm --prefix apps/backend run build:native

# 启动开发环境（自动启动后端服务与 macOS App）
make dev

# 修改代码后重新编译并重启开发 App
make restart

# 运行后端单元测试
make test

# 部署并调试移动端（iPhone / iPad）
make mobile
# 如有多台设备可指定设备：make mobile DEVICE="设备名或UDID"
```

macOS 开发版需要 Apple Silicon 和有效的 Apple Development 证书。默认由 `codesign` 签名。如果无法唯一确定签名身份，请将所选证书的完整名称或指纹设为 `CORPTIE_APP_SIGNING_IDENTITY`。签名失败时不会改用临时签名。

`make dev` 和 `make restart` 都运行签名的 **Corptie Development**，由 App 启动后端。首次运行会下载并校验项目固定版本的 Node。开发版默认在 `/Volumes/T9/CorptieData/development-launcher` 共享 `runtime/node/bin/node`，各工作树使用独立的应用副本、端口、偏好和数据。可通过 `CORPTIE_DEVELOPMENT_RUNTIME_ROOT` 指定另一处外接卷目录，所有工作树应使用同一位置。避免直接运行 `.build` 中的裸程序。开发版初次访问受保护资源时可能需要单独授权。

更多开发脚本与高级配置说明，可查阅 [Makefile](Makefile) 与 [scripts](scripts) 目录。


### Windows x64 桌面安装包

安装 Corptie-Setup-版本号-x64.exe 后，从开始菜单打开 Corptie。用普通 Windows 账户启动，应用管理本机后端。首次使用请打开「设置 → 执行引擎 → 登录 Codex」，在浏览器完成官方授权。回到应用，在会话侧栏选择「新建本机项目」，选择项目文件夹，再从项目新建任务会话并选择角色。应用退出后再次打开，继续使用同一份本机数据。

使用 SSH 时，在 Mac 添加一次主机，以后每次启动都会自动尝试连接所有已保存的主机。失败后停止，可手动重试。本次手动断开会保持到下次启动。其他已连接设备可以通过 Mac 操作当前在线的 SSH 工作区。转接与直连使用同一套业务权限和目标主机设置，无需再授权。断开工作区后停止转接。

Windows 的 Cloud 连接无需安装 SSH。使用 SSH 接入 Windows 时，先安装并启动 OpenSSH Server，首次使用在设备设置中点“配置 OpenSSH”，系统可能要求管理员确认并重启 SSH 服务。Windows 应用退出后本机后端停止。可另行启用“停机只读浏览”，仅浏览指定的本地固定 NTFS 目录。生产数据保存在 %USERPROFILE%\AppData\Local\Corptie\SSHHost\backend，开发环境使用 backend-dev。升级前退出 Corptie。卸载保留账户数据和安装时备份的原程序。

#### 构建整包

在 Windows x64 上使用签名的 Node.js 24、Rust MSVC 和 Visual Studio C++ 构建工具。设置 CORPTIE_MAKENSIS 为 NSIS 编译器绝对路径，CORPTIE_WINDOWS_TOOLS 指向含有 git\cmd\git.exe 的 MinGit 和含有 python\python.exe、psutil 的嵌入式 Python 所在的目录，保留各自的许可证。CORPTIE_ELECTRON_ZIPS 可指向与锁文件版本相符的 Electron 压缩包目录。用普通用户的开发人员 PowerShell 从仓库根目录运行以下命令。

~~~powershell
npm.cmd ci --prefix apps/backend --include=optional
npm.cmd --prefix apps/backend run build:native
npm.cmd ci --prefix apps/desktop --include=optional
npm.cmd --prefix apps/desktop run package:win
~~~

构建器将客户端、共用后端、Windows 原生模块、Codex 和运行依赖封装到同一个安装程序，在终端输出路径。只使用该安装程序交付和验收。独立后端目录仅用于构建和诊断。

在「设置」中管理执行引擎、角色、MCP 服务、代理、网关和全局记忆。角色关联与会话授权分别管理。打开会话详情，在「会话能力」中启用或关闭技能和 MCP。在支持多设备的设置页，选择目标设备即可修改该主机的设置。

使用 Windows Computer Use 时，请在当前桌面账户下安装官方 Codex 应用并启动 Corptie。内置服务从该账户的 Microsoft Store 安装包加载桌面组件。操作前按系统提示授权。应用列表查询只返回名称匹配状态，无法证明 Fusion 360 已完成建模。Windows 暂不支持受限 POSIX 条件脚本。

## 开源协议

本项目采用 [Apache-2.0](LICENSE) 协议开源。
