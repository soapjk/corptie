import SwiftUI
import CorptieClientCore

public struct ProjectDirectorySettingsSection: View {
    private let api: () async throws -> ClientSessionAPI
    @State private var draft = ""
    @State private var saved: [String] = []
    @State private var busy = false
    @State private var error: String?

    public init(api: @escaping () async throws -> ClientSessionAPI) {
        self.api = api
    }

    private var paths: [String] {
        draft.components(separatedBy: .newlines).filter { !$0.isEmpty }
    }

    public var body: some View {
        Section("项目目录") {
            Text("已授权的客户端可以在以下目录中选择项目。每行填写一个主机上的绝对路径，首行是默认起点。")
                .font(.caption).foregroundStyle(.secondary)
            TextEditor(text: $draft).frame(minHeight: 65)
                .disabled(busy || saved.isEmpty)
            Button("保存目录范围") { Task { await update(save: true) } }
                .disabled(busy || saved.isEmpty || paths.isEmpty || paths == saved)
            if let error {
                Text(error).foregroundStyle(.red)
                if saved.isEmpty { Button("重新加载") { Task { await update(save: false) } } }
            }
        }.task { await update(save: false) }
    }

    @MainActor private func update(save: Bool) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let client = try await api()
            let result: [String]
            if save { result = try await client.saveProjectDirectoryRoots(paths) }
            else { result = try await client.projectDirectoryRoots() }
            saved = result
            draft = result.joined(separator: "\n")
            error = nil
        } catch { self.error = error.localizedDescription }
    }
}
