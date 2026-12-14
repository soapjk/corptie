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
    typealias Fetch = @Sendable (URLRequest) async throws -> (Data, URLResponse)
    private static let endpoint = URL(string: "https://api.github.com/repos/soapjk/corptie/releases/latest")!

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

    static func fetch(_ request: URLRequest) async throws -> (Data, URLResponse) {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.urlCredentialStorage = nil
        configuration.timeoutIntervalForResource = 20
        let session = URLSession(configuration: configuration)
        defer { session.finishTasksAndInvalidate() }
        return try await session.data(for: request)
    }

    static func latest(using fetch: Fetch) async throws -> MacReleaseVersion {
        var request = URLRequest(url: endpoint, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        request.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
        request.setValue("Corptie", forHTTPHeaderField: "User-Agent")
        let (data, response) = try await fetch(request)
        guard let http = response as? HTTPURLResponse, http.statusCode == 200, http.url == endpoint else {
            throw URLError(.badServerResponse)
        }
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
