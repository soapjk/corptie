import SwiftUI
import CorptieClientCore

public struct ProjectSessionAutomationSettings: View {
    private let name: String
    @Binding private var draft: ProjectAutomationDraft
    private let canManage: Bool
    private let online: Bool
    @State private var confirming = false

    public init(name: String, draft: Binding<ProjectAutomationDraft>, canManage: Bool, online: Bool) {
        self.name = name
        _draft = draft
        self.canManage = canManage
        self.online = online
    }

    public var body: some View {
        #if os(macOS)
        VStack(alignment: .leading, spacing: 10) {
            Text("会话自动化", bundle: .module).font(.headline)
            VStack(alignment: .leading, spacing: 12) {
                cleanup
                Divider()
                advance
                unavailable
            }
            .padding(12)
            .background(.primary.opacity(0.035), in: RoundedRectangle(cornerRadius: 8))
        }
        #else
        Section {
            cleanup
            advance
            unavailable
        } header: {
            Text("会话自动化", bundle: .module)
        }
        #endif
    }

    private var editable: Bool { online && canManage && draft.saved != nil }

    @ViewBuilder private var unavailable: some View {
        if !online {
            Text("离线期间仅可查看，重新连接后可编辑。", bundle: .module)
                .font(.footnote).foregroundStyle(.secondary)
        } else if !canManage || draft.saved == nil {
            Text("当前连接无法修改自动化设置。", bundle: .module)
                .font(.footnote).foregroundStyle(.secondary)
        }
    }

    private var cleanup: some View {
        Toggle(isOn: Binding(get: { draft.value.autoCleanupSessions }, set: { enabled in
            if enabled && draft.saved?.autoCleanupSessions != true {
                confirming = true
            } else {
                draft.value.autoCleanupSessions = enabled
            }
        })) {
            label("自动清理会话", icon: "trash",
                  detail: "与“清理已完成会话”共用筛选条件。任务停止活动满 30 分钟后，模型建议清理、工作树干净且已合入、所有设备均无草稿时自动永久删除。关闭后仍会批量评估。")
        }
        .toggleStyle(.switch)
        .disabled(!editable)
        .accessibilityIdentifier("project.automation.cleanup")
        .sheet(isPresented: $confirming) {
            VStack(alignment: .leading, spacing: 16) {
                Label {
                    Text("开启自动清理会话？", bundle: .module).font(.headline)
                } icon: {
                    Image(systemName: "exclamationmark.triangle").foregroundStyle(.orange)
                }
                Text(verbatim: name).font(.subheadline.weight(.medium)).lineLimit(2).truncationMode(.middle)
                Text("没有清单的任务会话也会参与评估。有清单时须全部完成。保护期内收到新消息或检测到工作树有改动，就会取消本次清理。", bundle: .module)
                Text("到期后将永久删除会话历史、专属工作树和本地分支，无法恢复。", bundle: .module)
                    .fontWeight(.medium)
                HStack {
                    Spacer()
                    Button { confirming = false } label: { Text("取消", bundle: .module) }
                        .buttonStyle(.corptieInline).keyboardShortcut(.cancelAction)
                    Button(role: .destructive) {
                        draft.value.autoCleanupSessions = true
                        confirming = false
                    } label: { Text("确认开启", bundle: .module) }
                    .buttonStyle(.corptieDestructive)
                    .disabled(!editable)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            .padding(24)
            #if os(macOS)
            .frame(width: 420)
            #else
            .presentationDetents([.medium, .large])
            #endif
        }
    }

    private var advance: some View {
        Toggle(isOn: $draft.value.autoAdvanceSessions) {
            label("自动推进", icon: "forward",
                  detail: "模型提前停下且下一步明确时，继续执行已授权的工作。需要你确认、已手动暂停或验证预算用尽时，不会自动推进。")
        }
        .toggleStyle(.switch)
        .disabled(!editable)
        .accessibilityIdentifier("project.automation.advance")
    }

    private func label(_ title: LocalizedStringKey, icon: String, detail: LocalizedStringKey) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 9) {
            Image(systemName: icon).frame(width: 18).foregroundStyle(.secondary).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                Text(title, bundle: .module).fontWeight(.medium)
                Text(detail, bundle: .module).font(.footnote).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}
