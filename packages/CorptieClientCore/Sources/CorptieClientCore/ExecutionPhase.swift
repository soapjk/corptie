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
    public var calls = 0
    public var failureReason: String?
    public var current: String?

    public static func project(_ steps: [ConversationExecutionStep]) -> [Self] {
        var phases: [Self] = []
        for (index, step) in steps.enumerated() {
            let category = step.phaseCategory
            if phases.last?.category != category || step.isCommentary ||
                (index > 0 && steps[index - 1].isCommentary) {
                phases.append(Self(id: step.id, category: category, range: index..<index))
            }
            let last = phases.count - 1
            if step.isToolCall { phases[last].calls += 1 }
            phases[last].range = phases[last].range.lowerBound..<(index + 1)
            if step.state == .running { phases[last].current = step.title }
            if step.state == .failed {
                phases[last].failures += 1
                phases[last].failureReason = step.tool?.checklist?.errorCode ?? String((step.tool?.result ?? step.detail ?? step.title).prefix(100))
            }
        }
        return phases
    }

    public func label(first: ConversationExecutionStep, language: String) -> String {
        let zh = language.hasPrefix("zh")
        if range.count == 1, first.tool?.checklist != nil {
            return ExecutionToolLabel(action: first, live: true, language: language).title
        }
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
        if tool?.checklist != nil { return nil }
        switch phaseCategory {
        case .command, .think: return nil
        default: return title
        }
    }

    public var isCommand: Bool { phaseCategory == .command }

    public var isStatusOnly: Bool { sourceType == "contextCompaction" && detail?.isEmpty != false }

    public var isToolCall: Bool {
        !isCommentary && (tool != nil || changeSet != nil || ClientMessage.isToolType(sourceType)
            || sourceType == "imageView" || sourceType == "collabAgentToolCall" || sourceType == "collabToolCall")
    }

    var toolName: String {
        guard let name = tool?.name else { return "" }
        if !name.contains(".") && !name.contains("__") { return name.lowercased() }
        let local = name.split(separator: ".").last.map(String.init) ?? name
        return (local.components(separatedBy: "__").last ?? local).lowercased()
    }

    var phaseCategory: ExecutionPhase.Category {
        if subagent != nil { return .collaborate }
        if changeSet != nil { return .edit }
        if plan != nil || tool?.checklist != nil { return .plan }
        if let tool, tool.gateway == true { return tool.name == "corptie_verification" ? .verify : .tool(tool.name) }
        if sourceType == "commandExecution" { return .command }
        switch toolName {
        case "read", "read_file", "grep", "glob", "search", "web_search", "corptie_project_code_read", "corptie_project_code_search": return .read
        case "apply_patch", "edit", "write", "edit_file", "write_file": return .edit
        case "bash", "exec_command", "shell_command", "shell", "terminal": return .command
        case "run_tests", "corptie_verification": return .verify
        default: break
        }
        switch sourceType {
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
        if phases.count > 6 && !phases.contains(where: { $0.calls > 0 }) { firstVisible = phases[phases.count - 4].id }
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

/// The two native lists render the same disclosure tree. Keep only indices
/// into the step array, so opening a group never copies its tool payloads.
public struct ExecutionPhaseSections: RandomAccessCollection {
    public struct Element: Identifiable {
        public let id: String
        public let label: ExecutionToolLabel?
        public let expanded: Bool
        public let nested: Bool
        public let visibleSteps: Range<Int>
        /// In a compact list a run is one scrollable view, not one timeline row per call.
        public fileprivate(set) var members: Range<Int>? = nil

        public func toggle(in disclosure: inout ExecutionPhaseDisclosure) {
            if id == "earlier" { disclosure.showEarlier() } else { disclosure.toggle(id) }
        }
    }

    private let rows: [Element]

    public init(steps: [ConversationExecutionStep], phases: [ExecutionPhase], layout: ConversationProcessLayout,
                disclosure: ExecutionPhaseDisclosure, live: Bool, language: String, compact: Bool = false) {
        var result: [Element] = []
        let hidden = disclosure.hiddenCount(in: phases)
        if hidden > 0 {
            let title = disclosure.earlierLabel(in: phases, language: language)
            result.append(.init(id: "earlier", label: .init(earlier: title), expanded: false,
                                nested: false, visibleSteps: 0..<0))
        }
        let start = hidden > 0 ? phases[hidden].range.lowerBound : 0
        func content(_ index: Int, nested: Bool = false) {
            result.append(.init(id: "body/" + steps[index].id, label: nil, expanded: false,
                                nested: nested, visibleSteps: index..<(index + 1)))
        }
        func button(_ range: Range<Int>, nested: Bool, ordinal: Int? = nil) -> Bool {
            let id = (range.count > 1 ? "group/" : "item/") + steps[range.lowerBound].id
            let first = steps[range.lowerBound]
            let open = !first.isStatusOnly && disclosure.expanded.contains(id)
            let label = first.isToolCall && range.count == 1
                ? ExecutionToolLabel(action: first, live: live, language: language, ordinal: ordinal)
                : ExecutionToolLabel(steps[range], live: live, language: language, compact: compact)
            let single = compact && range.count == 1 && first.isToolCall
            result.append(.init(id: id, label: label, expanded: open, nested: nested,
                                visibleSteps: 0..<0, members: single ? range : nil))
            return open && !single
        }
        func calls(_ range: Range<Int>, nested: Bool) {
            if range.count == 1 { content(range.lowerBound); return }
            if compact {
                result.append(.init(id: "members/" + steps[range.lowerBound].id, label: nil,
                                    expanded: false, nested: false, visibleSteps: 0..<0, members: range))
                return
            }
            for index in range where button(index..<(index + 1), nested: nested, ordinal: index - range.lowerBound + 1) {
                content(index, nested: nested)
            }
        }
        if layout == .tools {
            // The enclosing row already displays the summary.
            if layout.hasDetails(steps: steps, failureDetail: nil), start < steps.count {
                calls(start..<steps.count, nested: true)
            }
        } else {
            var index = start
            while index < steps.count {
                if steps[index].isCommentary {
                    content(index)
                    index += 1
                    continue
                }
                let first = index
                index += 1
                if steps[first].sourceType != "contextCompaction" {
                    while index < steps.count && !steps[index].isCommentary && steps[index].sourceType != "contextCompaction" {
                        index += 1
                    }
                }
                if button(first..<index, nested: false) { calls(first..<index, nested: true) }
            }
        }
        rows = result
    }

    public var startIndex: Int { rows.startIndex }
    public var endIndex: Int { rows.endIndex }
    public subscript(position: Int) -> Element { rows[position] }
}
