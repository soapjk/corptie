import Foundation
import XCTest
@testable import CorptieMac

final class ConsoleProjectIconTests: XCTestCase {
    func testWebFrontendIconWithAndWithoutHTMLDeclaration() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let assets = root.appendingPathComponent("web/public")
        try FileManager.default.createDirectory(at: assets, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let source = ConsoleProjectIconSource(avatar: nil, root: root.path)
        let favicon = assets.appendingPathComponent("favicon.svg")
        try Data(#"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><rect width="24" height="24"/></svg>"#.utf8)
            .write(to: favicon)
        let loader = ConsoleProjectIconLoader()
        let conventional = await loader.image(for: source)
        XCTAssertNotNil(conventional)
        XCTAssertTrue(loader.displayedImage(for: source) === conventional)
        XCTAssertNil(loader.displayedImage(for: .init(avatar: nil, root: assets.path)))
        try FileManager.default.moveItem(at: favicon, to: assets.appendingPathComponent("brand.svg"))
        try Data("<link rel='icon' href='/brand.svg'>".utf8).write(to: root.appendingPathComponent("web/index.html"))
        let declared = await ConsoleProjectIconLoader().image(for: source)
        XCTAssertNotNil(declared)
    }

    func testDeclarationFallbackAndCorptieAppIcon() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let source = ConsoleProjectIconSource(avatar: nil, root: root.path)
        let missing = await ConsoleProjectIconLoader().image(for: source)
        XCTAssertNil(missing)
        try Data("<link href='/brand.svg?v=2' rel='icon'>".utf8).write(to: root.appendingPathComponent("index.html"))
        try Data(#"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><rect width="24" height="24" fill="red"/></svg>"#.utf8)
            .write(to: root.appendingPathComponent("brand.svg"))
        let declared = await ConsoleProjectIconLoader().image(for: source)
        XCTAssertNotNil(declared)
        var repo = URL(fileURLWithPath: #filePath)
        for _ in 0..<5 { repo.deleteLastPathComponent() }
        let app = await ConsoleProjectIconLoader().image(for: .init(avatar: nil, root: repo.path))
        XCTAssertNotNil(app)
    }
}
