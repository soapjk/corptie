import CorptieClientCore
import AppKit
import Foundation
import os
import SwiftUI
import CorptieConversation

private let firstRunLogger = Logger(subsystem: "com.corptie.mac", category: "FirstRunSetup")

// Progress of the rare on-startup schema upgrade, read from /health while the
// launch page is visible. The steady state has no migration and emits nothing.
struct SchemaMigrationProgress: Decodable, Equatable {
    let active: Bool
    let phase: String?
    var step: String? = nil
    var progressSeq: Int? = nil
    let completed: Int
    let total: Int

    var fraction: Double {
        guard total > 0 else { return 0 }
        return Double(completed) / Double(total)
    }

    @MainActor var phaseLabel: String {
        switch phase {
        case "backup": return step == "quick_check" ? L10n("正在校验数据库备份") : L10n("正在备份数据库")
        case "schema": return L10n("初始化数据结构")
        case "project", "work": return L10n("升级工作区数据")
        case "memory": return L10n("升级记忆数据")
        case "routing": return L10n("升级会话路由")
        case "items": return L10n("升级消息数据")
        case "pipeline": return L10n("升级事件管线")
        case "repair": return L10n("修复历史数据")
        case "finalize": return L10n("完成升级")
        default: return L10n("升级数据库")
        }
    }
}

struct BackendHealthSnapshot: Decodable {
    let stateReadable: Bool
    var storeReady: Bool?
    let schemaMigration: SchemaMigrationProgress?
}

enum CorptieBrandAssets {
    // Copied SwiftPM resources are loaded by URL, rather than asset-catalog
    // lookup. Decode once, including when the page redraws during a check.
    static let appIcon: NSImage? = AppResourceBundle.bundle.url(forResource: "AppIcon", withExtension: "png")
        .flatMap { NSImage(contentsOf: $0) }
}

struct FirstRunProvider: Decodable, Identifiable {
    let id: String
    let name: String
    let path: String
    let executable: Bool
    let enabled: Bool
    let checkState: String
    let message: String?
    var environment: ProviderRuntimeEnvironment? = nil
    var errorCode: String? = nil
    var accounts: ProviderAccountsProjection? = nil
    var runtime: ProviderRuntimeSettingsProjection? = nil
    var lastCheckedAt: String? = nil
    var program: ProviderProgramInventory? = nil
}

struct ProviderProgramInventory: Decodable, Equatable {
    struct Candidate: Decodable, Equatable, Identifiable {
        let id: String
        let path: String
        let resolvedPath: String
        let sources: [String]
        let version: String?
        let state: String
        let prerelease: Bool
    }
    struct Running: Decodable, Equatable, Identifiable {
        let profileId: String
        let path: String
        let pid: Int?
        let initialized: Bool
        var id: String { profileId }
    }
    let mode: String
    let recommendedPath: String
    let adoptedPath: String
    let model: String
    var effectiveModel: String? = nil
    let candidates: [Candidate]
    let running: [Running]
}

struct ProviderRuntimeEnvironment: Decodable, Equatable {
    struct Option: Decodable, Equatable, Identifiable {
        let mode: String
        let title: String
        let home: String
        var id: String { mode }
    }
    let profileId: String
    let mode: String
    let home: String
    let revision: Int
    let options: [Option]
    let canImportAuthentication: Bool
}


struct FirstRunStatus: Decodable {
    var providers: [FirstRunProvider]
    let completed: Bool
    let hasProjects: Bool
    var defaultProviderId: String?
    let assistantSessionId: String?
    let projectSessionId: String?

    var canContinue: Bool { providers.contains { $0.enabled && $0.executable } }

    static func requiresSetup(_ status: FirstRunStatus?) -> Bool {
        status?.completed != true
    }
}

/// Import every discovered source even if another source fails.
@MainActor
enum FirstRunAccountImport {
    static func importAll(_ sources: [DiscoveredAccountSource],
                          using operation: (DiscoveredAccountSource) async throws -> Void) async -> Int {
        var failures = 0
        for source in sources {
            do { try await operation(source) }
            catch { failures += 1 }
        }
        return failures
    }
}

struct ProviderProgramChoice: Identifiable {
    let path: String
    let version: String?
    let sources: [String]
    let recommended: Bool
    let prerelease: Bool
    var id: String { path }

    static func rows(program: ProviderProgramInventory?, selectedPath: String,
                     addedPaths: [String] = []) -> [Self] {
        var rows: [Self] = []
        for candidate in program?.candidates ?? [] where !rows.contains(where: { $0.path == candidate.path }) {
            rows.append(Self(path: candidate.path, version: candidate.version, sources: candidate.sources,
                recommended: candidate.path == program?.recommendedPath, prerelease: candidate.prerelease))
        }
        for path in [program?.recommendedPath ?? "", program?.adoptedPath ?? "", selectedPath] + addedPaths
            where !path.isEmpty && !rows.contains(where: { $0.path == path }) {
            rows.append(Self(path: path, version: nil, sources: [], recommended: path == program?.recommendedPath, prerelease: false))
        }
        // Recommendation comes from backend discovery/version ordering, never path sorting.
        return rows.filter(\.recommended) + rows.filter { !$0.recommended }
    }
}

