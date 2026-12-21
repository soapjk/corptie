import XCTest
@testable import CorptieMac

final class BackendLaunchAgentConfigurationTests: XCTestCase {
    func testInstallationUsesCurrentUserAndRelocatedBundleAndPreservesPolicy() throws {
        let template: [String: Any] = [
            "Label": "com.corptie.backend", "RunAtLoad": false, "KeepAlive": false,
            "ProgramArguments": ["/Applications/Corptie.app/old"],
            "StandardOutPath": "/Users/builder/log",
            "EnvironmentVariables": ["CORPTIE_BACKEND_BUILD_ID": "build-123", "CORPTIE_BACKEND_PORT": "47321",
                                     "CORPTIE_DEFAULT_WORKSPACE": "/Users/builder/corptie"]
        ]
        let input = try PropertyListSerialization.data(fromPropertyList: template, format: .xml, options: 0)
        let output = try BackendLaunchAgentConfiguration.data(
            template: input, home: URL(fileURLWithPath: "/Users/New User"),
            bundle: URL(fileURLWithPath: "/Users/New User/Applications/Corptie.app")
        )
        let plist = try XCTUnwrap(PropertyListSerialization.propertyList(from: output, format: nil) as? [String: Any])
        XCTAssertEqual(plist["ProgramArguments"] as? [String], ["/Users/New User/Applications/Corptie.app/Contents/Resources/corptie-backend-launch.sh"])
        XCTAssertEqual(plist["StandardOutPath"] as? String, "/dev/null")
        XCTAssertEqual(plist["StandardErrorPath"] as? String, "/dev/null")
        let environment = try XCTUnwrap(plist["EnvironmentVariables"] as? [String: String])
        XCTAssertEqual(environment["CORPTIE_DEFAULT_WORKSPACE"], "/Users/New User/corptie")
        XCTAssertEqual(environment["CORPTIE_BACKEND_BUILD_ID"], "build-123")
        XCTAssertEqual(environment["CORPTIE_BACKEND_PORT"], "47321")
        XCTAssertEqual(plist["RunAtLoad"] as? Bool, false)
        XCTAssertEqual(plist["KeepAlive"] as? Bool, false)
        XCTAssertFalse(String(decoding: output, as: UTF8.self).contains("/Users/builder"))
        // Repeated starts must not rewrite the job and revoke its running state.
        XCTAssertEqual(output, try BackendLaunchAgentConfiguration.data(
            template: output, home: URL(fileURLWithPath: "/Users/New User"),
            bundle: URL(fileURLWithPath: "/Users/New User/Applications/Corptie.app")
        ))
    }

    func testSelectedVolumeImportsClientDataOnceWithoutCopyingCredentials() throws {
        let files = FileManager.default
        let home = files.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? files.removeItem(at: home) }
        let support = home.appendingPathComponent("support")
        let legacy = support.appendingPathComponent("Corptie")
        let root = home.appendingPathComponent("disk")
        try files.createDirectory(at: legacy.appendingPathComponent("security"), withIntermediateDirectories: true)
        try files.createDirectory(at: legacy.appendingPathComponent("ComposerDrafts"), withIntermediateDirectories: true)
        let pointer = legacy.appendingPathComponent("data-root.json")
        try JSONEncoder().encode(["dataRoot": root.path]).write(to: pointer)
        XCTAssertThrowsError(try MacStorageMigration.prepare(support: support, home: home))
        XCTAssertFalse(files.fileExists(atPath: home.appendingPathComponent(".corptie").path))
        try files.createDirectory(at: root, withIntermediateDirectories: true)
        let draft = "ComposerDrafts/example"
        try Data("original".utf8).write(to: legacy.appendingPathComponent(draft))
        let client = try MacStorageMigration.prepare(support: support, home: home)
        XCTAssertEqual(client.path, root.appendingPathComponent("clients/macos").path)
        XCTAssertEqual(try Data(contentsOf: client.appendingPathComponent(draft)), Data("original".utf8))
        XCTAssertFalse(files.fileExists(atPath: client.appendingPathComponent("security").path))
        try Data("changed".utf8).write(to: client.appendingPathComponent(draft))
        _ = try MacStorageMigration.prepare(support: support, home: home)
        XCTAssertEqual(try Data(contentsOf: client.appendingPathComponent(draft)), Data("changed".utf8))
    }

    func testMovedDraftUsesCurrentDirectoryAndRemovalPreservesSharedAttachment() async throws {
        let files = FileManager.default
        let home = files.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? files.removeItem(at: home) }
        let drafts = home.appendingPathComponent("drafts")
        let old = home.appendingPathComponent("previous")
        let store = ComposerDraftImageStore(directory: drafts)
        let id = UUID()
        let file = id.uuidString + ".png"
        let thumbnail = id.uuidString + ".thumbnail.png"
        let image = ComposerDraftImage(local: .init(id: id, fileURL: old.appendingPathComponent(file),
            thumbnailURL: old.appendingPathComponent(thumbnail), byteLength: 3))
        for session in ["one", "two"] {
            try await store.save(.init(text: "ok", images: [image]), sessionID: session)
        }
        for name in [file, thumbnail] { try Data([1,2,3]).write(to: drafts.appendingPathComponent(name)) }
        let loaded = try await store.load(sessionID: "one")
        XCTAssertEqual(loaded?.images.first?.local?.fileURL.path, drafts.appendingPathComponent(file).path)
        try await store.removeDraft(sessionID: "one")
        try await store.removeDraft(sessionID: "one") // DELETE response and SessionDeleted can both arrive.
        XCTAssertTrue(files.fileExists(atPath: drafts.appendingPathComponent(file).path))
        try await store.removeDraft(sessionID: "two")
        XCTAssertEqual(try files.contentsOfDirectory(atPath: drafts.path), [])
    }
}
