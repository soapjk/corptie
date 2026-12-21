import AppKit
import SwiftUI
import XCTest
@testable import CorptieMac

@MainActor
final class ConsoleProjectOrderDropTests: XCTestCase {
    private struct Entry: Identifiable { let id: String }
    private struct Surface: View {
        @ObservedObject var store: ConsoleOutlineProjectionStore
        let remote: [Project]
        var body: some View {
            ConsoleNativeOutline(groups: {
                let projects = store.orderedProjects(including: remote)
                let ids = projects.map(\.id)
                return [ConsoleNativeOutlineGroup<Entry>(id: "assistant", header: AnyView(Text("Chat"))),
                 ConsoleNativeOutlineGroup<Entry>(id: "heading", header: AnyView(Text("Projects")), isSection: true)]
                + projects.map { project in
                    ConsoleNativeOutlineGroup(id: project.id, header: AnyView(Text(project.name)),
                        rows: [Entry(id: "task:\(project.id)")], isExpanded: true,
                        projectOrderDrop: { source, after in
                            store.moveProject(source, relativeTo: project.id, after: after, visibleIDs: ids)
                        })
                }
            }) { entry in Text(entry.id) }
        }
    }

    func testNativeDropCommitsProjectOrderAndRestoresItWithoutRebuildingTasks() async throws {
        _ = NSApplication.shared
        let suite = "ConsoleProjectOrderDropTests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = ConsoleOutlineProjectionStore(defaults: defaults)
        let remoteID = "workspace:\(UUID()):\(UUID()):a"
        let projects = ["a", "b", remoteID].map {
            Project(id: $0, workspaceId: "workspace:test", name: $0, description: "", status: "active",
                profile: "", tags: [], contributorRoleIds: [], createdAt: "", updatedAt: "")
        }
        let remote = [projects[2]]
        await store.prepare(key: .init(entityRevision: 1, sessionRevision: 0, search: "", sort: .standard),
            tasks: [], projects: Array(projects.prefix(2)), sessions: [])
        let count = store.computationCount
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 300, height: 500),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        let host = NSHostingView(rootView: Surface(store: store, remote: remote))
        window.contentView = host
        defer { window.contentView = nil }
        host.layoutSubtreeIfNeeded()
        let outline = try XCTUnwrap(findOutline(host))
        XCTAssertTrue(outline.registeredDraggedTypes.contains(.init(ConsoleProjectOrderDragItem.typeIdentifier)))
        let dataSource = try XCTUnwrap(outline.dataSource)
        let first = try XCTUnwrap(outline.item(atRow: 2))
        let last = try XCTUnwrap(outline.item(atRow: 6))
        let info = DragInfo(window: window, sourceID: remoteID)
        info.draggingLocation = outline.convert(NSPoint(x: 50, y: outline.rect(ofRow: 2).minY + 2), to: nil)
        XCTAssertEqual(dataSource.outlineView?(outline, validateDrop: info,
            proposedItem: first, proposedChildIndex: -1), .move)
        XCTAssertEqual(store.orderedProjects(including: remote).map(\.id), ["a", "b", remoteID], "Hover must not commit or persist")
        XCTAssertEqual(dataSource.outlineView?(outline, acceptDrop: info, item: nil, childIndex: 2), true)
        XCTAssertEqual(store.orderedProjects(including: remote).map(\.id), [remoteID, "a", "b"])
        host.layoutSubtreeIfNeeded()
        // Let SwiftUI submit the published root order to the native outline.
        try await Task.sleep(for: .milliseconds(30))
        host.layoutSubtreeIfNeeded()
        XCTAssertTrue((outline.item(atRow: 2) as AnyObject?) === (last as AnyObject),
            "The native visible root order must change, not only the store")
        XCTAssertTrue(outline.isItemExpanded(first), "Existing Project disclosure state survives the move")
        XCTAssertEqual(store.computationCount, count)

        // Root insertion after the final expanded Project is a valid downward move.
        XCTAssertEqual(dataSource.outlineView?(outline, validateDrop: info, proposedItem: nil, proposedChildIndex: 5), .move)
        XCTAssertEqual(dataSource.outlineView?(outline, acceptDrop: info, item: nil, childIndex: 5), true)
        XCTAssertEqual(store.orderedProjects(including: remote).map(\.id), ["a", "b", remoteID])
        let restored = ConsoleOutlineProjectionStore(defaults: defaults)
        await restored.prepare(key: .init(entityRevision: 2, sessionRevision: 0, search: "", sort: .updated),
            tasks: [], projects: projects.prefix(2).reversed(), sessions: [])
        XCTAssertEqual(restored.orderedProjects(including: remote).map(\.id), ["a", "b", remoteID])

