import Foundation
import CryptoKit
import Testing
import CorptieClientCore
import CorptieClientSecurity
@testable import CorptieMobileState

@MainActor @Suite(.serialized)
struct PadTaskCreationTests {
    @Test func manualExpansionOverridesSelectionUntilNextOpenOnTheRightDevice() throws {
        let local = UUID(), remote = UUID()
        let project = try JSONDecoder().decode(ClientSession.self, from: Data("""
            {"id":"discussion","sessionKind":"projectChat","projectId":"A","roleId":"lead",
             "title":"A","executionStatus":"idle","updatedAt":"now"}
            """.utf8))
        let chat = try JSONDecoder().decode(ClientSession.self, from: Data("""
            {"id":"chat","sessionKind":"assistantChat","roleId":"writer","title":"Write",
             "executionStatus":"completed","updatedAt":"now","providerId":"claude-code","replyPreview":"摘要"}
            """.utf8))
        var focus = PadCreationFocus()
        #expect(focus.target(on: local, selected: nil) == nil)
        #expect(focus.target(on: local, selected: project) == .project("A"))
        focus.disclose(.project("B"), on: local, expanded: true)
        #expect(focus.target(on: local, selected: project) == .project("B"))
        focus.disclose(.project("A"), on: local, expanded: false)
        #expect(focus.target(on: local, selected: project) == .project("B"))
        focus.disclose(.bot("writer"), on: remote, expanded: true)
        #expect(focus.expansion?.device == remote)
        #expect(focus.target(on: remote, selected: project) == .bot("writer"))
        #expect(focus.target(on: local, selected: chat) == nil)
        focus.collapseBots()
        #expect(focus.expansion == nil)
        focus.disclose(.project("B"), on: remote, expanded: true)
        focus.collapseBots()
        #expect(focus.target(on: remote, selected: chat) == .project("B"))
        focus.openedSession()
        #expect(focus.expansion == nil)
        #expect(focus.target(on: local, selected: project) == .project("A"))
        #expect(focus.target(on: remote, selected: chat) == .bot("writer"))
        #expect(chat.providerId == "claude-code")
        #expect(chat.replyPreview == "摘要")
        #expect(project.replyPreview == nil)
    }

    @MainActor private final class DraftFixture {
        let name = "background-creation-\(UUID())"
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let defaults: UserDefaults
        let device: PadConnection
        let workspace: PadWorkspace
        let commands: PadDeviceCommands
        let task: PadTaskCreationState

        init() async throws {
            CreationProtocol.reset()
            defaults = UserDefaults(suiteName: name)!
            let session = URLSessionConfiguration.ephemeral
            session.protocolClasses = [CreationProtocol.self]
            let transport = try BackendTransport(endpoint: BackendEndpoint(URL(string: "https://creation.invalid")!),
                bearerToken: "fixture", configuration: session)
            device = PadConnection(transportOverride: transport, credentials: .init(serverId: "server:a",
                deviceId: "mobile", accessToken: "fixture", refreshToken: "fixture",
                accessExpiresAt: .greatestFiniteMagnitude, refreshExpiresAt: .greatestFiniteMagnitude), defaults: defaults)
            device.serverID = "server:a"
            device.address = "https://creation.invalid"
            device.connected = true
            commands = PadDeviceCommands(connection: device, defaults: defaults)
            workspace = PadWorkspace(defaults: defaults,
                messageOutbox: ReliableMessageOutbox(directory: directory, key: SymmetricKey(size: .bits256)))
            workspace.realtimeConnected = true
            // Inspect the durable queue before an independent delivery worker can consume it.
            workspace.messageDeliveryLifetime.setActive(false)
            task = PadTaskCreationState(projectID: "project:a", connection: device,
                                        defaults: defaults, forConversation: true)
            task.draft.title = "新任务"
            await task.loadOptions(device)
        }

        func newComposer(in list: PadWorkspace, primary: PadConnection? = nil) async -> PadTaskCreationState {
            let form = list.newTaskComposer(projectID: task.projectID, primary: primary ?? device, connection: device,
                                            remoteWorkspace: primary == nil ? nil : workspace, projectName: "Project",
                                            defaults: defaults)
            form.draft.title = "另一个任务"
            await form.loadOptions(device)
            return form
        }

        func item(chat: Bool = false, primary: PadConnection? = nil, form: PadTaskCreationState? = nil,
                  prompt: String = "第一条消息") throws -> PadConversationCreation {
            let task = form ?? self.task
            let provider = ClientCatalogProvider(task: try #require(task.options?.providers.first))
            return PadConversationCreation(primary: primary ?? device, connection: device,
                remoteWorkspace: primary == nil ? nil : workspace, commands: commands, task: chat ? nil : task,
                projectName: chat ? nil : "Project", chatRole: "agent:a", model: nil,
                configuration: .init(provider: provider, permission: nil, selection: .init(providerId: provider.id)),
                prompt: prompt, images: [.init(fileName: "draft.png", data: Data([1, 2, 3]))])
        }

        func cleanup() {
            defaults.removePersistentDomain(forName: name)
            try? FileManager.default.removeItem(at: directory)
        }
    }

    @Test(arguments: [false, true])
    func unrelatedDeletionAllowsExactlyOneCreationAndFirstMessage(chat: Bool) async throws {
        let f = try await DraftFixture()
        defer { f.cleanup() }
        await f.commands.deletions.run(f.device, target: .task("logical:other"), kind: "task_delete",
                                       label: "删除会话") { _, _ in throw URLError(.networkConnectionLost) }
        let request = try #require(f.commands.deletions.pending)
        let item = try f.item(chat: chat)
        let duplicate = try f.item(chat: chat)
        f.device.streamInterrupted = true
        #expect(!f.workspace.startCreation(item))
        #expect(f.workspace.creations.isEmpty && f.commands.deletions.pending == request)
        f.device.streamInterrupted = false
        #expect(f.workspace.startCreation(item))
        #expect(!f.workspace.startCreation(duplicate))
        await item.waitForCurrentAttempt()
        #expect(item.phase == .ready && CreationProtocol.posts == 1)
        let messages = try await f.workspace.messageOutbox.all()
        #expect(messages.isEmpty)
        #expect(item.receipt?.owner == (chat ? "logical:chat" : "logical:new"))
        let body = try #require(try JSONSerialization.jsonObject(with: CreationProtocol.payload) as? [String: Any])
        let message = try #require(body["initialMessage"] as? [String: Any])
        #expect(message["text"] as? String == "第一条消息")
        #expect((message["images"] as? [[String: String]])?.first == ["fileName": "draft.png", "dataBase64": "AQID"])
        #expect(CreationProtocol.reads == 0)
        #expect(f.commands.deletions.pending == request)
        #expect(f.commands.chats.notice.isEmpty && f.commands.management.notice.isEmpty)
    }

