import Foundation

/// A snapshot for a single options response. Selection changes do not rescan
/// the branch list or mix head OIDs from different repositories.
public struct ClientProjectMaintenanceDraft: Sendable {
    public let options: ClientProjectGitOptions
    public let portTargets: [ClientProjectGitOptions.Branch]
    public let portSources: [String]
    private let byName: [String: ClientProjectGitOptions.Branch]
    private let remoteRefs: Set<String>
    private let byRemote: [String: [String]]
    public var trackingBranches: [String] { byRemote[remote] ?? [] }

    public var mode: ClientProjectMaintenance.Mode = .local { didSet { confirmPublish = false } }
    public var local: String
    public var base: String { didSet { confirmPublish = false } }
    public var newBranch = "" { didSet { confirmPublish = false } }
    public var remote: String { didSet { confirmPublish = false } }
    public var trackingRef: String {
        didSet { trackingName = trackingSource?.branch ?? "" }
    }
    public var trackingName = ""
    public var confirmPublish = false

    public init(options: ClientProjectGitOptions) {
        self.options = options
        let localBranches = Dictionary(options.branches.map { ($0.name, $0) }, uniquingKeysWith: { first, _ in first })
        byName = localBranches
        remoteRefs = Set(options.remoteBranches)
        let remotes = options.remotes.sorted { $0.count > $1.count }
        byRemote = Dictionary(grouping: options.remoteBranches) { ref in
            remotes.first { ref.hasPrefix($0 + "/") } ?? ""
        }
        portTargets = options.branches.filter { $0.owner?.isEmpty == false && $0.name != options.maintenanceBranch }
        var sources = [String]()
        if let maintenance = options.maintenanceBranch { sources.append(maintenance) }
        let tasks = Set(options.taskBranches ?? [])
        sources += options.branches.compactMap { tasks.contains($0.name) && $0.name != options.maintenanceBranch ? $0.name : nil }
        portSources = sources
        let current = options.currentBranch ?? ""
        local = localBranches[current]?.available == true && current != options.maintenanceBranch ? current : ""
        base = options.maintenanceBranch ?? options.currentBranch ?? options.branches.first?.name ?? ""
        remote = options.remotes.contains("origin") ? "origin" : (options.remotes.first ?? "")
        trackingRef = ""
    }

    private var trackingSource: (remote: String, branch: String)? {
        guard remoteRefs.contains(trackingRef),
              let remote = options.remotes.filter({ trackingRef.hasPrefix($0 + "/") }).max(by: { $0.count < $1.count })
        else { return nil }
        let branch = String(trackingRef.dropFirst(remote.count + 1))
        guard !branch.isEmpty, branch != "HEAD" else { return nil }
        return (remote, branch)
    }

    public func isExisting(_ name: String) -> Bool { byName[name] != nil }
    public func canPort(to name: String) -> Bool {
        name != options.maintenanceBranch && byName[name]?.owner?.isEmpty == false
    }
    public var publishDestinationExists: Bool { remoteRefs.contains(remote + "/" + newBranch) }

    public static func isShortName(_ name: String) -> Bool {
        guard !name.isEmpty, name != "HEAD", !name.hasPrefix("refs/"), !name.hasPrefix("-"),
              !name.hasPrefix("task/"), !name.hasPrefix("integration/"),
              !name.hasSuffix("."), !name.contains(".."), !name.contains("@{"),
              name.rangeOfCharacter(from: .whitespacesAndNewlines.union(.controlCharacters)
                .union(CharacterSet(charactersIn: "~^:?*[\\"))) == nil else { return false }
        return name.split(separator: "/", omittingEmptySubsequences: false).allSatisfy {
            !$0.isEmpty && !$0.hasPrefix(".") && !$0.hasSuffix(".lock")
        }
    }

    public var maintenance: ClientProjectMaintenance? {
        guard options.git else { return nil }
        switch mode {
        case .local:
            guard let start = byName[local], start.available, local != options.maintenanceBranch else { return nil }
            return .init(mode: .local, branch: local, expectedHead: start.headOid)
        case .remote:
            guard let source = trackingSource, Self.isShortName(trackingName), !isExisting(trackingName) else { return nil }
            return .init(mode: .remote, branch: trackingName, remote: source.remote, remoteBranch: source.branch,
                         expectedHead: options.remoteTips?[trackingRef])
        case .create, .publish:
            guard let start = byName[base], !start.headOid.isEmpty, !base.hasPrefix("task/"), !base.hasPrefix("integration/"),
                  Self.isShortName(newBranch), !isExisting(newBranch) else { return nil }
            if mode == .publish {
                guard confirmPublish, options.remotes.contains(remote), !publishDestinationExists else { return nil }
                return .init(mode: .publish, branch: newBranch, remote: remote, remoteBranch: newBranch,
                             base: base, expectedHead: start.headOid, confirmPublish: true)
            }
            return .init(mode: .create, branch: newBranch, base: base, expectedHead: start.headOid)
        }
    }
}

/// A title never replaces the raw Git binding used by delivery and Git settings.
public struct ClientProjectTitle: Hashable, Sendable {
    public let name: String
    public let badge: String?

    public init(_ name: String, maintenanceBranch: String? = nil, maintenanceBranchIsMain: Bool? = nil) {
        self.name = name
        // A missing or unconfirmed classification must not silently hide a known target.
        badge = maintenanceBranchIsMain == true || maintenanceBranch?.isEmpty != false ? nil : maintenanceBranch
    }

    /// Plain text for confirmations, search and system controls that only accept a String.
    public var plainText: String {
        guard let badge else { return name }
        return "\(name) (\(badge))"
    }
}

public protocol ClientProjectNaming {
    var name: String { get }
    var maintenanceBranch: String? { get }
    var maintenanceBranchIsMain: Bool? { get }
}

public extension ClientProjectNaming {
    var projectTitle: ClientProjectTitle {
        ClientProjectTitle(name, maintenanceBranch: maintenanceBranch, maintenanceBranchIsMain: maintenanceBranchIsMain)
    }

    var displayName: String { projectTitle.plainText }
}

public struct ClientProjectBranch: Equatable, Sendable {
    public let name: String
    public let isMain: Bool

    public init(name: String, isMain: Bool) {
        self.name = name
        self.isMain = isMain
    }
}
