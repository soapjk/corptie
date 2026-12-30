import SwiftUI
import CorptieClientCore

public struct ProjectDirectorySettingsSection: View {
    @Environment(\.conversationStrings) private var strings
    private let chooseLocalDirectories: (() -> [URL])?
    private let api: () async throws -> ClientSessionAPI
    @State private var draft: [String] = []
    @State private var enteringPath = false
    @State private var input = ""
    @State private var saved: [String] = []
    @State private var busy = false
    @State private var error: String?

    public init(chooseLocalDirectories: (() -> [URL])? = nil, api: @escaping () async throws -> ClientSessionAPI) {
        self.chooseLocalDirectories = chooseLocalDirectories
        self.api = api
    }

    public var body: some View {
        Section(strings("项目目录")) {
            ForEach(draft, id: \.self) { path in
                HStack {
                    DirectoryPathLabel(path)
                    Spacer()
                    if path == draft.first { Text("默认", bundle: .module).font(.caption).foregroundStyle(.secondary) }
                    Menu {
                        if path != draft.first {
                            Button(strings("设为默认目录")) {
                                draft.removeAll { $0 == path }
                                draft.insert(path, at: 0)
                            }
                        }
                        Button(strings("移除目录"), role: .destructive) { draft.removeAll { $0 == path } }
                            .disabled(draft.count == 1)
                    } label: { Image(systemName: "ellipsis.circle") }
                    .corptieIconMenuStyle()
                    .fixedSize()
                    .accessibilityLabel(Text("目录操作", bundle: .module) + Text(verbatim: " " + path))
                }
            }
            let addDirectory = Menu {
                if let chooseLocalDirectories {
                    Button(strings("选择本机文件夹…")) {
                        for url in chooseLocalDirectories() { append(url.path) }
                    }
                }
                Button(strings("输入主机路径…")) { enteringPath = true }
            } label: {
                HStack {
                    Text("添加目录", bundle: .module)
                    if draft == saved && busy {
                        Spacer()
                        ProgressView().controlSize(.small)
                    }
                }
            }
            .disabled(saved.isEmpty)
            if draft == saved {
                addDirectory.menuStyle(.button).corptieFormRow()
            } else {
                HStack {
                    addDirectory.corptieMenuStyle()
                    Spacer()
                    if busy { ProgressView().controlSize(.small) }
                    Button(strings("取消")) { draft = saved }.buttonStyle(.corptieInline)
                    Button(strings("保存")) { Task { await update(save: true) } }.buttonStyle(.corptiePrimary)
                }
            }
            if enteringPath {
                HStack {
                    TextField(strings("主机上的绝对路径"), text: $input)
                        .onSubmit { acceptInput() }
                    Button(strings("添加"), action: acceptInput).buttonStyle(.corptieAction).disabled(!isAbsolutePath)
                    Button(strings("取消")) { input = ""; enteringPath = false }.buttonStyle(.corptieInline)
                }
            }
            if let error {
                Text(error).foregroundStyle(.red)
                if saved.isEmpty { Button(strings("重新加载")) { Task { await update(save: false) } }.corptieFormRow() }
            }
        }
        .disabled(busy)
        .task { await update(save: false) }
    }

    private func append(_ path: String) {
        if !draft.contains(path) { draft.append(path) }
    }

    private var isAbsolutePath: Bool {
        input.hasPrefix("/") || input.range(of: #"^[A-Za-z]:[\\/]"#, options: .regularExpression) != nil
    }

    private func acceptInput() {
        guard isAbsolutePath else { return }
        append(input)
        input = ""
        enteringPath = false
    }

    @MainActor private func update(save: Bool) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let client = try await api()
            let result: [String]
            if save { result = try await client.saveProjectDirectoryRoots(draft) }
            else { result = try await client.projectDirectoryRoots() }
            saved = result
            draft = result
            error = nil
        } catch { self.error = error.localizedDescription }
    }
}
