import Combine
import CorptieClientCore
import Foundation
import ImageIO

struct AccountProfileEdit: Equatable {
    let subject: String
    let name: String
    let picture: String?
    let changesPicture: Bool

    init(profile: CloudAccountProfile, name: String, picture: String) throws {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let picture = picture.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, name.unicodeScalars.count <= 100, !name.contains(where: \.isNewline),
              name.rangeOfCharacter(from: .controlCharacters) == nil else {
            throw AccountEditError.invalidName
        }
        changesPicture = (profile.picture ?? "") != picture
        guard !changesPicture || picture.isEmpty || CloudAccountProfile.jpegData(picture) != nil else {
            throw AccountEditError.invalidPicture
        }
        subject = profile.id
        self.name = name
        self.picture = picture.isEmpty ? nil : picture
    }

    func matches(_ profile: CloudAccountProfile) -> Bool {
        subject == profile.id && name == profile.name && (picture ?? "") == (profile.picture ?? "")
    }
}

enum AccountEditError: LocalizedError, Equatable {
    case invalidName, invalidPicture, accountChanged, offline, restricted, rejected, unconfirmed, upgrade

    var errorDescription: String? {
        switch self {
        case .invalidName: "请填写 1 到 100 个字符的单行显示名。"
        case .invalidPicture: "无法使用这张图片，请选择其他图片。"
        case .accountChanged: "当前账号已切换，请重新打开账号资料。"
        case .offline: "暂时无法连接 Cloud，请稍后再保存。"
        case .restricted: "当前登录无权修改账号资料。"
        case .upgrade: "当前 Cloud 版本不支持修改资料，请升级服务后重试。"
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
    private var authorizationID: UUID?
    private var prepareForWrite: (@MainActor () async throws -> Void)?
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
    public var requiresProfileLogin: Bool { phase == .needsLogin }
    var isUnavailable: Bool { phase == .offline || phase == .unavailable }

    public func retryUnavailableProfile() {
        if isUnavailable { refresh() }
    }

    public func connect(client: CloudDeviceClient, deviceID: UUID, authorizationID: UUID? = nil,
                        prepareForWrite: (@MainActor () async throws -> Void)? = nil) {
        // Token rotation during a save must not close the editor or start a competing read.
        if phase == .saving, let authorizationID, authorizationID == self.authorizationID, deviceID == self.deviceID {
            self.client = client
            return
        }
        if self.deviceID == deviceID, self.client?.sharesAuthorization(with: client) == true {
            retryUnavailableProfile()
            return
        }
        // A device UUID alone isn't proof of account identity. Don't expose
        // earlier claims while a different authorization is being checked.
        reset()
        self.client = client
        self.deviceID = deviceID
        self.authorizationID = authorizationID
        self.prepareForWrite = prepareForWrite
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
        authorizationID = nil
        prepareForWrite = nil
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
    public func refresh() -> Task<Void, Never>? {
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

    private func statusCode(_ error: Error) -> Int? {
        if let service = error as? ClientServiceFailure { return service.statusCode }
        if case .httpStatus(let code) = error as? ClientConnectionError { return code }
        return nil
    }

    private func handleReadFailure(_ error: Error) {
        if CloudDeviceManagement.loginExpired(error) {
            reset()
            phase = .needsLogin
        } else if statusCode(error) == 403 {
            publish(nil)
            phase = .restricted
        } else if error is URLError {
            phase = .offline
        } else {
            phase = .unavailable
        }
    }

    /// Use the existing app session and publish only the authoritative read-back.
    func save(_ edit: AccountProfileEdit, generation owner: UUID,
              write: @MainActor (CloudDeviceClient, AccountProfileEdit) async throws -> String? = { client, edit in
                  try await client.updateAccountProfile(subject: edit.subject, name: edit.name,
                      picture: edit.picture, changesPicture: edit.changesPicture).picture
              }) async throws {
        guard generation == owner, profile?.id == edit.subject, phase == .ready else {
            throw AccountEditError.accountChanged
        }
        phase = .saving
        do {
            try await prepareForWrite?()
        } catch {
            guard generation == owner else { throw CancellationError() }
            if CloudDeviceManagement.loginExpired(error) {
                handleReadFailure(error)
                throw CancellationError()
            }
            phase = .ready
            throw AccountEditError.offline
        }
        guard generation == owner, let client else { throw CancellationError() }
        let expected: AccountProfileEdit
        do {
            let savedPicture = try await write(client, edit)
            guard generation == owner else { throw CancellationError() }
            if edit.changesPicture, edit.picture != nil {
                guard let savedPicture, CloudAccountProfile.jpegData(savedPicture) != nil,
                      let profile else { throw AccountEditError.unconfirmed }
                expected = try AccountProfileEdit(profile: profile, name: edit.name, picture: savedPicture)
            } else {
                expected = edit
            }
        } catch {
            guard generation == owner else { throw CancellationError() }
            if CloudDeviceManagement.loginExpired(error) {
                handleReadFailure(error)
                throw CancellationError()
            }
            phase = .ready
            switch statusCode(error) {
            case 403: throw AccountEditError.restricted
            case 404: throw AccountEditError.upgrade
            case let code? where (400..<500).contains(code): throw AccountEditError.rejected
            default:
                phase = .unconfirmed
                throw AccountEditError.unconfirmed
            }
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
        guard expected.matches(updated) else {
            phase = .unconfirmed
            throw AccountEditError.unconfirmed
        }
        publish(updated)
        phase = .ready
    }
}
