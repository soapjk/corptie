import AppKit
import CorptieClientCore
import CorptieConversation
import SwiftUI

/// Keep queue observation local to the second line of the header.
struct ComposerStatusSurface: View {
    let sessionID: String
    let status: TaskStatus?
    let isReady: Bool
    let notReadyReason: SessionNotReadyReason?
    let renderInputs: SessionPageRenderInputs?

    var body: some View {
        let timeline = SessionTimelineRepository.shared.state(for: sessionID)
        if let page = renderInputs {
            ConversationHeaderStatusRow(isReady: isReady,
                readinessTitle: notReadyReason?.presentationTitle ?? L10n("Session Not Ready"),
                readinessMessage: notReadyReason?.presentationMessage ?? L10n("This Session cannot accept messages right now."),
                readinessCode: notReadyReason?.code, executionState: status?.sharedExecutionState,
                activity: page.restart?.text ?? page.syncActivity ?? timeline.syncActivity,
                queuePaused: timeline.messageQueue.pausedGeneration != nil)
        } else {
            ThreadMetaView(sessionID: sessionID, status: status, isReady: isReady,
                notReadyReason: notReadyReason, activityStatus: timeline.syncActivity)
        }
    }
}

struct ComposerUsageSurface: View {
    let sessionID: String
    let renderInputs: SessionPageRenderInputs?
    let compact: Bool

    var body: some View {
        if let page = renderInputs {
            let external = page.session.external
            let legacyHost = ClientWorkspaceScope.isScoped(sessionID) && page.session.workspaceConfiguration == nil
            let provider = legacyHost ? nil : page.providers.first { $0.id == external?.provider }
            ChatUsageBar(sessionID: sessionID,
                usage: page.usage?.matching(provider: external?.provider, model: external?.currentModel),
                loadState: page.usageLoadState, inline: true, compact: compact,
                accountSupported: provider?.supports("usage.account.read"),
                contextSupported: provider?.supports("usage.session.read"),
                usageController: page.detachedUsageController)
        } else {
            ThreadUsageView(sessionID: sessionID, compact: compact)
        }
    }
}

struct ComposerModelSelectionSurface: View {
    let modelCatalog: ProviderCatalogStore
    let backendClient: BackendClient
    let renderInputs: SessionPageRenderInputs?
    let maximumWidth: CGFloat
    let session: TaskSession?
    var compact: Bool = false

    var body: some View {
        if let page = renderInputs {
            SessionModelMenuSurface(models: page.models, defaultModelID: page.defaultModel,
                defaultReasoningLevel: page.defaultReasoning, loadingModels: page.loadingModels,
                switchingModel: page.switchingModel, switchingReasoning: page.switchingReasoning,
                backendClient: backendClient, maxWidth: maximumWidth, session: session,
                activity: page.activity, renderInputs: page, compact: compact)
        } else { CodexModelMenu(modelCatalog: modelCatalog, maxWidth: maximumWidth, session: session,
            compact: compact) }
    }

}

struct ComposerAttachmentsSurface: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var appeared = false
    let images: [ComposerDraftImage]
    let files: [ComposerDraftFile]
    let onRemoveFile: (ComposerDraftFile) -> Void
    let onRemove: (ComposerDraftImage) -> Void

    let voiceDraft: ComposerVoiceDraft?
    init(images: [ComposerDraftImage], files: [ComposerDraftFile], voiceDraft: ComposerVoiceDraft? = nil,
         onRemoveFile: @escaping (ComposerDraftFile) -> Void,
         onRemove: @escaping (ComposerDraftImage) -> Void) {
        self.images = images
        self.files = files
        self.onRemoveFile = onRemoveFile
        self.voiceDraft = voiceDraft
        self.onRemove = onRemove
    }

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: ComposerShellMetrics.attachmentSpacing) {
                if let voiceDraft { ComposerVoiceChips(draft: voiceDraft) }
                ForEach(files) { file in
                    HStack(spacing: 6) {
                        Image(systemName: "doc")
                        Text(verbatim: file.fileName)
                            .lineLimit(1).truncationMode(.middle).frame(maxWidth: 180)
                        Button { onRemoveFile(file) } label: {
                            Image(systemName: "xmark.circle.fill")
                        }
                        .buttonStyle(.corptieShaped)
                        .accessibilityLabel(Text(L10nFormat("移除附件 %@", file.fileName)))
                    }
                    .font(.callout)
                    .padding(.horizontal, 10)
                    .frame(height: 36)
                    .background(.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 8))
                    .help(file.fileName)
                }
                ForEach(images) { image in
                    ComposerImageChip(
                        imageURL: image.previewURL,
                        onPreview: {
                            guard let local = image.local else { return }
                            ChatImageGalleryViewer.shared.show([ChatTimelineImage(managedPath: "local-draft:" + image.id,
                                displayURL: local.fileURL, originalPath: nil)], selected: 0)
                        },
                        onRemove: { onRemove(image) }
                    )
                }
            }
            .padding(.horizontal, 9)
            .padding(.top, 8)
            .padding(.bottom, 4)
        }
        .frame(height: ComposerShellMetrics.attachmentStripHeight)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.1)) { strip in
            strip.opacity(appeared || reduceMotion ? 1 : 0)
        }
        .onAppear { appeared = true }
    }

}

