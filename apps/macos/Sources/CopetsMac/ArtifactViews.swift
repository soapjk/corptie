import AppKit
import SwiftUI
import CorptieClientCore
import CorptieConversation

struct ArtifactSectionView: View {
    @ObservedObject private var client = ArtifactAPIClient.shared
    let projectId: String
    let workerSessionId: String?

    @State private var selection: ProjectArtifact?
    @State private var showCreate = false
    @State private var importReceipt: ArtifactImportReceipt?
    @State private var isImporting = false
    @State private var collectionObserver = UUID()
    @State private var showsAllReferences = false

    private var loadState: ArtifactCollectionLoadState {
        if let workerSessionId { return client.taskLoadStates[workerSessionId] ?? .idle }
        return client.projectLoadStates[projectId] ?? .idle
    }

    private var canExpand: Bool {
        let count: Int
        switch loadState {
        case .idle: count = 0
        case .loading(let previous), .failed(_, let previous): count = previous?.count ?? 0
        case .loaded(let artifacts): count = artifacts.count
        }
        return count > 2 || client.hasMore(projectId: projectId, workerSessionId: workerSessionId)
    }

    var body: some View {
        ConversationInspectorSection(title: workerSessionId == nil ? L10n("Artifacts") : L10n("Artifact 引用"),
            systemImage: "doc.on.doc", headerActions: {
                Text("\(CorptieAppEnvironment.displayName) · :\(CorptieAppEnvironment.backendPort)")
                    .font(.system(size: 8, weight: .medium))
                    .foregroundStyle(CorptieAppEnvironment.isDevelopment ? Color.orange : Color.secondary)
                Menu {
                    Button(L10n("Create Artifact")) { showCreate = true }
                    Button(L10n("Import Local Document")) { importDocument() }.disabled(isImporting)
                } label: { ConversationDetailHeaderIcon(systemName: "plus") }
                .corptieIconMenuStyle()
                .menuIndicator(.hidden)
                .help(L10n("Add Artifact"))
                .accessibilityLabel(L10n("Add Artifact"))
                if canExpand {
                    Button { showsAllReferences.toggle() } label: {
                        ConversationDetailHeaderIcon(systemName: showsAllReferences ? "chevron.up" : "chevron.down")
                    }
                    .buttonStyle(.corptieInline)
                    .help(showsAllReferences ? L10n("收起 Artifact") : L10n("展开全部 Artifact"))
                    .accessibilityLabel(showsAllReferences ? L10n("收起 Artifact") : L10n("展开全部 Artifact"))
                }
        }) {

            artifactLoadContent

            if showsAllReferences && client.hasMore(projectId: projectId, workerSessionId: workerSessionId) {
                Button(L10n("Load more Artifacts")) {
                    Task { await client.loadMore(projectId: projectId, workerSessionId: workerSessionId) }
                }
                .buttonStyle(.corptieInline)
                .frame(maxWidth: .infinity, alignment: .center)
            }

            if let receipt = importReceipt {
                Label(L10nFormat("SHA-256 %@… · %lld bytes · source preserved", String(receipt.contentHash.prefix(12)), receipt.byteLength), systemImage: "checkmark.shield")
                    .font(.system(size: 9)).foregroundStyle(.green)
            }
        }
        .task(id: workerSessionId.map { "task:\($0)" } ?? "project:\(projectId)") {
            client.showCollection(collectionObserver, projectId: projectId, workerSessionId: workerSessionId)
            showsAllReferences = false
            await refresh()
        }
        .task(id: "\(workerSessionId ?? projectId):\(showsAllReferences)") {
            guard showsAllReferences, let workerSessionId else { return }
            await client.loadRemainingTaskReferences(projectId: projectId, workerSessionId: workerSessionId)
        }
        .onDisappear { client.hideCollection(collectionObserver) }
        .sheet(item: $selection) { artifact in
            ArtifactDetailContainer(
                artifactId: artifact.artifactId,
                projectId: projectId,
                workerSessionId: workerSessionId
            ) { Task { await refresh() } }
        }
        .sheet(isPresented: $showCreate) {
            ArtifactCreateView(projectId: projectId, workerSessionId: workerSessionId) {
                showCreate = false
                Task { await refresh() }
            }
        }
    }

