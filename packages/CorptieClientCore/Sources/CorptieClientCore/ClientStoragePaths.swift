import Foundation

public enum ClientStoragePaths {
    public static var directory: URL? {
        #if os(macOS)
        if let path = getenv("CORPTIE_MAC_DATA_DIR") {
            return URL(fileURLWithPath: String(cString: path), isDirectory: true)
        }
        #endif
        return nil
    }

    public static var temporaryDirectory: URL {
        directory?.appendingPathComponent("tmp", isDirectory: true) ?? FileManager.default.temporaryDirectory
    }
}
