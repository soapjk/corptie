import Foundation

/// Re-evaluate resident bindings at the instant of navigation. A rendered
/// Session target is never permission to substitute a Task's newer Session.
public enum ClientDetailNavigationPolicy {
    public static func sessionAliases(_ bindings: [(id: String, logicalID: String?)]) -> [String: String] {
        var result: [String: String] = [:], ambiguous = Set<String>()
        for binding in bindings {
            guard let logical = binding.logicalID, !logical.isEmpty, logical.utf8.count <= 512,
                  !binding.id.isEmpty, binding.id.utf8.count <= 512, !ambiguous.contains(logical) else { continue }
            if let existing = result[logical], existing != binding.id {
                result.removeValue(forKey: logical); ambiguous.insert(logical)
            } else { result[logical] = binding.id }
        }
        return result
    }
    public static func permitsSession(targetID: String, sourceProjectID: String?, destinationProjectID: String?,
                                      destinationWorkerSessionID: String?, workerSessionID: String?, taskProjectID: String?,
                                      taskCurrentSessionID: String?, retired: Bool = false, expectedWorkerSessionID: String? = nil) -> Bool {
        guard !retired, !targetID.isEmpty, targetID.unicodeScalars.count <= 512,
              let sourceProjectID, destinationProjectID == sourceProjectID else { return false }
        if let expectedWorkerSessionID, destinationWorkerSessionID != expectedWorkerSessionID { return false }
        guard let destinationWorkerSessionID else { return true }
        return destinationWorkerSessionID == workerSessionID && taskProjectID == sourceProjectID && taskCurrentSessionID == targetID
    }
}

/// Bounded structured supplementary data; never interpreted as executable UI or code.
public enum ClientInspectorValue: Codable, Equatable, Sendable {
    case object([String: Self]), array([Self]), string(String), number(Double), bool(Bool), null
    public init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let v = try? c.decode(Bool.self) { self = .bool(v) }
        else if let v = try? c.decode(String.self) { self = .string(v) }
        else if let v = try? c.decode(Double.self) { self = .number(v) }
        else if let v = try? c.decode([Self].self) { self = .array(v) }
        else { self = .object(try c.decode([String: Self].self)) }
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .object(let v): try c.encode(v)
        case .array(let v): try c.encode(v)
        case .string(let v): try c.encode(v)
        case .number(let v): try c.encode(v)
        case .bool(let v): try c.encode(v)
        case .null: try c.encodeNil()
        }
    }
    public subscript(_ key: String) -> Self { if case .object(let v) = self { return v[key] ?? .null }; return .null }
    public var text: String? { if case .string(let v) = self { return v }; return nil }
    public var items: [Self] { if case .array(let v) = self { return v }; return [] }
    public var flag: Bool { if case .bool(let v) = self { return v }; return false }
    public var number: Double? { if case .number(let v) = self { return v }; return nil }
    public var fields: [String: Self] { if case .object(let v) = self { return v }; return [:] }
    public var formatted: String {
        let encoder = JSONEncoder(); encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        return (try? encoder.encode(self)).flatMap { String(data: $0, encoding: .utf8) } ?? ""
    }
}

public struct ClientInspectorSnapshot: Decodable, Equatable, Sendable {
    public let schemaVersion: Int
    public let sessionId: String
    public let resolvedSessionId: String
    public let projectId: String?
    public let workerSessionId: String?
    public let taskDefinition: ClientInspectorValue?
    public let projectDescription: String?
    public let summary: String?
    public let environment: ClientInspectorValue
    public let sections: [String: ClientInspectorValue]
    public let errors: [String: String]

    /// A native destination selector, not an authorization grant. It uses only
    /// this current snapshot; the existing resource API rechecks server scope.
    public func residentDetailResource(kind: String, id: String) -> ClientInspectorValue? {
        guard schemaVersion == 1, !id.isEmpty, id.unicodeScalars.count <= 512 else { return nil }
        let section: String, field: String
        switch kind {
        case "artifact": section = "artifacts"; field = "artifactId"
        case "memory": section = "memories"; field = "id"
        case "reference": section = "references"; field = "referenceId"
        default: return nil
        }
        guard errors[section] == nil else { return nil }
        let rows: [ClientInspectorValue]
        switch sections[section] {
        case .array(let values): rows = values
        case .object(let page):
            guard case .array(let values) = page["items"] else { return nil }
            rows = values
        default: return nil
        }
        var result: ClientInspectorValue?
        for row in rows where row[field].text == id {
            guard result == nil else { return nil } // Ambiguous entries fail closed.
            result = row
        }
        return result
    }
}