    @Test func deletingProjectBlocksOnlyItsOwnCreationAndRetry() async throws {
        let f = try await DraftFixture()
        defer { f.cleanup() }
        CreationProtocol.mode = "rejected"
        let item = try f.item()
        #expect(f.workspace.startCreation(item))
        await item.waitForCurrentAttempt()
        #expect(item.phase == .rejected)
        await f.commands.deletions.run(f.device, target: .project("project:a"), kind: "project_delete",
                                       label: "删除项目") { _, _ in throw URLError(.networkConnectionLost) }
        #expect(f.commands.creationBlock(projectID: "project:b", parentID: nil, workspace: f.workspace) == nil)
        let chat = try f.item(chat: true)
        #expect(chat.canStart(in: f.workspace))
        let other = try f.item()
        #expect(!f.workspace.startCreation(other))
        item.resume(in: f.workspace)
        await item.waitForCurrentAttempt()
        #expect(item.phase == .rejected && !item.issue.isEmpty && item.prompt == "第一条消息")
        #expect(CreationProtocol.posts == 1)
    }

    @Test func childRequiresItsOwnLiveParentAtDispatch() async throws {
        let f = try await DraftFixture()
        defer { f.cleanup() }
        let parent = try JSONDecoder().decode(ClientWorkerSession.self, from: Data("""
        {"id":"logical:p","logicalSessionId":"logical:p","title":"Parent","projectId":"project:a",
         "lifecycleState":"in_progress","archived":false,"executionStatus":"completed","updatedAt":"now",
         "hierarchy":{"version":1,"rootWorkerSessionId":"logical:p","depth":0,"revision":1,
          "childCount":0,"completedChildCount":0,"activeChildCount":0,"actions":{"createChild":{"available":true}},
          "acceptance":{"state":"pending"}}}
        """.utf8))
        f.workspace.tasks = [parent]
        func blocked() -> Bool {
            f.commands.creationBlock(projectID: "project:a", parentID: "logical:p", workspace: f.workspace) != nil
        }
        #expect(!blocked())
        await f.commands.deletions.run(f.device, target: .task(parent.id), kind: "task_delete",
                                       label: "删除会话") { _, _ in throw URLError(.networkConnectionLost) }
        #expect(blocked())
        #expect(f.commands.creationBlock(projectID: "project:a", parentID: nil, workspace: f.workspace) == nil)
        await f.task.submit(f.device, destinationAvailable: { !blocked() })
        #expect(f.task.pending == nil && !f.task.notice.isEmpty && CreationProtocol.posts == 0)
    }

    @Test func creationImmediatelyAppearsAndDoesNotStealTheNewSelection() async throws {
        let f = try await DraftFixture()
        defer { f.cleanup() }
        CreationProtocol.mode = "delayed"
        let item = try f.item()
        let other = try f.item()
        let workspace = f.workspace
        #expect(workspace.startCreation(item))
        #expect(workspace.creations.first === item)
        #expect(item.phase == .creating && item.title == "第一条消息")
        #expect(!workspace.startCreation(other))
        #expect(!f.device.busy)
        workspace.selection = "session:other"
        workspace.drafts["session:other"] = "正在编辑"
        workspace.status = "保留状态"
        workspace.outboxSaving = true
        workspace.drafts["session:new"] = "后续草稿"
        await item.waitForCurrentAttempt()
        #expect(item.phase == .ready)
        #expect(workspace.selection == "session:other" && workspace.status == "保留状态")
        #expect(workspace.outboxSaving)
        #expect(workspace.drafts["session:other"] == "正在编辑" && workspace.drafts["session:new"] == "后续草稿")
        #expect(CreationProtocol.posts == 1)
        let messages = try await workspace.messageOutbox.all()
        #expect(messages.isEmpty)
        #expect(item.receipt?.sessionID == "session:new" && item.receipt?.owner == "logical:new")
        #expect(workspace.creations.count == 1)
        workspace.sessions = [try padBoundSession("session:new", logicalID: "logical:new", workerSessionID: "logical:new", projectID: "project:a")]
        workspace.rebuildGroups()
        #expect(workspace.creations.isEmpty)
        #expect(workspace.sessionsByID.count == 1 && workspace.selection == "session:other")
    }

    @Test func secondProjectSubmissionFinishesWhileFirstPostIsStillInFlight() async throws {
        let f = try await DraftFixture()
        defer { f.cleanup() }
        CreationProtocol.mode = "held"
        let first = try f.item()
        try #require(f.workspace.startCreation(first))
        #expect(!f.workspace.startCreation(first))
        for _ in 0..<1000 where !CreationProtocol.hasHeldReply {
            try await Task.sleep(for: .milliseconds(1))
        }
        defer { CreationProtocol.releaseReply() }
        try #require(CreationProtocol.hasHeldReply)
        let firstID = try #require(f.task.pending?.input.requestId)
        let form = await f.newComposer(in: f.workspace)
        #expect(form.canSubmit && form.pending == nil && form.result == nil)
        #expect(f.workspace.creations.count == 1 && CreationProtocol.reads == 0)
        CreationProtocol.mode = "completed"
        let second = try f.item(form: form, prompt: "第二条消息")
        try #require(f.workspace.startCreation(second))
        await second.waitForCurrentAttempt()
        #expect(f.workspace.creations.map(\.title) == ["第二条消息", "第一条消息"])
        #expect(second.phase == .ready && second.receipt?.sessionID == "session:new")
        #expect(second.receipt?.requestID != firstID)
        #expect(first.phase == .creating && first.prompt == "第一条消息" && first.images.count == 1)
        let secondBody = try #require(try JSONSerialization.jsonObject(with: CreationProtocol.payload) as? [String: Any])
        #expect((secondBody["initialMessage"] as? [String: Any])?["text"] as? String == "第二条消息")
        let restored = PadTaskCreationState(projectID: f.task.projectID, connection: f.device, defaults: f.defaults)
        #expect(restored.pending?.input.requestId == firstID && restored.result == nil)
        CreationProtocol.releaseReply()
        await first.waitForCurrentAttempt()
        #expect(first.phase == .ready && first.receipt?.requestID == firstID)
        #expect(first.receipt?.sessionID == "session:first" && second.receipt?.sessionID == "session:new")
        #expect(CreationProtocol.posts == 2 && CreationProtocol.reads == 0)
        #expect(try await f.workspace.messageOutbox.all().isEmpty)
        f.workspace.sessions = [try padBoundSession("session:new", logicalID: "logical:new",
            workerSessionID: "logical:new", projectID: "project:a")]
        f.workspace.rebuildGroups()
        #expect(f.workspace.creations.count == 1 && f.workspace.creations.first === first)
    }

