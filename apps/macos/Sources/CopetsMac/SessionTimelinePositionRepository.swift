import Foundation
import SQLite3

struct StoredSessionTimelinePosition: Equatable, Sendable {
    let sessionID: String
    let position: AppKitChatTimelinePosition
    let savedAtMilliseconds: Int64
}

enum SessionTimelinePositionRepositoryError: Error, Equatable {
    case invalidSessionID
    case invalidPosition
    case openFailed
    case migrationFailed
    case readFailed
    case writeFailed
}

/// Device-local persistence for semantic Session viewports.
///
/// The repository is intentionally independent from Provider and backend
/// contracts: a viewport belongs to this Mac UI, not to an Agent thread. The
/// actor serializes SQLite access while callers retain only a bounded hot cache.
actor SessionTimelinePositionRepository {
    @MainActor
    static let shared: SessionTimelinePositionRepository = {
        return SessionTimelinePositionRepository(
            databaseURL: CorptieAppEnvironment.presentationDatabaseURL
        )
    }()

    private let databaseURL: URL
    private let developmentRoot: String?
    // SQLite is opened with FULLMUTEX and all normal access is actor-isolated.
    // `nonisolated(unsafe)` only permits the Swift 6 nonisolated deinitializer
    // to close the opaque C handle after actor work has drained.
    nonisolated(unsafe) private var database: OpaquePointer?
    private var startupError: SessionTimelinePositionRepositoryError?

    init(databaseURL: URL, environment: [String: String] = ProcessInfo.processInfo.environment) {
        self.databaseURL = databaseURL
        self.developmentRoot = ["dev", "development"].contains(environment["CORPTIE_ENV"]?.lowercased() ?? "")
            ? environment["CORPTIE_DATA_ROOT"] ?? "" : nil
        do {
            try FileManager.default.createDirectory(
                at: databaseURL.deletingLastPathComponent(),
                withIntermediateDirectories: true
            )
            var handle: OpaquePointer?
            let flags = SQLITE_OPEN_CREATE | SQLITE_OPEN_READWRITE | SQLITE_OPEN_FULLMUTEX
            guard sqlite3_open_v2(databaseURL.path, &handle, flags, nil) == SQLITE_OK,
                  let handle else {
                sqlite3_close(handle)
                startupError = .openFailed
                return
            }
            database = handle
            guard sqlite3_exec(handle, "PRAGMA journal_mode=WAL", nil, nil, nil) == SQLITE_OK,
                  sqlite3_exec(handle, "PRAGMA synchronous=NORMAL", nil, nil, nil) == SQLITE_OK,
                  sqlite3_exec(handle, Self.schemaSQL, nil, nil, nil) == SQLITE_OK else {
                sqlite3_close(handle)
                database = nil
                startupError = .migrationFailed
                return
            }
        } catch {
            startupError = .openFailed
        }
    }

    deinit {
        sqlite3_close(database)
    }

    func loadAll() throws -> [StoredSessionTimelinePosition] {
        if let startupError { throw startupError }
        guard let database else { throw SessionTimelinePositionRepositoryError.openFailed }
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(
            database,
            """
            SELECT session_id, anchor_row_id, offset_in_row, absolute_scroll_y,
                   follows_latest, saved_at_ms
            FROM timeline_viewport_positions_v1
            ORDER BY saved_at_ms ASC, session_id ASC
            """,
            -1,
            &statement,
            nil
        ) == SQLITE_OK else {
            throw SessionTimelinePositionRepositoryError.readFailed
        }
        defer { sqlite3_finalize(statement) }

        var records: [StoredSessionTimelinePosition] = []
        while sqlite3_step(statement) == SQLITE_ROW {
            guard let sessionCString = sqlite3_column_text(statement, 0),
                  let rowCString = sqlite3_column_text(statement, 1) else { continue }
            let record = StoredSessionTimelinePosition(
                sessionID: String(cString: sessionCString),
                position: AppKitChatTimelinePosition(
                    rowID: String(cString: rowCString),
                    offset: sqlite3_column_double(statement, 2),
                    absoluteScrollY: sqlite3_column_double(statement, 3),
                    followsLatest: sqlite3_column_int(statement, 4) != 0
                ),
                savedAtMilliseconds: sqlite3_column_int64(statement, 5)
            )
            guard Self.isValid(record) else { continue }
            records.append(record)
        }
        guard sqlite3_errcode(database) == SQLITE_OK || sqlite3_errcode(database) == SQLITE_DONE else {
            throw SessionTimelinePositionRepositoryError.readFailed
        }
        return records
    }

    func load(sessionID: String) throws -> StoredSessionTimelinePosition? {
        guard !sessionID.isEmpty, sessionID.utf8.count <= 512 else {
            throw SessionTimelinePositionRepositoryError.invalidSessionID
        }
        if let startupError { throw startupError }
        guard let database else { throw SessionTimelinePositionRepositoryError.openFailed }
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(
            database,
            """
            SELECT anchor_row_id, offset_in_row, absolute_scroll_y,
                   follows_latest, saved_at_ms
            FROM timeline_viewport_positions_v1
            WHERE session_id = ?
            LIMIT 1
            """,
            -1,
            &statement,
            nil
        ) == SQLITE_OK else {
            throw SessionTimelinePositionRepositoryError.readFailed
        }
        defer { sqlite3_finalize(statement) }
        sqlite3_bind_text(statement, 1, sessionID, -1, Self.sqliteTransient)
        let result = sqlite3_step(statement)
        if result == SQLITE_DONE { return nil }
        guard result == SQLITE_ROW,
              let rowCString = sqlite3_column_text(statement, 0) else {
            throw SessionTimelinePositionRepositoryError.readFailed
        }
        let record = StoredSessionTimelinePosition(
            sessionID: sessionID,
            position: AppKitChatTimelinePosition(
                rowID: String(cString: rowCString),
                offset: sqlite3_column_double(statement, 1),
                absoluteScrollY: sqlite3_column_double(statement, 2),
                followsLatest: sqlite3_column_int(statement, 3) != 0
            ),
            savedAtMilliseconds: sqlite3_column_int64(statement, 4)
        )
        return Self.isValid(record) ? record : nil
    }

    func upsert(
        _ position: AppKitChatTimelinePosition,
        for sessionID: String,
        savedAtMilliseconds: Int64 = Int64(Date().timeIntervalSince1970 * 1_000)
    ) throws {
        let record = StoredSessionTimelinePosition(
            sessionID: sessionID,
            position: position,
            savedAtMilliseconds: savedAtMilliseconds
        )
        guard !sessionID.isEmpty, sessionID.utf8.count <= 512 else {
            throw SessionTimelinePositionRepositoryError.invalidSessionID
        }
        guard Self.isValid(record) else {
            throw SessionTimelinePositionRepositoryError.invalidPosition
        }
        if let startupError { throw startupError }
        guard let database else { throw SessionTimelinePositionRepositoryError.openFailed }
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(
            database,
            """
            INSERT INTO timeline_viewport_positions_v1 (
              session_id, anchor_row_id, offset_in_row, absolute_scroll_y,
              follows_latest, saved_at_ms, schema_version
            ) VALUES (?, ?, ?, ?, ?, ?, 1)
            ON CONFLICT(session_id) DO UPDATE SET
              anchor_row_id = excluded.anchor_row_id,
              offset_in_row = excluded.offset_in_row,
              absolute_scroll_y = excluded.absolute_scroll_y,
              follows_latest = excluded.follows_latest,
              saved_at_ms = excluded.saved_at_ms
            WHERE excluded.saved_at_ms >= timeline_viewport_positions_v1.saved_at_ms
            """,
            -1,
            &statement,
            nil
        ) == SQLITE_OK else {
            throw SessionTimelinePositionRepositoryError.writeFailed
        }
        defer { sqlite3_finalize(statement) }
        sqlite3_bind_text(statement, 1, sessionID, -1, Self.sqliteTransient)
        sqlite3_bind_text(statement, 2, position.rowID, -1, Self.sqliteTransient)
        sqlite3_bind_double(statement, 3, position.offset)
        sqlite3_bind_double(statement, 4, position.absoluteScrollY)
        sqlite3_bind_int(statement, 5, position.followsLatest ? 1 : 0)
        sqlite3_bind_int64(statement, 6, savedAtMilliseconds)
        guard sqlite3_step(statement) == SQLITE_DONE else {
            throw SessionTimelinePositionRepositoryError.writeFailed
        }
    }

    func delete(sessionID: String) throws {
        if let startupError { throw startupError }
        guard let database else { throw SessionTimelinePositionRepositoryError.openFailed }
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(
            database,
            "DELETE FROM timeline_viewport_positions_v1 WHERE session_id = ?",
            -1,
            &statement,
            nil
        ) == SQLITE_OK else {
            throw SessionTimelinePositionRepositoryError.writeFailed
        }
        defer { sqlite3_finalize(statement) }
        sqlite3_bind_text(statement, 1, sessionID, -1, Self.sqliteTransient)
        guard sqlite3_step(statement) == SQLITE_DONE else {
            throw SessionTimelinePositionRepositoryError.writeFailed
        }
    }

    func flush() throws {
        if let startupError { throw startupError }
        guard let database else { throw SessionTimelinePositionRepositoryError.openFailed }
        guard sqlite3_wal_checkpoint_v2(database, nil, SQLITE_CHECKPOINT_PASSIVE, nil, nil) == SQLITE_OK else {
            throw SessionTimelinePositionRepositoryError.writeFailed
        }
    }

    private static func isValid(_ record: StoredSessionTimelinePosition) -> Bool {
        !record.sessionID.isEmpty
            && record.sessionID.utf8.count <= 512
            && record.position.rowID.utf8.count <= 1_024
            && (record.position.rowID.hasPrefix("message:")
                || record.position.rowID.hasPrefix("process:"))
            && record.position.offset.isFinite
            && record.position.absoluteScrollY.isFinite
            && record.position.offset >= 0
            && record.position.absoluteScrollY >= 0
            && record.savedAtMilliseconds >= 0
    }

    private static let schemaSQL = """
    CREATE TABLE IF NOT EXISTS startup_preview_v1 (
      slot INTEGER PRIMARY KEY CHECK(slot=1),scope TEXT NOT NULL,session_id TEXT NOT NULL,
      revision INTEGER NOT NULL,payload BLOB NOT NULL
    );
    DROP TABLE IF EXISTS session_timeline_windows_v1;
    CREATE TABLE IF NOT EXISTS timeline_viewport_positions_v1 (
      session_id TEXT PRIMARY KEY NOT NULL,
      anchor_row_id TEXT NOT NULL,
      offset_in_row REAL NOT NULL DEFAULT 0,
      absolute_scroll_y REAL NOT NULL DEFAULT 0,
      follows_latest INTEGER NOT NULL CHECK (follows_latest IN (0, 1)),
      saved_at_ms INTEGER NOT NULL,
      schema_version INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS idx_timeline_viewport_positions_saved_at
    ON timeline_viewport_positions_v1(saved_at_ms);
    """

    private static let sqliteTransient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
}

