import AppKit
import SwiftUI
import CorptieClientCore
import CorptieConversation
import Foundation
import XCTest
@testable import CorptieMac

@MainActor
final class WorktreePresentationTests: XCTestCase {
    func testLocalBranchFilterSeparatesCommittedWorkFromLocalFileChanges() throws {
        let raw = #"{"name":"feature","headOid":"123456789","status":"no_upstream","pendingIntegration":true,"upstreamGone":false,"mainComparison":{"target":"main","targetHeadOid":"base","ahead":2,"behind":5}}"#
        var branch = try JSONDecoder().decode(ManagedLocalBranch.self, from: Data(raw.utf8))
        XCTAssertTrue(WorktreeStatusFilter.attention.includes(branch))
        XCTAssertTrue(WorktreeStatusFilter.all.includes(branch))
        XCTAssertFalse(WorktreeStatusFilter.changed.includes(branch))
        XCTAssertFalse(WorktreeStatusFilter.unavailable.includes(branch))
        let chinese = ImageRenderer(content: WorktreeBranchStatus(branch)
            .environment(\.locale, Locale(identifier: "zh-Hans"))).cgImage
        let english = ImageRenderer(content: WorktreeBranchStatus(branch)
            .environment(\.locale, Locale(identifier: "en"))).cgImage
        XCTAssertLessThan(try XCTUnwrap(chinese).width, try XCTUnwrap(english).width)
        branch.worktreeId = "checked-out"
        XCTAssertFalse(WorktreeStatusFilter.all.includes(branch))
    }

    func testBranchReviewFitsShortAndLongListsInBothAppearances() throws {
        func containsScrollView(_ view: NSView) -> Bool {
            view is NSScrollView || view.subviews.contains { containsScrollView($0) }
        }
        for count in [0, 1, 100] {
            let branches = try (0..<count).map { index in
                let name = "feature/" + String(repeating: "long-", count: 20) + String(index)
                let raw = #"{"name":"\#(name)","headOid":"123456789","status":"no_upstream","pendingIntegration":false,"upstreamGone":false,"mainComparison":{"target":"main","targetHeadOid":"base","ahead":0,"behind":5},"canDeleteMerged":true}"#
                return try JSONDecoder().decode(ManagedLocalBranch.self, from: Data(raw.utf8))
            }
            let review = WorktreeBranchReview(repositoryID: "repo", repositoryName: "Test", branches: branches)
            let height = WorktreeCleanupConfirmationLayout.preferredHeight(for: count)
            for scheme in [ColorScheme.light, .dark] {
                let view = WorktreeBranchReviewView(review: review, canDelete: true) { _ in XCTFail("Unexpected deletion") }
                    .frame(width: 640, height: height).environment(\.colorScheme, scheme)
                let hosting = NSHostingView(rootView: view)
                hosting.frame = CGRect(x: 0, y: 0, width: 640, height: height)
                hosting.layoutSubtreeIfNeeded()
                XCTAssertEqual(hosting.fittingSize.height, height, accuracy: 1)
                if count > 1 { XCTAssertTrue(containsScrollView(hosting)) }
            }
        }
    }

    func testStaleRegistrationUsesServerCapabilityAndSeparateCleanupScope() throws {
        let json = #"{"worktreeId":"stale","path":"/isolated/missing","isMain":false,"availability":"missing","isDetached":true,"isLocked":false,"isPrunable":true,"state":"unavailable","changedFiles":[],"conflictFiles":[],"pendingIntegration":true,"associations":[],"cleanupAction":{"kind":"remove_stale_registration","available":true}}"#
        let tree = try JSONDecoder().decode(ManagedWorktree.self, from: Data(json.utf8))
        XCTAssertTrue(tree.isStaleRegistration)
        XCTAssertNil(ManagedWorktreeDeletionPolicy.blocker(for: tree))
        XCTAssertTrue(ManagedWorktreeDeletionPolicy.eligibleWorktrees(from: [tree]).isEmpty)
        let blockedJSON = json.replacingOccurrences(of: "\"available\":true", with:
            "\"available\":false,\"blocker\":{\"code\":\"WORKTREE_IN_USE\",\"reason\":\"Bound Session\"}")
            .replacingOccurrences(of: "\"associations\":[]", with:
                "\"associations\":[],\"deletionBlocker\":{\"code\":\"WORKTREE_IN_USE\",\"reason\":\"Bound Session\"}")
        let blocked = try JSONDecoder().decode(ManagedWorktree.self, from: Data(blockedJSON.utf8))
        XCTAssertEqual(ManagedWorktreeDeletionPolicy.blocker(for: blocked)?.code, "WORKTREE_IN_USE")
    }

