<p align="center">
  <img src="apps/macos/Sources/CopetsMac/Resources/AppIcon.png" alt="Corptie app icon" width="80">
</p>

<h1 align="center">Corptie</h1>

<p align="center">
  A self-improving, efficient way to work with agents.
</p>

<p align="center">
  <a href="https://github.com/soapjk/corptie/releases"><strong>Download</strong></a> · <a href="#get-started">Install</a>
  ·
  <a href="README.md">简体中文</a>
</p>

Corptie lets coding agents build on what your project has learned. Split work into tasks on your Mac, then check progress or reply from your iPhone or iPad.

## What you get

- **Project memory.** Save a convention once so future task sessions can use it.
- **Super Agent mode.** Split a request into subtasks, develop each in its own Git worktree, and review the changes together.
- **Direct collaboration.** One session can ask another about an API without you relaying messages.
- **Long-running tasks.** Resume a session when a build or test process exits.
- **Token usage.** In Settings → Token usage, select a device and compare providers for today or the last 7 or 30 days. Recording starts when that device upgrades. Totals use its time zone and include only visible, finished turns. Turns without reported usage count toward coverage only.

## Get started

The desktop app requires an **Apple Silicon Mac running macOS 14 or later** and at least one authenticated Codex, Claude Code, or OpenClacky runtime.

1. Install Corptie from [GitHub Releases](https://github.com/soapjk/corptie/releases) and check that your chosen AI runtime is available.
2. Create a Project, link your local project folder, and select a BOT. Enable skills and MCP tools for each session as needed.
3. Discuss the work, create a Task with a clear goal and acceptance criteria, and start a session.
4. Review results and code changes, then merge. Continue following up on mobile as needed.

For personal chats, expand a BOT to revisit its conversations or select **+** beside its name to start a separate chat. Project discussions and task sessions stay in their project, even when they use the same BOT.

Permissions selected when creating a chat or task apply from the first message. Later changes save directly, and all devices sync the last saved choice. Changes during a turn apply to the next turn. Pending approvals still require a separate decision.

Project execution and artifacts stay on your Mac by default. Model requests and enabled external tools use the network according to their configuration.

## iPhone and iPad

**Run on your Mac. Continue on mobile.** Connect to your Mac to:

- Browse projects, tasks, and live conversations; send messages and images or stop the current run.
- Create and manage Projects and Tasks, consult artifacts and memories, and check automation status.
- Manage Worktrees, review integration plans, commit, sync, merge, and push to GitHub.
- Receive task status notifications and open the relevant session.

Choose how to connect:

- **Local network pairing:** Generate a QR code in your Mac's device access settings, scan it on mobile, and approve the request on your Mac.
- **Cloud remote access:** Sign in to the same Corptie Cloud account on both devices and enable remote access on your Mac to connect over the internet. Communication is end-to-end encrypted.

Your Mac must stay running and reachable. Some settings and management actions still require the Mac. Instant notifications are not guaranteed while the mobile app is suspended. See release notes for mobile installation availability, or [install from source](#run-from-source).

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

## License

[Apache-2.0](LICENSE)
