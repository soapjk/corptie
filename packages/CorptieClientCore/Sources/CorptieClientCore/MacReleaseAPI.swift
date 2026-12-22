import Foundation

/// Public release metadata is fetched without the backend credentials or device cookies.
public enum MacReleaseAPI {
    public typealias Fetch = @Sendable (URLRequest) async throws -> (Data, URLResponse)
    private static let endpoint = URL(string: "https://api.github.com/repos/soapjk/corptie/releases/latest")!

    public static func fetch(_ request: URLRequest) async throws -> (Data, URLResponse) {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.urlCredentialStorage = nil
        configuration.timeoutIntervalForResource = 20
        let session = URLSession(configuration: configuration)
        defer { session.finishTasksAndInvalidate() }
        return try await session.data(for: request)
    }

    public static func latest(using fetch: Fetch) async throws -> Data {
        var request = URLRequest(url: endpoint, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        request.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
        request.setValue("Corptie", forHTTPHeaderField: "User-Agent")
        let (data, response) = try await fetch(request)
        guard let http = response as? HTTPURLResponse, http.statusCode == 200, http.url == endpoint else {
            throw URLError(.badServerResponse)
        }
        return data
    }
}