    func testColumnBackgroundCoversCornersAndEmptyHeight() async throws {
        _ = NSApplication.shared
        let host = NSHostingView(rootView: Text("Fixture")
            .modifier(WorktreePanel(sidebar: true))
            .background(Color(red: 1, green: 0, blue: 1)))
        host.frame = NSRect(x: 0, y: 0, width: 240, height: 600)
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.close(); window.contentView = nil }
        try await Task.sleep(for: .milliseconds(60))
        host.layoutSubtreeIfNeeded()
        let bitmap = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: bitmap)
        for point in [(0, 0), (bitmap.pixelsWide - 1, 0), (0, bitmap.pixelsHigh - 1), (bitmap.pixelsWide - 1, bitmap.pixelsHigh - 1)] {
            let color = try XCTUnwrap(bitmap.colorAt(x: point.0, y: point.1)?.usingColorSpace(.deviceRGB))
            // The former rounded clip exposed the magenta parent in these corners.
            XCTAssertGreaterThan(color.greenComponent, 0.03)
            XCTAssertGreaterThan(color.alphaComponent, 0.99)
        }
    }

    func testLayoutHysteresisDoesNotFlapOrPersistBusinessSelection() {
        XCTAssertEqual(WorktreeLayoutMode.threeColumns.resized(to: 969), .twoColumns)
        XCTAssertEqual(WorktreeLayoutMode.twoColumns.resized(to: 980), .twoColumns)
        XCTAssertEqual(WorktreeLayoutMode.twoColumns.resized(to: 994), .threeColumns)
        XCTAssertEqual(WorktreeLayoutMode.twoColumns.resized(to: 739), .compact)
        XCTAssertEqual(WorktreeLayoutMode.compact.resized(to: 750), .compact)
        XCTAssertEqual(WorktreeLayoutMode.compact.resized(to: 764), .twoColumns)
        XCTAssertEqual(WorktreeLayoutMode.compact.resized(to: 1200), .threeColumns)
        XCTAssertEqual(WorktreeLayoutMode.threeColumns.resized(to: .nan), .threeColumns)
    }

    func testPaneSizesKeepBothNavigationAndDetailsReachable() {
        XCTAssertEqual(WorktreeLayoutMode.twoColumns.resized(to: 740), .compact)
        XCTAssertEqual(WorktreeLayoutMode.twoColumns.resized(to: 741), .twoColumns)
        XCTAssertEqual(WorktreeLayoutMode.listWidth(preferred: 390, available: 741), 320)
        XCTAssertEqual(WorktreeLayoutMode.listWidth(preferred: 620, available: 960), 520)
        XCTAssertEqual(WorktreeLayoutMode.listWidth(preferred: 10, available: 1140), 320)
        XCTAssertEqual(WorktreeLayoutMode.listHeight(available: 480, collapsed: false), 258)
        XCTAssertEqual(WorktreeLayoutMode.listHeight(available: 480, collapsed: true), 425)
        XCTAssertEqual(WorktreeLayoutMode.listHeight(available: 1200, collapsed: false), 390)
    }

    func testRepositoryIconUsesWorkspaceIdentityAndNeverReadsPairedDevicePaths() throws {
        let raw = #"{"id":"r","workspaceId":"w","path":"/repo/.git","name":"same","discoveredAt":"","lastValidatedAt":"","availability":"available","worktreeCount":3}"#
        let repo = try JSONDecoder().decode(ManagedRepository.self, from: Data(raw.utf8))
        let project = Project(id: "p", workspaceId: "w", name: "renamed", description: "", avatarPath: "/icon",
                              status: "active", profile: "general", tags: [], createdAt: "", updatedAt: "")
        let other = Project(id: "q", workspaceId: "another", name: "same", description: "", avatarPath: "/other",
                            status: "active", profile: "general", tags: [], createdAt: "", updatedAt: "")
        let workspace = WorkspaceResource(workspaceId: "w", kind: "git", ownership: "user", rootPath: "/repo",
                                          canonicalRootPath: "/repo", status: "active")
        let icons = WorktreeProjectIcons(projects: [other, project], workspaces: [workspace])
        XCTAssertEqual(icons.source(for: repo, local: true), ConsoleProjectIconSource(avatar: "/icon", root: "/repo"))
        XCTAssertEqual(icons.source(for: repo, local: false), ConsoleProjectIconSource(avatar: nil, root: nil))
        XCTAssertEqual(icons.source(for: nil, local: true), ConsoleProjectIconSource(avatar: nil, root: nil))
    }

    func testWorktreeActionHeightIncludesSharedStyleInsets() {
        for height in [CGFloat(38), 40, 44] {
            let action = Button {} label: {
                WorktreeActionLabel(title: "同步", symbol: "arrow.down", height: height)
            }
            .buttonStyle(.corptieAction)
            .frame(width: 144)
            let size = NSHostingView(rootView: action).fittingSize
            XCTAssertEqual(size.width, 144, accuracy: 1)
            XCTAssertEqual(size.height, height, accuracy: 1)
        }
    }

    func testUnknownDirtyIsNeitherCleanNorZeroChanges() throws {
        let unknown = try tree("unknown", dirty: nil)
        let dirty = try tree("dirty", dirty: true)
        let clean = try tree("clean", dirty: false)
        XCTAssertNotEqual(WorktreePresentationPolicy.changeSummary(unknown), WorktreePresentationPolicy.changeSummary(clean))
        XCTAssertNotEqual(WorktreePresentationPolicy.changeSummary(dirty), WorktreePresentationPolicy.changeSummary(clean))
        XCTAssertEqual(WorktreePresentationPolicy.localState(unknown).symbol, "questionmark.circle")
        XCTAssertTrue(WorktreeStatusFilter.attention.includes(unknown))
        XCTAssertFalse(WorktreeStatusFilter.changed.includes(unknown))
    }

    func testFilteringAndBatchSelectionUseMatchingItemsNotWholeInventory() throws {
        let trees = [try tree("Feature One"), try tree("Feature Two"), try tree("Other"), try tree("Feature Blocked", operation: "rebase")]
        let projection = WorktreeListProjection(trees: trees, query: " feature    one ")
        XCTAssertEqual(projection.matches, ["Feature One"])
        XCTAssertEqual(projection.eligibleMatches, ["Feature One"])
        let features = WorktreeListProjection(trees: trees, query: "FEATURE")
        XCTAssertEqual(features.matches.count, 3)
        XCTAssertEqual(features.eligibleMatches.count, 2)
        XCTAssertNil(WorktreePresentationPolicy.batchBlocker(trees[0]))
        XCTAssertNotNil(WorktreePresentationPolicy.batchBlocker(trees[3]))
    }

    func testConflictOutranksDirtyAndHasSpecificBatchBlocker() throws {
        let conflict = try tree("conflicted", dirty: true, conflicts: ["file.swift"])
        XCTAssertEqual(WorktreePresentationPolicy.localState(conflict).symbol, "exclamationmark.triangle")
        XCTAssertNotNil(WorktreePresentationPolicy.batchBlocker(conflict))
        XCTAssertTrue(WorktreeStatusFilter.attention.includes(conflict))
    }

    func testUnavailableInventoryStaysIdentifiableAndDoesNotClaimClean() throws {
        let missing = try tree("missing", dirty: false, availability: "missing")
        XCTAssertEqual(WorktreePresentationPolicy.localState(missing).symbol, "exclamationmark.triangle")
        XCTAssertTrue(WorktreeStatusFilter.unavailable.includes(missing))
        XCTAssertNotNil(WorktreePresentationPolicy.batchBlocker(missing))
        XCTAssertTrue(WorktreeListProjection(trees: [missing]).visible(expanded: [], repositoryID: "r").isEmpty)
        XCTAssertEqual(WorktreeListProjection(trees: [missing], filter: .unavailable).visible(expanded: [], repositoryID: "r").map(\.worktreeId), ["missing"])
    }

    func testProjectAndExternalWorktreesUseSeparateBatchSelectionsAndTargets() throws {
        let binding = try JSONDecoder().decode(ClientWorktreeProjectBinding.self,
            from: Data(#"{"projectId":"p","worktreeId":"main","branchName":"main","revision":1,"status":"ready"}"#.utf8))
        var main = try tree("main")
        main.isProjectMaintenance = true
        main.projectGitBinding = binding
        var one = try tree("task-one"), two = try tree("task-two")
        one.projectGitBinding = binding
        two.projectGitBinding = binding
        let external = try tree("external"), peer = try tree("peer")
        let trees = [main, external, one, peer, two]
        let projection = WorktreeListProjection(trees: trees)
        XCTAssertEqual(projection.batchMatches(selected: [], mainID: "main"), ["task-one", "task-two"])
        XCTAssertEqual(projection.batchMatches(selected: ["peer"], mainID: "main"), ["external", "peer"])
        XCTAssertNotNil(projection.batchBlocker(external, selected: ["task-one"]))
        XCTAssertNil(projection.batchBlocker(external, selected: ["peer"]))
        let noPeer = WorktreeListProjection(trees: [main, one, external])
        XCTAssertNotNil(noPeer.batchBlocker(external, selected: []))
        XCTAssertEqual(noPeer.eligibleMatches, ["task-one"])
        XCTAssertEqual(WorktreeBatchSelectionPolicy.reconcile(["task-one", "external", "task-two"], trees: trees),
                       ["task-one", "task-two"])
        func targets(_ ids: [String], converging: Bool = false) -> [String] {
            WorktreeBatchSelectionPolicy.targets(for: ids, trees: trees, converging: converging).map(\.worktreeId)
        }
        XCTAssertEqual(targets(["task-one", "task-two"]), ["main"])
        XCTAssertEqual(targets(["task-one", "task-two"], converging: true), ["task-one", "task-two"])
        XCTAssertEqual(targets(["external"]), ["peer"])
        XCTAssertTrue(targets(["task-one", "external"]).isEmpty)
        XCTAssertTrue(targets(["task-one", "gone"]).isEmpty)
    }

    func testFilteringChildRetainsAncestorsWithoutSelectingContextRows() throws {
        let parent = try tree("parent", merged: true)
        var child = try tree("needle", dirty: true, merged: true)
        let actions = ["createChild", "mergeChildren", "syncChildren", "mergeToParent", "syncFromParent", "syncFromMain", "promoteToMain"]
        let hierarchy: [String: Any] = [
            "version": 1, "role": "child", "workerSessionId": "task:child", "rootWorkerSessionId": "task:parent",
            "parentWorkerSessionId": "task:parent", "parentWorktreeId": "parent", "hierarchyRevision": 1,
            "bindingRevision": 1, "comparison": ["kind": "parent", "worktreeId": "parent"],
            "childCount": 0, "actions": Dictionary(uniqueKeysWithValues: actions.map { ($0, ["available": false]) })
        ]
        child.hierarchy = try JSONDecoder().decode(WorktreeHierarchy.self, from: JSONSerialization.data(withJSONObject: hierarchy))
        let collapsed = WorktreeListProjection(trees: [parent, child])
        XCTAssertNil(collapsed.firstMergedID)
        XCTAssertEqual(collapsed.visible(expanded: [], repositoryID: "r").map(\.id), ["parent"])
        XCTAssertEqual(collapsed.visible(expanded: ["parent"], repositoryID: "r").map(\.id), ["parent", "needle"])
        XCTAssertNil(WorktreeListProjection(trees: [parent, child], query: "parent").firstMergedID)
        let projection = WorktreeListProjection(trees: [parent, child], query: "needle")
        XCTAssertEqual(projection.visible(expanded: [], repositoryID: "r").map(\.worktreeId), ["parent", "needle"])
        XCTAssertEqual(projection.matches, ["needle"])
        XCTAssertFalse(projection.eligibleMatches.contains("parent"))
        XCTAssertTrue(projection.eligibleMatches.isEmpty) // hierarchy uses its dedicated actions
    }

    func testMergedGroupRequiresKnownCleanStateAndLeavesMaintenanceFirst() throws {
        let merged = try tree("already-merged", merged: true)
        let dirty = try tree("changed", dirty: true, merged: true, files: ["A.swift"])
        let unknown = try tree("unknown", dirty: nil, merged: true)
        let conflict = try tree("conflict", conflicts: ["B.swift"], merged: true)
        let busy = try tree("busy", operation: "merge", merged: true)
        let pending = try tree("pending", merged: true, pending: true)
        var main = try tree("maintenance", merged: true)
        main.isProjectMaintenance = true
        let trees = [merged, dirty, unknown, main, conflict, busy, pending]
        let projection = WorktreeListProjection(trees: trees)
        XCTAssertEqual(projection.visible(expanded: [], repositoryID: "r").map(\.id),
                       ["maintenance", "changed", "unknown", "conflict", "busy", "pending", "already-merged"])
        XCTAssertEqual(projection.firstMergedID, merged.id)
        XCTAssertNil(WorktreeListProjection(trees: trees, filter: .changed).firstMergedID)
        XCTAssertEqual(WorktreePresentationPolicy.changeSummary(dirty), L10nFormat("%d uncommitted files", 1))
        XCTAssertNotEqual(WorktreePresentationPolicy.changeSummary(try tree("no-files", dirty: true)),
                          L10nFormat("%d uncommitted files", 0))
    }

    func testSessionTitleFallbackAndSessionSearch() throws {
        let name = "双端工作台与账号界面改版"
        let treeWithSession = try tree("task/c3c2", titles: ["  \(name) "])
        XCTAssertEqual(WorktreePresentationPolicy.sessionTitle(treeWithSession), name)
        XCTAssertNil(WorktreePresentationPolicy.sessionTitle(try tree("none")))
        XCTAssertNil(WorktreePresentationPolicy.sessionTitle(try tree("blank", titles: [" \n"])))
        let multiple = try tree("many", titles: [name, "Second session"])
        XCTAssertNil(WorktreePresentationPolicy.sessionTitle(multiple))
        let inventory = [treeWithSession, multiple]
        XCTAssertEqual(WorktreeListProjection(trees: inventory, query: "c3C2 账号").matches, ["task/c3c2"])
        XCTAssertEqual(WorktreeListProjection(trees: inventory, query: "second").matches, ["many"])
    }

    func testSummaryAndRepositoryRowRemainCompactAndWrapActionsWhenNarrow() throws {
        let repo = ManagedRepository(id: "r", path: "/repo", name: String(repeating: "long-name", count: 16),
                                     discoveredAt: "", lastValidatedAt: "", mainPath: nil,
                                     availability: "available", worktreeCount: 200)
        let dirty = try tree("task/c3c2", dirty: true, merged: true,
                             files: (0..<12).map { "file-\($0).swift" }, titles: ["测试会话"])
        for scheme in [ColorScheme.light, .dark] {
            let row = WorktreeRepositoryRow(repository: repo, selected: true)
                .frame(width: 288).environment(\.colorScheme, scheme)
            let rowSize = NSHostingView(rootView: row).fittingSize
            XCTAssertEqual(rowSize.width, 288, accuracy: 1)
            XCTAssertEqual(rowSize.height, 40, accuracy: 1)
            let summary = WorktreeChangeSummary(tree: dirty, mainBranch: "main") {
                HStack {
                    Button("View changes") { XCTFail("Unexpected review") }
                    Button("Commit changes") { XCTFail("Unexpected commit") }
                }.frame(width: 220)
            }.environment(\.colorScheme, scheme)
            let wide = NSHostingView(rootView: summary.frame(width: 712)).fittingSize
            let narrow = NSHostingView(rootView: summary.frame(width: 304)).fittingSize
            XCTAssertEqual(wide.height, 72, accuracy: 1)
            XCTAssertGreaterThan(narrow.height, wide.height)
            XCTAssertEqual(narrow.width, 304, accuracy: 1)
        }
    }

    func testProjectionPerformanceForTwoHundredTrees() throws {
        let trees = try (0..<200).map { try tree("feature-\($0)", dirty: $0.isMultiple(of: 2)) }
        measure {
            for _ in 0..<20 {
                let projection = WorktreeListProjection(trees: trees, query: "feature", filter: .changed)
                XCTAssertEqual(projection.visible(expanded: [], repositoryID: "r").count, 100)
            }
        }
    }

    func testBatchRefreshDropsOnlyUnavailableAndKeepsHiddenSelections() throws {
        let selected = ["visible", "hidden", "removed", "blocked"]
        let trees = [try tree("visible"), try tree("hidden"), try tree("blocked", operation: "rebase")]
        let reconciled = WorktreeBatchSelectionPolicy.reconcile(selected, trees: trees)
        XCTAssertEqual(reconciled, ["visible", "hidden"])
        XCTAssertEqual(WorktreeBatchSelectionPolicy.adding(["visible", "new"], to: reconciled), ["visible", "hidden", "new"])
    }

    func testDestructiveConfirmationDoesNotBindReturnToDelete() async throws {
        _ = NSApplication.shared
        var executed = 0
        let review = WorktreeDeletionReview(repositoryID: "fixture:repo", repositoryName: "Synthetic repository", tree: try tree("fixture"))
        let host = NSHostingView(rootView: WorktreeDeletionConfirmation(review: review, onConfirm: { executed += 1 }))
        let window = NSWindow(contentRect: NSRect(x: -3000, y: -3000, width: 640, height: 340), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.close(); window.contentView = nil }
        try await Task.sleep(for: .milliseconds(60))
        window.layoutIfNeeded()
        XCTAssertNil(window.defaultButtonCell)
        let enter = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber, context: nil, characters: "\r", charactersIgnoringModifiers: "\r", isARepeat: false, keyCode: 36))
        _ = window.performKeyEquivalent(with: enter)
        XCTAssertEqual(executed, 0)
    }

    private func tree(_ id: String, dirty: Bool? = false, availability: String = "available",
                      operation: String? = nil, conflicts: [String] = [], merged: Bool = false,
                      pending: Bool = false, files: [String] = [], titles: [String] = []) throws -> ManagedWorktree {
        let associations: [[String: Any]] = titles.enumerated().map { index, title in
            ["logicalSessionId": "logical:\(index)", "sessionId": "s:\(index)", "title": title, "active": true]
        }
        let object: [String: Any] = [
            "worktreeId": id, "path": "/synthetic/\(id)", "isMain": false,
            "availability": availability, "headOid": "synthetic-head", "branchName": id,
            "isDetached": false, "isLocked": false, "state": "ready",
            "dirty": dirty.map { $0 as Any } ?? NSNull(), "changedFiles": files, "mergedIntoMain": merged,
            "operationState": operation.map { $0 as Any } ?? NSNull(), "conflictFiles": conflicts,
            "pendingIntegration": pending, "associations": associations
        ]
        return try JSONDecoder().decode(ManagedWorktree.self, from: JSONSerialization.data(withJSONObject: object))
    }
}