extension SessionTimelinePositionRepository {
    private func previewScope() -> String? {
        let root: URL
        var generation = 0
        if let path = developmentRoot {
            guard !path.isEmpty else { return nil }
            root = URL(fileURLWithPath: path).appending(path: "development")
        } else {
            struct Selection: Decodable { let dataRoot: String; let generation: Int }
            let marker = databaseURL.deletingLastPathComponent().appending(path: "data-root.json")
            guard let data = try? Data(contentsOf: marker),
                  let selection = try? JSONDecoder().decode(Selection.self, from: data) else { return nil }
            root = URL(fileURLWithPath: selection.dataRoot)
            generation = selection.generation
        }
        let path = root.appending(path: "database/corptie.sqlite").path
        guard let info = try? FileManager.default.attributesOfItem(atPath: path),
              let device = info[.systemNumber], let inode = info[.systemFileNumber] else { return nil }
        return "\(path)|\(generation)|\(device)|\(inode)"
    }

    func readStartupPreview() -> StartupConversationPreview? {
        guard let database, let scope = previewScope() else { return nil }
        var query: OpaquePointer?
        defer { sqlite3_finalize(query) }
        guard sqlite3_prepare_v2(database, "SELECT payload FROM startup_preview_v1 WHERE slot=1 AND scope=?", -1, &query, nil) == SQLITE_OK,
              sqlite3_bind_text(query, 1, scope, -1, Self.sqliteTransient) == SQLITE_OK,
              sqlite3_step(query) == SQLITE_ROW, let bytes = sqlite3_column_blob(query, 0) else { return nil }
        let count = Int(sqlite3_column_bytes(query, 0))
        guard count > 0, count <= 2_000_000 else { return nil }
        return try? JSONDecoder().decode(StartupConversationPreview.self, from: Data(bytes: bytes, count: count))
    }

