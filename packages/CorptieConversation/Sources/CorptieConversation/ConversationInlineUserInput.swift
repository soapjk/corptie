import SwiftUI
import CorptieClientCore

public enum ConversationUserInputInteractionPolicy {
    /// A single declared choice is a complete answer; composite forms need a submit action.
    public static func directSelectionQuestionID(_ request: ConversationUserInput) -> String? {
        guard request.questions.count == 1, let question = request.questions.first,
              question.options != nil, question.selectionMode != "multiple", !question.isOther else { return nil }
        return question.id
    }
}

public extension View {
    func conversationInputCardSurface() -> some View {
        modifier(ConversationContentSurface(cornerRadius: 14, isMessage: true, role: .interaction))
            .overlay {
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .strokeBorder(Color.primary.opacity(0.12))
                    .allowsHitTesting(false)
            }
    }
}

struct ConversationInputModeLabel: View {
    @Environment(\.conversationStrings) private var strings
    let question: ConversationUserInput.Question
    var submitsDirectly = false

    var body: some View {
        // Unspecified mode allows combined answers except for the one-tap choice flow.
        Text(strings(submitsDirectly || question.selectionMode == "single" ? "单选" : "多选"))
            .font(.caption)
            .foregroundStyle(.secondary)
            .fixedSize()
    }
}

/// One inline form for both timelines. Accepted answers remain visible in the card.
public struct ConversationInlineUserInput: View {
    @Environment(\.conversationStrings) private var strings
    public let request: ConversationUserInput
    public let status: String?
    public let respond: ([String: [String]], String) async throws -> Void
    public let afterSubmit: () async -> Void

    @State private var selected: [String: Set<String>] = [:]
    @State private var typed: [String: String] = [:]
    @State private var submittedOptions: [String: Set<String>] = [:]
    @State private var submittedAnswersLocally: [String: [String]] = [:]
    @State private var submitting = false
    @State private var submittedLocally = false
    @State private var cancelledLocally = false
    @State private var errorText: String?

    public init(request: ConversationUserInput, status: String?,
                respond: @escaping ([String: [String]], String) async throws -> Void,
                afterSubmit: @escaping () async -> Void = {}) {
        self.request = request
        self.status = status
        self.respond = respond
        self.afterSubmit = afterSubmit
    }