// Only startup/reconnect and explicit actions refresh this small projection.
// The main tab tree is not mounted behind the first-run page.
@MainActor
struct FirstRunSetupRoot<Content: View>: View {
    @ViewBuilder let content: () -> Content
    private let loadHealth: @MainActor () async throws -> BackendHealthSnapshot
    private let loadStatus: @MainActor () async throws -> FirstRunStatus
    private let onSetupRequired: @MainActor () -> Void
    @State private var storeReady = false
    @State private var retryGeneration = 0
    @State private var reachable = false
    @State private var diagnostics: String?
    @State private var expandedDiagnostics = false
    @State private var status: FirstRunStatus?
    @State private var error: String?
    @State private var busy = false
    @State private var migration: SchemaMigrationProgress?
    /// Onboarding owns the same draft-backed form as Settings. Every card edit
    /// is staged here and submitted through one `/first-run/settings` save.
    @State private var providerDraft = ProviderSettingsDraft()
    @State private var didAutoPrepare = false
    @State private var expandedProviderID: String?

    init(initialStatus: FirstRunStatus? = nil,
         loadHealth: (@MainActor () async throws -> BackendHealthSnapshot)? = nil,
         loadStatus: (@MainActor () async throws -> FirstRunStatus)? = nil,
         onSetupRequired: @escaping @MainActor () -> Void = {},
         @ViewBuilder content: @escaping () -> Content) {
        self.content = content
        self.onSetupRequired = onSetupRequired
        self.loadHealth = loadHealth ?? { try await FirstRunSetupAPI.request(.health) }
        self.loadStatus = loadStatus ?? { try await FirstRunSetupAPI.request(.status(launch: true)) }
        _status = State(initialValue: initialStatus)
        let draft = ProviderSettingsDraft()
        if let initialStatus { draft.receive(initialStatus) }
        _providerDraft = State(initialValue: draft)
    }

    private var canEnter: Bool {
        guard status != nil else { return false }
        return providerDraft.canEnterFirstRun
    }

    private var needsAccount: Bool {
        providerDraft.providers.contains {
            (providerDraft.values[$0.id]?.enabled ?? $0.enabled)
                && $0.accounts != nil && !providerDraft.hasSpecifiedAccount($0.id)
        }
    }

    var body: some View {
        Group {
            if !FirstRunStatus.requiresSetup(status) {
                content()
            } else if status == nil && error == nil {
                startupLoadingPage
            } else {
                setupPage
            }
        }
        .onChange(of: status?.completed, initial: true) { _, completed in
            if completed == false { onSetupRequired() }
        }
        .task(id: status == nil && error == nil ? retryGeneration : -1) { await pollMigrationProgress() }
    }

    private func pollMigrationProgress() async {
        var recovery = BackendRecovery()
        while !Task.isCancelled, status == nil, error == nil, !storeReady {
            do {
                let health = try await loadHealth()
                guard !Task.isCancelled else { return }
                reachable = true
                if health.stateReadable {
                    storeReady = true
                    perform { try await refresh() }
                    return
                }
                migration = health.schemaMigration
            } catch {
                guard !Task.isCancelled else { return }
                reachable = false
                migration = nil
            }
            switch recovery.observe(now: ProcessInfo.processInfo.systemUptime, reachable: reachable, migration: migration) {
            case .ensureRunning:
                CorptieBackendSupervisor.ensureProductionBackendStarted(recovery: true)
            case .diagnose:
                diagnostics = reachable ? "health=initializing" : "health=unreachable"
                let report = await CorptieBackendSupervisor.captureDiagnostics()
                guard !Task.isCancelled else { return }
                diagnostics = (diagnostics ?? "") + "\n" + report
            case .wait: break
            }
            if diagnostics != nil && !reachable {
                try? await Task.sleep(for: .seconds(3))
            } else {
                try? await Task.sleep(for: .milliseconds(500))
            }
        }
    }

