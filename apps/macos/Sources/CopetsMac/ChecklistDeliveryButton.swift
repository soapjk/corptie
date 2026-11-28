import SwiftUI
import CorptieClientCore
import CorptieConversation

struct ChecklistDelivery: Identifiable, Equatable {
    let id: String
    let planID: String?
    let text: String
    let date: Date?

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
                    Circle().fill(.green).frame(width: 6, height: 6).accessibilityLabel("新交付")
                }
                Text("查看交付 · \(records.count)").fixedSize()
            }
        }
        .buttonStyle(.bordered).controlSize(.small)
        .onAppear { seen = Set(CorptieAppEnvironment.userDefaults.stringArray(forKey: key) ?? []) }
        .popover(isPresented: $open) {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    ForEach(records.reversed()) { record in
                        VStack(alignment: .leading, spacing: 5) {
                            if let date = record.date { Text(date, style: .date) + Text(" ") + Text(date, style: .time) }
                            Text(CoordinationSummaryContent(kind: "delivery", text: record.text).attributed)
                                .font(.body).textSelection(.enabled)
                            if let planID = record.planID, let plan = plans[planID] {
                                ForEach(plan.steps.filter { $0.status == "completed" }) { step in
                                    if let assignment = step.assignment, let task = assignment.taskId, let session = assignment.sessionId {
                                        Button(step.text) {
                                            open = false
                                            AppTabRouter.shared.openTaskSession(taskId: task, sessionId: session, source: .userSelection)
                                        }.buttonStyle(.link)
                                    } else {
                                        Label(step.text, systemImage: "checkmark")
                                    }
                                }
                            }
                        }
                        if record.id != records.first?.id { Divider() }
                    }
                }
                .font(.caption)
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
