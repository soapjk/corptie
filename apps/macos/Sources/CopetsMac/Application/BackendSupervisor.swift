import AppKit
import Combine
import os
import QuartzCore
import SwiftUI
import UserNotifications

@MainActor
enum CorptieBackendSupervisor {
    private static let productionQueue = DispatchQueue(label: "com.corptie.backend.launch")
    nonisolated private static let label = "com.corptie.backend"
    private static var starting = false
    private static var developmentBackendProcess: Process?
    private static var developmentBackendLogHandle: FileHandle?

    static func ensureBackendStarted() {
        if CorptieAppEnvironment.isDevelopment {
            startDevelopmentBackendBestEffort()
        } else {
            ensureProductionBackendStarted()
        }
    }

    static func ensureProductionBackendStarted(recovery: Bool = false) {
        guard CorptieAppEnvironment.canManageProductionBackend else {
            return
        }
        guard let bundledPlist = Bundle.main.url(forResource: label, withExtension: "plist") else {
            return
        }

        guard !starting else { return }
        starting = true
        productionQueue.async {
            // A retry may overlap a slow startup or a migration. Never
            // replace a registered job or its configuration in that case.
            if recovery, isLaunchAgentLoaded() {
                _ = try? runLaunchctl(["kickstart", "gui/\(getuid())/\(label)"])
            } else {
                startProductionJob(bundledPlist: bundledPlist)
            }
            Task { @MainActor in starting = false }
        }
    }

    nonisolated private static func startProductionJob(bundledPlist: URL) {
        do {
            let fileManager = FileManager.default
            let launchAgentsDir = fileManager.homeDirectoryForCurrentUser
                .appendingPathComponent("Library", isDirectory: true)
                .appendingPathComponent("LaunchAgents", isDirectory: true)
            let backendLogDir = fileManager.homeDirectoryForCurrentUser
                .appendingPathComponent("Library", isDirectory: true)
                .appendingPathComponent("Logs", isDirectory: true)
                .appendingPathComponent("Corptie", isDirectory: true)
            let installedPlist = launchAgentsDir.appendingPathComponent("\(label).plist")

            try fileManager.createDirectory(at: launchAgentsDir, withIntermediateDirectories: true)
            // launchd opens StandardOutPath/StandardErrorPath before executing
            // the bundled launcher, so the parent directory must already exist.
            try fileManager.createDirectory(at: backendLogDir, withIntermediateDirectories: true)
            let launchAgentData = try BackendLaunchAgentConfiguration.data(
                template: Data(contentsOf: bundledPlist),
                home: fileManager.homeDirectoryForCurrentUser,
                bundle: Bundle.main.bundleURL
            )
            if (try? Data(contentsOf: installedPlist)) != launchAgentData {
                _ = try? runLaunchctl(["bootout", "gui/\(getuid())", installedPlist.path])
                try launchAgentData.write(to: installedPlist, options: .atomic)
            }

            if !isLaunchAgentLoaded() {
                try runLaunchctl(["bootstrap", "gui/\(getuid())", installedPlist.path])
            }
            // The installed job is deliberately neither RunAtLoad nor
            // KeepAlive. Opening Corptie is the sole production start signal.
            try runLaunchctl(["kickstart", "gui/\(getuid())/\(label)"])
        } catch {
            NSLog("Corptie backend startup failed: \(error.localizedDescription)")
        }
    }

    static func stopProductionBackend() throws {
        guard CorptieAppEnvironment.canManageProductionBackend else { return }
        try productionQueue.sync {
            if isLaunchAgentLoaded() { try runLaunchctl(["bootout", "gui/\(getuid())/\(label)"]) }
        }
    }

    static func stopDevelopmentBackendBestEffort() {
        guard CorptieAppEnvironment.isDevelopment else { return }
        stopDevelopmentBackend()
    }

    private static func startDevelopmentBackendBestEffort() {
        do {
            try startDevelopmentBackend()
        } catch {
            NSLog("Corptie Development backend startup failed: \(error.localizedDescription)")
        }
    }

