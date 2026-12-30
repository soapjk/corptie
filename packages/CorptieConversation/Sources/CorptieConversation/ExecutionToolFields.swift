import CorptieClientCore
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// The fields come from the same bounded, sanitized payload on both platforms.
public struct ExecutionToolFields: View {
    @Environment(\.locale) private var locale
    private let step: ConversationExecutionStep
    public init(step: ConversationExecutionStep) { self.step = step }

    nonisolated public static func supports(_ step: ConversationExecutionStep) -> Bool {
        guard let tool = step.tool, step.changeSet == nil, step.plan == nil, step.subagent == nil else { return false }
        return tool.input?.isEmpty == false || tool.result?.isEmpty == false || tool.commandOutcome == "output_not_recorded"
    }

    public var body: some View {
        let zh = locale.identifier.hasPrefix("zh")
        VStack(alignment: .leading, spacing: 6) {
            Divider()
            if let input = step.tool?.input, !input.isEmpty {
                field(step.isCommand ? (zh ? "命令" : "Command") : (zh ? "输入" : "Input"), input)
            }
            if let result = step.tool?.result, !result.isEmpty {
                field(zh ? "输出" : "Output", result)
            } else if step.tool?.commandOutcome == "output_not_recorded" {
                Text(zh ? "未记录命令输出" : "Command output was not recorded")
                    .font(.caption).foregroundStyle(.secondary)
            }
            #if os(macOS)
            Divider()
            #endif
        }
        .padding(.vertical, 4)
    }

    private func field(_ label: String, _ value: String) -> some View {
        #if os(macOS)
        HStack(alignment: .top, spacing: 10) {
            Text(verbatim: label).font(.caption).foregroundStyle(.secondary)
                .frame(width: 55, alignment: .leading)
            ConversationDetailBoundedScroll(maximumHeight: 280) { content(value) }
            copy(label, value)
        }
        #else
        VStack(alignment: .leading, spacing: 2) {
            HStack {
                Text(verbatim: label).font(.subheadline).foregroundStyle(.secondary)
                Spacer()
                copy(label, value)
            }
            content(value)
        }
        #endif
    }

    private func content(_ value: String) -> some View {
        Text(verbatim: value)
            .font(.system(.callout, design: .monospaced))
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func copy(_ label: String, _ value: String) -> some View {
        let name = (locale.identifier.hasPrefix("zh") ? "复制" : "Copy ") + label
        return Button {
            #if os(macOS)
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(value, forType: .string)
            #else
            UIPasteboard.general.string = value
            #endif
        } label: {
            Image(systemName: "doc.on.doc")
                #if os(iOS)
                .frame(width: 44, height: 44)
                #else
                .frame(width: 22, height: 20)
                #endif
                .contentShape(Rectangle())
        }
        .buttonStyle(.corptieInline)
        .foregroundStyle(.secondary)
        .accessibilityLabel(Text(verbatim: name))
        .help(Text(verbatim: name))
    }
}

#if os(iOS)
public struct ExecutionSelectionSheet: View {
    @Environment(\.locale) private var locale
    @Environment(\.dismiss) private var dismiss
    private let selection: ExecutionSelection
    public init(selection: ExecutionSelection) { self.selection = selection }

    public var body: some View {
        let step = selection.step
        let label = ExecutionToolLabel(action: step, live: true, language: locale.identifier, ordinal: selection.ordinal)
        let position = selection.count > 1 ? "\(selection.ordinal) / \(selection.count)" : nil
        let meta = [position, label.stateLabel, label.duration, label.exitStatus].compactMap { $0 }
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    Text(verbatim: [label.title, label.preview].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " "))
                        .font(.headline).lineLimit(2)
                    if !meta.isEmpty {
                        Text(verbatim: meta.joined(separator: " · ")).font(.subheadline)
                            .foregroundStyle(.secondary).monospacedDigit()
                    }
                }
                Spacer()
                Button { dismiss() } label: {
                    Image(systemName: "xmark").font(.body.weight(.semibold))
                        .frame(width: 32, height: 32).background(.secondary.opacity(0.12), in: Circle())
                        .frame(width: 44, height: 44).contentShape(Rectangle())
                }
                .buttonStyle(.corptieInline)
                .accessibilityLabel(Text("关闭", bundle: .module))
            }
            ScrollView {
                if let plan = step.plan {
                    ExecutionPlanChecklist(plan: plan)
                } else if ExecutionToolFields.supports(step) {
                    ExecutionToolFields(step: step)
                } else {
                    Text(verbatim: step.subagent == nil ? ExecutionStepDetailPresentation.fullText(step) :
                            ExecutionSubagentPresentation.fullText(step: step, languageCode: locale.identifier))
                        .font(.system(.callout, design: .monospaced))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
        .padding(.horizontal, 20)
        .padding(.top, 20)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
}
#endif
