import Darwin
import Foundation

enum ProductionInstanceLock {
    // Leave the descriptor open until process exit. Quit and crash both release
    // the lock. Keeping the file in place makes all contenders lock one inode.
    static func acquire(in directory: URL) throws -> Bool {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let path = directory.appendingPathComponent("production-app.lock").path
        let descriptor = open(path, O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard descriptor >= 0 else {
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
        }
        if flock(descriptor, LOCK_EX | LOCK_NB) == 0 { return true }
        let code = errno
        close(descriptor)
        if code == EWOULDBLOCK { return false }
        throw NSError(domain: NSPOSIXErrorDomain, code: Int(code))
    }
}