    private var isPending: Bool { status == "pending" && !submittedLocally }
    private var directSelectionQuestionID: String? {
        ConversationUserInputInteractionPolicy.directSelectionQuestionID(request)
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                let question = request.questions.count == 1 ? request.questions.first : nil
                let header = question?.header ?? ""
                Label(header.isEmpty ? strings("需要你的输入") : header, systemImage: "questionmark.bubble")
                    .font(.title3.weight(.semibold))
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .accessibilityAddTraits(.isHeader)
                if let question, question.options != nil {
                    Spacer(minLength: 0)
                    ConversationInputModeLabel(question: question, submitsDirectly: directSelectionQuestionID != nil)
                }
            }
            if isPending {
                ConversationInputFields(request: request, selected: $selected, typed: $typed,
                                        onOptionSelected: selectOption)
                    .disabled(submitting)
                if directSelectionQuestionID == nil || request.canCancel == true {
                    let buttons = actions
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 8) { buttons }
                        VStack(alignment: .trailing, spacing: 8) { buttons }
                    }
                    .frame(maxWidth: .infinity, alignment: .trailing)
                    .disabled(submitting)
                }
            } else {
                ConversationInputFields(request: request,
                                        selected: .constant(displayedSelection), typed: .constant([:]),
                                        readOnly: true,
                                        showsSubmittedText: (submittedLocally && !cancelledLocally) || status == "submitted",
                                        submittedAnswers: displayedAnswers)
                Text(statusText).font(.caption).foregroundStyle(.secondary)
                    .textSelection(.enabled)
            }
            if submitting { ProgressView(strings("正在提交…")).controlSize(.small) }
            if let errorText, status != "submitted", status != "cancelled" {
                Text(errorText).font(.caption).foregroundStyle(.red)
                    .textSelection(.enabled)
                    .accessibilityAddTraits(.updatesFrequently)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("conversation-user-input")
    }

    @ViewBuilder private var actions: some View {
        if request.canCancel == true {
            Button(role: .cancel) { Task { await submit(cancelling: true) } } label: {
                Text(strings("取消请求"))
                    #if os(iOS)
                    .frame(maxWidth: .infinity, minHeight: 38)
                    #else
                    .padding(.horizontal, 12).frame(minHeight: 36)
                    #endif
            }
            #if os(iOS)
            .buttonStyle(.corptieAction)
            #else
            .buttonStyle(.corptieInline)
            #endif
            .accessibilityIdentifier("user-input-cancel")
        }
        if directSelectionQuestionID == nil {
            Button { Task { await submit() } } label: {
                Text(strings("提交答案")).fontWeight(.semibold)
                    #if os(iOS)
                    .frame(maxWidth: .infinity, minHeight: 38)
                    #else
                    .padding(.horizontal, 10).frame(minHeight: 30)
                    #endif
            }
            .buttonStyle(.corptiePrimary)
            .disabled(request.answers(selected: selected, typed: typed) == nil)
            .accessibilityIdentifier("user-input-submit")
        }
    }

    private var displayedSelection: [String: Set<String>] {
        if let authoritative = request.selectedOptions {
            return authoritative.mapValues(Set.init)
        }
        return submittedOptions.isEmpty ? selected : submittedOptions
    }

    private var displayedAnswers: [String: [String]]? {
        request.submittedAnswers ?? (submittedLocally && !cancelledLocally ? submittedAnswersLocally : nil)
    }

    private var statusText: String {
        if cancelledLocally || status == "cancelled" { return "已取消请求" }
        if submittedLocally || status == "submitted" { return "已提交，答案已显示" }
        switch status {
        case "dispatching": return "正在提交，等待确认"
        case "awaiting_confirmation": return "提交结果待同步，请勿重复提交"
        case "expired": return "此问题已失效"
        default: return "此问题暂时无法回答"
        }
    }

    private func selectOption(_ questionID: String, _ label: String) {
        guard directSelectionQuestionID == questionID, !submitting else { return }
        selected[questionID] = [label]
        Task { await submit(answersOverride: [questionID: [label]]) }
    }

    private func submit(cancelling: Bool = false, answersOverride: [String: [String]]? = nil) async {
        guard !submitting, isPending,
              let answers = cancelling ? [:] : (answersOverride ?? request.answers(selected: selected, typed: typed)) else { return }
        submitting = true
        errorText = nil
        defer { submitting = false }
        do {
            try await respond(answers, cancelling ? "cancel" : "submit")
            submittedOptions = request.questions.reduce(into: [:]) { result, question in
                guard let options = question.options else { return }
                let allowed = Set(options.map(\.label))
                result[question.id] = Set((answers[question.id] ?? []).filter(allowed.contains))
            }
            submittedAnswersLocally = cancelling ? [:] : answers
            submittedLocally = true
            cancelledLocally = cancelling
            await afterSubmit()
        } catch {
            errorText = error.localizedDescription
        }
    }
}

/// The host binds a decision to a specific timeline item. Opening this sheet
/// does not change the selected conversation or attach its timeline.
public struct ConflictProcessingTarget: Identifiable, Sendable {
    /// The scoped row that opened the panel. The target can be a separate processing Session.
    public let sourceSessionID: String?
    public let sessionID: String
    public let jobID: String?
    public let messageID: String?
    public let title: String
    public let reason: String
    public var id: String { (sourceSessionID ?? "") + "/" + sessionID + "/" + (messageID ?? "") }

