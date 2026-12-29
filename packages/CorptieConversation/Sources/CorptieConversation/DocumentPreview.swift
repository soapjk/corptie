import SwiftUI
import CorptieClientCore
#if os(macOS)
import Quartz
#else
import QuickLook
#endif

/// Keep the external application boundary narrow. In particular a user can
/// change the extension in the system save panel after choosing the action.
public enum DocumentFileType {
    private static let suffixes: [String: Set<String>] = [
        "application/pdf": ["pdf"],
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ["docx"],
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ["xlsx"],
        "application/vnd.openxmlformats-officedocument.presentationml.presentation": ["pptx"],
        "text/plain": ["txt", "md"], "text/markdown": ["md", "markdown"], "text/csv": ["csv"],
        "application/json": ["json"], "image/png": ["png"], "image/jpeg": ["jpg", "jpeg"],
        "image/gif": ["gif"], "image/webp": ["webp"], "image/heic": ["heic"]
    ]

    static func normalized(_ mime: String) -> String {
        mime.prefix { $0 != ";" }.trimmingCharacters(in: .whitespaces).lowercased()
    }

    public static func canOpen(_ mime: String, fileName: String? = nil) -> Bool {
        guard let allowed = suffixes[normalized(mime)] else { return false }
        guard let fileName else { return true }
        guard !fileName.unicodeScalars.contains(where: {
            $0.properties.generalCategory == .control || (0x202A...0x202E).contains($0.value) ||
                (0x2066...0x2069).contains($0.value)
        }) else { return false }
        return allowed.contains((fileName as NSString).pathExtension.lowercased())
    }

    static func usesSystemPreview(_ mime: String) -> Bool {
        let type = normalized(mime)
        return type == "application/pdf" || (type.hasPrefix("application/vnd.openxmlformats-") && canOpen(type))
    }
}

struct DocumentPreview: View {
    let file: ClientResourceExport
    var canSave = true
    @Environment(\.dismiss) private var dismiss
    @Environment(\.conversationStrings) private var strings
    @State private var saving: ClientResourceExport?
    @State private var failure: String?
    @State private var text: String?
    private var supported: Bool { DocumentFileType.canOpen(file.mimeType, fileName: file.fileName) }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text(file.fileName).lineLimit(1).truncationMode(.middle).font(.headline)
                Spacer()
                if canSave {
                    #if os(macOS)
                    if supported {
                        Button { saving = file } label: { Image(systemName: "arrow.up.forward.app") }
                            .buttonStyle(.corptieInline)
                            .help(strings("保存并打开…")).accessibilityLabel(strings("保存并打开…"))
                    }
                    #else
                    ShareLink(item: file.url) { Image(systemName: "square.and.arrow.up") }
                        .buttonStyle(.corptieInline).accessibilityLabel(strings("分享此版本…"))
                    #endif
                    if !supported || !isMac {
                        Button { saving = file } label: { Image(systemName: "square.and.arrow.down") }
                            .buttonStyle(.corptieInline).accessibilityLabel(strings("保存副本…")).help(strings("保存副本…"))
                    }
                }
                Button { dismiss() } label: { Image(systemName: "xmark") }
                    .keyboardShortcut(.cancelAction).buttonStyle(.corptieInline).accessibilityLabel(strings("关闭"))
            }.padding()
            Divider()
            if let failure { Text(failure).foregroundStyle(.red).padding(8) }
            if supported {
                NativeDocumentPreview(file: file).id(file.url)
            } else if let text {
                ScrollView([.horizontal, .vertical]) {
                    Text(verbatim: text).font(.system(.body, design: .monospaced)).textSelection(.enabled).padding()
                }.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            } else {
                ContentUnavailableView(strings("此版本无法直接预览。"), systemImage: "doc")
                    .task {
                        guard file.mimeType == "text/plain" else { return }
                        let value = await Task.detached { [file] in
                            guard let data = try? Data(contentsOf: file.url, options: .mappedIfSafe),
                                  data.count <= 512 * 1024 else { return nil as String? }
                            return String(data: data, encoding: .utf8)
                        }.value
                        if !Task.isCancelled { text = value }
                    }
            }
        }
        #if os(macOS)
        .frame(minWidth: 550, idealWidth: 820, minHeight: 420, idealHeight: 660)
        #endif
        .resourceFileExporter($saving, openAfterSaving: supported && isMac) { failure = $0 }
        .onDisappear { saving = nil }
    }

    private var isMac: Bool {
        #if os(macOS)
        true
        #else
        false
        #endif
    }
}

#if os(macOS)
private struct NativeDocumentPreview: NSViewRepresentable {
    let file: ClientResourceExport
    func makeNSView(context: Context) -> QLPreviewView {
        let view = QLPreviewView(frame: .zero, style: .normal)!
        view.previewItem = file.url as NSURL
        return view
    }
    func updateNSView(_ view: QLPreviewView, context: Context) {}
    static func dismantleNSView(_ view: QLPreviewView, coordinator: ()) {
        view.previewItem = nil
        view.close()
    }
}
#else
private struct NativeDocumentPreview: UIViewControllerRepresentable {
    let file: ClientResourceExport
    final class Coordinator: NSObject, QLPreviewControllerDataSource {
        let file: ClientResourceExport
        init(file: ClientResourceExport) { self.file = file }
        func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem { file.url as NSURL }
    }
    func makeCoordinator() -> Coordinator { Coordinator(file: file) }
    func makeUIViewController(context: Context) -> QLPreviewController {
        let controller = QLPreviewController()
        controller.dataSource = context.coordinator
        return controller
    }
    func updateUIViewController(_ controller: QLPreviewController, context: Context) {}
}
#endif

/// The presenting sheet owns exactly one download. Dismissal cancels its
/// request and releases the file after Quick Look and the exporter finish.
public struct SessionFilePreview: View {
    private let load: @MainActor () async throws -> ClientResourceExport
    @Environment(\.dismiss) private var dismiss
    @Environment(\.conversationStrings) private var strings
    @State private var file: ClientResourceExport?
    @State private var failure: String?

    public init(load: @escaping @MainActor () async throws -> ClientResourceExport) {
        self.load = load
    }

    public var body: some View {
        Group {
            if let file {
                DocumentPreview(file: file)
            } else {
                VStack(spacing: 16) {
                    if let failure {
                        Text(strings("附件暂时无法打开")).font(.headline)
                        Text(failure).foregroundStyle(.secondary)
                    } else {
                        ProgressView(strings("正在准备文件…"))
                    }
                    Button(strings(failure == nil ? "取消" : "关闭")) { dismiss() }
                        .buttonStyle(.corptieAction).keyboardShortcut(.cancelAction)
                }.padding(24).frame(minWidth: 260, minHeight: 180)
            }
        }
        .task {
            do {
                let value = try await load()
                try Task.checkCancellation()
                file = value
            } catch {
                if !Task.isCancelled { failure = fileFailure(error) }
            }
        }
    }
}