/// Only the trailing controls observe reduced motion and animate stop-button
/// insertion. Builders are evaluated once per new value, never stored.

private struct ComposerImageChip: View {
    let imageURL: URL?
    let onPreview: () -> Void
    let onRemove: () -> Void
    @State private var thumbnail: NSImage?

    var body: some View {
        ZStack(alignment: .topTrailing) {
            Group {
                if let thumbnail { Image(nsImage: thumbnail).resizable().scaledToFill() }
                else { Image(systemName: "photo").foregroundStyle(.secondary) }
            }
            .frame(width: 48, height: 48)
            .background(Color.black.opacity(0.04))
            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            .onTapGesture(perform: onPreview)

            Button(action: onRemove) {
                Image(systemName: "xmark.circle.fill")
                    .symbolRenderingMode(.palette)
                    .foregroundStyle(.white, .black.opacity(0.66))
            }
            .buttonStyle(.corptieShaped)
            .offset(x: 5, y: -5)
            .help(L10n("Remove image"))
        }
        .padding(.trailing, 3)
        .task(id: imageURL) {
            guard let imageURL, imageURL.isFileURL else { thumbnail = nil; return }
            let data = await Task.detached { try? Data(contentsOf: imageURL) }.value
            guard !Task.isCancelled else { return }
            thumbnail = data.flatMap(NSImage.init(data:))
        }
    }
}

struct ComposerGlassActionBackground: View {
    @Environment(\.isLiquidGlass) private var isLiquidGlass
    let tint: Color

    var body: some View {
        if !isLiquidGlass {
            // 原生降级：简洁圆按钮
            Circle()
                .fill(tint.opacity(0.14))
        } else if #available(macOS 26.0, *) {
            Circle()
                .fill(.clear)
                .glassEffect(.clear.tint(tint.opacity(0.11)), in: .circle)
        } else {
            Circle()
                .fill(.ultraThinMaterial)
                .overlay {
                    Circle()
                        .fill(tint.opacity(0.07))
                }
        }
    }
}

enum DraftComposerUsageSource {
    case pending
    case local(URL)
    case workspace(BackendTransport)

    @MainActor init(catalog: ProviderCatalogStore?, baseURL: URL) {
        guard let catalog else { self = .pending; return }
        if let transport = catalog.creationTransport { self = .workspace(transport) }
        else { self = .local(baseURL) }
    }

    struct Identity: Hashable {
        let route: ObjectIdentifier?
        let provider: String
        let model: String?
    }

    var hostID: String {
        if case .workspace(let route) = self, let scope = route.workspaceScope { return scope.hostID.uuidString }
        return "local"
    }

    func identity(provider: String, model: String?) -> Identity {
        if case .workspace(let route) = self {
            return Identity(route: ObjectIdentifier(route), provider: provider, model: model)
        }
        return Identity(route: nil, provider: provider, model: model)
    }

    func read(provider: String, model: String?) async throws -> SessionUsageResponse? {
        switch self {
        case .pending: return nil
        case .local(let baseURL):
            let snapshot = try await ClientHostUsageAPI(baseURL: baseURL).providerUsage(provider: provider, model: model)
            return snapshot.matching(provider: provider, model: model)
        case .workspace(let route):
            guard let scope = route.workspaceScope else { throw ClientConnectionError.invalidCredential }
            return try await ClientProviderSettingsAPI(transport: route, expectedHost: scope.hostID.uuidString)
                .draftUsage(provider: provider, model: model)
        }
    }
}

/// One stored read per draft scope, cancelled with the leaf. No timer or global observation.
struct DraftComposerUsageSurface: View {
    let provider: String
    let model: String?
    let supported: Bool?
    let source: DraftComposerUsageSource

    var body: some View {
        if !provider.isEmpty {
            CreationComposerUsage(supported: supported != false, read: {
                try await source.read(provider: provider, model: model)
            }, open: {
                AppTabRouter.shared.openProviderQuota(provider, hostID: source.hostID)
            })
        }
    }
}
