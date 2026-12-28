import AppKit
import SwiftUI
import CorptieConversation

/// Hide only the disclosure geometry, retaining AppKit's collapse capability.
/// Returning false from shouldShowOutlineCellForItem also disables collapse
/// paths in AppKit; Project headers supply their own folder toggle instead.
final class ConsoleNativeOutlineView: NSOutlineView {
    var showsDisclosure: (Any) -> Bool = { _ in true }

    // Coalesce SwiftUI presentations, never the underlying session updates.
    // Keep the coordinator and its row callbacks on the same revision until
    // the window finishes resizing. Observe only while a refresh is pending.
    private var pendingRefresh: (() -> Void)?
    #if DEBUG || CORPTIE_RESIZE_PROFILE
    var immediateResizeUpdates = false
    #endif

    func refresh(_ apply: @escaping () -> Void) {
        #if DEBUG || CORPTIE_RESIZE_PROFILE
        if immediateResizeUpdates { apply(); return }
        #endif
        guard let window = window as? MainWindow, window.inLiveResize else {
            discardPendingRefresh()
            apply()
            return
        }
        if pendingRefresh == nil {
            NotificationCenter.default.addObserver(self, selector: #selector(finishRefresh(_:)),
                name: NSWindow.didEndLiveResizeNotification, object: window)
        }
        pendingRefresh = apply
    }

    private func discardPendingRefresh() {
        guard pendingRefresh != nil else { return }
        pendingRefresh = nil
        NotificationCenter.default.removeObserver(self, name: NSWindow.didEndLiveResizeNotification, object: nil)
    }

    @objc private func finishRefresh(_ notification: Notification) {
        let apply = pendingRefresh
        discardPendingRefresh()
        apply?()
    }

    override func viewWillMove(toWindow newWindow: NSWindow?) {
        if newWindow !== window, pendingRefresh != nil {
            NotificationCenter.default.removeObserver(self, name: NSWindow.didEndLiveResizeNotification, object: nil)
        }
        super.viewWillMove(toWindow: newWindow)
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window != nil, let apply = pendingRefresh {
            discardPendingRefresh()
            refresh(apply)
        }
    }

    #if DEBUG || CORPTIE_RESIZE_PROFILE
    private(set) var mountedRows = 0
    private(set) var removedRows = 0
    override func didAddSubview(_ subview: NSView) {
        super.didAddSubview(subview)
        if subview is NSTableRowView { mountedRows += 1 }
    }
    override func willRemoveSubview(_ subview: NSView) {
        if subview is NSTableRowView { removedRows += 1 }
        super.willRemoveSubview(subview)
    }
    #endif
    override func frameOfCell(atColumn column: Int, row: Int) -> NSRect {
        var frame = super.frameOfCell(atColumn: column, row: row)
        guard column == 0, row >= 0, row < numberOfRows else { return frame }
        if level(forRow: row) == 0, let item = item(atRow: row),
           delegate?.outlineView?(self, isGroupItem: item) == true { return frame }
        // Project icons and cards share a gutter at every outline depth.
        let leading = rect(ofColumn: column).minX + ConsoleSessionItemLayout.compactLeadingInset
        frame.size.width = frame.maxX - leading
        frame.origin.x = leading
        return frame
    }

    override func frameOfOutlineCell(atRow row: Int) -> NSRect {
        if row >= 0, row < numberOfRows, let item = item(atRow: row), !showsDisclosure(item) { return .zero }
        return super.frameOfOutlineCell(atRow: row)
    }
}

private final class ConsoleTrailingDisclosureRow: NSTableRowView {
    override func didAddSubview(_ subview: NSView) {
        super.didAddSubview(subview)
        if subview.identifier == NSOutlineView.disclosureButtonIdentifier {
            subview.isHidden = true
        }
    }
}