        for invalid in [DragInfo(window: window, sourceID: "unknown"), DragInfo(window: window, sourceID: "task:a")] {
            XCTAssertEqual(dataSource.outlineView?(outline, validateDrop: invalid, proposedItem: nil, proposedChildIndex: 2), [])
            XCTAssertEqual(dataSource.outlineView?(outline, acceptDrop: invalid, item: nil, childIndex: 2), false)
        }
        XCTAssertEqual(dataSource.outlineView?(outline, validateDrop: info,
            proposedItem: outline.item(atRow: 0), proposedChildIndex: -1), [])

        // Transferable sources may advertise copy rather than native move.
        info.draggingSourceOperationMask = .copy
        XCTAssertEqual(dataSource.outlineView?(outline, validateDrop: info,
            proposedItem: nil, proposedChildIndex: 2), .copy)
        info.draggingPasteboard.clearContents()
        info.draggingPasteboard.setString(remoteID, forType: .string)
        XCTAssertEqual(dataSource.outlineView?(outline, validateDrop: info,
            proposedItem: nil, proposedChildIndex: 2), [])
        let items = ["a", remoteID].map { id in
            let item = NSPasteboardItem()
            item.setData(Data(id.utf8), forType: .init(ConsoleProjectOrderDragItem.typeIdentifier))
            return item
        }
        info.draggingPasteboard.clearContents()
        info.draggingPasteboard.writeObjects(items)
        XCTAssertEqual(dataSource.outlineView?(outline, acceptDrop: info, item: nil, childIndex: 2), false)
    }

    func testMixedOrderPreservesHiddenSlotsAcrossReconnectAndRestart() async throws {
        let suite = "ConsoleProjectOrderDropTests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        func project(_ id: String) -> Project {
            Project(id: id, workspaceId: "workspace:test", name: id, description: "", status: "active",
                profile: "", tags: [], contributorRoleIds: [], createdAt: "", updatedAt: "")
        }
        let local = [project("a"), project("b")]
        let x = "workspace:\(UUID()):\(UUID()):a"
        let y = "workspace:\(UUID()):\(UUID()):a"
        let remote = [project(x), project(y)]
        let key = ConsoleOutlineProjectionKey(entityRevision: 1, sessionRevision: 0, search: "", sort: .standard)
        let store = ConsoleOutlineProjectionStore(defaults: defaults)
        await store.prepare(key: key, tasks: [], projects: local, sessions: [])
        XCTAssertTrue(store.moveProject("b", relativeTo: "a", after: false))
        let mixed = store.orderedProjects(including: remote).map(\.id)
        XCTAssertEqual(mixed, ["b", "a", x, y])
        XCTAssertTrue(store.moveProject("a", relativeTo: x, after: true, visibleIDs: mixed))
        let filtered = store.orderedProjects(including: remote, includesLocal: false).map(\.id)
        XCTAssertEqual(filtered, [x, y])
        XCTAssertTrue(store.moveProject(y, relativeTo: x, after: false, visibleIDs: filtered))
        XCTAssertEqual(store.orderedProjects(including: remote).map(\.id), ["b", y, "a", x])
        XCTAssertTrue(store.moveProject("a", relativeTo: "b", after: false))
        let restored = ConsoleOutlineProjectionStore(defaults: defaults)
        await restored.prepare(key: key, tasks: [], projects: local, sessions: [])
        XCTAssertEqual(restored.orderedProjects(including: remote + [project("new")]).map(\.id),
                       ["a", y, "b", x, "new"])
    }

    private func findOutline(_ view: NSView) -> NSOutlineView? {
        if let outline = view as? NSOutlineView { return outline }
        return view.subviews.lazy.compactMap(findOutline).first
    }

    @MainActor private final class DragInfo: NSObject, NSDraggingInfo {
        let draggingDestinationWindow: NSWindow?
        let draggingPasteboard = NSPasteboard.withUniqueName()
        var draggingSourceOperationMask: NSDragOperation = [.move, .copy]
        var draggingLocation = NSPoint.zero
        var draggedImageLocation: NSPoint { .zero }
        nonisolated var draggedImage: NSImage? { nil }
        var draggingSource: Any? { draggingDestinationWindow }
        var draggingSequenceNumber: Int { 1 }
        var draggingFormation: NSDraggingFormation = .none
        var animatesToDestination = false
        var numberOfValidItemsForDrop = 1
        var springLoadingHighlight: NSSpringLoadingHighlight { .none }
        init(window: NSWindow, sourceID: String) {
            draggingDestinationWindow = window
            super.init()
            draggingPasteboard.setData(Data(sourceID.utf8), forType: .init(ConsoleProjectOrderDragItem.typeIdentifier))
        }
        func slideDraggedImage(to screenPoint: NSPoint) {}
        func enumerateDraggingItems(options enumOpts: NSDraggingItemEnumerationOptions, for view: NSView?,
            classes classArray: [AnyClass], searchOptions: [NSPasteboard.ReadingOptionKey: Any],
            using block: (NSDraggingItem, Int, UnsafeMutablePointer<ObjCBool>) -> Void) {}
        func resetSpringLoading() {}
    }
}
