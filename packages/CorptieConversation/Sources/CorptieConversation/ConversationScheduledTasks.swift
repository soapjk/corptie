import SwiftUI
import CorptieClientCore

/// Only the expanded shortcut requests rows. Keep pagination local to the
/// current session so opening the card never changes the management list.
public struct ConversationScheduledTasks: View {
    let logicalSessionID: String
    let count: Int
    let connected: Bool
    let api: @MainActor () async throws -> ClientControlAPI
    let open: (ClientControlItem) -> Void

    public init(logicalSessionID: String, count: Int, connected: Bool,
                api: @escaping @MainActor () async throws -> ClientControlAPI,
                open: @escaping (ClientControlItem) -> Void) {
        self.logicalSessionID = logicalSessionID
        self.count = count
        self.connected = connected
        self.api = api
        self.open = open
    }

    public var body: some View {
        if connected {
            ScheduleList(logicalSessionID: logicalSessionID, api: api, open: open)
                .id(logicalSessionID)
                .id(count)
        } else {
            Text("重新连接后可查看计划任务", bundle: .module).foregroundStyle(.secondary)
        }
    }
}

private struct ScheduleList: View {
    let logicalSessionID: String
    let api: @MainActor () async throws -> ClientControlAPI
    let open: (ClientControlItem) -> Void
    @State private var items: [ClientControlItem] = []
    @State private var nextCursor: String?
    @State private var request = 0
    @State private var loading = true
    @State private var failed = false

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 6) {
                ForEach(items) { item in
                    Button { open(item) } label: {
                        ConversationScheduleLabel(name: item.name) {
                            if item.scheduleType == "once" || item.scheduleType == "interval" {
                                if let raw = item.nextRunAt, let date = ConversationTimestampText.date(from: raw) {
                                    Text(date, format: .dateTime.year().month().day().hour().minute())
                                }
                            } else if item.scheduleType == "condition" {
                                Text("条件满足时执行", bundle: .module)
                            } else if item.scheduleType == "process" {
                                Text("进程退出时执行", bundle: .module)
                            }
                        }
                    }
                    .buttonStyle(.corptieRow)
                    .accessibilityIdentifier("scheduled-tasks-open-\(item.id)")
                }
                if loading {
                    ProgressView().controlSize(.small)
                } else if failed {
                    Button(action: loadPage) {
                        HStack {
                            Text("无法读取计划任务", bundle: .module).foregroundStyle(.secondary)
                            Spacer()
                            Text("重试", bundle: .module)
                        }
                    }
                    .buttonStyle(.corptieActionRow)
                } else if nextCursor != nil {
                    Button(action: loadPage) { Text("加载更多", bundle: .module) }.buttonStyle(.corptieActionRow)
                } else if items.isEmpty {
                    Text("暂无启用中的计划任务", bundle: .module).foregroundStyle(.secondary)
                }
            }
        }
        .frame(maxHeight: 260)
        .fixedSize(horizontal: false, vertical: true)
        .task(id: request) {
            guard loading else { return }
            do {
                let page = try await api().activeAutomations(logicalSessionID: logicalSessionID, cursor: nextCursor)
                try Task.checkCancellation()
                items.append(contentsOf: page.items)
                nextCursor = page.nextCursor
                failed = false
            } catch {
                guard !Task.isCancelled else { return }
                failed = true
            }
            loading = false
        }
    }

    private func loadPage() {
        guard !loading else { return }
        loading = true
        request += 1
    }
}

public struct ConversationScheduleLabel<Detail: View>: View {
    let name: String
    @ViewBuilder let detail: () -> Detail

    public init(name: String, @ViewBuilder detail: @escaping () -> Detail) {
        self.name = name
        self.detail = detail
    }

    public var body: some View {
        HStack {
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: name).lineLimit(2)
                detail().font(.caption).foregroundStyle(.secondary)
            }
            Spacer(minLength: 8)
            Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary).accessibilityHidden(true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        #if os(iOS)
        .frame(minHeight: 44)
        #endif
        .contentShape(Rectangle())
    }
}
