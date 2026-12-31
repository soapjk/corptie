import Foundation

/// A compact, non-interactive description shared by live rows and replay.
/// Only the expanded detail owns a tool's input and output.
public struct ExecutionToolLabel: Equatable, Sendable {
    public let title: String
    public let symbol: String
    public let preview: String?
    public let running: Bool
    public let failed: Bool
    public private(set) var isAction = false
    public private(set) var isStatusOnly = false
    public private(set) var duration: String?
    public private(set) var exitStatus: String?
    public private(set) var stateLabel: String?

    /// A leaf describes the work itself. Counts only belong to a run header.
    public init(action step: ConversationExecutionStep, live: Bool, language: String, ordinal: Int? = nil) {
        let zh = language.hasPrefix("zh")
        isAction = true
        running = live && step.state == .running
        failed = step.state == .failed
        if failed { stateLabel = zh ? "失败" : "Failed" }
        else if step.state == .cancelled { stateLabel = zh ? "已停止" : "Stopped" }
        else if running { stateLabel = zh ? "执行中" : "Running" }
        if let milliseconds = step.durationMs, milliseconds >= 0 {
            let value = milliseconds < 1000 ? "\(milliseconds) ms" :
                (Double(milliseconds) / 1000).formatted(.number.precision(.fractionLength(0...1))) + (zh ? " 秒" : "s")
            duration = value
        }
        if step.sourceType == "contextCompaction" {
            isStatusOnly = step.isStatusOnly
            symbol = "arrow.down.right.and.arrow.up.left"
            title = running ? (zh ? "正在压缩上下文" : "Compacting context") : (zh ? "上下文压缩" : "Context compaction")
            preview = nil
            if running { stateLabel = nil }
            return
        }
        if let code = step.tool?.exitCode { exitStatus = zh ? "退出码 \(code)" : "Exit \(code)" }
        if let checklist = step.tool?.checklist {
            title = Self.checklistTitle(checklist, state: step.state, running: running, zh: zh)
            symbol = "checklist"
            preview = checklist.errorCode
            if failed { stateLabel = nil }
            return
        }
        var target: String?
        var verb: String
        var icon: String
        switch step.phaseCategory {
        case .command:
            // A single action is also its collapsed header. Show the exit code
            // once, where it stays visible in both states.
            if failed, let code = exitStatus {
                let fallback = (zh ? "命令" : "Command") + (ordinal.map { " \($0)" } ?? "")
                title = Self.commandPreview(step.tool?.input) ?? fallback
                symbol = "terminal"
                preview = code
                exitStatus = nil
                return
            }
            if step.tool?.commandOutcome == "no_matches" {
                title = zh ? "未找到匹配" : "No matches"
                symbol = "magnifyingglass"
                preview = nil
                return
            }
            let prompt = step.tool?.input == nil && step.sourceType == "commandExecution" && step.detail?.hasPrefix("$ ") == true
                ? step.detail.map { String($0.dropFirst(2).prefix(while: { !$0.isNewline })) } : nil
            let parsed = Self.commandAction(step.tool?.input ?? prompt, zh: zh)
            verb = parsed.verb
            icon = parsed.icon
            target = parsed.target
            if target == nil && verb.isEmpty {
                verb = zh ? "命令" : "Command"
                if let ordinal { verb += " \(ordinal)" }
            }
        case .read:
            let search = step.isSearch
            icon = search ? "magnifyingglass" : "doc.text"
            verb = search ? (zh ? "搜索" : "Search") : (zh ? "读取" : "Read")
            if search {
                let fields = Self.json(step.tool?.input)
                target = Self.identifier(fields?["query"] as? String ?? fields?["pattern"] as? String)
            } else { target = Self.fileName(step.tool?.input) }
        case .edit:
            icon = "pencil"
            verb = zh ? "修改" : "Edit"
            target = Self.fileName(step.changeSet?.changes.first?.path ?? step.tool?.input)
            if target == nil { verb = zh ? "修改文件" : "Edit files" }
        case .tool, .verify:
            icon = "wrench.and.screwdriver"
            verb = step.actionName(zh: zh)
        case .think:
            icon = "ellipsis"
            verb = zh ? "分析" : "Analysis"
        default:
            icon = step.subagent == nil ? "list.bullet" : "person.2"
            verb = String(step.title.prefix(80))
        }
        title = verb
        symbol = icon
        preview = target
    }

