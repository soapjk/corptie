import Foundation
import Testing
import CorptieClientCore
@testable import CorptieMobileState

@Suite(.serialized) @MainActor
struct PadInspectorTests {
    @Test func mobileLogicalSessionIndexResolvesExactlyAndRejectsDuplicateActors() throws {
        func session(_ id: String) throws -> ClientSession {
            try JSONDecoder().decode(ClientSession.self, from: Data("""
            {"id":"\(id)","logicalSessionId":"logical:exact","title":"Session","executionStatus":"idle","updatedAt":"now"}
            """.utf8))
        }
        let workspace = PadWorkspace()
        workspace.sessions = [try session("legacy-a")]; workspace.rebuildGroups()
        #expect(workspace.detailSession("logical:exact")?.id == "legacy-a")
        workspace.sessions = [try session("legacy-a"), try session("legacy-b")]; workspace.rebuildGroups()
        #expect(workspace.detailSession("logical:exact") == nil)
    }
    @Test func revokedModuleNeverRetainsPrivateLastConfirmedRows() throws {
        let store = PadInspectorStore()
        store.apply(try snapshot("s", sections: #"{"memories":[{"id":"private"}]}"#), sessionID: "s")
        store.apply(try snapshot("s", sections: "{}", errors: #"{"memories":"ARTIFACT_ACCESS_DENIED"}"#), sessionID: "s")
        #expect(store.sections["memories"] == nil)
        #expect(store.snapshot?.errors["memories"] == "ARTIFACT_ACCESS_DENIED")
    }
    @Test func fullAuthorityPartitionsRecoveryIdentityAndRetirementClearsVisibleDataWithoutReplaying() throws {
        func authority(_ account: String, binding: String = "binding") -> ClientDetailActionScope {
            .init(serverID: "server", principalID: "principal", sessionID: "s", accountID: account,
                credentialBindingID: binding, catalog: "native-v2", capabilityDigest: "caps")
        }
        #expect(try PadInspectorStore.contextKey(authority("a")) != PadInspectorStore.contextKey(authority("b")))
        #expect(try PadInspectorStore.contextKey(authority("a")) != PadInspectorStore.contextKey(authority("a", binding: "rotated")))
        let store = PadInspectorStore()
        store.apply(try snapshot("s", sections: #"{"memories":[{"id":"private"}]}"#), sessionID: "s")
        store.pending = .init(requestID: "original-request", sessionID: "s", action: "memory.update")
        store.retireAccess()
        #expect(store.snapshot == nil && store.sections.isEmpty && !store.connected)
        #expect(store.pending?.requestID == "original-request")
    }
    private func snapshot(_ id: String, sections: String, errors: String = "{}") throws -> ClientInspectorSnapshot {
        try JSONDecoder().decode(ClientInspectorSnapshot.self, from: Data("""
        {"schemaVersion":1,"sessionId":"\(id)","resolvedSessionId":"\(id)","projectId":null,"workerSessionId":null,"taskDefinition":null,"summary":null,"projectDescription":null,"environment":{},"sections":\(sections),"errors":\(errors)}
        """.utf8))
    }
    @Test func failedSectionsRetainLastConfirmedDataButSuccessfulEmptySectionsClear() throws {
        let store = PadInspectorStore()
        store.apply(try snapshot("s", sections: #"{"references":[{"referenceId":"r"}],"artifacts":{"items":[]}}"#), sessionID: "s")
        store.apply(try snapshot("s", sections: #"{"artifacts":{"items":[{"artifactId":"a"}]}}"#, errors: #"{"references":"FAILED"}"#), sessionID: "s")
        #expect(store.sections["references"]?.items.count == 1)
        #expect(store.snapshot?.errors["references"] == "FAILED")
        store.apply(try snapshot("s", sections: #"{"references":[]}"#), sessionID: "s")
        #expect(store.sections["references"]?.items.isEmpty == true)
    }
    @Test func activeScheduleAppearsFromPushAndSuccessfulEmptyUpdateRemovesIt() throws {
        let store = PadInspectorStore()
        store.apply(try snapshot("s", sections: #"{"schedules":[]}"#), sessionID: "s")
        #expect(store.sections["schedules"]?.items.isEmpty == true)
        store.apply(try snapshot("s", sections: #"{"schedules":[{"taskId":"scheduled:one","status":"active","name":"Next check"}]}"#), sessionID: "s")
        #expect(store.sections["schedules"]?.items.first?["name"].text == "Next check")
        store.apply(try snapshot("s", sections: "{}", errors: #"{"schedules":"AUTHORIZATION_REVOKED"}"#), sessionID: "s")
        #expect(store.snapshot?.errors["schedules"] == "AUTHORIZATION_REVOKED")
        store.apply(try snapshot("s", sections: #"{"schedules":[]}"#), sessionID: "s")
        #expect(store.sections["schedules"]?.items.isEmpty == true)
        #expect(store.snapshot?.errors["schedules"] == nil)
    }
    @Test func wrongSessionFrameCannotReplaceVisibleDetail() throws {
        let store = PadInspectorStore()
        store.apply(try snapshot("s", sections: "{}"), sessionID: "s")
        store.apply(try snapshot("other", sections: #"{"references":[{"referenceId":"private"}]}"#), sessionID: "s")
        #expect(store.snapshot?.sessionId == "s")
        #expect(store.sections["references"] == nil)
    }
    @Test func taskDefinitionFromPushRetainsAllVisibleFields() throws {
        let value = try JSONDecoder().decode(ClientInspectorSnapshot.self, from: Data(#"{"schemaVersion":1,"sessionId":"s","resolvedSessionId":"s","projectId":"w","workerSessionId":"t","taskDefinition":{"title":"Task"},"summary":null,"projectDescription":null,"environment":{},"sections":{},"errors":{}}"#.utf8))
        let store = PadInspectorStore()
        store.apply(value, sessionID: "s")
        #expect(store.snapshot?.taskDefinition?["title"].text == "Task")
        #expect(store.snapshot?.taskDefinition?["description"].text == nil)
        #expect(store.snapshot?.taskDefinition?["acceptanceCriteria"].text == nil)
        #expect(store.snapshot?.taskDefinition?["verificationCriteria"].text == nil)
    }

    @Test func taskDetailAlwaysUsesTheSharedInformationCard() throws {
        let sourceURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/PadInspectorResources.swift")
        let source = try String(contentsOf: sourceURL, encoding: .utf8)
        #expect(source.contains("ConversationTaskInformationCard(summary: summary"))
        #expect(!source.contains("verification: verification"))
        #expect(!source.contains("label: \"验证标准\""))
        #expect(source.contains("showsWhenEmpty: true"))
        #expect(source.contains("ConversationDetailModuleCard(title: PadL10n(\"引用内容\"), systemImage: \"link\", headerActions:"))
        #expect(source.contains("ConversationDetailHeaderIcon(systemName: \"plus\")"))
        #expect(!source.contains("Menu(\"添加引用\", systemImage: \"plus\")"))
        #expect(!source.contains("Task 摘要与设置"))
        #expect(!source.contains("ConversationDetailModuleCard(title: \"Task 定义\""))
        #expect(source.contains("ConversationDetailDisclosure(isExpanded: $recallsExpanded"))
        #expect(source.contains("ForEach(recall[\"selectedEntries\"].items"))
        #expect(source.contains("entry[\"content\"].text"))
        #expect(!source.contains("ConversationDetailHeaderIcon(systemName: \"arrow.triangle.2.circlepath\")"))
        #expect(source.contains("if let scheduleError = store.snapshot?.errors[\"schedules\"]"))
        #expect(source.contains("scheduleFailure(scheduleError)"))
    }

    @Test func conversationHeaderCopiesTheTitleAndUsesTheSessionInspectorForWorkspaceActions() throws {
        let sourceURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CorptieMobileApp.swift")
        let source = try String(contentsOf: sourceURL, encoding: .utf8)
        let detail = try String(contentsOf: sourceURL.deletingLastPathComponent()
            .appendingPathComponent("PadConversationInspector.swift"), encoding: .utf8)
        let headers = try #require(source.components(separatedBy: "private var conversationHeader:").dropFirst().first)
            .components(separatedBy: "private var canStopCurrentSession:")[0]
        #expect(headers.components(separatedBy: "conversationTitleButton(title)").count == 3,
                "The phone and tablet should use the same copy button")
        #expect(headers.contains("UIPasteboard.general.string = title"))
        #expect(headers.contains("PadBriefFeedback(PadL10n(\"标题已复制\"))"))
        #expect(!headers.contains(".contextMenu"))
        let toolbar = try #require(source.components(separatedBy: "if usesPhoneNavigationBar, let onOpenDetail {").dropFirst().first)
            .components(separatedBy: ".sharedBackgroundVisibility")[0]
        let items = toolbar.components(separatedBy: "ToolbarItem(placement: .topBarTrailing)")
        let principal = try #require(items.first)
        let detailButton = try #require(items.dropFirst().first)
        #expect(principal.contains("phoneConversationTitle("))
        #expect(!principal.contains(".disabled("))
        #expect(detailButton.contains("Button(action: onOpenDetail)"))
        #expect(detailButton.contains("conversation-open-detail"))
        #expect(detailButton.contains(".disabled(!connection.canWriteWorkspace)"))
        #expect(!toolbar.contains("Menu {"))
        #expect(!detail.contains("target.resourceType == \"provider\""))
        #expect(!detail.contains("providerManagementID"))
        #expect(detail.contains("worktreeDestination = .init(id: expected, authority: scope)"))
        #expect(detail.contains("pinnedWorktreeAPI(expectedWorktreeID: destination.id, authority: destination.authority)"))
    }
}
