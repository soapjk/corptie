import SwiftUI
import CorptieClientCore

/// The request must outlive the sheet so closing it cannot cancel a long fork.
@MainActor
public final class SessionForkBackgroundOperation {
    public init() {}
    public static let shared = SessionForkBackgroundOperation()
    private var inFlight = Set<String>()

    public func isRunning(_ requestID: String) -> Bool { inFlight.contains(requestID) }

    public func run(requestID: String, operation: @escaping @MainActor () async -> Void) {
        guard inFlight.insert(requestID).inserted else { return }
        Task {
            defer { inFlight.remove(requestID) }
            await operation()
        }
    }
}

public struct ConversationForkSheet: View {
    let selection: SessionForkSelection
    let load: (SessionForkSelection) async throws -> SessionForkPreview
    let submit: @MainActor (SessionForkSelection, String, String, String, String) async -> Void
    let localize: (String) -> String
    public init(selection: SessionForkSelection, localize: @escaping (String) -> String,
                load: @escaping (SessionForkSelection) async throws -> SessionForkPreview,
                submit: @escaping @MainActor (SessionForkSelection, String, String, String, String) async -> Void) {
        self.selection = selection
        self.localize = localize
        self.load = load
        self.submit = submit
    }
    @Environment(\.dismiss) private var dismiss
    @State private var preview: SessionForkPreview?
    @State private var title = ""
    @State private var priority = "medium"
    @State private var requestID = UUID().uuidString
    @State private var errorText: String?
    @FocusState private var titleFocused: Bool

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Label(preview?.kind == "worker" ? localize("Create Task Branch") : localize("Create Chat Branch"),
                  systemImage: "arrow.triangle.branch")
                .font(.headline)
                .padding(.bottom, 16)
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if let preview {
                        sourceCard(preview)
                        VStack(alignment: .leading, spacing: 12) {
                            TextField(localize("Name"), text: $title).focused($titleFocused)
                            if !title.isEmpty && !EntityTitlePolicy.isValid(title) { Text(localize(EntityTitlePolicy.guidance)).font(.caption).foregroundStyle(.red) }
                            if let project = preview.projectName { LabeledContent("Project", value: project) }
                            if let agent = preview.agentName { LabeledContent("Role", value: agent) }
                            LabeledContent(localize("Model"), value: [preview.providerName, preview.model, preview.reasoningLevel]
                                .compactMap { $0 }.joined(separator: " · "))
                            if preview.kind == "worker" {
                                CorptiePicker(localize("Priority"), selection: $priority) {
                                    Text(localize("Low")).tag("low")
                                    Text(localize("Medium")).tag("medium")
                                    Text(localize("High")).tag("high")
                                }
                                .frame(maxWidth: 220, alignment: .leading)
                            }
                        }
                        .textFieldStyle(.roundedBorder)
                        Label(preview.hasWorktree
                              ? localize("History through this turn and the current workspace, including uncommitted changes, will be copied. No instruction will run automatically.")
                              : localize("History through this turn will be copied. No instruction will run automatically."),
                              systemImage: "info.circle")
                            .font(.caption).foregroundStyle(.secondary)
                    } else if errorText == nil {
                        ProgressView(localize("Loading branch details…")).controlSize(.small)
                    }
                    if let errorText {
                        Label(errorText, systemImage: "exclamationmark.triangle.fill")
                            .font(.callout).foregroundStyle(.red).textSelection(.enabled)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            Divider().padding(.vertical, 14)
            HStack {
                Spacer()
                Button(localize("Cancel")) { dismiss() }.buttonStyle(.corptieInline).keyboardShortcut(.cancelAction)
                Button(localize("Create Branch")) { create() }.buttonStyle(.corptiePrimary)
                    .keyboardShortcut(.defaultAction)
                    .disabled(preview == nil || !EntityTitlePolicy.isValid(title))
            }
        }
        .padding(22)
        #if os(macOS)
        .frame(width: 520)
        .frame(minHeight: 420, idealHeight: 620, maxHeight: 720)
        #endif
        .task(id: selection.id) {
            do {
                let value = try await load(selection)
                preview = value
                title = value.suggestedTitle
                priority = value.priority
                titleFocused = true
            } catch { errorText = error.localizedDescription }
        }
    }

    @MainActor private func create() {
        guard let preview, EntityTitlePolicy.isValid(title) else { return }
        let selection = selection
        let requestID = requestID
        let sourceBindingID = preview.sourceBindingId
        let title = title
        let priority = priority
        let submit = submit
        SessionForkBackgroundOperation.shared.run(requestID: requestID) {
            await submit(selection, requestID, sourceBindingID, title, priority)
        }
        dismiss()
    }

    private func sourceCard(_ preview: SessionForkPreview) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Label(String(format: localize("Branch from %@ · Turn %d"), preview.sourceSessionTitle, preview.sourceTurnNumber),
                  systemImage: "arrow.turn.down.right")
                .font(.caption.weight(.semibold))
            Text(preview.sourceExcerpt.isEmpty ? localize("This turn has no text preview.") : preview.sourceExcerpt)
                .font(.callout)
                .foregroundStyle(.secondary)
                .lineLimit(4)
                .textSelection(.enabled)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 10))
        .accessibilityElement(children: .combine)
    }

}