    @Test func retryAndRejectionAffectOnlyTheirOwnProjectRequest() async throws {
        let f = try await DraftFixture()
        defer { f.cleanup() }
        CreationProtocol.mode = "unknown"
        let first = try f.item()
        try #require(f.workspace.startCreation(first))
        await first.waitForCurrentAttempt()
        let id = try #require(first.task?.pending?.input.requestId)
        CreationProtocol.mode = "rejected"
        let form = await f.newComposer(in: f.workspace)
        let second = try f.item(form: form, prompt: "重试这条")
        try #require(f.workspace.startCreation(second))
        await second.waitForCurrentAttempt()
        #expect(second.phase == .rejected && second.prompt == "重试这条")
        #expect(form.recoveries(on: f.device, excluding: []).map { $0.pending?.input.requestId } == [id])
        CreationProtocol.mode = "completed"
        second.resume(in: f.workspace)
        await second.waitForCurrentAttempt()
        #expect(second.phase == .ready && first.phase == .checkNeeded)
        #expect(first.prompt == "第一条消息" && first.receipt == nil)
        #expect(form.recoveries(on: f.device, excluding: []).map { $0.pending?.input.requestId } == [id])
        #expect(CreationProtocol.posts == 3 && CreationProtocol.reads == 0)
    }