    public init(sessionID: String, messageID: String?, title: String, reason: String, jobID: String? = nil,
                sourceSessionID: String? = nil) {
        self.sourceSessionID = sourceSessionID
        self.jobID = jobID
        self.sessionID = sessionID
        self.messageID = messageID
        self.title = title
        self.reason = reason
    }
}

public struct ConflictProcessingPanel: View {
    @Environment(\.conversationStrings) private var strings
    public typealias Question = (request: ConversationUserInput?, status: String?)
    let target: ConflictProcessingTarget
    let recovery: (String, Bool) async throws -> Bool
    let load: (String) async throws -> Question
    let respond: (String, [String: [String]], String) async throws -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var question: Question?
    @State private var failure: String?
    @State private var attempt = 0
    @State private var canRetry = false
    @State private var retrying = false
    @State private var retryResult: String?

    public init(target: ConflictProcessingTarget, transport: @escaping @MainActor () async throws -> BackendTransport) {
        self.init(target: target, recovery: { id, retry in
            let api = ClientWorktreeAPI(transport: try await transport())
            let job = try await api.job(id)
            guard job.supports("retry"), job.phase != "conflict_waiting_for_user" else {
                if retry { throw NSError(domain: "CorptieIntegration", code: 409, userInfo: [NSLocalizedDescriptionKey: "作业状态已变化，当前无法重试。"]) }
                return false
            }
            if retry { _ = try await api.retry(jobId: id) }
            return !retry
        }) { id in
            let api = ClientSessionAPI(transport: try await transport())
            let page = try await api.messages(sessionId: target.sessionID, around: id)
            guard let item = page.items.first(where: { $0.id == id }) else { throw ClientConnectionError.invalidResponse }
            return (item.userInput, item.status)
        } respond: { id, answers, action in
            let api = ClientSessionAPI(transport: try await transport())
            let receipt = try await api.respondToUserInput(sessionId: target.sessionID, itemId: id, answers: answers, action: action)
            guard ["submitted", "cancelled"].contains(receipt.status) else { throw ClientConnectionError.invalidResponse }
        }
    }

    public init(target: ConflictProcessingTarget, recovery: @escaping (String, Bool) async throws -> Bool, load: @escaping (String) async throws -> Question,
                respond: @escaping (String, [String: [String]], String) async throws -> Void) {
        self.target = target
        self.recovery = recovery
        self.load = load
        self.respond = respond
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                Text(target.title).font(.headline)
                Spacer()
                Button(strings("关闭")) { dismiss() }.buttonStyle(.corptieInline)
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if let request = question?.request, let id = target.messageID {
                        ConversationInlineUserInput(request: request, status: question?.status) { answers, action in
                            try await respond(id, answers, action)
                        }
                    } else {
                        Text(target.reason).textSelection(.enabled)
                        if let failure {
                            Text(failure).foregroundStyle(.secondary)
                            Button(strings("重新加载")) { attempt += 1 }.buttonStyle(.corptieActionRow)
                        } else if target.messageID != nil && question == nil {
                            ProgressView()
                        }
                    }
                    if let id = target.jobID, canRetry, question?.request == nil {
                        Button(strings("重试此合并作业")) {
                            retrying = true
                            Task {
                                defer { retrying = false }
                                do {
                                    canRetry = try await recovery(id, true)
                                    retryResult = "已请求重试，请查看子任务的最新进度。"
                                } catch { retryResult = error.localizedDescription }
                            }
                        }.buttonStyle(.corptieActionRow).disabled(retrying)
                    }
                    if let retryResult { Text(retryResult).font(.callout) }
                }.frame(maxWidth: .infinity, alignment: .leading)
            }
        }.padding()
        .task(id: target.jobID) {
            guard let id = target.jobID else { return }
            do { canRetry = try await recovery(id, false) }
            catch { if !Task.isCancelled { retryResult = error.localizedDescription } }
        }
        .task(id: attempt) {
            guard let id = target.messageID else { return }
            failure = nil
            do { question = try await load(id) }
            catch { if !Task.isCancelled { failure = error.localizedDescription } }
        }
    }
}
