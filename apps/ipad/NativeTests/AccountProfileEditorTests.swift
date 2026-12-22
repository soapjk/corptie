import CorptieClientCore
@testable import CorptieConversation
import SwiftUI
import UIKit
import XCTest

@MainActor final class AccountProfileEditorTests: XCTestCase {
    func testNameFieldFitsPhoneAndPadAndPreservesInputAfterSaveDenial() async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let profile = try JSONDecoder().decode(CloudAccountProfile.self, from: Data(#"{"sub":"owner","name":"Ada"}"#.utf8))
        let endpoint = try BackendEndpoint(URL(string: "https://cloud.example.test")!)
        let store = AccountProfileStore { _ in profile }
        store.connect(client: try CloudDeviceClient(endpoint: endpoint, accessToken: "fixture"), deviceID: UUID())
        await store.refresh()?.value
        let window = UIWindow(windowScene: scene)
        let root = UIViewController()
        window.rootViewController = root
        window.makeKeyAndVisible()
        defer { window.isHidden = true; window.rootViewController = nil }

        for (width, height, type, scheme) in [
            (CGFloat(320), CGFloat(380), DynamicTypeSize.large, ColorScheme.light),
            (393, 405, .large, .dark), (540, 700, .accessibility2, .light)
        ] {
            let editor = AccountProfileEditor(store: store, profile: profile)
                .environment(\.colorScheme, scheme).dynamicTypeSize(type)
            let host = UIHostingController(rootView: editor)
            root.addChild(host)
            host.view.frame = CGRect(x: 0, y: 0, width: width, height: height)
            root.view.addSubview(host.view)
            host.didMove(toParent: root)
            defer {
                host.willMove(toParent: nil)
                host.view.removeFromSuperview()
                host.removeFromParent()
            }
            host.view.layoutIfNeeded()
            await Task.yield()
            host.view.layoutIfNeeded()
            let field = try XCTUnwrap(textField(in: host.view))
            XCTAssertEqual(field.text, "Ada")
            let rect = field.convert(field.bounds, to: host.view)
            XCTAssertGreaterThan(rect.width, 180)
            XCTAssertGreaterThan(rect.minX, 0)
            XCTAssertLessThan(rect.maxX, width)
            XCTAssertGreaterThan(rect.minY, 100)
            XCTAssertLessThan(rect.maxY, height)
            field.text = "Grace"
            field.sendActions(for: .editingChanged)
            await Task.yield()
            let edit = try AccountProfileEdit(profile: profile, name: "Grace", picture: "")
            do {
                try await store.save(edit, generation: store.generation) { _, _ in
                    throw ClientServiceFailure(statusCode: 403, code: "AUTHORIZATION_DENIED",
                                               message: "Interactive login required")
                }
                XCTFail("Expected an unsupported Cloud version")
            } catch let failure as AccountEditError {
                XCTAssertEqual(failure, .upgrade)
            }
            await Task.yield()
            host.view.layoutIfNeeded()
            XCTAssertEqual(textField(in: host.view)?.text, "Grace")
            XCTAssertEqual(store.profile, profile)
            XCTAssertEqual(store.phase, .ready)
        }
    }

    private func textField(in view: UIView) -> UITextField? {
        if let field = view as? UITextField { return field }
        for child in view.subviews {
            if let field = textField(in: child) { return field }
        }
        return nil
    }
}
