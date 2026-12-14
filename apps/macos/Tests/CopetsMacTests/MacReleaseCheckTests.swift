import AppKit
import Combine
import SwiftUI
import Testing
@testable import CorptieMac

@MainActor
struct MacReleaseCheckTests {
    private let installed = [
        "CFBundleIdentifier": "com.corptie.mac",
        "CFBundleShortVersionString": "0.5.337",
        "CFBundleVersion": "332"
    ]

    private static let release = """
    {"tag_name":"v0.5.303","draft":false,"prerelease":false,"html_url":"https://untrusted.invalid",
     "assets":[{"name":"Corptie-Production-0.5.303-20261208-190018.dmg","size":478530690,"state":"uploaded"}]}
    """

    private actor Replies {
        var requests: [URLRequest] = []
        var replies: [Result<String, URLError>]

        init(_ replies: [Result<String, URLError>]) { self.replies = replies }

        func fetch(_ request: URLRequest) throws -> (Data, URLResponse) {
            requests.append(request)
            guard !replies.isEmpty else { throw URLError(.badServerResponse) }
            let body = try replies.removeFirst().get()
            return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
    }

    private func waitForResult(_ updater: SoftwareUpdater) async {
        for await state in updater.$state.values where state != .checking { return }
    }

    @Test(.timeLimit(.minutes(1)))
    func ordinaryProductionPackageChecksOnlyOnClickAndDoesNotOfferADowngrade() async throws {
        let replies = Replies([.success(Self.release)])
        let updater = SoftwareUpdater(info: installed, isDevelopment: false) { try await replies.fetch($0) }
        updater.start { _ in Issue.record("Unexpected Sparkle session"); throw URLError(.badURL) }
        #expect(updater.configurationStatus == .notConfigured)
        #expect(updater.state == .manualOnly && updater.canCheckForUpdates && updater.menuEnabled)
        #expect(!updater.hasSparkleSession && !updater.canChangeAutomaticChecks)
        let host = NSHostingController(rootView: SoftwareUpdateSettingsSection(updater: updater))
        @MainActor func measure() {
            for width: CGFloat in [300, 519, 720] {
                let size = host.sizeThatFits(in: NSSize(width: width, height: 800))
                #expect(size.width <= width + 1 && size.height > 0 && size.height < 800)
            }
        }
        measure()
        let initialRequests = await replies.requests
        #expect(initialRequests.isEmpty)
        updater.checkForUpdates()
        #expect(updater.state == .checking && !updater.canCheckForUpdates && !updater.menuEnabled)
        updater.checkForUpdates()
        measure()
        await waitForResult(updater)
        let requests = await replies.requests
        #expect(requests.count == 1)
        let request = try #require(requests.first)
        #expect(request.httpMethod == "GET")
        #expect(request.url?.absoluteString == "https://api.github.com/repos/soapjk/corptie/releases/latest")
        #expect(request.value(forHTTPHeaderField: "Authorization") == nil && request.httpBody == nil)
        let latest = try #require(MacReleaseVersion("0.5.303"))
        #expect(updater.state == .aheadOfRelease(latest))
        #expect(updater.statusMessage.contains("0.5.303") && updater.releasePage == nil)
        #expect(updater.canCheckForUpdates && updater.menuEnabled && !updater.canChangeAutomaticChecks)
        measure()
    }

    @Test(.timeLimit(.minutes(1)))
    func failuresAreRetryableAndOnlyNewerStableVersionsOfferTheExactOfficialPage() async throws {
        let newer = Self.release.replacingOccurrences(of: "0.5.303", with: "0.10.0")
            .replacingOccurrences(of: ".dmg", with: ".pkg")
        let same = Self.release.replacingOccurrences(of: "0.5.303", with: "0.5.337")
        let replies = Replies([
            .failure(URLError(.notConnectedToInternet)), .success(newer),
            .failure(URLError(.cancelled)), .success(same)
        ])
        let updater = SoftwareUpdater(info: installed, isDevelopment: false) { try await replies.fetch($0) }
        let latest = try #require(MacReleaseVersion("0.10.0"))
        for expected: SoftwareUpdater.State in [.releaseCheckFailed, .newRelease(latest), .cancelled, .currentRelease] {
            updater.checkForUpdates()
            #expect(updater.releasePage == nil)
            await waitForResult(updater)
            #expect(updater.state == expected)
            #expect(updater.canCheckForUpdates && !updater.canChangeAutomaticChecks)
            switch expected {
            case .newRelease:
                #expect(updater.releasePage?.absoluteString == "https://github.com/soapjk/corptie/releases/tag/v0.10.0")
            case .releaseCheckFailed:
                #expect(updater.releasePage == SoftwareUpdater.releasesURL)
            default:
                #expect(updater.releasePage == nil)
            }
        }
    }

    @Test func rejectsNonReleaseVersions() {
        for version in ["", "-1.0.0", "0.05.1", "1.0", "1..0", "1.2.3.4", "1.0.0-rc1", "1.0.0/other"] {
            #expect(MacReleaseVersion(version) == nil)
        }
    }

    @Test func refusesInvalidResponsesEvenWhenTheJSONContainsAVersion() async {
        let release = Self.release
        let invalid = [
            "{}", release.replacingOccurrences(of: #""draft":false"#, with: #""draft":true"#),
            release.replacingOccurrences(of: #""prerelease":false"#, with: #""prerelease":true"#),
            release.replacingOccurrences(of: "v0.5.303", with: "v0.5.303-beta"),
            release.replacingOccurrences(of: "Production-0.5.303", with: "Production-0.5.302"),
            release.replacingOccurrences(of: ".dmg", with: ".zip"),
            release.replacingOccurrences(of: "uploaded", with: "pending"),
            release.replacingOccurrences(of: "478530690", with: "0")
        ]
        for (body, status, redirect) in invalid.map({ ($0, 200, false) }) + [(release, 403, false), (release, 200, true)] {
            await #expect(throws: (any Error).self) {
                _ = try await MacReleaseCheck.latest { request in
                    let url = redirect ? URL(string: "https://untrusted.invalid")! : request.url!
                    return (Data(body.utf8), HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)!)
                }
            }
        }
    }
}
