import AppKit
import Combine
import CorptieConversation
import CorptieClientCore
import os
import QuartzCore
import SwiftUI
import UserNotifications

enum SettingsPageLayout {
    static let formMaximumWidth: CGFloat = 720
    static let sidebarMinimum: CGFloat = 180
    static let sidebarIdeal: CGFloat = 200
    static let sidebarMaximum: CGFloat = 240
}

enum SettingsTab: Hashable, CaseIterable {
    case account
    case general
    case provider
    case tokenUsage
    case appearance
    case notifications
    case devices
    case proxy
    case gateway
    case roles
    case memory
    case archivedSessions

    /// These pages own their scrolling and don't use the settings save bar.
    var isEmbeddedManagementPage: Bool {
        self == .account || self == .roles || self == .memory || self == .tokenUsage
    }

    var titleKey: String {
        switch self {
        case .account: "我的账号"
        case .general: "General"
        case .provider: "Provider"
        case .tokenUsage: "用量统计"
        case .appearance: "外观"
        case .notifications: "Notifications"
        case .devices: "设备管理"
        case .proxy: "Proxy"
        case .gateway: "Gateway"
        case .roles: "BOTs"
        case .memory: "Memory"
        case .archivedSessions: "Archived Sessions"
        }
    }

    var systemImage: String {
        switch self {
        case .account: "person.crop.circle"
        case .general: "gearshape"
        case .provider: "cpu"
        case .tokenUsage: "chart.bar"
        case .appearance: "paintpalette"
        case .notifications: "bell"
        case .devices: "ipad.and.iphone"
        case .proxy: "network"
        case .gateway: "message.badge.filled.fill"
        case .roles: "person.2"
        case .memory: "brain.head.profile"
        case .archivedSessions: "archivebox"
        }
    }
}

private struct DesktopSettingsAccountButton: View {
    let selected: Bool
    let open: () -> Void
    @ObservedObject private var cloud = CloudRemoteAccessController.shared

