import SwiftUI
import Observation
import UIKit
import CorptieClientCore
import CorptieConversation

/// Project avatar raster cache for the sidebar. Bytes are fetched once per
/// (project, updatedAt), decoded and downsampled off the main actor, and the
/// outline row only ever reads a ready `UIImage`. Missing / undecodable
/// avatars fall back to the shared gradient + initials, exactly like macOS.
@MainActor @Observable
final class PadProjectAvatarStore {
    /// Downsampled edge in pixels: 22pt @3x is 66px; 96px keeps a sharp squircle
    /// without retaining the original raster.
    nonisolated static let thumbnailEdge: CGFloat = 96

    private(set) var images: [String: UIImage] = [:]
    @ObservationIgnored private var versions: [String: String] = [:]
    @ObservationIgnored private var inflight: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var scope = ""

    func image(for project: ClientProject) -> UIImage? {
        project.hasAvatar ? images[project.id] : nil
    }

    /// Idempotent per (scope, project, version): safe to call from every row appearance.
    func ensure(_ project: ClientProject, connection: PadConnection) {
        let currentScope = "\(connection.serverID)|\(connection.address)"
        if currentScope != scope {
            scope = currentScope
            for task in inflight.values { task.cancel() }
            inflight = [:]; versions = [:]
            if !images.isEmpty { images = [:] }
        }
        guard project.hasAvatar else {
            if versions.removeValue(forKey: project.id) != nil || images[project.id] != nil { images[project.id] = nil }
            inflight.removeValue(forKey: project.id)?.cancel()
            return
        }
        guard versions[project.id] != project.updatedAt else { return }
        versions[project.id] = project.updatedAt
        inflight[project.id]?.cancel()
        let projectID = project.id, version = project.updatedAt
        inflight[projectID] = Task { [weak self] in
            let image: UIImage? = await {
                do {
                    guard let self else { return nil }
                    let inventory = ClientInventory(transport: try await connection.transport())
                    guard let payload = try await inventory.projectAvatar(id: projectID) else { return nil }
                    return await Self.decode(payload.data)
                } catch { return nil }
            }()
            guard let self, !Task.isCancelled, self.versions[projectID] == version else { return }
            self.inflight[projectID] = nil
            if let image { self.images[projectID] = image } else if self.images[projectID] != nil { self.images[projectID] = nil }
        }
    }

    /// Decode + thumbnail happen off-main; only the small bitmap crosses back.
    nonisolated static func decode(_ data: Data) async -> UIImage? {
        guard !data.isEmpty, let source = UIImage(data: data) else { return nil }
        let edge = thumbnailEdge
        let size = source.size
        guard size.width > 0, size.height > 0 else { return nil }
        let scale = min(1, edge / max(size.width, size.height))
        let target = CGSize(width: max(1, size.width * scale), height: max(1, size.height * scale))
        return await source.byPreparingThumbnail(ofSize: target) ?? source
    }
}

/// Sidebar leaf: identical to macOS `ObjectiveAvatarView` body; only the raster origin differs.
struct PadProjectAvatar: View {
    let project: ClientProject
    let size: CGFloat
    let image: UIImage?

    var body: some View {
        ObjectiveAvatarView(objectiveID: project.id, name: project.name, size: size,
            picture: image.map { PadAvatarPicture(image: $0, edge: ObjectiveAvatarGeometry.displaySize(for: size)) })
            .accessibilityHidden(true)
    }
}

private struct PadAvatarPicture: View {
    let image: UIImage
    let edge: CGFloat
    var body: some View {
        Image(uiImage: image).resizable().aspectRatio(contentMode: .fill)
            .frame(width: edge, height: edge)
    }
}