    private var startupLoadingPage: some View {
        VStack(spacing: 20) {
            CorptieLoadingLogo()
                .frame(width: 128, height: 128)
                .accessibilityHidden(true)
            if let diagnostics {
                Text(reachable ? L10n("本地数据准备时间较长") : L10n("本地服务未响应"))
                HStack {
                    Button(L10n("Retry")) {
                        if !reachable {
                            if CorptieAppEnvironment.isDevelopment { CorptieBackendSupervisor.ensureBackendStarted() }
                            else { CorptieBackendSupervisor.ensureProductionBackendStarted(recovery: true) }
                        }
                        self.diagnostics = nil
                        expandedDiagnostics = false
                        retryGeneration += 1
                    }
                    Button(L10n("查看诊断")) { expandedDiagnostics.toggle() }
                    Button(L10n("复制完整诊断")) {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(diagnostics, forType: .string)
                    }
                }
                if expandedDiagnostics {
                    ScrollView { Text(verbatim: diagnostics).font(.caption.monospaced()).textSelection(.enabled) }
                        .frame(maxWidth: 540, maxHeight: 160)
                }
            } else if let migration, migration.active {
                Text(migration.phaseLabel)
                if migration.total > 0 && migration.step != "quick_check" {
                    ProgressView(value: migration.fraction).frame(width: 240)
                    Text("\(migration.completed) / \(migration.total)").font(.caption)
                }
            } else {
                Text(reachable ? L10n("正在准备本地数据…") : L10n("正在启动本地服务…"))
                    .font(.callout)
                    .foregroundStyle(.white.opacity(0.72))
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(LinearGradient(colors: [Color(red: 0.025, green: 0.055, blue: 0.07), .black, Color(red: 0.045, green: 0.03, blue: 0.07)], startPoint: .topLeading, endPoint: .bottomTrailing).ignoresSafeArea())
    }

    private var setupPage: some View {
        VStack(spacing: 0) {
            VStack(spacing: 10) {
                if let icon = CorptieBrandAssets.appIcon {
                    Image(nsImage: icon).resizable().frame(width: 64, height: 64).accessibilityHidden(true)
                }
                Text(L10n("连接执行引擎")).font(.system(size: 28, weight: .semibold))
                Text(L10n("corptie需至少配置一个agent引擎"))
                    .font(.callout).foregroundStyle(.secondary)
            }
            Spacer(minLength: 20)
            if let status {
                FirstRunProviderGallery(draft: providerDraft, busy: busy,
                    defaultProviderID: status.defaultProviderId,
                    expandedProviderID: $expandedProviderID,
                    updated: { _ in Task { try? await refresh() } },
                    save: {
                        perform {
                            try await providerDraft.save()
                            try await refresh()
                            expandedProviderID = nil
                        }
                    })
                    .frame(maxWidth: .infinity, alignment: .center)
            } else {
                VStack(spacing: 10) {
                    ProgressView(L10n("正在准备本地数据…"))
                    if !busy && storeReady { Button(L10n("重试")) { perform { try await refresh() } }.buttonStyle(.corptieAction) }
                }
            }
            Spacer(minLength: 28)
            if let error {
                Label(error, systemImage: "exclamationmark.circle.fill")
                    .font(.callout).foregroundStyle(.red).textSelection(.enabled)
                    .accessibilityLabel(L10nFormat("设置失败：%@", error))
            }
            VStack(spacing: 12) {
                completionHint
                enterButton
            }
            .padding(.bottom, 32)
        }
        .frame(maxWidth: 840, maxHeight: .infinity)
        .padding(16)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .center)
        .background {
            Color(nsColor: .windowBackgroundColor)
                .contentShape(Rectangle())
                .onTapGesture {
                    guard !busy, !providerDraft.isSaving else { return }
                    expandedProviderID = nil
                }
        }
        .accessibilityIdentifier("first-run.configuration")
    }

    private var completionHint: some View {
        Label(L10n(canEnter ? "执行引擎配置已就绪"
                    : needsAccount ? "请先为 Codex 指定账号" : "至少完成一个执行引擎配置才能继续"),
              systemImage: canEnter ? "checkmark.circle.fill" : "info.circle")
            .font(.caption)
            .foregroundStyle(canEnter ? Color.green : (needsAccount ? Color.orange : Color.secondary))
            .multilineTextAlignment(.center)
    }

    private var enterButton: some View {
        Button {
            perform {
                let started = ContinuousClock.now
                try await providerDraft.save()
                let language = AppLanguageController.shared.languageCode.lowercased().hasPrefix("zh") ? "zh-Hans" : "en"
                self.status = try await FirstRunSetupAPI.request(.completeWithAssistant(language: language))
                firstRunLogger.info("Setup saved; presenting main interface duration=\(String(describing: started.duration(to: .now)), privacy: .public)")
            }
        } label: {
            HStack(spacing: 8) {
                if busy { ProgressView().controlSize(.small) }
                Text(busy ? L10n("正在保存配置…") : L10n("进入客户端"))
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 4)
        }
        .buttonStyle(.corptiePrimary)
        .controlSize(.large)
        .keyboardShortcut(.defaultAction)
        .disabled(busy || providerDraft.isSaving || !canEnter)
    }

    private func refresh() async throws {
        let next = try await loadStatus()
        status = next
        providerDraft.receive(next)
        await autoPrepareIfNeeded()
    }

    /// Account discovery/import is local preparation, never a model probe.
    private func autoPrepareIfNeeded() async {
        guard !didAutoPrepare, FirstRunStatus.requiresSetup(status) else { return }
        didAutoPrepare = true
        let accountProviders = providerDraft.providers.filter { $0.accounts != nil }
        guard !accountProviders.isEmpty else {
            providerDraft.stageReadyFirstRunProviders()
            return
        }
        var failures = 0
        for provider in accountProviders {
            do {
                let detected = try await FirstRunSetupAPI.account(provider.id, .discover)
                failures += await FirstRunAccountImport.importAll(detected.discovered ?? []) { source in
                    _ = try await FirstRunSetupAPI.account(provider.id,
                        .importSource(kind: source.kind, path: source.path, accountID: nil))
                }
            } catch { failures += 1 }
        }
        do {
            let next = try await loadStatus()
            status = next
            providerDraft.receive(next)
            providerDraft.stageReadyFirstRunProviders()
        } catch { self.error = error.localizedDescription }
        if failures > 0 {
            self.error = L10n("部分本机登录来源未能导入，其他账号已保留，可通过添加账号重试。")
        }
    }

    private func perform(_ operation: @escaping @MainActor () async throws -> Void) {
        guard !busy else { return }
        busy = true
        error = nil
        Task { @MainActor in
            defer { busy = false }
            do { try await operation() }
            catch {
                let failure = error as NSError
                firstRunLogger.error("Setup action failed domain=\(failure.domain, privacy: .public) code=\(failure.code)")
                self.error = error.localizedDescription
            }
        }
    }

}

/// Only the selected card mounts its editor. The shared card's state and draft
/// survive summary/editor changes; no timers or geometry feedback drive the animation.
struct FirstRunProviderGallery: View {
    let draft: ProviderSettingsDraft
    let busy: Bool
    let defaultProviderID: String?
    @Binding var expandedProviderID: String?
    let updated: (FirstRunProvider) -> Void
    let save: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            ForEach(draft.providers) { provider in
                FirstRunProviderCard(provider: provider, busy: busy || draft.isSaving,
                    scanGeneration: 0,
                    isDefault: defaultProviderID == provider.id, updated: updated,
                    settingsDraft: draft, automaticallyChecksChanges: false, compact: true,
                    presentation: .init(expanded: expandedProviderID == provider.id,
                        expand: { expandedProviderID = provider.id }, save: save))
            }
        }
        .animation(reduceMotion ? nil : .smooth(duration: 0.25), value: expandedProviderID)
    }
}