/// Plain SwiftUI buttons otherwise consume an inactive window's first click
/// just activating the window. Keep row reuse and first-click navigation alike.
private final class ConsoleOutlineHostingView: NSHostingView<AnyView> {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

/// AppKit owns row reuse, disclosure geometry and animation. SwiftUI supplies
/// the existing row controls; no animated height or presentation state is kept.
struct ConsoleNativeOutlineGroup<Row: Identifiable> where Row.ID == String {
    let id: String
    let header: AnyView
    var rows: [Row] = []
    var isExpanded = false
    var isSection = false
    // Only headings get source-list section spacing. A leaf such as an empty
    // BOT can opt out, and a heading with rows can opt in.
    var usesSectionStyle: Bool?
    var allowsCollapse = true
    var showsDisclosureIndicator = true
    var showsRowDisclosureIndicator = true
    var rowTrailingDisclosureIndicator: ((Row) -> Bool)? = nil
    var expansionChanged: (Bool) -> Void = { _ in }
    var structureRevision: Int = 0
    var dataRevision: Int = 0
    var chatPreviewExpanded: Bool? = nil
    var rowHeight: (Row) -> CGFloat = { _ in 30 }
    var headerHeight: CGFloat = 30
    var childRows: (Row) -> [Row] = { _ in [] }
    var rowIsExpanded: (Row) -> Bool = { _ in false }
    var rowExpansionChanged: (Row, Bool) -> Void = { _, _ in }
    var rowIsExpandable: (Row) -> Bool = { _ in false }
    var projectOrderDrop: ((String, Bool) -> Bool)? = nil
}

struct ConsoleOutlinePresentationStamp: Equatable {
    let entityRevision: UInt64
    let sessionRevision: UInt64
    let archiveRevision: UInt64
    let projectionCount: Int
    let projectionKey: ConsoleOutlineProjectionKey?
    let selectedSessionID: String?
    let selectedWorkerSessionID: String?
    let selectedProjectID: String?
    let online: Bool
    let language: String
    let search: String
    var fullyExpandedProjectIDs: Set<String> = []
    var expandedWorkerSessionIDs: Set<String> = []
    var showingArchive = false
    var sidebarActive = true
    var assistantCollapsed = false
    var createdBotID: String?
    var collapsedChatGroups: Set<String> = []
    var fullChatGroups: Set<String> = []
    var flatLayout = false
    var narrowProjectHeaders = false
    var childPresentationRevision: UInt64 = 0
    var sidebarVersion: UInt64 = 0
    var processingProjectIDs: Set<String> = []
    var expandedProjects: Set<String> = []
    var deviceSelection: Set<String>? = nil
}

struct ConsoleNativeOutline<Row: Identifiable, Content: View>: View, Equatable where Row.ID == String {
    // Bail out before constructing headers, cells and their closures on geometry-only updates.
    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.presentation != nil && lhs.presentation == rhs.presentation
    }

    let groups: () -> [ConsoleNativeOutlineGroup<Row>]
    @ViewBuilder let rowContent: (Row) -> Content
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var colorScheme
    let presentation: ConsoleOutlinePresentationStamp?

    init(groups: @escaping () -> [ConsoleNativeOutlineGroup<Row>],
         presentation: ConsoleOutlinePresentationStamp? = nil, @ViewBuilder rowContent: @escaping (Row) -> Content) {
        self.groups = groups; self.presentation = presentation; self.rowContent = rowContent
    }

    var body: some View {
        ConsoleNativeOutlineBridge(groups: groups(), reduceMotion: reduceMotion, rowContent: rowContent,
            presentation: presentation, darkAppearance: colorScheme == .dark)
    }
}

private struct ConsoleNativeOutlineBridge<Row: Identifiable, Content: View>: NSViewRepresentable where Row.ID == String {
    let groups: [ConsoleNativeOutlineGroup<Row>]
    let reduceMotion: Bool
    let rowContent: (Row) -> Content
    let presentation: ConsoleOutlinePresentationStamp?
    let darkAppearance: Bool

    @MainActor final class Node: NSObject {
        let id: String
        var group: ConsoleNativeOutlineGroup<Row>?
        var row: Row?
        var children: [Node] = []
        weak var owner: Node?
        weak var parentRow: Node?
        var loadedRevision: Int?
        init(id: String) { self.id = id }
    }

