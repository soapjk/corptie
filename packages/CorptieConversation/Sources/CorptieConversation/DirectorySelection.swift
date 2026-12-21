import SwiftUI
import CorptieClientCore
#if os(macOS)
import AppKit

/// Only for paths on the computer showing the panel.
@MainActor public enum LocalDirectoryPicker {
    public static func choose(prompt: String? = nil, message: String? = nil,
                              startingAt: URL? = nil, multiple: Bool = false,
                              allowCreation: Bool? = nil) -> [URL] {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = multiple
        if let prompt { panel.prompt = prompt }
        if let message { panel.message = message }
        if let startingAt { panel.directoryURL = startingAt }
        if let allowCreation { panel.canCreateDirectories = allowCreation }
        return panel.runModal() == .OK ? panel.urls : []
    }
}
#endif

public struct DirectoryPathLabel: View {
    private let path: String
    public init(_ path: String) { self.path = path }

    public var body: some View {
        Label(path, systemImage: "folder")
            .lineLimit(1)
            .truncationMode(.middle)
            .help(path)
            .accessibilityLabel(Text(verbatim: path))
    }
}

/// Opens the suggested checkout in the picker. Selection remains an explicit action.
public struct ProjectDirectoryRestrictionView: View {
    private let restriction: ClientProjectDirectory.GitRestriction
    private let localize: @MainActor (String) -> String
    private let browse: (String) -> Void

    public init(_ restriction: ClientProjectDirectory.GitRestriction,
                localize: @escaping @MainActor (String) -> String = { NSLocalizedString($0, comment: "") },
                browse: @escaping (String) -> Void) {
        self.restriction = restriction
        self.localize = localize
        self.browse = browse
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(localize(restriction.kind == "linkedWorktree"
                ? "当前目录位于 Git 关联工作树中。创建项目只能选择主工作树的根目录。"
                : "当前目录是 Git 仓库的子目录。创建项目只能选择主工作树的根目录。"))
                .fixedSize(horizontal: false, vertical: true)
            if let mainPath = restriction.mainPath {
                DirectoryPathLabel(mainPath)
                Button(localize("前往主工作树")) { browse(mainPath) }.buttonStyle(.corptieActionRow)
            } else {
                Text(localize("无法确认可访问的主工作树路径，请选择其他目录。"))
                    .foregroundStyle(.secondary)
            }
        }
        .font(.callout)
    }
}
