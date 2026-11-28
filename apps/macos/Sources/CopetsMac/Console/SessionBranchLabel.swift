import CorptieClientCore
@preconcurrency import Dispatch
import Foundation
import SwiftUI

struct SessionBranchLabel: View {
    let path: String?
    let snapshot: String?
    @State private var observed: Observation?

    private struct Observation {
        let path: String
        let branch: String?
    }

    private static let isLocal = (try? BackendEndpoint(CorptieAppEnvironment.backendBaseURL).isLoopback) == true

    var body: some View {
        let name = observed != nil && observed?.path == path ? observed?.branch : snapshot
        Group {
            if let name { Text(name).font(.caption).foregroundStyle(.secondary) }
            else { Color.clear.frame(width: 0, height: 0) }
        }
        .task(id: path) {
            guard Self.isLocal, let path, path.hasPrefix("/") else { return }
            for await branch in SessionBranchObservation.updates(path: path) {
                guard !Task.isCancelled else { return }
                if observed?.path != path || observed?.branch != branch {
                    observed = Observation(path: path, branch: branch)
                }
            }
        }
    }
}

enum SessionBranchObservation {
    private static let queue = DispatchQueue(label: "corptie.session-branch", qos: .utility)

    static func updates(path: String) -> AsyncStream<String?> {
        AsyncStream(bufferingPolicy: .bufferingNewest(1)) { continuation in
            queue.async {
                guard let head = headFile(at: path) else {
                    continuation.yield(nil)
                    continuation.finish()
                    return
                }
                func publish() {
                    let value = try? String(contentsOf: head, encoding: .utf8)
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                    let prefix = "ref: refs/heads/"
                    continuation.yield(value.flatMap { $0.hasPrefix(prefix) ? String($0.dropFirst(prefix.count)) : nil })
                }
                // Git replaces HEAD atomically. Watch the directory so subsequent
                // checkouts still arrive after HEAD changes inode.
                let fd = open(head.deletingLastPathComponent().path, O_EVTONLY)
                guard fd >= 0 else {
                    publish()
                    continuation.finish()
                    return
                }
                let source = DispatchSource.makeFileSystemObjectSource(fileDescriptor: fd, eventMask: [.write, .delete, .rename], queue: queue)
                source.setEventHandler { publish() }
                source.setCancelHandler { close(fd) }
                source.resume()
                continuation.onTermination = { _ in source.cancel() }
                publish()
            }
        }
    }

    private static func headFile(at path: String) -> URL? {
        var dir = URL(fileURLWithPath: path, isDirectory: true).standardizedFileURL
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: dir.path, isDirectory: &isDirectory), isDirectory.boolValue else { return nil }
        while true {
            let marker = dir.appendingPathComponent(".git")
            if FileManager.default.fileExists(atPath: marker.path, isDirectory: &isDirectory) {
                if isDirectory.boolValue { return marker.appendingPathComponent("HEAD") }
                guard let data = try? String(contentsOf: marker, encoding: .utf8),
                      data.hasPrefix("gitdir: ") else { return nil }
                let target = String(data.dropFirst(8)).trimmingCharacters(in: .newlines)
                return URL(fileURLWithPath: target, relativeTo: dir).standardizedFileURL.appendingPathComponent("HEAD")
            }
            let parent = dir.deletingLastPathComponent()
            guard dir.path != "/", parent.path != dir.path else { return nil }
            dir = parent
        }
    }
}