    @ViewBuilder
    private var artifactLoadContent: some View {
        switch loadState {
        case .idle:
            artifactLoading
        case .loading(let previous):
            if let previous {
                Label(L10n("Refreshing Artifacts — displayed data may be stale."), systemImage: "clock.arrow.circlepath")
                    .font(.system(size: 9)).foregroundStyle(.secondary)
                artifactRows(previous)
            } else {
                artifactLoading
            }
        case .loaded(let artifacts):
            if !artifacts.isEmpty {
                artifactRows(artifacts)
            }
        case .failed(let message, let previous):
            VStack(alignment: .leading, spacing: 6) {
                Label(message, systemImage: "exclamationmark.triangle")
                    .font(.system(size: 9)).foregroundStyle(.red).textSelection(.enabled)
                Button(L10n("Retry")) { Task { await refresh() } }
                    .buttonStyle(.corptieInline)
                    .accessibilityHint(L10n("Retry loading Artifacts"))
                if let previous {
                    Text(L10n("Displayed Artifact data may be stale."))
                        .font(.system(size: 9)).foregroundStyle(.secondary)
                    artifactRows(previous)
                }
            }
        }
    }

    private var artifactLoading: some View {
        HStack(spacing: 7) {
            ProgressView().controlSize(.small)
            Text(L10n("Loading Artifacts…"))
                .font(.system(size: 10)).foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .combine)
    }

    private func artifactRows(_ artifacts: [ProjectArtifact]) -> some View {
        let owner = workerSessionId.flatMap { EntityAPIClient.shared.task($0)?.logicalSessionId }
        return LazyVStack(spacing: 6) {
            ForEach(showsAllReferences ? artifacts : Array(artifacts.prefix(2))) { artifact in
                let focus = ArtifactVersionSelectionPolicy.focus(for: artifact, logicalSessionID: owner)
                Button {
                    AppTabRouter.shared.openResource(focus)
                } label: {
                    ConversationArtifactRow(title: artifact.title, summary: artifact.summary,
                        visibility: artifact.visibility.rawValue,
                        version: focus.version ?? artifact.currentVersion,
                        revoked: artifact.status == "revoked",
                        required: artifact.references.contains { $0.required && $0.revokedAt == nil },
                        pendingVersion: artifact.references.contains { $0.pendingVersion != nil && $0.revokedAt == nil })
                    .detailRailReferenceRowStyle()
                }
                .buttonStyle(.corptieContainer)
                .disabled(artifact.status == "revoked" || (workerSessionId != nil && focus.referenceId == nil))
            }
        }
    }

    private func refresh() async {
        if let workerSessionId { await client.refresh(workerSessionId: workerSessionId) }
        else { await client.refresh(projectId: projectId) }
    }

    private func importDocument() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        guard panel.runModal() == .OK, let url = panel.url else { return }
        isImporting = true
        Task {
            let imported = await client.importFile(
                projectId: projectId,
                fileURL: url,
                visibility: workerSessionId == nil ? .projectPrivate : .sessionPrivate,
                workerSessionId: workerSessionId
            )
            importReceipt = imported?.receipt
            isImporting = false
            await refresh()
        }
    }
}

enum ArtifactVersionSelectionPolicy {
    static func focus(for artifact: ProjectArtifact, logicalSessionID: String?) -> ClientResourceFocus {
        let pin = logicalSessionID.flatMap { owner in
            artifact.references.first {
                !owner.isEmpty && ($0.logicalSessionId ?? $0.sessionId) == owner && $0.revokedAt == nil
            }
        }
        let version = ConversationInspectorPolicy.preferredArtifactVersion(pinned: pin?.pinnedVersion,
            approved: artifact.approvedVersion, current: artifact.currentVersion)
        let hash = pin?.pinnedHash ?? artifact.versions.first { $0.version == version }?.contentHash
        return .init(id: artifact.artifactId, version: version, hash: hash,
                     projectId: artifact.projectId, referenceId: pin?.referenceId)
    }
}

struct ArtifactDetailContainer: View {
    @ObservedObject private var client = ArtifactAPIClient.shared
    let artifactId: String
    let projectId: String
    let workerSessionId: String?
    let onChanged: () -> Void

