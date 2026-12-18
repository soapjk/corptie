import AppKit
import CorptieClientCore
import CorptieConversation
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

struct AgentAvatarView: View {
    @ObservedObject private var client = EntityAPIClient.shared

    let session: TaskSession
    let size: CGFloat
    var showsChrome = true

    private var boundAgent: Role? {
        guard let roleId = session.roleId, !roleId.isEmpty else { return nil }
        return client.roles.first { $0.roleId == roleId }
    }

    var body: some View {
        RoleAvatarPicture(roleID: session.roleId ?? session.agent, path: boundAgent?.resolvedAvatarPath)
            .background(Color.white.opacity(0.16))
        .frame(width: size, height: size)
        .clipShape(Circle())
        .shadow(color: Color.black.opacity(showsChrome ? 0.08 : 0), radius: showsChrome ? 6 : 0, y: showsChrome ? 3 : 0)
    }

}

struct RoleAvatarPicture: View {
    let roleID: String
    let path: String?
    var animates = true

    var body: some View {
        let fallback = BuiltinRoleAvatarCatalog.defaultReference(roleID: roleID)
        AnimatedAvatarImage(path: path.flatMap { $0.isEmpty ? nil : $0 } ?? fallback,
                            animates: animates, fallbackPath: fallback)
    }
}

struct SessionAvatarView: View {
    let session: TaskSession
    let avatarSize: CGFloat

    private var scale: CGFloat {
        avatarSize / 52
    }

    private var renderSize: CGFloat {
        72 * scale
    }

    var body: some View {
        ZStack {
            StatusHalo(status: session.executionTaskStatus)
                .frame(width: 72, height: 72)
                .scaleEffect(scale)

            AgentAvatarView(session: session, size: avatarSize, showsChrome: false)

            ConnectionIndicatorLight(
                color: session.connectionColor,
                size: 8 * scale,
                glowSize: 17 * scale,
                isBreathing: session.isConnecting
            )
            .offset(x: 21 * scale, y: -21 * scale)
        }
        .frame(width: renderSize, height: renderSize)
        .transaction { transaction in
            transaction.animation = nil
        }
    }
}

struct AnimatedAvatarImage: NSViewRepresentable {
    let path: String
    var animates = true
    var fallbackPath: String?
    final class Coordinator {
        var path: String?
        var fallbackPath: String?
        var loading: Task<Void, Never>?
    }
    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSView(context: Context) -> AspectFillAnimatedImageView {
        AspectFillAnimatedImageView()
    }

    func updateNSView(_ imageView: AspectFillAnimatedImageView, context: Context) {
        imageView.animates = animates
        let coordinator = context.coordinator
        guard coordinator.path != path || coordinator.fallbackPath != fallbackPath else { return }
        coordinator.loading?.cancel()
        coordinator.loading = nil
        coordinator.path = path
        coordinator.fallbackPath = fallbackPath
        if let builtin = BuiltinRoleAvatarImage.image(for: path) {
            imageView.image = builtin
            return
        }
        imageView.image = fallbackPath.flatMap { BuiltinRoleAvatarImage.image(for: $0) }
        coordinator.loading = Task { @MainActor [weak imageView, path] in
            guard let image = await AvatarImageSupport.displayImage(at: path), !Task.isCancelled else { return }
            imageView?.image = image
        }
    }

    static func dismantleNSView(_ imageView: AspectFillAnimatedImageView, coordinator: Coordinator) {
        coordinator.loading?.cancel()
    }

    final class AspectFillAnimatedImageView: NSView {
        private let imageView = NSImageView()
        private var imageSize: CGSize = .zero
        var animates = true { didSet { if oldValue != animates { imageView.animates = animates } } }

        var image: NSImage? {
            didSet {
                imageView.image = image
                imageView.animates = animates
                imageSize = image?.size ?? .zero
                needsLayout = true
            }
        }

        override init(frame frameRect: NSRect) {
            super.init(frame: frameRect)
            wantsLayer = true
            layer?.masksToBounds = true
            imageView.imageAlignment = .alignCenter
            imageView.imageScaling = .scaleAxesIndependently
            imageView.animates = true
            addSubview(imageView)
        }

        required init?(coder: NSCoder) {
            nil
        }

        override func layout() {
            super.layout()
            guard bounds.width > 0, bounds.height > 0, imageSize.width > 0, imageSize.height > 0 else {
                imageView.frame = bounds
                return
            }

            let scale = max(bounds.width / imageSize.width, bounds.height / imageSize.height)
            let scaledSize = CGSize(width: imageSize.width * scale, height: imageSize.height * scale)
            imageView.frame = CGRect(
                x: (bounds.width - scaledSize.width) / 2,
                y: (bounds.height - scaledSize.height) / 2,
                width: scaledSize.width,
                height: scaledSize.height
            )
        }
    }
}