    private static func checklistTitle(_ data: ConversationToolExecution.Checklist,
                                       state: ConversationExecutionStep.State, running: Bool, zh: Bool) -> String {
        let read = data.action == "get"
        if running { return read ? (zh ? "正在读取清单" : "Reading checklist") : (zh ? "正在更新清单" : "Updating checklist") }
        if state == .failed {
            switch data.errorCode {
            case "CHECKLIST_RESPONSE_LOST": return zh ? "清单更新待确认" : "Checklist update unconfirmed"
            case "CHECKLIST_ITEM_NOT_FOUND": return zh ? "清单事项不存在" : "Checklist item not found"
            case "CHECKLIST_NOT_FOUND": return zh ? "找不到目标清单" : "Checklist not found"
            case "CHECKLIST_PREREQUISITES_PENDING": return zh ? "清单前置事项未完成" : "Checklist prerequisites pending"
            case "CHECKLIST_FIXED_SCOPE": return zh ? "固定清单不能改动范围或顺序" : "Checklist scope and order are fixed"
            default: return read ? (zh ? "清单读取失败" : "Checklist read failed") : (zh ? "清单更新失败" : "Checklist update failed")
            }
        }
        guard state == .completed else { return zh ? "执行清单" : "Checklist" }
        var text = read ? (zh ? "已读取清单" : "Read checklist")
            : (data.unchanged == true ? (zh ? "清单无变化" : "Checklist unchanged") : (zh ? "已更新清单" : "Updated checklist"))
        if data.previousErrorCode != nil { text += zh ? " · 已恢复" : " · Recovered" }
        if let done = data.completedCount, let total = data.totalSteps { text += " · \(done)/\(total)" }
        return text
    }

    public init(earlier: String) {
        title = earlier
        symbol = "ellipsis"
        preview = nil
        running = false
        failed = false
    }

    public static func summary(_ steps: ArraySlice<ConversationExecutionStep>, live: Bool, language: String,
                               compact: Bool = false) -> Self? {
        if steps.count == 1, let first = steps.first, first.isToolCall {
            return Self(action: first, live: live, language: language)
        }
        return Self(steps, live: live, language: language, compact: compact)
    }