    var body: some View {
        if let artifact = client.artifact(
            artifactId: artifactId,
            projectId: projectId,
            workerSessionId: workerSessionId
        ) {
            ArtifactDetailView(artifact: artifact, workerSessionId: workerSessionId, onChanged: onChanged)
                .id("\(artifact.artifactId):\(artifact.resourceVersion)")
        } else {
            ContentUnavailableView(
                L10n("Artifact Unavailable"),
                systemImage: "doc.badge.ellipsis",
                description: Text(L10n("This Artifact is no longer available in the current scope."))
            )
            .frame(width: 520, height: 320)
        }
    }
}

private struct ArtifactCreateView: View {
    @ObservedObject private var client = ArtifactAPIClient.shared
    @Environment(\.dismiss) private var dismiss
    let projectId: String
    let workerSessionId: String?
    let onCreated: () -> Void

    @State private var title = ""
    @State private var summary = ""
    @State private var content = ""
    @State private var relation = "implementation_spec"
    @State private var required = false
    @State private var versionPolicy = "fixed"
    @State private var isSaving = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(L10n("Create Private Artifact")).font(.title3.bold())
            TextField(L10n("Title"), text: $title)
            TextField(L10n("Bounded summary (injected into Session index)"), text: $summary)
            TextEditor(text: $content)
                .font(.system(.body, design: .monospaced))
                .frame(minHeight: 220)
                .scrollContentBackground(.hidden)
                .corptieFieldBackground()
            if workerSessionId != nil {
                CorptiePicker(L10n("Relation"), selection: $relation) {
                    ForEach(["implementation_spec", "security_requirement", "test_plan", "research_evidence", "handoff", "acceptance_evidence"], id: \.self) { Text($0).tag($0) }
                }
                Toggle(L10n("Required"), isOn: $required)
                CorptiePicker(L10n("Version Policy"), selection: $versionPolicy) {
                    Text("fixed").tag("fixed")
                    Text("latest-approved").tag("latest_approved")
                }
            }
            HStack {
                Spacer()
                Button(L10n("Cancel")) { dismiss() }.buttonStyle(.corptieInline)
                Button(L10n("Create")) { create() }.buttonStyle(.corptiePrimary)
                    .keyboardShortcut(.defaultAction)
                    .disabled(title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isSaving)
            }
        }
        .padding(20)
        .frame(width: 560, height: 480)
    }

    private func create() {
        isSaving = true
        Task {
            let artifact = await client.create(
                projectId: projectId, title: title, summary: summary, content: content,
                visibility: workerSessionId == nil ? .projectPrivate : .sessionPrivate,
                workerSessionId: workerSessionId, relation: relation, required: required, versionPolicy: versionPolicy
            )
            isSaving = false
            if artifact != nil { onCreated(); dismiss() }
        }
    }
}

private struct ArtifactDetailView: View {
    @ObservedObject private var client = ArtifactAPIClient.shared
    @Environment(\.dismiss) private var dismiss
    let artifact: ProjectArtifact
    let workerSessionId: String?
    let onChanged: () -> Void

    @State private var detail: ArtifactDetailEnvelope?
    @State private var selectedVersion: Int
    @State private var offset = 0
    @State private var showPublish = false
    @State private var showSupersede = false
    @State private var exportTarget: URL?
    @State private var showExportConfirm = false
    @State private var showRepositoryExportConfirm = false
    @State private var isOpeningInSystemApplication = false
    @State private var savedCopy: ClientResourceExport?
    @State private var openTask: Task<Void, Never>?
    @State private var openError: String?
    @State private var readTurnExecutionId = UUID().uuidString