    @Test(arguments: [false, true])
    func restartRecoversEveryOutstandingRequestWithoutBlockingOrReplaying(remote: Bool) async throws {
        let f = try await DraftFixture()
        defer { f.cleanup() }
        let gateway = remote ? PadConnection() : nil
        gateway?.serverID = "gateway"
        let original = remote ? PadWorkspace(defaults: f.defaults) : f.workspace
        CreationProtocol.mode = "unknown"
        let first = try f.item(primary: gateway)
        try #require(original.startCreation(first))
        await first.waitForCurrentAttempt()
        let another = await f.newComposer(in: original, primary: gateway)
        let second = try f.item(primary: gateway, form: another, prompt: "第二条消息")
        try #require(original.startCreation(second))
        await second.waitForCurrentAttempt()
        let firstID = try #require(first.task?.pending?.input.requestId)
        let secondID = try #require(second.task?.pending?.input.requestId)
        #expect(firstID != secondID && CreationProtocol.reads == 0)
        let key = try #require(f.defaults.dictionaryRepresentation().keys.first { $0.hasPrefix("taskCreation:") })
        let journal = String(decoding: try #require(f.defaults.data(forKey: key)), as: UTF8.self)
        #expect(!journal.contains("第一条消息") && !journal.contains("第二条消息") && !journal.contains("draft.png"))

        let restored = PadWorkspace(defaults: f.defaults)
        restored.realtimeConnected = true
        let composer = await f.newComposer(in: restored, primary: gateway)
        #expect(composer.canSubmit && composer.pending == nil)
        try #require(restored.creations.count == 2)
        for item in restored.creations {
            await item.waitForCurrentAttempt()
            #expect(item.receiptOnly && item.phase == .checkNeeded && !item.canStart(in: restored))
        }
        _ = await f.newComposer(in: restored, primary: gateway)
        #expect(restored.creations.count == 2 && CreationProtocol.reads == 2)
        let a = try #require(restored.creations.first { $0.task?.pending?.input.requestId == firstID })
        let b = try #require(restored.creations.first { $0.task?.pending?.input.requestId == secondID })
        let completed = try JSONDecoder().decode(ClientCommandReceipt.self, from: Data("""
        {"schemaVersion":1,"requestId":"\(secondID)","kind":"create_worker_session","status":"completed","sessionId":"",
         "updatedAt":"now","workerSessionResult":{"workerSessionId":"logical:second","sessionId":"session:second","projectId":"project:a"}}
        """.utf8))
        let rejected = try JSONDecoder().decode(ClientCommandReceipt.self, from: Data("""
        {"schemaVersion":1,"requestId":"\(firstID)","kind":"create_worker_session","status":"rejected","sessionId":"",
         "updatedAt":"now","errorCode":"INVALID_TASK_CREATION"}
        """.utf8))
        restored.acceptCreationReceipt(completed, on: PadConnection())
        #expect(a.phase == .checkNeeded && b.phase == .checkNeeded)
        restored.acceptCreationReceipt(completed, on: f.device)
        restored.acceptCreationReceipt(rejected, on: f.device)
        await a.waitForCurrentAttempt()
        await b.waitForCurrentAttempt()
        #expect(b.phase == .ready && b.receipt?.sessionID == "session:second")
        #expect(a.phase == .failed && a.retryTitle == nil && a.receipt == nil)
        #expect(composer.recoveries(on: f.device, excluding: []).isEmpty)
        #expect(composer.canSubmit && CreationProtocol.posts == 2 && CreationProtocol.reads == 2)
    }

    @Test func matchingPushResumesAnUnconfirmedCreationButNeverPostsAgain() async throws {
        let f = try await DraftFixture()
        defer { f.cleanup() }
        CreationProtocol.mode = "unknown"
        let item = try f.item()
        #expect(f.workspace.startCreation(item))
        await item.waitForCurrentAttempt()
        #expect(item.phase == .checkNeeded && !item.images.isEmpty)
        let request = try #require(f.task.pending?.input.requestId)
        func completion(_ id: String) throws -> ClientCommandReceipt {
            try JSONDecoder().decode(ClientCommandReceipt.self, from: Data("""
            {"schemaVersion":1,"requestId":"\(id)","kind":"create_task","status":"completed","sessionId":"",
             "updatedAt":"now","taskResult":{"workerSessionId":"logical:new","sessionId":"session:new","projectId":"project:a","logicalSessionId":"logical:new"}}
            """.utf8))
        }
        let valid = try completion(request)
        item.acceptPushed(try completion("other"), on: f.device, in: f.workspace)
        item.acceptPushed(valid, on: PadConnection(), in: f.workspace)
        #expect(item.phase == .checkNeeded && item.receipt == nil)
        item.acceptPushed(valid, on: f.device, in: f.workspace)
        item.acceptPushed(valid, on: f.device, in: f.workspace)
        await item.waitForCurrentAttempt()
        #expect(item.phase == .ready && item.receipt?.requestID == request)
        #expect(CreationProtocol.posts == 1)
        #expect(try await f.workspace.messageOutbox.all().isEmpty)
    }

    @Test func lostResponseRecoversByReadingTheOriginalReceipt() async throws {
        let f = try await DraftFixture()
        defer { f.cleanup() }
        CreationProtocol.mode = "unknown"
        let item = try f.item()
        #expect(f.workspace.startCreation(item))
        await item.waitForCurrentAttempt()
        let request = try #require(f.task.pending?.input.requestId)
        #expect(item.phase == .checkNeeded && item.receipt == nil)
        #expect(try await f.workspace.messageOutbox.all().isEmpty)
        CreationProtocol.mode = "directReceipt"
        item.resume(in: f.workspace)
        await item.waitForCurrentAttempt()
        #expect(item.phase == .ready && item.receipt?.requestID == request)
        #expect(CreationProtocol.posts == 1 && CreationProtocol.reads == 1)
        #expect(try await f.workspace.messageOutbox.all().isEmpty)
    }

    @Test func refusedCreationKeepsMessageUntilExplicitRetry() async throws {
        let f = try await DraftFixture()
        defer { f.cleanup() }
        CreationProtocol.mode = "rejected"
        let item = try f.item()
        #expect(f.workspace.startCreation(item))
        await item.waitForCurrentAttempt()
        #expect(item.phase == .rejected && item.retryTitle == "重新创建并发送")
        #expect(item.prompt == "第一条消息" && item.images.count == 1)
        #expect(CreationProtocol.posts == 1 && CreationProtocol.reads == 0)
        #expect(try await f.workspace.messageOutbox.all().isEmpty)
        CreationProtocol.mode = "completed"
        item.resume(in: f.workspace)
        await item.waitForCurrentAttempt()
        #expect(item.phase == .ready && CreationProtocol.posts == 2)
        #expect(try await f.workspace.messageOutbox.all().isEmpty)
    }

    @Test func chatSubmissionDoesNotNeedAWritableOutbox() async throws {
        let f = try await DraftFixture()
        defer { f.cleanup() }
        let item = try f.item(chat: true)
        try Data().write(to: f.directory)
        #expect(f.workspace.startCreation(item))
        f.workspace.selection = "other"
        await item.waitForCurrentAttempt()
        #expect(f.commands.chats.outcome?.pending.backgroundCreation == true)
        #expect(item.phase == .ready && item.receipt?.sessionID == "session:chat")
        #expect(item.prompt.isEmpty && item.images.isEmpty)
        #expect(f.workspace.unsavedOutgoingMessages.isEmpty)
        #expect(CreationProtocol.posts == 1 && f.workspace.selection == "other")
    }

    @Test(arguments: [true, false])
    func admissionFailureIsTerminalAndShowsCause(chat: Bool) async throws {
        let f = try await DraftFixture()
        defer { f.cleanup() }
        let item = try f.item(chat: chat)
        CreationProtocol.mode = "admissionFailed"
        #expect(f.workspace.startCreation(item))
        await item.waitForCurrentAttempt()
        #expect(item.phase == .failed && item.issue.contains("SESSION_BUSY"))
        item.resume(in: f.workspace)
        #expect(CreationProtocol.posts == 1 && CreationProtocol.reads == 0)
        #expect(try await f.workspace.messageOutbox.all().isEmpty)
    }

    @Test func requestTimeoutDoesNotPollOrResubmit() async throws {
        let f = try await DraftFixture()
        defer { f.cleanup() }
        CreationProtocol.mode = "timeout"
        let item = try f.item()
        #expect(f.workspace.startCreation(item))
        await item.waitForCurrentAttempt()
        #expect(item.issue == "请求超时，未收到服务端确认，未自动重试。")
        #expect(CreationProtocol.posts == 1 && CreationProtocol.reads == 0)
        #expect(try await f.workspace.messageOutbox.all().isEmpty)
    }

    @Test func changingGatewayWhileCreatingNeverSendsOnTheNewDevice() async throws {
        let f = try await DraftFixture()
        defer { f.cleanup() }
        let primary = PadConnection()
        primary.serverID = "gateway"
        let workspace = PadWorkspace(defaults: f.defaults)
        let item = try f.item(primary: primary)
        CreationProtocol.mode = "delayed"
        #expect(workspace.startCreation(item))
        for _ in 0..<500 where CreationProtocol.posts == 0 {
            try await Task.sleep(for: .milliseconds(1))
        }
        try #require(CreationProtocol.posts == 1 && item.phase == .creating)
        primary.serverID = "other-gateway"
        await item.waitForCurrentAttempt()
        #expect(!item.isVisible(on: primary))
        #expect(try await f.workspace.messageOutbox.all().isEmpty)
        #expect(item.prompt == "第一条消息" && item.phase == .checkNeeded)
        primary.serverID = "gateway"
        item.resume(in: workspace)
        await item.waitForCurrentAttempt()
        #expect(item.phase == .ready && CreationProtocol.posts == 1)
        #expect(try await f.workspace.messageOutbox.all().isEmpty)
    }

    @Test func synchronizedCreationRetiresOnlyOnItsOwnDeviceProjectAndOwner() async throws {
        let f = try await DraftFixture()
        defer { f.cleanup() }
        let primary = PadConnection()
        primary.serverID = "gateway"
        let list = PadWorkspace(defaults: f.defaults)
        let item = try f.item(primary: primary)
        #expect(list.startCreation(item))
        await item.waitForCurrentAttempt()
        try #require(item.phase == .ready)
        let correct = try padBoundSession("session:new", logicalID: "logical:new",
                                          workerSessionID: "logical:new", projectID: "project:a")
        list.sessions = [correct]
        list.rebuildGroups()
        #expect(list.creations.count == 1)
        f.workspace.sessions = [try padBoundSession("session:new", logicalID: "logical:other",
                                                   workerSessionID: "logical:other", projectID: "project:a")]
        f.workspace.rebuildGroups()
        list.retireSyncedCreations(remote: f.workspace, connection: f.device)
        #expect(list.creations.count == 1)
        f.workspace.sessions = [try padBoundSession("session:new", logicalID: "logical:new",
                                                   workerSessionID: "logical:new", projectID: "project:b")]
        f.workspace.rebuildGroups()
        list.retireSyncedCreations(remote: f.workspace, connection: f.device)
        #expect(list.creations.count == 1)
        f.workspace.sessions = [correct]
        f.workspace.rebuildGroups()
        list.retireSyncedCreations(remote: f.workspace, connection: primary)
        #expect(list.creations.count == 1)
        list.retireSyncedCreations(remote: f.workspace, connection: f.device)
        #expect(list.creations.isEmpty)
    }

    @Test func conversationDeliveryOnlyAcceptsItsOwnCompletedChat() throws {
        let result = try JSONDecoder().decode(ClientEntityCommandResult.self, from: Data(#"{"sessionId":"session:chat"}"#.utf8))
        let pending = PadEntityCommandState.Pending(requestID: "own-request", kind: "chat_create", target: .chats, label: "Chat")
        let outcome = PadEntityCommandState.Outcome(pending: pending, status: "completed", errorCode: nil, result: result)
        #expect(PadConversationCreationReceipt(chat: outcome, matching: nil) == nil)
        #expect(PadConversationCreationReceipt(chat: outcome, matching: "other-request") == nil)
        let target = try #require(PadConversationCreationReceipt(chat: outcome, matching: pending.requestID))
        #expect(target.requestID == "own-request" && target.sessionID == "session:chat")
        let unconfirmed = PadEntityCommandState.Outcome(pending: pending, status: "unknown", errorCode: nil, result: result)
        #expect(PadConversationCreationReceipt(chat: unconfirmed, matching: pending.requestID) == nil)
    }

    @Test func conversationPreviewDoesNotCommitUntilSelectionAndSubmissionUsesTheChosenModel() async throws {
        let (_, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        CreationProtocol.mode = "scenes"
        let state = PadTaskCreationState(projectID: "project:a", connection: connection,
                                         defaults: defaults, forConversation: true)
        state.draft.title = "new"
        await state.loadOptions(connection)
        await state.loadOptions(connection)
        let models = try await state.previewModels(connection, provider: "provider:a")
        #expect(models.models.count == 2)
        #expect(state.draft.model == "ordinary")
        #expect(!state.chooseConversationModel(.init(providerId: "other", model: "child")))
        #expect(!state.chooseConversationModel(.init(providerId: "provider:a", model: "child", reasoningLevel: "bogus")))
        #expect(state.chooseConversationModel(.init(providerId: "provider:a", model: "child", reasoningLevel: "high")))
        #expect(state.canSubmit)
        await state.submit(connection)
        let target = try #require(PadConversationCreationReceipt(task: state))
        #expect(target.requestID == state.pending?.input.requestId && target.owner == "logical:new")
        #expect(target.sessionID == "session:new")
        #expect(state.pending?.input.model == "child")
        #expect(state.pending?.input.reasoningLevel == "high")
        #expect(!state.chooseConversationModel(.init(providerId: "provider:a")))
        #expect(CreationProtocol.posts == 1)
    }

    @Test func invalidSavedNameCannotBlockCreationAfterTheNameFieldIsRemoved() async throws {
        let (saved, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        saved.draft.title = "Unfinished title"
        saved.flush()
        let state = PadTaskCreationState(projectID: "project:a", connection: connection, defaults: defaults, forConversation: true)
        #expect(!state.restoreDetailsIfAvailable())
        state.draft.title = "新任务_ABC123"
        await state.loadOptions(connection)
        #expect(state.canSubmit)
    }

    @Test func composerCreatesChildFromProjectAndPreservesAnIndependentDraft() async throws {
        let (saved, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        saved.draft.title = "Saved"
        saved.flush()
        let parent = try JSONDecoder().decode(ClientWorkerSession.self, from: Data("""
        {"id":"logical:parent","title":"Parent","projectId":"project:a","lifecycleState":"in_progress",
         "archived":false,"executionStatus":"completed","updatedAt":"now","resourceVersion":1}
        """.utf8))
        CreationProtocol.mode = "scenes"
        let child = PadTaskCreationState(projectID: "project:a", connection: connection, defaults: defaults, forConversation: true)
        child.selectParent(parent)
        #expect(!child.restoreDetailsIfAvailable())
        child.draft.title = "Child"
        await child.loadOptions(connection)
        await child.loadOptions(connection)
        #expect(child.canSubmit)
        #expect(child.draft.model == "child")
        await child.submit(connection)
        #expect(child.pending?.sourceSessionID == "")
        #expect(child.pending?.input.parentWorkerSessionId == "logical:parent")
        #expect(child.result?.sessionId == "session:new")
        let restored = PadTaskCreationState(projectID: "project:a", connection: connection, defaults: defaults, forConversation: true)
        restored.startAnother()
        #expect(restored.restoreDetailsIfAvailable())
        #expect(restored.draft.title == "Saved")
        #expect(CreationProtocol.posts == 1)
    }

    @Test func changingParentAppliesTheChildModelEvenOnTheSameProvider() async throws {
        let (state, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        CreationProtocol.mode = "scenes"
        state.draft.parentWorkerSessionId = "session:parent"
        await state.loadOptions(connection, refresh: true)
        #expect(state.draft.model == "child")
        #expect(state.draft.reasoning == "high")
        state.selectParent(nil)
        await state.loadOptions(connection)
        #expect(state.draft.model == "ordinary")
        #expect(state.draft.reasoning == "low")
    }

    @Test func projectSuggestionSelectsByIDAndDoesNotReplaceAnEditedRole() async throws {
        let (_, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        CreationProtocol.mode = "rememberedRole"
        let state = PadTaskCreationState(projectID: "project:a", connection: connection,
            defaults: defaults, forConversation: true)
        state.draft.title = "New_task"
        await state.loadOptions(connection)
        #expect(state.draft.roleID == "agent:b")
        #expect(state.canSubmit)
        state.draft.roleID = "agent:a"
        await state.loadOptions(connection, refresh: true)
        #expect(state.draft.roleID == "agent:a")
        #expect(CreationProtocol.posts == 0)
    }

    @Test func invalidExplicitRoleDoesNotSwitchToDefaultOnRefresh() async throws {
        let (_, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        let state = PadTaskCreationState(projectID: "project:a", connection: connection,
            defaults: defaults, forConversation: true)
        state.draft.title = "New_task"
        state.draft.roleID = "agent:gone"
        await state.loadOptions(connection)
        await state.loadOptions(connection, refresh: true)
        #expect(state.draft.roleID == "agent:gone")
        #expect(!state.canSubmit)
        state.draft.roleID = "agent:a"
        #expect(state.canSubmit)
    }

    @Test func firstTaskDoesNotNeedAnExistingSession() async throws {
        let (_, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        let state = PadTaskCreationState(projectID: "project:a", connection: connection,
            defaults: defaults, forConversation: true)
        state.draft.title = "新任务_ABC123"
        await state.loadOptions(connection)
        await state.loadOptions(connection)
        #expect(state.options?.sourceSessionId == "")
        #expect(state.canSubmit)
        await state.submit(connection)
        #expect(state.result?.deliverySessionID == "logical:new")
        #expect(CreationProtocol.posts == 1)
    }

    @Test func directTaskIgnoresUnboundCompletionAfterReconnecting() async throws {
        let (_, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        let state = PadTaskCreationState(projectID: "project:a", connection: connection,
            defaults: defaults, forConversation: true)
        state.draft.title = "新任务_ABC123"
        await state.loadOptions(connection)
        CreationProtocol.mode = "unknown"
        await state.submit(connection)
        let requestID = try #require(state.pending?.input.requestId)
        let data = try JSONSerialization.data(withJSONObject: ["schemaVersion": 1, "requestId": requestID,
            "sessionId": "", "kind": "create_task", "status": "completed", "updatedAt": "now",
            "taskResult": ["workerSessionId": "task:first", "sessionId": "session:first", "projectId": "project:a"]])
        state.acceptPushed(try JSONDecoder().decode(ClientCommandReceipt.self, from: data))
        #expect(state.result == nil)
        #expect(state.pending?.input.requestId == requestID)
        #expect(CreationProtocol.posts == 1)
    }

    @Test func conversationDoesNotReplaceAnExistingTaskDraft() async throws {
        let (task, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        task.draft.title = "Parent's child"
        task.draft.parentWorkerSessionId = "logical:parent"
        task.flush()
        let conversation = PadTaskCreationState(projectID: "project:a",
            connection: connection, defaults: defaults, forConversation: true)
        conversation.selectParent(nil)
        conversation.draft.title = "新任务_ABCDEF"
        await conversation.loadOptions(connection)
        CreationProtocol.mode = "unknown"
        await conversation.submit(connection)
        let restored = PadTaskCreationState(projectID: "project:a",
            connection: connection, defaults: defaults)
        #expect(restored.draft.title == "Parent's child")
        #expect(restored.draft.parentWorkerSessionId == "logical:parent")
        #expect(restored.pending?.input.title == "新任务_ABCDEF")
        #expect(restored.pending?.input.parentWorkerSessionId == nil)
        #expect(CreationProtocol.posts == 1)
    }

    @Test func migratedPendingRequestDoesNotClaimTheComposerOrEraseANewerDraft() async throws {
        let (saved, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        saved.flush()
        let key = try #require(defaults.dictionaryRepresentation().keys.first { $0.hasPrefix("taskCreation:") })
        let legacy = #"""
        {"draft":{"title":"Saved","roleID":"agent:a","providerID":"provider:a","model":"","reasoning":""},
         "pending":{"sourceSessionID":"","input":{"requestId":"old_request","projectId":"project:a",
             "title":"Saved","mainAgentId":"agent:a","providerId":"provider:a"}}}
        """#
        defaults.set(Data(legacy.utf8), forKey: key)
        let composer = PadTaskCreationState(projectID: "project:a", connection: connection,
                                            defaults: defaults, forConversation: true)
        #expect(composer.pending == nil && !composer.restoreDetailsIfAvailable())
        let bytes = try #require(defaults.data(forKey: key))
        let migrated = try #require(try JSONSerialization.jsonObject(with: bytes) as? [String: Any])
        #expect(migrated["pending"] == nil && migrated["requests"] != nil)
        let old = try #require(composer.recoveries(on: connection, excluding: []).first)
        #expect(old.pending?.input.requestId == "old_request")
        composer.draft.title = "New"
        await composer.loadOptions(connection)
        CreationProtocol.mode = "unknown"
        await composer.submit(connection)
        let newID = try #require(composer.pending?.input.requestId)
        saved.draft.title = "Edited"
        saved.flush()
        CreationProtocol.mode = "completed"
        await old.reconcile(connection)
        let restored = PadTaskCreationState(projectID: "project:a", connection: connection, defaults: defaults)
        #expect(restored.pending?.input.requestId == newID && restored.draft.title == "Edited")
        #expect(old.result?.sessionId == "session:new")
        #expect(CreationProtocol.posts == 1 && CreationProtocol.reads == 1)
    }

    @Test func restoringLegacyDraftAndReceiptKeepsTheOriginalRequestAndRuntimeRow() async throws {
        let (state, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        state.flush()
        let key = try #require(defaults.dictionaryRepresentation().keys.first { $0.hasPrefix("taskCreation:") })
        let old = #"""
        {"draft":{"title":"Saved","roleID":"role","providerID":"engine","model":"","reasoning":"","priority":"medium",
                  "parentTaskId":"task:p","parentLogicalSessionId":"logical:p"},
         "pending":{"sourceSessionID":"session:a","input":{"requestId":"original_request","projectId":"project:a",
             "title":"Saved","mainAgentId":"role","providerId":"engine","priority":"high","parentTaskId":"task:p","parentLogicalSessionId":"logical:p"}},
         "result":{"taskId":"task:old","logicalSessionId":"logical:created","sessionId":"session:runtime","projectId":"project:a"}}
        """#
        defaults.set(Data(old.utf8), forKey: key)
        let restored = PadTaskCreationState(projectID: "project:a", connection: connection, defaults: defaults)
        #expect(!restored.recoveryBlocked)
        #expect(restored.draft.parentWorkerSessionId == "logical:p")
        #expect(restored.pending?.input.parentWorkerSessionId == "logical:p")
        #expect(restored.pending?.input.requestId == "original_request")
        #expect(restored.recoverySourceSessionID == "session:a")
        #expect(restored.result?.workerSessionId == "logical:created")
        #expect(restored.result?.sessionId == "session:runtime")
        #expect(!restored.canSubmit && CreationProtocol.posts == 0)
        restored.flush()
        let encoded = String(decoding: try #require(defaults.data(forKey: key)), as: UTF8.self)
        #expect(encoded.contains("parentWorkerSessionId"))
        #expect(!encoded.contains("parentTaskId") && !encoded.contains("parentLogicalSessionId"))
        #expect(!encoded.contains("task:old"))
        #expect(!encoded.contains("priority"))
    }

    @Test func unresolvedLegacyParentStaysLocalAcrossReconnectAndPushedReceipts() async throws {
        let (state, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        state.flush()
        let key = try #require(defaults.dictionaryRepresentation().keys.first { $0.hasPrefix("taskCreation:") })
        let original = Data(#"""
        {"draft":{"title":"Draft","roleID":"role","providerID":"engine","model":"","reasoning":"",
                  "parentTaskId":"task:old"},
         "pending":{"sourceSessionID":"","input":{"requestId":"request_saved","projectId":"project:a",
             "title":"Saved","mainAgentId":"role","providerId":"engine","parentTaskId":"task:old"}}}
        """#.utf8)
        defaults.set(original, forKey: key)
        let restored = PadTaskCreationState(projectID: "project:a",
            connection: connection, defaults: defaults)
        #expect(restored.recoveryBlocked && !restored.canSubmit)
        await restored.reconcile(connection)
        await restored.submit(connection)
        let pushed = Data(#"""
        {"schemaVersion":1,"requestId":"request_saved","kind":"create_task","sessionId":"",
         "status":"completed","updatedAt":"now","taskResult":{"projectId":"project:a",
         "workerSessionId":"session:other","sessionId":"session:runtime"}}
        """#.utf8)
        restored.acceptPushed(try JSONDecoder().decode(ClientCommandReceipt.self, from: pushed))
        restored.flush()
        #expect(restored.result == nil && restored.pending?.input.requestId == "request_saved")
        #expect(restored.draft.title == "Draft" && defaults.data(forKey: key) == original)
        #expect(CreationProtocol.posts == 0 && CreationProtocol.reads == 0)
    }

    @Test func legacyRuntimeRowAllowsNavigationButCannotTargetTheFirstMessage() async throws {
        let (state, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        state.flush()
        let key = try #require(defaults.dictionaryRepresentation().keys.first { $0.hasPrefix("taskCreation:") })
        let original = Data(#"""
        {"draft":{"title":"Draft","roleID":"role","providerID":"engine","model":"","reasoning":""},
         "pending":{"sourceSessionID":"","input":{"requestId":"request_saved","projectId":"project:a",
             "title":"Saved","mainAgentId":"role","providerId":"engine"}},
         "result":{"taskId":"task:old","sessionId":"session:runtime","projectId":"project:a"}}
        """#.utf8)
        defaults.set(original, forKey: key)
        let restored = PadTaskCreationState(projectID: "project:a",
            connection: connection, defaults: defaults, forConversation: true)
        #expect(restored.result?.sessionId == "session:runtime")
        #expect(PadConversationCreationReceipt(task: restored) == nil)
        restored.flush()
        #expect(defaults.data(forKey: key) == original)
        #expect(CreationProtocol.posts == 0 && CreationProtocol.reads == 0)
    }

    @Test func conflictingOfflineParentsPreserveTheOriginalRecordAndBlockResubmission() async throws {
        let (state, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        state.flush()
        let key = try #require(defaults.dictionaryRepresentation().keys.first { $0.hasPrefix("taskCreation:") })
        for fields in [#""parentWorkerSessionId":"session:first","parentLogicalSessionId":"session:second""#,
                       #""parentTaskId":"session:spoofed""#] {
            let original = Data(#"""
            {"draft":{"title":"Draft","roleID":"role","providerID":"engine","model":"","reasoning":""},
             "pending":{"sourceSessionID":"session:a","input":{"requestId":"request_saved","projectId":"project:a",
             "title":"Saved","mainAgentId":"role","providerId":"engine",\#(fields)}}}
            """#.utf8)
            defaults.set(original, forKey: key)
            let restored = PadTaskCreationState(projectID: "project:a",
                                                connection: connection, defaults: defaults)
            #expect(restored.recoveryBlocked && !restored.canSubmit)
            await restored.submit(connection)
            restored.flush()
            #expect(defaults.data(forKey: key) == original)
            #expect(CreationProtocol.posts == 0)
        }
    }

    @Test func savedFailureStaysOnOriginalTaskAndRecoveryIsDurableWithoutAnotherCreate() async throws {
        let (state, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        CreationProtocol.mode = "unknown"
        await state.submit(connection)
        let requestID = try #require(state.pending?.input.requestId)
        let data = try JSONSerialization.data(withJSONObject: ["schemaVersion": 1, "requestId": requestID,
            "sessionId": "", "kind": "create_task", "status": "failed", "updatedAt": "now",
            "taskResult": ["workerSessionId": "session:saved", "sessionId": "", "projectId": "project:a", "startupOperationId": "startup:failed"]])
        state.acceptPushed(try JSONDecoder().decode(ClientCommandReceipt.self, from: data))
        #expect(state.failedWorkerSessionID == "session:saved")
        #expect(!state.canSubmit && state.result == nil)
        state.acceptRecovered(workerSessionId: "other", sessionId: "new")
        #expect(state.result == nil)
        state.acceptRecovered(workerSessionId: "session:saved", sessionId: "session:recovered")
        let restored = PadTaskCreationState(projectID: "project:a", connection: connection, defaults: defaults)
        #expect(restored.result?.workerSessionId == "session:saved")
        #expect(restored.result?.sessionId == "session:recovered")
        #expect(CreationProtocol.posts == 1)
    }

    @Test func provenRejectionUnlocksDraftButUnknownOutcomeNeverDoes() async throws {
        let (state, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        CreationProtocol.mode = "unknown"
        await state.submit(connection)
        let requestID = try #require(state.pending?.input.requestId)
        let data = try JSONSerialization.data(withJSONObject: ["schemaVersion": 1, "requestId": requestID,
            "sessionId": "", "kind": "create_task", "status": "rejected", "updatedAt": "now", "errorCode": "PARENT_WORKTREE_DIRTY"])
        state.acceptPushed(try JSONDecoder().decode(ClientCommandReceipt.self, from: data))
        #expect(state.pending == nil && state.canSubmit)
        #expect(state.notice.contains("未提交改动"))
        #expect(CreationProtocol.posts == 1)
    }

    private func fixture() async throws -> (PadTaskCreationState, PadConnection, UserDefaults, String) {
        CreationProtocol.reset()
        let name = "pad-task-create-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [CreationProtocol.self]
        let transport = try BackendTransport(endpoint: BackendEndpoint(URL(string: "https://creation.invalid")!),
            bearerToken: "fixture", configuration: config)
        let connection = PadConnection(transportOverride: transport)
        connection.serverID = "server:a"; connection.address = "https://creation.invalid"
        let state = PadTaskCreationState(projectID: "project:a", connection: connection, defaults: defaults)
        state.draft.title = "Task"
        await state.loadOptions(connection)
        #expect(state.canSubmit)
        await state.loadOptions(connection)
        #expect(state.canSubmit)
        return (state, connection, defaults, name)
    }

    @Test func modelCatalogFailureStillAllowsCreationWithProviderDefault() async throws {
        let (state, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        CreationProtocol.mode = "modelsUnavailable"
        await state.loadOptions(connection)
        #expect(state.canSubmit)
        #expect(!state.notice.isEmpty)
        await state.submit(connection)
        #expect(state.result?.workerSessionId == "logical:new")
        #expect(CreationProtocol.posts == 1)
    }

    @Test func completedCreationIsDurableAndDoesNotSubmitTwice() async throws {
        let (state, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        async let first: Void = state.submit(connection)
        async let second: Void = state.submit(connection)
        _ = await (first, second)
        #expect(CreationProtocol.posts == 1)
        #expect(state.result?.sessionId == "session:new")
        #expect(state.draft.title == "Task")
        let restored = PadTaskCreationState(projectID: "project:a", connection: connection, defaults: defaults)
        #expect(restored.result?.workerSessionId == "logical:new")
        await restored.submit(connection)
        #expect(CreationProtocol.posts == 1)
        restored.startAnother()
        #expect(restored.pending == nil && restored.result == nil)
    }

    @Test func uncertainResultSurvivesRestartAndOnlyQueriesOriginalRequest() async throws {
        let (state, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        CreationProtocol.mode = "unknown"
        await state.submit(connection)
        let requestID = try #require(state.pending?.input.requestId)
        let restored = PadTaskCreationState(projectID: "project:a", connection: connection, defaults: defaults)
        #expect(restored.pending?.sourceSessionID == "")
        #expect(restored.pending?.input.requestId == requestID)
        await restored.submit(connection)
        #expect(CreationProtocol.posts == 1)
        CreationProtocol.mode = "completed"
        await restored.reconcile(connection)
        #expect(restored.result?.workerSessionId == "logical:new")
        #expect(CreationProtocol.posts == 1)
        #expect(CreationProtocol.reads == 1)
    }

    @Test func mismatchedReceiptAndRevokedReadsNeverClearPendingOrReplay() async throws {
        let (state, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        CreationProtocol.mode = "unknown"
        await state.submit(connection)
        let requestID = state.pending?.input.requestId
        CreationProtocol.mode = "mismatch"
        await state.reconcile(connection)
        #expect(state.result == nil)
        #expect(state.pending?.input.requestId == requestID)
        CreationProtocol.mode = "rejected"
        await state.reconcile(connection)
        #expect(state.reconciliationDenied)
        #expect(state.pending?.input.requestId == requestID)
        #expect(CreationProtocol.posts == 1)
    }

    @Test func formValidationAndDraftPersistenceDoNotNeedARequest() async throws {
        let (state, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        state.draft.title = "invalid title"
        #expect(!state.canSubmit)
        state.draft.title = "修复任务"
        state.draft.model = "not-in-catalog"
        #expect(!state.canSubmit)
        state.draft.model = ""
        state.flush()
        let restored = PadTaskCreationState(projectID: "project:a", connection: connection, defaults: defaults)
        #expect(restored.draft.title == "修复任务")
        #expect(CreationProtocol.posts == 0)
    }

    @Test func explicitRejectionKeepsDraftAndDifferentBackendCannotSubmitOrRead() async throws {
        let (state, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        CreationProtocol.mode = "rejected"
        await state.submit(connection)
        #expect(state.pending == nil)
        #expect(state.draft.title == "Task")
        connection.serverID = "server:b"
        await state.submit(connection)
        await state.reconcile(connection)
        #expect(CreationProtocol.posts == 1 && CreationProtocol.reads == 0)
        let other = PadTaskCreationState(projectID: "project:a", connection: connection, defaults: defaults)
        #expect(other.draft.title.isEmpty)
    }

    @Test func lateCompletionOnOtherBackendDoesNotChangeUIAndCanBeReconciledLater() async throws {
        let (state, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        CreationProtocol.mode = "delayed"
        let submission = Task { await state.submit(connection) }
        while CreationProtocol.posts == 0 { await Task.yield() }
        connection.serverID = "server:b"
        await submission.value
        #expect(state.result == nil)
        #expect(state.pending != nil)
        connection.serverID = "server:a"
        CreationProtocol.mode = "completed"
        await state.reconcile(connection)
        #expect(state.result?.workerSessionId == "logical:new")
        #expect(CreationProtocol.posts == 1)
    }
}

private final class CreationProtocol: URLProtocol, @unchecked Sendable {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var modeValue = "completed"
    nonisolated(unsafe) private static var postCount = 0
    nonisolated(unsafe) private static var readCount = 0
    nonisolated(unsafe) private static var heldReply: (@Sendable () -> Void)?
    static var hasHeldReply: Bool { lock.withLock { heldReply != nil } }
    static func releaseReply() {
        let reply = lock.withLock { let value = heldReply; heldReply = nil; return value }
        reply?()
    }
    nonisolated(unsafe) private static var postBody = Data()
    static var payload: Data { lock.withLock { postBody } }
    static var mode: String { get { lock.withLock { modeValue } } set { lock.withLock { modeValue = newValue } } }
    static var posts: Int { lock.withLock { postCount } }
    static var reads: Int { lock.withLock { readCount } }
    static func reset() { lock.withLock { modeValue = "completed"; postCount = 0; readCount = 0 } }
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let path = request.url!.path
        let direct = path == "/client/v1/projects/project:a/worker-sessions"
        if request.httpMethod == "GET", path.hasSuffix("/worker-sessions") {
            let provider = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems?.first?.value
            if provider != nil && Self.mode == "modelsUnavailable" {
                respond(503, ["code": "MODEL_CATALOG_UNAVAILABLE"])
                return
            }
            if Self.mode == "scenes" {
                let models = ["ordinary", "child"].map { ["id": $0, "name": $0, "reasoningLevels": ["low", "high"]] as [String: Any] }
                respond(200, ["schemaVersion": 1, "sourceSessionId": direct ? "" : "session:a", "project": ["id": "project:a", "name": "Project"],
                    "defaultRoleId": "agent:a", "agents": [["id": "agent:a", "name": "Agent"]], "providers": [["id": "provider:a", "name": "Provider", "available": true, "supportsModels": true]],
                    "taskHierarchyCapabilities": ["version": 1, "createChild": true, "worktreeOperations": true, "integrationAcceptance": true],
                    "taskDefaults": ["providerId": "provider:a", "model": "ordinary", "reasoningLevel": "low"],
                    "childTaskDefaults": ["providerId": "provider:a", "model": "child", "reasoningLevel": "high"],
                    "defaultProviderId": "provider:a", "providerId": provider as Any? ?? NSNull(), "models": models])
                return
            }
            let remembered = Self.mode == "rememberedRole"
            let ids = remembered ? ["agent:a", "agent:b"] : ["agent:a"]
            respond(200, ["schemaVersion": 1, "sourceSessionId": direct ? "" : "session:a", "project": ["id": "project:a", "name": "Project"],
                "defaultRoleId": remembered ? "agent:b" : "agent:a", "agents": ids.map { ["id": $0, "name": "Agent"] },
                "providers": [["id": "provider:a", "name": "Provider", "available": true, "supportsModels": true]],
                "defaultProviderId": "provider:a", "providerId": provider as Any? ?? NSNull(), "models": []])
            return
        }
        let requestID: String
        if request.httpMethod == "POST" {
            var data = request.httpBody ?? Data()
            if let stream = request.httpBodyStream {
                stream.open(); defer { stream.close() }
                var buffer = [UInt8](repeating: 0, count: 4096)
                while stream.hasBytesAvailable { let count = stream.read(&buffer, maxLength: buffer.count); if count <= 0 { break }; data.append(contentsOf: buffer.prefix(count)) }
            }
            let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            #expect(body?["priority"] == nil)
            requestID = body?["requestId"] as? String ?? ""
            Self.lock.withLock { Self.postCount += 1; Self.postBody = data }
        } else {
            requestID = request.url!.lastPathComponent
            Self.lock.withLock { Self.readCount += 1 }
        }
        let mode = Self.mode
        if mode == "timeout" { client?.urlProtocol(self, didFailWithError: URLError(.timedOut)); return }
        if mode == "admissionFailed" {
            respond(200, ["schemaVersion": 1, "requestId": requestID, "sessionId": "",
                "kind": direct ? "create_worker_session" : "chat_create", "status": "failed", "errorCode": "SESSION_BUSY", "updatedAt": "now"])
            return
        }
        if mode == "rejected" { respond(401, ["code": "INVALID_CREDENTIAL"]); return }
        if path.hasSuffix("/chats/create") {
            respond(200, ["schemaVersion": 1, "requestId": requestID, "sessionId": "",
                "kind": "chat_create", "status": "completed", "updatedAt": "now",
                "entityResult": ["sessionId": "session:chat", "logicalSessionId": "logical:chat"]])
            return
        }
        let reply: @Sendable () -> Void = { [self] in
            let id = mode == "mismatch" ? "other-request" : requestID
            let suffix = mode == "held" ? "first" : "new"
            let recovered = mode == "directReceipt" || request.httpMethod == "GET"
            let resultKey = recovered ? "workerSessionResult" : "taskResult"
            respond(200, ["schemaVersion": 1, "requestId": id, "sessionId": direct || recovered ? "" : "session:a",
                "kind": recovered ? "create_worker_session" : "create_task",
                "status": mode == "unknown" ? "unknown" : "completed", "updatedAt": "now",
                resultKey: ["workerSessionId": "logical:\(suffix)", "sessionId": "session:\(suffix)", "projectId": "project:a", "logicalSessionId": "logical:\(suffix)"]])
        }
        if mode == "held" { Self.lock.withLock { Self.heldReply = reply } }
        else if mode == "delayed" { DispatchQueue.global().asyncAfter(deadline: .now() + 0.15, execute: reply) }
        else { reply() }
    }
    private func respond(_ status: Int, _ value: [String: Any]) {
        let data = try! JSONSerialization.data(withJSONObject: value)
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}
