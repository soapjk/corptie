import SwiftUI
import CorptieConversation

struct AppearanceSettingsView: View {
    @AppStorage("ui.navigation.showLabels", store: CorptieAppEnvironment.userDefaults) private var showsNavigationLabels = false
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                SettingsSectionHeading(title: L10n("Navigation and appearance"), mode: L10n("Takes effect immediately"))
                Toggle(L10n("显示导航文字"), isOn: $showsNavigationLabels)
                    .help(L10n("展开左侧导航名称，也可右键导航栏切换。"))
                LocalWallpaperSettingsView()
                    .formStyle(.columns)
                Text("工作台使用纯色阅读背景；自定义背景仍用于其他页面。")
                    .font(.caption).foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .modifier(ConversationSkinHost())
    }
}