    @MainActor final class Coordinator: NSObject, NSOutlineViewDataSource, NSOutlineViewDelegate {
        var parent: ConsoleNativeOutlineBridge
        var roots: [Node] = []
        var applyingExpansion = false
        private var revealedBotID: String?
        private var lastPresentation: ConsoleOutlinePresentationStamp?
        private var lastShape: [GroupShape] = []
        private var lastDarkAppearance: Bool?
        private struct GroupShape: Equatable {
            let id: String
            let expanded: Bool
            let structure: Int
            let data: Int
            let collapsible: Bool
        }

        init(_ parent: ConsoleNativeOutlineBridge) { self.parent = parent }

        func update(_ outline: NSOutlineView, initial: Bool = false) {
            let shape = parent.groups.map { GroupShape(id: $0.id, expanded: $0.isExpanded,
                structure: $0.structureRevision, data: $0.dataRevision, collapsible: $0.allowsCollapse) }
            if !initial, let stamp = parent.presentation, stamp == lastPresentation,
               shape == lastShape, lastDarkAppearance == parent.darkAppearance { return }
            let old = lastPresentation
            let current = parent.presentation
            let scrolling = (outline.enclosingScrollView as? ProjectOutlineScrollView)?.liveScrolling == true
            let animated = !initial && !parent.reduceMotion && !scrolling && !ConsoleNativeSplitView.isResizing(outline)
            let filtering = animated && (current?.deviceSelection != old?.deviceSelection ||
                current?.search.isEmpty != old?.search.isEmpty)
            let formerIDs = filtering ? visibleIDs(in: outline) : []
            func multipleChanges(_ lhs: Set<String>?, _ rhs: Set<String>?) -> Bool {
                guard let lhs, let rhs, lhs != rhs else { return false }
                return abs(lhs.count - rhs.count) != 1 || !lhs.isSubset(of: rhs) && !rhs.isSubset(of: lhs)
            }
            let animateDisclosure = animated && !filtering && current?.search == old?.search
                && !multipleChanges(current?.collapsedChatGroups, old?.collapsedChatGroups)
                && !multipleChanges(current?.expandedProjects, old?.expandedProjects)
                && !multipleChanges(current?.expandedWorkerSessionIDs, old?.expandedWorkerSessionIDs)
            let historyChanges = (parent.presentation?.fullyExpandedProjectIDs ?? [])
                .symmetricDifference(lastPresentation?.fullyExpandedProjectIDs ?? [])
            let chatChanges = (parent.presentation?.fullChatGroups ?? [])
                .symmetricDifference(lastPresentation?.fullChatGroups ?? [])
            lastPresentation = parent.presentation; lastShape = shape; lastDarkAppearance = parent.darkAppearance
            let oldRoots = Dictionary(uniqueKeysWithValues: roots.map { ($0.id, $0) })
            let oldStructure = historyChanges.isEmpty ? [:] : oldRoots.compactMapValues { $0.group?.structureRevision }
            let rootIDsChanged = roots.map(\.id) != parent.groups.map(\.id)
            var changedChildren: [Node] = []
            var resizedHeaders = IndexSet()
            var previousChildren: [String: [String]] = [:]
            roots = parent.groups.map { group in
                let node = oldRoots[group.id] ?? Node(id: group.id)
                previousChildren[node.id] = node.children.map(\.id)
                let oldChildren = Dictionary(uniqueKeysWithValues: node.children.map { ($0.id, $0) })
                let children = group.rows.map { row in
                    let child = oldChildren[row.id] ?? Node(id: row.id)
                    child.row = row
                    child.owner = node
                    return child
                }
                if node.children.map(\.id) != children.map(\.id) || node.group?.structureRevision != group.structureRevision { changedChildren.append(node) }
                if !rootIDsChanged, node.group?.headerHeight != group.headerHeight {
                    let index = outline.row(forItem: node)
                    if index >= 0 { resizedHeaders.insert(index) }
                }
                node.group = group
                node.children = children
                return node
            }
            applyingExpansion = true
            defer { applyingExpansion = false }
            if rootIDsChanged {
                outline.reloadData()
            } else {
                if !resizedHeaders.isEmpty {
                    NSAnimationContext.runAnimationGroup { context in
                        context.duration = 0
                        outline.noteHeightOfRows(withIndexesChanged: resizedHeaders)
                    }
                }
                for node in changedChildren where outline.isItemExpanded(node) {
                    let before = previousChildren[node.id] ?? []
                    let after = node.children.map(\.id)
                    // Reveal rows incrementally when the user opens a short history.
                    // Other hierarchy updates may change descendants of retained rows.
                    let revealingHistory = historyChanges.contains(node.id)
                        && abs(after.count - before.count) <= 20
                        && node.group?.structureRevision == oldStructure[node.id]
                    guard node.group?.chatPreviewExpanded != nil || revealingHistory else {
                        outline.reloadItem(node, reloadChildren: true)
                        continue
                    }
                    let oldIDs = Set(before), newIDs = Set(after)
                    if before.filter({ newIDs.contains($0) }) == after.filter({ oldIDs.contains($0) }) {
                        let animate = animateDisclosure && historyChanges.count + chatChanges.count == 1
                            && (revealingHistory || chatChanges.contains(node.id))
                            && max(before.count, after.count) <= 20
                        NSAnimationContext.runAnimationGroup { context in
                            context.duration = animate ? SidebarMotion.disclosure : 0
                            if animate { context.timingFunction = SidebarMotion.settle }
                            outline.beginUpdates()
                            outline.removeItems(at: IndexSet(before.indices.filter { !newIDs.contains(before[$0]) }),
                                inParent: node, withAnimation: animate ? .effectFade : [])
                            outline.insertItems(at: IndexSet(after.indices.filter { !oldIDs.contains(after[$0]) }),
                                inParent: node, withAnimation: animate ? .effectFade : [])
                            outline.endUpdates()
                        }
                    } else {
                        outline.reloadItem(node, reloadChildren: true)
                    }
                }
            }
            func reconcile(_ node: Node) {
                let group = node.group ?? node.owner?.group
                guard let group, !group.isSection else { return }
                let expanded = node.row.map(group.rowIsExpanded) ?? group.isExpanded
                if outline.isItemExpanded(node) != expanded {
                    // Limit disclosure animation to small branches to keep large lists responsive.
                    if expanded { synchronizeChildren(node) }
                    let animateGroup = animateDisclosure && !rootIDsChanged && node.children.count <= 20
                    NSAnimationContext.runAnimationGroup { context in
                        context.duration = animateGroup ? SidebarMotion.disclosure : 0
                        if animateGroup { context.timingFunction = SidebarMotion.settle }
                        let target = animateGroup ? outline.animator() : outline
                        if expanded { target.expandItem(node) } else { target.collapseItem(node) }
                    }
                }
                if expanded {
                    synchronizeChildren(node, updating: outline)
                    for child in node.children where !child.children.isEmpty || child.row.map(group.rowIsExpandable) == true {
                        reconcile(child)
                    }
                }
            }
            for node in roots { reconcile(node) }
            if let id = parent.presentation?.createdBotID, id != revealedBotID,
               let node = roots.first(where: { $0.id == id }) {
                let row = outline.row(forItem: node)
                if row >= 0 {
                    revealedBotID = id
                    outline.scrollRowToVisible(row)
                }
            }
            // Refresh only mounted cells. Updating status never reloads the tree
            // or constructs views for offscreen rows.
            let visible = outline.rows(in: outline.visibleRect)
            guard visible.location != NSNotFound else { return }
            for index in visible.location..<min(outline.numberOfRows, NSMaxRange(visible)) {
                guard let node = outline.item(atRow: index) as? Node,
                      let host = outline.view(atColumn: 0, row: index, makeIfNecessary: filtering) as? NSHostingView<AnyView> else { continue }
                host.rootView = content(for: node, animated: animateDisclosure && !rootIDsChanged)
                if filtering, !formerIDs.contains(node.id), let layer = host.layer {
                    let motion = CABasicAnimation(keyPath: "opacity")
                    motion.fromValue = 0
                    motion.toValue = 1
                    motion.duration = SidebarMotion.filter
                    motion.timingFunction = CAMediaTimingFunction(name: .easeOut)
                    layer.add(motion, forKey: "sidebar.filter")
                }
            }
        }

