import AppKit
import CorptieClientCore

@MainActor
enum FailedCreationCleanup {
    static let didDelete = Notification.Name("CorptieFailedCreationDeleted")

    static func api(_ baseURL: URL) throws -> ClientDesktopCreationAPI {
        try ClientDesktopCreationAPI(transport: BackendTransport(endpoint: BackendEndpoint(baseURL)))
    }

    static func confirm(_ receipt: ClientDesktopCreation, title: String, restoringDraft: Bool) -> Bool {
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = L10nFormat("删除创建失败的会话“%@”？", title)
        let detail = receipt.startupOperationId?.hasPrefix("execution-space:") == true
            ? L10n("将删除失败的会话、对应的空任务和临时工作副本，保留原文件夹。")
            : L10n("将删除失败的会话和对应的空任务，保留 Git 工作树和分支。")
        alert.informativeText = detail + (restoringDraft ? "\n" + L10n("未发送的内容会放回草稿。") : "")
        alert.addButton(withTitle: L10n("删除")).hasDestructiveAction = true
        alert.addButton(withTitle: L10n("取消"))
        return alert.runModal() == .alertFirstButtonReturn
    }

    static func delete(_ receipt: ClientDesktopCreation, baseURL: URL) async throws {
        try await api(baseURL).discard(receipt)
        if let id = receipt.reservedSessionId { SessionTimelineRepository.shared.remove(id) }
        if let workerSessionID = receipt.workerSessionId, workerSessionID.hasPrefix("session:") {
            BackgroundTaskCenter.shared.dismiss(id: "creation:\(workerSessionID.dropFirst("session:".count))")
        }
        await AppStateSyncController.shared.refreshSnapshot()
        NotificationCenter.default.post(name: didDelete, object: receipt)
    }
}
