import Combine
import CorptieClientCore
import Foundation
import ImageIO

struct AccountProfileEdit: Equatable {
    let subject: String
    let name: String
    let picture: String?

    init(profile: CloudAccountProfile, name: String, picture: String) throws {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let picture = picture.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, name.count <= 100, !name.contains(where: \.isNewline) else {
            throw AccountEditError.invalidName
        }
        guard picture.isEmpty || CloudAccountProfile.pictureURL(picture) != nil else { throw AccountEditError.invalidPicture }
        subject = profile.id
        self.name = name
        self.picture = picture.isEmpty ? nil : picture
    }

    func matches(_ profile: CloudAccountProfile) -> Bool {
        subject == profile.id && name == profile.name && (picture ?? "") == (profile.picture ?? "")
    }
}

enum AccountEditError: LocalizedError, Equatable {
    case invalidName, invalidPicture, accountChanged, signInFailed, rejected, unconfirmed

    var errorDescription: String? {
        switch self {
        case .invalidName: "请填写 1 到 100 个字符的单行用户名。"
        case .invalidPicture: "请使用不含登录信息的 HTTPS 图片地址，或留空以使用默认头像。"
        case .accountChanged: "登录账号与当前资料不一致。请返回后使用同一账号验证。"
        case .signInFailed: "无法验证账号。请检查网络后重试。"
        case .rejected: "Cloud 未接受修改，请检查资料后重试。"
        case .unconfirmed: "暂时无法确认修改结果。请先刷新账号资料，核对后再编辑。"
        }
    }
}

/// Lives in the app process, separate from all provider accounts and workspace
/// connections. Profile data stays in memory and is never stored in defaults.
@MainActor
public final class AccountProfileStore: ObservableObject {
    public static let shared = AccountProfileStore()

    enum Phase: Equatable {
        case signedOut, loading, ready, saving, offline, needsLogin, restricted, unavailable, unconfirmed
    }

    @Published private(set) var profile: CloudAccountProfile?
    @Published private(set) var avatar: CGImage?
    @Published private(set) var phase: Phase = .signedOut
    private(set) var generation = UUID()
    private var client: CloudDeviceClient?
    private var deviceID: UUID?
    private var request: Task<Void, Never>?
    private var pictureRequest: Task<Void, Never>?
    private let fetch: @Sendable (CloudDeviceClient) async throws -> CloudAccountProfile

    init(fetch: @escaping @Sendable (CloudDeviceClient) async throws -> CloudAccountProfile = {
        try await $0.accountProfile()
    }) {
        self.fetch = fetch
    }

    var accountEndpoint: BackendEndpoint? { client?.accountEndpoint }
    var busy: Bool { phase == .loading || phase == .saving }

    public func connect(client: CloudDeviceClient, deviceID: UUID) {
        if self.deviceID == deviceID, self.client?.sharesAuthorization(with: client) == true {
            if phase == .offline || phase == .unavailable { refresh() }
            return
        }
        // A device UUID alone isn't proof of account identity. Don't expose
        // earlier claims while a different authorization is being checked.
        reset()
        self.client = client
        self.deviceID = deviceID
        refresh()
    }

    public func disconnect() {
        reset()
    }

    private func reset() {
        generation = UUID()
        request?.cancel()
        request = nil
        client = nil
        deviceID = nil
        publish(nil)
        phase = .signedOut
    }

    private func publish(_ value: CloudAccountProfile?) {
        let changedPicture = profile?.picture != value?.picture
        if profile != value { profile = value }
        guard changedPicture || (avatar == nil && pictureRequest == nil) else { return }
        pictureRequest?.cancel()
        pictureRequest = nil
        if avatar != nil { avatar = nil }
        guard let value, value.picture != nil else { return }
        let owner = generation
        pictureRequest = Task { [weak self] in
            let image = await Self.thumbnail(for: value)
            guard let self, !Task.isCancelled, owner == self.generation else { return }
            pictureRequest = nil
            if let image { avatar = image }
        }
    }

    // Decode once off the main actor, shared by every label and account page.
    private nonisolated static func thumbnail(for profile: CloudAccountProfile) async -> CGImage? {
        guard let data = try? await profile.pictureData(), !Task.isCancelled,
              let source = CGImageSourceCreateWithData(data as CFData, nil),
              CGImageSourceGetCount(source) == 1 else { return nil }
        return CGImageSourceCreateThumbnailAtIndex(source, 0, [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 192,
            kCGImageSourceShouldCacheImmediately: true
        ] as CFDictionary)
    }

    @discardableResult
    func refresh() -> Task<Void, Never>? {
        if let request { return request }
        guard let client, phase != .saving else { return nil }
        let owner = generation
        phase = .loading
        let task = Task { [weak self, fetch] in
            do {
                try Task.checkCancellation()
                let value = try await fetch(client)
                guard let self, owner == self.generation else { return }
                if let prior = profile, value.id != prior.id {
                    reset()
                    phase = .needsLogin
                    return
                }
                publish(value)
                phase = .ready
            } catch {
                guard let self, owner == self.generation else { return }
                handleReadFailure(error)
            }
            if let self, owner == self.generation { self.request = nil }
        }
        request = task
        return task
    }

    private func handleReadFailure(_ error: Error) {
        let status: Int?
        if let service = error as? ClientServiceFailure { status = service.statusCode }
        else if case .httpStatus(let code) = error as? ClientConnectionError { status = code }
        else { status = nil }

        if status == 401 || error as? ClientConnectionError == .invalidCredential {
            reset()
            phase = .needsLogin
        } else if status == 403 {
            publish(nil)
            phase = .restricted
        } else if error is URLError {
            phase = .offline
        } else {
            phase = .unavailable
        }
    }

    /// The Cloud website owns the interactive session required by update-user.
    /// Commit only a verified read-back from the app's own OAuth authorization.
    func save(_ edit: AccountProfileEdit, generation owner: UUID,
              write: @MainActor () async throws -> Void) async throws {
        guard generation == owner, let client, profile?.id == edit.subject, phase == .ready else {
            throw AccountEditError.accountChanged
        }
        phase = .saving
        do {
            try await write()
        } catch {
            guard generation == owner else { throw CancellationError() }
            phase = error as? AccountEditError == .unconfirmed ? .unconfirmed : .ready
            throw error
        }
        guard generation == owner else { throw CancellationError() }
        let updated: CloudAccountProfile
        do {
            updated = try await fetch(client)
        } catch {
            guard generation == owner else { throw CancellationError() }
            handleReadFailure(error)
            if phase != .needsLogin && phase != .restricted { phase = .unconfirmed }
            throw AccountEditError.unconfirmed
        }
        guard generation == owner else { throw CancellationError() }
        guard updated.id == edit.subject else {
            reset()
            phase = .needsLogin
            throw AccountEditError.accountChanged
        }
        publish(updated)
        guard edit.matches(updated) else {
            phase = .unconfirmed
            throw AccountEditError.unconfirmed
        }
        phase = .ready
    }
}
