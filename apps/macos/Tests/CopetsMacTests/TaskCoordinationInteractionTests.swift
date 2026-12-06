import Foundation
import Testing
@testable import CorptieMac

struct TaskCoordinationInteractionTests {
    @Test func desktopDetailCommandsUsePanelSessionDuringSelectionChanges() throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let panel = try String(contentsOf: root.appendingPathComponent("Sources/CopetsMac/Console/SessionDetailPanel.swift"), encoding: .utf8)
        let start = try #require(panel.range(of: "private func detailCoordinator("))
        let end = try #require(panel[start.upperBound...].range(of: "private var statusCard"))
        let factory = panel[start.upperBound..<end.lowerBound]
        #expect(factory.contains("sessionID: canonicalSessionID"))
        #expect(factory.contains("allows(generation)"))
        #expect(!factory.contains("canManageReferences"))
        #expect(!factory.contains("selectedSessionID"))
    }

    @Test func coordinationUsesSharedControlBeforeTheCollapsedDefinition() throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let shared = try String(contentsOf: root.appendingPathComponent("packages/CorptieConversation/Sources/CorptieConversation/ConversationTaskInformationCard.swift"), encoding: .utf8)
        let control = try #require(shared.range(of: "ConversationTaskCoordinationControl(enabled:"))
        let disclosure = try #require(shared.range(of: "if isExpanded {"))
        #expect(control.lowerBound < disclosure.lowerBound)
        let desktop = try String(contentsOf: root.appendingPathComponent("apps/macos/Sources/CopetsMac/WorkTasks/CorptieTaskDetailView.swift"), encoding: .utf8)
        let mobile = try String(contentsOf: root.appendingPathComponent("apps/ipad/Sources/PadInspectorResources.swift"), encoding: .utf8)
        #expect(desktop.contains("coordinationEnabled:"))
        #expect(mobile.contains("coordinationEnabled:"))
        #expect(desktop.contains("coordinationDispatches:"))
        #expect(mobile.contains("coordinationDispatches:"))
    }
}