/// Summary values come from the current draft, rather than a previous reply test.
@MainActor
struct FirstRunProviderSummary {
    let version: String
    let account: String
    let ready: Bool

    init(provider: FirstRunProvider, draft: ProviderSettingsDraft) {
        let value = draft.values[provider.id]
        let path = value?.path ?? provider.path
        let candidate = provider.program?.candidates.first { $0.path == path }
        version = path.isEmpty ? L10n("未找到程序")
            : candidate?.version.map { L10nFormat("版本号：%@", $0) } ?? L10n("版本号：未知")
        let hasProgram = !path.isEmpty && (path == provider.path
            ? provider.executable : candidate?.state == "discovered")
        let hasAccount: Bool
        if let accounts = provider.accounts {
            let selected = accounts.accounts.first { $0.id == value?.accountId }
            account = selected?.displayName ?? L10n("尚未指定账号")
            hasAccount = draft.hasSpecifiedAccount(provider.id)
        } else if let runtime = provider.runtime {
            let source = value?.source ?? runtime.source
            hasAccount = value?.connection != nil || (!runtime.sourceChanged && (["found", "legacy"].contains(runtime.state)
                || runtime.candidates.contains { $0.state == "found" && $0.kind == source?.kind && $0.path == source?.path }))
            if let draft = value?.connection {
                account = URL(string: draft.endpoint)?.host ?? L10n("自定义模型来源")
            } else if let connection = runtime.connection,
                        source?.kind == connection.importKind || source?.id == connection.managedSource.id {
                account = L10n("模型来源")
            } else {
                // Some adapters expose a credential source, not an account identity.
                account = L10n(hasAccount ? "本机登录" : "尚未指定账号")
            }
        } else {
            // No reply probe gates onboarding; an engine without an account or
            // credential concept is configured by its executable alone.
            hasAccount = hasProgram
            account = L10n("本机登录")
        }
        ready = (value?.enabled ?? provider.enabled) && hasProgram && hasAccount
    }
}

@MainActor
enum FirstRunSetupAPI {
    static func account(_ provider: String, _ action: ClientProviderAccountAction) async throws -> ProviderAccountResponse {
        try await ClientHostProviderAccounts.perform(transport: CorptieAppEnvironment.backendTransport,
                                                     provider: provider, action: action)
    }

    static func request<T: Decodable & Sendable>(_ operation: ClientHostSetupRequest) async throws -> T {
        do { return try await operation.perform(using: CorptieAppEnvironment.backendTransport) }
        catch let error as URLError where [.networkConnectionLost, .cannotConnectToHost, .timedOut].contains(error.code) {
            throw NSError(domain: "FirstRunSetupTransport", code: error.errorCode,
                          userInfo: [NSLocalizedDescriptionKey: L10n("无法连接本地服务，请重试。"), NSUnderlyingErrorKey: error])
        }
    }
}

/// Use the system's intrinsic sizing for short configuration content. Only the
/// overflowing presentation scrolls; no measured height is written into state.
struct FirstRunProviderConfigurationViewport<Content: View>: View {
    var allowsNaturalHeight = true
    @ViewBuilder let content: () -> Content