    init(artifact: ProjectArtifact, workerSessionId: String?, onChanged: @escaping () -> Void) {
        self.artifact = artifact
        self.workerSessionId = workerSessionId
        self.onChanged = onChanged
        let owner = workerSessionId.flatMap { EntityAPIClient.shared.task($0)?.logicalSessionId }
        _selectedVersion = State(initialValue: ArtifactVersionSelectionPolicy.focus(
            for: artifact, logicalSessionID: owner).version ?? artifact.currentVersion)
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                VStack(alignment: .leading) {
                    Text(artifact.title).font(.headline)
                    Text("\(artifact.artifactId) · \(artifact.visibility.rawValue)").font(.caption2).foregroundStyle(.secondary).textSelection(.enabled)
                }
                Spacer()
                CorptiePicker("", selection: Binding(get: { selectedVersion }, set: { value in
                    if value != selectedVersion { offset = 0; selectedVersion = value }
                })) {
                    ForEach(artifact.versions, id: \.version) { Text("v\($0.version) \($0.approvalStatus)").tag($0.version) }
                }.frame(width: 130)
                Menu {
                    if let detail, detail.mimeType == "application/vnd.corptie.repository-reference" ||
                        DocumentFileType.canOpen(detail.mimeType) {
                        Button(L10n(DocumentFileType.canOpen(detail.mimeType) ? "保存并打开…" : "Open with System Application")) {
                            openWithSystemApplication()
                        }.disabled(isOpeningInSystemApplication || detail.version != selectedVersion)
                        Divider()
                    }
                    if can("publish_and_repin") || can("publish") {
                        Button(L10n("Publish New Version")) { showPublish = true }
                            .disabled(detail?.version != selectedVersion || (workerSessionId != nil && can("publish_and_repin") && detail?.referenceId == nil))
                    }
                    Button(L10n("Secure Export")) { chooseExport() }
                    if can("supersede") {
                        Button(L10n("Mark Superseded"), role: .destructive) { showSupersede = true }
                    }
                } label: { Image(systemName: "ellipsis.circle") }
                .corptieIconMenuStyle()
                Button(L10n("Close")) { dismiss() }.buttonStyle(.corptieInline)
                    .keyboardShortcut(.cancelAction)
            }.padding(14)
            Divider()
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    metadata
                    references
                    audit
                }.padding(16)
            }
            .frame(maxHeight: 210)
            .fixedSize(horizontal: false, vertical: true)
            Divider()
            contentPage
                .padding(16)
        }
        .frame(width: 720, height: 680)
        .task(id: "\(selectedVersion):\(offset)") {
            let version = selectedVersion, pageOffset = offset
            detail = nil
            let page = await client.detail(
                artifact: artifact,
                version: version,
                offset: pageOffset,
                turnExecutionId: readTurnExecutionId
            )
            guard !Task.isCancelled, selectedVersion == version, offset == pageOffset else { return }
            detail = page
        }
        .sheet(isPresented: $showPublish) {
            ArtifactPublishView(artifact: artifact, workerSessionId: workerSessionId, selection: detail) {
                showPublish = false
                onChanged()
                dismiss()
            }
        }
        .confirmationDialog(L10n("Mark this Artifact superseded?"), isPresented: $showSupersede) {
            Button(L10n("Mark Superseded"), role: .destructive) { Task { if await client.markSuperseded(artifactId: artifact.artifactId) { onChanged(); dismiss() } } }
        }
        .confirmationDialog(L10n("Export verified private content to the selected local path?"), isPresented: $showExportConfirm) {
            Button(L10n("Export")) { exportConfirmed() }
            Button(L10n("Cancel"), role: .cancel) { exportTarget = nil }
        } message: {
            Text(L10n("This confirms a local export. Repository destinations require a separate confirmation."))
        }
        .confirmationDialog(L10n("The selected destination is inside a Git Repository. Write the Artifact there?"), isPresented: $showRepositoryExportConfirm) {
            Button(L10n("Write to Repository"), role: .destructive) { repositoryExportConfirmed() }
            Button(L10n("Cancel"), role: .cancel) { exportTarget = nil }
        } message: {
            Text(L10n("The exported document may be staged, committed, or uploaded by later Git operations. Corptie will not perform those operations now."))
        }
        .onDisappear { openTask?.cancel(); savedCopy = nil }
        .onChange(of: selectedVersion) { _, _ in openTask?.cancel(); savedCopy = nil }
        .resourceFileExporter($savedCopy, openAfterSaving: true) { openError = $0 }
        .alert(
            L10n("Unable to Open Artifact"),
            isPresented: Binding(
                get: { openError != nil },
                set: { if !$0 { openError = nil } }
            )
        ) {
            Button(L10n("OK"), role: .cancel) { openError = nil }
        } message: {
            Text(openError ?? "")
        }
    }

    private var metadata: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(artifact.summary.isEmpty ? L10n("No summary") : artifact.summary)
            if let detail {
                Text("\(detail.totalBytes) bytes")
                    .font(.caption2).foregroundStyle(.secondary).textSelection(.enabled)
            }
        }
    }

    private var references: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(L10n("References and Impact")).font(.caption.bold())
            ForEach(artifact.references) { reference in
                HStack {
                    Text("\(reference.relation) · \(reference.logicalSessionId ?? reference.sessionId ?? "-") · v\(reference.pinnedVersion)")
                    if reference.required { Text(L10n("Required")).foregroundStyle(.orange) }
                    if let pending = reference.pendingVersion, can("acknowledge_reference") {
                        Button(L10nFormat("v%lld pending — acknowledge", pending)) { Task { if await client.acknowledge(referenceId: reference.referenceId) { onChanged(); dismiss() } } }
                            .buttonStyle(.corptieAction)
                            .foregroundStyle(.orange)
                    }
                    Spacer()
                    if reference.revokedAt == nil && can("revoke_reference") {
                        Button(L10n("Revoke"), role: .destructive) { Task { if await client.revoke(referenceId: reference.referenceId, reason: "Revoked by local user") { onChanged(); dismiss() } } }
                            .buttonStyle(.corptieAction)
                    }
                }.font(.caption)
            }
        }
    }

    private func can(_ action: String) -> Bool {
        workerSessionId == nil || artifact.availableActions?.contains(action) == true
    }

    private var contentPage: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(L10n("Content Page")).font(.caption.bold())
                Spacer()
                Button(L10n("Previous")) { if let previous = ArtifactContentPagingPolicy.previousOffset(currentOffset: offset) { offset = previous } }
                    .buttonStyle(.corptieAction)
                    .disabled(offset == 0)
                Button(L10n("Next")) { if let next = detail?.range.nextOffset { offset = next } }
                    .buttonStyle(.corptieAction)
                    .disabled(detail?.range.nextOffset == nil)
            }
            ArtifactContentPreview(
                content: detail?.content
                    ?? (artifact.visibility == .repositoryTracked ? artifact.repositoryLocator ?? "" : L10n("Loading…"))
            )
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .corptieFormPanel(cornerRadius: 7)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var audit: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(L10n("Audit")).font(.caption.bold())
            ForEach(artifact.audit.prefix(30)) { event in
                Text("\(event.createdAt) · \(event.action) · \(event.actorId)").font(.caption2).foregroundStyle(.secondary)
            }
        }
    }

    private func chooseExport() {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = artifact.title.replacingOccurrences(of: "/", with: "-") + ".md"
        guard panel.runModal() == .OK, let url = panel.url else { return }
        exportTarget = url
        showExportConfirm = true
    }

    private func exportConfirmed() {
        guard let exportTarget else { return }
        Task {
            let outcome = await client.export(artifact: artifact, version: selectedVersion, destinationURL: exportTarget, confirmRepositoryWrite: false, confirmOverwrite: true)
            if outcome == .repositoryConfirmationRequired {
                showRepositoryExportConfirm = true
            } else {
                self.exportTarget = nil
            }
        }
    }

    private func repositoryExportConfirmed() {
        guard let exportTarget else { return }
        Task {
            _ = await client.export(artifact: artifact, version: selectedVersion, destinationURL: exportTarget, confirmRepositoryWrite: true, confirmOverwrite: true)
            self.exportTarget = nil
        }
    }

    private func openWithSystemApplication() {
        guard !isOpeningInSystemApplication, let detail, detail.version == selectedVersion else { return }
        isOpeningInSystemApplication = true
        openTask = Task {
            defer { isOpeningInSystemApplication = false; openTask = nil }
            do {
                let focus = ClientResourceFocus(id: detail.artifactId, version: detail.version,
                    hash: detail.contentHash, referenceId: detail.referenceId)
                if detail.mimeType == "application/vnd.corptie.repository-reference" {
                    let receipt = try await client.localFile(focus)
                    try Task.checkCancellation()
                    openError = await ArtifactSystemApplicationOpener.open(receipt)
                    return
                }
                let api = ClientResourceAPI(transport: CorptieAppEnvironment.backendTransport, route: .desktop)
                let current = try await api.detail(focus.id, version: focus.version, referenceId: focus.referenceId)
                let pin = try current.selection(for: focus)
                guard current.resource.capabilities.contains("export"), DocumentFileType.canOpen(pin.mimeType)
                else { throw ClientConnectionError.invalidCredential }
                let copy = try await api.export(current.resource, selected: pin, referenceId: focus.referenceId)
                try Task.checkCancellation()
                guard selectedVersion == detail.version, self.detail?.referenceId == focus.referenceId else { return }
                savedCopy = copy
            } catch is CancellationError { } catch let error as EntityLaunchError {
                openError = localizedOpenError(error)
            } catch {
                ClientFailureDiagnostics.log(error, operation: "ArtifactViews." + #function)
                openError = L10nFormat("The system could not open this Artifact: %@", error.localizedDescription)
            }
        }
    }

    private func localizedOpenError(_ error: EntityLaunchError) -> String {
        switch error.code {
        case "ARTIFACT_LOCAL_FILE_NOT_FOUND":
            L10n("The Artifact file no longer exists.")
        case "ARTIFACT_LOCAL_FILE_PERMISSION_DENIED":
            L10n("Corptie does not have permission to open this Artifact file.")
        case "ARTIFACT_LOCAL_FILE_NOT_FILE":
            L10n("The Artifact's local path is not a regular file.")
        default:
            error.localizedDescription
        }
    }
}

