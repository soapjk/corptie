import AppKit
import CorptieClientCore
import SwiftUI
import CorptieConversation
@preconcurrency import UserNotifications

struct NotificationSettingsView: View {
    @ObservedObject private var preferences = SessionNotificationPreferences.shared
    @State private var authorizationStatus: UNAuthorizationStatus?
    @State private var systemNotificationsUnavailable = false
    @State private var allSessionsWaitingSoundId =
        SessionCompletionSoundManager.selectedAllSessionsWaitingSoundId()

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                VStack(alignment: .leading, spacing: 5) {
                    Text(L10n("Choose which operations and task-state changes should notify you."))
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(CorptiePalette.secondaryText)
                }

                OperationNotificationSettingsSection()

                VStack(alignment: .leading, spacing: 12) {
                    notificationToggle(
                        L10n("计划任务通知"),
                        description: L10n("计划任务完成、终态失败、取消或过期时通知；周期完成会自动覆盖，避免刷屏。"),
                        isOn: $preferences.notifyOnAutomations
                    )
                    Divider()
                    notificationToggle(
                        L10n("All sessions are waiting for interaction"),
                        description: L10n("Notify once when at least one session was running and no sessions remain running."),
                        isOn: $preferences.notifyWhenAllSessionsWaiting
                    )
                    allSessionsWaitingSoundPicker
                        .padding(.leading, 22)
                        .disabled(!preferences.notifyWhenAllSessionsWaiting)
                    Divider()
                    notificationToggle(
                        L10n("A session completes"),
                        description: L10n("Notify when a session changes from Running to Complete."),
                        isOn: $preferences.notifyOnComplete
                    )
                    notificationToggle(
                        L10n("A session needs interaction"),
                        description: L10n("Notify when a session changes from Running to Blocked."),
                        isOn: $preferences.notifyOnBlocked
                    )
                    notificationToggle(
                        L10n("A session fails"),
                        description: L10n("Notify when a session changes from Running to Failed."),
                        isOn: $preferences.notifyOnFailed
                    )
                }
                .padding(14)
                .background(Color.primary.opacity(0.035), in: RoundedRectangle(cornerRadius: 12))