    var body: some View {
        ViewThatFits(in: .vertical) {
            if allowsNaturalHeight {
                content().frame(maxWidth: .infinity, alignment: .leading)
                    .fixedSize(horizontal: false, vertical: true)
            }
            ScrollView(.vertical) {
                content().frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(height: 300)
        }
        .frame(maxHeight: 300, alignment: .top)
        .fixedSize(horizontal: false, vertical: true)
    }
}

struct FirstRunProviderCard: View {
    struct Presentation {
        let expanded: Bool
        let expand: () -> Void
        let save: () -> Void
    }
    let presentation: Presentation?
    /// Settings and onboarding share this one draft-backed form. There is no
    /// onboarding-only immediate-submit path anymore: every edit is staged here
    /// and reaches `/first-run/settings` through the shared save action.
    let settingsDraft: ProviderSettingsDraft
    let provider: FirstRunProvider
    let busy: Bool
    let scanGeneration: Int
    /// Optional shared-form trigger. First-run disables automatic checks and
    /// uses its explicit completion action instead.
    let autoCheckGeneration: Int
    let automaticallyChecksChanges: Bool
    let compact: Bool
    let isDefault: Bool
    let updated: (FirstRunProvider) -> Void
    @State private var showsPrograms = false
    @State private var path: String
    @State private var addedProgramPaths: [String] = []
    @State private var result: FirstRunProvider
    @State private var testing = false
    @State private var error: String?
    @State private var checkGeneration = 0
    @State private var autoCheckDebounce: Task<Void, Never>?
    @State private var environmentMode: String
    @State private var environmentHome: String
    @State private var selectionMode: String
    @State private var checkModel: String
    @State private var scanning = false
    @State private var activeCheckID: String?
    @State private var summaryHovered = false
    @State private var runtimeEditor: ProviderRuntimeEditorState?

    init(provider: FirstRunProvider, busy: Bool, scanGeneration: Int, isDefault: Bool,
         updated: @escaping (FirstRunProvider) -> Void, settingsDraft: ProviderSettingsDraft,
         autoCheckGeneration: Int = 0, automaticallyChecksChanges: Bool = false, compact: Bool = false,
         presentation: Presentation? = nil) {
        self.settingsDraft = settingsDraft
        self.provider = provider
        self.busy = busy
        self.scanGeneration = scanGeneration
        self.autoCheckGeneration = autoCheckGeneration
        self.automaticallyChecksChanges = automaticallyChecksChanges
        self.compact = compact
        self.presentation = presentation
        self.isDefault = isDefault
        self.updated = updated
        let automatic = provider.program.map { !["manual", "controlled"].contains($0.mode) } ?? false
        let initialPath = automatic && !settingsDraft.dirtyIDs.contains(provider.id)
            ? (provider.program?.recommendedPath ?? provider.path)
            : (settingsDraft.values[provider.id]?.path ?? provider.path)
        _path = State(initialValue: initialPath)
        _result = State(initialValue: provider)
        _runtimeEditor = State(initialValue: provider.runtime.map {
            ProviderRuntimeEditorState(runtime: $0, source: settingsDraft.values[provider.id]?.source,
                connection: settingsDraft.values[provider.id]?.connection)
        })
        _environmentMode = State(initialValue: provider.environment?.mode ?? "native")
        _environmentHome = State(initialValue: provider.environment?.home ?? "")
        _selectionMode = State(initialValue: automatic ? "auto" : (provider.program?.mode ?? "manual"))
        _checkModel = State(initialValue: provider.program?.model ?? "")
    }

    private var displayEnabled: Bool { settingsDraft.values[provider.id]?.enabled ?? result.enabled }
    private var hasPendingSettings: Bool { settingsDraft.dirtyIDs.contains(provider.id) }
    private var accountRequired: Bool { result.accounts != nil }
    private var hasAccount: Bool { !accountRequired || settingsDraft.hasSpecifiedAccount(provider.id) }
    private var autoCheckTrigger: Int { autoCheckGeneration + checkGeneration }

    private var selectedAccountName: String? {
        guard let id = settingsDraft.values[provider.id]?.accountId else { return nil }
        return result.accounts?.accounts.first(where: { $0.id == id })?.displayName
    }

    private var available: Bool {
        // Onboarding never runs a reply probe, so configured input is the
        // whole readiness rule there. Settings still shows probe results.
        !testing && resultMatchesSelection && hasAccount
            && (automaticallyChecksChanges ? result.checkState == "available" : true)
    }

    private var resultMatchesSelection: Bool {
        result.path == path && (result.program == nil ||
            (result.program?.model == checkModel && result.program?.mode == selectionMode)) && (result.environment == nil ||
            (result.environment?.mode == environmentMode && result.environment?.home == environmentHome))
    }

    private var selectionKey: String { "\(path)|\(environmentMode)|\(environmentHome)|\(selectionMode)|\(checkModel)" }
    private var controlsBusy: Bool { busy || scanning }

    /// The card reports configuration state. Onboarding deliberately has no
    /// reply test at all, so it never shows probe outcomes; Settings still
    /// reports its automatic check result. No manual test button exists.
    private var statusLabel: String {
        if testing { return L10n("正在后台自动检测…") }
        if !hasAccount { return L10n("请指定账号") }
        if !automaticallyChecksChanges {
            if let name = selectedAccountName { return L10nFormat("已就绪 · 账号：%@", name) }
            return L10n(displayEnabled ? "已就绪" : "可用 · 未启用")
        }
        if hasPendingSettings { return L10n("正在应用配置…") }
        if !resultMatchesSelection { return L10n("配置已更改 · 即将自动检测") }
        if available {
            if let name = selectedAccountName { return L10nFormat("已就绪 · 账号：%@", name) }
            return L10n(displayEnabled ? "已就绪" : "可用 · 未启用")
        }
        switch result.checkState {
        case "missing": return L10n("未找到程序")
        case "failed": return L10n(result.errorCode == "PROVIDER_LOGIN_REQUIRED" ? "请在官方工具中登录" : "自动检测失败")
        default: return L10n("正在准备自动检测…")
        }
    }

