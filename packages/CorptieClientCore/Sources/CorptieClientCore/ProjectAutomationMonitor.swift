import Foundation

/// One monitor per connected workspace. The host owns scheduling and deletion.
/// Enabled projects receive their own notices. Other projects share one draft
/// protection request per host and principal. Draft content stays on the device.
@MainActor
public enum ProjectAutomationMonitor {
    public typealias Project = (id: String, name: String, enabled: Bool)

    static func groups(_ projects: [Project]) -> [[Project]] {
        var result = projects.filter { $0.enabled }.map { [$0] }
        let byHost = Dictionary(grouping: projects.filter { !$0.enabled }) { ClientWorkspaceScope.parse($0.id)?.scope }
        for group in byHost.values {
            for start in stride(from: 0, to: group.count, by: 100) {
                result.append(Array(group[start..<min(start + 100, group.count)]))
            }
        }
        return result
    }

    public static func run(
        projects: () -> [Project],
        open: (String) async throws -> TaskSessionCleanupClient,
        protect: TaskSessionCleanup.Protected,
        localize: (String) -> String,
        notify: (OperationNotificationEvent, String) -> Void
    ) async {
        var seen = Set<String>()
        while !Task.isCancelled {
            var current = Set<String>()
            for group in groups(projects()) {
                guard let project = group.first else { continue }
                guard !Task.isCancelled else { return }
                do {
                    let client = try await open(project.id)
                    let notices = try await client.checkAutomation(projectID: project.id,
                        additionalProjectIDs: group.dropFirst().map { $0.id }, protect: protect)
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
