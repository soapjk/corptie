import SwiftUI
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