    public init?(_ steps: ArraySlice<ConversationExecutionStep>, live: Bool, language: String,
                 compact: Bool = false) {
        guard let last = steps.last else { return nil }
        if steps.count == 1 && last.sourceType == "contextCompaction" {
            self = Self(action: last, live: live, language: language)
            return
        }
        let zh = language.hasPrefix("zh")
        let active = live ? steps.last(where: { $0.state == .running }) : nil
        let failure = steps.last(where: { $0.state == .failed })
        let step = active ?? failure ?? steps.last(where: \.isToolCall) ?? last
        running = active != nil
        failed = failure != nil
        var action: String
        var sample: String?
        var icon: String
        let multiple = steps.count > 1
        let category = step.phaseCategory
        switch category {
        case .command:
            let commands = steps.lazy.filter { $0.phaseCategory == .command }
            let n = commands.count
            icon = "terminal"
            if running {
                let position = commands.prefix(while: { $0.id != step.id }).count + 1
                action = n > 1 ? (zh ? "正在运行第 \(position) 条命令" : "Running command \(position) of \(n)")
                    : (zh ? "正在运行命令" : "Running command")
            } else if failure != nil {
                action = zh ? "命令执行失败" : "Command failed"
            } else if !multiple && step.tool?.commandOutcome == "no_matches" {
                action = zh ? "未找到匹配" : "No matches"
            } else if step.state == .completed {
                action = zh ? "已运行 \(n) 条命令" : "Ran \(n) \(n == 1 ? "command" : "commands")"
            } else {
                action = zh ? "执行命令" : "Command"
            }
            if running || !multiple { sample = Self.commandPreview(step.tool?.input) }
        case .read:
            let search = step.isSearch
            icon = search || multiple ? "magnifyingglass" : "doc.text"
            if running {
                action = search ? (zh ? "正在搜索" : "Searching") : (zh ? "正在读取" : "Reading")
            } else if step.state == .completed {
                var searches = 0, reads = 0
                for item in steps where item.phaseCategory == .read {
                    if item.isSearch { searches += 1 } else { reads += 1 }
                }
                var parts: [String] = []
                if searches > 0 { parts.append(zh ? "已搜索 \(searches) 次" : "Searched \(searches) \(searches == 1 ? "time" : "times")") }
                if reads > 0 {
                    parts.append(zh ? (parts.isEmpty ? "已" : "") + "读取 \(reads) 个文件"
                        : (parts.isEmpty ? "Read" : "read") + " \(reads) \(reads == 1 ? "file" : "files")")
                }
                action = parts.joined(separator: zh ? "，" : ", ")
            } else {
                action = search ? (zh ? "搜索" : "Search") : (zh ? "读取文件" : "Read file")
            }
            if !search && (!multiple || running) { sample = Self.fileName(step.tool?.input) }
        case .edit:
            icon = "pencil"
            action = running ? (zh ? "正在修改文件" : "Editing files")
                : (step.state == .completed ? (zh ? "已修改文件" : "Edited files") : (zh ? "修改文件" : "Edit files"))
            if !multiple || running {
                sample = Self.fileName(step.changeSet?.changes.first?.path ?? step.tool?.input)
            }
        case .think:
            icon = "ellipsis"
            action = running ? (zh ? "正在分析" : "Thinking") : (zh ? "分析" : "Analysis")
        case .tool, .verify:
            icon = "wrench.and.screwdriver"
            let name = step.actionName(zh: zh)
            action = running ? (zh ? "正在" + name : "Running " + name)
                : (step.state == .completed && zh ? "已" + name : name)
        case .collaborate, .plan, .other:
            if let checklist = step.tool?.checklist {
                icon = "checklist"
                action = Self.checklistTitle(checklist, state: step.state, running: running, zh: zh)
                sample = checklist.errorCode
            } else {
                icon = step.subagent != nil ? "person.2" : "list.bullet"
                action = String(step.title.prefix(80))
            }
        }
        if multiple {
            let count = steps.lazy.filter(\.isToolCall).count
            if count > 1 && !running && failure == nil && step.state == .completed
                && (compact || steps.contains(where: { $0.isToolCall && $0.phaseCategory != category })) {
                action = zh ? (compact ? "\(count) 次工具调用" : "已调用工具 \(count) 次") : "\(count) tool calls"
                icon = compact ? "square.3.layers.3d" : "wrench.and.screwdriver"
                sample = nil
            } else if count > 1 && (steps.contains(where: { $0.isToolCall && $0.phaseCategory != category })
                || (category != .read && category != .command)) {
                action += zh ? " · 共 \(count) 次调用" : " · \(count) calls"
            }
        }
        if let failure {
            icon = "exclamationmark.circle"
            if active != nil || (category != .command && step.tool?.checklist == nil) { action += zh ? " · 有调用失败" : " · Failed" }
            if active == nil && category == .command &&
                (failure.sourceType == "commandExecution" || failure.tool?.exitCode != nil || failure.tool?.input != nil) {
                var command = Self.commandPreview(failure.tool?.input)
                if command == nil, multiple, let index = steps.firstIndex(where: { $0.id == failure.id }) {
                    command = (zh ? "命令 " : "Command ") + String(index - steps.startIndex + 1)
                }
                let code = failure.tool?.exitCode.map { zh ? "退出码 \($0)" : "Exit \($0)" }
                let parts = [command, code].compactMap { $0 }
                sample = parts.isEmpty ? nil : parts.joined(separator: " · ")
            } else if active == nil, step.tool?.checklist == nil {
                let reason = failure.tool?.result ?? failure.detail
                sample = reason.flatMap { text in
                    let line = text.prefix(120).split(whereSeparator: \.isNewline).first
                    guard let line, !line.hasPrefix("{"), !line.hasPrefix("["), !line.hasPrefix("$") else { return nil }
                    return String(line)
                }
            }
        } else if step.state == .cancelled {
            action += zh ? " · 已停止" : " · Stopped"
        }
        symbol = icon
        title = action
        preview = sample
    }

    // Only expose a short code identifier, not arbitrary query text, shell
    // arguments, environment setup, credentials or regular expressions.
    private static func identifier(_ value: String?) -> String? {
        guard let value, !value.isEmpty, value.count <= 48,
              value.first?.isLetter == true || value.hasPrefix("/"),
              value.allSatisfy({ $0.isLetter || $0.isNumber || "_.:/-".contains($0) }),
              !value.contains("//"), !["sk-", "ghp_", "github_pat_", "xoxb-", "AKIA"].contains(where: value.hasPrefix) else { return nil }
        return value
    }

    static func commandText(_ input: String?) -> String? {
        let fields = json(input)
        return fields?["command"] as? String ?? fields?["cmd"] as? String ?? input
    }

