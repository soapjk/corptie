import AuthenticationServices
import CorptieClientCore
import UIKit
import OSLog

@MainActor
final class CloudSignInSession: NSObject, ASWebAuthenticationPresentationContextProviding {
    private var session: ASWebAuthenticationSession?
    private var requestID: UUID?
    private weak var window: UIWindow?
    private static let log = Logger(subsystem: "com.corptie.mobile", category: "CloudSignIn")

    func signIn(_ connection: PadConnection) async {
        do {
            let url = try await connection.prepareCloudSignIn()
            try Task.checkCancellation()
            start(url: url, ephemeral: true) { result in
                switch result {
                case .success(let callback):
                    Task { await connection.completeCloudSignIn(callback: callback, deviceName: UIDevice.current.name) }
                case .failure(let error as ASWebAuthenticationSessionError) where error.code == .canceledLogin:
                    connection.cancelCloudSignIn()
                case .failure:
                    connection.cancelCloudSignIn()
                    connection.cloudNotice = "Cloud 登录未完成，请重试。"
                }
            }
        } catch is CancellationError { }
        catch { connection.cloudNotice = PadConnection.explainCloudSignIn(error) }
    }

    func start(url: URL, ephemeral: Bool = false, completion: @escaping @MainActor (Result<URL, Error>) -> Void) {
        session?.cancel()
        guard let anchor = UIApplication.shared.connectedScenes
            .compactMap({ $0 as? UIWindowScene })
            .filter({ $0.activationState == .foregroundActive })
            .flatMap(\.windows).first(where: \.isKeyWindow) else {
            Self.log.error("Cloud login presentation: result=no-active-window")
            completion(.failure(CloudSignInError.noActiveWindow))
            return
        }
        window = anchor
        let requestID = UUID()
        self.requestID = requestID
        let bridge = CloudSignInCallbackBridge { [weak self] callback, error in
            guard self?.requestID == requestID else { return }
            self?.requestID = nil
            self?.session = nil
            self?.window = nil
            Self.log.info("Cloud login completion: callbackReceived=\(callback != nil) errorPresent=\(error != nil)")
            if let callback { completion(.success(callback)) }
            else { completion(.failure(error ?? CloudSignInError.missingCallback)) }
        }
        let next = ASWebAuthenticationSession(
            url: url, callbackURLScheme: "corptie", completionHandler: bridge.makeCompletionHandler()
        )
        next.presentationContextProvider = self
        next.prefersEphemeralWebBrowserSession = ephemeral
        session = next
        Self.log.info("Cloud login presentation: result=starting")
        if !next.start() {
            bridge.complete(callback: nil, error: CloudSignInError.couldNotStart)
        }
    }

    static func verifyDeviceManagement(_ configuration: CloudOAuthConfiguration) async throws -> CloudDeviceClient {
        let presenter = CloudSignInSession()
        let authorization = try CloudOAuthAuthorization(configuration: configuration)
        let callback: URL = try await withCheckedThrowingContinuation { continuation in
            presenter.start(url: authorization.url, ephemeral: true) { [presenter] result in
                withExtendedLifetime(presenter) { continuation.resume(with: result) }
            }
        }
        let code = try authorization.code(from: callback, configuration: configuration)
        let tokens = try await CloudOAuthTokenClient(configuration: configuration)
            .exchange(code: code, verifier: authorization.verifier)
        return try CloudDeviceClient(endpoint: configuration.endpoint, accessToken: tokens.accessToken)
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        window ?? UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .filter { $0.activationState == .foregroundActive }
            .flatMap(\.windows)
            .first(where: \.isKeyWindow) ?? ASPresentationAnchor()
    }
}

private enum CloudSignInError: Error { case missingCallback, couldNotStart, noActiveWindow }
