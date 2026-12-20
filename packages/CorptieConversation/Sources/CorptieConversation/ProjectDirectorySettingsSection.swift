import SwiftUI
import CorptieClientCore

public struct ProjectDirectorySettingsSection: View {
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
        Section("项目目录") {
            ForEach(draft, id: \.self) { path in
                HStack {
                    DirectoryPathLabel(path)
                    Spacer()
                    if path == draft.first { Text("默认").font(.caption).foregroundStyle(.secondary) }
                    Menu {
                        if path != draft.first {
                            Button("设为默认目录") {
                                draft.removeAll { $0 == path }
                                draft.insert(path, at: 0)
                            }
                        }
                        Button("移除目录", role: .destructive) { draft.removeAll { $0 == path } }
                            .disabled(draft.count == 1)
                    } label: { Image(systemName: "ellipsis.circle") }
                    .corptieIconMenuStyle()
                    .fixedSize()
                    .accessibilityLabel(Text("目录操作") + Text(verbatim: " " + path))
                }
            }
            let addDirectory = Menu {
                if let chooseLocalDirectories {
                    Button("选择本机文件夹…") {
                        for url in chooseLocalDirectories() { append(url.path) }
                    }
                }
                Button("输入主机路径…") { enteringPath = true }
            } label: {
                HStack {
                    Text("添加目录")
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
                    Button("取消") { draft = saved }.buttonStyle(.corptieInline)
                    Button("保存") { Task { await update(save: true) } }.buttonStyle(.corptiePrimary)
                }
            }
            if enteringPath {
                HStack {
                    TextField("主机上的绝对路径", text: $input)
                        .onSubmit { acceptInput() }
                    Button("添加", action: acceptInput).buttonStyle(.corptieAction).disabled(!input.hasPrefix("/"))
                    Button("取消") { input = ""; enteringPath = false }.buttonStyle(.corptieInline)
                }
            }
            if let error {
                Text(error).foregroundStyle(.red)
                if saved.isEmpty { Button("重新加载") { Task { await update(save: false) } }.corptieFormRow() }
            }
        }
        .disabled(busy)
        .task { await update(save: false) }
    }

    private func append(_ path: String) {
        if !draft.contains(path) { draft.append(path) }
    }

    private func acceptInput() {
        guard input.hasPrefix("/") else { return }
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