    var body: some View {
        Group {
            if let presentation {
                VStack(alignment: .leading, spacing: 10) {
                    if presentation.expanded {
                        cardHeader
                        FirstRunProviderConfigurationViewport {
                            configurationFields
                        }
                        .accessibilityIdentifier("provider.editor." + provider.id)
                    } else {
                        Button(action: presentation.expand) {
                            summary.padding(10)
                                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                                .contentShape(Rectangle())
                        }
                            .buttonStyle(.corptieInline)
                            .onHover { summaryHovered = $0 }
                            .disabled(controlsBusy)
                            .accessibilityIdentifier("provider.summary." + provider.id)
                            .help(L10nFormat("配置 %@", provider.name))
                            .accessibilityLabel(L10nFormat("配置 %@", provider.name))
                    }
                }
                .padding(presentation.expanded ? 12 : 0)
                .frame(width: presentation.expanded ? 440 : 136,
                       height: presentation.expanded ? nil : 136, alignment: .topLeading)
                .background {
                    RoundedRectangle(cornerRadius: 14)
                        .fill(summaryHovered && !presentation.expanded
                            ? Color.accentColor.opacity(0.14) : Color(nsColor: .controlBackgroundColor))
                        // Card padding belongs to the editor, not the page's dismissal area.
                        .onTapGesture { }
                }
                .clipped()
            } else {
                VStack(alignment: .leading, spacing: compact ? 8 : 16) {
                    cardHeader
                    configurationFields
                }
                .padding(compact ? 10 : 20)
                .background(available && displayEnabled ? Color.accentColor.opacity(0.08) : Color(nsColor: .controlBackgroundColor),
                            in: RoundedRectangle(cornerRadius: compact ? 10 : 16))
            }
        }
        .font(compact ? .system(size: 12) : .body)
        .onAppear {
            if selectionMode == "auto", settingsDraft.values[provider.id]?.path != path {
                settingsDraft.edit(provider.id, path: path)
            }
        }
        .onChange(of: provider.lastCheckedAt) { _, _ in result = provider }
        .onChange(of: provider.runtime) { _, _ in result = provider }
        .onChange(of: provider.checkState) { _, _ in result = provider }
        .onChange(of: provider.accounts?.accounts.map(\.id)) { _, _ in result = provider }
        .onChange(of: provider.accounts?.selectedAccountId) { _, _ in result = provider }
        .onChange(of: selectionKey) { _, _ in
            if testing { cancelCheck() }
            testing = false
            error = nil
            settingsDraft.edit(provider.id, path: path)
            scheduleAutoCheck()
        }
        .task(id: scanGeneration) {
            guard provider.program != nil, scanGeneration > 0 else { return }
            await scanPrograms()
        }
        .task(id: autoCheckTrigger) {
            guard automaticallyChecksChanges, autoCheckTrigger > 0 else { return }
            await commitAndCheck()
        }
        .onDisappear { autoCheckDebounce?.cancel(); cancelCheck() }

    }

    private var summary: some View {
        let values = FirstRunProviderSummary(provider: result, draft: settingsDraft)
        return VStack(spacing: 8) {
            providerIcon(size: 40)
            Text(provider.name).font(.callout.weight(.semibold)).lineLimit(1)
            VStack(spacing: 4) {
                Text(values.version).font(.caption).lineLimit(1).truncationMode(.middle)
                Text(values.account).font(.caption).lineLimit(1).truncationMode(.middle)
            }
            .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, alignment: .top)
        .overlay(alignment: .topTrailing) {
            Circle().fill(values.ready ? Color.green : Color.secondary.opacity(0.4))
                .frame(width: 8, height: 8)
                .accessibilityLabel(L10n(values.ready ? "执行引擎配置已就绪" : "配置未就绪"))
        }
    }

