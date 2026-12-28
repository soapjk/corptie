import Foundation

/// A contiguous run in the authoritative step order. Ranges avoid copying tool output.
public struct ExecutionPhase: Identifiable, Sendable {
    public enum Category: Hashable, Sendable {
        case read, edit, command, verify, collaborate, plan, think, tool(String), other(String)

        func label(chinese: Bool) -> String {
            switch self {
            case .read: chinese ? "查找与读取" : "Search and read"
            case .edit: chinese ? "修改文件" : "Edit files"
            case .command: chinese ? "运行命令" : "Run commands"
            case .verify: chinese ? "运行验证" : "Run checks"
            case .collaborate: chinese ? "协作" : "Collaboration"
            case .plan: chinese ? "更新计划" : "Update plan"
            case .think: chinese ? "分析" : "Analysis"
            case .tool(let name), .other(let name): name
            }
        }
    }

    public let id: String
    public let category: Category
    public var range: Range<Int>
    public var failures = 0
    public var failureReason: String?
    public var current: String?

    public static func project(_ steps: [ConversationExecutionStep]) -> [Self] {
        var phases: [Self] = []
        for (index, step) in steps.enumerated() {
            let category = step.phaseCategory
            if phases.last?.category != category {
                phases.append(Self(id: step.id, category: category, range: index..<index))
            }
            let last = phases.count - 1
            phases[last].range = phases[last].range.lowerBound..<(index + 1)
            if step.state == .running { phases[last].current = step.title }
            if step.state == .failed {
                phases[last].failures += 1
                phases[last].failureReason = String((step.tool?.result ?? step.detail ?? step.title).prefix(100))
            }
        }
        return phases
    }

    public func label(first: ConversationExecutionStep, language: String) -> String {
        let zh = language.hasPrefix("zh")
        let showTitle = range.count == 1 && category != .command
        var parts = [showTitle ? first.title : category.label(chinese: zh)]
        if range.count > 1 { parts.append(zh ? "\(range.count) 步" : "\(range.count) steps") }
        if let current {
            parts.append(zh ? "进行中" : "Running")
            if category != .command && current != parts.first { parts.append(current) }
        }
        if failures > 0 {
            parts.append(zh ? "\(failures) 项失败" : "\(failures) failed")
            if let failureReason, !failureReason.isEmpty { parts.append(failureReason) }
        } else if range.count == 1 && first.state == .cancelled { parts.append(zh ? "已停止" : "Stopped") }
        return parts.joined(separator: " · ")
    }
}

extension ConversationExecutionStep {
    /// Command lines and reasoning payloads belong inside the disclosure.
    public var currentActionTitle: String? {
        guard state == .running, !isCommentary else { return nil }
        if let plan {
            return plan.steps.first(where: { $0.status == "inProgress" })?.text
                ?? plan.steps.first(where: { $0.status == "pending" })?.text
        }
        switch phaseCategory {
        case .command, .think: return nil
        default: return title
        }
    }

    fileprivate var phaseCategory: ExecutionPhase.Category {
        if subagent != nil { return .collaborate }
        if changeSet != nil { return .edit }
        if plan != nil { return .plan }
        switch tool?.name.lowercased() {
        case "read", "read_file", "grep", "glob", "search", "web_search": return .read
        case "apply_patch", "edit", "write", "edit_file", "write_file": return .edit
        case "bash", "exec_command", "shell_command", "shell", "terminal": return .command
        case "run_tests", "corptie_verification": return .verify
        default: break
        }
        switch sourceType {
        case "commandExecution": return .command
        case "webSearch", "imageView": return .read
        case "fileChange": return .edit
        case "executionPlan", "plan": return .plan
        case "reasoning": return .think
        case "collabAgentToolCall", "collabToolCall": return .collaborate
        default: return tool.map { .tool($0.name) } ?? .other(title)
        }
    }
}

public struct ExecutionPhaseDisclosure: Equatable, Sendable {
    public private(set) var expanded: Set<String> = []
    public private(set) var firstVisible: String?
    public init(phases: [ExecutionPhase]) {
        if phases.count > 6 { firstVisible = phases[phases.count - 4].id }
    }
    public mutating func showEarlier() { firstVisible = nil }
    public mutating func toggle(_ id: String) {
        if !expanded.insert(id).inserted { expanded.remove(id) }
    }
    public func hiddenCount(in phases: [ExecutionPhase]) -> Int {
        firstVisible.flatMap { id in phases.firstIndex { $0.id == id } } ?? 0
    }
    public func earlierLabel(in phases: [ExecutionPhase], language: String) -> String {
        let n = hiddenCount(in: phases), zh = language.hasPrefix("zh")
        let failures = phases.prefix(n).reduce(0) { $0 + $1.failures }
        let label = zh ? "显示前 \(n) 个阶段" : "Show \(n) earlier phases"
        return failures == 0 ? label : label + (zh ? " · \(failures) 项失败" : " · \(failures) failed")
    }
}

/// A bounded view of the visible phase headings. Step payloads stay in their original array.
public struct ExecutionPhaseSections: RandomAccessCollection {
    public struct Element: Identifiable {
        public let id: String
        public let phaseID: String?
        public let title: String
        public let expanded: Bool
        public let visibleSteps: Range<Int>

        public func toggle(in disclosure: inout ExecutionPhaseDisclosure) {
            if let phaseID { disclosure.toggle(phaseID) } else { disclosure.showEarlier() }
        }
    }

    private let steps: [ConversationExecutionStep]
    private let phases: [ExecutionPhase]
    private let disclosure: ExecutionPhaseDisclosure
    private let language: String
    private let hidden: Int

    public init(steps: [ConversationExecutionStep], phases: [ExecutionPhase],
                disclosure: ExecutionPhaseDisclosure, language: String) {
        self.steps = steps
        self.phases = phases
        self.disclosure = disclosure
        self.language = language
        hidden = disclosure.hiddenCount(in: phases)
    }

    public var startIndex: Int { 0 }
    public var endIndex: Int { phases.count - hidden + (hidden > 0 ? 1 : 0) }

    public subscript(position: Int) -> Element {
        if hidden > 0 && position == 0 {
            return Element(id: "earlier", phaseID: nil, title: disclosure.earlierLabel(in: phases, language: language),
                           expanded: false, visibleSteps: 0..<0)
        }
        let phase = phases[hidden + position - (hidden > 0 ? 1 : 0)]
        let open = disclosure.expanded.contains(phase.id)
        return Element(id: "phase/" + phase.id, phaseID: phase.id,
                       title: phase.label(first: steps[phase.range.lowerBound], language: language),
                       expanded: open, visibleSteps: open ? phase.range : 0..<0)
    }
}
