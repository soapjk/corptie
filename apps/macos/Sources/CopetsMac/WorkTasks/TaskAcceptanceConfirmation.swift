import SwiftUI
import CorptieClientCore
import CorptieConversation

struct CorptieTaskAcceptanceReviewView: View {
    let task: CorptieWorkerSession
    let isRejecting: Bool
    let rejectionError: String?
    let onClose: () -> Void
    let onReject: () -> Void

    private var results: [CorptieWorkerSessionAcceptanceResult] {
        task.completionSuggestion?.results ?? task.acceptanceAssessment?.results ?? []
    }

    var body: some View {
        VStack(spacing: 0) {
            ZStack {
                Text(L10n("自动验收结论详情"))
                    .font(.headline)

                HStack {
                    Button(action: onClose) {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 18, weight: .semibold))
                            .symbolRenderingMode(.hierarchical)
                    }
                    .buttonStyle(.corptieShaped)
                    .accessibilityLabel(L10n("关闭"))
                    .disabled(isRejecting)
                    Spacer()
                }
            }
            .padding(16)

            Divider()

            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    Text(task.title)
                        .font(.system(size: 13, weight: .semibold))
                    if results.isEmpty {
                        ContentUnavailableView(
                            L10n("暂无自动验收结论详情"),
                            systemImage: "doc.text.magnifyingglass"
                        )
                        .frame(maxWidth: .infinity, minHeight: 150)
                    } else {
                        ForEach(Array(results.enumerated()), id: \.offset) { index, result in
                            acceptanceResult(result, index: index)
                        }
                    }
                    if let rejectionError {
                        Label(rejectionError, systemImage: "exclamationmark.triangle.fill")
                            .font(.system(size: 11))
                            .foregroundStyle(.red)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(16)
            }

            Divider()

            HStack {
                Spacer()
                Button(role: .destructive, action: onReject) {
                    if isRejecting {
                        HStack(spacing: 6) {
                            ProgressView().controlSize(.small)
                            Text(L10n("取消验收通过"))
                        }
                    } else {
                        Text(L10n("取消验收通过"))
                    }
                }
                .buttonStyle(.corptieAction)
                .disabled(isRejecting)
            }
            .padding(16)
        }
        .frame(width: 480, height: 430)
        .interactiveDismissDisabled(isRejecting)
    }

    private func acceptanceResult(_ result: CorptieWorkerSessionAcceptanceResult, index: Int) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack(alignment: .firstTextBaseline) {
                Text("\(index + 1). \(result.criterion)")
                    .font(.system(size: 12, weight: .semibold))
                Spacer()
                Text(result.verdict == "passed" ? L10n("已通过") : L10n("未通过"))
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(result.verdict == "passed" ? Color.green : Color.red)
            }
            ForEach(Array(result.evidence.enumerated()), id: \.offset) { _, evidence in
                VStack(alignment: .leading, spacing: 3) {
                    Text("• \(evidence.summary)")
                        .font(.system(size: 11))
                    Text(evidence.reference)
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(.secondary)
                }
            }
        }
        .textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(11)
        .background(Color.primary.opacity(0.045), in: RoundedRectangle(cornerRadius: 8))
    }
}