        // Animate only live rows in the viewport. The outline owns the final
        // geometry and hit testing, even during rapid device changes.
        private func visibleIDs(in outline: NSOutlineView) -> Set<String> {
            let visible = outline.rows(in: outline.visibleRect)
            guard visible.location != NSNotFound else { return [] }
            return Set((visible.location..<min(outline.numberOfRows, NSMaxRange(visible))).compactMap {
                (outline.item(atRow: $0) as? Node)?.id
            })
        }

        func content(for node: Node, animated: Bool = false) -> AnyView {
            let animates = animated && node.children.count <= 20
            if let group = node.group {
                return AnyView(group.header.environment(\.animatesOutlineDisclosure, animates).id(node.id).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading))
            }
            if let row = node.row {
                let disclosure: AnyView?
                if let group = node.owner?.group, group.rowTrailingDisclosureIndicator?(row) == true {
                    disclosure = AnyView(ConsoleRowDisclosureButton(isExpanded: group.rowIsExpanded(row)) {
                        group.rowExpansionChanged(row, !group.rowIsExpanded(row))
                    })
                } else {
                    disclosure = nil
                }
                var ancestor = node
                var position = ConsoleCardPosition()
                while let parentRow = ancestor.parentRow, position.depth < 4 {
                    if parentRow.children.last !== ancestor {
                        position.continuingBranches |= 1 << position.depth
                    }
                    position.depth += 1
                    ancestor = parentRow
                }
                return AnyView(parent.rowContent(row)
                    .environment(\.animatesOutlineDisclosure, animates)
                    .environment(\.consoleCardPosition, position)
                    .environment(\.consoleTrailingDisclosure, disclosure)
                    .id(node.id).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading))
            }
            return AnyView(EmptyView())
        }

        private func synchronizeChildren(_ node: Node, updating outline: NSOutlineView? = nil) {
            guard let row = node.row, let owner = node.owner, let group = owner.group else { return }
            guard node.loadedRevision != group.dataRevision else { return }
            node.loadedRevision = group.dataRevision
            // An expanded task can gain or lose placeholders without a change to
            // the session index. Refresh only this branch, never for status alone.
            let rows = group.childRows(row)
            if node.children.elementsEqual(rows, by: { $0.id == $1.id }) {
                for (child, row) in zip(node.children, rows) { child.row = row }
                return
            }
            let previous = Dictionary(uniqueKeysWithValues: node.children.map { ($0.id, $0) })
            node.children = rows.map { row in
                let child = previous[row.id] ?? Node(id: row.id)
                child.row = row
                child.owner = owner
                child.parentRow = node
                return child
            }
            outline?.reloadItem(node, reloadChildren: true)
        }

        func outlineView(_ outlineView: NSOutlineView, numberOfChildrenOfItem item: Any?) -> Int {
            guard let node = item as? Node else { return roots.count }
            synchronizeChildren(node)
            return node.children.count
        }

        func outlineView(_ outlineView: NSOutlineView, child index: Int, ofItem item: Any?) -> Any {
            (item as? Node)?.children[index] ?? roots[index]
        }

        func outlineView(_ outlineView: NSOutlineView, isItemExpandable item: Any) -> Bool {
            guard let node = item as? Node else { return false }
            if let group = node.group { return !group.isSection }
            guard let row = node.row, let group = node.owner?.group else { return false }
            return group.rowIsExpandable(row)
        }

        func outlineView(_ outlineView: NSOutlineView, isGroupItem item: Any) -> Bool {
            guard let group = (item as? Node)?.group else { return false }
            return group.usesSectionStyle ?? group.isSection
        }

        func outlineView(_ outlineView: NSOutlineView, heightOfRowByItem item: Any) -> CGFloat {
            guard let node = item as? Node else { return 30 }
            if let group = node.group { return group.headerHeight }
            guard let row = node.row, let group = node.owner?.group else { return 30 }
            // Only reduce rows actually nested in this projection. A search result
            // without its parent still uses the normal top-level session layout.
            if node.parentRow != nil { return ConsoleSessionItemLayout.childHeight }
            return group.rowHeight(row)
        }

        func outlineView(_ outlineView: NSOutlineView, shouldSelectItem item: Any) -> Bool { false }

        private func projectDrop(_ outline: NSOutlineView, info: NSDraggingInfo, item: Any?, childIndex: Int)
            -> (sourceID: String, target: Node, after: Bool, insertion: Int)? {
            let type = NSPasteboard.PasteboardType(ConsoleProjectOrderDragItem.typeIdentifier)
            guard info.draggingPasteboard.pasteboardItems?.count == 1,
                  let data = info.draggingPasteboard.data(forType: type),
                  let sourceID = String(data: data, encoding: .utf8),
                  let sourceIndex = roots.firstIndex(where: { $0.id == sourceID && $0.group?.projectOrderDrop != nil })
            else { return nil }
            let target: Node
            let after: Bool
            if let node = item as? Node {
                target = node.group == nil ? (node.owner ?? node) : node
                let row = outline.row(forItem: target)
                guard row >= 0 else { return nil }
                let point = outline.convert(info.draggingLocation, from: nil)
                after = point.y >= outline.rect(ofRow: row).midY
            } else if childIndex >= 0, childIndex < roots.count {
                target = roots[childIndex]
                after = false
            } else if childIndex == roots.count, let last = roots.last {
                target = last
                after = true
            } else { return nil }
            guard target.group?.projectOrderDrop != nil,
                  let targetIndex = roots.firstIndex(where: { $0 === target }) else { return nil }
            let insertion = targetIndex + (after ? 1 : 0)
            guard insertion != sourceIndex, insertion != sourceIndex + 1 else { return nil }
            return (sourceID, target, after, insertion)
        }

        func outlineView(_ outlineView: NSOutlineView, validateDrop info: NSDraggingInfo,
                         proposedItem item: Any?, proposedChildIndex index: Int) -> NSDragOperation {
            guard let drop = projectDrop(outlineView, info: info, item: item, childIndex: index) else { return [] }
            // The native list owns the insertion indicator and destination;
            // the hosted title only supplies the existing Transferable preview.
            outlineView.setDropItem(nil, dropChildIndex: drop.insertion)
            return info.draggingSourceOperationMask.contains(.move) ? .move
                : (info.draggingSourceOperationMask.contains(.copy) ? .copy : [])
        }

        func outlineView(_ outlineView: NSOutlineView, acceptDrop info: NSDraggingInfo,
                         item: Any?, childIndex index: Int) -> Bool {
            guard let drop = projectDrop(outlineView, info: info, item: item, childIndex: index) else { return false }
            return drop.target.group?.projectOrderDrop?(drop.sourceID, drop.after) ?? false
        }

        func outlineView(_ outlineView: NSOutlineView, shouldCollapseItem item: Any) -> Bool {
            (item as? Node)?.group?.allowsCollapse ?? true
        }

        func outlineView(_ outlineView: NSOutlineView, rowViewForItem item: Any) -> NSTableRowView? {
            guard let node = item as? Node, node.row != nil,
                  (outlineView as? ConsoleNativeOutlineView)?.showsDisclosure(item) == false else { return nil }
            let id = NSUserInterfaceItemIdentifier("trailing-disclosure-row")
            let row = outlineView.makeView(withIdentifier: id, owner: self) as? ConsoleTrailingDisclosureRow ?? ConsoleTrailingDisclosureRow()
            row.identifier = id
            return row
        }

        func outlineView(_ outlineView: NSOutlineView, viewFor tableColumn: NSTableColumn?, item: Any) -> NSView? {
            guard let node = item as? Node else { return nil }
            let identifier = NSUserInterfaceItemIdentifier(node.group == nil ? "row" : "header")
            let content = content(for: node)
            if let host = outlineView.makeView(withIdentifier: identifier, owner: nil) as? ConsoleOutlineHostingView {
                host.layer?.removeAnimation(forKey: "sidebar.filter")
                host.rootView = content
                return host
            }
            let host = ConsoleOutlineHostingView(rootView: content)
            host.identifier = identifier
            host.sizingOptions = []
            // The outline owns the cell rectangle, including the top inset.
            // Row content has no dependency on the window's safe area.
            host.safeAreaRegions = []
            return host
        }

        func outlineViewItemDidExpand(_ notification: Notification) { expansionChanged(notification, expanded: true) }
        func outlineViewItemDidCollapse(_ notification: Notification) { expansionChanged(notification, expanded: false) }

        private func expansionChanged(_ notification: Notification, expanded: Bool) {
            guard !applyingExpansion,
                  let node = notification.userInfo?["NSObject"] as? Node else { return }
            if let row = node.row { node.owner?.group?.rowExpansionChanged(row, expanded) }
            else { node.group?.expansionChanged(expanded) }
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeNSView(context: Context) -> NSScrollView {
        let outline = ConsoleNativeOutlineView()
        outline.showsDisclosure = { item in
            guard let node = item as? Node else { return true }
            if let row = node.row, node.owner?.group?.rowTrailingDisclosureIndicator?(row) == true { return false }
            return node.group?.showsDisclosureIndicator ?? node.owner?.group?.showsRowDisclosureIndicator ?? true
        }
        let column = NSTableColumn(identifier: .init("content"))
        column.resizingMask = .autoresizingMask
        outline.autoresizingMask = [.width]
        outline.addTableColumn(column)
        outline.outlineTableColumn = column
        outline.headerView = nil
        outline.style = .sourceList
        outline.rowHeight = 30
        outline.intercellSpacing = .zero
        outline.columnAutoresizingStyle = .lastColumnOnlyAutoresizingStyle
        outline.selectionHighlightStyle = .none
        outline.floatsGroupRows = false
        outline.backgroundColor = .clear
        outline.dataSource = context.coordinator
        outline.delegate = context.coordinator
        outline.registerForDraggedTypes([NSPasteboard.PasteboardType(ConsoleProjectOrderDragItem.typeIdentifier)])
        let scroll = ProjectOutlineScrollView()
        scroll.documentView = outline
        ProjectNavigationScrollStyle.configure(scroll)
        let inset = context.environment.sidebarScrollInset
        if inset > 0 {
            scroll.automaticallyAdjustsContentInsets = false
            scroll.contentInsets = NSEdgeInsets(top: 0, left: 0, bottom: inset, right: 0)
        }
        context.coordinator.update(outline, initial: true)
        return scroll
    }

    func updateNSView(_ nsView: NSScrollView, context: Context) {
        guard let outline = nsView.documentView as? ConsoleNativeOutlineView else { return }
        outline.refresh { [weak outline, weak coordinator = context.coordinator] in
            guard let outline, let coordinator else { return }
            coordinator.parent = self
            coordinator.update(outline)
        }
    }
}

