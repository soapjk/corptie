import XCTest
@testable import CorptieMac

final class SoftwareUpdateConfigurationTests: XCTestCase {
    private let feed = "https://corptie.llmay.cn/updates/macos/stable/appcast.xml"
    private let key = Data(repeating: 7, count: 32).base64EncodedString()

    private func status(_ feed: Any?, _ key: Any?) -> SoftwareUpdateConfiguration {
        .resolve(isDevelopment: false, bundleIdentifier: "com.corptie.mac", feedURL: feed, publicKey: key)
    }

    func testOnlyTheProductionAppCanUseItsEmbeddedPublicSettings() {
        XCTAssertTrue(status(feed, key).isConfigured)
        XCTAssertEqual(SoftwareUpdateConfiguration.resolve(
            isDevelopment: true, bundleIdentifier: "com.corptie.mac", feedURL: feed, publicKey: key
        ), .development)
        for identifier in ["com.corptie.mac.development", nil] {
            XCTAssertEqual(SoftwareUpdateConfiguration.resolve(
                isDevelopment: false, bundleIdentifier: identifier, feedURL: feed, publicKey: key
            ), .unsupportedBundle)
        }
    }

    func testMissingSettingsCanBeExplainedWithoutStartingSparkle() {
        XCTAssertEqual(status(nil, nil), .notConfigured)
        XCTAssertEqual(status("", key), .missingFeedURL)
        XCTAssertEqual(status(feed, nil), .missingPublicKey)
        XCTAssertEqual(status(feed, ""), .missingPublicKey)
    }

    func testInvalidSettingsNeverEnableChecks() {
        for url in ["http://example.com", "https:///appcast.xml", "https://user:pass@example.com",
                    "https://example.com:65536/", "https://example.com/#fragment", "https://bad host"] {
            XCTAssertEqual(status(url, key), .invalidFeedURL, url)
        }
        XCTAssertEqual(status(42, key), .invalidFeedURL)
        XCTAssertEqual(status(feed, false), .invalidPublicKey)
        for invalid in ["?", Data(repeating: 7, count: 31).base64EncodedString(), key + "\n"] {
            XCTAssertEqual(status(feed, invalid), .invalidPublicKey)
        }
    }
}
