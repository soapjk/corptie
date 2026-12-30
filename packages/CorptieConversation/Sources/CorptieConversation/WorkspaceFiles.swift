import SwiftUI
import CorptieClientCore

private struct WorkspaceFolder {
    let path: String
    var entries: [ClientWorkspaceDirectory.Entry] = []
    var cursor: String?
    var anchor: String?
}

/// A sheet scoped to one task. Keep only the ancestor pages for back navigation.
public struct WorkspaceFiles: View {
    private struct Selection: Identifiable {
        let id: String
        let binding: String
    }

    private let connected: Bool
    private let route: @MainActor () async throws -> (transport: BackendTransport, owner: String)
    @Environment(\.conversationStrings) private var strings
    @Environment(\.dismiss) private var dismiss
    @State private var folder = WorkspaceFolder(path: "")
    @State private var parents: [WorkspaceFolder] = []
    @State private var binding: String?
    @State private var selected: Selection?
    @State private var loading = false
    @State private var error: String?
    @State private var request = UUID()
    @State private var append = false

    public init(connected: Bool = true,
                route: @escaping @MainActor () async throws -> (transport: BackendTransport, owner: String)) {
        self.connected = connected
        self.route = route
    }

    public var body: some View {
        VStack(spacing: 0) {
            HStack {
                Button { back() } label: { Image(systemName: "chevron.left") }
                    .buttonStyle(.corptieInline).disabled(parents.isEmpty || loading)
                    .accessibilityLabel(strings("上一级")).help(strings("上一级"))
                Text(folder.path.isEmpty ? strings("工作区文件") : folder.path)
                    .font(.headline).lineLimit(1).truncationMode(.head)
                Spacer()
                Button { reload() } label: { Image(systemName: "arrow.clockwise") }
                    .buttonStyle(.corptieInline).disabled(!connected || loading)
                    .accessibilityLabel(strings("刷新")).help(strings("刷新"))
                Button { dismiss() } label: { Image(systemName: "xmark") }
                    .buttonStyle(.corptieInline).keyboardShortcut(.cancelAction).accessibilityLabel(strings("关闭"))
            }.padding()
            Divider()
            if !connected {
                ContentUnavailableView(strings("设备连接异常"), systemImage: "wifi.slash")
            } else if let error {
                ContentUnavailableView(error, systemImage: "exclamationmark.triangle")
            } else if loading && folder.entries.isEmpty {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if folder.entries.isEmpty {
                ContentUnavailableView(strings("此目录没有可查看的文件"), systemImage: "folder")
            } else {
                ScrollViewReader { reader in
                    List {
                        ForEach(folder.entries) { item in
                            Button { open(item) } label: {
                                HStack {
                                    Image(systemName: item.directory ? "folder" : "doc").frame(width: 22)
                                    Text(verbatim: item.name).lineLimit(1).truncationMode(.middle)
                                    Spacer()
                                    if item.directory { Image(systemName: "chevron.right").foregroundStyle(.secondary) }
                                }.contentShape(Rectangle())
                            }.buttonStyle(.corptieInline).disabled(loading).id(item.name)
                        }
                        if folder.cursor != nil {
                            Button(strings("加载更多")) { append = true; request = UUID() }
                                .buttonStyle(.corptieAction).disabled(loading)
                        }
                    }.listStyle(.plain)
                    .id(folder.path)
                    .onChange(of: folder.path) { _, _ in
                        if let anchor = folder.anchor { reader.scrollTo(anchor, anchor: .center) }
                    }
                }
            }
        }
        #if os(macOS)
        .frame(minWidth: 420, idealWidth: 600, minHeight: 400, idealHeight: 580)
        #endif
        .task(id: connected ? request : nil) {
            guard connected else { selected = nil; return }
            await load()
        }
        .sheet(item: $selected) { selection in
            SessionFilePreview {
                let source = try await route()
                return try await ClientSessionAPI(transport: source.transport).workspaceFile(
                    sessionId: source.owner, path: selection.id, binding: selection.binding)
            }
        }
    }

    private func reload() {
        append = false
        request = UUID()
    }

    private func open(_ entry: ClientWorkspaceDirectory.Entry) {
        guard let binding, !loading else { return }
        let path = folder.path.isEmpty ? entry.name : folder.path + "/" + entry.name
        if entry.directory {
            folder.anchor = entry.name
            parents.append(folder)
            folder = WorkspaceFolder(path: path)
            reload()
        } else {
            selected = Selection(id: path, binding: binding)
        }
    }

    private func back() {
        guard let parent = parents.popLast() else { return }
        error = nil
        folder = parent
    }

    private func load() async {
        loading = true
        error = nil
        let token = request
        let cursor = append ? folder.cursor : nil
        append = false
        defer { if token == request { loading = false } }
        do {
            let source = try await route()
            try Task.checkCancellation()
            let page = try await ClientSessionAPI(transport: source.transport).workspaceDirectory(
                sessionId: source.owner, path: folder.path, binding: binding, cursor: cursor)
            try Task.checkCancellation()
            guard token == request else { return }
            binding = page.binding
            if cursor == nil { folder.entries = page.entries }
            else { folder.entries.append(contentsOf: page.entries) }
            folder.cursor = page.nextCursor
        } catch {
            guard !Task.isCancelled, token == request else { return }
            self.error = fileFailure(error)
            if let status = fileStatus(error), [401, 403, 404, 409].contains(status) {
                parents = []
                folder = WorkspaceFolder(path: "")
                binding = nil
            }
        }
    }
}

private func fileStatus(_ error: Error) -> Int? {
    if case let .httpStatus(status)? = error as? ClientConnectionError { return status }
    return (error as? ClientServiceFailure)?.statusCode
}

func fileFailure(_ error: Error) -> String {
    switch fileStatus(error) {
    case 403: String(localized: "主机拒绝了文件请求，请检查连接和工作区状态。", bundle: .module)
    case 404: String(localized: "文件不可用，或主机不支持此操作。", bundle: .module)
    case 409: String(localized: "工作区或文件已变化，请重新打开。", bundle: .module)
    case 413: String(localized: "文件超过当前预览大小上限。", bundle: .module)
    default: String(localized: "文件读取未完成，请检查连接。", bundle: .module)
    }
}
