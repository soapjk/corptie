import AppKit
import Combine
import CorptieClientCore
import SwiftUI
import Foundation
import Testing
@testable import CorptieMac

@Suite(.serialized)
struct WorktreeManagementLoadingTests {
    @MainActor @Test func remoteDiffAndOperationsUseTheSelectedPrincipal() async throws {
        let principal = UUID(), hostID = UUID()
        let grant = ClientSharedHost(hostId: hostID, name: "Linux", scope: "workspace", principalId: principal)
        let base = BackendTransport(endpoint: try BackendEndpoint(#require(URL(string: "http://127.0.0.1"))),
            data: { request in
                let url = try #require(request.url)
                #expect(url.path == "/client/v1/hosts/\(hostID.uuidString.lowercased())/api/client/v1/worktrees/repositories/r/worktrees/t/diff")
                #expect(request.value(forHTTPHeaderField: "X-Corptie-Host-Principal") == principal.uuidString.lowercased())
                #expect(url.absoluteString.contains("%2B"))
                #expect(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first?.value == "dir/a+b.md")
                return (Data(#"{"kind":"text","working":{"text":"+remote","truncated":false}}"#.utf8),
                        try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)))
            }, bytes: { _ in throw URLError(.unsupportedURL) })
        let client = WorktreeManagementClient(remote: try base.workspaceTransport(to: grant))
        let response = try await client.worktreeChanges(repositoryId: "r", worktreeId: "t", file: "dir/a+b.md")
        #expect(response.working?.text == "+remote")
        let prefix = ["client", "v1", "worktrees"]
        #expect(try WorktreeManagementClient.devicePath("worktree-management/jobs/j/retry") == prefix + ["jobs","j","actions","retry"])
        #expect(try WorktreeManagementClient.devicePath("worktree-management/repositories/r/worktrees/t/git-operation")
            == prefix + ["repositories","r","workspaces","t","actions","git-operation"])
        #expect(throws: ClientConnectionError.outsideEndpoint) {
            try WorktreeManagementClient.devicePath("worktree-management/repositories/../control")
        }
        let router = AppTabRouter()
        let scope = ClientWorkspaceScope(hostID: hostID, principalID: principal)
        router.openRemoteWorktrees(from: scope.scopedID("session:task"))
        #expect(router.worktreeScope == scope)
        #expect(router.pendingWorktreeNavigation?.target.sourceSessionID == scope.scopedID("session:task"))
        router.openWorktrees(repositoryId: "r", worktreeId: "t", worktreePath: nil)
        #expect(router.worktreeScope == nil)
        #expect(router.pendingWorktreeNavigation?.target.sourceSessionID == nil)
    }

    @MainActor
    @Test func cleanupOnlySendsTheReviewedRepositoryAndRefreshesBranchesOnCompletion() async throws {
        let recorder = RequestRecorder(details: ["repository:one": Self.detail(repositoryId: "repository:one",
            worktrees: [Self.worktree("wt:main", branch: "main", isMain: true)])], includesBranches: true)
        let client = makeClient(recorder: recorder)
        await client.loadRepositories()
        let branch = try #require(client.detail?.inventory.branches?.first { $0.name == "done" })
        let request = try #require(ClientBranchCleanupRequest([branch]))
        let path = "/worktree-management/repositories/repository:one/branches"
        let before = recorder.count(path: path)
        await client.deleteMergedBranches(request, repositoryID: "repository:other")
        #expect(recorder.count(path: path) == before)
        await client.deleteMergedBranches(request, repositoryID: "repository:one")
        #expect(recorder.count(path: path) == before + 2)
        #expect(client.operationNotice != nil)
        #expect(!client.isMutating)
        #expect(client.detail?.inventory.branches?.contains { $0.name == "done" } == false)
    }

    @MainActor
    @Test func remoteProgressOnlyFetchesTheSelectedJobFromItsOwnRoute() async throws {
        let principal = UUID(), hostID = UUID()
        let scope = ClientWorkspaceScope(hostID: hostID, principalID: principal)
        let grant = ClientSharedHost(hostId: hostID, name: "Mac", scope: "workspace", principalId: principal)
        let job = #"{"id":"integration","repositoryId":"r","status":"running","phase":"merging","planFingerprint":"f","createdAt":"00","updatedAt":"01","plan":{"repositoryId":"r","mainWorktreeId":"wt","mainPath":"/r","inventoryVersion":"1","mergeOrder":[],"blockingRisks":[],"items":[]},"progress":{"completed":0,"total":3,"fraction":0},"audit":[]}"#
        let next = job.replacingOccurrences(of: #""updatedAt":"01""#, with: #""updatedAt":"02""#)
            .replacingOccurrences(of: #""completed":0"#, with: #""completed":1"#)
        let base = BackendTransport(endpoint: try BackendEndpoint(#require(URL(string: "http://127.0.0.1"))),
            data: { request in
                let url = try #require(request.url)
                #expect(url.path == "/client/v1/hosts/\(hostID.uuidString.lowercased())/api/client/v1/worktrees/jobs/integration")
                #expect(request.value(forHTTPHeaderField: "X-Corptie-Host-Principal") == principal.uuidString.lowercased())
                return (Data("{\"job\":\(next)}".utf8),
                        try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)))
            }, bytes: { _ in throw URLError(.unsupportedURL) })
        let client = WorktreeManagementClient(remote: try base.workspaceTransport(to: grant))
        client.selection.repositoryId = "r"
        #expect(await client.receiveJobEvent("{\"payload\":{\"job\":\(job)}}"))
        await client.receiveRemoteUpdate(scope: .init(hostID: hostID, principalID: UUID()), repositoryID: "r")
        await client.receiveRemoteUpdate(scope: scope, repositoryID: "other")
        client.accessIsCurrent = { false }
        await client.receiveRemoteUpdate(scope: scope, repositoryID: "r")
        #expect(client.visibleJob?.progress.completed == 0)
        client.accessIsCurrent = { true }
        await client.receiveRemoteUpdate(scope: scope, repositoryID: "r")
        #expect(client.visibleJob?.progress.completed == 1)
        #expect(client.errorMessage == nil)
    }

    @MainActor
    @Test func mergeSelectionReadsChangedSourcesWhenOpened() async throws {
        let main = Self.worktree("wt:main", branch: "main", isMain: true)
        let recorder = RequestRecorder(details: ["repository:one": Self.detail(repositoryId: "repository:one", worktrees: [main])], includesBranches: true)
        let client = makeClient(recorder: recorder)
        await client.loadRepositories()
        recorder.setDetail(Self.detail(repositoryId: "repository:one", worktrees: [
            main, Self.worktree("wt:new", branch: "new")
        ]), for: "repository:one")
        let project = try await client.scanMainIntegrationSources(repositoryID: "repository:one")
        #expect(project.worktrees.map(\.worktreeId) == ["wt:main", "wt:new"])
        let branches = try #require(project.branches)
        #expect(branches.first?.worktreeId == "wt:main")
        #expect(branches.last?.name == "feature/offline")
        #expect(branches.last?.worktreeId == nil)
        #expect(branches.last?.behind == 2)
        #expect(recorder.count(path: "/worktree-management/repositories/repository:one") == 2)
    }

    @MainActor
    @Test func completionEventRefreshesInventoryWhileMutationIsStillFinishing() async throws {
        let recorder = RequestRecorder(details: ["repository:one": Self.detail(repositoryId: "repository:one",
            worktrees: [Self.worktree("wt:main", branch: "main", isMain: true), Self.worktree("wt:feature", branch: "feature").replacingOccurrences(of: "\"mergedIntoMain\":true", with: "\"mergedIntoMain\":false")])])
        let client = makeClient(recorder: recorder)
        await client.loadRepositories()
        let tree = try #require(client.detail?.inventory.worktrees.last)
        let before = recorder.count(path: "/worktree-management/repositories/repository:one")
        recorder.setDetail(Self.detail(repositoryId: "repository:one", worktrees: [
            Self.worktree("wt:main", branch: "main", isMain: true), Self.worktree("wt:feature", branch: "feature")]), for: "repository:one")
        recorder.setResponseDelay(0.4)
        let mutation = Task { await client.cleanupMergedWorktrees([tree]) }
        await Task.yield()
        #expect(client.isMutating)
        let event = #"{"payload":{"job":{"id":"job:completed","repositoryId":"repository:one","status":"completed","phase":"completed","planFingerprint":"f","createdAt":"now","updatedAt":"now","plan":{"repositoryId":"repository:one","mainWorktreeId":"wt:main","mainPath":"/tmp/one","inventoryVersion":"1","mergeOrder":[],"blockingRisks":[],"items":[]},"progress":{"completed":1,"total":1,"fraction":1},"audit":[]}}}"#
        #expect(await client.receiveJobEvent(event))
        await mutation.value
        let deadline = ContinuousClock.now.advanced(by: .seconds(3))
        while client.detail?.inventory.worktrees.last?.mergedIntoMain != true && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(20))
        }
        #expect(recorder.count(path: "/worktree-management/repositories/repository:one") > before)
        #expect(client.job?.status == "completed")
        #expect(client.visibleJobID == nil)
        #expect(client.detail?.inventory.worktrees.last?.mergedIntoMain == true)
    }

    @MainActor
    @Test func firstLoadPublishesTheUnchangedOrderedListAndSelection() async {
        let recorder = RequestRecorder(details: ["repository:one": Self.detail(
            repositoryId: "repository:one",
            worktrees: [Self.worktree("wt:main", branch: "main", isMain: true), Self.worktree("wt:z", branch: "zeta")]
        )])
        let client = makeClient(recorder: recorder)

        await client.loadRepositories()

        #expect(client.listLoadState == .loaded)
        #expect(client.detail?.inventory.worktrees.map(\.worktreeId) == ["wt:main", "wt:z"])
        #expect(client.selection.worktreeId == "wt:main")
        #expect(recorder.count(path: "/worktree-management/repositories/repository:one") == 1)
        #expect(recorder.count(path: "/repositories/repository:one/development-service") == 1)
        #expect(client.lastLoadMetrics?.cacheHit == false)
    }

    @MainActor
    @Test func reopeningTabReusesFreshDetailWithoutAFullReload() async {
        let recorder = RequestRecorder(details: ["repository:one": Self.detail(
            repositoryId: "repository:one",
            worktrees: [Self.worktree("wt:main", branch: "main", isMain: true)]
        )])
        let client = makeClient(recorder: recorder)

        await client.loadRepositories()
        await client.loadRepositories()

        #expect(recorder.count(path: "/worktree-management/repositories") == 2)
        #expect(recorder.count(path: "/worktree-management/repositories/repository:one") == 1)
        #expect(recorder.count(path: "/repositories/repository:one/development-service") == 1)
        #expect(client.lastLoadMetrics?.cacheHit == true)
    }

    @MainActor
    @Test func tabActivationKeepsVisibleDataAndSkipsRepeatedAutomaticReloads() async {
        var currentTime = Date(timeIntervalSince1970: 1_776_297_600)
        let recorder = RequestRecorder(details: ["repository:one": Self.detail(
            repositoryId: "repository:one",
            worktrees: [Self.worktree("wt:main", branch: "main", isMain: true)]
        )])
        let client = makeClient(
            recorder: recorder,
            automaticRefreshInterval: 60,
            now: { currentTime }
        )

        await client.activate()
        currentTime.addTimeInterval(10)
        await client.activate()

        #expect(recorder.count(path: "/worktree-management/repositories") == 1)
        #expect(client.detail?.inventory.worktrees.map(\.worktreeId) == ["wt:main"])
        #expect(client.isLoading == false)
    }

    @MainActor
    @Test func githubPushStatusLoadsOnlyForTheSelectedWorktree() async {
        let recorder = RequestRecorder(details: ["repository:one": Self.detail(
            repositoryId: "repository:one",
            worktrees: [
                Self.worktree("wt:main", branch: "main", isMain: true),
                Self.worktree("wt:feature", branch: "feature/one")
            ]
        )])
        let client = makeClient(recorder: recorder)

        await client.loadRepositories()
        await waitForPushInspection(client, worktreeId: "wt:main")
        #expect(recorder.count(path: RequestRecorder.pushPath("wt:main")) == 1)
        #expect(recorder.count(path: RequestRecorder.pushPath("wt:feature")) == 0)

        client.selectWorktree("wt:feature")
        await waitForPushInspection(client, worktreeId: "wt:feature")
        #expect(recorder.count(path: RequestRecorder.pushPath("wt:feature")) == 1)
        #expect(client.selectedWorktree?.gitHubPush?.available == true)
    }

    @MainActor
    @Test func switchingRepositoriesLoadsEachOnceAndPreservesEachSelection() async {
        let recorder = RequestRecorder(
            repositoryIds: ["repository:one", "repository:two"],
            details: [
                "repository:one": Self.detail(repositoryId: "repository:one", worktrees: [
                    Self.worktree("wt:one-main", branch: "main", isMain: true),
                    Self.worktree("wt:one-feature", branch: "feature/one")
                ]),
                "repository:two": Self.detail(repositoryId: "repository:two", worktrees: [
                    Self.worktree("wt:two-main", branch: "main", isMain: true)
                ])
            ]
        )
        let client = makeClient(recorder: recorder)

        await client.loadRepositories()
        client.selection.worktreeId = "wt:one-feature"
        await client.selectRepository("repository:two")
        await client.selectRepository("repository:one")

        #expect(client.detail?.repository.id == "repository:one")
        #expect(client.selection.worktreeId == "wt:one-main")
        #expect(recorder.count(path: "/worktree-management/repositories/repository:one") == 1)
        #expect(recorder.count(path: "/worktree-management/repositories/repository:two") == 1)
    }

    @MainActor
    @Test func navigationSwitchesFromTheCurrentlySelectedRepositoryToTheSessionsRepository() async {
        let recorder = RequestRecorder(
            repositoryIds: ["repository:one", "repository:two"],
            details: [
                "repository:one": Self.detail(repositoryId: "repository:one", worktrees: [
                    Self.worktree("wt:one-main", branch: "main", isMain: true)
                ]),
                "repository:two": Self.detail(repositoryId: "repository:two", worktrees: [
                    Self.worktree("wt:two-main", branch: "main", isMain: true),
                    Self.worktree("wt:two-task", branch: "feature/task")
                ])
            ]
        )
        let client = makeClient(recorder: recorder)

        await client.loadRepositories()
        let navigated = await client.navigate(to: WorktreeNavigationTarget(
            repositoryId: "repository:two",
            worktreeId: "wt:two-task",
            worktreePath: "/tmp/wt:two-task"
        ))

        #expect(navigated)
        #expect(client.selection.repositoryId == "repository:two")
        #expect(client.selection.worktreeId == "wt:two-task")
        #expect(client.detail?.repository.id == "repository:two")
        let listReads = recorder.count(path: "/worktree-management/repositories")
        let reopened = await client.navigate(to: .init(repositoryId: "repository:two",
            worktreeId: "wt:two-task", worktreePath: nil, fromSessionTab: true))
        #expect(reopened)
        #expect(recorder.count(path: "/worktree-management/repositories") == listReads)
        #expect(recorder.count(path: "/worktree-management/repositories/repository:two") == 1)
    }

    @MainActor
    @Test func missingWorktreeAndManualRefreshNeverSelectOrLoadAnotherRepository() async {
        let recorder = RequestRecorder(
            repositoryIds: ["repository:one", "repository:two"],
            details: [
                "repository:one": Self.detail(repositoryId: "repository:one", worktrees: [
                    Self.worktree("wt:one-main", branch: "main", isMain: true)
                ]),
                "repository:two": Self.detail(repositoryId: "repository:two", worktrees: [
                    Self.worktree("wt:two-main", branch: "main", isMain: true),
                    Self.worktree("wt:two-task", branch: "feature/task")
                ])
            ]
        )
        let client = makeClient(recorder: recorder)

        let navigated = await client.navigate(to: WorktreeNavigationTarget(
            repositoryId: "repository:one",
            worktreeId: "stale-workspace-id",
            worktreePath: "/tmp/wt:two-task"
        ))

        #expect(navigated)
        let reads = recorder.count(path: "/worktree-management/repositories")
        let handled = await client.navigate(to: .init(repositoryId: nil, worktreeId: nil,
            worktreePath: "/tmp/wt:two-task", fromSessionTab: true))
        #expect(handled)
        #expect(client.errorMessage != nil)
        #expect(recorder.count(path: "/worktree-management/repositories") == reads)
        await client.refreshSelected()
        #expect(client.selection.repositoryId == "repository:one")
        #expect(recorder.count(path: "/worktree-management/repositories/repository:two") == 0)
        #expect(client.detail?.repository.id == "repository:one")
    }

    @MainActor
    @Test func emptyWorktreeListFinishesAsLoadedWithoutInventingASelection() async {
        let recorder = RequestRecorder(details: [
            "repository:one": Self.detail(repositoryId: "repository:one", worktrees: [])
        ])
        let client = makeClient(recorder: recorder)

        await client.loadRepositories()

        #expect(client.listLoadState == .loaded)
        #expect(client.detail?.inventory.worktrees.isEmpty == true)
        #expect(client.selection.worktreeId == nil)
    }

    @MainActor
    @Test func unbornRepositoryLoadsWithoutInventingAHeadCommit() async {
        let recorder = RequestRecorder(details: [
            "repository:one": Self.detail(
                repositoryId: "repository:one",
                worktrees: [Self.worktree("wt:main", branch: "main", isMain: true, headOid: nil)],
                mainHeadOid: nil
            )
        ])
        let client = makeClient(recorder: recorder)

        await client.loadRepositories()

        #expect(client.listLoadState == .loaded)
        #expect(client.errorMessage == nil)
        #expect(client.detail?.inventory.mainHeadOid == nil)
        #expect(client.selectedWorktree?.headOid == nil)
    }

    @MainActor
    @Test func loadFailureHasAVisibleFailureStateAndCanRefreshToChangedData() async {
        let recorder = RequestRecorder(details: [:])
        let client = makeClient(recorder: recorder)

        await client.loadRepositories()
        guard case .failed(let message) = client.listLoadState else {
            Issue.record("Expected a failed list state")
            return
        }
        #expect(client.repositories.first?.worktreeEntries?.first?.path == "/tmp/feature")
        client.selectWorktree("wt:new")
        await client.refreshSelected()
        #expect(client.selection.worktreeId == "wt:new")
        #expect(recorder.count(path: "/repositories/repository:one/development-service") == 0)
        #expect(message.contains("simulated detail failure"))
        #expect(client.detail == nil)

        recorder.setDetail(Self.detail(repositoryId: "repository:one", worktrees: [
            Self.worktree("wt:main", branch: "main", isMain: true),
            Self.worktree("wt:new", branch: "feature/new")
        ]), for: "repository:one")
        await client.refreshSelected()

        #expect(client.listLoadState == .loaded)
        #expect(client.selectedWorktree?.worktreeId == "wt:new")
        #expect(client.detail?.inventory.worktrees.map(\.worktreeId) == ["wt:main", "wt:new"])
        #expect(recorder.count(path: "/worktree-management/repositories/repository:one") == 3)
    }

    @MainActor
    @Test func loadingDoesNotBlockOtherMainActorInteractions() async {
        let recorder = RequestRecorder(details: [
            "repository:one": Self.detail(repositoryId: "repository:one", worktrees: [
                Self.worktree("wt:main", branch: "main", isMain: true)
            ])
        ], responseDelay: 0.05)
        let client = makeClient(recorder: recorder)

        let load = Task { await client.loadRepositories() }
        while !client.isLoading { await Task.yield() }
        client.selection.worktreeId = "interaction-remains-responsive"

        #expect(client.isLoading)
        #expect(client.selection.worktreeId == "interaction-remains-responsive")
        await load.value
        #expect(client.listLoadState == .loaded)
    }

    @MainActor
    @Test func openingIndividualCommitOnlyChecksProtectionUntilAutoFillIsRequested() async {
        let worktree = Self.worktree("wt:dirty", branch: "feature/dirty", dirty: true)
        let recorder = RequestRecorder(details: [
            "repository:one": Self.detail(repositoryId: "repository:one", worktrees: [worktree])
        ])
        let client = makeClient(recorder: recorder)
        await client.loadRepositories()
        guard let selected = client.selectedWorktree else {
            Issue.record("Expected the dirty Worktree to be selected")
            return
        }
        let preparePath = "/repositories/repository:one/workspaces/wt:dirty/actions/commit-prepare"
        let messagePath = "/repositories/repository:one/workspaces/wt:dirty/actions/commit-message"

        let preparation = await client.prepareIndividualOperation(for: selected)

        #expect(preparation?.protection?.requiresDecision == false)
        #expect(recorder.count(path: preparePath) == 1)
        #expect(recorder.count(path: messagePath) == 0)

        let suggestion = await client.generateIndividualCommitMessage(for: selected)

        #expect(suggestion == "Generated only on request")
        #expect(recorder.count(path: messagePath) == 1)
    }

    @MainActor
    @Test func expiredCacheAutomaticallyReloadsChangedWorktreeData() async {
        var currentTime = Date(timeIntervalSince1970: 1_776_297_600)
        let recorder = RequestRecorder(details: [
            "repository:one": Self.detail(repositoryId: "repository:one", worktrees: [
                Self.worktree("wt:main", branch: "main", isMain: true)
            ])
        ])
        let client = makeClient(
            recorder: recorder,
            cacheLifetime: 15,
            now: { currentTime }
        )

        await client.loadRepositories()
        recorder.setDetail(Self.detail(repositoryId: "repository:one", worktrees: [
            Self.worktree("wt:main", branch: "main", isMain: true),
            Self.worktree("wt:changed", branch: "feature/changed")
        ]), for: "repository:one")
        currentTime.addTimeInterval(16)
        await client.loadRepositories()

        #expect(client.detail?.inventory.worktrees.map(\.worktreeId) == ["wt:main", "wt:changed"])
        #expect(recorder.count(path: "/worktree-management/repositories/repository:one") == 2)
        #expect(client.lastLoadMetrics?.cacheHit == false)
    }

    @MainActor
    @Test func expiredCacheRemainsVisibleWhileLiveGitStateReloads() async {
        var currentTime = Date(timeIntervalSince1970: 1_776_297_600)
        let recorder = RequestRecorder(details: [
            "repository:one": Self.detail(repositoryId: "repository:one", worktrees: [
                Self.worktree("wt:main", branch: "main", isMain: true),
                Self.worktree("wt:cached", branch: "feature/cached")
            ])
        ])
        let client = makeClient(recorder: recorder, cacheLifetime: 15, now: { currentTime })
        await client.loadRepositories()

        recorder.setDetail(Self.detail(repositoryId: "repository:one", worktrees: [
            Self.worktree("wt:main", branch: "main", isMain: true),
            Self.worktree("wt:fresh", branch: "feature/fresh")
        ]), for: "repository:one")
        recorder.setResponseDelay(0.1)
        currentTime.addTimeInterval(16)
        let reload = Task { await client.loadRepositories(presentsLoadingState: false) }
        while recorder.count(path: "/worktree-management/repositories") < 2 { await Task.yield() }

        #expect(client.detail?.inventory.worktrees.map(\.worktreeId) == ["wt:main", "wt:cached"])
        #expect(client.isLoading == false)

        await reload.value
        #expect(client.detail?.inventory.worktrees.map(\.worktreeId) == ["wt:main", "wt:fresh"])
    }

    @MainActor
    @Test func destructiveReviewCannotExecuteAgainstAChangedRepository() async throws {
        let recorder = RequestRecorder(details: ["repository:one": Self.detail(repositoryId: "repository:one", worktrees: [Self.worktree("wt:feature", branch: "feature")])])
        let client = makeClient(recorder: recorder)
        await client.loadRepositories()
        let tree = try #require(client.selectedWorktree)
        let path = "/worktree-management/repositories/repository:one/worktrees/wt:feature/delete"
        #expect(await client.deleteWorktree(tree, expectedRepositoryID: "repository:previous") == false)
        await client.cleanupMergedWorktrees([tree], expectedRepositoryID: "repository:previous")
        #expect(recorder.count(path: path) == 0)
        #expect(client.isMutating == false)
        #expect(client.cleanupResult == nil)
    }

    @MainActor
    @Test func worktreeListsShareTheWorkbenchIndicatorAcrossSidebarRoundTrips() async throws {
        _ = NSApplication.shared
        let trees = [Self.worktree("wt:main", branch: "main", isMain: true)]
            + (1...100).map { Self.worktree("wt:\($0)", branch: "branch-\($0)") }
        let recorder = RequestRecorder(
            repositoryIds: ["repository:one"] + (1...100).map { "repository:fixture-\($0)" },
            details: ["repository:one": Self.detail(repositoryId: "repository:one", worktrees: trees)])
        let client = makeClient(recorder: recorder)
        await client.loadRepositories()
        let sidebar = MainSidebarController()
        let router = AppTabRouter()
        // Exercise the real views without activating a live workspace or loading services.
        router.selectTab(.settings)
        let resize = MainWindowResizeState()
        let pages = MainTabPageContainer(animationDuration: 0) { tab in
            let page: AnyView
            switch tab {
            case .console: page = AnyView(UnifiedConsoleView())
            case .automations: page = AnyView(AutomationsView())
            case .worktrees: page = AnyView(WorktreeManagementView(router: router, directory: DesktopProjectDirectory(), client: client))
            case .resources: page = AnyView(MacResourcePage(router: router))
            case .settings: page = AnyView(SettingsView(loadsSettings: false))
            }
            let host = MainTabHostingView(rootView: page.environmentObject(router).environmentObject(resize)
                .environmentObject(router.sidebarState(for: tab))
                .environment(\.mainSidebarController, SidebarReference(sidebar)))
            host.sizingOptions = []
            return host
        }
        let window = NSWindow(contentRect: NSRect(x: -3000, y: -3000, width: 1480, height: 680),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        defer { window.contentView = nil; window.close() }
        let root = try #require(window.contentView)
        root.addSubview(sidebar.view)
        root.addSubview(pages)
        func panes(_ view: NSView) -> [NSScrollView] {
            if let scroll = view as? NSScrollView { return scroll.hasVerticalScroller ? [scroll] : [] }
            return view.subviews.flatMap { panes($0) }
        }
        var thumbs: [AppTab: NSScroller] = [:]
        for (index, tab) in (AppTab.allCases + AppTab.allCases.reversed()).enumerated() {
            let firstPass = index < AppTab.allCases.count
            let width: CGFloat = firstPass ? 284 : 400
            window.appearance = NSAppearance(named: firstPass ? .aqua : .darkAqua)
            sidebar.view.frame = NSRect(x: 0, y: 0, width: width, height: 680)
            pages.frame = NSRect(x: width, y: 0, width: 1480 - width, height: 680)
            sidebar.select(tab)
            pages.select(tab, animated: false)
            window.layoutIfNeeded()
            try await Task.sleep(for: .milliseconds(100))
            root.layoutSubtreeIfNeeded()
            let scroll = try #require(panes(sidebar.slot).first, "No sidebar list for \(tab)")
            let thumb = try #require(scroll.verticalScroller as? ProjectOutlineThinScroller, "\(tab)")
            let nativeOutline = scroll.documentView is NSOutlineView && !(scroll is ProjectOutlineScrollView)
            #expect(scroll.scrollerStyle == (nativeOutline ? NSScroller.preferredScrollerStyle : .overlay))
            #expect(scroll.autohidesScrollers)
            #expect(thumb.controlSize == .small)
            #expect(scroll.scrollerInsets.right == ProjectNavigationScrollStyle.trailingClearance)
            if let previous = thumbs[tab] { #expect(thumb === previous) }
            thumbs[tab] = thumb
            if tab == .worktrees {
                let page = try #require(pages.cachedPage(for: tab))
                let branches = try #require(panes(page).first { (($0.documentView as? NSTableView)?.numberOfRows ?? 0) >= 100 })
                for list in [scroll, branches] {
                    let indicator = try #require(list.verticalScroller as? ProjectOutlineThinScroller)
                    #expect(indicator.controlSize == .small)
                    #expect(list.scrollerStyle == NSScroller.preferredScrollerStyle)
                    #expect((list.documentView?.bounds.height ?? 0) > list.contentView.bounds.height)
                    let origin = list.contentView.bounds.origin
                    list.contentView.scroll(to: NSPoint(x: origin.x, y: origin.y + 120))
                    list.reflectScrolledClipView(list.contentView)
                    #expect(list.contentView.bounds.origin.y > origin.y)
                    #expect(list.verticalScroller === indicator)
                }
                if firstPass {
                    try await checkMergeProgress(client: client, panes: [scroll, branches], root: root)
                }
            }
        }
        #expect(client.selection.repositoryId == "repository:one")
        #expect(client.selection.worktreeId == "wt:main")
    }

    @MainActor
    private func checkMergeProgress(client: WorktreeManagementClient, panes: [NSScrollView], root: NSView) async throws {
        func event(_ step: Int) -> String {
            let timestamp = String(format: "%02d", step)
            return #"""
            {"payload":{"job":{"id":"job:progress","repositoryId":"repository:one","status":"running","phase":"merging",
            "planFingerprint":"f","createdAt":"00","updatedAt":"\#(timestamp)",
            "plan":{"repositoryId":"repository:one","mainWorktreeId":"wt:main","mainPath":"/tmp/one",
            "inventoryVersion":"1","mergeOrder":[],"blockingRisks":[],"items":[]},
            "progress":{"completed":\#(step),"total":13,"fraction":\#(Double(step) / 13)},"audit":[]}}}
            """#
        }
        #expect(await client.receiveJobEvent(event(0)))
        try await Task.sleep(for: .milliseconds(40))
        root.layoutSubtreeIfNeeded()
        #expect(client.visibleJobID == "job:progress")
        let frames = panes.map { $0.contentView.bounds }
        let thumbs = panes.map(\.verticalScroller)
        let styles = panes.map(\.scrollerStyle)
        var resizeCount = 0
        var sharedUpdates = 0
        var subscriptions = Set<AnyCancellable>()
        client.objectWillChange.sink { sharedUpdates += 1 }.store(in: &subscriptions)
        for (index, pane) in panes.enumerated() {
            let clip = pane.contentView
            clip.postsBoundsChangedNotifications = true
            NotificationCenter.default.publisher(for: NSView.boundsDidChangeNotification, object: clip)
                .sink { _ in
                    if clip.bounds.width != frames[index].width { resizeCount += 1 }
                }
                .store(in: &subscriptions)
        }
        for step in 1...12 {
            #expect(await client.receiveJobEvent(event(step)))
            try await Task.sleep(for: .milliseconds(17))
            root.layoutSubtreeIfNeeded()
            #expect(client.visibleJob?.progress.completed == step)
            for (index, pane) in panes.enumerated() {
                #expect(pane.scrollerStyle == styles[index])
                #expect(pane.verticalScroller === thumbs[index])
                #expect(pane.contentView.bounds == frames[index])
            }
        }
        withExtendedLifetime(subscriptions) {
            #expect(sharedUpdates == 0)
            #expect(resizeCount == 0)
        }
    }

    @MainActor
    private func element(_ identifier: String, in view: NSObject) -> NSObject? {
        if view.responds(to: #selector(NSAccessibilityProtocol.accessibilityIdentifier)),
           view.value(forKey: "accessibilityIdentifier") as? String == identifier { return view }
        guard view.responds(to: #selector(NSAccessibilityProtocol.accessibilityChildren)) else { return nil }
        for child in view.value(forKey: "accessibilityChildren") as? [NSObject] ?? [] {
            if let match = element(identifier, in: child) { return match }
        }
        return nil
    }

    @MainActor
    @Test func fixturePageRendersAtWideMediumAndCompactWidthsWithoutMutation() async throws {
        let feature = Self.worktree("wt:feature", branch: "feature/a-long-branch-name-for-layout-validation", dirty: true)
            .replacingOccurrences(of: #""associations":[]"#, with: #""associations":[{"logicalSessionId":"logical:1","sessionId":"session:1","title":"双端工作台与账号界面改版","active":true}]"#)
        let fixtureTrees = [
            Self.worktree("wt:main", branch: "main", isMain: true), feature
        ] + (2..<200).map { Self.worktree("wt:fixture-\($0)", branch: "feature/fixture-\($0)") }
        let recorder = RequestRecorder(details: ["repository:one": Self.detail(repositoryId: "repository:one", worktrees: fixtureTrees)], includesBranches: true)
        let client = makeClient(recorder: recorder)
        await client.loadRepositories()
        let router = AppTabRouter()
        let sidebar = TabSidebarState(tab: .worktrees)
        let chrome = MainSidebar(defaults: try #require(UserDefaults(suiteName: UUID().uuidString)))
        chrome.setAnimationTarget(true)
        let view = WorktreeManagementView(router: router, directory: DesktopProjectDirectory(), client: client, sidebar: chrome)
            .environmentObject(router).environmentObject(sidebar).environment(\.accessibilityEnabled, true)
        let host = NSHostingView(rootView: view)
        host.sizingOptions = []
        let window = NSWindow(contentRect: NSRect(x: -3000, y: -3000, width: 1300, height: 850), styleMask: [.borderless, .resizable], backing: .buffered, defer: false)
        window.contentView = host
        // AppKit only exposes the interactive accessibility hierarchy of an
        // ordered window. Keep this fixture off screen and behind other windows.
        window.orderBack(nil)
        defer { window.orderOut(nil); window.contentView = nil }
        let cases: [(String, CGFloat, CGFloat, NSAppearance.Name)] = [
            ("wide-light", 1300, 850, .aqua), ("short-light", 1000, 500, .aqua),
            ("medium-light", 850, 1000, .aqua), ("compact-dark", 600, 650, .darkAqua),
            ("selected-light", 1168, 900, .aqua), ("selected-dark", 1168, 900, .darkAqua),
            ("selected-compact", 592, 878, .darkAqua), ("selected-minimum", 360, 480, .aqua),
            ("selected-restored", 1168, 900, .aqua)
        ]
        func scrollViews(in view: NSView) -> [NSScrollView] {
            (view as? NSScrollView).map { [$0] } ?? view.subviews.flatMap { scrollViews(in: $0) }
        }
        var originalList: NSScrollView?
        for (name, width, height, appearance) in cases {
            let expectedID = name.hasPrefix("selected-") ? "wt:feature" : "wt:main"
            if expectedID == "wt:feature" { client.selectWorktree(expectedID) }
            window.appearance = NSAppearance(named: appearance)
            window.setContentSize(NSSize(width: width, height: height))
            host.frame = NSRect(x: 0, y: 0, width: width, height: height)
            try await Task.sleep(for: .milliseconds(250))
            host.layoutSubtreeIfNeeded()
            #expect(abs(host.bounds.width - width) < 1)
            #expect(abs(host.bounds.height - height) < 1)
            #expect(client.detail?.inventory.worktrees.count == 200)
            #expect(client.selection.repositoryId == "repository:one")
            #expect(client.selection.worktreeId == expectedID)
            if expectedID == "wt:feature" {
                #expect(client.selectedWorktree?.dirty == true)
                #expect(client.selectedWorktree?.associations.first?.title == "双端工作台与账号界面改版")
            }
            #expect(window.defaultButtonCell == nil)
            let panes = scrollViews(in: host)
            let scroll = try #require(panes.first { (($0.documentView as? NSTableView)?.numberOfRows ?? 0) >= 200 })
            let details = try #require(panes.first { !($0.documentView is NSTableView) && $0.bounds.height > 80 })
            if let originalList { #expect(scroll === originalList) } else { originalList = scroll }
            let listRect = scroll.convert(scroll.bounds, to: host)
            let detailRect = details.convert(details.bounds, to: host)
            #expect(listRect.height >= 72)
            #expect(!listRect.intersects(detailRect))
            if width < WorktreeLayoutMode.sideBySideWidth {
                #expect(abs(listRect.midX - detailRect.midX) < 4)
                #expect(listRect.width >= width - 32)
            } else {
                #expect(listRect.maxX <= detailRect.minX)
                #expect(detailRect.width >= 420)
            }
            if width > 1000 {
                let requestsBeforeScroll = recorder.requestCount
                let initialOrigin = scroll.contentView.bounds.origin
                let target = min(initialOrigin.y + 300, (scroll.documentView?.bounds.height ?? 0) - scroll.contentView.bounds.height)
                scroll.contentView.scroll(to: NSPoint(x: initialOrigin.x, y: target))
                scroll.reflectScrolledClipView(scroll.contentView)
                #expect(scroll.contentView.bounds.origin.y > 0)
                scroll.contentView.scroll(to: initialOrigin)
                scroll.reflectScrolledClipView(scroll.contentView)
                try await Task.sleep(for: .milliseconds(60))
                #expect(recorder.requestCount == requestsBeforeScroll)
            }
            try capture(host, name: name)
            if name == "selected-minimum" {
                for collapsed in [true, false] {
                    let button = try #require(element("worktree.toggle-details", in: host))
                    let pressed = (button as AnyObject).accessibilityPerformPress?()
                    try #require(pressed == true)
                    try await Task.sleep(for: .milliseconds(80))
                    host.layoutSubtreeIfNeeded()
                    #expect(scrollViews(in: host).contains { $0 === scroll })
                    #expect(client.selection.worktreeId == expectedID)
                    if collapsed { #expect(scroll.bounds.height >= listRect.height + 160) }
                    else { #expect(abs(scroll.bounds.height - listRect.height) < 1) }
                }
            }
        }
        #expect(recorder.count(path: "/worktree-management/repositories/repository:one/worktrees/wt:main/delete") == 0)
        #expect(recorder.count(path: "/worktree-management/repositories/repository:one/worktrees/wt:feature/actions/commit") == 0)
        #expect(recorder.count(path: "/worktree-management/repositories/repository:one/worktrees/wt:feature/actions/merge") == 0)
    }

    @MainActor
    @Test func threeColumnWorktreeSwitchesAppearanceWithParentAcceptance() async throws {
        let repository = "repository:corptie"
        let branches = [("8b458450", "账户云端资料与管理页跨平台开发"), ("9391af7d", "修复移动端新建页光标错位"),
                        ("9da07c33", "移动端模型和余额弹窗居中"), ("cab5f58f", "移动端附件统一方案"),
                        ("f933e5c8", "设备重复登记修复与分组管理"), ("sidebar-device-filter", "侧栏设备筛选")]
        let trees = [
            Self.worktree("wt:main", branch: "main", isMain: true),
            try Self.sessionTree("c3c2", title: "双端工作台与账号界面改版", behind: 17, parent: true)
        ] + (try branches.enumerated().map { index, pair in
            try Self.sessionTree(pair.0, title: pair.1, behind: 16 + index)
        })
        let recorder = RequestRecorder(
            repositoryIds: [repository, "repository:marketcow", "repository:tradude", "repository:llmapifree",
                            "repository:investrace", "repository:viva-speech", "repository:epaper-dashboard"],
            details: [repository: Self.detail(repositoryId: repository, worktrees: trees)],
            includesBranches: true,
            branchInventory: #"{"branches":[{"name":"task/c3c2","headOid":"ec375677","worktreePath":"/tmp/corptie/worktrees/c3c2","status":"no_upstream","pendingIntegration":false,"upstreamGone":false}],"remotes":["origin"],"remoteBranches":[]}"#
        )
        let client = makeClient(recorder: recorder)
        await client.loadRepositories()
        client.selectWorktree("wt:c3c2")
        let controller = MainSidebarController()
        controller.select(.worktrees)
        let chrome = MainSidebar(defaults: try #require(UserDefaults(suiteName: UUID().uuidString)))
        let backend = BackendClient()
        backend.markBackendConnectedFromSessionStream()
        let endpoint = try BackendEndpoint(#require(URL(string: "http://127.0.0.1:1")))
        let acceptancePath = "/sessions/logical:c3c2/integration-acceptance"
        let transport = BackendTransport(endpoint: endpoint, data: { request in
            let url = try #require(request.url)
            #expect(request.httpMethod == "GET")
            #expect(url.path == acceptancePath)
            let (status, json) = recorder.response(for: url.path, method: request.httpMethod)
            let response = try #require(HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil))
            return (Data(json.utf8), response)
        }, bytes: { _ in throw URLError(.unsupportedURL) })
        let view = HStack(spacing: 0) {
            MainSidebarSlot(controller: controller).frame(width: 312).background(WorkbenchStyle.sidebarColor)
            Divider()
            WorktreeManagementView(directory: DesktopProjectDirectory(), client: client, sidebar: chrome, backendClient: backend) {
                ClientWorkerSessionHierarchyAPI(transport: transport, surface: .local)
            }
            .environmentObject(TabSidebarState(tab: .worktrees))
            .environment(\.mainSidebarController, SidebarReference(controller))
        }
        let host = NSHostingView(rootView: view)
        host.sizingOptions = []
        let window = NSWindow(contentRect: NSRect(x: -3000, y: -3000, width: 1480, height: 900),
                              styleMask: [.borderless, .resizable], backing: .buffered, defer: false)
        window.contentView = host
        defer { window.orderOut(nil); window.contentView = nil }
        for appearance in [NSAppearance.Name.aqua, .darkAqua] {
            window.appearance = NSAppearance(named: appearance)
            let deadline = ContinuousClock.now.advanced(by: .seconds(5))
            while recorder.count(path: acceptancePath) == 0 && ContinuousClock.now < deadline {
                host.layoutSubtreeIfNeeded()
                try await Task.sleep(for: .milliseconds(40))
            }
            try #require(recorder.count(path: acceptancePath) > 0)
            try await Task.sleep(for: .milliseconds(300))
            host.layoutSubtreeIfNeeded()
            #expect(controller.slot.subviews.count == 1)
            #expect(controller.slot.bounds.width > 280)
            #expect(client.selectedWorktree?.changedFiles.count == 12)
            #expect(client.selectedWorktree?.hierarchy?.integratedChildCount == 1)
            #expect(window.defaultButtonCell == nil)
            let dark = appearance == .darkAqua
            let bitmap = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: bitmap)
            try capture(host, name: dark ? "three-columns-dark" : "three-columns-light", bitmap: bitmap)
            // The unselected branch titles and the disclosures after the approval block
            // must both be visible. Sample away from section separators and badges.
            #expect(hasReadableText(bitmap, dark: dark, x: 400..<525, y: 360..<535))
            #expect(hasReadableText(bitmap, dark: dark, x: 744..<846, y: 780..<884))
            #expect(hasReadableText(bitmap, dark: dark, x: 1200..<1440, y: 360..<412))
        }
    }

    @MainActor
    private func hasReadableText(_ bitmap: NSBitmapImageRep, dark: Bool, x: Range<Int>, y: Range<Int>) -> Bool {
        let scale = max(1, bitmap.pixelsWide / 1480)
        var count = 0
        for row in y {
            for column in x {
                guard let value = bitmap.colorAt(x: column * scale, y: row * scale)?.usingColorSpace(.sRGB)?.greenComponent else { continue }
                if (dark ? value > 0.65 : value < 0.35) { count += 1 }
                if count > 15 { return true }
            }
        }
        return false
    }

    private static func sessionTree(_ id: String, title: String, behind: Int, parent: Bool = false) throws -> String {
        let json = worktree("wt:" + id, branch: "task/" + id, headOid: "ec375677", dirty: parent)
        var tree = try #require(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
        tree["path"] = "/tmp/corptie/worktrees/" + id
        tree["behindMain"] = behind
        tree["synchronizedWithMain"] = false
        tree["associations"] = [["logicalSessionId": "logical:" + id, "sessionId": "session:" + id,
                                 "title": title, "active": true] as [String: Any]]
        if parent {
            let actions = ["createChild", "mergeChildren", "syncChildren", "mergeToParent", "syncFromParent", "syncFromMain", "promoteToMain"]
            tree["changedFiles"] = (1...12).map { "file-\($0).swift" }
            tree["hierarchy"] = [
                "version": 1, "role": "parent", "workerSessionId": "task:c3c2", "rootWorkerSessionId": "task:c3c2",
                "rootLogicalSessionId": "logical:c3c2", "hierarchyRevision": 1, "bindingRevision": 1,
                "comparison": ["kind": "main", "worktreeId": "wt:main", "branchName": "main",
                               "ahead": 0, "behind": behind] as [String: Any],
                "childCount": 1, "integratedChildCount": 1,
                "actions": Dictionary(uniqueKeysWithValues: actions.map { ($0, ["available": true]) })
            ] as [String: Any]
        }
        return String(decoding: try JSONSerialization.data(withJSONObject: tree), as: UTF8.self)
    }

    @MainActor
    private func capture(_ host: NSView, name: String, bitmap existing: NSBitmapImageRep? = nil) throws {
        guard let directory = ProcessInfo.processInfo.environment["CORPTIE_UI_EVIDENCE_DIR"] else { return }
        let url = URL(fileURLWithPath: directory, isDirectory: true)
        try #require(!url.path.hasPrefix(FileManager.default.currentDirectoryPath + "/"))
        let bitmap = try #require(existing ?? host.bitmapImageRepForCachingDisplay(in: host.bounds))
        if existing == nil { host.cacheDisplay(in: host.bounds, to: bitmap) }
        let png = try #require(bitmap.representation(using: .png, properties: [:]))
        try png.write(to: url.appendingPathComponent(name + ".png"))
    }

    @MainActor
    private func makeClient(
        recorder: RequestRecorder,
        cacheLifetime: TimeInterval = 60,
        automaticRefreshInterval: TimeInterval = 60,
        now: @escaping () -> Date = Date.init
    ) -> WorktreeManagementClient {
        let host = "fixture-" + UUID().uuidString.lowercased() + ".invalid"
        WorktreeLoadingURLProtocol.register(recorder, host: host)
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [WorktreeLoadingURLProtocol.self]
        return WorktreeManagementClient(
            baseURL: URL(string: "http://" + host)!,
            session: URLSession(configuration: configuration),
            cacheLifetime: cacheLifetime,
            automaticRefreshInterval: automaticRefreshInterval,
            now: now
        )
    }

    @MainActor
    private func waitForPushInspection(
        _ client: WorktreeManagementClient,
        worktreeId: String
    ) async {
        let deadline = ContinuousClock.now.advanced(by: .seconds(3))
        while ContinuousClock.now < deadline {
            if client.detail?.inventory.worktrees.first(where: {
                $0.worktreeId == worktreeId
            })?.gitHubPush != nil { return }
            try? await Task.sleep(for: .milliseconds(10))
        }
        Issue.record("GitHub push inspection did not finish for \(worktreeId)")
    }

    private static func detail(
        repositoryId: String,
        worktrees: [String],
        mainHeadOid: String? = "abc123"
    ) -> String {
        let suffix = repositoryId.split(separator: ":").last ?? "repo"
        let encodedMainHeadOid = mainHeadOid.map { "\"\($0)\"" } ?? "null"
        return """
        {"repository":\(repository(repositoryId, count: worktrees.count)),"inventory":{"repositoryId":"\(repositoryId)","inventoryVersion":"inventory-\(suffix)","mainWorktreeId":"\(worktrees.first.flatMap { worktreeId(from: $0) } ?? "missing")","mainPath":"/tmp/\(suffix)","mainBranch":"main","mainHeadOid":\(encodedMainHeadOid),"pendingWorktreeCount":0,"worktrees":[\(worktrees.joined(separator: ","))]},"latestJob":null}
        """
    }

    fileprivate static func repository(_ id: String, count: Int = 1) -> String {
        let suffix = id.split(separator: ":").last ?? "repo"
        return "{\"id\":\"\(id)\",\"path\":\"/tmp/\(suffix)\",\"name\":\"\(suffix)\",\"discoveredAt\":\"2026-08-20T00:00:00Z\",\"lastValidatedAt\":\"2026-08-20T00:00:00Z\",\"mainPath\":\"/tmp/\(suffix)\",\"availability\":\"available\",\"worktreeCount\":\(count),\"worktreeEntries\":[{\"worktreeId\":\"wt:new\",\"branchName\":\"feature/new\",\"path\":\"/tmp/feature\"}]}"
    }

    private static func worktree(
        _ id: String,
        branch: String,
        isMain: Bool = false,
        headOid: String? = "abc123",
        dirty: Bool = false
    ) -> String {
        let encodedHeadOid = headOid.map { "\"\($0)\"" } ?? "null"
        let changedFiles = dirty ? "[\"file.txt\"]" : "[]"
        return "{\"worktreeId\":\"\(id)\",\"path\":\"/tmp/\(id)\",\"isMain\":\(isMain),\"availability\":\"available\",\"headOid\":\(encodedHeadOid),\"branchName\":\"\(branch)\",\"isDetached\":false,\"isLocked\":false,\"lockReason\":null,\"state\":\"\(isMain ? "main" : "synced")\",\"dirty\":\(dirty),\"statusSummary\":\"\(dirty ? " M file.txt" : "")\",\"diffStat\":\"\",\"changedFiles\":\(changedFiles),\"operationState\":null,\"conflictFiles\":[],\"mergedIntoMain\":true,\"synchronizedWithMain\":true,\"aheadOfMain\":0,\"behindMain\":0,\"pendingIntegration\":false,\"associations\":[]}"
    }

    private static func worktreeId(from json: String) -> String? {
        guard let data = json.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        return object["worktreeId"] as? String
    }
}

private final class RequestRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private let repositoryIds: [String]
    private var details: [String: String]
    private var counts: [String: Int] = [:]
    private let includesBranches: Bool
    private let branchInventory: String?
    private var cleaned = false
    private var responseDelay: TimeInterval

    init(
        repositoryIds: [String] = ["repository:one"],
        details: [String: String],
        responseDelay: TimeInterval = 0,
        includesBranches: Bool = false,
        branchInventory: String? = nil
    ) {
        self.repositoryIds = repositoryIds
        self.details = details
        self.includesBranches = includesBranches
        self.branchInventory = branchInventory
        self.responseDelay = responseDelay
    }

    func response(for path: String, method: String?) -> (Int, String) {
        let delay = lock.withLock { responseDelay }
        if delay > 0 { Thread.sleep(forTimeInterval: delay) }
        return lock.withLock {
            counts[path, default: 0] += 1
            if path.hasSuffix("/integration-acceptance"), method == "GET" {
                return (200, #"{"state":"pending","canPromote":false,"manualAcceptance":true,"parentSessionId":"session:c3c2","reason":"INTEGRATION_ACCEPTANCE_REQUIRED"}"#)
            }
            if path == "/worktree-management/repositories" {
                let repositories = repositoryIds.map { id in
                    if let detail = details[id],
                       let body = try? JSONSerialization.jsonObject(with: Data(detail.utf8)) as? [String: Any],
                       let repo = body["repository"], let data = try? JSONSerialization.data(withJSONObject: repo) {
                        return String(decoding: data, as: UTF8.self)
                    }
                    return WorktreeManagementLoadingTests.repository(id)
                }.joined(separator: ",")
                return (200, "{\"repositories\":[\(repositories)]}")
            }
            if includesBranches && path.hasSuffix("/branches") {
                if let branchInventory, method == "GET" { return (200, branchInventory) }
                if method == "POST" {
                    cleaned = true
                    return (200, #"{"deleted":["done"],"retainedSettings":[]}"#)
                }
                let candidate = cleaned ? "" : #"{"name":"done","headOid":"456","status":"no_upstream","upstreamGone":false,"pendingIntegration":false,"canDeleteMerged":true,"mainComparison":{"target":"main","targetHeadOid":"123","ahead":0,"behind":2}},"#
                return (200, """
                {"branches":[{"name":"main","headOid":"123","worktreePath":"/tmp/wt:main","status":"no_upstream","pendingIntegration":false,"upstreamGone":false},\(candidate){"name":"feature/offline","headOid":"456","upstream":"origin/feature/offline","remote":"origin","status":"behind","ahead":0,"behind":2,"pendingIntegration":true,"upstreamGone":false}],"remotes":["origin"],"remoteBranches":["origin/feature/offline"]}
                """)
            }
            if path.hasSuffix("/development-service") {
                return (500, "{\"error\":\"service status unavailable\"}")
            }
            if path.hasSuffix("/github-push-status") {
                let components = path.split(separator: "/").map(String.init)
                let repositoryId = components.count >= 6 ? components[2] : "repository:one"
                let worktreeId = components.count >= 6 ? components[4] : "missing"
                return (200, """
                {"repositoryId":"\(repositoryId)","worktreeId":"\(worktreeId)","gitHubPush":{"available":true,"pending":true,"dirty":false,"unpushedCommitCount":1,"branch":"feature","destinationUrl":"https://github.com/example/repository","error":null}}
                """)
            }
            if path.hasSuffix("/actions/commit-prepare") {
                return (200, """
                {"result":{"repositoryRoot":"/tmp/repository","protectedPaths":[],"localSymlinkPaths":[],"suggestedIgnorePatterns":[],"warningEnabled":true,"requiresDecision":false}}
                """)
            }
            if path.hasSuffix("/actions/commit-message") {
                return (200, "{\"result\":{\"commitMessage\":\"Generated only on request\"}}")
            }
            let id = String(path.split(separator: "/").last ?? "")
            guard let detail = details[id] else {
                return (500, "{\"error\":\"simulated detail failure\"}")
            }
            return (200, detail)
        }
    }

    var requestCount: Int { lock.withLock { counts.values.reduce(0, +) } }

    func count(path: String) -> Int { lock.withLock { counts[path, default: 0] } }
    func setDetail(_ detail: String, for id: String) { lock.withLock { details[id] = detail } }
    func setResponseDelay(_ delay: TimeInterval) { lock.withLock { responseDelay = delay } }

    static func pushPath(_ worktreeId: String) -> String {
        "/worktree-management/repositories/repository:one/worktrees/\(worktreeId)/github-push-status"
    }
}

private final class WorktreeLoadingURLProtocol: URLProtocol, @unchecked Sendable {
    private static let registryLock = NSLock()
    nonisolated(unsafe) private static var recorders: [String: RequestRecorder] = [:]

    static func register(_ recorder: RequestRecorder, host: String) {
        registryLock.withLock { recorders[host] = recorder }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let url = request.url,
              let recorder = Self.registryLock.withLock({ Self.recorders[url.host ?? ""] }) else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        let (status, body) = recorder.response(for: url.path, method: request.httpMethod)
        let response = HTTPURLResponse(
            url: url,
            statusCode: status,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
