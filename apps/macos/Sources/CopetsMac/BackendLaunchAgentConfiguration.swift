import Foundation

enum BackendLaunchAgentConfiguration {
    static func data(template: Data, home: URL, bundle: URL) throws -> Data {
        guard var plist = try PropertyListSerialization.propertyList(from: template, format: nil) as? [String: Any] else {
            throw CocoaError(.propertyListReadCorrupt)
        }
        var environment = plist["EnvironmentVariables"] as? [String: String] ?? [:]
        environment["CORPTIE_DEFAULT_WORKSPACE"] = home.appendingPathComponent("corptie").path
        plist["EnvironmentVariables"] = environment
        plist["ProgramArguments"] = [bundle.appendingPathComponent("Contents/Resources/corptie-backend-launch.sh").path]
        // The backend opens rotating logs after resolving the selected volume.
        plist["StandardOutPath"] = "/dev/null"
        plist["StandardErrorPath"] = "/dev/null"
        return try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0)
    }
}
