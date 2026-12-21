import AppKit
import CorptieConversation
import SwiftUI
import Testing
@testable import CorptieMac

@MainActor
struct CloudLoginWindowTests {
    @Test func usesMacOAuthAndTheSharedAppCallback() throws {
        let configuration = try CloudRemoteAccessController.configuration()
        #expect(configuration.clientID == "corptie-macos")
        #expect(configuration.redirectURI.absoluteString == "corptie://oauth/callback")
        #expect(configuration.scopes.contains("offline_access"))
        #expect(configuration.scopes.contains("devices:write"))
    }

    @Test func rendersLightAndDarkWithoutStartingAuthentication() throws {
        _ = NSApplication.shared
        let size = CloudLoginWindow.size
        #expect(size == NSSize(width: 454, height: 562))
        let icon = try #require(CorptieBrandAssets.appIcon)
        for scheme: ColorScheme in [.light, .dark] {
            let login = CloudLoginView(icon: Image(nsImage: icon),
                configuration: CloudRemoteAccessController.configuration,
                signIn: { _, _ in Issue.record("Rendering must not sign in") },
                close: { Issue.record("Rendering must not close the window") })
            let host = NSHostingView(rootView: login.frame(width: size.width, height: size.height).environment(\.colorScheme, scheme))
            host.frame = NSRect(origin: .zero, size: size)
            host.layoutSubtreeIfNeeded()
            let bitmap = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: bitmap)
            #expect(bitmap.pixelsWide >= Int(size.width))
            #expect(bitmap.pixelsHigh >= Int(size.height))
            if let directory = ProcessInfo.processInfo.environment["CORPTIE_LOGIN_SNAPSHOT_DIR"] {
                let filename = scheme == .dark ? "mac-login-dark.png" : "mac-login-light.png"
                let data = try #require(bitmap.representation(using: .png, properties: [:]))
                try data.write(to: URL(fileURLWithPath: directory).appendingPathComponent(filename))
            }
        }
    }
}
