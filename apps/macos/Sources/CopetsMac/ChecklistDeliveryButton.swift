import SwiftUI
import CorptieClientCore
import CorptieConversation

struct ChecklistDelivery: Identifiable, Equatable {
    let id: String
    let planID: String?
    let text: String
    let date: Date?

    var summary: String? {
        let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty, value != "本轮清单已全部完成。交付与验证结果请查看任务进展。" else { return nil }
        return value
    }

    init(row: AppKitChatTimelineRow) {
        id = row.id
        planID = row.coordinationEvent?.batchId
        text = row.nativeText
        date = row.messageDate
    }
}

struct ChecklistDeliveryButton: View {
    let records: [ChecklistDelivery]
    let plans: [String: ConversationExecutionPlan]
    let sessionID: String
    @State private var open = false
    @State private var seen: Set<String> = []

    private var key: String { "checklist.deliveries.read." + sessionID }
    private var ids: [String] { records.map(\.id) }

    var body: some View {
        Button { open = true } label: {
            HStack(spacing: 4) {
                if records.contains(where: { !seen.contains($0.id) }) {
                    Circle().fill(.green).frame(width: 6, height: 6).accessibilityLabel(L10n("新交付"))
                }
                Text("查看交付 · \(records.count)").fixedSize()
            }
        }
        .buttonStyle(.corptieAction).controlSize(.small)
        .onAppear { seen = Set(CorptieAppEnvironment.userDefaults.stringArray(forKey: key) ?? []) }
        .conversationCard(isPresented: $open) {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    ForEach(records.reversed()) { record in
                        let steps = record.planID.flatMap { plans[$0] }?.steps.filter { $0.status == "completed" } ?? []
                        VStack(alignment: .leading, spacing: 5) {
                            ForEach(steps) { step in
                                if let assignment = step.assignment, let task = assignment.workerSessionId, let session = assignment.sessionId {
                                    Button {
                                        open = false
                                        AppTabRouter.shared.openTaskSession(workerSessionId: task, sessionId: session, source: .userSelection)
                                    } label: {
                                        Label(step.text, systemImage: "checkmark")
                                    }.buttonStyle(.corptieLink)
                                } else {
                                    Label(step.text, systemImage: "checkmark")
                                }
                            }
                            if let summary = record.summary {
                                Text(CoordinationSummaryContent(kind: "delivery", text: summary).attributed)
                                    .textSelection(.enabled)
                            }
                            HStack(spacing: 4) {
                                if steps.isEmpty && record.summary == nil {
                                    Image(systemName: "checkmark").accessibilityLabel(L10n("已完成"))
                                }
                                if let date = record.date {
                                    Text(date, style: .date) + Text(" ") + Text(date, style: .time)
                                }
                            }
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        }
                        if record.id != records.first?.id { Divider() }
                    }
                }
                .font(.body)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding()
            }
            .frame(width: 360, height: 230)
            .onAppear { markRead() }
            .onChange(of: ids) { _, _ in markRead() }
        }
    }

    private func markRead() {
        let updated = seen.union(ids)
        guard updated != seen else { return }
        seen = updated
        CorptieAppEnvironment.userDefaults.set(Array(seen), forKey: key)
    }
}
