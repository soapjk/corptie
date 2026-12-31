<p align="center">
  <img src="apps/macos/Sources/CopetsMac/Resources/AppIcon.png" alt="Corptie app icon" width="80">
</p>

<h1 align="center">Corptie</h1>

<p align="center">
  <a href="https://github.com/soapjk/corptie/stargazers"><img src="https://img.shields.io/github/stars/soapjk/corptie?style=flat&amp;label=%E2%98%85&amp;color=08C" alt="GitHub Stars" /></a>
  <a href="https://github.com/soapjk/corptie/releases"><img src="https://img.shields.io/github/downloads/soapjk/corptie/total?style=flat&amp;color=4c1" alt="Download" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-08C?style=flat" alt="Apache-2.0" /></a>
  <img src="https://img.shields.io/badge/macOS%20%7C%20Windows%20%7C%20iPadOS%20%7C%20iOS-4493F8?style=flat-square" alt="macOS · Windows · iPadOS · iOS" />
</p>

<p align="center">
  <a href="https://github.com/soapjk/corptie/releases"><strong>Download</strong></a> · <a href="#get-started">Install</a>
  ·
  <a href="README.md">简体中文</a>
</p>

<h2 align="center">A self-improving, efficient way to work with agents.</h2>

Corptie lets coding agents build on what your project has learned. Split work into tasks on your Mac, then check progress or reply from your iPhone or iPad.

## What you get

- **Project memory.** Save a convention once so future task sessions can use it.
- **Super Agent mode.** Split a request into subtasks, develop each in its own Git worktree, and review the changes together.
- **Direct collaboration.** One session can ask another about an API without you relaying messages.
- **Long-running tasks.** Resume a session when a build or test process exits.
- **Device selection.** Choose one, several, or all devices in the window selector. The workspace, archive, resources, automations, and Worktrees show content from the selected devices. Each entry stays bound to its source. Pick a project or session to target a new item. Losing a connection or grant never redirects an operation to the local host. Account, appearance, and device setup remain accessible.
- **Token usage.** In Settings → Token usage, select a device and compare providers for today or the last 7 or 30 days. Recording starts when that device upgrades. Totals use its time zone and include only visible, finished turns. Turns without reported usage count toward coverage only.

## Get started

<p>
  <kbd><sub><img src="https://raw.githubusercontent.com/steipete/CodexBar/4fe80b9893462a85ea3a472f76afdcba2d913a27/Sources/CodexBar/Resources/Brand-ProviderIcon-codex.png" alt="" width="16" height="16" /></sub> Codex</kbd>&nbsp;<kbd><sub><img src="https://raw.githubusercontent.com/lobehub/lobe-icons/c71762f85b4eb965f369de91a1063cd5cebbd623/packages/static-svg/icons/claude-color.svg" alt="" width="16" height="16" /></sub> Claude Code</kbd>
  <kbd><sub><img src="https://raw.githubusercontent.com/clacky-ai/openclacky/fe77922f2ccdb60aaa7ef2b72e130bbe2fa542b9/lib/clacky/web/favicon.svg" alt="" width="16" height="16" /></sub> OpenClacky</kbd>&nbsp;<kbd><sub><img src="https://raw.githubusercontent.com/lobehub/lobe-icons/c71762f85b4eb965f369de91a1063cd5cebbd623/packages/static-svg/icons/antigravity-color.svg" alt="" width="16" height="16" /></sub> Google Antigravity</kbd>
</p>

The desktop app requires an **Apple Silicon Mac running macOS 14 or later** and at least one authenticated Codex, Claude Code, or OpenClacky runtime.

