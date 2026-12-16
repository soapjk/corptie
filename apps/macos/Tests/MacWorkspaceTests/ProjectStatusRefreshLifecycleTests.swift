import Foundation
import Testing

@testable import CorptieMac

struct RepositoryStatusRefreshLifecycleTests {
    @Test
    func repositoryStatusUsesEventRefreshAndLowFrequencyFallback() throws {
        let source = try backendClientSource() + repositoryWorkspaceSource()
            + backendEventRouterSource()
        let controller = try workspaceStatusSource()
        #expect(controller.contains("Task.sleep(for: .seconds(60))"))
        #expect(!repositoryStatusRefreshBlock(controller).contains("Task.sleep(for: .seconds(5))"))
        #expect(source.contains("workspaceStatusController.startRepositoryStatusFallbackRefresh"))
        #expect(source.contains("eventName == \"RepositoryWorkspaceChanged\""))
        #expect(source.contains("eventName == \"RepositoryWorktreeIntegrationStarted\""))
        #expect(source.contains("eventName == \"RepositoryWorktreeIntegrationCompleted\""))
        #expect(source.contains("scheduleSelectedRepositoryStatusEventRefresh(data: data)"))
    }

    @Test
    func eventRefreshCoalescesBurstsWithoutTouchingFallbackOrSelection() throws {
        let controller = try workspaceStatusSource()
        #expect(controller.contains("eventRefreshMinimumInterval"))
        #expect(controller.contains("lastEventRefreshAt"))
        let eventRefresh = functionBody(named: "func scheduleSelectedRepositoryStatusEventRefresh(", in: controller)
        #expect(eventRefresh.contains("timeIntervalSince(last) < Self.eventRefreshMinimumInterval"))
        #expect(eventRefresh.contains("performEventRefresh(for: session)"))
        // The 60s fallback is untouched and only the event path is throttled.
        let fallback = functionBody(named: "func startRepositoryStatusFallbackRefresh(", in: controller)
        #expect(fallback.contains("Task.sleep(for: .seconds(60))"))
        #expect(!fallback.contains("eventRefreshMinimumInterval"))
        let stop = functionBody(named: "func stopRefreshing()", in: controller)
        #expect(stop.contains("lastEventRefreshAt = nil"))
    }

    @Test
    func pageAndApplicationLifecycleCancelRepositoryStatusTasks() throws {
        let source = try backendClientSource()
        let close = functionBody(named: "func closeDetail()", in: source)
        let resign = functionBody(named: "func applicationDidResignActive()", in: try repositoryWorkspaceSource())
        #expect(close.contains("workspaceStatusController.stopRefreshing()"))
        #expect(resign.contains("workspaceStatusController.stopRefreshing()"))
        let stop = functionBody(named: "func stopRefreshing()", in: try workspaceStatusSource())
        #expect(stop.contains("repositoryStatusRefreshTask?.cancel()"))
        #expect(stop.contains("repositoryStatusEventRefreshTask?.cancel()"))
        #expect(stop.contains("repositoryStatusRefreshTask = nil"))
        #expect(stop.contains("repositoryStatusEventRefreshTask = nil"))
    }

    @Test
    func selectionAndOpeningNeverPrepareProviderExecution() throws {
        let source = try selectionSource()
        let selection = functionBody(named: "func select(session: TaskSession", in: source)
        #expect(!source.contains("scheduleExecutionPreparation"))
        #expect(!source.contains("prepare-execution"))
        #expect(!selection.contains("sessionApplicationService"))
    }

    private func backendClientSource() throws -> String {
        let testFile = URL(fileURLWithPath: #filePath)
        let root = testFile.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        return try String(contentsOf: root.appendingPathComponent("Sources/CopetsMac/BackendClient.swift"), encoding: .utf8)
    }

    private func selectionSource() throws -> String {
        let root = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        return try String(contentsOf: root.appendingPathComponent(
            "Sources/CopetsMac/Backend/BackendClientSelection.swift"), encoding: .utf8)
    }

    private func repositoryWorkspaceSource() throws -> String {
        let root = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        return try String(contentsOf: root.appendingPathComponent(
            "Sources/CopetsMac/Backend/BackendClientProjectWorkspace.swift"), encoding: .utf8)
    }

    private func backendEventRouterSource() throws -> String {
        let root = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        return try String(contentsOf: root.appendingPathComponent(
            "Sources/CopetsMac/Backend/BackendEventRouter.swift"), encoding: .utf8)
    }

    private func repositoryStatusRefreshBlock(_ source: String) -> String {
        functionBody(named: "func startRepositoryStatusFallbackRefresh(", in: source)
    }

    private func workspaceStatusSource() throws -> String {
        let root = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        return try String(
            contentsOf: root.appendingPathComponent("Sources/CopetsMac/Backend/ProjectWorkspaceStatusController.swift"),
            encoding: .utf8
        )
    }

    private func functionBody(named marker: String, in source: String) -> String {
        // These methods are members at one indentation level. The next method
        // may have any access modifier, so stop at the matching indentation.
        guard let start = source.range(of: marker)?.lowerBound,
              let end = source[start...].range(of: "\n    }")?.upperBound else {
            Issue.record("Missing function body for \(marker)")
            return ""
        }
        return String(source[start..<end])
    }
}
