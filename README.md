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

连通你所有的终端设备,服务器和Agent订阅,用最高效率的方式推进所有工作.

![Corptie](.corptie/artifacts/readme-hero.png)

 
## 主要功能

- **分层记忆机制**: 按照全局BOT项目会话分层设计的记忆机制, 最大程度减少上下文污染的同时让模型能了解更多背景.
- **Super 模式**: 一种全新的agent运行模式. 通过立即新建影子会话以及派发子任务的方式,让用户所有的交互都会被模型立刻处理，而无需等待前一个任务完成.
- **跨会话协作**: 所有的会话之间可以通过特定的通信接口直接进行交互，而无需用户搬运复制上下文。
- **计划任务**: 完全融入在模型的任务处理中，任何需要长时间等待外部工具运行，都会灵活地使用计划任务的方式减少模型占用.
- **多设备互联**: 在用户授权的前提下，所有安装corptie的设备都可以互相访问，并直接向对应设备上的会话发送指令以及其他任务corptie功能. 体验无限接近直接本地使用.
- **丰富的交互式消息**: 交互式消息组件使得模型回复可以使用可交互式的图形化,消息正文内嵌的可调整滑块

### 其他小功能
* 侧栏实时展示着命中记忆, 绘画产物管理, macOS原生UI框架接近120Hz的刷新率, 会话独立worktree的主分支跟踪自动跟踪功能, 自动清理过时会话功能, 性能分析工具, 快捷的模型推理强度切换, 始终置顶的悬浮小窗功能...

## 支持列表

<p>
  <kbd><sub><img src="https://raw.githubusercontent.com/steipete/CodexBar/4fe80b9893462a85ea3a472f76afdcba2d913a27/Sources/CodexBar/Resources/Brand-ProviderIcon-codex.png" alt="" width="16" height="16" /></sub> Codex</kbd>&nbsp;<kbd><sub><img src="https://raw.githubusercontent.com/lobehub/lobe-icons/c71762f85b4eb965f369de91a1063cd5cebbd623/packages/static-svg/icons/claude-color.svg" alt="" width="16" height="16" /></sub> Claude Code</kbd>
  <kbd><sub><img src="https://raw.githubusercontent.com/clacky-ai/openclacky/fe77922f2ccdb60aaa7ef2b72e130bbe2fa542b9/lib/clacky/web/favicon.svg" alt="" width="16" height="16" /></sub> OpenClacky</kbd>&nbsp;<kbd><sub><img src="https://raw.githubusercontent.com/lobehub/lobe-icons/c71762f85b4eb965f369de91a1063cd5cebbd623/packages/static-svg/icons/antigravity-color.svg" alt="" width="16" height="16" /></sub> Antigravity</kbd>
</p>

* macOS, iOS, iPadOS, Windows
* Codex, Claude Code, antigravity

## 安装
[直接下载安装包](https://github.com/soapjk/corptie/releases)

## 使用指南
* 尽管corptie已经设计的非常容易上手. 安装后corptie会有一个初始默认BOT，有任何软件使用的问题直接问他就可以了.


## 开源协议

本项目采用 [Apache-2.0](LICENSE) 协议开源。