    func saveStartupPreview(sessionID: String, detail: CodexThreadDetail, revision: Int) {
        guard let database, let scope = previewScope() else { return }
        let messages = detail.items.reversed().lazy.filter {
            ($0.type == "userMessage" || ($0.type == "agentMessage" && ($0.presentationRole == nil || $0.presentationRole == "final_answer")))
                && !$0.text.isEmpty && $0.withdrawnMessage == nil
                && $0.sourceType != "local_submission" && $0.sourceType != "local_acknowledgement"
        }.prefix(20).reversed().map {
            StartupConversationPreview.Message(id: $0.id, text: $0.presentationText ?? $0.text, user: $0.type == "userMessage")
        }
        let preview = StartupConversationPreview(sessionID: sessionID, title: detail.title, revision: revision, messages: Array(messages))
        guard let data = try? JSONEncoder().encode(preview), data.count <= 2_000_000 else {
            clearStartupPreview(for: sessionID, through: revision)
            return
        }
        var query: OpaquePointer?
        defer { sqlite3_finalize(query) }
        let sql = """
        INSERT INTO startup_preview_v1(slot,scope,session_id,revision,payload) VALUES(1,?,?,?,?)
        ON CONFLICT(slot) DO UPDATE SET scope=excluded.scope,session_id=excluded.session_id,
        revision=excluded.revision,payload=excluded.payload WHERE excluded.scope!=scope
        OR excluded.session_id!=session_id OR excluded.revision>=revision
        """
        guard sqlite3_prepare_v2(database, sql, -1, &query, nil) == SQLITE_OK else { return }
        sqlite3_bind_text(query, 1, scope, -1, Self.sqliteTransient)
        sqlite3_bind_text(query, 2, sessionID, -1, Self.sqliteTransient)
        sqlite3_bind_int64(query, 3, Int64(revision))
        _ = data.withUnsafeBytes { sqlite3_bind_blob(query, 4, $0.baseAddress, Int32(data.count), Self.sqliteTransient) }
        sqlite3_step(query)
    }

    func clearStartupPreview(for sessionID: String, through revision: Int = .max) {
        guard let database else { return }
        var query: OpaquePointer?
        defer { sqlite3_finalize(query) }
        guard sqlite3_prepare_v2(database, "DELETE FROM startup_preview_v1 WHERE session_id=? AND revision<=?", -1, &query, nil) == SQLITE_OK else { return }
        sqlite3_bind_text(query, 1, sessionID, -1, Self.sqliteTransient)
        sqlite3_bind_int64(query, 2, Int64(revision))
        sqlite3_step(query)
    }
}
