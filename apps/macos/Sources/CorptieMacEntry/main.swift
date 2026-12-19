import CorptieMac
import Foundation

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
