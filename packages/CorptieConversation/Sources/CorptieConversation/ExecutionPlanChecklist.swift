import SwiftUI
import CorptieClientCore

public extension ConversationExecutionPlan {
    func progressLabel(locale: Locale) -> String {
        let strings = ConversationStrings(locale: locale)
        if lifecycle == "unknown" { return strings("计划更新暂不可用") }
        if steps.isEmpty { return strings("暂无计划步骤") }
        return strings.format("计划 %lld/%lld", steps.count { $0.status == "completed" }, steps.count)
    }
}

/// A structured checklist inside an execution card. Step identity survives plan revisions,
/// so SwiftUI can update a changed status without replacing the whole text leaf.
public struct ExecutionPlanChecklist: View {
    public let plan: ConversationExecutionPlan
    @Environment(\.locale) private var locale
    @Environment(\.conversationStrings) private var strings
    @ScaledMetric(relativeTo: .caption) private var titleSize: CGFloat = 10.5
    @ScaledMetric(relativeTo: .caption) private var explanationSize: CGFloat = 10
    @ScaledMetric(relativeTo: .caption) private var markerWidth: CGFloat = 13

    public init(plan: ConversationExecutionPlan) {
        self.plan = plan
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 5) {
                Image(systemName: "list.bullet.clipboard")
                    .accessibilityHidden(true)
                Text(plan.progressLabel(locale: locale))
            }
            .font(.system(size: titleSize, weight: .semibold))
            .foregroundStyle(.secondary)

            if let state = plan.continuation {
                Text(LocalizedStringKey(state.reason ?? state.statusTitle), bundle: .module).font(.caption2).foregroundStyle(.secondary)
            }
            if let explanation = plan.explanation, !explanation.isEmpty {
                Text(explanation)
                    .font(.system(size: explanationSize))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if !plan.steps.isEmpty {
                VStack(alignment: .leading, spacing: 5) {
                    ForEach(plan.steps) { step in
                        HStack(alignment: .firstTextBaseline, spacing: 7) {
                            Text(step.marker)
                                .font(.system(size: titleSize, weight: .bold))
                                .foregroundStyle(color(for: step.status))
                                .frame(width: markerWidth, alignment: .center)
                                .accessibilityHidden(true)
                            Text(step.text)
                                .font(.system(size: titleSize))
                                .foregroundStyle(step.status == "completed" ? .secondary : .primary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityElement(children: .ignore)
                        .accessibilityLabel(strings.format("%@，%@", statusLabel(for: step.status), step.text))
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityIdentifier("execution-plan-\(plan.planId)")
    }

    private func color(for status: String) -> Color {
        switch status {
        case "completed": .green
        case "inProgress": .accentColor
        case "failed": .red
        default: .secondary
        }
    }

    private func statusLabel(for status: String) -> String {
        switch status {
        case "completed": strings("已完成")
        case "inProgress": strings("进行中")
        case "failed": strings("失败")
        case "cancelled": strings("已取消")
        case "pending": strings("待开始")
        default: strings("状态待确认")
        }
    }
}