    private static func commandAction(_ input: String?, zh: Bool) -> (verb: String, icon: String, target: String?) {
        let command = commandText(input)
        let words = (command ?? "").prefix(512).split(whereSeparator: \.isWhitespace)
        let name = words.first?.split(separator: "/").last
        let quotes = CharacterSet(charactersIn: "'\"")
        if name == "rg" || name == "grep" {
            let flags = ["-n", "-i", "-l", "-F", "-e", "--fixed-strings", "--line-number", "--"]
            let term = words.dropFirst().drop(while: { flags.contains(String($0)) }).first
            if let target = identifier(term.map { String($0).trimmingCharacters(in: quotes) }) {
                return (zh ? "搜索" : "Search", "magnifyingglass", target)
            }
        } else if name == "cat" || name == "head" || name == "tail" || name == "sed" {
            let target = words.prefix(while: { !$0.contains(where: { ";|&<>".contains($0) }) }).last
            if let target, target.contains("."),
               let file = fileName(String(target).trimmingCharacters(in: quotes)) {
                return (zh ? "读取" : "Read", "doc.text", file)
            }
        }
        return ("", "terminal", commandPreview(command))
    }

    private static let actions: [String: Set<String>] = [
        "swift": ["build", "test", "run", "package"], "git": ["status", "log", "diff", "show"],
        "cargo": ["build", "check", "test"], "npm": ["run", "test"], "pnpm": ["build", "test", "run"],
        "xcodebuild": ["build", "test", "build-for-testing"]
    ]

    // Only show a recognized executable and safe action, never shell setup,
    // free-form arguments, environment assignments or output.
    private static func commandPreview(_ input: String?) -> String? {
        guard let input else { return nil }
        let value = commandText(input) ?? input
        let words = value.prefix(240).split(maxSplits: 4, whereSeparator: \.isWhitespace)
        guard let executable = words.first?.split(separator: "/").last else { return nil }
        let name = String(executable)
        guard let allowed = actions[name] else {
            return ["rg", "ls", "cat", "grep", "sed", "find", "python3", "node", "pytest"].contains(name) ? name : nil
        }
        guard words.count > 1, allowed.contains(String(words[1])) else { return name }
        let stem = name + " " + String(words[1])
        if stem == "git status", words.count > 2, words[2] == "--short" { return stem + " --short" }
        if stem == "swift test", words.count >= 4, words[2] == "--filter",
           words[3].count <= 72, words[3].contains("Test"),
           words[3].allSatisfy({ $0.isLetter || $0.isNumber || "._/".contains($0) }) {
            return stem + " --filter " + String(words[3])
        }
        return stem
    }

    fileprivate static func json(_ input: String?) -> [String: Any]? {
        guard let input, input.first == "{" else { return nil }
        return try? JSONSerialization.jsonObject(with: Data(input.utf8)) as? [String: Any]
    }

    private static func fileName(_ input: String?) -> String? {
        guard let input else { return nil }
        let fields = json(input)
        let path = (fields?["file_path"] as? String ?? fields?["path"] as? String ?? input)
            .replacingOccurrences(of: "\\", with: "/")
        guard let name = path.split(separator: "/").last, name.count <= 100,
              name.allSatisfy({ $0.isLetter || $0.isNumber || " ._-".contains($0) }) else { return nil }
        return String(name)
    }
}

private extension ConversationExecutionStep {
    var isSearch: Bool {
        sourceType == "webSearch" || ["grep", "glob", "search", "web_search", "corptie_project_code_search"].contains(toolName)
    }

    func actionName(zh: Bool) -> String {
        var name = toolName
        if name == "corptie_tool_call" {
            name = ExecutionToolLabel.json(tool?.input)?["tool"] as? String ?? ""
        }
        switch name {
        case "corptie_verification", "run_tests": return zh ? "运行验证" : "checks"
        case "corptie_execution_checklist_manage": return zh ? "检查执行清单" : "execution checklist"
        case "corptie_project_code_search": return zh ? "搜索代码" : "code search"
        case "corptie_project_code_read": return zh ? "读取代码" : "file read"
        case "corptie_project_list", "corptie_project_get": return zh ? "查询项目" : "project lookup"
        case "corptie_session_get", "corptie_session_get_bound": return zh ? "查询会话" : "session lookup"
        case "corptie_tool_catalog_search": return zh ? "查找工具" : "tool search"
        case "corptie_tool_domain_load": return zh ? "加载工具" : "tool loading"
        default:
            guard !name.isEmpty, name.count <= 64,
                  name.allSatisfy({ $0.isLetter || $0.isNumber || "_-".contains($0) }) else {
                return zh ? "调用工具" : "tool"
            }
            let local = name.hasPrefix("corptie_") ? String(name.dropFirst("corptie_".count)) : name
            let label = local.replacingOccurrences(of: "_", with: " ")
            return zh ? "调用 " + label : label
        }
    }
}