1. Install Corptie from [GitHub Releases](https://github.com/soapjk/corptie/releases) and check that your chosen AI runtime is available.
2. Create a Project and link your local project folder. Enable skills and MCP tools for each session as needed.
3. Discuss the work, create a Task with a clear goal and acceptance criteria, and select an available BOT on the host to start a session.
4. Review results and code changes, then merge. Continue following up on mobile as needed.

For personal chats, expand a BOT to revisit its conversations or select **+** beside its name to start a separate chat. Project discussions and task sessions stay in their project, even when they use the same BOT.

Permissions selected when creating a chat or task apply from the first message. Later changes save directly, and all devices sync the last saved choice. Changes during a turn apply to the next turn. Pending approvals still require a separate decision.

Project execution and artifacts stay on your Mac by default. Model requests and enabled external tools use the network according to their configuration.

### Project task session automation

Open **Edit Project → Task session automation** on Mac, iPhone or iPad and save either switch independently. Both default to off. The project host skips sessions without a reliable, current summary.

- **Automatically clean up sessions** uses the same criteria as **Clean Up Completed Sessions** in the project menu. The switch controls automatic deletion only. With it off, review the reasons, deselect sessions and confirm manually. You have five seconds to undo a manual submission. Cleanup **permanently deletes the session history, dedicated worktree and local branch**.
- **Automatically continue** checks every 2 minutes. If the model stops early and the next authorized step is clear, Corptie continues in the same task session at most once per step. It respects decisions awaiting user input, manual pauses and verification limits. A failed send is never automatically resent.

The project host checks completed task sessions at startup and every 10 minutes, even when automatic cleanup is off. Opening **Clean Up Completed Sessions** shows existing results and starts missing reviews and missing or expired worktree checks. The sheet shows progress and updates after each batch. Recommended sessions are selected by default until you edit the selection. You can deselect any session or add others that passed the safety checks. Closing the sheet leaves checks running on the host.

The host uses the last meaningful turn. It skips empty turns only when they completed normally on the current binding with healthy sync. The background model reviews each project in batches using titles, summaries and excerpts from the first request, latest request and final reply. If a summary suggests more verification and auto-advance is not handling the session, the model checks whether the user requested it or delivery requires it. It reviews each summary once per policy version. Finished one-off tasks, fixes, investigations and questions can be recommended. Ongoing discussions, unresolved issues, pending decisions and important reference material are kept. A missing or failed review never selects a session by default or authorizes automatic deletion.

Checklists are optional and must be complete when present. Pinned sessions, attached artifacts and remaining child tasks prevent cleanup. The 30-minute wait starts at the latest reply, end of execution or checklist update and survives restarts. The dedicated worktree must be clean and its commit included in the project's maintenance branch. The host checks the current Git state at deletion time. A worktree can be behind the maintenance branch or have a newer commit that has already been merged. New messages or a different deletion target cancel cleanup.

The host never waits for a device to connect or confirm. Manual cleanup skips drafts and pending sends on the current client. Automatic cleanup runs even when all clients are offline and does not check their drafts. Save anything you need first.

Manual cleanup of completed sessions requires support on both client and host. Update the indicated endpoint if prompted. Explicit bulk deletion keeps its existing selection and safety checks.

### Deleting a task session

After confirming that the target branch contains the conflict resolution, Corptie automatically removes the temporary conflict resolution session. It stops processes under your account whose working directory is the dedicated worktree or a subfolder, then removes the temporary branch and worktree, including Git-ignored files. Keep important data elsewhere. Corptie preserves the worktree if another session shares it or if it contains uncommitted code changes or unmerged commits.

During deletion the session disappears from lists and search. If deletion fails, the session returns to the list marked **Deletion failed** and can be found by title. Use the existing delete action to review the current state or resume partial cleanup. History and messaging remain unavailable.

Save your work before choosing **Stop processes and delete**. Corptie checks which processes under your account use the dedicated worktree or a subfolder as their current working directory. This includes processes started by other apps and those that enter after confirmation. Corptie requests a normal exit first, then forces remaining occupants to stop. It keeps the worktree if it cannot verify the directory, process start time, or permission to stop the process.

## iPhone and iPad

**Run on your Mac. Continue on mobile.** Connect to your Mac to:

- Browse projects, tasks, and live conversations; send messages and images or stop the current run.
- Create and manage Projects and Tasks, consult artifacts and memories, and check automation status.
- Manage Worktrees, review integration plans, commit, sync, merge, and push to GitHub.
- Receive task status notifications and open the relevant session.

Choose how to connect:

- **Local network pairing:** Generate a QR code in your Mac's device access settings, scan it on mobile, and approve the request on your Mac.
- **Cloud remote access** connects online computers automatically when you sign in to the same account. Traffic is encrypted end to end.

Your Mac must stay running and reachable. Some settings and management actions still require the Mac. Instant notifications are not guaranteed while the mobile app is suspended. See release notes for mobile installation availability, or [install from source](#run-from-source).

## Viewing files

On Mac, iPhone and iPad, choose Quick Look for an exportable PDF, DOCX, XLSX or PPTX version. Select Load Original to fetch a large remote image. On desktop, Save and Open writes a separate copy to a location you choose. Edits to that copy stay on your device.

**Devices signed in to the same account connect automatically.** Macs and Windows PCs can connect to one another. iPhone and iPad connect to all online computers on the account. After updating Cloud, clients and hosts, existing and new connections can manage projects, sessions, resources, workspace files, automations, Worktrees and host settings with the access of the signed-in desktop user. Forwarded SSH workspaces use the same permissions and settings as a direct connection to the target. Existing pairings remain valid. Signing out or removing a device ends the corresponding Cloud connection. You can revoke independent LAN pairings separately.

Open Workspace Files from the task session menu on Mac, the conversation details on iPhone or iPad, or the inspector on Windows. Trusted devices can browse task workspaces directly. Each request is confined to the active Git Worktree, with 128 entries per page and a 4 MiB limit per file. Hidden paths and symbolic links are excluded. File links in messages use the original message authorization independently.

## Run from source

Install Node.js 22.13+, Swift 6, Rust / Cargo, and Python 3. Mobile builds also require Xcode and device signing.

```sh
npm ci --prefix apps/backend
npm --prefix apps/backend run build:native
make dev
```

After code changes, rebuild and restart the development app:

```sh
scripts/dev-rebuild-restart.sh
```

The macOS development app requires Apple Silicon and a valid Apple Development certificate. If `codesign` cannot select a unique identity, set `CORPTIE_APP_SIGNING_IDENTITY` to the certificate's full name or fingerprint. Launch stops if signing fails.

Both `make dev` and `make restart` run the signed **Corptie Development** app, which starts its own backend. The first launch downloads and verifies the pinned Node release. Worktrees share `runtime/node/bin/node` under `/Volumes/T9/CorptieData/development-launcher`, with separate app copies, ports, preferences and data. To use another external volume, set `CORPTIE_DEVELOPMENT_RUNTIME_ROOT` to the same `/Volumes/...` directory across worktrees. Avoid running the raw SwiftPM executable. The development app may need permission on first access to protected resources.

To install the mobile development app, connect and unlock your iPhone or iPad, sign in to Xcode, trust the Mac, and enable Developer Mode:

```sh
make mobile
# Select a device by name or UDID; add TEAM=your-team-id if needed
make mobile DEVICE="device-name-or-UDID"
```

See [Makefile](Makefile) and [scripts](scripts) for more commands. The mobile project is in [apps/ipad](apps/ipad).

## Windows x64 desktop installer

Run Corptie-Setup-VERSION-x64.exe and open Corptie from Start as an ordinary desktop user. Corptie starts and stops its local backend. Sign in to Codex from Settings → Execution engines. Finish authorization in your browser. In the conversations sidebar, create a local project, bind a folder, then choose a role when creating a TaskSession.

Add each SSH host once on Mac. At launch, the app attempts each saved connection once. If it fails, you can retry manually. A manual disconnect lasts until the next launch. Other connected devices can use live SSH workspaces through the Mac until the workspace disconnects.

Cloud connections to Windows require no SSH setup. To use SSH, install and start Windows OpenSSH Server and choose Configure OpenSSH in device settings once. Windows may request administrator confirmation and restart SSH. Closing the app stops the backend. Optional offline browsing stays read-only and limited to selected folders on fixed NTFS drives. The production and development data directories are backend and backend-dev under %USERPROFILE%\AppData\Local\Corptie\SSHHost. Quit Corptie before upgrading. Uninstalling retains account data and previous program backups.

### Building the installer

Use signed Node.js 24, Rust MSVC and Visual Studio C++ build tools on Windows x64. Set CORPTIE_MAKENSIS to the absolute compiler path and CORPTIE_WINDOWS_TOOLS to the folder containing MinGit at git\cmd\git.exe and embedded Python with psutil at python\python.exe. Include their licenses. Optionally set CORPTIE_ELECTRON_ZIPS to the directory of the locked Electron archive. Run in a non-elevated developer PowerShell at the repository root.

~~~powershell
npm.cmd ci --prefix apps/backend --include=optional
npm.cmd --prefix apps/backend run build:native
npm.cmd ci --prefix apps/desktop --include=optional
npm.cmd --prefix apps/desktop run package:win
~~~

The resulting installer contains the desktop client, shared backend, native modules, Codex and runtime dependencies. Use that executable for delivery and acceptance. The backend-only directory is a build intermediate.

Manage engines, roles, MCP servers, proxies, gateway bots and global memory in Settings. Role assignments and session permissions are independent. Use the session inspector to toggle skills and MCP servers. Choose the target device on multi-device settings pages to edit its settings.

For Computer Use, install the official Codex app from the Microsoft Store under your current desktop account. Open Corptie in that desktop session and approve access when prompted. The status query only reports application name matches. It cannot establish that Fusion 360 modeling works. Restricted POSIX condition scripts are unavailable on Windows.

## License

[Apache-2.0](LICENSE)