    private func saveButton(_ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: "checkmark").font(.system(size: 13, weight: .semibold))
                .frame(width: 30, height: 30).contentShape(Circle())
        }
        .buttonStyle(.corptieInline)
        .modifier(FloatingCreationButtonGlassModifier())
        .disabled(controlsBusy || testing)
        .help(L10n("保存并收起"))
        .accessibilityLabel(L10n("保存并收起"))
        .accessibilityIdentifier("provider.save." + provider.id)
    }

    private var cardHeader: some View {
        HStack(spacing: compact ? 8 : 14) {
            providerIcon
            VStack(alignment: .leading, spacing: compact ? 2 : 5) {
                HStack(spacing: 8) {
                    Text(provider.name).font(WorkbenchTypography.font(for: .cardTitle)).lineLimit(1)
                    if isDefault && displayEnabled && available {
                        Text(L10n("默认"))
                            .font(.caption.weight(.medium))
                            .foregroundStyle(Color.accentColor)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3)
                            .background(Color.accentColor.opacity(0.1), in: Capsule())
                    }
                }
                HStack(spacing: 6) {
                    if testing {
                        ProgressView().controlSize(.small)
                    } else {
                        Image(systemName: available ? "checkmark.circle.fill" : "info.circle")
                            .accessibilityHidden(true)
                    }
                    Text(statusLabel).lineLimit(2)
                }
                .font(WorkbenchTypography.font(for: .help))
                .foregroundStyle(available && displayEnabled ? Color.accentColor : Color.secondary)
            }
            Spacer(minLength: 8)
            Toggle(L10n("启用"), isOn: Binding(
                get: { displayEnabled },
                set: { enabled in settingsDraft.edit(provider.id, enabled: enabled) }
            ))
            .toggleStyle(.switch)
            .controlSize(compact ? .small : .regular)
            .accessibilityLabel(L10nFormat("启用 %@", provider.name))
            .disabled(controlsBusy || testing || (!displayEnabled && path.isEmpty))
            if let presentation { saveButton(presentation.save) }

        }
    }

    private var configurationFields: some View {
        VStack(alignment: .leading, spacing: compact ? 8 : 16) {
            programList
            if isDefault && !displayEnabled {
                Text(L10n("当前默认执行引擎已关闭；请启用或手动更改默认设置，不会自动改用其他引擎。"))
                    .font(.caption).foregroundStyle(.orange)
            }
            if result.accounts != nil || result.runtime != nil {
                Divider()
            }
            if let accounts = result.accounts {
                ProviderAccountsView(provider: result, projection: accounts, draft: settingsDraft,
                    disabled: controlsBusy || testing,
                    accountChanged: { scheduleAutoCheck() }, updated: { row in
                        result = row
                        updated(row)
                    }, compact: compact)
            } else if let runtime = result.runtime {
                Text(L10n(runtime.connection == nil ? "账号" : "账号与模型来源"))
                    .font(.callout.weight(.semibold)).accessibilityAddTraits(.isHeader)
                ProviderRuntimeSettingsView(providerId: provider.id, runtime: runtime, busy: controlsBusy || testing,
                    sourceDraft: settingsDraft.values[provider.id]?.source,
                    sourceEdited: { source in settingsDraft.edit(provider.id, source: source) },
                    connectionDraft: settingsDraft.values[provider.id]?.connection,
                    connectionEdited: { value in settingsDraft.editConnection(provider.id, connection: value) },
                    editorState: runtimeEditor) { row in
                    result = row
                    environmentMode = row.environment?.mode ?? environmentMode
                    environmentHome = row.environment?.home ?? environmentHome
                    updated(row)
                }
            }
            if let message = error ?? (automaticallyChecksChanges && resultMatchesSelection ? result.message : nil) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Image(systemName: "exclamationmark.circle").accessibilityHidden(true)
                    Text(verbatim: L10n(message))
                        .fixedSize(horizontal: false, vertical: true)
                }
                .font(WorkbenchTypography.font(for: .help))
                .foregroundStyle(.red)
                .textSelection(.disabled)
                .accessibilityElement(children: .combine)
            }
        }
    }

    /// Settings may debounce checks after edits; first-run only stages edits.
    private func scheduleAutoCheck() {
        guard automaticallyChecksChanges else { return }
        autoCheckDebounce?.cancel()
        autoCheckDebounce = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(700))
            guard !Task.isCancelled else { return }
            checkGeneration += 1
        }
    }

    /// The check must use the account the user just picked, so the shared
    /// draft is committed first. Both onboarding and Settings take this path.
    private func commitAndCheck() async {
        do { try await settingsDraft.save() }
        catch { self.error = error.localizedDescription; return }
        await check()
    }

    @ViewBuilder
    private var programList: some View {
        let version = result.program?.candidates.first { $0.path == path }?.version
        ProviderSelectionDropdown(title: L10n("执行程序"),
            value: version ?? (path.isEmpty ? L10n("未选择") : L10n("未提供版本")),
            compact: compact, isPresented: $showsPrograms) {
            programRows
        }
        .disabled(controlsBusy || testing || result.program?.mode == "controlled")
        .help(path)
        .accessibilityIdentifier("provider.program.list")

        if result.program?.mode == "controlled" {
            Text(L10n("程序路径由运行环境指定。")).font(.caption).foregroundStyle(.secondary)
        } else if path.isEmpty {
            Text(L10n("未找到程序，请添加已安装的执行引擎可执行文件。")).font(.caption).foregroundStyle(.secondary)
        }
    }

    @ViewBuilder
    private var programRows: some View {
            ForEach(ProviderProgramChoice.rows(program: result.program, selectedPath: path, addedPaths: addedProgramPaths)) { choice in
                Button {
                    showsPrograms = false
                    selectionMode = choice.recommended ? "auto" : "manual"
                    path = choice.path
                } label: {
                    HStack(alignment: .top, spacing: 10) {
                        Image(systemName: path == choice.path ? "checkmark.circle.fill" : "circle")
                            .foregroundStyle(path == choice.path ? Color.accentColor : Color.secondary)
                            .padding(.top, 2)
                        VStack(alignment: .leading, spacing: compact ? 2 : 4) {
                            HStack(spacing: 6) {
                                Text(choice.version ?? L10n("未提供版本"))
                                    .font(.callout.weight(.medium)).lineLimit(1)
                                if choice.prerelease { Text(L10n("预发布")).font(.caption).foregroundStyle(.secondary) }
                                if choice.recommended { Text(L10n(choice.version == nil ? "推荐" : "推荐 · 最新版本")).font(.caption).foregroundStyle(Color.accentColor).lineLimit(1) }
                            }
                            let displaySources = choice.sources.filter { $0 != "saved" }
                            if !displaySources.isEmpty && choice.version != nil {
                                Text(displaySources.map { L10n($0) }.joined(separator: " / "))
                                    .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                            } else {
                                Text(choice.path).font(.system(size: 11, design: .monospaced))
                                    .foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .padding(compact ? 6 : 10)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.corptieInline)
                .help(choice.path)
                .accessibilityLabel(choice.path)
                .accessibilityValue(L10n(path == choice.path ? "已选择" : "未选择"))
                .disabled(controlsBusy || testing || result.program?.mode == "controlled")
                Divider()
            }
            Button {
                showsPrograms = false
                chooseBinary()
            } label: {
                Label(L10n("添加指定二进制文件路径"), systemImage: "plus")
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(compact ? 6 : 10).contentShape(Rectangle())
            }
            .buttonStyle(.corptieInline)
            .disabled(controlsBusy || testing || result.program?.mode == "controlled")
            .accessibilityIdentifier("provider.program.add")
    }

    private func scanPrograms() async {
        guard !scanning else { return }
        scanning = true
        let requested = selectionKey
        defer { scanning = false }
        do {
            let row: FirstRunProvider = try await FirstRunSetupAPI.request(.programs(provider: provider.id))
            guard !Task.isCancelled, requested == selectionKey else { return }
            result = row
            if selectionMode == "auto" { path = row.program?.recommendedPath ?? "" }
            updated(row)
        } catch { if !Task.isCancelled { self.error = error.localizedDescription } }
    }

    private var environmentBody: [String: String] { ["mode": environmentMode, "home": environmentHome] }

    private var providerIcon: some View { providerIcon(size: compact ? 26 : 40) }

    private func providerIcon(size: CGFloat) -> some View {
        Group {
            if let icon = ProviderBrandIcon.image(for: provider.id, providers: []) {
                Image(nsImage: icon).resizable().scaledToFit()
            } else {
                Image(systemName: "terminal").font(.title2)
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }

    private func check() async {
        let requestedPath = path
        let requestedSelection = selectionKey
        let checkID = UUID().uuidString
        activeCheckID = checkID
        testing = true
        error = nil
        // A cancelled automatic check must never leave the card stuck on
        // "checking": the next trigger swaps in a new task id.
        defer { if activeCheckID == checkID { activeCheckID = nil; testing = false } }
        do {
            let row: FirstRunProvider = try await FirstRunSetupAPI.request(.check(
                provider: provider.id, path: requestedPath, id: checkID,
                selectionMode: result.program == nil ? nil : selectionMode, model: result.program == nil ? nil : checkModel,
                environment: provider.environment == nil ? nil : environmentBody))
            guard !Task.isCancelled, requestedSelection == selectionKey, activeCheckID == checkID else { return }
            result = row
            if row.checkState == "available", let environment = row.environment { environmentHome = environment.home }
            updated(row)
        } catch {
            guard !Task.isCancelled, requestedSelection == selectionKey, activeCheckID == checkID else { return }
            self.error = error.localizedDescription
        }
    }

    private func cancelCheck() {
        guard let id = activeCheckID else { return }
        activeCheckID = nil
        testing = false
        Task { let _: FirstRunProvider? = try? await FirstRunSetupAPI.request(.cancelCheck(provider: provider.id, id: id)) }
    }

    private func chooseBinary() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = false
        panel.canChooseFiles = true
        panel.allowsMultipleSelection = false
        panel.message = L10nFormat("选择 %@ 的二进制文件", provider.name)
        if panel.runModal() == .OK, let url = panel.url {
            if !addedProgramPaths.contains(url.path) { addedProgramPaths.append(url.path) }
            selectionMode = "manual"
            path = url.path
        }
    }
}

/// The local editor keeps login, import and model connection operations on the owning Mac.
struct ProviderEnvironmentSettingsView: View {
    let providerID: String
    let draft: ProviderSettingsDraft
    let close: () -> Void

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                Button { close() } label: { Label(L10n("返回执行引擎"), systemImage: "chevron.left") }
                    .buttonStyle(.corptieAction).disabled(draft.isDirty || draft.isSaving)
                if let provider = draft.providers.first(where: { $0.id == providerID }) {
                    Text(provider.name + " · 账号与模型来源").font(.headline)
                    if let accounts = provider.accounts {
                        ProviderAccountsView(provider: provider, projection: accounts, draft: draft,
                            disabled: draft.isSaving, accountChanged: {}, updated: { _ in
                                Task { await draft.load() }
                            }, compact: true)
                    } else if let runtime = provider.runtime {
                        ProviderRuntimeSettingsView(providerId: provider.id, runtime: runtime, busy: draft.isSaving,
                            sourceDraft: draft.values[provider.id]?.source,
                            sourceEdited: { source in draft.edit(provider.id, source: source) },
                            connectionDraft: draft.values[provider.id]?.connection,
                            connectionEdited: { draft.editConnection(provider.id, connection: $0) },
                            updated: { _ in Task { await draft.load() } })
                    }
                } else if let error = draft.loadError {
                    Text(error).foregroundStyle(.red)
                    Button(L10n("重试")) { Task { await draft.load() } }.buttonStyle(.corptieAction)
                } else { ProgressView().controlSize(.small) }
            }.frame(maxWidth: .infinity, alignment: .leading)
        }.task { await draft.load() }
    }
}
