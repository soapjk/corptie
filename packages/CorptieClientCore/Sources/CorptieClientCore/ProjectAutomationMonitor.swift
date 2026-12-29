import Foundation

/// Only enabled projects can have automation notices. Reading notices never
/// grants permission or schedules work on the host.
@MainActor
public enum ProjectAutomationMonitor {
    public typealias Project = (id: String, name: String, enabled: Bool)

    public static func run(
        projects: () -> [Project],
        open: (String) async throws -> TaskSessionCleanupClient,
        localize: (String) -> String,
        notify: (OperationNotificationEvent, String) -> Void
    ) async {
        var seen = Set<String>()
        while !Task.isCancelled {
            var current = Set<String>()
            for project in projects() where project.enabled {
                guard !Task.isCancelled else { return }
                do {
                    let client = try await open(project.id)
                    let notices = try await client.automationNotices(projectID: project.id)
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
                    if Task.isCancelled { return }
                }
            }
            seen = current
            do { try await Task.sleep(for: .seconds(30)) } catch { return }
        }
    }
}
