import AppKit
import CorptieClientCore
import CorptieConversation
import SwiftUI

/// Usage/restart observation stays in this footer leaf, away from the native
/// editor. This is a dependency boundary, not a parent view-producing getter.
struct ComposerStatusSurface: View {
    let sessionID: String
    let status: TaskStatus?
    let isReady: Bool
    let notReadyReason: SessionNotReadyReason?
    let activityStatus: String?
    let renderInputs: SessionPageRenderInputs?
    var compact = false

    var body: some View {
        if let page = renderInputs {
            ConversationComposerStatusRow(isReady: isReady,
                readinessTitle: notReadyReason?.presentationTitle ?? L10n("Session Not Ready"),
                readinessMessage: notReadyReason?.presentationMessage ?? L10n("This Session cannot accept messages right now."),
                readinessCode: notReadyReason?.code, executionState: status?.sharedExecutionState,
                activity: page.restart?.text ?? activityStatus, compact: compact) {
                    ChatUsageBar(sessionID: sessionID, usage: page.usage?.matching(provider: page.session.external?.provider, model: page.session.external?.currentModel), loadState: page.usageLoadState, inline: true, compact: compact, accountSupported: page.providers.first { $0.id == page.session.external?.provider }?.supports("usage.account.read"),
                        contextSupported: page.providers.first { $0.id == page.session.external?.provider }?.supports("usage.session.read"))
                }
        } else {
            ThreadMetaView(sessionID: sessionID, status: status, isReady: isReady,
                notReadyReason: notReadyReason, activityStatus: activityStatus)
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
    let images: [ComposerDraftImage]
    let onRemove: (ComposerDraftImage) -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: ComposerShellMetrics.attachmentSpacing) {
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
            .buttonStyle(.corptieInline)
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
                .overlay {
                    Circle()
                        .strokeBorder(Color.white.opacity(0.18), lineWidth: 0.6)
                }
                .overlay {
                    Circle()
                        .strokeBorder(tint.opacity(0.2), lineWidth: 0.6)
                }
        } else {
            Circle()
                .fill(.ultraThinMaterial)
                .overlay {
                    Circle()
                        .fill(tint.opacity(0.07))
                }
                .overlay {
                    Circle()
                        .strokeBorder(tint.opacity(0.2), lineWidth: 0.6)
                }
        }
    }
}

/// One stored read per draft scope, cancelled with the leaf. No timer or global observation.
struct DraftComposerUsageSurface: View {
    let provider: String
    let model: String?
    let supported: Bool?
    let baseURL: URL
    @State private var usage: SessionUsageResponse?
    @State private var loadState: UsageLoadState = .loading

    var body: some View {
        ChatUsageBar(sessionID: "", usage: usage, loadState: loadState,
                     isDraft: true, inline: true, accountSupported: supported)
            .frame(maxWidth: .infinity, alignment: .leading)
            .task {
                guard !provider.isEmpty else { loadState = .ready; return }
                do {
                    let snapshot = try await ClientHostUsageAPI(baseURL: baseURL).providerUsage(provider: provider, model: model)
                    guard !Task.isCancelled else { return }
                    usage = snapshot.matching(provider: provider, model: model)
                    loadState = .ready
                } catch {
                    if !Task.isCancelled { loadState = .failed }
                }
            }
    }
}
