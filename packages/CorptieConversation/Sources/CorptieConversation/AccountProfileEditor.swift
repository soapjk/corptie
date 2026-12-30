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
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dynamicTypeSize) private var typeSize
    @ObservedObject private var store: AccountProfileStore
    private let profile: CloudAccountProfile
    private let generation: UUID
    private let refreshProfile: (() -> Void)?
    @State private var name: String
    @State private var selectedPicture: String?
    @State private var feedback: AccountEditError?
    @State private var preview: CGImage?
    @State private var processing = false
    @State private var choosing = false
    #if os(iOS)
    @State private var photo: PhotosPickerItem?
    #endif

    init(store: AccountProfileStore, profile: CloudAccountProfile, refreshProfile: (() -> Void)? = nil) {
        self.store = store
        self.profile = profile
        generation = store.generation
        self.refreshProfile = refreshProfile
        _name = State(initialValue: profile.name ?? "")
    }

    // An untouched avatar follows a refreshed profile. An empty override requests removal.
    private var picture: String { selectedPicture ?? profile.picture ?? "" }

    var body: some View {
        let displayName = AccountDisplayName(name)
        #if os(iOS)
        NavigationStack {
            ScrollViewReader { reader in
                ScrollView {
                    fields(displayName).frame(maxWidth: 460).padding(.horizontal, 22).padding(.vertical, 16)
                        .id("profileFields")
                }
                .scrollBounceBehavior(.basedOnSize)
                .scrollDismissesKeyboard(.interactively)
                .onChange(of: feedback) { _, error in
                    guard let error else { return }
                    reader.scrollTo("profileFields", anchor: error == .invalidPicture ? .top : .bottom)
                }
            }
            .navigationTitle(strings("编辑资料"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { cancelButton }
                ToolbarItem(placement: .confirmationAction) { saveButton(displayName) }
            }
        }
        .presentationDetents(typeSize.isAccessibilitySize ? [.large] : [.medium, .large])
        .presentationDragIndicator(.visible)
        .interactiveDismissDisabled(store.busy)
        .photosPicker(isPresented: $choosing, selection: $photo, matching: .images)
        .onChange(of: photo) { _, item in
            guard let item else { return }
            preparePicture {
                guard let data = try await item.loadTransferable(type: Data.self) else { throw AccountEditError.invalidPicture }
                return try ClientImageProcessor.jpegData(from: data, avatar: true)
            }
            photo = nil
        }
        #else
        VStack(spacing: 16) {
            ZStack {
                Text("编辑资料", bundle: .module).font(.headline).accessibilityAddTraits(.isHeader)
                HStack { cancelButton; Spacer(); saveButton(displayName) }
            }
            fields(displayName)
        }
        .padding(22)
        .frame(width: 420)
        .fixedSize(horizontal: false, vertical: true)
        .interactiveDismissDisabled(store.busy)
        .fileImporter(isPresented: $choosing, allowedContentTypes: [.image]) { selection in
            switch selection {
            case .success(let url): preparePicture { try ClientImageProcessor.jpegData(from: url, avatar: true) }
            case .failure(let error):
                if (error as? CocoaError)?.code != .userCancelled { feedback = .invalidPicture }
            }
        }
        #endif
    }

    private var cancelButton: some View {
        Button(strings("取消")) { dismiss() }.buttonStyle(.corptieInline)
            .keyboardShortcut(.cancelAction).disabled(store.busy)
    }

    @ViewBuilder private func saveButton(_ displayName: AccountDisplayName) -> some View {
        if store.busy {
            ProgressView().controlSize(.small)
                .accessibilityLabel(strings(store.phase == .saving ? "保存中…" : "正在加载账号资料…"))
        } else {
            Button(action: save) {
                Text("保存", bundle: .module).fontWeight(.semibold)
                    #if os(macOS)
                    .padding(.horizontal, 5).padding(.vertical, 3)
                    #endif
            }
            #if os(iOS)
            .buttonStyle(.corptieContainer)
            #else
            .buttonStyle(.corptiePrimary)
            #endif
            .keyboardShortcut(.defaultAction)
            .disabled(processing || store.phase != .ready || !displayName.hasValidChange(from: profile, picture: picture))
            .accessibilityIdentifier("account.profile.save")
        }
    }

    private func fields(_ displayName: AccountDisplayName) -> some View {
        VStack(spacing: 18) {
            VStack(spacing: 8) {
                Button { choosing = true } label: {
                    AccountAvatar(profile: profile, image: picture.isEmpty ? nil : preview ?? store.avatar,
                                  size: 100, draftName: picture.isEmpty ? displayName.value : nil)
                        .overlay(alignment: .bottomTrailing) {
                            Image(systemName: "camera").font(.system(size: 15, weight: .medium))
                                .foregroundStyle(scheme == .dark ? Color.black : Color.white)
                                .frame(width: 30, height: 30).background(.primary, in: Circle())
                                .padding(3).background(.background, in: Circle())
                        }
                        .contentShape(Rectangle())
                }
                .buttonStyle(.corptieShaped)
                .accessibilityLabel(strings("更换头像"))
                .accessibilityIdentifier("account.profile.avatar")
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 16) { changeAvatar; Divider().frame(height: 15); defaultAvatar }
                        .fixedSize(horizontal: true, vertical: false)
                    VStack(spacing: 0) { changeAvatar; defaultAvatar }
                }
                .font(.subheadline)
                if processing { ProgressView(strings("正在处理图片…")).controlSize(.small) }
                if feedback == .invalidPicture {
                    Text(strings(AccountEditError.invalidPicture.message)).font(.footnote).foregroundStyle(.red)
                }
            }.disabled(processing)
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text("显示名", bundle: .module).font(.subheadline)
                    Spacer()
                    Text(verbatim: "\(displayName.count) / \(AccountDisplayName.limit)")
                        .font(.footnote.monospacedDigit()).foregroundStyle(.secondary)
                }.padding(.horizontal, 3)
                TextField(strings("显示名"), text: $name)
                    .textFieldStyle(.plain).padding(.horizontal, 14).padding(.vertical, 10)
                    .frame(minHeight: 48).corptieFieldBackground(cornerRadius: 12)
                    .accessibilityIdentifier("account.profile.name")
                    .onChange(of: name) { _, _ in
                        if feedback == .rejected || feedback == .invalidName { feedback = nil }
                    }
                if let problem = displayName.problem {
                    Text(strings(problem)).font(.footnote).foregroundStyle(.red)
                }
            }
            saveNotice
        }.disabled(store.busy)
    }

    private var changeAvatar: some View {
        Button { choosing = true } label: {
            Text("更换头像", bundle: .module).fontWeight(.medium).frame(minHeight: 44)
        }.buttonStyle(.corptieInline)
    }

    private var defaultAvatar: some View {
        Button {
            preview = nil
            selectedPicture = ""
            feedback = nil
        } label: {
            Text("使用默认头像", bundle: .module).frame(minHeight: 44)
        }
        .buttonStyle(.corptieInline).disabled(picture.isEmpty)
        .accessibilityIdentifier("account.profile.defaultAvatar")
    }

    @ViewBuilder private var saveNotice: some View {
        if store.phase == .unconfirmed || store.isUnavailable {
            VStack(alignment: .leading, spacing: 6) {
                Text(strings(AccountEditError.unconfirmed.message)).font(.callout)
                Button(strings("刷新资料")) {
                    if let refreshProfile { refreshProfile() } else { store.refresh() }
                }.buttonStyle(.corptieAction)
            }.frame(maxWidth: .infinity, alignment: .leading)
        } else if feedback == .unconfirmed, store.phase == .ready {
            HStack {
                Text("云端当前资料", bundle: .module).foregroundStyle(.secondary)
                AccountAvatar(profile: profile, image: store.avatar, size: 28)
                Text(profile.name ?? "")
            }.font(.callout).frame(maxWidth: .infinity, alignment: .leading)
        } else if let feedback, feedback != .invalidPicture, feedback != .unconfirmed {
            HStack(alignment: .top, spacing: 9) {
                Image(systemName: "exclamationmark.circle").foregroundStyle(.orange).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    Text("暂时无法保存", bundle: .module).font(.subheadline.weight(.semibold))
                    Text(strings(feedback.message)).font(.footnote).foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .combine)
        }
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
                (selectedPicture, preview) = result
            } catch {
                feedback = .invalidPicture
            }
        }
    }

    private func save() {
        Task {
            guard store.phase == .ready, !processing else { return }
            do {
                let edit = try AccountProfileEdit(profile: profile, name: name, picture: picture)
                guard !edit.matches(profile) else { return }
                feedback = nil
                try await store.save(edit, generation: generation)
                dismiss()
            } catch is CancellationError {
                dismiss()
            } catch {
                guard store.generation == generation, store.profile != nil else { dismiss(); return }
                feedback = error as? AccountEditError ?? .unconfirmed
            }
        }
    }
}