struct ArtifactContentPreview: NSViewRepresentable {
    let content: String

    func makeNSView(context: Context) -> NSScrollView {
        Self.makeScrollView(content: content)
    }

    func updateNSView(_ scrollView: NSScrollView, context: Context) {
        guard let textView = scrollView.documentView as? NSTextView,
              Self.update(textView: textView, content: content) else { return }
        textView.scrollToBeginningOfDocument(nil)
    }

    static func makeScrollView(content: String) -> NSScrollView {
        let scrollView = NSTextView.scrollableTextView()
        scrollView.hasVerticalScroller = true
        scrollView.hasHorizontalScroller = false
        scrollView.autohidesScrollers = true
        scrollView.drawsBackground = false

        guard let textView = scrollView.documentView as? NSTextView else { return scrollView }
        textView.isEditable = false
        textView.isSelectable = true
        textView.isRichText = false
        textView.importsGraphics = false
        textView.drawsBackground = false
        textView.font = .monospacedSystemFont(ofSize: 11, weight: .regular)
        textView.textContainerInset = NSSize(width: 10, height: 10)
        textView.isVerticallyResizable = true
        textView.isHorizontallyResizable = false
        textView.autoresizingMask = [.width]
        textView.textContainer?.widthTracksTextView = true
        textView.textContainer?.containerSize = NSSize(width: 0, height: CGFloat.greatestFiniteMagnitude)
        textView.string = content
        return scrollView
    }