    private static func startDevelopmentBackend() throws {
        if developmentBackendProcess?.isRunning == true {
            return
        }
        guard let configuration = CorptieAppEnvironment.developmentBackendConfiguration else {
            throw BackendSupervisorError.developmentConfigurationUnavailable
        }

        let fileManager = FileManager.default
        try fileManager.createDirectory(
            at: configuration.logURL.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        if !fileManager.fileExists(atPath: configuration.logURL.path) {
            guard fileManager.createFile(atPath: configuration.logURL.path, contents: nil) else {
                throw BackendSupervisorError.developmentLogUnavailable
            }
        }
        let logHandle = try FileHandle(forWritingTo: configuration.logURL)
        try logHandle.seekToEnd()

        let process = Process()
        process.executableURL = configuration.launcherURL
        process.environment = ProcessInfo.processInfo.environment
        process.standardOutput = logHandle
        process.standardError = logHandle
        do {
            try process.run()
        } catch {
            try? logHandle.close()
            throw error
        }
        developmentBackendProcess = process
        developmentBackendLogHandle = logHandle
    }

    private static func stopDevelopmentBackend() {
        if let process = developmentBackendProcess, process.isRunning {
            process.terminate()
            process.waitUntilExit()
        }
        developmentBackendProcess = nil
        try? developmentBackendLogHandle?.close()
        developmentBackendLogHandle = nil
    }

    static func restartBackendForDataRootMigration() async throws {
        var request = URLRequest(
            url: CorptieAppEnvironment.backendBaseURL.appending(path: "internal/backend/data-root-restart")
        )
        request.httpMethod = "POST"
        let (_, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse, http.statusCode == 202 else {
            throw BackendSupervisorError.restartNotAccepted
        }
        if CorptieAppEnvironment.canManageProductionBackend {
            try runLaunchctl(["kickstart", "-k", "gui/\(getuid())/\(label)"])
            return
        }
        guard CorptieAppEnvironment.isDevelopment else {
            throw BackendSupervisorError.restartUnavailable
        }
        try restartDevelopmentBackend()
    }

    static func ensureBackendRunningForPendingDataRootMigration() async throws {
        if CorptieAppEnvironment.canManageProductionBackend {
            ensureProductionBackendStarted()
            await withCheckedContinuation { continuation in
                productionQueue.async { continuation.resume() }
            }
            return
        }
        guard CorptieAppEnvironment.isDevelopment else {
            throw BackendSupervisorError.restartUnavailable
        }
        try restartDevelopmentBackend()
    }

    private static func restartDevelopmentBackend() throws {
        stopDevelopmentBackend()
        try startDevelopmentBackend()
    }

    nonisolated private static func isLaunchAgentLoaded(_ serviceLabel: String = label) -> Bool {
        (try? runLaunchctl(["print", "gui/\(getuid())/\(serviceLabel)"])) != nil
    }

    @discardableResult
    nonisolated private static func runLaunchctl(_ arguments: [String]) throws -> String {
        let process = Process()
        let output = Pipe()
        let errorOutput = Pipe()
        process.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        process.arguments = arguments
        process.standardOutput = output
        process.standardError = errorOutput
        try process.run()
        process.waitUntilExit()

        let stdout = String(data: output.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
        let stderr = String(data: errorOutput.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
        guard process.terminationStatus == 0 else {
            throw BackendSupervisorError.launchctlFailed(arguments.joined(separator: " "), stderr.isEmpty ? stdout : stderr)
        }
        return stdout
    }

    enum BackendSupervisorError: LocalizedError {
        case launchctlFailed(String, String)
        case restartUnavailable
        case restartNotAccepted
        case developmentConfigurationUnavailable
        case developmentLogUnavailable

        var errorDescription: String? {
            switch self {
            case let .launchctlFailed(command, output):
                return "launchctl \(command) failed: \(output)"
            case .restartUnavailable:
                return "This Corptie host cannot restart the Backend."
            case .restartNotAccepted:
                return "The Backend did not accept the controlled restart."
            case .developmentConfigurationUnavailable:
                return "The App-owned Development backend configuration is unavailable."
            case .developmentLogUnavailable:
                return "The App-owned Development backend log is unavailable."
            }
        }
    }
}

enum CorptiePermissionManager {
    @MainActor
    static func openFullDiskAccessSettings() {
        let candidateURLs: [URL] = [
            URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles")!,
            URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy")!,
            URL(fileURLWithPath: "/System/Library/PreferencePanes/Security.prefPane")
        ]

        for url in candidateURLs {
            if NSWorkspace.shared.open(url) {
                break
            }
        }
    }
}

extension CorptieBackendSupervisor {
    // Start after first connectivity. A live service must never be killed on a
    // probe timeout: it may own an active turn or a database migration.
    static func monitorHealth() async {
        guard CorptieAppEnvironment.canManageProductionBackend else { return }
        let service = "gui/\(getuid())/\(label)"
        var recovery = BackendExitRecovery()
        var misses = 0
        while !Task.isCancelled {
            do {
                try await Task.sleep(for: .seconds(15))
                let health: BackendHealthSnapshot = try await FirstRunSetupAPI.request(.health)
                recovery.recordHealth(health)
                misses = 0
            } catch {
                guard !Task.isCancelled else { return }
                misses += 1
                let job = await Task.detached(priority: .utility) {
                    try? runLaunchctl(["print", service])
                }.value
                guard !Task.isCancelled else { return }
                if recovery.shouldRestartAfterMiss(job: job) {
                    // Serialize with Quit. Never bootstrap a removed job or kill
                    // a service that has already restarted since the probe.
                    productionQueue.async {
                        do { try runLaunchctl(["kickstart", service]) }
                        catch { NSLog("Corptie backend recovery failed: \(error.localizedDescription)") }
                    }
                }
                if misses == 3 { _ = await captureDiagnostics() }
            }
        }
    }

    static func captureDiagnostics() async -> String {
        guard CorptieAppEnvironment.canManageProductionBackend else { return "service=development" }
        return await Task.detached(priority: .utility) {
            let service = "gui/\(getuid())/\(label)"
            var report = "time=\(Date().ISO8601Format())\nservice=\(label)\n"
            let job = try? runLaunchctl(["print", service])
            if let pid = job?.split(separator: "\n").compactMap({ line -> Int32? in
                let parts = line.split(whereSeparator: \.isWhitespace)
                guard parts.count == 3, parts[0] == "pid", parts[1] == "=" else { return nil }
                return Int32(parts[2])
            }).first, pid > 1 {
                report += "pid=\(pid)\n"
                let metrics = diagnosticOutput("/bin/ps", ["-p", String(pid), "-o", "etime=,%cpu=,rss=,state="])
                report += "elapsed cpu% rssKiB state\n" + metrics
                let sample = diagnosticOutput("/usr/bin/sample", [String(pid), "1", "10", "-file", "/dev/stdout"])
                // Omit image paths, addresses, process arguments and raw logs.
                let frames = sample.split(separator: "\n").filter {
                    $0.contains("  (in ") && !$0.contains("/") && !$0.contains("@")
                }.prefix(120).map { String($0.prefix(180)) }
                report += frames.isEmpty ? "sample=unavailable" : frames.joined(separator: "\n")
            } else {
                report += job == nil ? "launchAgent=unavailable" : "launchAgent=inactive"
            }
            let directory = FileManager.default.homeDirectoryForCurrentUser
                .appendingPathComponent("Library/Logs/Corptie")
            let log = directory.appendingPathComponent("backend.err.log")
            if let handle = try? FileHandle(forReadingFrom: log) {
                defer { try? handle.close() }
                if let end = try? handle.seekToEnd() {
                    try? handle.seek(toOffset: end > 65536 ? end - 65536 : 0)
                    if let bytes = try? handle.read(upToCount: 65536) {
                        report += "\n" + diagnosticEvents(bytes)
                    }
                }
            }
            let url = directory.appendingPathComponent("last-backend-stall.log")
            do { try Data(report.utf8).write(to: url, options: .atomic) }
            catch { report += "\nlog=unavailable" }
            return report
        }.value
    }

    // Restrict the copied report to numeric observations and known stage
    // tokens. Other stderr lines may contain user data or filesystem paths.
    nonisolated static func diagnosticEvents(_ data: Data) -> String {
        let tags = ["[backend-event-loop-delay]", "[backend-stall]", "[backend-startup]"]
        return String(decoding: data, as: UTF8.self).split(separator: "\n").compactMap { line -> String? in
            guard let tag = tags.first(where: { line.hasPrefix($0 + " ") }),
                  let event = try? JSONSerialization.jsonObject(with: Data(line.dropFirst(tag.count + 1).utf8)) as? [String: Any]
            else { return nil }
            var fields = [tag]
            for key in ["eventLoopDelayMs", "queueWaitMs", "stalledMs", "elapsedMs"] {
                if let value = event[key] as? Int { fields.append("\(key)=\(value)") }
            }
            if let stage = event["stage"] as? String, stage.hasSuffix(".stalled"),
               stage.range(of: #"^[a-zA-Z0-9.]{1,64}$"#, options: .regularExpression) != nil {
                fields.append(stage)
            }
            if let workers = event["workers"] as? [[String: Any]] {
                for worker in workers.prefix(16) {
                    guard let method = worker["method"] as? String,
                          method.range(of: #"^[a-zA-Z0-9_]{1,96}$"#, options: .regularExpression) != nil,
                          let elapsed = worker["elapsedMs"] as? Int else { continue }
                    fields.append("\(method) elapsedMs=\(elapsed) queueDepth=\(worker["queueDepth"] as? Int ?? 0)")
                }
            }
            return fields.count > 1 ? fields.joined(separator: " ") : nil
        }.suffix(8).joined(separator: "\n")
    }

    nonisolated private static func diagnosticOutput(_ executable: String, _ arguments: [String]) -> String {
        let process = Process()
        let pipe = Pipe()
        process.executableURL = URL(fileURLWithPath: executable)
        process.arguments = arguments
        process.standardOutput = pipe
        process.standardError = FileHandle.nullDevice
        do { try process.run() } catch { return "" }
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        return String(decoding: data, as: UTF8.self)
    }
}
