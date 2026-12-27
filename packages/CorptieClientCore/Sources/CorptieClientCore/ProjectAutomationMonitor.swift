import Foundation

/// One monitor per connected workspace. The host owns scheduling and deletion.
/// Only enabled projects are queried, and access to drafts stays on the device.
@MainActor
public enum ProjectAutomationMonitor {
    public static func run(
        projects: () -> [(id: String, name: String)],
        open: (String) async throws -> TaskSessionCleanupClient,
        protect: TaskSessionCleanup.Protected,
        localize: (String) -> String,
        notify: (OperationNotificationEvent, String) -> Void
    ) async {
        var seen = Set<String>()
        while !Task.isCancelled {
            var current = Set<String>()
            for project in projects() {
                guard !Task.isCancelled else { return }
                do {
                    let client = try await open(project.id)
                    let notices = try await client.checkAutomation(projectID: project.id, protect: protect)
                    guard !Task.isCancelled else { return }
                    current.formUnion(notices.map(\.id))
                    let fresh = notices.filter { !seen.contains($0.id) }
                    for (kind, group) in Dictionary(grouping: fresh, by: \.kind) {
                        guard let first = group.first else { continue }
                        let failed = kind == .cleanupFailed || kind == .advanceFailed
                        let name: String
                        switch kind {
                        case .cleanup: name = "已自动清理任务会话"
                        case .advance: name = "已安排自动推进"
                        case .cleanupFailed: name = "自动清理未完成"
                        case .advanceFailed: name = "自动推进失败"
                        }
                        let summary = [project.name, "× \(group.count)", first.reason].compactMap { $0 }.joined(separator: "  ")
                        notify(.init(id: "project-automation:" + first.id, category: .projectAutomation,
                                     outcome: failed ? .failed : .succeeded, name: localize(name), summary: summary), project.id)
                    }
                } catch {
                    // A failed read grants no clearance. The next cycle reads a fresh candidate set.
                    if Task.isCancelled { return }
                }
            }
            seen = current
            do { try await Task.sleep(for: .seconds(30)) } catch { return }
        }
    }
}
