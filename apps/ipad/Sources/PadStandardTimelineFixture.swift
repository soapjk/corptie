#if DEBUG
import Observation
import SwiftUI
import UIKit
import CorptieClientCore
import CorptieConversation

/// UI automation uses actual product cards and actual touch/keyboard handling.
/// No account restore, relay, LAN requests, sends or attachment uploads occur.
struct PadStandardTimelineFixture: View {
    var body: some View {
        if ProcessInfo.processInfo.environment["CORPTIE_OUTLINE_FIXTURE"] == "1" {
            OutlineFixture()
        } else if let scenario = ProcessInfo.processInfo.environment["CORPTIE_DEVICE_FILTER_FIXTURE"] {
            DeviceFilterFixture(failed: scenario == "retry")
        } else if let scene = ProcessInfo.processInfo.environment["CORPTIE_CREATION_FIXTURE"] {
            CreationComposerFixture(task: scene == "task")
        } else if ProcessInfo.processInfo.environment["CORPTIE_REASONING_FIXTURE"] == "1" {
            ComposerReasoningFixture()
        } else {
            StandardTimelineContent()
        }
    }
}

private struct DeviceFilterFixture: View {
    @State var failed: Bool
    @State private var selection: Set<String>?
    @State private var managing = false

    var body: some View {
        let devices = [
            GlobalDeviceOption(id: "host", name: "Studio Mac mini", icon: .macMini, detail: "已连接",
                               routes: [.cloud], state: .online),
            GlobalDeviceOption(id: "build", name: "Build", icon: .ubuntu, detail: failed ? "已离线" : "已连接",
                               routeDetail: "经 Studio Mac mini 转接", routes: [.relay],
                               state: failed ? .offline : .online, issue: failed ? "设备连接失败" : nil)
        ]
        VStack {
            if managing { Text("已打开设备管理") }
            GlobalDeviceSelector(devices: devices, selection: $selection, diameter: PadBottomTabBar.phoneHeight,
                                 retry: { if $0 == "build" { failed = false } },
                                 manageDevices: { managing = true })
                .accessibilityIdentifier("fixture-device-filter")
        }
    }
}

