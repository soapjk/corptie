import CorptieClientCore
import SwiftUI
import ImageIO
import UniformTypeIdentifiers
#if os(iOS)
import PhotosUI
#endif

struct AccountProfileEditor: View {
    @Environment(\.conversationStrings) private var strings
    @Environment(\.dismiss) private var dismiss
    @ObservedObject private var store: AccountProfileStore
    private let profile: CloudAccountProfile
    private let generation: UUID
    @State private var name: String
    @State private var picture: String
    @State private var feedback: String?
    @State private var preview: CGImage?
    @State private var processing = false
    #if os(iOS)
    @State private var photo: PhotosPickerItem?
    #else
    @State private var choosing = false
    #endif

    init(store: AccountProfileStore, profile: CloudAccountProfile) {
        self.store = store
        self.profile = profile
        generation = store.generation
        _name = State(initialValue: profile.name ?? "")
        _picture = State(initialValue: profile.picture ?? "")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                Text("编辑资料", bundle: .module).font(.headline)
                Spacer()
                Button(strings("取消")) { dismiss() }.buttonStyle(.corptieInline)
                    .keyboardShortcut(.cancelAction).disabled(store.busy)
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    HStack(spacing: 12) {
                        avatar
                        #if os(iOS)
                        PhotosPicker(selection: $photo, matching: .images) { Text("更换头像", bundle: .module) }
                            .buttonStyle(.corptieAction)
                        #else
                        Button(strings("更换头像…")) { choosing = true }.buttonStyle(.corptieAction)
                        #endif
                        Button(strings("使用默认头像")) {
                            preview = nil
                            picture = ""
                            feedback = nil
                        }.buttonStyle(.corptieInline).disabled(picture.isEmpty)
                    }
                    .disabled(processing)
                    if processing { ProgressView(strings("正在处理图片…")) }
                    Text("显示名", bundle: .module).font(.subheadline)
                    TextField(strings("显示名"), text: $name).corptieTextField()
                    Text("显示名限 1 到 100 个字符。保存时只上传裁剪后的头像。", bundle: .module)
                        .font(.caption).foregroundStyle(.secondary)
                }.frame(maxWidth: .infinity, alignment: .leading)
            }
            .disabled(store.busy)
            if let feedback { Text(feedback).font(.callout).foregroundStyle(.secondary) }
            HStack {
                Spacer()
                if store.busy { ProgressView().controlSize(.small) }
                Button(strings("保存"), action: save).buttonStyle(.corptiePrimary)
                    .disabled(processing || store.phase != .ready ||
                              (name == (profile.name ?? "") && picture == (profile.picture ?? "")))
            }
        }
        .padding(20)
        #if os(macOS)
        .frame(width: 460, height: 340)
        #endif
        #if os(iOS)
        .onChange(of: photo) { _, item in
            guard let item else { return }
            preparePicture {
                guard let data = try await item.loadTransferable(type: Data.self) else { throw AccountEditError.invalidPicture }
                return try ClientImageProcessor.jpegData(from: data, avatar: true)
            }
            photo = nil
        }
        #else
        .fileImporter(isPresented: $choosing, allowedContentTypes: [.image]) { selection in
            switch selection {
            case .success(let url): preparePicture { try ClientImageProcessor.jpegData(from: url, avatar: true) }
            case .failure(let error):
                if (error as? CocoaError)?.code != .userCancelled { feedback = AccountEditError.invalidPicture.localizedDescription }
            }
        }
        #endif
        .interactiveDismissDisabled(store.busy)
    }

    private var avatar: some View {
        AccountAvatar(profile: profile, image: picture.isEmpty ? nil : preview ?? store.avatar, size: 64)
    }

    private func preparePicture(_ process: @escaping @Sendable () async throws -> Data) {
        guard !processing else { return }
        processing = true
        feedback = nil
        Task {
            defer { processing = false }
            do {
                let result = try await Task.detached(priority: .userInitiated) { () throws -> (String, CGImage) in
                    let data = try await process()
                    guard data.count <= 45_000, let source = CGImageSourceCreateWithData(data as CFData, nil),
                          let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { throw AccountEditError.invalidPicture }
                    return (CloudAccountProfile.jpegPrefix + data.base64EncodedString(), image)
                }.value
                guard store.generation == generation else { return }
                (picture, preview) = result
            } catch {
                feedback = AccountEditError.invalidPicture.localizedDescription
            }
        }
    }

    private func save() {
        Task {
            guard store.phase == .ready, !processing else { return }
            do {
                let edit = try AccountProfileEdit(profile: profile, name: name, picture: picture)
                feedback = nil
                try await store.save(edit, generation: generation)
                dismiss()
            } catch is CancellationError {
                dismiss()
            } catch {
                feedback = error.localizedDescription
                if store.phase != .ready { dismiss() }
            }
        }
    }
}
