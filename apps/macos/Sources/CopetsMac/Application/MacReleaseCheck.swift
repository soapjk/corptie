import CorptieClientCore
import Foundation

/// Public releases use vMAJOR.MINOR.PATCH. Build counters are local to the
/// packaging machine and cannot be compared across independently built apps.
struct MacReleaseVersion: Comparable, Sendable {
    let string: String
    private let components: [Int]

    init?(_ string: String) {
        let parts = string.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 3 else { return nil }
        let numbers = parts.compactMap { Int($0) }
        guard numbers.count == 3, numbers.allSatisfy({ $0 >= 0 }),
              numbers.map(String.init).joined(separator: ".") == string else { return nil }
        self.string = string
        components = numbers
    }

    static func < (lhs: Self, rhs: Self) -> Bool {
        lhs.components.lexicographicallyPrecedes(rhs.components)
    }

    var releasePage: URL {
        URL(string: "https://github.com/soapjk/corptie/releases/tag/v\(string)")!
    }
}

/// Read-only version lookup. The response never supplies a link to open,
/// a signing key, an update feed or bytes to install.
enum MacReleaseCheck {
    private struct Release: Decodable {
        struct Asset: Decodable {
            let name: String
            let state: String
            let size: Int
        }
        let tagName: String
        let draft: Bool
        let prerelease: Bool
        let assets: [Asset]
    }

    static func latest(using fetch: MacReleaseAPI.Fetch) async throws -> MacReleaseVersion {
        let data = try await MacReleaseAPI.latest(using: fetch)
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let release = try decoder.decode(Release.self, from: data)
        guard !release.draft, !release.prerelease, release.tagName.hasPrefix("v"),
              let version = MacReleaseVersion(String(release.tagName.dropFirst())),
              release.assets.contains(where: {
                  $0.state == "uploaded" && $0.size > 0 &&
                  $0.name.hasPrefix("Corptie-Production-\(version.string)-") &&
                  ($0.name.hasSuffix(".dmg") || $0.name.hasSuffix(".pkg"))
              }) else { throw URLError(.cannotParseResponse) }
        return version
    }
}