    var body: some View {
        Button(action: open) {
            AccountIdentityLabel(signedIn: cloud.signedIn, style: .settings, needsLogin: cloud.needsLogin,
                                 recovery: cloud.accountState.recovery)
                .padding(.horizontal, 10)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .background(.primary.opacity(selected ? 0.08 : 0), in: RoundedRectangle(cornerRadius: 8))
                .contentShape(Rectangle())
        }
        .buttonStyle(.corptieInline)
        .accessibilityIdentifier("settings.tab.account")
        .accessibilityHint(L10n("打开我的账号"))
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

@MainActor
final class CloudLoginWindow: NSObject, NSWindowDelegate {
    static let shared = CloudLoginWindow()
    static let size = NSSize(width: 454, height: 562)
    private var window: NSWindow?
    private var submitting = false

    func show(_ cloud: CloudRemoteAccessController, recoveryEmail: String? = nil) {
        if let window {
            window.makeKeyAndOrderFront(nil)
            return
        }
        let sheet = NSWindow(contentRect: NSRect(origin: .zero, size: Self.size),
                             styleMask: [.titled, .closable, .miniaturizable, .fullSizeContentView],
                             backing: .buffered, defer: false)
        sheet.title = recoveryEmail == nil ? "登录 Corptie" : "找回密码"
        sheet.titleVisibility = .hidden
        sheet.titlebarAppearsTransparent = true
        sheet.isReleasedWhenClosed = false
        sheet.isRestorable = false
        sheet.delegate = self
        let view = CloudLoginView(
            icon: CorptieBrandAssets.appIcon.map { Image(nsImage: $0) },
            recoveryEmail: recoveryEmail,
            configuration: CloudRemoteAccessController.configuration,
            signIn: { email, password in try await cloud.signIn(email: email, password: password) },
            close: { [weak sheet] in sheet?.close() },
            busyChanged: { [weak self, weak sheet] busy in
                self?.submitting = busy
                sheet?.standardWindowButton(.closeButton)?.isEnabled = !busy
            })
        let host = NSHostingView(rootView: view.ignoresSafeArea())
        host.sizingOptions = []
        sheet.contentView = host
        sheet.setContentSize(Self.size)
        sheet.center()
        window = sheet
        sheet.makeKeyAndOrderFront(nil)
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool { !submitting }

    func windowWillClose(_ notification: Notification) {
        window = nil
        submitting = false
    }
}

private struct DesktopAccountPage: View {
    let manageDevices: @MainActor () -> Void
    @ObservedObject private var cloud = CloudRemoteAccessController.shared

    private var retryRestore: (() -> Void)? {
        guard cloud.canRetryRestore else { return nil }
        return { Task { await cloud.restore(retry: true) } }
    }

    var body: some View {
        CorptieAccountView(signedIn: cloud.signedIn, busy: cloud.busy || cloud.restoring,
            directory: cloud.accountDeviceDirectory,
            signIn: { CloudLoginWindow.shared.show(cloud) },
            signOut: { Task { await cloud.signOut() } },
            manageDevices: manageDevices,
            resetPassword: { CloudLoginWindow.shared.show(cloud, recoveryEmail: $0) },
            notice: cloud.accountNotice,
            retry: retryRestore, needsLogin: cloud.needsLogin, recovery: cloud.accountState.recovery,
            directoryState: cloud.accountDirectory,
            refreshDevices: { Task { await cloud.refreshAccountDevices() } },
            refreshProfile: { Task { await cloud.refreshAccountProfile() } })
            .accessibilityIdentifier("settings.account.page")
    }
}

private enum DataRootMigrationDialogPhase: Equatable {
    case confirmation
    case migrating
    case completed
    case failed
}

private struct DataRootMigrationDialogState: Equatable {
    let sourceDataRoot: String
    let targetDataRoot: String
    var phase: DataRootMigrationDialogPhase
    var errorCode: String?
    var errorMessage: String?
}

struct SettingsView: View {
    // Resident settings must not redraw for chat selection/streaming updates.
    private let backendClient = BackendClient.shared
    @ObservedObject private var settingsState = BackendClient.shared.settingsController
    @ObservedObject private var feishuStore = BackendClient.shared.feishuStore
    @ObservedObject private var appLanguage = AppLanguageController.shared
    /// Cross-page jumps (session/task detail → Memory, role links) address a
    /// settings category instead of owning a first-level tab.
    @ObservedObject private var router = AppTabRouter.shared
    /// The memory deep link lives in its own observable; observing the router
    /// alone would not redraw the embedded page when the focus target changes.
    @ObservedObject private var memoryNavigation = AppTabRouter.shared.memoryNavigation
    @State private var categoryQuery = ""
    @State private var selectedTab = SettingsTab.general
    @ObservedObject private var appSelection = AppTabRouter.shared.selectionState
    @State private var providerPage = ProviderSettingsState()
    @State private var providerOnline = BackendClient.shared.isOnline
    @State private var sources = AppStateStore.shared.deviceProjects.managementSources
    private var includesLocal: Bool { sources.contains { $0.route.local } }
    @State private var settingsTarget: String?
    private var usesDeviceSettings: Bool { [.memory, .proxy, .gateway].contains(selectedTab) }
    private var selectedSource: DesktopManagementSource? {
        if sources.count == 1 { return sources.first }
        return sources.first { $0.key == (settingsTarget ?? "local") }
    }
    @State private var managedEngine: String?
    @State private var archivedSessionPendingDeletion: TaskSession?
    @State private var draft = SettingsDraftState()
    @State private var discardConfirmation = false
    @FocusState private var dataRootFocused: Bool
    @State private var feishuAddMode = "credentials"
    @State private var newFeishuAppId = ""
    @State private var newFeishuAppSecret = ""
    @State private var newFeishuProfile = ""
    @State private var feishuPairingCodes: [String: FeishuPairingCodeResponse] = [:]
    @State private var dataRootMigrationDialog: DataRootMigrationDialogState?

    private let loadsSettings: Bool

    init(initialTab: SettingsTab = .general, draft: SettingsDraftState = SettingsDraftState(), loadsSettings: Bool = true) {
        _selectedTab = State(initialValue: initialTab)
        _draft = State(initialValue: draft)
        self.loadsSettings = loadsSettings
    }

    var body: some View {
        GeometryReader { geometry in
            settingsDetail(compact: false, inset: geometry.size.width < 480 ? 16 : 20)
                .modifier(SettingsColumnSurface())
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .background(WorkbenchStyle.canvas.ignoresSafeArea(.container, edges: .vertical))
        .mainWindowPageHeader {
            MainWindowPageHeader(
                title: L10n(selectedTab.titleKey),
                titleIdentifier: "settings.page.title"
            ) {
                Menu {
                    ForEach(SettingsTab.allCases, id: \.self) { tab in
                        Button { selectedTab = tab } label: {
                            Label(categoryLabel(tab), systemImage: tab.systemImage)
                        }
                    }
                } label: {
                    Image(systemName: "chevron.down").frame(width: 26, height: 26)
                }
                .corptieIconMenuStyle()
                .accessibilityLabel(L10n("Category"))
                .accessibilityIdentifier("settings.categoryMenu")
            }
        }
        .mainSidebar(.settings, configuration: MainSidebarConfiguration(
            placeholder: L10n("搜索设置"), identifier: "settings.search", text: $categoryQuery,
            loadsDeviceProjects: usesDeviceSettings || [.archivedSessions, .roles, .provider, .tokenUsage].contains(selectedTab)
        )) { settingsCategories }
        .accessibilityIdentifier("settings.page")
        .onReceive(backendClient.appState.deviceProjects.managementSourceUpdates) { next in
            guard sources != next else { return }
            sources = next
            if !includesLocal { managedEngine = nil }
            if selectedTab == .provider || selectedTab == .tokenUsage { installProviderDevices() }
        }
        .environmentObject(backendClient)
        .task { if loadsSettings { await loadSettings() } }
        .onChange(of: router.pendingSettingsTab, initial: true) { _, pending in
            guard let pending else { return }
            if pending == .provider && router.pendingQuota != nil && !draft.providerDraft.isDirty { managedEngine = nil }
            selectedTab = pending
            router.pendingSettingsTab = nil
        }
        .onChange(of: settingsState.settings) { _, settings in
            guard !draft.isSaving, let settings else { return }
            draft.receive(settings)
        }
        .onChange(of: dataRootFocused) { _, focused in
            if !focused { draft.showValidation = true }
        }
        .confirmationDialog(L10n("Discard unsaved settings?"), isPresented: $discardConfirmation, titleVisibility: .visible) {
            Button(L10n("Discard Changes"), role: .destructive) { draft.discard() }
            Button(L10n("Cancel"), role: .cancel) { }
        } message: {
            Text(L10n("Only pending shared settings will be discarded. Immediate changes and separately saved regions are kept."))
        }
        .onChange(of: selectedTab) { previous, tab in
            // A focused owner/message is a one-shot deep link, matching the
            // retired Memory tab: leaving the page clears it.
            if previous == .memory, tab != .memory { memoryNavigation.focus = nil }
        }
        .task(id: selectedTab == .gateway && selectedSource?.route.local == true) {
            guard selectedTab == .gateway, selectedSource?.route.local == true else { return }
            await feishuStore.loadFeishuBots()
            await feishuStore.loadFeishuProfiles()
            guard !Task.isCancelled else { return }
            selectDefaultFeishuProfileIfNeeded()
        }
        .sheet(
            isPresented: Binding(
                get: { dataRootMigrationDialog != nil },
                set: { if !$0 && !backendClient.isUpdatingSettings { dataRootMigrationDialog = nil } }
            )
        ) {
            dataRootMigrationDialogContent
                .interactiveDismissDisabled(backendClient.isUpdatingSettings)
        }
        .confirmationDialog(
            L10n("Delete this archived session permanently?"),
            isPresented: Binding(
                get: { archivedSessionPendingDeletion != nil },
                set: { if !$0 { archivedSessionPendingDeletion = nil } }
            ),
            titleVisibility: .visible
        ) {
            Button(L10n("Delete"), role: .destructive) {
                guard let session = archivedSessionPendingDeletion else { return }
                archivedSessionPendingDeletion = nil
                backendClient.delete(session: session)
            }
            Button(L10n("Cancel"), role: .cancel) {
                archivedSessionPendingDeletion = nil
            }
        } message: {
            Text(L10n("This action cannot be undone."))
        }
        .environment(\.locale, appLanguage.locale)
    }

    @ViewBuilder
    private var dataRootMigrationDialogContent: some View {
        if let dialog = dataRootMigrationDialog {
            VStack(alignment: .leading, spacing: 18) {
                HStack(spacing: 12) {
                    Image(systemName: dataRootMigrationDialogIcon(dialog.phase))
                        .font(.system(size: 28, weight: .semibold))
                        .foregroundStyle(dataRootMigrationDialogColor(dialog.phase))
                    VStack(alignment: .leading, spacing: 3) {
                        Text(dataRootMigrationDialogTitle(dialog.phase))
                            .font(.system(size: 17, weight: .bold))
                        Text(dialog.targetDataRoot)
                            .font(.system(size: 11, design: .monospaced))
                            .foregroundStyle(CorptiePalette.secondaryText)
                            .lineLimit(2)
                    }
                }

                switch dialog.phase {
                case .confirmation:
                    VStack(alignment: .leading, spacing: 8) {
                        Text(L10n("Changing the Data Root starts a controlled migration and Backend restart."))
                            .font(.system(size: 13, weight: .semibold))
                        Text(L10n("Corptie will temporarily stop new commands and persistent writes, copy and verify all data, restart the Backend, and reconnect automatically. Active work may block the migration. Do not disconnect the target drive or quit Corptie while migration is running."))
                            .font(.system(size: 12))
                            .foregroundStyle(CorptiePalette.secondaryText)
                        Text(L10n("Other pending shared settings are submitted with this migration. Separately saved regions are not included."))
                            .font(WorkbenchTypography.font(for: .help)).foregroundStyle(.secondary)
                        Text(L10n("If migration fails, the original Data Root remains authoritative. The old directory is retained after success and is never deleted automatically."))
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(CorptiePalette.secondaryText)
                    }
                case .migrating:
                    let phase = backendClient.dataRootMigrationPresentationPhase ?? "preflight"
                    VStack(alignment: .leading, spacing: 9) {
                        ProgressView().controlSize(.small)
                            .progressViewStyle(.linear)
                        HStack {
                            Text(dataRootMigrationPhaseLabel(phase))
                                .font(.system(size: 12, weight: .semibold))
                            Spacer()
                        }
                        Text(L10n("The Backend may disconnect briefly during restart. This is expected; Corptie will reconnect automatically."))
                            .font(.system(size: 11))
                            .foregroundStyle(CorptiePalette.secondaryText)
                    }
                case .completed:
                    Text(L10n("Migration completed. All new writes now use the new Data Root. The previous directory has been retained."))
                        .font(.system(size: 12))
                        .foregroundStyle(CorptiePalette.secondaryText)
                case .failed:
                    VStack(alignment: .leading, spacing: 8) {
                        if let code = dialog.errorCode {
                            Text(code)
                                .font(.system(size: 11, weight: .bold, design: .monospaced))
                                .foregroundStyle(.red)
                        }
                        Text(dialog.errorMessage ?? L10n("The migration failed before activation."))
                            .font(.system(size: 12, weight: .medium))
                        if let blockers = backendClient.dataRootMigration?.error?.details?.blockers,
                           !blockers.isEmpty {
                            VStack(alignment: .leading, spacing: 4) {
                                ForEach(blockers) { blocker in
                                    Text("• \(dataRootMigrationBlockerLabel(blocker.kind)): \(blocker.count)")
                                        .font(.system(size: 11, weight: .medium))
                                }
                            }
                            .padding(.vertical, 2)
                        }
                        if let details = backendClient.dataRootMigration?.error?.details,
                           let artifactId = details.artifactId {
                            Text(L10nFormat(
                                "Affected Artifact: %@ v%lld",
                                artifactId,
                                details.version ?? 0
                            ))
                            .font(.system(size: 11, weight: .medium, design: .monospaced))
                        }
                        Text(L10n("The Data Root setting was restored to the original directory. No new root was activated."))
                            .font(.system(size: 11))
                            .foregroundStyle(CorptiePalette.secondaryText)
                    }
                }

                HStack {
                    Spacer()
                    switch dialog.phase {
                    case .confirmation:
                        Button(L10n("Cancel"), role: .cancel) {
                            dataRootMigrationDialog = nil
                        }
                        .buttonStyle(.corptieInline)
                        Button(L10n("Migrate and Restart")) {
                            Task { await confirmDataRootMigration() }
                        }
                        .buttonStyle(.corptiePrimary)
                        .keyboardShortcut(.defaultAction)
                    case .migrating:
                        EmptyView()
                    case .completed:
                        Button(L10n("Done")) {
                            dataRootMigrationDialog = nil
                        }
                        .buttonStyle(.corptiePrimary)
                        .keyboardShortcut(.defaultAction)
                    case .failed:
                        Button(L10n("Close")) {
                            dataRootMigrationDialog = nil
                        }
                        .buttonStyle(.corptieInline)
                        .keyboardShortcut(.defaultAction)
                    }
                }
            }
            .padding(22)
            .frame(width: 500)
        }
    }

    private func loadSettings() async {
        await backendClient.loadSettings()
        if let settings = settingsState.settings { draft.receive(settings) }
        else { draft.loadError = backendClient.lastError ?? L10n("Unable to load settings.") }
        // Only the gateway needs these inventories. Do not put them ahead of the
        // first visible form or fetch them on every settings entry.
    }

    @ViewBuilder private func settingsDetail(compact: Bool, inset: CGFloat) -> some View {
        if usesDeviceSettings {
            VStack(spacing: 8) {
                if sources.count > 1 {
                    CorptiePicker(L10n("设备"), selection: Binding(
                        get: { selectedSource?.key ?? "" }, set: { settingsTarget = $0 }
                    )) {
                        Text(L10n("选择设备")).tag("")
                        ForEach(sources) { source in Text(source.name).tag(source.key) }
                    }
                    .padding(.horizontal, inset)
                }
                if let source = selectedSource {
                    if source.route.local {
                        localSettingsDetail(compact: compact, inset: inset)
                    } else if source.route.ready {
                        let active = appSelection.selectedTab == .settings
                        NavigationStack {
                            if selectedTab == .memory {
                                DeviceMemorySettings(connection: source, active: active)
                            } else {
                                DeviceConnectionSettings(connection: source, showsProxy: selectedTab == .proxy, active: active)
                            }
                        }
                        .id([source.key, selectedTab.titleKey])
                        .formStyle(.grouped)
                    } else {
                        ContentUnavailableView(source.issue ?? L10n("设备未连接"), systemImage: "desktopcomputer")
                    }
                } else {
                    ContentUnavailableView(L10n("选择设备"), systemImage: "desktopcomputer")
                }
            }
        } else {
            localSettingsDetail(compact: compact, inset: inset)
        }
    }

    @ViewBuilder private func localSettingsDetail(compact: Bool, inset: CGFloat) -> some View {
        switch selectedTab {
        case .account, .roles, .memory:
            embeddedManagementPage
                .frame(minWidth: 0, maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        default:
            settingsForm(compact: compact, inset: inset)
        }
    }

    @ViewBuilder private var embeddedManagementPage: some View {
        switch selectedTab {
        case .account:
            DesktopAccountPage { selectedTab = .devices }
        case .roles:
            RoleManagementView(topInset: 0, sources: sources)
        case .memory:
            MemoryCenterView(focus: memoryNavigation.focus)
        default:
            EmptyView()
        }
    }

    private func settingsForm(compact: Bool, inset: CGFloat) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            if !draft.isLoaded && selectedTab.hasSharedSettings && selectedTab != .general && selectedTab != .provider {
                settingsLoadingState
                Spacer(minLength: 0)
            } else {
                selectedSettingsTab
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                    .disabled(draft.isSaving && selectedTab != .tokenUsage)
            }
            if !selectedTab.isEmbeddedManagementPage {
                Divider()
                settingsFeedback
                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .center, spacing: 12) {
                        saveStatus.fixedSize(horizontal: true, vertical: false)
                        Spacer(minLength: 12)
                        saveActions
                    }
                    VStack(alignment: .leading, spacing: 8) {
                        saveStatus
                        HStack { Spacer(minLength: 0); saveActions }
                    }
                }
                .frame(minHeight: 52)
            }
        }
        .frame(maxWidth: (selectedTab == .provider || selectedTab == .tokenUsage) ? 960 : SettingsPageLayout.formMaximumWidth, alignment: .leading)
        .padding(inset)
        .frame(minWidth: 0, maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
    }

    @ViewBuilder
    private var settingsLoadingState: some View {
        if let error = draft.loadError {
            VStack(alignment: .leading, spacing: 8) {
                Label(error, systemImage: "exclamationmark.triangle")
                Button(L10n("Retry")) { Task { await loadSettings() } }.buttonStyle(.corptieAction)
            }
            .font(WorkbenchTypography.font(for: .help))
        } else {
            ProgressView(L10n("Loading settings…"))
        }
    }

    private var saveStatus: some View {
        VStack(alignment: .leading, spacing: 4) {
            if !draft.dirtyTabs.isEmpty {
                Menu {
                    ForEach(SettingsTab.allCases.filter { draft.dirtyTabs.contains($0) }, id: \.self) { tab in
                        Button(L10n(tab.titleKey)) { selectedTab = tab }
                    }
                } label: {
                    Label(L10nFormat("%lld categories have unsaved changes", draft.dirtyTabs.count), systemImage: "pencil.circle")
                }
                .corptieIconMenuStyle()
                .accessibilityIdentifier("settings.unsaved")
            } else if selectedTab.hasSharedSettings {
                if let date = draft.lastSavedAt {
                    Label(L10n("Settings saved") + " · " + date.formatted(date: .omitted, time: .shortened), systemImage: "checkmark.circle")
                } else {
                    Text(L10n("No unsaved changes"))
                }
            } else if selectedTab == .devices || selectedTab == .archivedSessions {
                Text(L10n("Actions on this page are applied immediately."))
            } else {
                Text(L10n("Changes on this page take effect immediately."))
            }
            if providerPage.hasChanges {
                Button(L10n("执行引擎配置有未单独保存的修改")) { selectedTab = .provider }
                    .buttonStyle(.corptieLink)
            }
            if !newFeishuAppId.isEmpty || !newFeishuAppSecret.isEmpty {
                Button(L10n("Bot credentials have not been added")) { selectedTab = .gateway }
                    .buttonStyle(.corptieLink)
            }
        }
        .font(WorkbenchTypography.font(for: .help))
        .foregroundStyle(.secondary)
    }

    @ViewBuilder private var saveActions: some View {
        if !draft.dirtyTabs.isEmpty {
            Button(L10n("Discard Changes")) { discardConfirmation = true }.buttonStyle(.corptieAction)
                .disabled(draft.isSaving)
                .accessibilityIdentifier("settings.discard")
        }
        if (selectedTab.hasSharedSettings && selectedTab != .provider) || !draft.dirtyTabs.isEmpty {
            Button {
                Task { await saveAllSettings() }
            } label: {
                HStack(spacing: 6) {
                    if draft.isSaving { ProgressView().controlSize(.small) }
                    Text(L10n(draft.isSaving ? "Saving…" : "Save Settings"))
                }
            }
            .buttonStyle(.corptiePrimary)
            .keyboardShortcut("s", modifiers: .command)
            .disabled(!draft.canSave || !includesLocal)
            .accessibilityIdentifier("settings.save")
        }
    }

    @ViewBuilder private var settingsFeedback: some View {
        if draft.isReadOnly && selectedTab.hasSharedSettings && (selectedTab != .provider || providerPage.host?.isLocal == true) {
            Label(L10n("Read-only preview. Shared settings cannot be saved."), systemImage: "lock")
        }
        if !draft.conflictTabs.isEmpty {
            Label(L10n("Settings changed elsewhere. Your edits are kept. Discard shared changes to load the latest values before saving."), systemImage: "exclamationmark.triangle")
                .foregroundStyle(CorptiePalette.amber)
        }
        if let error = draft.saveError {
            Label(L10n("Settings were not fully saved.") + " " + error, systemImage: "exclamationmark.circle")
                .foregroundStyle(.red).textSelection(.enabled)
                .accessibilityIdentifier("settings.save.error")
        }
        if draft.showValidation, let error = draft.dataRootError {
            Button {
                selectedTab = .general
                dataRootFocused = true
            } label: { Label(error, systemImage: "exclamationmark.circle") }
                .buttonStyle(.corptieLink)
        }
    }

    private func categoryLabel(_ tab: SettingsTab) -> String {
        let suffix = draft.conflictTabs.contains(tab) ? L10n("Conflict")
            : draft.dirtyTabs.contains(tab) || (tab == .provider && providerPage.hasChanges)
                ? L10n("Unsaved changes") : ""
        return L10n(tab.titleKey) + (suffix.isEmpty ? "" : " · " + suffix)
    }

    private var settingsCategories: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 4) {
                DesktopSettingsAccountButton(selected: selectedTab == .account) { selectedTab = .account }
                    .padding(.bottom, 8)
                ForEach(SettingsTab.allCases.filter { $0 != .account &&
                    (categoryQuery.isEmpty || categoryLabel($0).localizedCaseInsensitiveContains(categoryQuery))
                }, id: \.self) { tab in
                    if tab == .general || tab == .devices || tab == .roles {
                        Text(tab.groupTitle)
                            .font(WorkbenchTypography.font(for: .navigationHeading)).foregroundStyle(.secondary)
                            .padding(.top, tab == .general ? 0 : 16).padding(.bottom, 4)
                    }
                    Button { selectedTab = tab } label: {
                        HStack(spacing: 0) {
                            ManagementCategoryRow(title: L10n(tab.titleKey), systemImage: tab.systemImage, isSelected: selectedTab == tab)
                            if draft.conflictTabs.contains(tab) {
                                Image(systemName: "exclamationmark.triangle").foregroundStyle(CorptiePalette.amber)
                            } else if draft.dirtyTabs.contains(tab) || (tab == .provider && providerPage.hasChanges) {
                                Image(systemName: "circle.fill").font(.system(size: 5))
                            }
                        }
                    }
                    .buttonStyle(.corptieInline)
                    .accessibilityLabel(categoryLabel(tab))
                    .accessibilityIdentifier("settings.tab.\(tab)")
                    .accessibilityAddTraits(selectedTab == tab ? .isSelected : [])
                }
            }
            .padding(16)
        }
        .accessibilityIdentifier("settings.categories")
    }

    @ViewBuilder
    private var selectedSettingsTab: some View {
        switch selectedTab {
        case .general:
            generalSettingsTab
        case .provider, .tokenUsage:
            providerSettingsTab
        case .appearance:
            AppearanceSettingsView()
        case .notifications:
            NotificationSettingsView()
        case .devices:
            ClientDevicesSettingsView()
        case .proxy:
            proxySettingsTab
        case .gateway:
            feishuSettingsTab
        case .archivedSessions:
            archivedSessionsTab
        case .account, .roles, .memory:
            // Rendered by `embeddedManagementPage`, which owns the full column.
            EmptyView()
        }
    }

    private var generalSettingsTab: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    // Local updates remain available even when backend settings cannot load.
                    SoftwareUpdateSettingsSection(updater: .shared)
                        .id("softwareUpdate")
                    Divider()
                    generalPreferences
                }
                .padding(.trailing, 8)
            }
            .onChange(of: router.pendingSettingsTab) { _, tab in
                if tab == .general { proxy.scrollTo("softwareUpdate", anchor: .top) }
            }
        }
    }

    @ViewBuilder
    private var generalPreferences: some View {
        if !draft.isLoaded {
            settingsLoadingState
        } else {
            VStack(alignment: .leading, spacing: 24) {
                SettingsSectionHeading(title: L10n("Language and tools"), mode: L10n("Language changes immediately; code diff requires Save Settings."))
                SettingsOptionRow(title: L10n("Language")) {
                    CorptiePicker(L10n("Language"), selection: $appLanguage.selection) {
                        ForEach(AppLanguage.allCases) { language in
                            Text(verbatim: language.displayName).tag(language)
                        }
                    }.labelsHidden()
                    .accessibilityIdentifier("settings.language")
                }

                SettingsOptionRow(title: L10n("Code Diff Tool"),
                                  explanation: L10n("Used when reviewing files changed during a session.")) {
                    CorptiePicker(L10n("Code Diff Tool"), selection: $draft.codeDiff.tool) {
                        Text(L10n("Automatic")).tag("automatic")
                        Text(L10n("Git Difftool")).tag("git-difftool")
                        Text(L10n("FileMerge")).tag("filemerge")
                        Text(L10n("Visual Studio Code")).tag("vscode")
                        Text(L10n("Kaleidoscope")).tag("kaleidoscope")
                        Text(L10n("Beyond Compare")).tag("beyond-compare")
                        Text(L10n("Sublime Merge")).tag("sublime-merge")
                    }
                    .labelsHidden()
                    .disabled(draft.isReadOnly)
                    .accessibilityIdentifier("settings.codeDiff")
                }

                Divider()

                HStack {
                    VStack(alignment: .leading, spacing: 4) {
                        SettingsSectionHeading(title: L10n("Storage"), mode: L10n("Requires Save Settings"))
                        Text(L10nFormat(
                            "%@ environment on port %lld.",
                            L10n(CorptieAppEnvironment.displayName),
                            CorptieAppEnvironment.backendPort
                        ))
                            .font(WorkbenchTypography.font(for: .help))
                            .foregroundStyle(CorptiePalette.secondaryText)
                    }
                    Spacer()
                    if backendClient.isUpdatingSettings {
                        ProgressView()
                            .controlSize(.small)
                    }
                }

                VStack(alignment: .leading, spacing: 8) {
                    Text(L10n("Data Root"))
                        .font(WorkbenchTypography.font(for: .body))
                        .foregroundStyle(CorptiePalette.secondaryText)
                    HStack(spacing: 8) {
                        TextField(L10n("Choose a data root"), text: $draft.dataRoot)
                            .disabled(draft.isReadOnly)
                            .focused($dataRootFocused)
                            .accessibilityIdentifier("settings.dataRoot")
                            .corptieTextField()
                            .font(WorkbenchTypography.font(for: .technical))

                        Button {
                            chooseDataRoot()
                        } label: {
                            Image(systemName: "folder")
                        }
                        .buttonStyle(.corptieInline)
                        .disabled(draft.isReadOnly)
                        .help(L10n("Choose data root"))
                        .accessibilityLabel(L10n("Choose data root"))
                    }
                    if draft.showValidation, let error = draft.dataRootError {
                        Label(error, systemImage: "exclamationmark.circle")
                            .font(WorkbenchTypography.font(for: .help)).foregroundStyle(.red)
                            .accessibilityIdentifier("settings.dataRoot.error")
                    }
                    Text(L10n("Database, configuration, logs, Artifacts, Provider runtimes, Skills, cache, state, and backups are migrated and verified before a controlled Backend restart. The old Data Root is retained and is never deleted automatically."))
                        .font(WorkbenchTypography.font(for: .help))
                        .foregroundStyle(CorptiePalette.secondaryText)

                }


                VStack(alignment: .leading, spacing: 12) {
                    Text(L10n("Session Management"))
                        .font(WorkbenchTypography.font(for: .sectionTitle))
                    SettingsOptionRow(title: L10n("Archived Sessions"),
                                      explanation: L10n("View or restore sessions removed from the main screen.")) {
                        Button(L10n("View…"), systemImage: "archivebox") { selectedTab = .archivedSessions }
                            .buttonStyle(.corptieAction)
                            .accessibilityIdentifier("settings.archivedSessions.open")
                    }
                }
            }
        }
    }

    @ViewBuilder private var providerSettingsTab: some View {
        if selectedTab == .provider, let managedEngine {
            ProviderEnvironmentSettingsView(providerID: managedEngine, draft: draft.providerDraft) {
                self.managedEngine = nil
                providerPage.reload()
            }
        } else {
            let active = appSelection.selectedTab == .settings && providerOnline
            ProviderSettingsPanel(model: providerPage, active: active, showsUsage: selectedTab == .tokenUsage,
                addPath: addProviderProgram, manage: { engine in
                    if providerPage.drafts.isEmpty { self.managedEngine = engine.id }
                    else { providerPage.message = "请先保存或放弃当前引擎修改，再管理账号与来源" }
                }, localAccountPicker: { engine in
                    AnyView(ProviderAccountPicker(providerID: engine.id, settings: providerPage,
                                                  engine: engine, compact: true))
                }, brand: { id, name in
                    ProviderBrandLabel(iconAsset: id, label: name, iconSize: 16, spacing: 6, font: .callout.weight(.semibold))
                }) { common in
                ProviderCommonSettingsView(state: common) { scene, selection, settings in
                    SettingsComposerModelButton(scene: scene, selection: selection, settings: settings,
                                                common: common, backend: backendClient)
                }
            }
            .onReceive(backendClient.$isOnline.removeDuplicates()) { providerOnline = $0 }
            .onChange(of: active, initial: true) { _, visible in
                if visible { installProviderDevices() }
            }
            .onChange(of: router.pendingQuota, initial: true) { _, _ in openPendingQuota() }
            if providerPage.hosts.isEmpty { Text(L10n("设备暂不可用")).foregroundStyle(.secondary) }
        }
    }

    private func openPendingQuota() {
        guard !providerPage.hosts.isEmpty, let target = router.pendingQuota else { return }
        providerPage.open(target)
        router.pendingQuota = nil
    }

    private var localProviderHost: ProviderSettingsHost {
        ProviderSettingsHost(id: "local", name: ProcessInfo.processInfo.hostName.split(separator: ".").first.map(String.init) ?? "本机", isLocal: true) {
            guard AppStateStore.shared.deviceProjects.includesLocal else { throw ClientConnectionError.invalidCredential }
            return try await DesktopSessionSync.authenticatedTransport()
        }
    }

    private func installProviderDevices() {
        let remote = sources.compactMap { source -> ProviderSettingsHost? in
            guard let scope = source.route.scope, let transport = source.route.transport else { return nil }
            let id = scope.hostID.uuidString
            return ProviderSettingsHost(id: id, name: source.name, expectedServer: id, principalID: scope.principalID) {
                guard AppStateStore.shared.deviceProjects.canUse(source) else { throw ClientConnectionError.invalidCredential }
                return transport
            }
        }
        providerPage.install((includesLocal ? [localProviderHost] : []) + remote)
        openPendingQuota()
    }

    private func addProviderProgram(_ engine: ProviderEngine) {
        guard providerPage.host?.isLocal == true else { return }
        let panel = NSOpenPanel()
        panel.canChooseDirectories = false
        panel.canChooseFiles = true
        panel.allowsMultipleSelection = false
        panel.message = L10nFormat("选择 %@ 的二进制文件", engine.name)
        guard panel.runModal() == .OK, let path = panel.url?.path else { return }
        Task { await providerPage.chooseProgram(engineID: engine.id, path: path) }
    }

    private var archivedSessionsTab: some View {
        ArchivedSessionsSettingsTab(
            backendClient: backendClient,
            archivedSessionPendingDeletion: $archivedSessionPendingDeletion
        )
    }

    private var proxySettingsTab: some View {
        ProxySettingsTab(backendClient: backendClient, agentProxy: $draft.agentProxy)
            .disabled(draft.isReadOnly)
    }

    private var feishuSettingsTab: some View {
        FeishuSettingsTab(
            backendClient: backendClient,
            feishuStore: feishuStore,
            gateway: $draft.gateway,
            feishuAddMode: $feishuAddMode,
            newFeishuAppId: $newFeishuAppId,
            newFeishuAppSecret: $newFeishuAppSecret,
            newFeishuProfile: $newFeishuProfile,
            feishuPairingCodes: $feishuPairingCodes,
            availableFeishuProfiles: availableFeishuProfiles,
            selectDefaultFeishuProfileIfNeeded: selectDefaultFeishuProfileIfNeeded,
            addTrustedWorkspace: addTrustedWorkspace
        )
        .disabled(draft.isReadOnly)
    }

    private var availableFeishuProfiles: [FeishuProfile] {
        let usedProfiles = Set(feishuStore.feishuBots.map(\.profile))
        return feishuStore.feishuProfiles.filter { !usedProfiles.contains($0.name) }
    }


    private func selectDefaultFeishuProfileIfNeeded() {
        guard !availableFeishuProfiles.contains(where: { $0.name == newFeishuProfile }) else {
            return
        }
        newFeishuProfile = availableFeishuProfiles.first(where: { $0.active })?.name
            ?? availableFeishuProfiles.first?.name
            ?? ""
    }

    private func addTrustedWorkspace() {
        for url in LocalDirectoryPicker.choose(prompt: L10n("Add Workspace"), multiple: true, allowCreation: false) {
            WorkspaceAccessStore.shared.authorize(url)
            let path = url.standardizedFileURL.path
            if !draft.gateway.trustedWorkspaces.contains(path) {
                draft.gateway.trustedWorkspaces.append(path)
            }
        }
    }

    private func saveAllSettings() async {
        guard backendClient.appState.deviceProjects.includesLocal else {
            draft.saveError = L10n("请先选择本机再保存本机设置")
            return
        }
        draft.showValidation = true
        guard draft.canSave else {
            if draft.dataRootError != nil { selectedTab = .general; dataRootFocused = true }
            return
        }
        draft.saveError = nil
        let requestedDataRoot = draft.dataRoot.trimmingCharacters(in: .whitespacesAndNewlines)
        if let activeDataRoot = backendClient.settings?.dataRoot,
           !DataRootMigrationPresentation.pathsEqual(activeDataRoot, requestedDataRoot) {
            dataRootMigrationDialog = DataRootMigrationDialogState(
                sourceDataRoot: activeDataRoot,
                targetDataRoot: requestedDataRoot,
                phase: .confirmation
            )
            return
        }

        if await persistSettings(dataRoot: requestedDataRoot) {
            recordSavedSettings()
        }
    }

    private func confirmDataRootMigration() async {
        guard var dialog = dataRootMigrationDialog, dialog.phase == .confirmation else { return }
        dialog.phase = .migrating
        dataRootMigrationDialog = dialog

        if await persistSettings(dataRoot: dialog.targetDataRoot) {
            recordSavedSettings()
            draft.dataRoot = backendClient.settings?.dataRoot ?? dialog.targetDataRoot
            dialog.phase = .completed
            dataRootMigrationDialog = dialog
            return
        }

        let operation = backendClient.dataRootMigration
        await backendClient.loadSettings()
        dialog.phase = .failed
        dialog.errorCode = operation?.error?.code
        dialog.errorMessage = operation?.error?.message ?? backendClient.lastError ?? L10n("The migration failed before activation.")
        dataRootMigrationDialog = dialog
    }

    private func persistSettings(dataRoot: String) async -> Bool {
        let success = await draft.save { submitted in
            // Save provider metadata before a data-root migration moves its state directory.
            try await draft.providerDraft.save()
            let updated = await backendClient.updateSettings(
                dataRoot: dataRoot,
                choiceParser: submitted.choiceParser,
                codexBackend: submitted.codexBackend,
                codeDiff: submitted.codeDiff,
                agentProxy: submitted.agentProxy,
                gateway: submitted.gateway
            )
            guard updated, let settings = settingsState.settings else {
                throw BackendError.message(backendClient.lastError ?? L10n("Save failed"))
            }
            await backendClient.loadProviders()
            return settings
        }
        if !success {
            // The endpoint can save ordinary fields before migration fails.
            await backendClient.loadSettings()
            if let settings = settingsState.settings { draft.receive(settings) }
            if draft.providerDraft.isLoaded { await draft.providerDraft.load() }
        }
        return success
    }

    private func recordSavedSettings() {
        if let settings = settingsState.settings { draft.saved(settings) }
    }

    private func chooseDataRoot() {
        let start = URL(fileURLWithPath: draft.dataRoot.isEmpty ? defaultDataRoot : draft.dataRoot)
        if let url = LocalDirectoryPicker.choose(startingAt: start, allowCreation: true).first {
            WorkspaceAccessStore.shared.authorize(url)
            draft.dataRoot = url.path
        }
    }

    private func dataRootMigrationPhaseLabel(_ phase: String) -> String {
        switch phase {
        case "preflight": return L10n("Checking Data Root")
        case "quiescing": return L10n("Stopping persistent writers")
        case "checkpointing": return L10n("Checkpointing database")
        case "copying": return L10n("Copying Data Root")
        case "verifying": return L10n("Verifying migrated data")
        case "switching": return L10n("Committing Data Root selection")
        case "restartRequired": return L10n("Restarting Backend")
        case "reconnecting": return L10n("Reconnecting")
        case "completed": return L10n("Data Root migration completed")
        case "failed": return L10n("Data Root migration failed")
        default: return phase
        }
    }

    private func dataRootMigrationDialogTitle(_ phase: DataRootMigrationDialogPhase) -> String {
        switch phase {
        case .confirmation: L10n("Move Data Root?")
        case .migrating: L10n("Migrating Data Root")
        case .completed: L10n("Data Root Migration Complete")
        case .failed: L10n("Data Root Migration Failed")
        }
    }

    private func dataRootMigrationDialogIcon(_ phase: DataRootMigrationDialogPhase) -> String {
        switch phase {
        case .confirmation: "exclamationmark.triangle.fill"
        case .migrating: "externaldrive.badge.timemachine"
        case .completed: "checkmark.circle.fill"
        case .failed: "xmark.octagon.fill"
        }
    }

    private func dataRootMigrationDialogColor(_ phase: DataRootMigrationDialogPhase) -> Color {
        switch phase {
        case .confirmation: .orange
        case .migrating: .accentColor
        case .completed: .green
        case .failed: .red
        }
    }

    private func dataRootMigrationBlockerLabel(_ kind: String) -> String {
        switch kind {
        case "active_session_turns": L10n("Active Session turns")
        case "agent_work_queue": L10n("BOT work queue")
        case "scheduled_tasks": L10n("Scheduled tasks")
        case "worktree_integrations": L10n("Worktree integrations")
        case "artifact_writes": L10n("Artifact writes")
        case "live_provider_turns": L10n("Live Provider turns")
        case "background_memory_tasks": L10n("Background Memory tasks")
        case "background_choice_tasks": L10n("Background choice tasks")
        default: kind.replacingOccurrences(of: "_", with: " ")
        }
    }

    private var defaultDataRoot: String {
        URL(fileURLWithPath: NSHomeDirectory(), isDirectory: true)
            .appendingPathComponent(".corptie", isDirectory: true)
            .path
    }
}
