import CorptieMac
import Foundation

#if CORPTIE_STUDIO
import Darwin

// Finder launches don't have a development shell. A Studio build must never
// fall through to a default data root or a listener from a different build.
private func configureStudio() throws {
    let bundle = Bundle.main
    guard bundle.bundleIdentifier == "com.corptie.mac.studio",
          let directory = bundle.object(forInfoDictionaryKey: "CorptieStudioDirectory") as? String,
          directory.hasPrefix("/Volumes/"),
          URL(fileURLWithPath: directory).resolvingSymlinksInPath().path == directory,
          let identifier = UUID(uuidString: (directory as NSString).lastPathComponent) else {
        throw CocoaError(.fileReadInvalidFileName)
    }
    let data = directory + "/showcase-studio/data"
    let program = directory + "/start-backend"
    let files = FileManager.default
    guard files.isExecutableFile(atPath: program),
          files.fileExists(atPath: data + "/.showcase-v2-ready"),
          files.fileExists(atPath: data + "/development/database/corptie.sqlite"),
          !files.fileExists(atPath: data + "/.preview-only") else {
        throw CocoaError(.fileNoSuchFile)
    }
    let socketFD = socket(AF_INET, SOCK_STREAM, 0)
    guard socketFD >= 0 else { throw POSIXError(.EADDRNOTAVAIL) }
    defer { close(socketFD) }
    var address = sockaddr_in()
    address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    address.sin_family = sa_family_t(AF_INET)
    address.sin_addr.s_addr = inet_addr("127.0.0.1")
    var size = socklen_t(MemoryLayout<sockaddr_in>.size)
    let bound = withUnsafeMutablePointer(to: &address) { pointer in
        pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            bind(socketFD, $0, size) == 0 && getsockname(socketFD, $0, &size) == 0
        }
    }
    let port = UInt16(bigEndian: address.sin_port)
    guard bound, port > 1024, port != 47321, port != 47322 else { throw POSIXError(.EADDRINUSE) }
    for key in ProcessInfo.processInfo.environment.keys where key.hasPrefix("CORPTIE_") {
        unsetenv(key)
    }
    let values = [
        "CORPTIE_ENV": "development",
        "CORPTIE_HOME": data,
        "CORPTIE_DATA_ROOT": data,
        "CORPTIE_BACKEND_PORT": String(port),
        "CORPTIE_DEVELOPMENT_BACKEND_LAUNCHER": program,
        "CORPTIE_DEVELOPMENT_BACKEND_LOG": directory + "/backend.log",
        "CORPTIE_DEVELOPMENT_PREVIEW_SESSION_ID": "session:showcase-favorites",
        "CORPTIE_USER_DEFAULTS_SUITE": "com.corptie.development.studio." + identifier.uuidString,
        "CORPTIE_PRESENTATION_DATA_DIR": directory + "/client",
        "CORPTIE_MAC_DATA_DIR": directory + "/client"
    ]
    for (key, value) in values {
        guard setenv(key, value, 1) == 0 else { throw POSIXError(.EINVAL) }
    }
}

do {
    try configureStudio()
} catch {
    NSLog("Corptie Studio cannot open its dedicated local installation: %@", error.localizedDescription)
    exit(EX_CONFIG)
}
#endif

// LaunchServices opens redirected output as xpcproxy before the app can ask
// for removable-volume access. Let the development app open its own log.
if Bundle.main.bundleIdentifier == "com.corptie.mac.development",
   let path = ProcessInfo.processInfo.environment["CORPTIE_DEVELOPMENT_APP_LOG"],
   path.hasPrefix("/") {
    let fd = open(path, O_WRONLY | O_APPEND | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
    if fd >= 0 {
        var info = stat()
        if fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG, info.st_uid == getuid() {
            _ = dup2(fd, STDOUT_FILENO)
            _ = dup2(fd, STDERR_FILENO)
        }
        close(fd)
    }
}

CorptieMacLauncher.main()