public struct ClientInspectorAPI: Sendable {
    private let transport: BackendTransport
    public init(transport: BackendTransport) { self.transport = transport }
    private func path(_ sessionID: String, _ suffix: String) -> [String] {
        ["client", "v1", "sessions", sessionID, "inspector", suffix]
    }
    public func subscribe(sessionID: String) -> AsyncThrowingStream<ClientInspectorSnapshot, Error> {
        AsyncThrowingStream(bufferingPolicy: .bufferingNewest(1)) { continuation in
            let task = Task {
                do {
                    var request = try transport.endpoint.request(path: path(sessionID, "events"))
                    request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
                    request.timeoutInterval = 35
                    let (bytes, response) = try await transport.bytes(for: request)
                    guard response.value(forHTTPHeaderField: "Content-Type")?.contains("text/event-stream") == true else {
                        throw ClientConnectionError.invalidResponse
                    }
                    var parser = ServerSentEventParser(); var count = 0
                    for try await byte in bytes {
                        try Task.checkCancellation()
                        count += 1
                        guard count <= 2 * 1024 * 1024 else { throw ClientConnectionError.invalidResponse }
                        for event in parser.append(byte) {
                            count = 0
                            if event.isComment || event.name == "heartbeat" { continue }
                            if event.name == "inspector-error" {
                                let error = try JSONDecoder().decode([String: String].self, from: Data(event.data.utf8))
                                throw ClientServiceFailure(statusCode: Int(error["status"] ?? "503") ?? 503, code: error["code"] ?? "INSPECTOR_READ_FAILED")
                            }
                            guard event.name == "inspector-snapshot" else { throw ClientConnectionError.invalidResponse }
                            let snapshot = try JSONDecoder().decode(ClientInspectorSnapshot.self, from: Data(event.data.utf8))
                            guard snapshot.schemaVersion == 1, snapshot.sessionId == sessionID else { throw ClientConnectionError.invalidResponse }
                            continuation.yield(snapshot)
                        }
                    }
                    continuation.finish()
                } catch { continuation.finish(throwing: error) }
            }
            continuation.onTermination = { @Sendable _ in task.cancel() }
        }
    }
    public func read(sessionID: String, resource: String, parameters: [String: ClientInspectorValue] = [:]) async throws -> ClientInspectorValue {
        let value: ClientInspectorValue = try await post(path(sessionID, "read"),
            ["resource": .string(resource), "parameters": .object(parameters)])
        if resource == "artifact" {
            let offset = parameters["offset"]?.number ?? 0, range = value["range"]
            let expectedReference = parameters["referenceId"]?.text
            let expectedHash = parameters["contentHash"]?.text
            guard let id = parameters["id"]?.text, value["artifactId"].text == id,
                  let version = parameters["version"]?.number, version > 0, value["version"].number == version,
                  expectedReference == nil || value["referenceId"].text == expectedReference,
                  expectedHash == nil || value["contentHash"].text == expectedHash,
                  range["offset"].number == offset, let length = range["byteLength"].number, length >= 0, length <= 65536,
                  (value["complete"].flag ? range["nextOffset"] == .null
                    : (length > 0 && range["nextOffset"].number == offset + length)) else {
                throw ClientConnectionError.invalidResponse
            }
        }
        return value
    }
    public func turnSummary(owner: String, execution: String) async throws -> ClientTurnSummary {
        let value = try await read(sessionID: owner, resource: "turn", parameters: ["id": .string(execution)])
        guard let summary = ClientTurnSummary(inspectorValue: value, expectedSessionIDs: [owner]),
              summary.turnExecutionId == execution else { throw ClientDetailFailure.invalidGraph }
        return summary
    }

    public func turnTrace(owner: String, execution: String, cursor: String?) async throws -> ClientTurnTrace {
        var fields: [String: ClientInspectorValue] = ["id": .string(execution)]
        if let cursor { fields["cursor"] = .string(cursor) }
        let value = try await read(sessionID: owner, resource: "trace", parameters: fields)
        return try ClientTurnTrace(inspectorValue: value)
    }

    public func command(sessionID: String, requestID: String, action: String, fields: [String: ClientInspectorValue]) async throws -> ClientCommandReceipt {
        try await post(path(sessionID, "commands"), ["requestId": .string(requestID), "action": .string(action), "fields": .object(fields)])
    }
    private func post<T: Decodable>(_ path: [String], _ body: [String: ClientInspectorValue]) async throws -> T {
        var request = try transport.endpoint.request(path: path)
        request.httpMethod = "POST"; request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(body)
        let (data, _) = try await transport.data(for: request)
        return try JSONDecoder().decode(T.self, from: data)
    }
}

extension ClientInspectorSnapshot {
    private enum CodingKeys: String, CodingKey {
        case schemaVersion, sessionId, resolvedSessionId, projectId, workerSessionId, taskDefinition
        case projectDescription, summary, environment, sections, errors
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        schemaVersion = try values.decode(Int.self, forKey: .schemaVersion)
        sessionId = try values.decode(String.self, forKey: .sessionId)
        resolvedSessionId = try values.decode(String.self, forKey: .resolvedSessionId)
        projectId = try values.decodeIfPresent(String.self, forKey: .projectId)
        workerSessionId = try values.decodeIfPresent(String.self, forKey: .workerSessionId)
        taskDefinition = try values.decodeIfPresent(ClientInspectorValue.self, forKey: .taskDefinition)
        projectDescription = try values.decodeIfPresent(String.self, forKey: .projectDescription)
        summary = try values.decodeIfPresent(String.self, forKey: .summary)
        environment = try values.decode(ClientInspectorValue.self, forKey: .environment)
        sections = try values.decode([String: ClientInspectorValue].self, forKey: .sections)
        errors = try values.decode([String: String].self, forKey: .errors)
    }
}