    @discardableResult
    static func update(textView: NSTextView, content: String) -> Bool {
        guard textView.string != content else { return false }
        textView.string = content
        return true
    }
}

private struct ArtifactPublishView: View {
    @ObservedObject private var client = ArtifactAPIClient.shared
    @Environment(\.dismiss) private var dismiss
    let artifact: ProjectArtifact
    let workerSessionId: String?
    let selection: ArtifactDetailEnvelope?
    let onPublished: () -> Void
    @State private var summary: String
    @State private var content = ""

    init(artifact: ProjectArtifact, workerSessionId: String?, selection: ArtifactDetailEnvelope?, onPublished: @escaping () -> Void) {
        self.artifact = artifact
        self.workerSessionId = workerSessionId
        self.selection = selection
        self.onPublished = onPublished
        _summary = State(initialValue: artifact.summary)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(L10n("Publish New Artifact Version")).font(.headline)
            TextField(L10n("Summary"), text: $summary)
            TextEditor(text: $content).font(.system(.body, design: .monospaced)).frame(minHeight: 260)
            Text(L10n("Started CorptieTasks remain pinned. latest-approved references receive an audited impact notice requiring acknowledgement."))
                .font(.caption).foregroundStyle(.orange)
            HStack {
                Spacer()
                Button(L10n("Cancel")) { dismiss() }.buttonStyle(.corptieInline)
                Button(L10n("Publish")) {
                    Task {
                        if await client.publish(artifact: artifact, workerSessionId: workerSessionId, content: content,
                                                summary: summary, selection: selection) {
                            onPublished()
                            dismiss()
                        }
                    }
                }.buttonStyle(.corptiePrimary).disabled(content.isEmpty)
            }
        }.padding(20).frame(width: 580, height: 440)
    }
}
