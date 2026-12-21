import SwiftUI
import CorptieConversation

struct AppearanceSettingsView: View {
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                SettingsSectionHeading(title: L10n("Navigation and appearance"), mode: L10n("Takes effect immediately"))
                LocalWallpaperSettingsView()
                    .formStyle(.columns)
                Text(L10n("工作台使用纯色阅读背景；自定义背景仍用于其他页面。"))
                    .font(.caption).foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .modifier(ConversationSkinHost())
    }
}