/// Read-only Worktree fixture. A candidate preview is allowed, execution and deletion are never routed.
private enum WorktreeFixture {
    static func repository(_ id: String) -> String {
        let trees = (0...24).map { index in
            let branch = index == 0 ? "main" : String(format: "%@-%02d", id, index)
            return #"""
            {"worktreeId":"\#(id)-\#(index)","path":"/repo/\#(branch)","isMain":\#(index == 0),
             "availability":"available","branchName":"\#(branch)","isDetached":false,"isLocked":false,
             "state":"active","dirty":\#(index == 1),"changedFiles":[],"conflictFiles":[],
             "aheadOfMain":2,"behindMain":1,"pendingIntegration":\#(index != 0),
             "associations":[{"logicalSessionId":"l\#(index)","active":true,"taskTitle":"任务 \#(index) · 调整移动端工作树的分支选择与合并操作"}]}
            """#
        }.joined(separator: ",")
        return #"""
        {"repository":{"id":"\#(id)","name":"\#(id)","path":"/repo","discoveredAt":"now","lastValidatedAt":"now",
          "mainPath":"/repo","availability":"available","worktreeCount":25},
         "inventory":{"repositoryId":"\#(id)","inventoryVersion":"1","mainWorktreeId":"\#(id)-0","mainPath":"/repo",
          "mainBranch":"main","pendingWorktreeCount":24,"worktrees":[\#(trees)]},"latestJob":null}
        """#
    }

    static let candidate = #"""
    {"candidate":{"id":"review","repositoryId":"alpha","planFingerprint":"first","operationType":"integrate",
      "sourceWorktreeIds":["alpha-1"],"targetWorktreeId":"alpha-0","noWorkRequired":false,
      "plan":{"repositoryId":"alpha","operationType":"integrate","mainWorktreeId":"alpha-0","mainPath":"/repo",
        "targetWorktreeId":"alpha-0","targetBranchName":"main","inventoryVersion":"1","mergeOrder":["alpha-1"],
        "sourceWorktreeIds":["alpha-1"],"blockingRisks":[],"items":[
          {"ordinal":1,"worktreeId":"alpha-1","path":"/repo/alpha-01","branchName":"alpha-01","isMain":false,
           "availability":"available","statusSummary":"1 项修改","changedFiles":["private.txt"],"dirty":true,
           "associations":[],"risks":[],"commitStatus":"pending","mergeStatus":"pending","conflictFiles":[],
           "commitProtection":{"repositoryRoot":"/repo","protectedPaths":["private.txt"],"suggestedIgnorePatterns":[],
             "requiresDecision":true,"warningEnabled":true}}]}}}
    """#
}

private struct OutlineFixture: View {
    private static let restoring = ProcessInfo.processInfo.environment["CORPTIE_OUTLINE_RESTORE"] == "1"
    private static let feedbackMode = ProcessInfo.processInfo.environment["CORPTIE_OUTLINE_FEEDBACK"]
    private static var emptyBots: Bool { ProcessInfo.processInfo.environment["CORPTIE_OUTLINE_EMPTY_BOTS"] == "1" }
    private static let server = ProcessInfo.processInfo.environment["CORPTIE_OUTLINE_SERVER_ID"] ?? UUID().uuidString
    @State private var navigation = PadMobileNavigation()
    @State private var tabPreferences = PadTabPreferences(defaults: UserDefaults(suiteName: OutlineFixture.server)!)
    @State private var connection = PadConnection(fixtureData: { request in
        guard let url = request.url else { throw ClientConnectionError.invalidResponse }
        let body: String
        switch (request.httpMethod, url.path) {
        case ("GET", "/client/v1/worktrees/repositories/alpha"), ("GET", "/client/v1/worktrees/repositories/beta"):
            body = WorktreeFixture.repository(url.lastPathComponent)
        case ("GET", "/client/v1/worktrees/repositories/alpha/branches"):
            body = url.query?.contains("comparisonTarget") == true
                ? #"[{"name":"alpha-01","ahead":2,"behind":1},{"name":"alpha-02","ahead":3,"behind":1}]"#
                : #"{"branches":[]}"#
        case ("POST", "/client/v1/worktrees/repositories/alpha/integration-candidates"):
            body = WorktreeFixture.candidate
        case ("GET", let path) where path.hasPrefix("/client/v1/worktrees/") && path.hasSuffix("/github-push-status"):
            body = "{}"
        case ("GET", "/client/v1/projects/create"):
            body = #"{"directoryBrowsing":true,"directoryRoots":["F:/projects/sample"]}"#
        case ("POST", "/client/v1/projects/browse-directory"):
            body = #"{"path":"F:/projects/sample","directories":[]}"#
        case ("POST", "/client/v1/projects/git/options"):
            body = #"{"schemaVersion":1,"git":false,"defaultName":"sample","branches":[],"remoteBranches":[],"remotes":[]}"#
        case ("GET", "/client/v1/projects/project:device-1/worker-sessions"):
            body = """
                {"schemaVersion":1,"sourceSessionId":"","project":{"id":"project:device-1","name":"项目 1"},
                 "agents":[{"id":"role","name":"Role"}],
                 "providers":[{"id":"local","name":"Local","available":true}],"defaultProviderId":"local"}
                """
        case ("GET", "/client/v1/projects/project:fixture/worker-sessions"):
            body = """
                {"schemaVersion":1,"sourceSessionId":"","project":{"id":"project:fixture","name":"示例项目"},
                 "agents":[{"id":"role","name":"Role"}],"defaultRoleId":"role",
                 "providers":[{"id":"local","name":"Local","available":true,"supportsModels":false}],
                 "defaultProviderId":"local","models":[]}
                """
        case ("POST", "/client/v1/projects/project:fixture/worker-sessions"):
            // Keep the first row in flight while the user submits another task.
            try await Task.sleep(for: .seconds(30))
            throw ClientServiceFailure(statusCode: 409, code: "INVALID_TASK_CREATION")
        case ("GET", "/client/v1/chats/create"):
            body = """
                {"schemaVersion":1,"agents":[{"id":"other","name":"Default"},{"id":"role","name":"Role"},{"id":"created","name":"MeetingBot"}],
                 "providers":[{"id":"local","name":"Local","available":true}],"defaultProviderId":"local"}
                """
        case ("GET", "/client/v1/control/skills"):
            body = #"{"schemaVersion":1,"items":[{"id":"notes","name":"会议纪要"}],"hasMore":false}"#
        case ("POST", "/client/v1/settings/roles"):
            guard let data = request.httpBody,
                  let fields = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                  fields["name"] as? String == "MeetingBot", fields["requestId"] as? String != nil else {
                throw ClientServiceFailure(statusCode: 400, code: "INVALID_SETTINGS_INPUT")
            }
            body = #"{"schemaVersion":1,"value":{"id":"created"}}"#
        case ("GET", "/client/v1/provider-settings/task-creation"):
            body = #"{"schemaVersion":2,"serverId":"local","revision":"fixture","readOnly":false,"permissions":{"sandbox":"workspace-write","approvalPolicy":"on-request"},"permissionOverrides":{},"selectedProviderId":"local","value":{},"providers":[],"models":[]}"#
        case ("POST", "/client/v1/chats/create"):
            // Leave time to open another conversation. Never use the real outbox in this fixture.
            try await Task.sleep(for: .seconds(5))
            throw ClientServiceFailure(statusCode: 409, code: "INVALID_CHAT_CREATION")
        default:
            throw ClientConnectionError.invalidResponse
        }
        return (Data(body.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil,
            headerFields: ["Content-Type": "application/json"])!)
    }, fixtureBytes: { _ in throw ClientConnectionError.invalidResponse }, fixtureServerID: OutlineFixture.server,
       fixtureWorkbench: ProcessInfo.processInfo.environment["CORPTIE_OUTLINE_WORKBENCH"] == "1",
       fixtureRestoring: OutlineFixture.restoring)
    @State private var workspace: PadWorkspace = {
        let workspace = PadWorkspace(defaults: UserDefaults(suiteName: OutlineFixture.server)!)
        workspace.sessions = [try! JSONDecoder().decode(ClientSession.self, from: Data("""
            {"id":"existing","logicalSessionId":"logical:existing","sessionKind":"assistantChat",
             "title":"原有聊天","executionStatus":"idle","updatedAt":"now","routingVersion":1,
             "replyPreview":"这是聊天回复。","providerId":"codex","roleId":"role"}
            """.utf8))]
        if ProcessInfo.processInfo.environment["CORPTIE_OUTLINE_CHAT_ROWS"] == "1" {
            // Make the BOT card taller than the viewport when expanded.
            for index in 1...24 {
                workspace.sessions.append(try! JSONDecoder().decode(ClientSession.self, from: Data("""
                    {"id":"chat-\(index)","logicalSessionId":"logical:chat-\(index)","sessionKind":"assistantChat",
                     "title":"聊天 \(index)","executionStatus":"idle","updatedAt":"now","routingVersion":1,
                     "providerId":"codex","roleId":"role"}
                    """.utf8)))
            }
        }
        if OutlineFixture.emptyBots { workspace.sessions.removeAll() }
        workspace.projects = [try! JSONDecoder().decode(ClientProject.self, from: Data("""
            {"id":"project:fixture","name":"示例项目","status":"active","updatedAt":"now"}
            """.utf8))]
        if ProcessInfo.processInfo.environment["CORPTIE_OUTLINE_DEVICE_ROWS"] == "1" {
            // Enough projects on one device to scroll even on a full-height iPad.
            for index in 1...36 {
                workspace.projects.append(try! JSONDecoder().decode(ClientProject.self, from: Data("""
                    {"id":"project:device-\(index)","name":"项目 \(index)","status":"active","updatedAt":"now"}
                    """.utf8)))
            }
        }
        workspace.sessions.append(try! JSONDecoder().decode(ClientSession.self, from: Data("""
            {"id":"fixture-row","logicalSessionId":"logical:fixture","sessionKind":"worker",
             "projectId":"project:fixture","workerSessionId":"logical:fixture","title":"已有任务会话",
             "providerId":"claude-code","roleId":"role","replyPreview":"已经完成移动端工作台布局检查。",
             "executionStatus":"idle","updatedAt":"now","routingVersion":1}
            """.utf8)))
        if OutlineFixture.feedbackMode == "recent" {
            workspace.tasks = [try! JSONDecoder().decode(ClientWorkerSession.self, from: Data("""
                {"id":"logical:fixture","logicalSessionId":"logical:fixture","title":"已有任务会话",
                 "projectId":"project:fixture","currentSessionId":"fixture-row","lifecycleState":"active",
                 "executionStatus":"idle","updatedAt":"now"}
                """.utf8))]
        }
        workspace.rebuildGroups()
        return workspace
    }()
    @State private var controls: PadControlStore = {
        let store = PadControlStore()
        let roles = try! JSONDecoder().decode(ClientControlUpdate.self, from:
            Data(#"{"kind":"agents","items":[{"id":"role","name":"Role"}]}"#.utf8))
        if !OutlineFixture.emptyBots { store.apply([.roles: roles]) }
        if ProcessInfo.processInfo.environment["CORPTIE_WORKTREE_FIXTURE"] == "1" {
            let repositories = #"{"kind":"repositories","items":[{"id":"alpha","name":"Alpha Mobile","worktreeCount":25},{"id":"beta","name":"Beta","worktreeCount":25}]}"#
            store.apply([.repositories: try! JSONDecoder().decode(ClientControlUpdate.self, from: Data(repositories.utf8))])
        }
        return store
    }()
    @State private var defaults = UserDefaults(suiteName: UUID().uuidString)!
    @State private var prepareDeletion = ProcessInfo.processInfo.environment["CORPTIE_OUTLINE_LOST_DELETE"] == "1"

    var body: some View {
        if prepareDeletion {
            ProgressView().task {
                let state = connection.deviceCommands().deletions
                await state.run(connection, target: .task("logical:other"), kind: "task_delete", label: "删除会话") { _, _ in
                    throw URLError(.networkConnectionLost)
                }
                // Keep the pending command in memory only, in this isolated fixture.
                UserDefaults(suiteName: connection.serverID)?.removePersistentDomain(forName: connection.serverID)
                if state.pending != nil { prepareDeletion = false }
            }
        } else {
            outline
                .defaultAppStorage(defaults)
                .onAppear {
                    if Self.feedbackMode != nil {
                        workspace.rememberOpenedMobileTask(connection, sessionID: "fixture-row")
                        let operations = connection.operationNotifications
                        operations.setScope(connection)
                        operations.deliver = { [weak operations] event in operations?.present(event) }
                    }
                    guard ProcessInfo.processInfo.environment["CORPTIE_OUTLINE_NOTICES"] == "1" else { return }
                    workspace.realtimeReconnectFailed = true
                    let operations = connection.operationNotifications
                    operations.setScope(connection)
                    operations.complete(.init(id: "fixture-result", category: .worktree,
                        outcome: .failed, name: "Worktree synchronization", summary: "fixture-repository"))
                }
        }
    }

    private var feedbackControls: some View {
        VStack(spacing: 16) {
            Button("Success") {
                connection.operationNotifications.complete(.init(category: .worktree, outcome: .succeeded,
                    name: "已清理 3 个任务会话"))
            }.accessibilityIdentifier("fixture-success")
            Button("Review") {
                connection.operationNotifications.complete(.init(category: .worktree, outcome: .unconfirmed,
                    name: "Worktree synchronization"))
            }.accessibilityIdentifier("fixture-review")
            Button("Cleanup") {
                let item = try! JSONDecoder().decode(TaskSessionCleanupItem.self, from: Data("""
                    {"workerSessionId":"fixture-pending","logicalSessionId":"fixture-pending",
                     "sessionId":"fixture-pending","state":"eligible","stamp":"local"}
                    """.utf8))
                // Exercise the real window and undo clock without opening a transport.
                workspace.cleanup.begin(projectId: "project:fixture", selected: [item], completedOnly: true, open: {
                    try await Task.sleep(for: .seconds(8))
                    throw CancellationError()
                }, protected: { _ in [] }, completed: { _ in })
            }.accessibilityIdentifier("fixture-cleanup")
            Button("Connection") { workspace.realtimeReconnectFailed.toggle() }
                .accessibilityIdentifier("fixture-connection")
        }
        .buttonStyle(.corptieInline)
    }

    @ViewBuilder private var outline: some View {
        if !connection.additionalHost {
            PadMobileTabs(connection: connection, workspace: workspace, controls: controls,
                          navigation: navigation, preferences: tabPreferences)
                .overlay(alignment: .trailing) {
                    if Self.feedbackMode != nil { feedbackControls }
                    // Drive the same workspace through each state without a timer or a network.
                    if Self.restoring && !connection.connected {
                        Button("Next") {
                            if connection.restoringConnection { connection.restoringConnection = false }
                            else { connection.connected = true }
                        }
                        .accessibilityIdentifier("fixture-advance-connection")
                    }
                }
        } else {
            WorkspaceView(connection: connection, workspace: workspace, workbench: navigation.workbench,
                          compactOpenSessionRequest: 0, onOpenWorktrees: {}, openAutomation: { _, _ in })
                .environment(controls)
        }
    }
}

private struct StandardTimelineContent: View {
    @State private var model = StandardTimelineFixtureModel()
    @State private var opened = false
    @State private var keyboard = PadKeyboardViewport()
    var body: some View {
        NavigationStack {
            VStack(spacing: 32) {
                PickerTouchFixture()
                Button("Open local fixture") { opened = true }
                    .buttonStyle(.corptieInline)
                    .accessibilityIdentifier("standard-fixture-open")
            }
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(isPresented: $opened) {
                ConversationView(connection: model.connection, workspace: model.workspace,
                    sessionID: "standard-fixture", messageImages: model.messageImages,
                    onBack: { opened = false }, onOpenDetail: {}, onOpenWorktrees: {})
                    .environment(\.padKeyboardViewport, keyboard)
            }
        }
        .overlay(alignment: .trailing) {
            if opened {
                VStack(spacing: 12) {
                    Button("发") { model.sendLocalDraft() }
                        .accessibilityIdentifier("standard-fixture-send")
                    Button("＋") { model.appendReply() }
                        .accessibilityIdentifier("standard-fixture-append")
                    Button("流") { model.streamReply() }
                        .accessibilityIdentifier("standard-fixture-stream")
                    Button("图") { model.appendRichReply() }
                        .accessibilityIdentifier("standard-fixture-rich")
                }.padding(12).background(.regularMaterial)
            }
        }
        .background(PadKeyboardDismissal())
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillChangeFrameNotification)) {
            updateKeyboard($0, changing: true)
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardDidChangeFrameNotification)) {
            updateKeyboard($0, changing: false)
        }
    }
    private func updateKeyboard(_ notification: Notification, changing: Bool) {
        guard let frame = notification.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect,
              let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first,
              let window = scene.windows.first(where: \.isKeyWindow) else { return }
        keyboard.isChanging = changing
        keyboard.isVisible = PadNativeTimelineGeometry.keyboardIntersectsWindow(
            frame: window.convert(frame, from: window.screen.coordinateSpace), bounds: window.bounds)
        keyboard.revision &+= 1
    }
}

/// Exercise the production composer, inspector subscription and configuration adapter.
/// The first explicit high selection fails. Only a second submission commits it.
@MainActor @Observable private final class ComposerFixtureBackend {
    private(set) var submissions = 0
    private(set) var level = "low"
    let usage = Data("""
        {"schemaVersion":1,"sessionId":"effort-fixture","accountFresh":true,
         "account":{"available":true,"provider":"local","model":"local","rateLimits":{"primary":{"usedPercent":37}}}}
        """.utf8)

    func configuration(locked: Bool = false) -> Data {
        let access = locked ? #"{"available":false,"reason":"SESSION_CONFIGURATION_LOCKED"}"# : #"{"available":true}"#
        return Data("""
            {"schemaVersion":1,"sessionId":"effort-fixture","modelCatalogScope":"fixture-options",
             "readMessages":true,"send":{"available":false},"stop":{"available":false},"composer":true,"sendImages":true,
             "currentModel":"local","currentReasoningLevel":"\(level)",
             "models":[{"id":"local","name":"Local model","reasoningLevels":["low","medium","high","xhigh","max","ultra"]}],
             "switchModel":{"available":true},"switchReasoning":\(access)}
            """.utf8)
    }

    func respond(_ request: URLRequest) throws -> (Data, HTTPURLResponse) {
        if let url = request.url, request.httpMethod == "GET", url.path == "/client/v1/sessions/effort-fixture/usage" {
            return (usage, HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil,
                headerFields: ["Content-Type": "application/json"])!)
        }
        guard let url = request.url, url.path == "/client/v1/sessions/effort-fixture/composer" else {
            throw ClientConnectionError.invalidResponse
        }
        let body: Data, status: Int
        switch request.httpMethod {
        case "POST":
            let fields = try JSONDecoder().decode([String: String].self, from: request.httpBody ?? Data())
            guard fields == ["reasoningLevel": "high"] else {
                throw ClientConnectionError.invalidResponse
            }
            submissions += 1
            guard submissions <= 2 else { throw ClientConnectionError.invalidResponse }
            if submissions == 1 {
                status = 503
                body = Data(#"{"code":"FIXTURE_RETRY"}"#.utf8)
            } else {
                level = "high"
                status = 200
                body = configuration()
            }
        case "GET":
            // A manual refresh after the retry simulates losing permission to change effort.
            status = 200
            body = configuration(locked: level == "high")
        default:
            throw ClientConnectionError.invalidResponse
        }
        return (body, HTTPURLResponse(url: url, statusCode: status, httpVersion: nil,
            headerFields: ["Content-Type": "application/json"])!)
    }
}

@MainActor private final class ComposerFixtureModel {
    let backend: ComposerFixtureBackend
    let connection: PadConnection
    let workspace: PadWorkspace

    init() {
        let service = ComposerFixtureBackend()
        backend = service
        connection = PadConnection(fixtureData: { request in
            // Expose the unconfirmed position to the slider interaction test.
            if request.httpMethod == "POST" { try await Task.sleep(for: .seconds(2)) }
            return try await service.respond(request)
        }, fixtureBytes: { request in
            guard let url = request.url, request.httpMethod == "GET",
                  url.path == "/client/v1/sessions/effort-fixture/inspector/events" else {
                throw ClientConnectionError.invalidResponse
            }
            let snapshot = """
                {"schemaVersion":1,"sessionId":"effort-fixture","resolvedSessionId":"effort-fixture",\
                "environment":{"provider":"local"},"sections":{"providers":[\
                {"id":"local","name":"Fixture Provider","available":true}]},"errors":{}}
                """
            let bytes = BackendByteStream(chunks: AsyncThrowingStream { stream in
                // Keep the subscription open until the card's observation task is cancelled.
                stream.yield(Data("event: inspector-snapshot\ndata: \(snapshot)\n\n".utf8))
            })
            return (bytes, HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil,
                headerFields: ["Content-Type": "text/event-stream"])!)
        })
        workspace = PadWorkspace(defaults: UserDefaults(suiteName: UUID().uuidString)!)
        workspace.selection = "effort-fixture"
        let initial = service.configuration()
        workspace.capabilities = try! JSONDecoder().decode(ClientSessionCapabilities.self, from: initial)
        workspace.composerConfiguration = try! JSONDecoder().decode(ClientComposerConfiguration.self, from: initial)
        workspace.applyUsage(try! JSONDecoder().decode(ClientSessionUsage.self, from: service.usage))
    }
}

private struct CreationComposerFixture: View {
    let task: Bool
    @State private var model = ComposerFixtureModel()
    @State private var avatars = PadProjectAvatarStore()

    var body: some View {
        PadConversationCreationPage(primary: model.connection, primaryWorkspace: model.workspace,
            primaryAvatars: avatars,
            workbench: nil, target: .constant(nil), parent: nil,
            projectID: .constant(task ? "fixture-project" : nil), close: {})
            .environment(\.compactCreationControls, UIDevice.current.userInterfaceIdiom == .phone)
    }
}

private struct ComposerReasoningFixture: View {
    @State private var model = ComposerFixtureModel()

    var body: some View {
        VStack {
            let capability = model.workspace.capabilities?.currentReasoningLevel ?? "missing"
            let configuration = model.workspace.composerConfiguration?.currentReasoningLevel ?? "missing"
            Text(verbatim: "\(model.backend.submissions)/\(model.backend.level)/\(capability)/\(configuration)")
                .accessibilityIdentifier("fixture-effort-state")
            PadComposer(connection: model.connection, workspace: model.workspace, sessionID: "effort-fixture",
                        scheduleMessage: {}, canStop: false, stop: {})
        }
    }
}

private struct PickerTouchFixture: View {
    @State private var shown = false
    @State private var search = ""
    @State private var selection = SessionModelSelection(providerId: "codex", model: "Model 0")
    private static let providers = [
        ("codex", "Codex"), ("claude-code", "Claude Code"), ("openclacky", "OpenClacky"), ("antigravity", "Google Antigravity")
    ].map { ClientCatalogProvider(workspaceProvider: $0.0, name: $0.1, available: true, models: true, serviceTier: true) }
    private static let catalog = ClientProviderModels(currentModel: "Model 0", currentReasoningLevel: "low",
        catalog: (0..<500).map { index in
            let name = "Model \(index)"
            return ClientCatalogModel(id: name, name: name, description: nil, defaultReasoningLevel: "low",
                reasoningLevels: ["off", "low", "medium", "high", "xhigh", "max"],
                serviceTiers: [.init(id: "priority", name: "Fast")])
        })

    var body: some View {
        Button(selection.model ?? "Default") { search = ""; shown = true }
            .buttonStyle(.corptieInline)
            .accessibilityIdentifier("fixture-model")
            .accessibilityValue([selection.providerId, selection.reasoningLevel, selection.serviceTier].compactMap { $0 }.joined(separator: "/"))
            .conversationCard(isPresented: $shown, mobileAlignment: .bottom, surface: .modelPicker) {
                MobileConversationModelPicker(search: $search, providers: Self.providers, selection: selection,
                    catalog: Self.catalog, load: { _, _ in (Self.catalog, nil) },
                    confirm: { value, _ in selection = value })
            }
    }
}

@MainActor private final class StandardTimelineFixtureModel {
    let connection: PadConnection
    let workspace: PadWorkspace
    let messageImages = PadMessageImageStore()
    private var nextReply = 180
    private var stream: Task<Void, Never>?
    private func decode(_ row: [String: Any]) -> ClientMessage {
        try! JSONDecoder().decode(ClientMessage.self, from: JSONSerialization.data(withJSONObject: row))
    }
    func sendLocalDraft() {
        let text = workspace.drafts["standard-fixture"] ?? ""
        workspace.drafts["standard-fixture"] = ""
        workspace.outgoingMessages["standard-fixture", default: []].append(
            ClientMessage(id: "standard:\(nextReply)", text: text.isEmpty ? "本地发送验收" : text))
        workspace.scrollRequest += 1
        nextReply += 1
    }
    func appendRichReply() {
        workspace.messages.append(decode(["id": "fixture:tool:\(nextReply)", "turnId": "turn:rich:\(nextReply)",
            "type": "commandExecution", "title": "本地验收执行过程", "text": "No command was executed.\nfixture output",
            "status": "completed", "turnStatus": "completed"]))
        workspace.messages.append(decode(["id": "standard:\(nextReply)", "turnId": "turn:rich:\(nextReply)",
            "type": "userMessage", "text": "本地图片卡片", "images": [["managedPath": "fixture/image.png", "mimeType": "image/png"]]]))
        nextReply += 1
    }
    private func longReply(id: Int, body: String, done: Bool) -> ClientMessage {
        decode(["id": "standard:\(id)", "turnId": "turn:\(id)", "type": "agentMessage",
                "presentationRole": "final_answer", "text": body,
                "turnStatus": done ? "completed" : "running"])
    }
    func streamReply() {
        stream?.cancel()
        let id = nextReply
        if ProcessInfo.processInfo.environment["CORPTIE_LONG_REPLY_FIXTURE"] == "1" {
            nextReply += 1
            let initial = (101...124).map { section in
                "### Reading section \(section)\n\n- **Markdown** 中文列表\n- English text\n\n"
                    + String(repeating: "Reading across multiple lines. 中文内容换行。", count: 6) + "\n\n---\n\n"
            }.joined()
            let prior = workspace.messages.last
            workspace.messages.append(longReply(id: id, body: initial, done: false))
            stream = Task { [weak self] in
                var body = initial
                for step in 1...121 {
                    do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
                    guard let self, workspace.messages.last?.id == "standard:\(id)" else { return }
                    if step == 60, let prior, workspace.messages.dropLast().last?.id == prior.id {
                        workspace.messages.remove(at: workspace.messages.count - 2)
                    } else if step == 61, let prior, !workspace.messages.contains(where: { $0.id == prior.id }) {
                        workspace.messages.insert(prior, at: workspace.messages.count - 1)
                    }
                    if step < 120 { body += "持续追加 \(step)。" }
                    if step == 120 { body += "\n\nComplete final line" }
                    workspace.messages[workspace.messages.count - 1] = longReply(id: id, body: body, done: step == 121)
                }
            }
            return
        }
        appendReply()
        stream = Task { [weak self] in
            for step in 1...12 {
                do { try await Task.sleep(for: .milliseconds(100)) } catch { return }
                guard let self, let index = workspace.messages.firstIndex(where: { $0.id == "standard:\(id)" }) else { return }
                workspace.messages[index] = decode(["id": "standard:\(id)", "turnId": "turn:\(id)",
                    "type": "agentMessage", "text": String(repeating: "流式内容逐步增长。", count: step * 3),
                    "presentationRole": "final_answer"])
            }
        }
    }
    func appendReply() {
        let row: [String: Any] = ["id": "standard:\(nextReply)", "turnId": "turn:\(nextReply)",
            "type": "agentMessage", "text": String(repeating: "新增回复用于验收最新消息跟随。", count: 8),
            "presentationRole": "final_answer"]
        nextReply += 1
        workspace.messages.append(try! JSONDecoder().decode(ClientMessage.self,
            from: JSONSerialization.data(withJSONObject: row)))
    }
    init() {
        let suite = "corptie.standard.fixture.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        let image = UIImage(systemName: "photo")!.pngData()!
        let transport = BackendTransport(endpoint: try! BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { request in
                guard let url = request.url, url.path.hasSuffix("/images") else { throw CancellationError() }
                return (image, HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil,
                    headerFields: ["Content-Type": "image/png"])!)
            }, bytes: { _ in throw CancellationError() }, sessionSyncSocket: { throw CancellationError() })
        connection = PadConnection(transportOverride: transport, defaults: defaults)
        connection.serverID = suite
        connection.connected = true
        workspace = PadWorkspace(defaults: defaults)
        workspace.selection = "standard-fixture"
        workspace.lastTimelineRevision = 1
        let rows: [[String: Any]] = (0..<180).map { index in
            ["id": "standard:\(index)", "turnId": "turn:\(index)",
             "type": index % 4 == 0 ? "userMessage" : "agentMessage",
             "text": index % 4 == 0 ? "用户消息 \(index)" : """
             ## 真实历史卡片 \(index)
             \(String(repeating: "长文本用于测试稳定排版、真实拖动和单元格间隙。", count: index % 5 + 1))

             | 项目 | 数值 | 说明 |
             | --- | ---: | --- |
             | BTC | 12345 | 复杂 Markdown 表格 |
             | ETH | 678 | 自动换行内容 |

             ```swift
             let value = \(index)
             ```
             """, "presentationRole": "final_answer"]
        }
        workspace.messages = try! JSONDecoder().decode([ClientMessage].self,
            from: JSONSerialization.data(withJSONObject: rows))
        if ProcessInfo.processInfo.environment["CORPTIE_STATUS_LIGHT_FIXTURE"] == "1" {
            let lights: [(String, String?, String?)] = [
                ("发送中 · 蓝色呼吸", nil, "Sending"),
                ("待确认 · 紫色常亮", nil, "送达状态未确认"),
                ("排队中 · 橙色常亮", "queued", nil),
                ("处理中 · 绿色呼吸", "processing", nil),
                ("失败 · 红色常亮", "failed", nil)]
            for (index, item) in lights.enumerated() {
                let id = "light:\(index)"
                var row: [String: Any] = ["id": id, "type": "userMessage", "text": item.0]
                if let state = item.1 { row["userMessageStatus"] = state }
                workspace.messages.append(decode(row))
                if let delivery = item.2 { workspace.outgoingStates[id] = delivery }
            }
        }
        // All fixture data is resident. Product history still reveals batches.
    }
}
#endif
