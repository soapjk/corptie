import SwiftUI
import CorptieClientCore

public struct ExecutionStepCard<TextContent: View>: View {
    let step: ConversationExecutionStep
    let isCommentary: Bool
    let structuredPresentation: ExecutionStructuredStepPresentation?
    let hasOverflow: Bool
    let textContent: () -> TextContent
    @State private var showsFull = false
    @Environment(\.locale) private var locale

    public init(step: ConversationExecutionStep, isCommentary: Bool,
                structuredPresentation: ExecutionStructuredStepPresentation?, hasOverflow: Bool,
                @ViewBuilder textContent: @escaping () -> TextContent) {
        self.step = step
        self.isCommentary = isCommentary
        self.structuredPresentation = structuredPresentation
        self.hasOverflow = hasOverflow
        self.textContent = textContent
    }

    var tint: Color {
        switch step.state {
        case .running: .accentColor
        case .completed: .green
        case .failed: .red
        case .cancelled, .unknown: .secondary
        }
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            if isCommentary {
                textContent()
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else if let subagent = ExecutionSubagentPresentation(step: step, languageCode: locale.identifier) {
                ExecutionSubagentActivityView(presentation: subagent)
            } else if let plan = step.plan {
                if plan.steps.count > 12 {
                    ScrollView {
                        ExecutionPlanChecklist(plan: plan)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .frame(maxHeight: 300)
                } else {
                    ExecutionPlanChecklist(plan: plan)
                }
            } else if let structuredPresentation {
                ExecutionStructuredStepView(presentation: structuredPresentation)
            } else {
                textContent()
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            if !isCommentary, hasOverflow {
                Button("查看完整内容") { showsFull = true }.buttonStyle(.corptieAction)
                    .font(.caption2)
                    .accessibilityIdentifier("execution-step-full-details")
            }
        }
        .padding(8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(tint.opacity(0.045), in: RoundedRectangle(cornerRadius: 8))
        .overlay {
            RoundedRectangle(cornerRadius: 8)
                .strokeBorder(tint.opacity(0.16), lineWidth: 1)
        }
        .sheet(isPresented: $showsFull) {
            ExecutionFullDetails(step: step)
        }
    }
}

private struct ExecutionFullDetails: View {
    let step: ConversationExecutionStep
    @Environment(\.dismiss) private var dismiss
    @Environment(\.locale) private var locale

    var body: some View {
        NavigationStack {
            ScrollView {
                Text(step.subagent == nil ? ExecutionStepDetailPresentation.fullText(step)
                     : ExecutionSubagentPresentation.fullText(step: step, languageCode: locale.identifier))
                    .font(.system(.caption, design: .monospaced))
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding()
            }
            .navigationTitle("执行详情")
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("关闭") { dismiss() }.buttonStyle(.corptieInline)
                }
            }
        }
        #if os(iOS)
        .presentationDetents([.medium, .large])
        #else
        .frame(minWidth: 360, minHeight: 280)
        #endif
    }
}