                VStack(alignment: .leading, spacing: 10) {
                    HStack {
                        Label(authorizationLabel, systemImage: authorizationSymbol)
                            .font(.system(size: 12, weight: .semibold))
                        Spacer()
                        if systemNotificationsUnavailable {
                            EmptyView()
                        } else if authorizationStatus == .notDetermined {
                            Button(L10n("Allow Notifications")) {
                                requestAuthorization()
                            }
                            .buttonStyle(.corptieAction)
                        } else if authorizationStatus == .denied {
                            Button(L10n("Open System Settings")) {
                                openSystemNotificationSettings()
                            }
                            .buttonStyle(.corptieAction)
                        }
                    }
                    Text(L10n("If the final session event also makes every session wait, Corptie sends only the combined notification."))
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(CorptiePalette.secondaryText)
                        .fixedSize(horizontal: false, vertical: true)
                    HStack {
                        Button(L10n("Send Test Notification")) {
                            SessionCompletionSoundManager.sendTestNotification()
                            Task { await refreshAuthorizationStatus() }
                        }
                        .buttonStyle(.corptieAction)
                        .disabled(systemNotificationsUnavailable)
                        Spacer()
                        Text(L10n("Per-session sounds are configured in Session Settings."))
                            .font(.system(size: 10, weight: .medium))
                            .foregroundStyle(CorptiePalette.secondaryText)
                    }
                }
            }
            .padding(.vertical, 4)
        }
        .padding(.horizontal, 2)
        .task {
            await refreshAuthorizationStatus()
        }
    }

    private func notificationToggle(
        _ title: String,
        description: String,
        isOn: Binding<Bool>
    ) -> some View {
        Toggle(isOn: isOn) {
            VStack(alignment: .leading, spacing: 3) {
                Text(title)
                    .font(.system(size: 12, weight: .semibold))
                Text(description)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(CorptiePalette.secondaryText)
            }
        }
        .toggleStyle(.checkbox)
    }

    private var allSessionsWaitingSoundPicker: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 8) {
                Label(L10n("Waiting Notification Sound"), systemImage: "speaker.wave.2")
                    .font(.system(size: 11, weight: .semibold))
                Spacer(minLength: 12)
                CorptiePicker("", selection: $allSessionsWaitingSoundId) {
                    ForEach(SessionCompletionSoundManager.options) { option in
                        Text(L10n(option.label)).tag(option.id)
                    }
                }
                .labelsHidden()
                .frame(width: 132)

                Button {
                    SessionCompletionSoundManager.previewSound(allSessionsWaitingSoundId)
                } label: {
                    Image(systemName: "play.fill")
                }
                .buttonStyle(.corptieInline)
                .disabled(selectedAllSessionsWaitingSoundOption.systemSoundName == nil)
                .accessibilityLabel(L10n("Preview"))
                .help(L10n("Preview the selected waiting notification sound"))
            }
            Text(L10n("Played when all running sessions have stopped and some work still needs your attention."))
                .font(.system(size: 10, weight: .medium))
                .foregroundStyle(CorptiePalette.secondaryText)
                .fixedSize(horizontal: false, vertical: true)
        }
        .onChange(of: allSessionsWaitingSoundId) { _, soundId in
            SessionCompletionSoundManager.setSelectedAllSessionsWaitingSoundId(soundId)
        }
    }

    private var selectedAllSessionsWaitingSoundOption: SessionCompletionSoundOption {
        SessionCompletionSoundManager.option(for: allSessionsWaitingSoundId)
    }

    private var authorizationLabel: String {
        if systemNotificationsUnavailable {
            return L10n("System notifications require the packaged app")
        }
        return switch authorizationStatus {
        case .authorized, .provisional, .ephemeral:
            L10n("System notifications allowed")
        case .denied:
            L10n("System notifications denied")
        case .notDetermined:
            L10n("System notification permission not requested")
        case nil:
            L10n("Checking notification permission…")
        @unknown default:
            L10n("System notification status unavailable")
        }
    }

    private var authorizationSymbol: String {
        if systemNotificationsUnavailable {
            return "shippingbox"
        }
        return switch authorizationStatus {
        case .authorized, .provisional, .ephemeral: "checkmark.circle.fill"
        case .denied: "exclamationmark.triangle.fill"
        default: "bell.badge"
        }
    }

    private func requestAuthorization() {
        guard let center = SystemNotificationCenter.currentIfAvailable() else { return }
        Task {
            _ = try? await center.requestAuthorization(options: [.alert, .sound])
            await refreshAuthorizationStatus()
        }
    }

    private func refreshAuthorizationStatus() async {
        guard let center = SystemNotificationCenter.currentIfAvailable() else {
            systemNotificationsUnavailable = true
            authorizationStatus = nil
            return
        }
        systemNotificationsUnavailable = false
        let settings = await center.notificationSettings()
        authorizationStatus = settings.authorizationStatus
    }

    private func openSystemNotificationSettings() {
        let bundleID = Bundle.main.bundleIdentifier ?? "com.corptie.mac"
        let urls = [
            URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension?bundleIdentifier=\(bundleID)"),
            URL(string: "x-apple.systempreferences:com.apple.preference.notifications")
        ].compactMap { $0 }
        for url in urls where NSWorkspace.shared.open(url) {
            break
        }
    }
}

private struct OperationNotificationSettingsSection: View {
    @Bindable private var preferences = OperationNotificationManager.shared.preferences

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(L10n("Basic Operation Notifications")).font(.headline)
            Toggle(L10n("Enable operation notifications"), isOn: $preferences.enabled)
            VStack(alignment: .leading, spacing: 10) {
                Toggle(L10n("Operation completed"), isOn: $preferences.success)
                Toggle(L10n("Operation failed or partially completed"), isOn: $preferences.failure)
                Toggle(L10n("Operation needs attention"), isOn: $preferences.attention)
                Toggle(L10n("Operation cancelled"), isOn: $preferences.cancellation)
                Divider()
                ForEach(OperationNotificationCategory.allCases, id: \.rawValue) { category in
                    Toggle(L10n(category.title), isOn: Binding(
                        get: { preferences.categoryEnabled(category) },
                        set: { preferences.setCategory(category, enabled: $0) }))
                }
                Divider()
                Toggle(L10n("Operation notification sound"), isOn: $preferences.sound)
                Toggle(L10n("Hide operation details in notifications"), isOn: $preferences.hideDetails)
                Toggle(L10n("Suppress notifications while viewing the operation"), isOn: $preferences.suppressWhenVisible)
            }.disabled(!preferences.enabled)
            Text(L10n("Notifications follow operations started on this device. Closing a page does not stop notifications. Turning notifications off does not stop operations."))
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
        .toggleStyle(.checkbox)
        .padding(14)
        .background(Color.primary.opacity(0.035), in: RoundedRectangle(cornerRadius: 12))
    }
}