private extension EnvironmentValues {
    @Entry var animatesOutlineDisclosure: Bool = true
}

struct ConsoleDisclosureChevron: View {
    @Environment(\.animatesOutlineDisclosure) private var animates
    let isExpanded: Bool
    var pointsDown = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Image(systemName: pointsDown ? "chevron.down" : "chevron.right")
            .font(.system(size: 10, weight: .regular))
            .foregroundStyle(Color(nsColor: WorkbenchStyle.sidebarControlTint))
            .rotationEffect(.degrees(isExpanded ? (pointsDown ? 180 : 90) : 0))
            .animation(reduceMotion || !animates ? nil : .easeOut(duration: SidebarMotion.disclosure), value: isExpanded)
            .accessibilityHidden(true)
    }
}

/// One disclosure control for task children and session children.
struct ConsoleRowDisclosureButton: View {
    @Environment(\.consoleChildProgress) private var progress
    let isExpanded: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 3) {
                if !isExpanded, progress?.blocked == true {
                    Image(systemName: "exclamationmark.triangle").font(.caption).foregroundStyle(.orange)
                }
                progress
                ConsoleDisclosureChevron(isExpanded: isExpanded)
            }
            .frame(minWidth: 24, minHeight: 24)
            .contentShape(Rectangle())
        }
        .buttonStyle(.corptieInline)
        .accessibilityLabel(L10n(isExpanded ? "收起" : "展开"))
        .accessibilityValue(Text(progress?.accessibilitySummary ?? ""))
    }
}
